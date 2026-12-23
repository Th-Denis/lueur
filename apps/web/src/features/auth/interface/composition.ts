/**
 * Racine de composition de l'authentification : assemble les ports
 * d'infrastructure pour la requête en cours, et lit le contexte de la requête
 * (IP, cookie d'appareil, navigateur).
 *
 * Pourquoi par requête : le client utilisateur porte les cookies de la
 * requête ; le client service_role et les fonctions crypto, eux, sont
 * partagés (sans état propre à l'utilisateur).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { cookies, headers } from 'next/headers';

import { getServerEnvironment } from '../../../server/config/environment';
import {
  createSecurityMailer,
  type SecurityMailer,
} from '../../../server/notifications/security-mailer';
import { resolveClientIp } from '../../../server/security/client-ip';
import { createAttemptLimiter } from '../../../server/security/attempt-limiter';
import { createAuditLog } from '../../../server/security/audit-log';
import { createPwnedPasswordChecker } from '../../../server/security/pwned-passwords';
import { getServerCrypto } from '../../../server/security/server-crypto';
import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { sessionTokenIssuer } from '../../../server/supabase/session-token';
import type { AuthDependencies, RequestContext } from '../application/ports';
import { DEVICE_COOKIE_MAX_AGE_SECONDS } from '../application/sign-in';
import { SYSTEM_TIMING } from '../application/timing';
import {
  createSupabaseAccountRepository,
  createSupabasePseudoRegistry,
} from '../infrastructure/supabase-accounts';
import { createSupabaseAdministration } from '../infrastructure/supabase-administration';
import { createSupabaseAuthProvider } from '../infrastructure/supabase-auth-provider';
import { createSupabaseMfaRegistry } from '../infrastructure/supabase-mfa-registry';
import { deviceNameFromUserAgent } from './device-name';
import { renderScopedAuthProvider, renderScopedMfaRegistry } from './render-scoped-auth';

/**
 * Nom du cookie d'appareil connu.
 * Pourquoi le préfixe `__Host-` : le navigateur ne l'accepte que s'il est
 * `Secure`, sans attribut `Domain` et avec `Path=/` ; un sous-domaine ne peut
 * donc ni le lire ni l'écraser.
 */
export const DEVICE_COOKIE_NAME = '__Host-lueur-device';

/**
 * Envoi d'emails partagé par le processus : le transport SMTP garde ses
 * connexions ouvertes d'une requête à l'autre.
 */
let sharedMailer: SecurityMailer | undefined;

/**
 * Assemble les dépendances des cas d'usage pour la requête en cours.
 *
 * @returns Les ports d'infrastructure.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si `LUEUR_SERVER_SECRET` est invalide.
 */
export async function createAuthDependencies(): Promise<AuthDependencies> {
  const environment = getServerEnvironment();
  const userClient = await createUserSupabaseClient();
  const serviceClient = createServiceSupabaseClient();
  const serverCrypto = await getServerCrypto();
  return {
    // Session et facteurs lus une fois par rendu de page (ADR 0034).
    authProvider: renderScopedAuthProvider(
      createSupabaseAuthProvider(userClient, sessionTokenIssuer(environment.SUPABASE_URL)),
    ),
    accounts: createSupabaseAccountRepository(userClient),
    pseudos: createSupabasePseudoRegistry(serviceClient),
    limiter: createAttemptLimiter(serviceClient),
    audit: createAuditLog(serviceClient),
    pwnedPasswords: createPwnedPasswordChecker({
      serverCrypto,
      apiUrl: environment.LUEUR_HIBP_API_URL,
    }),
    hasher: serverCrypto,
    timing: SYSTEM_TIMING,
    administration: createSupabaseAdministration(serviceClient),
    mfa: renderScopedMfaRegistry(createSupabaseMfaRegistry(serviceClient)),
    mailer: (sharedMailer ??= createSecurityMailer(environment)),
  };
}

/**
 * Lit le contexte de la requête en cours.
 *
 * Pourquoi l'heure du serveur (`new Date()`) et jamais celle du client : les
 * fenêtres de fraîcheur et l'âge du cookie d'appareil ne doivent dépendre
 * d'aucune valeur fournie par le navigateur.
 *
 * @returns IP normalisée, adresse du site et heure du serveur.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function readRequestContext(): Promise<RequestContext> {
  const environment = getServerEnvironment();
  const requestHeaders = await headers();
  return {
    clientIp: resolveClientIp(
      requestHeaders.get('x-forwarded-for'),
      environment.LUEUR_TRUST_PROXY,
      environment.LUEUR_TRUSTED_PROXY_HOPS,
    ),
    siteUrl: environment.LUEUR_SITE_URL.replace(/\/+$/, ''),
    now: new Date(),
  };
}

/**
 * Nom lisible de l'appareil de la requête (navigateur et système).
 *
 * @returns Par exemple « Firefox sur Linux ».
 */
export async function readDeviceName(): Promise<string> {
  return deviceNameFromUserAgent((await headers()).get('user-agent'));
}

/**
 * Valeur du cookie d'appareil connu, s'il est présent.
 *
 * @returns Le jeton, ou `undefined`.
 */
export async function readDeviceCookie(): Promise<string | undefined> {
  return (await cookies()).get(DEVICE_COOKIE_NAME)?.value;
}

/**
 * Pose le cookie d'appareil connu (httpOnly, Secure, SameSite=Strict, 90 jours).
 *
 * Limite assumée (relecture 3b, N9 ; ADR 0009) : ce cookie n'est pas révoqué
 * après un changement de mot de passe. Il reste valable jusqu'à 90 jours, mais
 * n'ouvre qu'une exemption du verrou par identifiant, avec son propre
 * compteur, jamais une session.
 *
 * @param token - Jeton émis par `issueDeviceCookie`.
 */
export async function writeDeviceCookie(token: string): Promise<void> {
  (await cookies()).set(DEVICE_COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    // Strict : ce cookie ne sert qu'aux formulaires du site lui-même.
    sameSite: 'strict',
    path: '/',
    maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
  });
}
