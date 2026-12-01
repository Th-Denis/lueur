/**
 * Schémas Zod des échanges de clés entre le navigateur et le serveur
 * (étape 3c-1) : publication du premier jeu de clés et de sa sauvegarde,
 * signature du défi de vérification de l'appareil.
 *
 * Les valeurs binaires voyagent en base64url (clés, sauvegarde, signature) ;
 * le sel Argon2id en hexadécimal minuscule, format du domaine SQL
 * `public.argon2id_kdf_params`. Chaque champ est décodé et sa taille vérifiée
 * ici par les cas d'usage du serveur (règle 13) ; la base revérifie tout.
 * Côté navigateur, ces valeurs ne sont pas saisies : elles sont produites par
 * `@lueur/crypto` et encodées par `@lueur/core`, sans passer par ces schémas.
 *
 * Depuis l'étape 4c, `base64UrlBytes` et `SIGNATURE_BYTES` servent aussi à la
 * vérification signée des clés d'un contact (`contacts/schemas.ts`).
 *
 * Tailles (format v1, ADR 0007) : clés publiques de 32 octets, sauvegarde de
 * 169 octets, signature Ed25519 de 64 octets, sel de 16 octets.
 *
 * Pourquoi redéclarer ces tailles au lieu de les importer de `@lueur/crypto` :
 * `@lueur/core` ne dépend d'aucun paquet de cryptographie. L'accord avec le
 * format v1 est garanti par les contraintes de la base (tailles exactes des
 * `bytea`) et par le test e2e de publication, qui envoie de vraies clés.
 *
 * Aucun de ces schémas ne transporte de secret : ni la phrase ni une clé
 * privée ne quittent le navigateur (règle 1). Les objets sont `.strict()` :
 * un champ inattendu (par exemple une clé privée envoyée par erreur) fait
 * échouer la validation au lieu d'être ignoré en silence.
 */
import { z } from 'zod';

import { base64UrlToBytes } from '../encoding/bytes';

/** Taille d'une clé publique X25519 ou Ed25519. */
export const PUBLIC_KEY_BYTES = 32;
/** Taille de la sauvegarde chiffrée v1. */
export const KEY_BACKUP_BYTES = 169;
/** Taille d'une signature Ed25519. */
export const SIGNATURE_BYTES = 64;
/** Taille d'un défi de vérification d'appareil. */
export const DEVICE_CHALLENGE_BYTES = 32;

/**
 * Champ binaire encodé en base64url, d'une taille exacte.
 *
 * Message d'erreur unique et neutre : il ne cite jamais la valeur reçue
 * (règle 5).
 *
 * @param length - Nombre d'octets attendu.
 * @returns Le schéma, qui renvoie les octets décodés.
 * @example
 * ```ts
 * const signatureSchema = base64UrlBytes(SIGNATURE_BYTES); // 64 octets attendus
 * ```
 */
export function base64UrlBytes(length: number): z.ZodType<Uint8Array, string> {
  return (
    z
      .string({ error: 'Entrée invalide.' })
      // Longueur bornée AVANT le décodage : une chaîne démesurée est refusée
      // sans être parcourue (marge de 4 caractères au-delà de la taille exacte).
      .max(Math.ceil((length * 4) / 3) + 4, { error: 'Entrée invalide.' })
      .transform((value, context) => {
        const bytes = base64UrlToBytes(value);
        if (bytes?.length !== length) {
          context.addIssue({ code: 'custom', message: 'Entrée invalide.' });
          return z.NEVER;
        }
        return bytes;
      })
  );
}

/**
 * Paramètres Argon2id d'une sauvegarde : mêmes bornes que le domaine SQL
 * `public.argon2id_kdf_params` et que `@lueur/crypto` (3 à 10 passes, 64 à
 * 256 Mio, sel de 16 octets en hexadécimal minuscule). Pourquoi un plafond :
 * des paramètres démesurés bloqueraient l'appareil qui restaure la sauvegarde.
 */
