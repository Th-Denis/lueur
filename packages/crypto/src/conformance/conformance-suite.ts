/**
 * Suite de conformité de @lueur/crypto, exécutable sur toutes les plateformes.
 *
 * Rôle (plan de développement, étape 2) : prouver que le web et le mobile
 * produisent et lisent exactement les mêmes octets. La même suite s'exécute :
 * - dans Node (Vitest) : `conformance-suite.test.ts` ;
 * - dans Chromium (Vitest en mode navigateur) : `pnpm test:browser` ;
 * - dans l'application Expo sur iOS et Android : écran de conformité, vérifié
 *   par un flow Maestro.
 *
 * Elle ne dépend d'aucun framework de test : chaque vérification renvoie un
 * résultat nommé. Les messages d'échec ne contiennent jamais de clé ni de
 * donnée déchiffrée (règle 5), seulement le code d'erreur.
 */
import { createLueurCrypto } from '../api';
import { fromHex, toHex, utf8 } from '../bytes';
import { CryptoError } from '../errors';
import type { SealedGrant } from '../item';
import { unwrapContentKey } from '../key-wrapping';
import type { UserKeyPairs } from '../keys';
import { DEVICE_TRANSFER_VECTORS } from './device-transfer-vectors';
import { decryptMedia } from '../media';
import { signItemForRecipient, type ItemSignatureFields } from '../signature';
import { loadSodiumBackend } from '../sodium/backend';
import type { SodiumBackend } from '../sodium/sodium-backend';
import { INTEROP_INPUTS } from './interop-inputs';
import { INTEROP_VECTORS } from './interop-vectors';

/** Résultat d'une vérification. */
export interface ConformanceCheck {
  /** Nom lisible de la vérification. */
  readonly name: string;
  /** `true` si la vérification a réussi. */
  readonly passed: boolean;
  /** Raison de l'échec (code d'erreur ou valeur attendue), sans secret. */
  readonly detail?: string;
}

/** Rapport complet d'une exécution de la suite. */
export interface ConformanceReport {
  /** Implémentation libsodium testée. */
  readonly backendName: SodiumBackend['name'];
  /** Toutes les vérifications, dans l'ordre. */
  readonly checks: readonly ConformanceCheck[];
  /** `true` si toutes les vérifications ont réussi. */
  readonly passed: boolean;
}

/** Erreur d'assertion interne à la suite (jamais exposée hors du rapport). */
class ConformanceFailure extends Error {}

/**
 * Lève une erreur si une condition est fausse.
 *
 * @param condition - Condition attendue.
 * @param detail - Description de l'écart, sans secret.
 */
function check(condition: boolean, detail: string): asserts condition {
  if (!condition) {
    throw new ConformanceFailure(detail);
  }
}

/**
 * Vérifie qu'une fonction échoue avec le code d'erreur attendu.
 *
 * @param action - Opération qui doit échouer.
 * @param code - Code `CryptoError` attendu.
 */
function expectCryptoError(action: () => unknown, code: CryptoError['code']): void {
  try {
    action();
  } catch (error) {
    check(error instanceof CryptoError && error.code === code, `${code} attendu`);
    return;
  }
  throw new ConformanceFailure(`${code} attendu, aucune erreur levée`);
}

/**
 * Inverse le bit de poids faible d'un octet, pour simuler une altération.
 *
 * @param bytes - Tableau modifié en place.
 * @param index - Position de l'octet à altérer.
 */
function flipLowestBit(bytes: Uint8Array, index: number): void {
  // subarray + forEach : aucun accès indexé pouvant valoir `undefined`.
  bytes.subarray(index, index + 1).forEach((value, position, target) => {
    target[position] = value ^ 1;
  });
}

/**
 * Exécute une vérification et capture son résultat.
 *
 * @param name - Nom de la vérification.
 * @param run - Corps de la vérification.
 * @returns Le résultat, réussi ou non.
 */
function runCheck(name: string, run: () => void): ConformanceCheck {
  try {
    run();
    return { name, passed: true };
  } catch (error) {
    // Seuls le type et le code de l'erreur sont rapportés, jamais de donnée.
    const detail =
      error instanceof ConformanceFailure
        ? error.message
        : error instanceof CryptoError
          ? `CryptoError ${error.code}`
          : error instanceof Error
            ? error.name
            : 'erreur inconnue';
    return { name, passed: false, detail };
  }
}

