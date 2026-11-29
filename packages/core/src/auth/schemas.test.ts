/**
 * Tests des schémas Zod d'authentification partagés (client et serveur).
 *
 * Règles protégées :
 * - email normalisé (espaces retirés, minuscules) : le compteur de tentatives
 *   et le cookie d'appareil sont indexés par l'empreinte de l'email, deux
 *   casses différentes doivent compter pour le même compte ;
 * - mot de passe de 12 caractères au moins et de 72 octets UTF-8 au plus
 *   (limite de bcrypt dans GoTrue), en comptant bien les OCTETS des
 *   caractères multi-octets ;
 * - pseudo identique au domaine SQL `public.pseudo` (vérifié contre le texte
 *   de la migration, pour détecter toute dérive) ;
 * - fuseau canonique, fuseau inconnu remplacé par Europe/Paris ;
 * - aucun message ni aucune issue Zod ne contient la valeur saisie (règle 5).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  currentPasswordSchema,
  DEFAULT_TIMEZONE,
  EMAIL_MAX_LENGTH,
  emailOnlyInputSchema,
  emailSchema,
  factorIdSchema,
  newPasswordSchema,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  passwordChangeInputSchema,
  passwordResetInputSchema,
  PSEUDO_PATTERN,
  pseudoInputSchema,
  pseudoSchema,
  signInInputSchema,
  recoveryCodeInputSchema,
  signUpInputSchema,
  timezoneSchema,
  totpCodeSchema,
  totpEnrollmentInputSchema,
  totpVerificationInputSchema,
} from './schemas';

/**
 * Vérifie qu'une validation échoue sans jamais exposer la valeur saisie,
 * ni dans les messages ni dans le reste des issues (champ `input` compris).
 *
 * @param schema - Schéma à appliquer.
 * @param input - Entrée invalide.
 * @param secret - Fragment sensible qui ne doit apparaître nulle part.
 * @returns Les messages d'erreur.
 */
function expectRejectedWithoutEcho(schema: z.ZodType, input: unknown, secret: string): string[] {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  if (result.success) {
    return [];
  }
  const serialized = JSON.stringify(result.error.issues);
  expect(serialized).not.toContain(secret);
  expect(result.error.message).not.toContain(secret);
  return result.error.issues.map((issue) => issue.message);
}

describe('emailSchema', () => {
  it('retire les espaces et met l’adresse en minuscules', () => {
    // Act
    const email = emailSchema.parse('  Alice.Martin@Example.TEST \n');

    // Assert
    expect(email).toBe('alice.martin@example.test');
  });

  it('accepte une adresse de 254 caractères, refuse 255', () => {
    // Arrange : partie locale de 64 caractères, domaine en étiquettes de 63 au plus.
    const local = 'a'.repeat(64);
    const domainFor = (length: number): string => {
      const labels: string[] = [];
      let remaining = length - '.test'.length;
      while (remaining > 0) {
        const size = Math.min(63, remaining);
        labels.push('b'.repeat(size));
        remaining -= size + 1;
      }
      return `${labels.join('.')}.test`;
    };
    const atLimit = `${local}@${domainFor(EMAIL_MAX_LENGTH - 65)}`;
    const overLimit = `${local}@${domainFor(EMAIL_MAX_LENGTH - 64)}`;

    // Assert
    expect(atLimit).toHaveLength(EMAIL_MAX_LENGTH);
    expect(overLimit).toHaveLength(EMAIL_MAX_LENGTH + 1);
    expect(emailSchema.safeParse(atLimit).success).toBe(true);
    expect(emailSchema.safeParse(overLimit).success).toBe(false);
  });

  it('mesure la longueur après le retrait des espaces', () => {
    // Arrange : 250 caractères utiles entourés d'espaces.
    const email = `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.test`;

    // Assert
    expect(emailSchema.safeParse(`     ${email}     `).success).toBe(true);
  });

  it.each(['', 'sans-arobase', 'a@', '@exemple.test', 'a b@exemple.test', 'a@exemple'])(
    'refuse une adresse mal formée (%j) sans la citer',
    (value) => {
      // Act
      const messages = expectRejectedWithoutEcho(emailSchema, value, value || '\u0000');

      // Assert : message unique et générique.
      expect(messages).toEqual(['Adresse email invalide.']);
    },
  );

  it('refuse une valeur qui n’est pas une chaîne', () => {
    expect(emailSchema.safeParse(42).success).toBe(false);
    expect(emailSchema.safeParse(undefined).success).toBe(false);
  });
});

