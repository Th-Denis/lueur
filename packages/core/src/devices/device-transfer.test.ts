/**
 * Tests du QR code et des schémas du transfert entre appareils (ADR 0047).
 */
import { describe, expect, it } from 'vitest';

import { bytesToBase64Url } from '../encoding/bytes';
import {
  DEVICE_TRANSFER_QR_PREFIX,
  deviceTransferJoinInputSchema,
  deviceTransferQrMatrix,
  deviceTransferQrText,
  deviceTransferRefInputSchema,
  deviceTransferSealInputSchema,
  deviceTransferStartInputSchema,
  parseDeviceTransferQr,
} from './device-transfer';

const TRANSFER_ID = '0190f8f6-0000-7000-8000-00000000d7a5';
const KEY = new Uint8Array(32).fill(7);
const KEY_TEXT = bytesToBase64Url(KEY);

describe('QR code du transfert', () => {
  it('fait l’aller-retour texte → transfert et clé', () => {
    const text = deviceTransferQrText(TRANSFER_ID, KEY);
    expect(text).toBe(`${DEVICE_TRANSFER_QR_PREFIX}${TRANSFER_ID}:${KEY_TEXT}`);
    const parsed = parseDeviceTransferQr(text);
    expect(parsed?.transferId).toBe(TRANSFER_ID);
    expect(Array.from(parsed?.targetPublicKey ?? [])).toEqual(Array.from(KEY));
  });

  it.each([
    ['absent', null],
    ['autre QR (kit de secours)', 'abaisser abandon abdiquer'],
    ['adresse web', 'https://exemple.fr'],
    ['sans clé', `${DEVICE_TRANSFER_QR_PREFIX}${TRANSFER_ID}`],
    ['champ en trop', `${DEVICE_TRANSFER_QR_PREFIX}${TRANSFER_ID}:${KEY_TEXT}:x`],
    ['transfert invalide', `${DEVICE_TRANSFER_QR_PREFIX}pas-un-uuid:${KEY_TEXT}`],
    [
      'clé trop courte',
      `${DEVICE_TRANSFER_QR_PREFIX}${TRANSFER_ID}:${bytesToBase64Url(new Uint8Array(31))}`,
    ],
    ['texte démesuré', `${DEVICE_TRANSFER_QR_PREFIX}${'a'.repeat(200)}`],
  ])('ignore un texte %s', (_label, text) => {
    expect(parseDeviceTransferQr(text)).toBeNull();
  });

  it('produit une matrice carrée sans marge', () => {
    const matrix = deviceTransferQrMatrix(deviceTransferQrText(TRANSFER_ID, KEY));
    expect(matrix.length).toBeGreaterThan(20);
    expect(matrix.every((row) => row.length === matrix.length)).toBe(true);
  });
});

describe('schémas des actions du transfert', () => {
  it('valident les entrées attendues', () => {
    expect(deviceTransferStartInputSchema.safeParse({ targetPublicKey: KEY_TEXT }).success).toBe(
      true,
    );
    expect(
      deviceTransferJoinInputSchema.safeParse({
        transferId: TRANSFER_ID,
        targetPublicKey: KEY_TEXT,
        sourcePublicKey: KEY_TEXT,
      }).success,
    ).toBe(true);
    expect(deviceTransferRefInputSchema.safeParse({ transferId: TRANSFER_ID }).success).toBe(true);
    expect(
      deviceTransferSealInputSchema.safeParse({
        transferId: TRANSFER_ID,
        envelope: bytesToBase64Url(new Uint8Array(169)),
        signingPublicKey: KEY_TEXT,
      }).success,
    ).toBe(true);
  });

  it('refusent un champ inconnu, une taille fausse ou un identifiant libre', () => {
    expect(
      deviceTransferStartInputSchema.safeParse({ targetPublicKey: KEY_TEXT, userId: 'x' }).success,
    ).toBe(false);
    expect(
      deviceTransferSealInputSchema.safeParse({
        transferId: TRANSFER_ID,
        envelope: bytesToBase64Url(new Uint8Array(168)),
        signingPublicKey: KEY_TEXT,
      }).success,
    ).toBe(false);
    expect(deviceTransferRefInputSchema.safeParse({ transferId: "1' or 1=1" }).success).toBe(false);
  });
});
