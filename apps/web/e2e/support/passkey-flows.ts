/**
 * Aides des tests end-to-end des passkeys (ADR 0032, PR 2 et 3), partagées
 * par e2e/passkeys.spec.ts (gestion) et e2e/passkey-restore.spec.ts
 * (restauration sur un nouvel appareil).
 *
 * Pourquoi `localhost` : WebAuthn refuse une adresse IP comme identifiant de
 * la partie de confiance (`SecurityError: This is an invalid domain.`, vérifié
 * sur le Chromium de Playwright), or la suite tourne sur http://127.0.0.1:3100
 * (liens des emails de GoTrue). Les comptes sont donc inscrits et confirmés
 * sur 127.0.0.1, puis leurs cookies de session sont DÉPLACÉS vers
 * http://localhost:3100, même serveur.
 *
 * Authentificateur : l'authentificateur WebAuthn VIRTUEL de Chromium (CDP :
 * `WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator`, protocole ctap2,
 * transport interne, passkeys découvrables, vérification de l'utilisateur,
 * extension PRF `hasPrf`). Il est attaché à une page : un « nouvel appareil »
 * (autre contexte) reçoit la même passkey par `WebAuthn.getCredentials` puis
 * `WebAuthn.addCredential` (clé privée, identifiant, compte WebAuthn).
 *
 * Lectures de contrôle : `runSql` en superutilisateur de la pile LOCALE, en
 * lecture seule.
 */
import {
  expect,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Request,
} from '@playwright/test';

import { newTestPseudo, setUpKeys, signUpAndConfirm, submitPseudo } from './auth-flows';
import { newTestEmail, type ReceivedEmail } from './local-stack';
import { runSql, sqlRows } from './photo-flows';

/** Origine `localhost` du même serveur de test (WebAuthn refuse les IP). */
export const LOCAL_ORIGIN = 'http://localhost:3100';
/** Page des réglages de sécurité. */
export const SECURITY_PAGE = '/reglages/securite';
/** UUID canonique. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Sujet de l'email d'ajout. */
export const PASSKEY_ADDED_SUBJECT = 'Lueur : passkey ajoutée';
/** Sujet de l'email de retrait. */
export const PASSKEY_REMOVED_SUBJECT = 'Lueur : passkey retirée';

/**
 * Passkey telle que l'authentificateur virtuel la décrit (CDP,
 * `WebAuthn.Credential` : identifiant, clé privée PKCS#8 et compte WebAuthn
 * en base64 standard).
 */
export interface VirtualCredential {
  readonly credentialId: string;
  readonly isResidentCredential: boolean;
  readonly rpId?: string;
  readonly privateKey: string;
  readonly userHandle?: string;
  readonly signCount: number;
  readonly userName?: string;
  readonly userDisplayName?: string;
}

/**
 * Déplace la session du contexte de 127.0.0.1 vers localhost : cookies
 * copiés (propres à l'hôte, comme l'exige le préfixe `__Host-`), puis effacés
 * de 127.0.0.1 (une seule copie du refresh token, qui tourne à chaque usage).
 *
 * @param context - Contexte Playwright.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 */
export async function moveSessionToLocalhost(
  context: BrowserContext,
  baseURL: string | undefined,
): Promise<void> {
  const cookies = await context.cookies(baseURL);
  expect(cookies.length).toBeGreaterThan(0);
  await context.addCookies(
    cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      // Domaine sans point initial : cookie propre à l'hôte, comme l'exige
      // `__Host-` (la forme `url` est refusée par CDP pour un cookie sécurisé
      // en http).
      domain: 'localhost',
      path: '/',
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
    })),
  );
  await context.clearCookies({ domain: '127.0.0.1' });
}

/**
 * Identifiant du compte d'une adresse de test (lecture de contrôle).
 *
 * @param email - Adresse générée par `newTestEmail`.
 * @returns L'UUID du compte.
 */
export function userIdOf(email: string): string {
  // L'adresse vient de newTestEmail ; contrôlée avant d'entrer dans la requête.
  expect(email).toMatch(/^[a-z0-9.+-]+@example\.test$/);
  const userId = runSql(`select id from auth.users where email = '${email}'`);
  expect(userId).toMatch(UUID);
  return userId;
}