describe('newPasswordSchema', () => {
  it(`refuse ${String(PASSWORD_MIN_LENGTH - 1)} caractères, accepte ${String(PASSWORD_MIN_LENGTH)}`, () => {
    expect(newPasswordSchema.safeParse('a'.repeat(PASSWORD_MIN_LENGTH - 1)).success).toBe(false);
    expect(newPasswordSchema.safeParse('a'.repeat(PASSWORD_MIN_LENGTH)).success).toBe(true);
  });

  it('accepte 72 octets ASCII, refuse 73', () => {
    expect(newPasswordSchema.safeParse('a'.repeat(PASSWORD_MAX_BYTES)).success).toBe(true);
    expect(newPasswordSchema.safeParse('a'.repeat(PASSWORD_MAX_BYTES + 1)).success).toBe(false);
  });

  it.each([
    // [caractère, octets UTF-8 par caractère]
    ['é', 2],
    ['€', 3],
    ['🔒', 4],
  ])('compte les octets UTF-8 de « %s » (%i octets), pas les caractères', (character, bytes) => {
    // Arrange : le plus grand nombre de caractères tenant en 72 octets.
    const fitting = Math.floor(PASSWORD_MAX_BYTES / bytes);
    const atLimit = character.repeat(fitting);
    const overLimit = character.repeat(fitting + 1);

    // Assert : la limite tombe à 72 octets, bien avant 72 caractères.
    expect(new TextEncoder().encode(atLimit).length).toBeLessThanOrEqual(PASSWORD_MAX_BYTES);
    expect(new TextEncoder().encode(overLimit).length).toBeGreaterThan(PASSWORD_MAX_BYTES);
    expect(newPasswordSchema.safeParse(atLimit).success).toBe(true);
    expect(newPasswordSchema.safeParse(overLimit).success).toBe(false);
  });

  it('refuse 72 caractères dont un accentué (73 octets)', () => {
    // Arrange : 71 caractères ASCII + « é » = 72 caractères, 73 octets.
    const password = `${'a'.repeat(PASSWORD_MAX_BYTES - 1)}é`;

    // Act
    const messages = expectRejectedWithoutEcho(newPasswordSchema, password, password);

    // Assert
    expect(password).toHaveLength(PASSWORD_MAX_BYTES);
    expect(messages).toEqual(['Le mot de passe est trop long (72 octets au plus).']);
  });

  it('ne cite jamais le mot de passe dans un message d’erreur', () => {
    // Arrange
    const short = 'secret-123';

    // Act
    const messages = expectRejectedWithoutEcho(newPasswordSchema, short, short);

    // Assert
    expect(messages).toEqual(['Le mot de passe doit contenir au moins 12 caractères.']);
  });

  it('n’impose aucune règle de composition', () => {
    expect(newPasswordSchema.safeParse('tout en minuscules sans chiffre').success).toBe(true);
  });
});

describe('currentPasswordSchema', () => {
  it('accepte un mot de passe existant court (les règles de création ne s’appliquent pas)', () => {
    expect(currentPasswordSchema.safeParse('court').success).toBe(true);
  });

  it('refuse un mot de passe vide', () => {
    expect(currentPasswordSchema.safeParse('').success).toBe(false);
  });

  it('refuse plus de 72 octets, avec un message qui ne cite pas la valeur', () => {
    // Arrange
    const password = '€'.repeat(25);

    // Act
    const messages = expectRejectedWithoutEcho(currentPasswordSchema, password, password);

    // Assert
    expect(messages).toEqual(['Mot de passe invalide.']);
  });
});

describe('pseudoSchema', () => {
  it('reprend à l’identique l’expression du domaine SQL public.pseudo', () => {
    // Arrange : texte de la migration qui crée le domaine.
    const migration = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../supabase/migrations/20261128214349_accounts_keys_devices_audit.sql',
          import.meta.url,
        ),
      ),
      'utf8',
    );

    // Act
    const sqlPattern =
      /create domain public\.pseudo as text\s+constraint \w+ check \(value ~ '([^']+)'\)/.exec(
        migration,
      )?.[1];

    // Assert
    expect(sqlPattern).toBe(PSEUDO_PATTERN.source);
    expect(PSEUDO_PATTERN.flags).toBe('');
  });

  it.each([
    ['abc', 'longueur minimale (3)'],
    ['a'.repeat(30), 'longueur maximale (30)'],
    ['a-b', 'tiret au milieu'],
    ['a_b', 'souligné au milieu'],
    ['a--__--b', 'séparateurs consécutifs au milieu'],
    ['007', 'chiffres seuls'],
  ])('accepte %j (%s)', (pseudo) => {
    expect(pseudoSchema.parse(pseudo)).toBe(pseudo);
  });

  it.each([
    ['ab', 'trop court (2)'],
    ['a'.repeat(31), 'trop long (31)'],
    ['Alice', 'majuscule'],
    ['élodie', 'accent'],
    ['ａbc', 'sosie Unicode pleine chasse'],
    ['-abc', 'commence par un tiret'],
    ['abc_', 'finit par un souligné'],
    ['a.b', 'point'],
    ['a b', 'espace intérieur'],
    [`a${String.fromCharCode(0)}b`, 'caractère de contrôle'],
  ])('refuse %j (%s)', (pseudo) => {
    expect(pseudoSchema.safeParse(pseudo).success).toBe(false);
  });

  it('retire les espaces et sauts de ligne autour du pseudo', () => {
    expect(pseudoSchema.parse(' abc\n')).toBe('abc');
  });

  it('ne cite jamais le pseudo refusé dans le message', () => {
    // Act
    const messages = expectRejectedWithoutEcho(pseudoSchema, 'Pseudo-Interdit', 'Pseudo-Interdit');

    // Assert
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('3 à 30 caractères');
  });

  it('valide de la même façon que le domaine SQL sur des entrées variées (sans retrait d’espaces)', () => {
    // Arrange : expression équivalente, construite indépendamment de PSEUDO_PATTERN.
    const sqlEquivalent = /^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/;
    const samples = ['a', 'ab', 'abc', 'a-', '-a-', 'z9_', '9_z', 'x'.repeat(29), 'x'.repeat(32)];

    // Assert
    for (const sample of samples) {
      expect(pseudoSchema.safeParse(sample).success).toBe(sqlEquivalent.test(sample));
    }
  });
});

