/**
 * Tests des identifiants UUID v7 tirés par le client (étape 5c-1, ADR 0016,
 * D2).
 *
 * Règles protégées :
 * - format RFC 9562 (section 5.7) : 48 bits d'horodatage en gros-boutiste,
 *   version 7, variante « 10 », le reste tiré de la source d'aléa reçue ;
 *   vecteur connu de la RFC (annexe A.6) reproduit à l'identique ;
 * - aucune dépendance à l'heure réelle : l'heure est un paramètre (par
 *   défaut `Date.now()`, figée ici par une horloge simulée) ;
 * - horodatage hors bornes (négatif, au-delà de 2^48 − 1, non entier, NaN)
 *   refusé AVANT tout tirage d'aléa ;
 * - `isUuidV7` n'accepte que la forme canonique en minuscules que la base
 *   exige (`private.is_uuid_v7`) : ni majuscules, ni autre version, ni autre
 *   variante, ni valeur non textuelle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generateUuidV7, isUuidV7, type RandomFill } from './uuid-v7';

/**
 * Source d'aléa déterministe : remplit avec les octets donnés.
 *
 * @param bytes - Octets à recopier (16 au plus).
 * @returns La source et le nombre d'appels.
 */
function fixedRandom(bytes: readonly number[]): { fill: RandomFill; calls: () => number } {
  let count = 0;
  return {
    fill: (target) => {
      count += 1;
      target.set(bytes.slice(0, target.length));
    },
    calls: () => count,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('generateUuidV7', () => {
  it('reproduit le vecteur de la RFC 9562 (annexe A.6)', () => {
    // Arrange : horodatage 0x017F22E279B0, rand_a 0xCC3, rand_b 0x18C4DC0C0C07398F.
    // Les octets 0 à 5 seront écrasés par l'horodatage ; les bits de version
    // et de variante par la fonction.
    const random = fixedRandom([
      0, 0, 0, 0, 0, 0, 0x0c, 0xc3, 0x18, 0xc4, 0xdc, 0x0c, 0x0c, 0x07, 0x39, 0x8f,
    ]);

    // Act
    const id = generateUuidV7(random.fill, 0x017f22e279b0);

    // Assert
    expect(id).toBe('017f22e2-79b0-7cc3-98c4-dc0c0c07398f');
  });

  it('impose la version 7 et la variante RFC quel que soit l’aléa', () => {
    // Act : aléa tout à 1, puis tout à 0.
    const ones = generateUuidV7(fixedRandom(Array<number>(16).fill(0xff)).fill, 0);
    const zeros = generateUuidV7(fixedRandom(Array<number>(16).fill(0x00)).fill, 0);

    // Assert
    expect(ones).toBe('00000000-0000-7fff-bfff-ffffffffffff');
    expect(zeros).toBe('00000000-0000-7000-8000-000000000000');
    expect(isUuidV7(ones)).toBe(true);
    expect(isUuidV7(zeros)).toBe(true);
  });

  it('encode le plus grand horodatage représentable (2^48 − 1) sans troncature à 32 bits', () => {
    // Act
    const id = generateUuidV7(fixedRandom(Array<number>(16).fill(0)).fill, 2 ** 48 - 1);

    // Assert
    expect(id.slice(0, 13)).toBe('ffffffff-ffff');
  });

  it('prend l’heure courante par défaut (horloge simulée)', () => {
    // Arrange : heure figée, préfixe attendu calculé indépendamment.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T09:00:00.000Z'));
    const expectedPrefix = Date.UTC(2026, 11, 1, 9).toString(16).padStart(12, '0');

    // Act
    const id = generateUuidV7(fixedRandom(Array<number>(16).fill(0)).fill);

    // Assert
    expect(id.replace('-', '').slice(0, 12)).toBe(expectedPrefix);
  });

  it('ordonne les identifiants dans l’ordre du temps (comparaison textuelle)', () => {
    // Arrange : même aléa, horodatages croissants.
    const random = fixedRandom(Array<number>(16).fill(0xff));

    // Act
    const ids = [1, 256, 65_536, 2 ** 40].map((now) => generateUuidV7(random.fill, now));

    // Assert
    expect([...ids].sort()).toEqual(ids);
  });

  it('tire 16 octets à chaque appel', () => {
    // Arrange
    const lengths: number[] = [];

    // Act
    generateUuidV7((bytes) => lengths.push(bytes.length), 0);

    // Assert
    expect(lengths).toEqual([16]);
  });

  it.each([
    ['négatif', -1],
    ['au-delà de 2^48 − 1', 2 ** 48],
    ['non entier', 1.5],
    ['NaN', Number.NaN],
    ['infini', Number.POSITIVE_INFINITY],
  ])('refuse un horodatage %s, avant tout tirage d’aléa', (_label, now) => {
    // Arrange
    const random = fixedRandom([]);

    // Act + Assert
    expect(() => generateUuidV7(random.fill, now)).toThrow(RangeError);
    expect(random.calls()).toBe(0);
  });
});

describe('isUuidV7', () => {
  it('accepte un UUID v7 canonique en minuscules', () => {
    expect(isUuidV7('0192f0c1-8a3b-7c4d-9e5f-0123456789ab')).toBe(true);
  });

  it.each([
    ['majuscules', '0192F0C1-8A3B-7C4D-9E5F-0123456789AB'],
    ['version 4', '0192f0c1-8a3b-4c4d-9e5f-0123456789ab'],
    ['variante NCS (0xxx)', '0192f0c1-8a3b-7c4d-1e5f-0123456789ab'],
    ['variante Microsoft (110x)', '0192f0c1-8a3b-7c4d-ce5f-0123456789ab'],
    ['sans tirets', '0192f0c18a3b7c4d9e5f0123456789ab'],
    ['accolades', '{0192f0c1-8a3b-7c4d-9e5f-0123456789ab}'],
    ['suffixe', '0192f0c1-8a3b-7c4d-9e5f-0123456789ab '],
    ['caractère non hexadécimal', '0192f0c1-8a3b-7c4d-9e5f-0123456789ag'],
    ['chaîne vide', ''],
  ])('refuse une chaîne (%s)', (_label, value) => {
    expect(isUuidV7(value)).toBe(false);
  });

  it.each([
    ['nombre', 7],
    ['null', null],
    ['undefined', undefined],
    ['objet', { id: '0192f0c1-8a3b-7c4d-9e5f-0123456789ab' }],
  ])('refuse une valeur non textuelle (%s)', (_label, value) => {
    expect(isUuidV7(value)).toBe(false);
  });
});