export const kdfParamsSchema = z
  .object({
    algorithm: z.literal('argon2id13'),
    opsLimit: z.number().int().min(3).max(10),
    memLimitBytes: z.number().int().min(67_108_864).max(268_435_456),
    salt: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();

/**
 * Publication du premier jeu de clés et de sa sauvegarde chiffrée.
 *
 * @example
 * ```ts
 * const parsed = keyPublicationInputSchema.safeParse({
 *   encryptionPublicKey: bytesToBase64Url(keys.encryption.publicKey),
 *   signingPublicKey: bytesToBase64Url(keys.signing.publicKey),
 *   backupEnvelope: bytesToBase64Url(backup.envelope),
 *   kdfParams: { algorithm: 'argon2id13', opsLimit: 3, memLimitBytes: 67_108_864, salt: bytesToHex(salt) },
 * });
 * // parsed.data : clés et sauvegarde décodées en Uint8Array.
 * ```
 */
export const keyPublicationInputSchema = z
  .object({
    encryptionPublicKey: base64UrlBytes(PUBLIC_KEY_BYTES),
    signingPublicKey: base64UrlBytes(PUBLIC_KEY_BYTES),
    backupEnvelope: base64UrlBytes(KEY_BACKUP_BYTES),
    kdfParams: kdfParamsSchema,
  })
  .strict();

/**
 * Réponse au défi de vérification de l'appareil : le défi reçu (le serveur le
 * consomme : il doit être ouvert, de cette session, de moins de 5 minutes) et
 * sa signature. Le compte et la session ne figurent PAS dans le schéma : le
 * serveur les tire du JWT vérifié, jamais du client (ADR 0008, N3).
 *
 * @example
 * ```ts
 * deviceChallengeResponseSchema.safeParse({ challenge: issued.challenge, signature: bytesToBase64Url(signature) });
 * ```
 */
export const deviceChallengeResponseSchema = z
  .object({
    challenge: base64UrlBytes(DEVICE_CHALLENGE_BYTES),
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/**
 * Identifiant de passkey (ADR 0032) : base64url de `rawId`, 16 à 1023 octets,
 * soit 22 à 1364 caractères ; même contrôle que le domaine SQL
 * `public.passkey_credential_id` et que `@lueur/crypto`.
 */
export const passkeyCredentialIdSchema = z
  .string({ error: 'Entrée invalide.' })
  .regex(/^[A-Za-z0-9_-]{22,1364}$/, { error: 'Entrée invalide.' });

/**
 * Enregistrement d'une sauvegarde par passkey (ADR 0032) : identifiant de la
 * passkey, enveloppe chiffrée par le navigateur (même taille que la
 * sauvegarde par phrase) et clé publique de signature du jeu de clés chiffré.
 * Le compte et la session viennent du JWT vérifié, jamais du client.
 *
 * @example
 * ```ts
 * passkeyBackupInputSchema.safeParse({ credentialId, envelope: bytesToBase64Url(envelope), signingPublicKey: bytesToBase64Url(keys.signing.publicKey) });
 * ```
 */
export const passkeyBackupInputSchema = z
  .object({
    credentialId: passkeyCredentialIdSchema,
    envelope: base64UrlBytes(KEY_BACKUP_BYTES),
    signingPublicKey: base64UrlBytes(PUBLIC_KEY_BYTES),
  })
  .strict();

/** Retrait d'une passkey : son identifiant seul. */
export const passkeyRemovalInputSchema = z
  .object({ credentialId: passkeyCredentialIdSchema })
  .strict();

/** Entrée validée d'une publication de clés. */
export type KeyPublicationInput = z.infer<typeof keyPublicationInputSchema>;
/** Entrée validée d'une réponse au défi. */
export type DeviceChallengeResponse = z.infer<typeof deviceChallengeResponseSchema>;
