/**
 * Générateur des vecteurs d'interopérabilité (interop-vectors.ts).
 *
 * Rôle : produire, avec l'implémentation web, un item scellé et une
 * sauvegarde de clés à partir de clés déterministes, puis les figer dans le
 * dépôt. La suite de conformité vérifie ensuite que chaque plateforme (Node,
 * navigateur, iOS, Android) les ouvre et les vérifie à l'identique.
 *
 * Pourquoi un « test » ignoré par défaut : Vitest sait exécuter le TypeScript
 * du paquet tel quel. Ce fichier ne s'exécute que via
 * `pnpm --filter @lueur/crypto vectors:generate` (pnpm renseigne alors
 * `npm_lifecycle_event`), jamais dans la CI. Régénérer les vecteurs n'est
 * justifié que pour une nouvelle version de format.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { it } from 'vitest';

import { createLueurCrypto } from '../api';
import { toHex, utf8 } from '../bytes';
import { loadTestBackend } from '../test-support';
import { INTEROP_INPUTS } from './interop-inputs';

const SHOULD_GENERATE = process.env['npm_lifecycle_event'] === 'vectors:generate';

it.runIf(SHOULD_GENERATE)('génère les vecteurs d’interopérabilité', async () => {
  const sodium = await loadTestBackend();
  const crypto = createLueurCrypto(sodium);
  const sender = {
    encryption: sodium.boxSeedKeyPair(INTEROP_INPUTS.senderSeed),
    signing: sodium.signSeedKeyPair(INTEROP_INPUTS.senderSeed),
  };
  const recipient = {
    encryption: sodium.boxSeedKeyPair(INTEROP_INPUTS.recipientSeed),
    signing: sodium.signSeedKeyPair(INTEROP_INPUTS.recipientSeed),
  };

  const sealed = crypto.sealItem({
    ...INTEROP_INPUTS.item,
    photo: utf8(INTEROP_INPUTS.photoText),
    thumbnail: utf8(INTEROP_INPUTS.thumbnailText),
    recipients: [
      {
        recipientId: INTEROP_INPUTS.recipientId,
        encryptionPublicKey: recipient.encryption.publicKey,
      },
    ],
    senderSigningPrivateKey: sender.signing.privateKey,
  });
  const [grant] = sealed.grants;
  if (grant === undefined) {
    throw new Error('aucun accès scellé');
  }
  const backup = crypto.createKeyBackup({
    keys: recipient,
    recoveryPhrase: INTEROP_INPUTS.recoveryPhrase,
    userId: INTEROP_INPUTS.recipientId,
  });
  const argon2id = sodium.pwhashArgon2id(
    32,
    utf8(INTEROP_INPUTS.recoveryPhrase),
    INTEROP_INPUTS.argon2idSalt,
    backup.kdfParams.opsLimit,
    backup.kdfParams.memLimitBytes,
  );

  const vectors = {
    senderBoxPublicKey: toHex(sender.encryption.publicKey),
    senderSignPublicKey: toHex(sender.signing.publicKey),
    recipientBoxPublicKey: toHex(recipient.encryption.publicKey),
    recipientSignPublicKey: toHex(recipient.signing.publicKey),
    recipientFingerprint: crypto
      .computeKeyFingerprint({
        userId: INTEROP_INPUTS.recipientId,
        publicKeys: crypto.getPublicKeys(recipient),
      })
      .groups.join(' '),
    photoHash: toHex(sealed.fields.photoHash),
    thumbnailHash: toHex(sealed.fields.thumbnailHash),
    photoEnvelope: toHex(sealed.photoEnvelope),
    thumbnailEnvelope: toHex(sealed.thumbnailEnvelope),
    wrappedKey: toHex(grant.wrappedKey),
    grantSignature: toHex(grant.signature),
    keyBackupEnvelope: toHex(backup.envelope),
    backupSaltHex: toHex(backup.kdfParams.salt),
    keyBackupOpsLimit: backup.kdfParams.opsLimit,
    keyBackupMemLimitBytes: backup.kdfParams.memLimitBytes,
    argon2idOutput: toHex(argon2id),
  };

  const header = `/**
 * Vecteurs d'interopérabilité de @lueur/crypto — FICHIER GÉNÉRÉ, NE PAS MODIFIER.
 *
 * Produits par libsodium-wrappers-sumo (web) via generate-interop-vectors.test.ts,
 * à partir des entrées fixes de interop-inputs.ts. Toute plateforme doit les
 * ouvrir et les vérifier à l'identique (suite de conformité).
 * Régénérer uniquement pour une nouvelle version de format (ADR 0007).
 */
`;
  writeFileSync(
    path.join(import.meta.dirname, 'interop-vectors.ts'),
    `${header}export const INTEROP_VECTORS = ${JSON.stringify(vectors, null, 2)} as const;\n`,
  );
});
