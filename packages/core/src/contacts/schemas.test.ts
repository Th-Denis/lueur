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
 *   filtre PostgREST) ;
 * - vérification signée (4c) : signature base64url de EXACTEMENT 64 octets,
 *   chaîne démesurée refusée par sa longueur avant tout décodage, aucun état
 *   « vérifié », propriétaire ou date accepté du client (schéma strict).
 */
import { describe, expect, it } from 'vitest';

import { bytesToBase64Url } from '../encoding/bytes';
import {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  contactUuidSchema,
  contactVerificationInputSchema,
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

describe('contactVerificationInputSchema (étape 4c)', () => {
  /** Signature de 64 octets, en base64url (86 caractères, sans remplissage). */
  const SIGNATURE = bytesToBase64Url(new Uint8Array(64).fill(9));
  /** Jeu de clés vérifié (UUID distinct du contact). */
  const KEY_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5c';

  it('accepte { contactId, keyId, signature } et renvoie la signature décodée (64 octets)', () => {
    // Act
    const parsed = contactVerificationInputSchema.parse({
      contactId: UUID,
      keyId: KEY_ID,
      signature: SIGNATURE,
    });

    // Assert
    expect(parsed.contactId).toBe(UUID);
    expect(parsed.keyId).toBe(KEY_ID);
    expect(parsed.signature).toBeInstanceOf(Uint8Array);
    expect(Array.from(parsed.signature)).toEqual(new Array<number>(64).fill(9));
  });

  it.each([
    ['contactId non UUID', { contactId: 'bea', keyId: KEY_ID, signature: SIGNATURE }],
    [
      'contactId avec injection de filtre PostgREST',
      { contactId: `${UUID},owner_id.neq.x`, keyId: KEY_ID, signature: SIGNATURE },
    ],
    ['keyId non UUID', { contactId: UUID, keyId: 'actif', signature: SIGNATURE }],
    ['keyId absent', { contactId: UUID, signature: SIGNATURE }],
    ['signature absente', { contactId: UUID, keyId: KEY_ID }],
    ['signature non textuelle', { contactId: UUID, keyId: KEY_ID, signature: 42 }],
    [
      'signature d’un octet trop courte (63)',
      { contactId: UUID, keyId: KEY_ID, signature: bytesToBase64Url(new Uint8Array(63)) },
    ],
    [
      'signature d’un octet trop longue (65)',
      { contactId: UUID, keyId: KEY_ID, signature: bytesToBase64Url(new Uint8Array(65)) },
    ],
    [
      'signature en base64 standard (caractères + et /)',
      { contactId: UUID, keyId: KEY_ID, signature: '+/'.repeat(43) },
    ],
    ['signature avec remplissage', { contactId: UUID, keyId: KEY_ID, signature: `${SIGNATURE}==` }],
    ['signature vide', { contactId: UUID, keyId: KEY_ID, signature: '' }],
  ])('refuse une saisie invalide (%s)', (_label, input) => {
    expect(contactVerificationInputSchema.safeParse(input).success).toBe(false);
  });

  it('refuse une signature démesurée par sa longueur, AVANT tout décodage', () => {
    // Arrange : 91 caractères, au-delà de la marge (86 + 4) ; et une chaîne
    // très longue, qui ne doit jamais être parcourue par le décodeur.
    const justTooLong = `${SIGNATURE}AAAAA`;
    const huge = 'A'.repeat(1_000_000);

    // Act
    const results = [justTooLong, huge].map((signature) =>
      contactVerificationInputSchema.safeParse({ contactId: UUID, keyId: KEY_ID, signature }),
    );

    // Assert : seul le contrôle de longueur (too_big) échoue, la
    // transformation (décodage, issue « custom ») ne s'est pas exécutée.
    for (const result of results) {
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
    }
  });

  it('refuse par le décodage une chaîne dans la marge de longueur mais de mauvaise taille', () => {
    // Arrange : 87 caractères (dans la marge de 90) qui décodent en 65 octets.
    const input = {
      contactId: UUID,
      keyId: KEY_ID,
      signature: bytesToBase64Url(new Uint8Array(65)),
    };

    // Act
    const result = contactVerificationInputSchema.safeParse(input);

    // Assert : issue du décodage, message neutre sans écho de la valeur (règle 5).
    expect(result.error?.issues.map((issue) => [issue.code, issue.message])).toEqual([
      ['custom', 'Entrée invalide.'],
    ]);
  });

  it.each([
    ['propriétaire glissé dans le corps', { ownerId: UUID }],
    ['état « vérifié » envoyé par le client', { verified: true }],
    ['date de vérification fournie', { verifiedAt: '2026-11-30T00:00:00Z' }],
  ])('refuse un champ en trop (%s) : schéma strict', (_label, extra) => {
    expect(
      contactVerificationInputSchema.safeParse({
        contactId: UUID,
        keyId: KEY_ID,
        signature: SIGNATURE,
        ...extra,
      }).success,
    ).toBe(false);
  });
});
