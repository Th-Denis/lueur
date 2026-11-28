/**
 * Tests des utilitaires d'octets (bytes.ts).
 */
import { describe, expect, it } from 'vitest';

import {
  assertCanonicalUuid,
  assertLength,
  concatBytes,
  fromHex,
  lengthPrefixed,
  toHex,
  utf8,
} from './bytes';
import { CryptoError } from './errors';

describe('concatBytes et lengthPrefixed', () => {
  it('concatène dans l’ordre', () => {
    expect(concatBytes(Uint8Array.of(1), Uint8Array.of(2, 3), new Uint8Array(0))).toEqual(
      Uint8Array.of(1, 2, 3),
    );
  });

  it('préfixe la longueur sur 4 octets gros-boutistes', () => {
    expect(toHex(lengthPrefixed(utf8('ab')))).toBe('000000026162');
  });

  it('rend deux découpages différents distincts (« ab|c » ≠ « a|bc »)', () => {
    const first = concatBytes(lengthPrefixed(utf8('ab')), lengthPrefixed(utf8('c')));
    const second = concatBytes(lengthPrefixed(utf8('a')), lengthPrefixed(utf8('bc')));
    expect(toHex(first)).not.toBe(toHex(second));
  });

  it('refuse un champ de plus de 4 Gio', () => {
    // Faux tableau : seule sa longueur est lue avant le refus.
    const huge = { length: 0x1_0000_0000 } as unknown as Uint8Array;
    expect(() => lengthPrefixed(huge)).toThrow(CryptoError);
  });
});

describe('toHex et fromHex', () => {
  it('font l’aller-retour', () => {
    expect(fromHex(toHex(Uint8Array.of(0, 15, 255)))).toEqual(Uint8Array.of(0, 15, 255));
    expect(fromHex('ABcd')).toEqual(Uint8Array.of(0xab, 0xcd));
  });

  it.each(['abc', 'zz', '0x00'])('refusent « %s »', (hex) => {
    expect(() => fromHex(hex)).toThrow(CryptoError);
  });
});

describe('assertLength', () => {
  it('accepte la bonne taille', () => {
    expect(() => {
      assertLength(new Uint8Array(32), 32, 'Clé');
    }).not.toThrow();
  });

  it.each([new Uint8Array(31), 'texte', null, [0, 1]])('refuse %j', (value) => {
    expect(() => {
      assertLength(value, 32, 'Clé');
    }).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('assertCanonicalUuid', () => {
  it('accepte un UUID en minuscules', () => {
    expect(() => {
      assertCanonicalUuid('0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b', 'Item');
    }).not.toThrow();
  });

  it.each([
    '0190F8F6-2C3A-7B1E-9A2B-3C4D5E6F7A8B',
    '0190f8f62c3a7b1e9a2b3c4d5e6f7a8b',
    '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b|photo',
    '',
    42,
  ])('refuse %j', (value) => {
    expect(() => {
      assertCanonicalUuid(value, 'Item');
    }).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});