/**
 * Compte complet dont la session et les clés vivent sur localhost : inscrit
 * et confirmé (127.0.0.1), pseudo choisi, session déplacée, clés créées.
 *
 * @param page - Page Playwright.
 * @param context - Contexte de la page.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 * @param label - Préfixe lisible de l'email et du pseudo.
 * @returns L'email, le pseudo, l'identifiant du compte et la phrase.
 */
export async function createLocalhostAccount(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  label: string,
): Promise<{ email: string; pseudo: string; userId: string; phrase: string[] }> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await moveSessionToLocalhost(context, baseURL);
  await page.goto(`${LOCAL_ORIGIN}/bienvenue/cles`);
  const phrase = await setUpKeys(page);
  return { email, pseudo, userId: userIdOf(email), phrase };
}

/**
 * Ajoute l'authentificateur virtuel de Chromium à la page.
 *
 * @param page - Page Playwright.
 * @param hasPrf - Authentificateur avec ou sans extension PRF.
 * @param backedUp - Passkeys créées « synchronisées » (indicateurs BE et BS,
 *   ADR 0045), comme dans un trousseau iCloud ; par défaut, liées à
 *   l'appareil.
 * @returns La session CDP et l'identifiant de l'authentificateur.
 */
export async function addVirtualAuthenticator(
  page: Page,
  hasPrf: boolean,
  backedUp = false,
): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf,
      automaticPresenceSimulation: true,
      defaultBackupEligibility: backedUp,
      defaultBackupState: backedUp,
    },
  });
  return { cdp, authenticatorId };
}

/**
 * Ajoute une passkey par l'écran « Réglages → Sécurité » et renvoie sa
 * description complète par l'authentificateur (clé privée comprise), pour
 * l'importer sur un autre appareil.
 *
 * @param page - Page Playwright (session vérifiée, sur localhost).
 * @param authenticator - Authentificateur virtuel de la page.
 * @param authenticator.cdp - Session CDP.
 * @param authenticator.authenticatorId - Identifiant de l'authentificateur.
 * @returns La passkey et son identifiant en base64url (forme du site).
 */
export async function addPasskeyInSettings(
  page: Page,
  authenticator: { cdp: CDPSession; authenticatorId: string },
): Promise<{ credential: VirtualCredential; credentialId: string }> {
  await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
  await page.getByRole('button', { name: 'Ajouter une passkey' }).click();
  await expect(page.getByText('Passkey ajoutée.')).toBeVisible({ timeout: 15_000 });
  const { credentials } = await authenticator.cdp.send('WebAuthn.getCredentials', {
    authenticatorId: authenticator.authenticatorId,
  });
  expect(credentials).toHaveLength(1);
  const [credential] = credentials;
  if (credential === undefined) {
    throw new Error('Aucune passkey dans l’authentificateur.');
  }
  return {
    credential,
    credentialId: Buffer.from(credential.credentialId, 'base64').toString('base64url'),
  };
}

/**
 * Lignes des passkeys du compte en base (lecture de contrôle) : taille et
 * premier octet de l'enveloppe, identifiant, et présence de la clé publique
 * de chiffrement du compte dans l'enveloppe (elle le serait dans un clair).
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Une ligne `taille|version|identifiant|clé en clair` par passkey.
 */
export function storedPasskeys(userId: string): string[] {
  expect(userId).toMatch(UUID);
  return sqlRows(
    `select length(b.envelope::bytea), get_byte(b.envelope::bytea, 0), b.credential_id,
            position(k.enc_public_key in b.envelope::bytea) > 0
     from public.user_key_passkey_backups as b
     join public.user_keys as k on k.id = b.user_key_id
     where b.user_id = '${userId}'
     order by b.created_at`,
  );
}

/**
 * Actions du journal d'audit liées aux passkeys pour ce compte.
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Les actions, dans l'ordre.
 */