describe('timezoneSchema', () => {
  it.each([
    ['Europe/Paris', 'Europe/Paris'],
    ['europe/paris', 'Europe/Paris'],
    ['Pacific/Kiritimati', 'Pacific/Kiritimati'],
    ['Etc/GMT+12', 'Etc/GMT+12'],
    ['America/New_York', 'America/New_York'],
  ])('rend le nom canonique de %j', (input, expected) => {
    expect(timezoneSchema.parse(input)).toBe(expected);
  });

  it.each<[unknown, string]>([
    ['Mars/Olympus_Mons', 'fuseau inconnu'],
    ['', 'chaîne vide'],
    [42, 'nombre'],
    [undefined, 'absent'],
    [`Europe/${'x'.repeat(64)}`, 'plus de 64 caractères'],
  ])('remplace %j (%s) par le fuseau par défaut', (input) => {
    expect(timezoneSchema.parse(input)).toBe(DEFAULT_TIMEZONE);
  });

  it('a Europe/Paris pour fuseau par défaut', () => {
    expect(DEFAULT_TIMEZONE).toBe('Europe/Paris');
  });
});

describe('schémas de formulaires', () => {
  it('inscription : normalise l’email et le fuseau', () => {
    // Act
    const input = signUpInputSchema.parse({
      email: ' Bob@Example.TEST',
      password: 'une phrase de passe assez longue',
      timezone: 'pacific/kiritimati',
    });

    // Assert
    expect(input).toEqual({
      email: 'bob@example.test',
      password: 'une phrase de passe assez longue',
      timezone: 'Pacific/Kiritimati',
    });
  });

  it('inscription : exige un mot de passe de création (12 caractères)', () => {
    expect(
      signUpInputSchema.safeParse({ email: 'a@b.test', password: 'court', timezone: 'UTC' })
        .success,
    ).toBe(false);
  });

  it('connexion : accepte un mot de passe existant court et un fuseau absent', () => {
    // Act
    const input = signInInputSchema.parse({ email: 'a@b.test', password: 'court' });

    // Assert
    expect(input.timezone).toBe(DEFAULT_TIMEZONE);
  });

  it('demande par email : n’accepte que l’email, normalisé', () => {
    expect(emailOnlyInputSchema.parse({ email: 'A@B.TEST' })).toEqual({ email: 'a@b.test' });
  });

  it('réinitialisation : accepte deux mots de passe identiques', () => {
    // Arrange
    const password = 'nouvelle phrase de passe';

    // Assert
    expect(passwordResetInputSchema.parse({ password, confirmation: password })).toEqual({
      password,
      confirmation: password,
    });
  });

  it('réinitialisation : refuse une confirmation différente, sur le champ confirmation, sans écho', () => {
    // Arrange
    const input = { password: 'nouvelle phrase de passe', confirmation: 'autre phrase de passe' };

    // Act
    const result = passwordResetInputSchema.safeParse(input);

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]?.path).toEqual(['confirmation']);
    expect(result.error?.issues[0]?.message).toBe('Les deux mots de passe ne correspondent pas.');
    expect(JSON.stringify(result.error?.issues)).not.toContain('phrase de passe');
  });

  it('réinitialisation : applique aussi les règles de création au nouveau mot de passe', () => {
    expect(
      passwordResetInputSchema.safeParse({ password: 'court', confirmation: 'court' }).success,
    ).toBe(false);
  });

  it('pseudo : retire les espaces autour', () => {
    expect(pseudoInputSchema.parse({ pseudo: '  alice  ' })).toEqual({ pseudo: 'alice' });
  });

  it.each([
    [
      'inscription',
      signUpInputSchema,
      { email: 'a@b.test', password: 'x'.repeat(12), timezone: 'UTC' },
    ],
    ['connexion', signInInputSchema, { email: 'a@b.test', password: 'x', timezone: 'UTC' }],
    ['demande par email', emailOnlyInputSchema, { email: 'a@b.test' }],
    [
      'réinitialisation',
      passwordResetInputSchema,
      { password: 'x'.repeat(12), confirmation: 'x'.repeat(12) },
    ],
    ['pseudo', pseudoInputSchema, { pseudo: 'alice' }],
  ] as const)(
    '%s : refuse un champ inattendu (identité glissée dans le formulaire)',
    (_name, schema, valid) => {
      // Assert : la forme valide passe, la même avec un champ en plus est refusée.
      expect(schema.safeParse(valid).success).toBe(true);
      expect(
        schema.safeParse({ ...valid, userId: '0190f0f0-0000-7000-8000-00000000dead' }).success,
      ).toBe(false);
    },
  );

  it('réinitialisation : borne la confirmation à 256 caractères', () => {
    // Act : 256 caractères ne lèvent que l'écart, 257 lèvent aussi la borne.
    const at256 = passwordResetInputSchema.safeParse({
      password: 'x'.repeat(12),
      confirmation: 'y'.repeat(256),
    });
    const at257 = passwordResetInputSchema.safeParse({
      password: 'x'.repeat(12),
      confirmation: 'y'.repeat(257),
    });

    // Assert
    expect(at256.error?.issues.some((issue) => issue.code === 'too_big')).toBe(false);
    expect(at257.success).toBe(false);
    expect(
      at257.error?.issues.some(
        (issue) => issue.code === 'too_big' && issue.path[0] === 'confirmation',
      ),
    ).toBe(true);
    expect(JSON.stringify(at257.error?.issues)).not.toContain('y'.repeat(20));
  });
});

