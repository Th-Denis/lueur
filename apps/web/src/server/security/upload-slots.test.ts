/**
 * Tests des places d'envoi simultanées (relecture de sécurité 5c-2, N2).
 *
 * Règles protégées :
 * - au plus `perAccount` envois simultanés par compte et `total` en tout
 *   (2 et 8 par défaut : au plus 200 Mio de corps en mémoire) ;
 * - une place rendue se reprend ; la rendre deux fois n'en libère pas une
 *   seconde (un appelant fautif ne peut pas dépasser le plafond) ;
 * - les comptes sont séparés : un compte saturé ne bloque pas les autres
 *   tant que le plafond total n'est pas atteint ;
 * - `processUploadSlots` renvoie le même gestionnaire à chaque appel.
 */
import { describe, expect, it } from 'vitest';

import {
  createUploadSlots,
  DEFAULT_UPLOAD_SLOT_LIMITS,
  processUploadSlots,
  type ReleaseSlot,
} from './upload-slots';

/** Comptes de test. */
const ALICE = '0190f0f0-0000-7000-8000-000000000001';
const BEA = '0190f0f0-0000-7000-8000-000000000002';

/**
 * Compte de test distinct par indice.
 *
 * @param index - Indice.
 * @returns L'identifiant.
 */
function account(index: number): string {
  return `0190f0f0-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
}

describe('createUploadSlots', () => {
  it('retient 2 places par compte et 8 en tout par défaut', () => {
    expect(DEFAULT_UPLOAD_SLOT_LIMITS).toEqual({ perAccount: 2, total: 8 });
  });

  it('refuse une 3e place simultanée au même compte', () => {
    // Arrange
    const slots = createUploadSlots();

    // Act
    const first = slots.acquire(ALICE);
    const second = slots.acquire(ALICE);
    const third = slots.acquire(ALICE);

    // Assert
    expect(first).toBeTypeOf('function');
    expect(second).toBeTypeOf('function');
    expect(third).toBeNull();
  });

  it('rend une place qui peut être reprise', () => {
    // Arrange
    const slots = createUploadSlots();
    const first = slots.acquire(ALICE);
    slots.acquire(ALICE);

    // Act
    first?.();

    // Assert
    expect(slots.acquire(ALICE)).toBeTypeOf('function');
    expect(slots.acquire(ALICE)).toBeNull();
  });

  it('ne libère pas une seconde place quand la même est rendue deux fois', () => {
    // Arrange
    const slots = createUploadSlots();
    const first = slots.acquire(ALICE);
    slots.acquire(ALICE);

    // Act
    first?.();
    first?.();

    // Assert : une seule place libérée.
    expect(slots.acquire(ALICE)).toBeTypeOf('function');
    expect(slots.acquire(ALICE)).toBeNull();
  });

  it('sépare les comptes : un compte saturé ne bloque pas un autre', () => {
    // Arrange
    const slots = createUploadSlots();
    slots.acquire(ALICE);
    slots.acquire(ALICE);

    // Act + Assert
    expect(slots.acquire(ALICE)).toBeNull();
    expect(slots.acquire(BEA)).toBeTypeOf('function');
  });

  it('refuse toute place au-delà du plafond total, quel que soit le compte', () => {
    // Arrange : 8 comptes, une place chacun.
    const slots = createUploadSlots();
    const held: (ReleaseSlot | null)[] = Array.from({ length: 8 }, (_v, index) =>
      slots.acquire(account(index + 10)),
    );

    // Act + Assert
    expect(held.every((release) => typeof release === 'function')).toBe(true);
    expect(slots.acquire(account(99))).toBeNull();

    // Act : une place rendue.
    held[0]?.();

    // Assert
    expect(slots.acquire(account(99))).toBeTypeOf('function');
    expect(slots.acquire(account(100))).toBeNull();
  });

  it('applique des plafonds sur mesure', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 1, total: 1 });

    // Act
    const release = slots.acquire(ALICE);

    // Assert
    expect(slots.acquire(BEA)).toBeNull();
    release?.();
    expect(slots.acquire(BEA)).toBeTypeOf('function');
  });

  it('remet à zéro le compteur d’un compte qui a tout rendu', () => {
    // Arrange
    const slots = createUploadSlots();
    const releases = [slots.acquire(ALICE), slots.acquire(ALICE)];

    // Act
    for (const release of releases) {
      release?.();
    }

    // Assert : deux nouvelles places, pas plus.
    expect(slots.acquire(ALICE)).toBeTypeOf('function');
    expect(slots.acquire(ALICE)).toBeTypeOf('function');
    expect(slots.acquire(ALICE)).toBeNull();
  });
});

describe('processUploadSlots', () => {
  it('renvoie le même gestionnaire à chaque appel (places partagées du processus)', () => {
    expect(processUploadSlots()).toBe(processUploadSlots());
  });
});
