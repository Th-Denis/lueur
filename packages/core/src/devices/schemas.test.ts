/**
 * Tests des schémas de la gestion des appareils (étape 3d) : forme des
 * entrées seulement, les décisions d'accès étant prises par la base.
 */
import { describe, expect, it } from 'vitest';

import { deviceRevocationInputSchema, reauthenticationInputSchema } from './schemas';

const DEVICE_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5b';

describe('deviceRevocationInputSchema', () => {
  it('accepte un identifiant d’appareil au format UUID', () => {
    expect(deviceRevocationInputSchema.parse({ deviceId: DEVICE_ID })).toEqual({
      deviceId: DEVICE_ID,
    });
  });

  it.each([
    ['vide', ''],
    ['texte libre', 'tous'],
    ['injection de filtre PostgREST', `${DEVICE_ID},session_id.is.null`],
    ['nombre', 42],
    ['absent', undefined],
  ])('refuse un identifiant %s', (_label, deviceId) => {
    expect(deviceRevocationInputSchema.safeParse({ deviceId }).success).toBe(false);
  });

  it('refuse un champ en trop (identité jamais tirée du corps)', () => {
    expect(
      deviceRevocationInputSchema.safeParse({ deviceId: DEVICE_ID, userId: DEVICE_ID }).success,
    ).toBe(false);
  });
});

describe('reauthenticationInputSchema', () => {
  it('accepte un mot de passe non vide', () => {
    expect(reauthenticationInputSchema.parse({ currentPassword: 'x' })).toEqual({
      currentPassword: 'x',
    });
  });

  it.each([
    ['vide', ''],
    ['trop long', 'é'.repeat(200)],
    ['non textuel', 123],
  ])('refuse un mot de passe %s', (_label, currentPassword) => {
    expect(reauthenticationInputSchema.safeParse({ currentPassword }).success).toBe(false);
  });

  it('accepte un code TOTP à 6 chiffres en plus du mot de passe', () => {
    expect(reauthenticationInputSchema.parse({ currentPassword: 'x', code: '123456' })).toEqual({
      currentPassword: 'x',
      code: '123456',
    });
  });

  it.each([['12345'], ['abcdef'], ['1234567']])('refuse le code mal formé %s', (code) => {
    expect(reauthenticationInputSchema.safeParse({ currentPassword: 'x', code }).success).toBe(
      false,
    );
  });

  it.each([
    ['email', { email: 'a@b.c' }],
    ['userId', { userId: DEVICE_ID }],
    ['sessionId', { sessionId: DEVICE_ID }],
    ['proofSessionId', { proofSessionId: DEVICE_ID }],
    ['factorId', { factorId: DEVICE_ID }],
  ])('refuse un champ en trop (%s : identité jamais tirée du corps)', (_label, extra) => {
    expect(reauthenticationInputSchema.safeParse({ currentPassword: 'x', ...extra }).success).toBe(
      false,
    );
  });

  it.each([
    ['null', null],
    ['tableau', ['x']],
    ['texte', 'x'],
  ])('refuse une entrée qui n’est pas un objet (%s)', (_label, input) => {
    expect(reauthenticationInputSchema.safeParse(input).success).toBe(false);
    expect(deviceRevocationInputSchema.safeParse(input).success).toBe(false);
  });
});
