/**
 * Adaptateur du port `AuthProvider` vers Supabase Auth (GoTrue), via le
 * client utilisateur du serveur (cookies httpOnly).
 *
 * Règles d'interprétation des erreurs de GoTrue :
 * - une réponse qui pourrait trahir l'existence d'un compte est rendue
 *   « muette » (règle 12). En particulier, la limite de fréquence par email
 *   de GoTrue (HTTP 429, `over_email_send_rate_limit`) ne frappe que les
 *   comptes existants : on la traite comme un succès apparent ;
 * - seules les pannes (5xx, réseau) donnent « indisponible » ;
 * - aucun message ni code de GoTrue n'est relayé à l'utilisateur ou journalisé
 *   (règle 5) : seul un événement technique anonyme est émis.
 *
 * Session vérifiée : `auth.getClaims()` contrôle la signature et l'expiration
 * du JWT (clés asymétriques publiées par GoTrue, ou appel au serveur sinon),
 * contrairement à `getSession()` qui lit le cookie sans le vérifier.
 *
 * Les liens envoyés par email suivent le flux PKCE (réglage par défaut de
 * `@supabase/ssr`) : le vérificateur est posé dans un cookie pendant l'appel,
 * et le lien ne s'ouvre que dans ce navigateur.
 *
 * Documentation : https://supabase.com/docs/reference/javascript/auth-getclaims
 */
import { isAuthError, isAuthSessionMissingError, type AuthError } from '@supabase/supabase-js';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { isExpectedSessionToken } from '../../../server/supabase/session-token';
import type {
  AuthenticationMethod,
  AuthProvider,
  TotpFactor,
  VerifiedSession,
} from '../application/ports';

/** Expression d'un UUID (claims `sub` et `session_id`). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Préfixe que `@supabase/auth-js` ajoute lui-même au QR code renvoyé par
 * `mfa.enroll` (le serveur, lui, renvoie le SVG brut).
 *
 * Pourquoi le retirer ici : le port `enrollTotp` promet un SVG brut, que la
 * couche interface encode ensuite en adresse `data:`. Sans ce retrait, le
 * préfixe était ajouté deux fois et le navigateur affichait une image cassée.
 */
const AUTH_JS_QR_CODE_PREFIX = 'data:image/svg+xml;utf-8,';

/**
 * Ramène le QR code renvoyé par la bibliothèque à son SVG brut, qu'il porte
 * ou non le préfixe `data:` ajouté par `@supabase/auth-js`.
 *
 * @param qrCode - Valeur `totp.qr_code` renvoyée par `mfa.enroll`.
 * @returns Le balisage SVG seul.
 */
function toRawSvg(qrCode: string): string {
  return qrCode.startsWith(AUTH_JS_QR_CODE_PREFIX)
    ? qrCode.slice(AUTH_JS_QR_CODE_PREFIX.length)
    : qrCode;
}

/**
 * Indique si une erreur de GoTrue est une panne (et non un refus).
 *
 * @param error - Erreur renvoyée par supabase-js.
 * @returns `true` pour une erreur serveur ou réseau.
 */
function isOutage(error: AuthError): boolean {
  return error.status === undefined || error.status === 0 || error.status >= 500;
}

/**
 * Lit le claim `amr` d'un JWT vérifié.
 *
 * @param value - Valeur du claim (non fiable par sa forme).
 * @returns Les méthodes et leurs dates ; les entrées mal formées sont ignorées.
 */
function parseAuthenticationMethods(value: unknown): AuthenticationMethod[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const methods: AuthenticationMethod[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method === 'string' && typeof timestamp === 'number') {
      methods.push({ method, at: new Date(timestamp * 1000) });
    }
  }
  return methods;
}

/**
 * Dit si la session du cookie a été supprimée côté Supabase Auth
 * (déconnexion à distance, étape 3d ; déconnexion de tous les appareils,
 * 3b-2).
 *
 * Pourquoi c'est nécessaire : `getClaims()` vérifie le JWT localement (clé
 * publique ES256) et ne voit pas qu'une session a été supprimée ; le jeton
 * reste valide jusqu'à 15 minutes, sans plus aucun accès sous RLS. Seul un
 * aller-retour vers GoTrue (`/user`) le révèle (401 ou 403,
 * `session_not_found`).
 *
 * Pourquoi aussi « session absente » (`AuthSessionMissingError`) : quand
 * GoTrue refuse la session (lecture des facteurs MFA juste avant), supabase-js
 * la retire du client de la requête ; l'appel suivant ne trouve donc plus de
 * session. Cette fonction n'est appelée qu'après un JWT vérifié dans la même
 * requête : une session qui disparaît alors a été refusée par GoTrue. Le
 * renvoi vers la connexion n'ouvre aucun accès (constaté en e2e, étape 3d).
 *
 * @param supabase - Client de la requête (cookies de l'utilisateur).
 * @returns `true` si GoTrue refuse la session (session supprimée, jeton
 *   refusé, ou session retirée du client après ce refus) ; `false` si elle
 *   existe encore, ou si GoTrue est injoignable (l'appelant échoue alors
 *   fermé, comme avant).
 * @example
 * ```ts
 * if (state === null && (await sessionWasRevoked(userClient))) {
 *   redirect('/connexion');
 * }
 * ```
 */