describe('schémas de la MFA', () => {
  it.each([
    ['six chiffres', '123456', '123456'],
    ['espaces retirés', ' 123 456 ', '123456'],
  ])('code TOTP : accepte %s', (_label, input, expected) => {
    expect(totpCodeSchema.parse(input)).toBe(expected);
  });

  it.each([
    ['cinq chiffres', '12345'],
    ['sept chiffres', '1234567'],
    ['lettres', '12a456'],
    ['démesuré', '1'.repeat(17)],
    ['non textuel', 123456],
  ])('code TOTP : refuse %s', (_label, input) => {
    expect(totpCodeSchema.safeParse(input).success).toBe(false);
  });

  it('identifiant de facteur : UUID mis en minuscules, le reste refusé', () => {
    expect(factorIdSchema.parse('0190A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B')).toBe(
      '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    );
    expect(factorIdSchema.safeParse('../factors').success).toBe(false);
  });

  it('formulaires TOTP : stricts', () => {
    expect(totpVerificationInputSchema.parse({ code: '000111' })).toEqual({ code: '000111' });
    expect(totpVerificationInputSchema.safeParse({ code: '000111', userId: 'x' }).success).toBe(
      false,
    );
    expect(
      totpEnrollmentInputSchema.parse({
        factorId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
        code: '000111',
      }),
    ).toEqual({ factorId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', code: '000111' });
  });

  it('code de secours : borné, forme vérifiée ailleurs', () => {
    expect(recoveryCodeInputSchema.parse({ code: '7K3M-QX9D-T2HB' })).toEqual({
      code: '7K3M-QX9D-T2HB',
    });
    expect(recoveryCodeInputSchema.safeParse({ code: '' }).success).toBe(false);
    expect(recoveryCodeInputSchema.safeParse({ code: 'x'.repeat(33) }).success).toBe(false);
  });
});

describe('changement du mot de passe', () => {
  const valid = {
    currentPassword: 'ancien',
    password: 'une phrase de passe assez longue',
    confirmation: 'une phrase de passe assez longue',
  };

  it('accepte un mot de passe actuel quelconque et un nouveau mot de passe conforme', () => {
    expect(passwordChangeInputSchema.parse(valid)).toEqual(valid);
  });

  it('refuse une confirmation différente, un nouveau trop court ou un actuel vide', () => {
    expect(passwordChangeInputSchema.safeParse({ ...valid, confirmation: 'autre' }).success).toBe(
      false,
    );
    expect(
      passwordChangeInputSchema.safeParse({ ...valid, password: 'court', confirmation: 'court' })
        .success,
    ).toBe(false);
    expect(passwordChangeInputSchema.safeParse({ ...valid, currentPassword: '' }).success).toBe(
      false,
    );
  });
});