export function passkeyAuditActions(userId: string): string[] {
  expect(userId).toMatch(UUID);
  return sqlRows(
    `select action from audit.audit_log
     where actor_id = '${userId}' and action::text like 'passkey_backup_%'
     order by created_at, id`,
  );
}

/**
 * Vérifie qu'un email d'alerte ne contient ni identifiant ni contenu.
 *
 * @param received - Email reçu.
 * @param secrets - Valeurs qui ne doivent pas y figurer.
 */
export function expectAlertWithoutContent(
  received: ReceivedEmail,
  secrets: readonly string[],
): void {
  const whole = `${received.subject}\n${received.text}\n${received.html}`;
  for (const secret of secrets) {
    expect(whole).not.toContain(secret);
  }
  // Aucune donnée variable : ni chiffre, ni base64/hexadécimal long, ni lien.
  expect(received.text).not.toMatch(/\d/);
  expect(received.text).not.toMatch(/[A-Za-z0-9_-]{22,}/);
  expect(whole).not.toMatch(/https?:/i);
}

/**
 * Rejoue une action serveur capturée avec un autre corps, sous les cookies
 * d'un contexte donné.
 *
 * @param request - Action capturée.
 * @param context - Contexte dont les cookies (session ou aucune) sont utilisés.
 * @param body - Corps à envoyer.
 * @returns Le corps de la réponse.
 */
export async function replayAction(
  request: Request,
  context: BrowserContext,
  body: string,
): Promise<string> {
  const headers = Object.fromEntries(
    Object.entries(await request.allHeaders()).filter(([name]) =>
      ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
        name.toLowerCase(),
      ),
    ),
  );
  expect(headers['next-action']).toBeTruthy();
  const response = await context.request.post(request.url(), { headers, data: body });
  return response.text();
}

/**
 * Capture, sans l'exécuter, le prochain appel d'une action serveur dont le
 * corps satisfait `matches`, déclenché par `trigger`.
 *
 * @param page - Page Playwright.
 * @param pathname - Chemin de la page qui porte l'action.
 * @param matches - Reconnaît le corps de l'action visée.
 * @param trigger - Geste qui déclenche l'action.
 * @returns La requête capturée (abandonnée, jamais reçue par le serveur).
 */
export async function captureAction(
  page: Page,
  pathname: string,
  matches: (body: string) => boolean,
  trigger: () => Promise<void>,
): Promise<Request> {
  const captured: Request[] = [];
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      const request = route.request();
      if (request.method() === 'POST' && matches(request.postData() ?? '')) {
        captured.push(request);
        await route.abort();
        return;
      }
      await route.continue();
    },
  );
  await trigger();
  await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
  await page.unrouteAll({ behavior: 'wait' });
  const [request] = captured;
  if (request === undefined) {
    throw new Error('Aucune action capturée.');
  }
  return request;
}

/**
 * Sonde de test injectée dans la page : copie (en base64url) chaque sortie
 * PRF lue par le site, pour vérifier ensuite qu'aucune requête ne la
 * transporte. Ne modifie pas la valeur rendue au site.
 */
export const PRF_PROBE = `(() => {
  window.__lueurPrfOutputs = [];
  const original = PublicKeyCredential.prototype.getClientExtensionResults;
  PublicKeyCredential.prototype.getClientExtensionResults = function () {
    const results = original.call(this);
    const first = results && results.prf && results.prf.results && results.prf.results.first;
    if (first) {
      const bytes = first instanceof ArrayBuffer
        ? new Uint8Array(first)
        : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      window.__lueurPrfOutputs.push(
        btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
      );
    }
    return results;
  };
})();`;

/**
 * Formes sous lesquelles des octets (base64url) pourraient fuir dans un corps.
 *
 * @param base64Url - Octets en base64url.
 * @returns Les chaînes à rechercher.
 */
export function leakForms(base64Url: string): string[] {
  const bytes = Buffer.from(base64Url, 'base64url');
  return [
    base64Url,
    bytes.toString('base64'),
    bytes.toString('hex'),
    bytes.toString('base64').replace(/=+$/, ''),
    Array.from(bytes).join(','),
  ];
}