export async function sessionWasRevoked(supabase: LueurSupabaseClient): Promise<boolean> {
  const { error } = await supabase.auth.getUser();
  if (error === null) {
    return false;
  }
  return (
    isAuthSessionMissingError(error) ||
    error.code === 'session_not_found' ||
    error.status === 401 ||
    error.status === 403
  );
}

/**
 * Crée l'adaptateur Supabase Auth.
 *
 * @param supabase - Client utilisateur (clé anon + cookies de la requête).
 * @param issuer - Émetteur attendu des jetons (`sessionTokenIssuer`).
 * @returns Le port `AuthProvider`.
 */
export function createSupabaseAuthProvider(
  supabase: LueurSupabaseClient,
  issuer: string,
): AuthProvider {
  /**
   * Session courante vérifiée, ou `null`.
   *
   * @returns La session, ou `null` si aucun JWT valide n'est présent.
   */
  async function getVerifiedSession(): Promise<VerifiedSession | null> {
    const { data, error } = await supabase.auth.getClaims();
    if (error !== null || data === null) {
      return null;
    }
    if (!isExpectedSessionToken(data.claims, issuer)) {
      // Signature valide, contexte étranger : sans ce signal, une adresse mal
      // réglée déconnecterait tout le monde sans explication.
      reportTechnicalEvent('error', 'session_token_unexpected');
      return null;
    }
    const {
      sub,
      session_id: sessionId,
      amr,
      aal,
    } = data.claims as {
      sub?: unknown;
      session_id?: unknown;
      amr?: unknown;
      aal?: unknown;
    };
    if (
      typeof sub !== 'string' ||
      !UUID_PATTERN.test(sub) ||
      typeof sessionId !== 'string' ||
      !UUID_PATTERN.test(sessionId)
    ) {
      return null;
    }
    return {
      userId: sub.toLowerCase(),
      sessionId: sessionId.toLowerCase(),
      authenticationMethods: parseAuthenticationMethods(amr),
      // Toute valeur autre que `aal2` vaut `aal1` (refus par défaut).
      assuranceLevel: aal === 'aal2' ? 'aal2' : 'aal1',
    };
  }

  /**
   * Interprète l'erreur d'un envoi d'email (inscription, lien, réinitialisation).
   *
   * @param error - Erreur éventuelle.
   * @returns `requested` (y compris pour un refus muet), ou `unavailable`.
   */
  function emailRequestResult(error: AuthError | null): 'requested' | 'unavailable' {
    if (error === null) {
      return 'requested';
    }
    if (isOutage(error)) {
      reportTechnicalEvent('error', 'auth_provider_error');
      return 'unavailable';
    }
    // Refus (compte inconnu, limite par email d'un compte existant…) : muet.
    // Limite assumée (relecture 3b, N2) : un 429 de la limite par IP de GoTrue
    // (`sign_in_sign_ups`), qui voit l'IP du serveur Next.js et agit donc comme
    // un plafond global, est lui aussi rendu muet.
    return 'requested';
  }

  return {
    async signUp({ email, password, timezone, redirectTo }) {
      const { error } = await supabase.auth.signUp({
        email,
        password,
        // Le fuseau est relu (et revalidé) au premier retour du lien de
        // confirmation, pour créer le profil.
        options: { emailRedirectTo: redirectTo, data: { timezone } },
      });
      return emailRequestResult(error);
    },

    async signInWithPassword(email, password) {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error !== null) {
        // 429 : limite par IP de GoTrue, qui voit l'IP du serveur Next.js
        // (plafond global pour tout le site, relecture 3b, N2). Ce n'est pas
        // un refus des identifiants : « indisponible », sans rien révéler.
        if (isOutage(error) || error.status === 429) {
          reportTechnicalEvent('warn', 'auth_provider_error');
          return { outcome: 'unavailable' };
        }
        // Identifiants invalides ou email non confirmé : indistincts.
        return { outcome: 'rejected' };
      }
      const session = await getVerifiedSession();
      return session === null ? { outcome: 'unavailable' } : { outcome: 'signed_in', session };
    },

    async sendMagicLink(email, redirectTo) {
      const { error } = await supabase.auth.signInWithOtp({
        email,
        // Jamais de création de compte par un lien magique.
        options: { shouldCreateUser: false, emailRedirectTo: redirectTo },
      });
      return emailRequestResult(error);
    },

    async sendPasswordReset(email, redirectTo) {
      const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
      return emailRequestResult(error);
    },

    async exchangeCodeForSession(code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (error !== null) {
        return null;
      }
      return getVerifiedSession();
    },

    getVerifiedSession,

    async getSignUpTimezone() {
      const { data, error } = await supabase.auth.getClaims();
      if (error !== null || data === null) {
        return null;
      }
      const metadata = (data.claims as { user_metadata?: unknown }).user_metadata;
      const timezone =
        typeof metadata === 'object' && metadata !== null
          ? (metadata as { timezone?: unknown }).timezone
          : undefined;
      return typeof timezone === 'string' ? timezone : null;
    },

    async updatePassword(password, currentPassword) {
      // Sans `currentPassword` (session de réinitialisation) : GoTrue n'exige
      // pas le mot de passe actuel (exception de `require_current_password`
      // pour les sessions ouvertes par un lien email) ; le contrôle de
      // fraîcheur est fait par le cas d'usage (`isRecentRecoverySession`).
      // Avec : GoTrue le vérifie (réglages, étape 3b-2).
      const { error } = await supabase.auth.updateUser(
        currentPassword === undefined
          ? { password }
          : { password, current_password: currentPassword },
      );
      if (error === null) {
        return 'updated';
      }
      if (isOutage(error)) {
        reportTechnicalEvent('error', 'auth_provider_error');
        return 'unavailable';
      }
      // `secure_password_change` : connexion trop ancienne pour GoTrue.
      if (error.code === 'reauthentication_needed') {
        return 'reauthentication_required';
      }
      return 'rejected';
    },

    async listTotpFactors() {
      const { data, error } = await supabase.auth.mfa.listFactors();
      if (error !== null) {
        reportTechnicalEvent('warn', 'auth_provider_error');
        return null;
      }
      const factors: TotpFactor[] = [];
      for (const factor of data.all) {
        // Seuls les facteurs TOTP sont activés (supabase/config.jsonc).
        if (factor.factor_type === 'totp' && UUID_PATTERN.test(factor.id)) {
          factors.push({ id: factor.id.toLowerCase(), verified: factor.status === 'verified' });
        }
      }
      return factors;
    },

    async enrollTotp() {
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        // Nom affiché dans l'application d'authentification.
        issuer: 'Lueur',
      });
      if (error !== null || !UUID_PATTERN.test(data.id)) {
        reportTechnicalEvent('warn', 'auth_provider_error');
        return null;
      }
      // Le QR code et le secret ne sont jamais journalisés (règle 5).
      return {
        factorId: data.id.toLowerCase(),
        qrCodeSvg: toRawSvg(data.totp.qr_code),
        secret: data.totp.secret,
      };
    },

    async verifyTotp(factorId, code) {
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
      if (error === null) {
        return 'verified';
      }
      // 429 : limite de GoTrue (par IP du serveur web), pas un code faux (D4).
      if (isOutage(error) || error.status === 429) {
        reportTechnicalEvent('error', 'auth_provider_error');
        return 'unavailable';
      }
      return 'rejected';
    },

    async unenrollFactor(factorId) {
      const { error } = await supabase.auth.mfa.unenroll({ factorId });
      if (error !== null) {
        reportTechnicalEvent('warn', 'auth_provider_error');
        return false;
      }
      return true;
    },

    async refreshSession() {
      const { error } = await supabase.auth.refreshSession();
      if (error !== null) {
        reportTechnicalEvent('warn', 'auth_provider_error');
        return null;
      }
      return getVerifiedSession();
    },

    async signOut(scope) {
      try {
        const { error } = await supabase.auth.signOut({ scope });
        if (error === null) {
          return true;
        }
      } catch (error) {
        if (!isAuthError(error)) {
          throw error;
        }
      }
      // Les cookies locaux sont effacés quoi qu'il arrive ; on signale
      // seulement que GoTrue n'a pas confirmé (aucun détail relayé).
      reportTechnicalEvent('warn', 'auth_provider_error');
      return false;
    },
  };
}