/**
 * Exécute toute la suite sur une implémentation donnée.
 *
 * Les vérifications ne lèvent jamais : chaque échec est consigné dans le
 * rapport. Seule la préparation (paires de clés déterministes, décodage des
 * vecteurs) peut lever, si l'implémentation est inutilisable.
 *
 * @param sodium - Implémentation libsodium à tester.
 * @returns Le rapport détaillé.
 * @throws Toute erreur levée pendant la préparation, avant la première
 *   vérification (implémentation libsodium défaillante).
 * @example
 * ```ts
 * const report = runConformanceSuiteWith(await loadSodiumBackend());
 * expect(report.checks.filter((c) => !c.passed)).toEqual([]);
 * ```
 */
export function runConformanceSuiteWith(sodium: SodiumBackend): ConformanceReport {
  const crypto = createLueurCrypto(sodium);
  const recipient: UserKeyPairs = {
    encryption: sodium.boxSeedKeyPair(INTEROP_INPUTS.recipientSeed),
    signing: sodium.signSeedKeyPair(INTEROP_INPUTS.recipientSeed),
  };
  const sender: UserKeyPairs = {
    encryption: sodium.boxSeedKeyPair(INTEROP_INPUTS.senderSeed),
    signing: sodium.signSeedKeyPair(INTEROP_INPUTS.senderSeed),
  };
  const fields: ItemSignatureFields = {
    ...INTEROP_INPUTS.item,
    photoHash: fromHex(INTEROP_VECTORS.photoHash),
    thumbnailHash: fromHex(INTEROP_VECTORS.thumbnailHash),
  };
  const grant: SealedGrant = {
    recipientId: INTEROP_INPUTS.recipientId,
    wrappedKey: fromHex(INTEROP_VECTORS.wrappedKey),
    signature: fromHex(INTEROP_VECTORS.grantSignature),
  };
  /** Paramètres d'ouverture de la photo du web, par le destinataire. */
  const openPhoto = {
    fields,
    grant,
    part: 'photo' as const,
    envelope: fromHex(INTEROP_VECTORS.photoEnvelope),
    recipientId: INTEROP_INPUTS.recipientId,
    recipientEncryptionKeyPair: recipient.encryption,
    senderSigningPublicKey: sender.signing.publicKey,
    expected: {
      itemId: INTEROP_INPUTS.item.itemId,
      calendarId: INTEROP_INPUTS.item.calendarId,
      senderId: INTEROP_INPUTS.item.senderId,
    },
    minimumRevision: 1,
  };
  const backupKdf = {
    algorithm: 'argon2id13' as const,
    opsLimit: INTEROP_VECTORS.keyBackupOpsLimit,
    memLimitBytes: INTEROP_VECTORS.keyBackupMemLimitBytes,
    salt: fromHex(INTEROP_VECTORS.backupSaltHex),
  };

  const checks: ConformanceCheck[] = [
    runCheck('Ed25519 : vecteur RFC 8032 TEST 1', () => {
      const pair = sodium.signSeedKeyPair(
        fromHex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'),
      );
      check(
        toHex(sodium.signDetached(new Uint8Array(0), pair.privateKey)) ===
          'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
        'signature RFC 8032 différente',
      );
    }),

    runCheck('BLAKE2b : vecteur RFC 7693', () => {
      check(
        toHex(sodium.genericHash(64, utf8('abc'))) ===
          'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923',
        'empreinte RFC 7693 différente',
      );
    }),

    runCheck('Clés déterministes identiques au web', () => {
      check(
        toHex(sender.encryption.publicKey) === INTEROP_VECTORS.senderBoxPublicKey,
        'X25519 expéditeur',
      );
      check(
        toHex(sender.signing.publicKey) === INTEROP_VECTORS.senderSignPublicKey,
        'Ed25519 expéditeur',
      );
      check(
        toHex(recipient.encryption.publicKey) === INTEROP_VECTORS.recipientBoxPublicKey,
        'X25519 destinataire',
      );
      check(
        toHex(recipient.signing.publicKey) === INTEROP_VECTORS.recipientSignPublicKey,
        'Ed25519 destinataire',
      );
    }),

    runCheck('Empreinte de sécurité identique au web', () => {
      const groups = crypto
        .computeKeyFingerprint({
          userId: INTEROP_INPUTS.recipientId,
          publicKeys: crypto.getPublicKeys(recipient),
        })
        .groups.join(' ');
      check(groups === INTEROP_VECTORS.recipientFingerprint, 'empreinte différente');
    }),

    runCheck('Argon2id (3 passes, 64 Mio) identique au web', () => {
      const output = sodium.pwhashArgon2id(
        32,
        utf8(INTEROP_INPUTS.recoveryPhrase),
        INTEROP_INPUTS.argon2idSalt,
        INTEROP_VECTORS.keyBackupOpsLimit,
        INTEROP_VECTORS.keyBackupMemLimitBytes,
      );
      check(toHex(output) === INTEROP_VECTORS.argon2idOutput, 'clé dérivée différente');
    }),

    runCheck('Ouverture d’une photo et d’une miniature scellées sur le web', () => {
      const photo = crypto.openItemMedia(openPhoto);
      check(toHex(photo) === toHex(utf8(INTEROP_INPUTS.photoText)), 'photo différente');
      const thumbnail = crypto.openItemMedia({
        ...openPhoto,
        part: 'thumbnail',
        envelope: fromHex(INTEROP_VECTORS.thumbnailEnvelope),
      });
      check(toHex(thumbnail) === toHex(utf8(INTEROP_INPUTS.thumbnailText)), 'miniature différente');
    }),

    runCheck('Reproduction de la signature du web (Ed25519 déterministe)', () => {
      const signature = signItemForRecipient(sodium, fields, grant, sender.signing.privateKey);
      check(toHex(signature) === INTEROP_VECTORS.grantSignature, 'signature différente');
    }),

    runCheck('Restauration d’une sauvegarde de clés créée sur le web', () => {
      const restored = crypto.restoreKeyBackup({
        backup: { envelope: fromHex(INTEROP_VECTORS.keyBackupEnvelope), kdfParams: backupKdf },
        // Saisie sans accents ni majuscules : la normalisation doit être identique.
        recoveryPhrase: INTEROP_INPUTS.recoveryPhrase
          .normalize('NFKD')
          .replace(/\p{M}/gu, '')
          .toUpperCase(),
        userId: INTEROP_INPUTS.recipientId,
      });
      check(
        toHex(restored.encryption.privateKey) === toHex(recipient.encryption.privateKey),
        'clé X25519',
      );
      check(
        toHex(restored.signing.privateKey) === toHex(recipient.signing.privateKey),
        'clé Ed25519',
      );
    }),

    runCheck('Scellement et ouverture complets sur cette plateforme', () => {
      const keys = crypto.generateUserKeyPairs();
      const sealed = crypto.sealItem({
        ...INTEROP_INPUTS.item,
        photo: utf8(INTEROP_INPUTS.photoText),
        thumbnail: utf8(INTEROP_INPUTS.thumbnailText),
        recipients: [
          {
            recipientId: INTEROP_INPUTS.recipientId,
            encryptionPublicKey: keys.encryption.publicKey,
          },
        ],
        senderSigningPrivateKey: sender.signing.privateKey,
      });
      const [myGrant] = sealed.grants;
      check(myGrant !== undefined, 'aucun accès scellé');
      const photo = crypto.openItemMedia({
        ...openPhoto,
        fields: sealed.fields,
        grant: myGrant,
        envelope: sealed.photoEnvelope,
        recipientEncryptionKeyPair: keys.encryption,
      });
      check(toHex(photo) === toHex(utf8(INTEROP_INPUTS.photoText)), 'aller-retour');
      check(crypto.generateRecoveryPhrase().length === 12, 'phrase de 12 mots');
    }),

    runCheck('Accès donné après coup à un nouveau destinataire (étape 5c-2)', () => {
      // L'expéditeur scelle pour lui-même, puis donne l'accès à un nouveau
      // destinataire à partir de SON accès, sans rechiffrer la photo.
      const newcomer = crypto.generateUserKeyPairs();
      const sealed = crypto.sealItem({
        ...INTEROP_INPUTS.item,
        photo: utf8(INTEROP_INPUTS.photoText),
        thumbnail: utf8(INTEROP_INPUTS.thumbnailText),
        recipients: [
          {
            recipientId: INTEROP_INPUTS.item.senderId,
            encryptionPublicKey: sender.encryption.publicKey,
          },
        ],
        senderSigningPrivateKey: sender.signing.privateKey,
      });
      const [senderGrant] = sealed.grants;
      check(senderGrant !== undefined, 'aucun accès de l’expéditeur');
      const extendInput = {
        expected: openPhoto.expected,
        fields: sealed.fields,
        senderGrant,
        senderEncryptionKeyPair: sender.encryption,
        senderSigningKeyPair: sender.signing,
        minimumRevision: 1,
        recipient: {
          recipientId: INTEROP_INPUTS.recipientId,
          encryptionPublicKey: newcomer.encryption.publicKey,
        },
      };
      const grant = crypto.extendItemGrant(extendInput);
      // Le nouveau destinataire ouvre la photo par le chemin ordinaire : un
      // accès donné après coup doit être indiscernable d'un accès donné à
      // l'envoi, sur toutes les plateformes.
      const photo = crypto.openItemMedia({
        ...openPhoto,
        fields: sealed.fields,
        grant,
        envelope: sealed.photoEnvelope,
        recipientEncryptionKeyPair: newcomer.encryption,
      });
      check(toHex(photo) === toHex(utf8(INTEROP_INPUTS.photoText)), 'aller-retour');
      // Champs altérés par le serveur : la signature de l'expéditeur échoue
      // avant toute ouverture de clé.
      expectCryptoError(
        () =>
          crypto.extendItemGrant({
            ...extendInput,
            fields: { ...sealed.fields, revealLocal: '2026-12-02T00:00:00' },
          }),
        'INVALID_SIGNATURE',
      );
    }),

    runCheck('Refus d’un item altéré ou rejoué', () => {
      const tamperedEnvelope = fromHex(INTEROP_VECTORS.photoEnvelope);
      flipLowestBit(tamperedEnvelope, 30);
      expectCryptoError(
        () => crypto.openItemMedia({ ...openPhoto, envelope: tamperedEnvelope }),
        'INVALID_SIGNATURE',
      );
      const tamperedSignature = fromHex(INTEROP_VECTORS.grantSignature);
      flipLowestBit(tamperedSignature, 0);
      expectCryptoError(
        () =>
          crypto.openItemMedia({ ...openPhoto, grant: { ...grant, signature: tamperedSignature } }),
        'INVALID_SIGNATURE',
      );
      expectCryptoError(
        () =>
          crypto.openItemMedia({
            ...openPhoto,
            envelope: fromHex(INTEROP_VECTORS.thumbnailEnvelope),
          }),
        'INVALID_SIGNATURE',
      );
      expectCryptoError(
        () =>
          crypto.openItemMedia({ ...openPhoto, minimumRevision: INTEROP_INPUTS.item.revision + 1 }),
        'STALE_REVISION',
      );
      // Item authentique mais pas celui de la case affichée.
      expectCryptoError(
        () =>
          crypto.openItemMedia({
            ...openPhoto,
            expected: { ...openPhoto.expected, calendarId: INTEROP_INPUTS.recipientId },
          }),
        'INVALID_SIGNATURE',
      );
    }),

    // Chemins d'erreur de la bibliothèque native, exercés nulle part ailleurs
    // (backend.native.ts est hors de la couverture Node).
    runCheck('Refus natif : clé enveloppée pour un autre, chiffré altéré', () => {
      expectCryptoError(
        () => unwrapContentKey(sodium, grant.wrappedKey, sender.encryption),
        'DECRYPTION_FAILED',
      );
      const contentKey = unwrapContentKey(sodium, grant.wrappedKey, recipient.encryption);
      const tampered = fromHex(INTEROP_VECTORS.photoEnvelope);
      flipLowestBit(tampered, 30);
      expectCryptoError(
        () =>
          decryptMedia(sodium, tampered, {
            itemId: fields.itemId,
            revision: fields.revision,
            part: 'photo',
            contentKey,
          }),
        'DECRYPTION_FAILED',
      );
      sodium.wipe(contentKey);
    }),

    // Étape 5b : titre de calendrier sur les primitives de cette plateforme :
    // aller-retour (remplissage, scellé, signature), refus d'un scellé altéré
    // (la signature couvre son empreinte) et d'une révision déjà dépassée.
    runCheck('Titre de calendrier : scellement, ouverture et refus', () => {
      const titleInput = {
        calendarId: INTEROP_INPUTS.item.calendarId,
        ownerId: INTEROP_INPUTS.senderId,
        titleRevision: 1,
        title: 'Calendrier de l’Avent 🎄',
        members: [
          {
            memberId: INTEROP_INPUTS.recipientId,
            encryptionPublicKey: recipient.encryption.publicKey,
          },
        ],
        ownerSigningPrivateKey: sender.signing.privateKey,
      };
      const [copy] = crypto.sealCalendarTitle(titleInput);
      check(copy !== undefined, 'aucune copie du titre');
      const openTitle = {
        expected: { calendarId: titleInput.calendarId, ownerId: titleInput.ownerId },
        titleRevision: 1,
        copy,
        memberId: INTEROP_INPUTS.recipientId,
        memberEncryptionKeyPair: recipient.encryption,
        ownerSigningPublicKey: sender.signing.publicKey,
        minimumTitleRevision: 1,
      };
      check(crypto.openCalendarTitle(openTitle) === titleInput.title, 'aller-retour du titre');
      const tampered = copy.sealedTitle.slice();
      flipLowestBit(tampered, 100);
      expectCryptoError(
        () => crypto.openCalendarTitle({ ...openTitle, copy: { ...copy, sealedTitle: tampered } }),
        'INVALID_SIGNATURE',
      );
      expectCryptoError(
        () => crypto.openCalendarTitle({ ...openTitle, minimumTitleRevision: 2 }),
        'STALE_REVISION',
      );
    }),

    runCheck('Transfert entre appareils (ADR 0047) : crypto_kx, code et enveloppe du web', () => {
      if (!sodium.keyExchangeAvailable) {
        // Mobile : crypto_kx absent de react-native-libsodium, transfert
        // réservé au web (ADR 0047) ; seul le refus explicite est vérifié.
        expectCryptoError(() => crypto.createDeviceTransferKeyPair(), 'OPERATION_FAILED');
        return;
      }
      const vectors = DEVICE_TRANSFER_VECTORS;
      const targetKeyPair = sodium.kxSeedKeyPair(new Uint8Array(32).fill(vectors.targetSeedByte));
      const sourceKeyPair = sodium.kxSeedKeyPair(new Uint8Array(32).fill(vectors.sourceSeedByte));
      check(toHex(targetKeyPair.publicKey) === vectors.targetPublicKey, 'clé kx de la cible');
      check(toHex(sourceKeyPair.publicKey) === vectors.sourcePublicKey, 'clé kx de la source');
      const session = crypto.deviceTransferSessionForTarget({
        userId: INTEROP_INPUTS.recipientId,
        transferId: vectors.transferId,
        targetKeyPair,
        sourcePublicKey: sourceKeyPair.publicKey,
      });
      check(session.confirmationCode === vectors.confirmationCode, 'code de confirmation');
      const keys = crypto.openDeviceTransfer(session, fromHex(vectors.envelope));
      check(
        toHex(keys.signing.publicKey) === INTEROP_VECTORS.recipientSignPublicKey &&
          toHex(keys.encryption.publicKey) === INTEROP_VECTORS.recipientBoxPublicKey,
        'clés transférées différentes',
      );
      const tampered = fromHex(vectors.envelope);
      flipLowestBit(tampered, 60);
      expectCryptoError(() => crypto.openDeviceTransfer(session, tampered), 'DECRYPTION_FAILED');
      crypto.wipeDeviceTransferSession(session);
    }),

    runCheck('Refus d’une phrase de récupération fausse', () => {
      expectCryptoError(
        () =>
          crypto.restoreKeyBackup({
            backup: { envelope: fromHex(INTEROP_VECTORS.keyBackupEnvelope), kdfParams: backupKdf },
            // Phrase valide (12 mots de la liste) mais différente.
            recoveryPhrase: INTEROP_INPUTS.recoveryPhrase.replace('abaisser', 'abandon'),
            userId: INTEROP_INPUTS.recipientId,
          }),
        'DECRYPTION_FAILED',
      );
    }),
  ];

  return { backendName: sodium.name, checks, passed: checks.every((result) => result.passed) };
}

/**
 * Charge libsodium pour la plateforme courante et exécute la suite.
 *
 * @returns Le rapport détaillé.
 * @throws La promesse est rejetée si libsodium ne peut pas être chargé ou si
 *   la préparation de la suite échoue (voir `runConformanceSuiteWith`).
 * @example
 * ```ts
 * const report = await runConformanceSuite();
 * console.log(report.passed ? 'CONFORMITÉ OK' : 'CONFORMITÉ ÉCHEC');
 * ```
 */
export async function runConformanceSuite(): Promise<ConformanceReport> {
  return runConformanceSuiteWith(await loadSodiumBackend());
}
