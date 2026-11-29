/**
 * Web Worker des clés (étapes 3c-1 et 3c-2), exécuté dans le navigateur.
 *
 * Deux demandes, chacune coûteuse à cause d'Argon2id (3 passes, 64 Mio) :
 * - `generate` (3c-1) : générer les paires de clés du compte, la phrase de
 *   récupération de 12 mots et la sauvegarde chiffrée ;
 * - `restore` (3c-2) : déchiffrer la sauvegarde remise par le serveur avec la
 *   phrase saisie, pour un nouvel appareil.
 * Pourquoi un Worker : Argon2id prend plusieurs secondes ; dans le fil
 * principal, la page serait figée.
 *
 * Toute la cryptographie passe par `@lueur/crypto` (règle 2). Rien ne quitte
 * ce Worker vers le réseau : il ne répond qu'à la page qui l'a créé
 * (`postMessage`). La phrase et les clés privées ne sont jamais journalisées.
 *
 * Protocole :
 * - page → Worker : `{ kind: 'generate', userId }` ou
 *   `{ kind: 'restore', userId, recoveryPhrase, envelope, kdf }` ;
 * - Worker → page : `{ status: 'generated', … }`, `{ status: 'restored', … }`,
 *   `{ status: 'invalid_phrase' }` (phrase mal formée), `{ status:
 *   'wrong_phrase' }` (phrase fausse ou sauvegarde d'un autre compte) ou
 *   `{ status: 'failed' }`.
 *
 * Le Worker est chargé depuis notre origine (`worker-src 'self'` de la CSP).
 * libsodium y compile son WebAssembly, ce que la CSP du site autorise par
 * `'wasm-unsafe-eval'` (ADR 0011). Il est créé pour une demande, puis
 * terminé par la page.
 *
 * Limite : les 12 mots sont des chaînes JavaScript, que le moteur ne permet
 * pas d'effacer ; ils disparaissent avec le Worker et l'état de la page.
 */
import { CryptoError, loadLueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { z } from 'zod';

/** Taille de l'enveloppe de sauvegarde v1. */
const BACKUP_ENVELOPE_BYTES = 169;

/**
 * Demandes reçues de la page, validées avant usage (règle 13). Le compte, en
 * UUID, lie la sauvegarde par ses données associées. Les bornes d'Argon2id
 * sont revérifiées par `@lueur/crypto` (`WEAK_KDF_PARAMETERS`).
 */
const workerRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('generate'), userId: z.uuid() }).strict(),
  z
    .object({
      kind: z.literal('restore'),
      userId: z.uuid(),
      // 12 mots d'au plus 8 lettres : bien moins de 300 caractères, même avec
      // des espaces en trop. La forme exacte est vérifiée par la crypto.
      recoveryPhrase: z.string().max(300),
      envelope: z.instanceof(Uint8Array).refine((bytes) => bytes.length === BACKUP_ENVELOPE_BYTES),
      kdf: z
        .object({
          opsLimit: z.number().int(),
          memLimitBytes: z.number().int(),
          salt: z.instanceof(Uint8Array),
        })
        .strict(),
    })
    .strict(),
]);

/** Clés privées et publiques, à plat pour le transfert. */
interface TransferredKeys {
  readonly encryptionPublicKey: Uint8Array;
  readonly encryptionPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly signingPrivateKey: Uint8Array;
}

/** Réponse envoyée à la page. */
export type WorkerResponse =
  | ({
      readonly status: 'generated';
      readonly words: readonly string[];
      readonly checkPositions: readonly number[];
      readonly backupEnvelope: Uint8Array;
      readonly kdf: {
        readonly opsLimit: number;
        readonly memLimitBytes: number;
        readonly salt: Uint8Array;
      };
    } & TransferredKeys)
  | ({ readonly status: 'restored' } & TransferredKeys)
  | { readonly status: 'invalid_phrase' }
  | { readonly status: 'wrong_phrase' }
  | { readonly status: 'failed' };

/** Portée globale du Worker, typée au minimum utile. */
const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (message: WorkerResponse, transfer: ArrayBufferLike[]) => void;
  location: { readonly origin: string };
};

