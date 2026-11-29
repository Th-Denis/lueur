/**
 * Web Worker de génération des clés (étape 3c-1), exécuté dans le navigateur.
 *
 * Rôle : générer, hors du fil principal, les paires de clés du compte, la
 * phrase de récupération de 12 mots et la sauvegarde chiffrée (Argon2id,
 * 3 passes, 64 Mio). Pourquoi un Worker : Argon2id prend plusieurs secondes ;
 * dans le fil principal, la page serait figée.
 *
 * Toute la cryptographie passe par `@lueur/crypto` (règle 2). Rien ne quitte
 * ce Worker vers le réseau : il ne répond qu'à la page qui l'a créé
 * (`postMessage`). La phrase et les clés privées ne sont jamais journalisées.
 *
 * Protocole :
 * - page → Worker : `{ userId }` ;
 * - Worker → page : `{ status: 'generated', … }` ou `{ status: 'failed' }`.
 *
 * Le Worker est chargé depuis notre origine (`worker-src 'self'` de la CSP).
 * libsodium y compile son WebAssembly, ce que la CSP du site autorise par
 * `'wasm-unsafe-eval'` (ADR 0011). Il est créé pour une génération, puis
 * terminé par la page.
 *
 * Limite : les 12 mots sont des chaînes JavaScript, que le moteur ne permet
 * pas d'effacer ; ils disparaissent avec le Worker et l'état de la page.
 */
import { loadLueurCrypto } from '@lueur/crypto';
import { z } from 'zod';

/**
 * Demande reçue de la page, validée avant usage (règle 13) : le compte, en
 * UUID, lié à la sauvegarde par ses données associées.
 */
const generationRequestSchema = z.object({ userId: z.uuid() }).strict();

/** Réponse envoyée à la page. */
export type GenerationResponse =
  | {
      readonly status: 'generated';
      readonly encryptionPublicKey: Uint8Array;
      readonly encryptionPrivateKey: Uint8Array;
      readonly signingPublicKey: Uint8Array;
      readonly signingPrivateKey: Uint8Array;
      readonly words: readonly string[];
      readonly checkPositions: readonly number[];
      readonly backupEnvelope: Uint8Array;
      readonly kdf: {
        readonly opsLimit: number;
        readonly memLimitBytes: number;
        readonly salt: Uint8Array;
      };
    }
  | { readonly status: 'failed' };

/** Portée globale du Worker, typée au minimum utile. */
const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (message: GenerationResponse, transfer: ArrayBufferLike[]) => void;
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

workerScope.onmessage = (event) => {
  if (!isFromOwnerPage(event)) {
    return;
  }
  void (async () => {
    try {
      // Hors du schéma, la demande échoue sans détail (catch ci-dessous).
      const request = generationRequestSchema.parse(event.data);
      const crypto = await loadLueurCrypto();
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
      const message: GenerationResponse = {
        status: 'generated',
        encryptionPublicKey: keys.encryption.publicKey,
        encryptionPrivateKey: keys.encryption.privateKey,
        signingPublicKey: keys.signing.publicKey,
        signingPrivateKey: keys.signing.privateKey,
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
      };
      // Tampons TRANSFÉRÉS à la page, pas copiés (relecture 3c-1, N3) : le
      // Worker ne garde aucune copie des clés privées. Les autres valeurs (clés
      // publiques, sauvegarde chiffrée, sel) ne sont pas secrètes.
      // Ensemble : un même tampon listé deux fois ferait échouer le transfert.
      workerScope.postMessage(message, [
        ...new Set([keys.encryption.privateKey.buffer, keys.signing.privateKey.buffer]),
      ]);
    } catch {
      // Aucun détail : l'erreur pourrait citer un paramètre.
      workerScope.postMessage({ status: 'failed' }, []);
    }
  })();
};
