/**
 * Configuration du serveur web, lue une seule fois depuis les variables
 * d'environnement et validée par Zod.
 *
 * Rôle : centraliser les secrets et adresses dont ont besoin les actions
 * serveur et les routes internes (Supabase, secret du serveur, Have I Been
 * Pwned, SMTP, secret du planificateur des notifications, adresse
 * d'exploitation des alertes, secret d'appel de l'Edge Function de
 * révélation), et refuser de
 * démarrer une action si l'un d'eux manque ou est mal formé, plutôt que de
 * fonctionner en mode dégradé silencieux.
 *
 * Règles de sécurité :
 * - ce module ne doit jamais être importé par un composant client : aucune de
 *   ces variables n'a le préfixe `NEXT_PUBLIC_`, Next.js ne les envoie donc
 *   jamais au navigateur (règle 4 : jamais de clé service_role côté client) ;
 * - les messages d'erreur citent le NOM d'une variable invalide, jamais sa
 *   valeur (règle 5).
 *
 * Pourquoi aucun fichier de configuration local : les secrets viennent de
 * l'environnement du processus (CI, hébergeur, ou script de lancement local
 * qui interroge `supabase status`), jamais du dépôt.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { z } from 'zod';

/** Booléen écrit en texte dans l'environnement (« true » / « false »). */
const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

/** Hôtes locaux : seuls autorisés en http (bouchon des tests e2e). */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Préfixe des secrets d'appel de développement, fixes et publics
 * (`scripts/local-supabase-config.mjs`) ; même valeur que
 * `LOCAL_SECRET_PREFIX` de `@lueur/edge-functions`.
 */
const LOCAL_REVEAL_SECRET_PREFIX = 'lueur-local-dev-';

/**
 * Forme de l'origine du faux service de push des tests e2e (étape 7b-2) :
 * identique à celle qu'accepte `isAllowedPushEndpoint` de `@lueur/core`.
 */
const PUSH_TEST_ORIGIN_FORM = /^http:\/\/127\.0\.0\.1(:\d{1,5})?$/;