/**
 * Vrai si le message vient de la page qui a créé ce Worker.
 *
 * Pourquoi : un Worker dédié ne reçoit que les messages de sa page, dont
 * l'événement porte une origine vide (canal implicite) ; on refuse tout de même
 * explicitement toute autre origine que la nôtre, par défense en profondeur
 * (alerte CodeQL `js/missing-origin-check`).
 *
 * @param event - Message reçu.
 * @returns `true` si l'origine est acceptable.
 */
function isFromOwnerPage(event: MessageEvent<unknown>): boolean {
  return event.origin === '' || event.origin === workerScope.location.origin;
}

/**
 * Met les clés à plat pour la réponse.
 *
 * @param keys - Paires de clés.
 * @returns Les quatre tampons.
 */
function flatten(keys: UserKeyPairs): TransferredKeys {
  return {
    encryptionPublicKey: keys.encryption.publicKey,
    encryptionPrivateKey: keys.encryption.privateKey,
    signingPublicKey: keys.signing.publicKey,
    signingPrivateKey: keys.signing.privateKey,
  };
}

/**
 * Tampons des clés privées, TRANSFÉRÉS à la page et non copiés (relecture
 * 3c-1, N3) : le Worker n'en garde aucune copie. Les autres valeurs (clés
 * publiques, sauvegarde chiffrée, sel) ne sont pas secrètes.
 * Ensemble : un même tampon listé deux fois ferait échouer le transfert.
 *
 * @param keys - Paires de clés.
 * @returns La liste de transfert.
 */
function privateBuffers(keys: UserKeyPairs): ArrayBufferLike[] {
  return [...new Set([keys.encryption.privateKey.buffer, keys.signing.privateKey.buffer])];
}

workerScope.onmessage = (event) => {
  if (!isFromOwnerPage(event)) {
    return;
  }
  void (async () => {
    try {
      // Hors du schéma, la demande échoue sans détail (catch ci-dessous).
      const request = workerRequestSchema.parse(event.data);
      const crypto = await loadLueurCrypto();
      if (request.kind === 'restore') {
        // Argon2id (quelques secondes), puis XChaCha20-Poly1305 : une phrase
        // fausse ou une sauvegarde d'un autre compte échoue à l'authentification.
        const keys = crypto.restoreKeyBackup({
          backup: {
            envelope: request.envelope,
            kdfParams: { algorithm: 'argon2id13', ...request.kdf },
          },
          recoveryPhrase: request.recoveryPhrase,
          userId: request.userId,
        });
        workerScope.postMessage({ status: 'restored', ...flatten(keys) }, privateBuffers(keys));
        return;
      }
      // Paires X25519 et Ed25519, puis phrase de 12 mots (132 bits).
      const keys = crypto.generateUserKeyPairs();
      const words = crypto.generateRecoveryPhrase();
      // Argon2id (quelques secondes) puis XChaCha20-Poly1305, liés au compte :
      // la raison d'être du Worker.
      const backup = crypto.createKeyBackup({
        keys,
        recoveryPhrase: words.join(' '),
        userId: request.userId,
      });
      workerScope.postMessage(
        {
          status: 'generated',
          ...flatten(keys),
          words,
          // Positions tirées ici, avec la phrase : la page n'a pas à charger
          // libsodium pour les obtenir.
          checkPositions: crypto.pickRecoveryPhraseCheck(),
          backupEnvelope: backup.envelope,
          kdf: {
            opsLimit: backup.kdfParams.opsLimit,
            memLimitBytes: backup.kdfParams.memLimitBytes,
            salt: backup.kdfParams.salt,
          },
        },
        privateBuffers(keys),
      );
    } catch (error) {
      // Seuls deux cas sont distingués, pour guider la saisie ; aucun détail
      // (l'erreur pourrait citer un paramètre).
      if (error instanceof CryptoError && error.code === 'INVALID_RECOVERY_PHRASE') {
        workerScope.postMessage({ status: 'invalid_phrase' }, []);
        return;
      }
      if (error instanceof CryptoError && error.code === 'DECRYPTION_FAILED') {
        workerScope.postMessage({ status: 'wrong_phrase' }, []);
        return;
      }
      workerScope.postMessage({ status: 'failed' }, []);
    }
  })();
};
