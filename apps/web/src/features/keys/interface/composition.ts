/**
 * Racine de composition des clés (étape 3c-1) : assemble, pour la requête en
 * cours, les dépendances de l'authentification et les adaptateurs des clés.
 *
 * Deux clients Supabase, à rôles distincts : le client utilisateur (JWT de la
 * session, RLS) pour les clés, le client service_role pour les défis et
 * `mark_device_verified`. La clé service_role ne quitte jamais le serveur
 * (règle 4, `server-only`).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { getServerCrypto } from '../../../server/security/server-crypto';
import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { DeviceTransferDependencies } from '../application/device-transfers';
import type { PasskeyDependencies } from '../application/passkey-backups';
import type { KeyDependencies } from '../application/ports';
import {
  createSupabaseDeviceVerification,
  createSupabaseKeyRepository,
} from '../infrastructure/supabase-keys';
import { createSupabaseDeviceTransferStore } from '../infrastructure/supabase-device-transfers';
import { createSupabasePasskeyStore } from '../infrastructure/supabase-passkeys';

/**
 * Assemble les dépendances des cas d'usage des clés.
 *
 * @returns Les ports d'infrastructure.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function createKeyDependencies(): Promise<KeyDependencies> {
  const serverCrypto = await getServerCrypto();
  return {
    auth: await createAuthDependencies(),
    keys: createSupabaseKeyRepository(await createUserSupabaseClient()),
    verification: createSupabaseDeviceVerification(createServiceSupabaseClient()),
    challengeCrypto: serverCrypto,
  };
}

/**
 * Dépendances des sauvegardes par passkey (ADR 0032) : celles des clés, plus
 * le magasin des passkeys (fonctions service_role).
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function createPasskeyDependencies(): Promise<PasskeyDependencies> {
  return {
    ...(await createKeyDependencies()),
    passkeys: createSupabasePasskeyStore(
      createServiceSupabaseClient(),
      await createUserSupabaseClient(),
    ),
  };
}

/**
 * Dépendances de l'ajout d'un appareil par QR code (ADR 0047) : celles des
 * clés, plus le magasin des transferts (fonctions service_role).
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function createDeviceTransferDependencies(): Promise<DeviceTransferDependencies> {
  const serviceClient = createServiceSupabaseClient();
  return {
    ...(await createKeyDependencies()),
    transfers: createSupabaseDeviceTransferStore(
      serviceClient,
      createSupabasePasskeyStore(serviceClient, await createUserSupabaseClient()),
    ),
  };
}