/** Schéma des variables d'environnement du serveur web. */
const environmentSchema = z
  .object({
    /** URL de l'API Supabase (Kong : Auth, PostgREST). */
    SUPABASE_URL: z.url(),
    /**
     * Clé publique (rôle anon) : appels au nom de l'utilisateur, sous RLS.
     * Pourquoi elle reste côté serveur bien que « publique » : sans elle, un
     * tiers ne peut pas appeler Supabase Auth directement (essais de codes TOTP
     * hors de nos compteurs). C'est une condition du risque accepté pour la
     * bêta (ADR 0010) : ne jamais l'envoyer au navigateur.
     */
    SUPABASE_ANON_KEY: z.string().min(20),
    /**
     * Clé service_role : uniquement pour les enveloppes RPC réservées
     * (tentatives, journal, set_pseudo, MFA) et l'API admin de Supabase Auth
     * (lecture de l'email du titulaire, suppression d'un facteur MFA). Jamais
     * transmise au navigateur.
     */
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
    /**
     * Secret du serveur (base64 strict, 32 octets) : clés BLAKE2b dérivées.
     * Seule sa présence est vérifiée ici ; son format l'est par
     * `@lueur/crypto/server` (`parseServerSecret`), seul à manipuler des clés.
     */
    LUEUR_SERVER_SECRET: z.string().min(1),
    /**
     * Adresse publique du site, base des liens envoyés par email (confirmation,
     * lien magique, réinitialisation). Doit figurer dans les URL de redirection
     * autorisées de Supabase Auth.
     */
    LUEUR_SITE_URL: z.url(),
    /**
     * Faire confiance à l'en-tête `X-Forwarded-For` posé par le proxy de
     * l'hébergeur. À n'activer que derrière un proxy qui écrase ou complète cet
     * en-tête : sinon un client pourrait choisir son « adresse IP » et échapper
     * au verrou par IP. Obligatoire en production (voir `parseServerEnvironment`).
     */
    LUEUR_TRUST_PROXY: booleanFlag,
    /**
     * Nombre de proxys de confiance qui complètent `X-Forwarded-For` (1 par
     * défaut). L'adresse du client est la valeur ajoutée par le plus extérieur
     * d'entre eux : la N-ième en partant de la fin. Topologie de Scaleway à
     * confirmer à l'étape 9 (relecture 3b, N4).
     */
    LUEUR_TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(5).default(1),
    /**
     * API Have I Been Pwned (remplaçable par un bouchon dans les tests e2e).
     * https exigé en production, sauf adresse de bouclage (relecture 3b) : en
     * clair, une réponse altérée en route ferait accepter un mot de passe connu
     * des fuites, et le préfixe envoyé serait lisible sur le réseau.
     */
    LUEUR_HIBP_API_URL: z.url().default('https://api.pwnedpasswords.com'),
    /**
     * Serveur SMTP des emails de sécurité envoyés par le serveur web (code de
     * secours utilisé, déconnexion de tous les appareils, facteur MFA inconnu
     * retiré) et des notifications du jour de révélation (7b-1, ADR 0020).
     * Mailpit en local ; Scaleway TEM à l'étape 9.
     */
    LUEUR_SMTP_HOST: z.string().min(1),
    /** Port du serveur SMTP. */
    LUEUR_SMTP_PORT: z.coerce.number().int().min(1).max(65535),
    /**
     * Chiffrement de la connexion SMTP : `implicit` (TLS dès la connexion,
     * port 465), `starttls` (TLS exigé après STARTTLS, port 587) ou `none`
     * (refusé en production, sauf adresse de bouclage : Mailpit des tests e2e).
     */
    LUEUR_SMTP_TLS: z.enum(['implicit', 'starttls', 'none']).default('starttls'),
    /** Identifiant SMTP (facultatif en local). */
    LUEUR_SMTP_USER: z.string().min(1).optional(),
    /** Mot de passe SMTP (facultatif en local). Jamais journalisé. */
    LUEUR_SMTP_PASSWORD: z.string().min(1).optional(),
    /** Adresse d'expédition des emails de sécurité et des notifications. */
    LUEUR_MAIL_FROM: z.email(),
    /**
     * Secret du planificateur des notifications (étape 7b-1, ADR 0020) : il
     * l'envoie en `Authorization: Bearer` à `POST
     * /api/internal/notifications/dispatch`. Absent : la route est désactivée
     * (404). Jamais journalisé.
     *
     * Forme imposée (relecture de sécurité 7b-1, N3) : base64url de 43 à 512
     * caractères, soit 256 bits au moins s'il est tiré au hasard (par exemple
     * `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`). La route n'a pas de
     * limite de débit : seule l'entropie du secret protège contre la force
     * brute. Plus de 512 caractères, ou un espace, rendraient la route
     * inutilisable sans bruit : refusés dès le démarrage.
     */
    LUEUR_NOTIFICATION_DISPATCH_SECRET: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43,512}$/)
      .optional(),
    /**
     * Clés VAPID du web push (étape 7b-2, ADR 0021, D5) : point P-256 non
     * compressé et scalaire, en base64url. Facultatives ENSEMBLE (avec le
     * sujet) : absentes, le push est désactivé. Leur forme et leur
     * appariement sont vérifiés par `@lueur/crypto/server`
     * (`createVapidSigner`). La clé privée n'est jamais journalisée.
     */
    LUEUR_VAPID_PUBLIC_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{87}$/)
      .optional(),
    LUEUR_VAPID_PRIVATE_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional(),
    /** Contact de l'émetteur, exigé par les services de push (`mailto:` ou `https:`). */
    LUEUR_VAPID_SUBJECT: z
      .string()
      .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/)
      .optional(),
    /**
     * Origine d'un faux service de push, permise EN PLUS de la liste fermée
     * (tests e2e seulement, ADR 0021, D3) : `http://127.0.0.1[:port]` exigé,
     * jamais un hôte public. À ne JAMAIS poser sur l'hébergeur : elle ne peut
     * joindre que la machine elle-même, mais n'a rien à y faire.
     */
    LUEUR_PUSH_TEST_ORIGIN: z.url().optional(),
    /**
     * Adresse d'exploitation qui reçoit les alertes sur comportements
     * anormaux (étape 8c, ADR 0040, D4) : catégorie, nombres et fenêtre,
     * sans aucune donnée de compte. Jamais l'adresse d'un utilisateur.
     * Absente : aucune alerte n'est envoyée par email, seul le journal
     * technique signale les catégories déclenchées.
     */
    LUEUR_OPS_ALERT_EMAIL: z.email().optional(),
    /**
     * Secret partagé avec l'Edge Function de révélation (ADR 0052, D1),
     * envoyé dans l'en-tête `X-Lueur-Reveal-Secret` : la fonction refuse
     * tout appelant qui ne le présente pas, pour qu'aucun chemin signé ne
     * sorte du serveur. Même valeur que le secret de la fonction
     * (`supabase secrets set LUEUR_REVEAL_CALLER_SECRET`). Jamais journalisé,
     * jamais envoyé au navigateur (pas de préfixe `NEXT_PUBLIC_`).
     *
     * Forme : base64url, 32 à 1024 caractères (bornes de
     * `matchesSharedSecret`, `@lueur/crypto/shared-secret`) ; même alphabet
     * que `infra/alpha/deploy.sh`, qui régénérerait toute autre valeur.
     * Obligatoire en production, où une valeur de développement est refusée ;
     * facultatif ailleurs (absent : révélation en panne signalée).
     */
    LUEUR_REVEAL_CALLER_SECRET: z
      .string()
      .regex(/^[A-Za-z0-9_-]{32,1024}$/)
      .optional(),
    /** Mode d'exécution de Node.js (`production` pour un build servi). */
    NODE_ENV: z.string().optional(),
  })
  .superRefine((environment, context) => {
    // VAPID : les trois variables ensemble, ou aucune.
    const vapid = [
      environment.LUEUR_VAPID_PUBLIC_KEY,
      environment.LUEUR_VAPID_PRIVATE_KEY,
      environment.LUEUR_VAPID_SUBJECT,
    ];
    if (vapid.some((value) => value !== undefined) && vapid.some((value) => value === undefined)) {
      for (const name of [
        'LUEUR_VAPID_PUBLIC_KEY',
        'LUEUR_VAPID_PRIVATE_KEY',
        'LUEUR_VAPID_SUBJECT',
      ] as const) {
        if (environment[name] === undefined) {
          context.addIssue({ code: 'custom', path: [name], message: 'requise avec VAPID' });
        }
      }
    }
    // Faux service de push : `http://127.0.0.1[:port]` exactement, la forme
    // que `isAllowedPushEndpoint` (@lueur/core) et la base acceptent. Une
    // autre forme (barre finale, identifiants, requête) couperait le faux
    // service sans bruit (relecture des tests 7b-2, bug 2). Expression
    // régulière plutôt que `new URL` : une valeur invalide ne doit jamais
    // lever une erreur qui la contiendrait (bug 1, règle 5).
    if (
      environment.LUEUR_PUSH_TEST_ORIGIN !== undefined &&
      !PUSH_TEST_ORIGIN_FORM.test(environment.LUEUR_PUSH_TEST_ORIGIN)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['LUEUR_PUSH_TEST_ORIGIN'],
        message: 'http://127.0.0.1[:port] seulement',
      });
    }
    if (environment.NODE_ENV !== 'production') {
      return;
    }
    // Secret de l'appelant de l'Edge Function : sans lui, toute révélation
    // échouerait en production ; mieux vaut refuser de démarrer (ADR 0052).
    if (environment.LUEUR_REVEAL_CALLER_SECRET === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['LUEUR_REVEAL_CALLER_SECRET'],
        message: 'requise en production',
      });
    } else if (
      // Valeur de développement, publique : refusée, sauf avec la pile locale
      // (les tests e2e servent un build de production). L'Edge Function
      // applique la même règle (relecture ADR 0052, B1).
      environment.LUEUR_REVEAL_CALLER_SECRET.startsWith(LOCAL_REVEAL_SECRET_PREFIX) &&
      !(
        URL.canParse(environment.SUPABASE_URL) &&
        LOOPBACK_HOSTS.has(new URL(environment.SUPABASE_URL).hostname)
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['LUEUR_REVEAL_CALLER_SECRET'],
        message: 'valeur de développement interdite en production',
      });
    }
    // Supabase : https, sauf pile locale des tests e2e. En clair, les jetons et
    // la clé service_role seraient lisibles sur le réseau (ASVS 12.3.1).
    if (URL.canParse(environment.SUPABASE_URL)) {
      const supabase = new URL(environment.SUPABASE_URL);
      if (supabase.protocol !== 'https:' && !LOOPBACK_HOSTS.has(supabase.hostname)) {
        context.addIssue({ code: 'custom', path: ['SUPABASE_URL'], message: 'https requis' });
      }
    }
    // Have I Been Pwned : https, sauf bouchon local des tests e2e. Une valeur
    // invalide est déjà signalée par `z.url()` : elle n'est pas analysée ici,
    // pour ne jamais lever une erreur qui la contiendrait (bug 1, règle 5).
    if (!URL.canParse(environment.LUEUR_HIBP_API_URL)) {
      return;
    }
    const hibp = new URL(environment.LUEUR_HIBP_API_URL);
    if (hibp.protocol !== 'https:' && !LOOPBACK_HOSTS.has(hibp.hostname)) {
      context.addIssue({ code: 'custom', path: ['LUEUR_HIBP_API_URL'], message: 'https requis' });
    }
    // SMTP : chiffré, sauf Mailpit local des tests e2e. En clair, l'identifiant
    // SMTP et les emails de sécurité seraient lisibles sur le réseau.
    if (environment.LUEUR_SMTP_TLS === 'none' && !LOOPBACK_HOSTS.has(environment.LUEUR_SMTP_HOST)) {
      context.addIssue({ code: 'custom', path: ['LUEUR_SMTP_TLS'], message: 'TLS requis' });
    }
  });

