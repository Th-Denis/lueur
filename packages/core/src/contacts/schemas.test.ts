/**
 * Tests des schémas des contacts et invitations (étape 4b, ADR 0013) : forme
 * des entrées seulement, l'existence d'un compte et les droits étant décidés
 * par la base.
 *
 * Règles protégées :
 * - un seul champ « email ou pseudo » : la présence d'un « @ » décide de la
 *   voie ; l'email est normalisé comme à l'inscription (minuscules, sans
 *   espaces), le pseudo mis en minuscules (« Bea » désigne « bea ») ;
 * - toute saisie invalide est refusée avec LE MÊME message, quelle que soit
 *   la voie : le message ne dépend que de la saisie (règle 12) ;
 * - schémas stricts : un champ en trop (identité glissée dans le corps) est
 *   refusé ; les identifiants doivent être des UUID (aucune injection de
 *   filtre PostgREST).
 */
import { describe, expect, it } from 'vitest';

import {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  contactUuidSchema,
  invitationResponseInputSchema,
  invitationTargetSchema,
} from './schemas';

/** Identifiant valide (UUID v7). */
const UUID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5b';

/** Message unique des saisies invalides. */
const INVALID_TARGET_MESSAGE = 'Saisissez l’adresse email ou le pseudo de votre proche.';

describe('invitationTargetSchema : voie email', () => {
  it('normalise un email (espaces retirés, minuscules)', () => {
    expect(invitationTargetSchema.parse('  Bea.Martin@Example.TEST \n')).toEqual({
      kind: 'email',
      email: 'bea.martin@example.test',
    });
  });

  it.each([
    ['sans domaine', 'bea@'],
    ['sans partie locale', '@example.test'],
    ['deux arobases', 'bea@@example.test'],
    ['espace interne', 'bea martin@example.test'],
    ['trop long', `${'a'.repeat(250)}@example.test`],
  ])('refuse un email %s, avec le message commun', (_label, value) => {
    // Act
    const result = invitationTargetSchema.safeParse(value);

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([INVALID_TARGET_MESSAGE]);
  });
});

describe('invitationTargetSchema : voie pseudo', () => {
  it('met le pseudo en minuscules : « Bea » désigne « bea »', () => {
    expect(invitationTargetSchema.parse('Bea')).toEqual({ kind: 'pseudo', pseudo: 'bea' });
  });

  it('retire les espaces autour du pseudo', () => {
    expect(invitationTargetSchema.parse('  Bea_Martin-2 ')).toEqual({
      kind: 'pseudo',
      pseudo: 'bea_martin-2',
    });
  });

  it.each([
    ['trop court', 'be'],
    ['trop long', 'b'.repeat(31)],
    ['accentué', 'béa'],
    ['commençant par un tiret', '-bea'],
    ['finissant par un souligné', 'bea_'],
    ['avec espace interne', 'bea martin'],
    ['avec caractère de contrôle', 'bea\u0000x'],
    ['injection de filtre PostgREST', 'bea,pseudo.neq.x'],
  ])('refuse un pseudo %s, avec le message commun', (_label, value) => {
    // Act
    const result = invitationTargetSchema.safeParse(value);

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([INVALID_TARGET_MESSAGE]);
  });
});

describe('invitationTargetSchema : saisies sans voie', () => {
  it.each([
    ['vide', ''],
    ['faite d’espaces', '   '],
    ['non textuelle', 42],
    ['absente', undefined],
    ['nulle', null],
    ['objet', { pseudo: 'bea' }],
  ])('refuse une saisie %s, avec le message commun', (_label, value) => {
    // Act
    const result = invitationTargetSchema.safeParse(value);

    // Assert
    expect(result.success).toBe(false);
    expect(new Set(result.error?.issues.map((issue) => issue.message))).toEqual(
      new Set([INVALID_TARGET_MESSAGE]),
    );
  });
});

describe('contactInvitationInputSchema', () => {
  it('accepte { target } et renvoie la cible normalisée', () => {
    expect(contactInvitationInputSchema.parse({ target: 'Bea' })).toEqual({
      target: { kind: 'pseudo', pseudo: 'bea' },
    });
  });

  it.each([
    ['identité de l’invitant', { target: 'bea', inviterId: UUID }],
    ['session', { target: 'bea', sessionId: UUID }],
    ['cible pré-typée', { target: 'bea', kind: 'email' }],
  ])('refuse un champ en trop (%s)', (_label, input) => {
    expect(contactInvitationInputSchema.safeParse(input).success).toBe(false);
  });

  it('refuse une cible déjà typée envoyée par le client', () => {
    expect(
      contactInvitationInputSchema.safeParse({ target: { kind: 'pseudo', pseudo: 'bea' } }).success,
    ).toBe(false);
  });
});

describe('contactUuidSchema', () => {
  it('accepte un UUID', () => {
    expect(contactUuidSchema.parse(UUID)).toBe(UUID);
  });

  it.each([
    ['vide', ''],
    ['texte libre', 'toutes'],
    ['injection de filtre PostgREST', `${UUID},status.eq.pending`],
    ['UUID tronqué', UUID.slice(0, 35)],
    ['nombre', 42],
    ['absent', undefined],
  ])('refuse un identifiant %s', (_label, value) => {
    expect(contactUuidSchema.safeParse(value).success).toBe(false);
  });
});

describe('invitationResponseInputSchema', () => {
  it('accepte { invitationId }', () => {
    expect(invitationResponseInputSchema.parse({ invitationId: UUID })).toEqual({
      invitationId: UUID,
    });
  });

  it('refuse un identifiant qui n’est pas un UUID', () => {
    expect(invitationResponseInputSchema.safeParse({ invitationId: 'abc' }).success).toBe(false);
  });

  it('refuse un champ en trop (identité jamais tirée du corps)', () => {
    expect(
      invitationResponseInputSchema.safeParse({ invitationId: UUID, userId: UUID }).success,
    ).toBe(false);
  });
});

describe('contactRemovalInputSchema', () => {
  it('accepte { contactId }', () => {
    expect(contactRemovalInputSchema.parse({ contactId: UUID })).toEqual({ contactId: UUID });
  });

  it('refuse un identifiant qui n’est pas un UUID', () => {
    expect(contactRemovalInputSchema.safeParse({ contactId: 'bea' }).success).toBe(false);
  });

  it('refuse un champ en trop (propriétaire jamais tiré du corps)', () => {
    expect(contactRemovalInputSchema.safeParse({ contactId: UUID, ownerId: UUID }).success).toBe(
      false,
    );
  });
});
