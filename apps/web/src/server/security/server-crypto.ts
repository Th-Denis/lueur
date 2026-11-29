/**
 * Accès partagé aux fonctions crypto du serveur (`@lueur/crypto/server`),
 * initialisées une seule fois par processus avec le secret du serveur.
 *
 * Pourquoi un cache : charger libsodium (WebAssembly) et dériver les clés à
 * chaque requête serait inutilement coûteux ; les clés ne changent qu'au
 * redémarrage (rotation du secret).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { loadServerCrypto, type ServerCrypto } from '@lueur/crypto/server';

import { getServerEnvironment } from '../config/environment';

/** Promesse partagée d'initialisation. */
let serverCryptoPromise: Promise<ServerCrypto> | undefined;

/**
 * Renvoie les fonctions crypto du serveur.
 *
 * @returns Les fonctions liées aux clés du serveur.
 * @throws {ServerConfigurationError} si une variable d'environnement manque ou
 *   est invalide (levée de façon synchrone, par `getServerEnvironment`).
 * @throws {CryptoError} `INVALID_INPUT` si `LUEUR_SERVER_SECRET` n'est pas un
 *   base64 strict de 32 octets (promesse rejetée).
 * @example
 * ```ts
 * const serverCrypto = await getServerCrypto();
 * const ipHash = serverCrypto.hashAuditIp(clientIp);
 * ```
 */
export function getServerCrypto(): Promise<ServerCrypto> {
  serverCryptoPromise ??= loadServerCrypto(getServerEnvironment().LUEUR_SERVER_SECRET).catch(
    (error: unknown) => {
      // Un échec ne doit pas rester en cache : la prochaine requête réessaiera.
      serverCryptoPromise = undefined;
      throw error;
    },
  );
  return serverCryptoPromise;
}