/** Configuration validée du serveur web. */
export type ServerEnvironment = z.infer<typeof environmentSchema>;

/** Erreur de configuration : nom des variables fautives, jamais leurs valeurs. */
export class ServerConfigurationError extends Error {
  /**
   * @param variableNames - Noms des variables manquantes ou invalides.
   */
  public constructor(public readonly variableNames: readonly string[]) {
    super(`Configuration du serveur invalide : ${variableNames.join(', ')}.`);
    this.name = 'ServerConfigurationError';
  }
}

/**
 * Configuration mise en cache après la première lecture réussie. Un échec
 * n'est pas mis en cache : la lecture suivante revalide l'environnement.
 */
let cachedEnvironment: ServerEnvironment | undefined;

/**
 * Valide un ensemble de variables d'environnement.
 *
 * @param source - Variables à valider (par défaut `process.env`).
 * @returns La configuration validée.
 * @throws {ServerConfigurationError} si une variable manque ou est invalide.
 * @example
 * ```ts
 * const environment = parseServerEnvironment({ SUPABASE_URL: 'http://127.0.0.1:54321', … });
 * ```
 */
export function parseServerEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): ServerEnvironment {
  const result = environmentSchema.safeParse(source);
  // Seuls les noms des variables sont repris, jamais `issue.input`.
  const names = new Set(
    result.success ? [] : result.error.issues.map((issue) => String(issue.path[0])),
  );
  // En production, l'oubli de LUEUR_TRUST_PROXY regrouperait tous les clients
  // sous un seul sujet IP (déni de service trivial du verrou par IP) : la
  // variable doit être donnée explicitement (relecture 3b, N4).
  if (source['NODE_ENV'] === 'production' && source['LUEUR_TRUST_PROXY'] === undefined) {
    names.add('LUEUR_TRUST_PROXY');
  }
  if (!result.success || names.size > 0) {
    throw new ServerConfigurationError([...names]);
  }
  return result.data;
}

/**
 * Renvoie la configuration du serveur, validée à la première lecture.
 *
 * @returns La configuration du serveur.
 * @throws {ServerConfigurationError} si une variable manque ou est invalide.
 */
export function getServerEnvironment(): ServerEnvironment {
  cachedEnvironment ??= parseServerEnvironment(process.env);
  return cachedEnvironment;
}
