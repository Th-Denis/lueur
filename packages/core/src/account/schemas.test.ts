/**
 * Tests des schémas de la suppression du compte (ADR 0049) : forme des
 * entrées seulement, les décisions de sécurité (appareil vérifié,
 * authentification récente, `aal2`) étant prises par la base.
 *
 * Cas couverts :
 * - confirmation : `SUPPRIMER` exact accepté, espaces de bord retirés ;
 *   minuscules, casse mixte, autre mot, mot partiel, vide, non textuel et
 *   texte trop long (plus de 64 caractères, même s'il se réduit à
 *   `SUPPRIMER` après retrait des espaces) refusés ;
 * - mot de passe actuel requis (absent, vide, trop long, non textuel
 *   refusés) ;
 * - code TOTP facultatif, mais borné s'il est présent (6 chiffres, espaces
 *   retirés ; mal formé ou trop long refusé) ;
 * - objet strict : toute clé inconnue (identité glissée dans le corps,
 *   notamment) est refusée ; une entrée qui n'est pas un objet aussi.
 */
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_DELETION_CONFIRMATION,
  accountDeletionConfirmationSchema,
  accountDeletionInputSchema,
} from './schemas';

/** Mot de passe de test (jamais réel). */
const PASSWORD = 'une phrase de passe de test';
/** Identifiant quelconque, pour les champs glissés dans le corps. */
const SOME_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5b';

describe('accountDeletionConfirmationSchema', () => {
  it('fixe le mot de confirmation à SUPPRIMER', () => {
    expect(ACCOUNT_DELETION_CONFIRMATION).toBe('SUPPRIMER');
  });

  it('accepte SUPPRIMER tapé exactement', () => {
    expect(accountDeletionConfirmationSchema.parse('SUPPRIMER')).toBe('SUPPRIMER');
  });

  it.each([
    ['espace avant', ' SUPPRIMER'],
    ['espace après', 'SUPPRIMER '],
    ['espaces et tabulation de bord', ' \tSUPPRIMER  \n'],
  ])('accepte SUPPRIMER avec des espaces de bord (%s) et les retire', (_label, value) => {
    expect(accountDeletionConfirmationSchema.parse(value)).toBe('SUPPRIMER');
  });

  it.each([
    ['en minuscules', 'supprimer'],
    ['casse mixte', 'Supprimer'],
    ['autre mot', 'DELETE'],
    ['mot partiel', 'SUPPRIME'],
    ['mot répété', 'SUPPRIMER SUPPRIMER'],
    ['espace au milieu', 'SUPP RIMER'],
    ['vide', ''],
    ['espaces seuls', '   '],
    ['trop long', 'SUPPRIMER'.repeat(8)],
    ['trop long même s’il se réduit au mot', `${' '.repeat(60)}SUPPRIMER`],
    ['non textuel', 42],
    ['absent', undefined],
  ])('refuse une confirmation %s', (_label, value) => {
    expect(accountDeletionConfirmationSchema.safeParse(value).success).toBe(false);
  });
});

describe('accountDeletionInputSchema', () => {
  it('accepte la confirmation et le mot de passe, sans code', () => {
    expect(
      accountDeletionInputSchema.parse({ confirmation: 'SUPPRIMER', currentPassword: PASSWORD }),
    ).toEqual({ confirmation: 'SUPPRIMER', currentPassword: PASSWORD });
  });

  it('normalise la confirmation et le code (espaces retirés)', () => {
    expect(
      accountDeletionInputSchema.parse({
        confirmation: '  SUPPRIMER ',
        currentPassword: PASSWORD,
        code: '123 456',
      }),
    ).toEqual({ confirmation: 'SUPPRIMER', currentPassword: PASSWORD, code: '123456' });
  });

  it('refuse une mauvaise confirmation même avec un mot de passe valide', () => {
    expect(
      accountDeletionInputSchema.safeParse({ confirmation: 'supprimer', currentPassword: PASSWORD })
        .success,
    ).toBe(false);
  });

  it('refuse une demande sans confirmation', () => {
    expect(accountDeletionInputSchema.safeParse({ currentPassword: PASSWORD }).success).toBe(false);
  });

  it.each([
    ['absent', undefined],
    ['vide', ''],
    ['trop long (plus de 72 octets)', 'é'.repeat(200)],
    ['non textuel', 123],
  ])('refuse un mot de passe %s', (_label, currentPassword) => {
    expect(
      accountDeletionInputSchema.safeParse({ confirmation: 'SUPPRIMER', currentPassword }).success,
    ).toBe(false);
  });

  it.each([['12345'], ['1234567'], ['abcdef'], ['12345a'], ['1'.repeat(17)], ['']])(
    'refuse le code TOTP mal formé %j',
    (code) => {
      expect(
        accountDeletionInputSchema.safeParse({
          confirmation: 'SUPPRIMER',
          currentPassword: PASSWORD,
          code,
        }).success,
      ).toBe(false);
    },
  );

  it.each([
    ['userId', { userId: SOME_ID }],
    ['sessionId', { sessionId: SOME_ID }],
    ['email', { email: 'mallory@exemple.test' }],
    ['deviceId', { deviceId: SOME_ID }],
    ['clé inconnue quelconque', { force: true }],
  ])('refuse une clé inconnue (%s : identité jamais tirée du corps)', (_label, extra) => {
    expect(
      accountDeletionInputSchema.safeParse({
        confirmation: 'SUPPRIMER',
        currentPassword: PASSWORD,
        ...extra,
      }).success,
    ).toBe(false);
  });

  it.each([
    ['null', null],
    ['tableau', ['SUPPRIMER', PASSWORD]],
    ['texte', 'SUPPRIMER'],
  ])('refuse une entrée qui n’est pas un objet (%s)', (_label, input) => {
    expect(accountDeletionInputSchema.safeParse(input).success).toBe(false);
  });
});
