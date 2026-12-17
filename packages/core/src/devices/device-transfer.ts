/**
 * Ajout d'un appareil par QR code (ADR 0047, PR B) : contenu du QR code
 * affiché par le nouvel appareil et schémas Zod des actions serveur du
 * transfert.
 *
 * Le QR code ne contient que des données publiques : l'identifiant du
 * transfert et la clé publique `crypto_kx` éphémère du nouvel appareil (la
 * « cible »). Il les transmet à l'appareil vérifié (la « source ») SANS passer
 * par le serveur : c'est ce qui rend la clé de la cible authentique (ADR 0047,
 * D2). Aucune adresse ni URL : un QR scanné par une autre application ne mène
 * nulle part.
 *
 * Format texte, versionné : `LUEUR-T1:<transfert>:<clé publique base64url>`.
 *
 * Pourquoi dans `@lueur/core` : le mobile lira et affichera le même QR code,
 * et les actions serveur valident les mêmes formes (règle 13). Aucune
 * cryptographie ici (règle 2) : la clé est produite et utilisée par
 * `@lueur/crypto`.
 */
import { encode } from 'uqr';
import { z } from 'zod';

import { bytesToBase64Url } from '../encoding/bytes';
import { base64UrlBytes, KEY_BACKUP_BYTES, PUBLIC_KEY_BYTES } from '../keys/schemas';

/** Préfixe du QR code d'un transfert, version 1 du format. */
export const DEVICE_TRANSFER_QR_PREFIX = 'LUEUR-T1:';

/**
 * Identifiant d'un transfert (`public.device_transfers.id`, UUID). La base
 * reste seule juge de son existence et de sa propriété.
 */
export const deviceTransferIdSchema = z.uuid({ error: 'Entrée invalide.' });

/** Clé publique `crypto_kx` éphémère (32 octets, base64url). */
const transferPublicKeySchema = base64UrlBytes(PUBLIC_KEY_BYTES);

/**
 * Ouverture d'un transfert par le nouvel appareil : sa clé publique
 * éphémère. Le compte et la session viennent du JWT vérifié.
 */
export const deviceTransferStartInputSchema = z
  .object({ targetPublicKey: transferPublicKeySchema })
  .strict();

/**
 * Jonction de l'appareil vérifié : le transfert et la clé de la cible lus
 * dans le QR code (la base vérifie qu'elle est bien celle du transfert), et
 * sa propre clé publique éphémère.
 */
export const deviceTransferJoinInputSchema = z
  .object({
    transferId: deviceTransferIdSchema,
    targetPublicKey: transferPublicKeySchema,
    sourcePublicKey: transferPublicKeySchema,
  })
  .strict();

/** Interrogation, relève ou annulation : l'identifiant du transfert seul. */
export const deviceTransferRefInputSchema = z
  .object({ transferId: deviceTransferIdSchema })
  .strict();

/**
 * Dépôt de l'enveloppe par l'appareil vérifié : enveloppe chiffrée (169
 * octets, même taille qu'une sauvegarde) et clé publique de signature du jeu
 * de clés chiffré, que le serveur compare au jeu actif.
 */
export const deviceTransferSealInputSchema = z
  .object({
    transferId: deviceTransferIdSchema,
    envelope: base64UrlBytes(KEY_BACKUP_BYTES),
    signingPublicKey: base64UrlBytes(PUBLIC_KEY_BYTES),
  })
  .strict();

/** Entrée validée de l'ouverture. */
export type DeviceTransferStartInput = z.infer<typeof deviceTransferStartInputSchema>;
/** Entrée validée de la jonction. */
export type DeviceTransferJoinInput = z.infer<typeof deviceTransferJoinInputSchema>;
/** Entrée validée du dépôt. */
export type DeviceTransferSealInput = z.infer<typeof deviceTransferSealInputSchema>;

/** Contenu décodé du QR code d'un transfert. */
export interface DeviceTransferQr {
  /** Identifiant du transfert. */
  readonly transferId: string;
  /** Clé publique éphémère du nouvel appareil (32 octets). */
  readonly targetPublicKey: Uint8Array;
}

/**
 * Texte du QR code d'un transfert.
 *
 * @param transferId - Identifiant renvoyé par l'ouverture.
 * @param targetPublicKey - Clé publique éphémère du nouvel appareil.
 * @returns Par exemple `LUEUR-T1:0190…:hXiPbq…`.
 * @example
 * ```ts
 * deviceTransferQrText(started.transferId, keyPair.publicKey);
 * ```
 */
export function deviceTransferQrText(transferId: string, targetPublicKey: Uint8Array): string {
  return `${DEVICE_TRANSFER_QR_PREFIX}${transferId}:${bytesToBase64Url(targetPublicKey)}`;
}

/**
 * Matrice du QR code d'un transfert (`true` = module noir), sans marge.
 *
 * Correction d'erreur « M » : lu sans peine sur un écran, même un peu de
 * biais ou avec un reflet.
 *
 * @param text - Texte de `deviceTransferQrText`.
 * @returns La matrice carrée.
 */
export function deviceTransferQrMatrix(text: string): boolean[][] {
  return encode(text, { ecc: 'M', border: 0 }).data;
}

/**
 * Lit le texte d'un QR code scanné.
 *
 * Tout autre QR code (kit de secours, adresse web…) est ignoré : la fonction
 * renvoie `null` sans rien en dire, et l'appelant continue de scanner.
 *
 * @param text - Texte lu par le scanner, ou `null`.
 * @returns Le transfert et la clé de la cible, ou `null`.
 * @example
 * ```ts
 * const scanned = parseDeviceTransferQr(jsQR(…)?.data ?? null);
 * ```
 */
export function parseDeviceTransferQr(text: string | null): DeviceTransferQr | null {
  // Longueur bornée avant tout découpage : préfixe, UUID, deux-points, clé.
  if (text?.startsWith(DEVICE_TRANSFER_QR_PREFIX) !== true || text.length > 120) {
    return null;
  }
  const parts = text.slice(DEVICE_TRANSFER_QR_PREFIX.length).split(':');
  if (parts.length !== 2) {
    return null;
  }
  const parsed = z
    .object({ transferId: deviceTransferIdSchema, targetPublicKey: transferPublicKeySchema })
    .safeParse({ transferId: parts[0], targetPublicKey: parts[1] });
  return parsed.success ? parsed.data : null;
}
