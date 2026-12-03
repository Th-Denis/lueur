/**
 * Tests des places d'envoi simultanées (relecture de sécurité 5c-2, N2 ;
 * budget en octets depuis la relecture vidéos, B1).
 *
 * Règles protégées :
 * - plafonds par défaut : 2 envois simultanés et 64 Mio réservés par compte,
 *   160 Mio de corps réservés en tout par processus : trois vidéos de 50 Mio
 *   passent si elles viennent de trois comptes, deux vidéos d'un même compte
 *   non ;
 * - octets par compte (2e relecture vidéos) : la limite exacte passe, un
 *   octet de plus non ; les octets sont rendus au release (une seule fois) ;
 *   un compte à sa limite ne bloque pas les autres ;
 * - budget en octets : une place n'est donnée que si la taille demandée tient
 *   dans le budget restant (la limite exacte passe, un octet de plus non) ;
 *   la taille est rendue au budget quand la place est rendue ;
 * - une taille invalide (NaN, infinie, 0, négative, non entière, au-delà de
 *   `Number.MAX_SAFE_INTEGER`, ou qui n'est pas un nombre) est refusée, sans
 *   rien réserver : elle ne peut pas contourner le budget ;
 * - rendre deux fois la même place n'en libère pas une seconde, ni ses
 *   octets ;
 * - les comptes sont séparés pour le nombre de places, et partagent le
 *   budget en octets ;
 * - `processUploadSlots` renvoie le même gestionnaire à chaque appel.
 */
import { describe, expect, it } from 'vitest';

import { createUploadSlots, DEFAULT_UPLOAD_SLOT_LIMITS, processUploadSlots } from './upload-slots';

/** Comptes de test. */
const ALICE = '0190f0f0-0000-7000-8000-000000000001';
const BEA = '0190f0f0-0000-7000-8000-000000000002';

/** 1 Mio. */
const MIB = 1024 * 1024;
/** Taille d'une vidéo chiffrée maximale (50 Mio + 41 octets). */
const VIDEO_ENVELOPE = 50 * MIB + 41;

/**
 * Compte de test distinct par indice.
 *
 * @param index - Indice.
 * @returns L'identifiant.
 */
function account(index: number): string {
  return `0190f0f0-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
}

describe('createUploadSlots : plafonds par défaut', () => {
  it('retient 2 places et 64 Mio par compte, et un budget de 160 Mio', () => {
    expect(DEFAULT_UPLOAD_SLOT_LIMITS).toEqual({
      perAccount: 2,
      perAccountBytes: 64 * MIB,
      totalBytes: 160 * MIB,
    });
  });

  it('laisse passer trois vidéos maximales simultanées, de trois comptes, et refuse la quatrième', () => {
    // Arrange
    const slots = createUploadSlots();

    // Act
    const held = [1, 2, 3].map((index) => slots.acquire(account(index), VIDEO_ENVELOPE));

    // Assert
    expect(held.every((release) => typeof release === 'function')).toBe(true);
    expect(slots.acquire(account(4), VIDEO_ENVELOPE)).toBeNull();
  });
});

describe('createUploadSlots : octets par compte (perAccountBytes)', () => {
  it('refuse deux vidéos maximales simultanées d’un même compte, avec les plafonds par défaut', () => {
    // Arrange
    const slots = createUploadSlots();

    // Act
    const first = slots.acquire(ALICE, VIDEO_ENVELOPE);
    const second = slots.acquire(ALICE, VIDEO_ENVELOPE);

    // Assert : une place restait, mais pas les octets du compte.
    expect(first).toBeTypeOf('function');
    expect(second).toBeNull();
    expect(slots.acquire(ALICE, 64 * MIB - VIDEO_ENVELOPE)).toBeTypeOf('function');
  });

  it('accepte le plafond du compte atteint exactement et refuse un octet de plus', () => {
    // Arrange : budget total large, 2 places.
    const slots = createUploadSlots({ perAccount: 2, perAccountBytes: 100, totalBytes: 1_000 });
    slots.acquire(ALICE, 60);

    // Act + Assert
    expect(slots.acquire(ALICE, 41)).toBeNull();
    expect(slots.acquire(ALICE, 40)).toBeTypeOf('function');
  });

  it('refuse une réservation unique supérieure au plafond du compte', () => {
    const slots = createUploadSlots({ perAccount: 2, perAccountBytes: 100, totalBytes: 1_000 });

    expect(slots.acquire(ALICE, 101)).toBeNull();
    expect(slots.acquire(ALICE, 100)).toBeTypeOf('function');
  });

  it('rend les octets du compte au release, une seule fois', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 3, perAccountBytes: 100, totalBytes: 1_000 });
    const first = slots.acquire(ALICE, 70);
    slots.acquire(ALICE, 20);

    // Act : rendu deux fois.
    first?.();
    first?.();

    // Assert : 80 octets libres pour Alice (100 − 20), pas 150.
    expect(slots.acquire(ALICE, 81)).toBeNull();
    expect(slots.acquire(ALICE, 80)).toBeTypeOf('function');
  });

  it('ne bloque pas les autres comptes quand un compte est à sa limite', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 2, perAccountBytes: 100, totalBytes: 1_000 });
    slots.acquire(ALICE, 100);

    // Act + Assert
    expect(slots.acquire(ALICE, 1)).toBeNull();
    expect(slots.acquire(BEA, 100)).toBeTypeOf('function');
  });
});

describe('createUploadSlots : budget en octets', () => {
  it('accepte une réservation égale au budget restant et refuse un octet de plus', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 5, perAccountBytes: 100, totalBytes: 100 });
    slots.acquire(ALICE, 60);

    // Act + Assert
    expect(slots.acquire(BEA, 41)).toBeNull();
    expect(slots.acquire(BEA, 40)).toBeTypeOf('function');
    expect(slots.acquire(account(9), 1)).toBeNull();
  });

  it('refuse une seule réservation plus grande que tout le budget', () => {
    const slots = createUploadSlots({ perAccount: 2, perAccountBytes: 100, totalBytes: 100 });

    expect(slots.acquire(ALICE, 101)).toBeNull();
    expect(slots.acquire(ALICE, 100)).toBeTypeOf('function');
  });

  it('rend au budget les octets d’une place rendue', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 5, perAccountBytes: 100, totalBytes: 100 });
    const release = slots.acquire(ALICE, 70);
    expect(slots.acquire(BEA, 31)).toBeNull();

    // Act
    release?.();

    // Assert : les 70 octets sont de nouveau disponibles, pas plus.
    expect(slots.acquire(BEA, 100)).toBeTypeOf('function');
    expect(slots.acquire(account(9), 1)).toBeNull();
  });

  it('ne réserve rien quand une place est refusée', () => {
    // Arrange : budget plein à 1 octet près.
    const slots = createUploadSlots({ perAccount: 5, perAccountBytes: 100, totalBytes: 100 });
    slots.acquire(ALICE, 99);

    // Act : refus, puis demande qui tient exactement.
    const refused = slots.acquire(BEA, 2);
    const accepted = slots.acquire(BEA, 1);

    // Assert
    expect(refused).toBeNull();
    expect(accepted).toBeTypeOf('function');
  });

  it.each([
    ['NaN', Number.NaN],
    ['infinie', Number.POSITIVE_INFINITY],
    ['0', 0],
    ['négative', -1],
    ['très négative (qui annulerait le budget)', -160 * MIB],
    ['non entière', 1.5],
    ['au-delà de MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
    ['en texte', '10' as unknown as number],
  ])('refuse une taille %s sans rien réserver', (_label, bytes) => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 1, perAccountBytes: 100, totalBytes: 100 });

    // Act
    const release = slots.acquire(ALICE, bytes);

    // Assert : ni place ni octet consommés.
    expect(release).toBeNull();
    expect(slots.acquire(ALICE, 100)).toBeTypeOf('function');
  });

  it('ne libère ni une seconde place ni ses octets quand la même place est rendue deux fois', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 2, perAccountBytes: 100, totalBytes: 100 });
    const first = slots.acquire(ALICE, 50);
    slots.acquire(ALICE, 50);

    // Act
    first?.();
    first?.();

    // Assert : une seule place et 50 octets libérés.
    expect(slots.acquire(BEA, 51)).toBeNull();
    expect(slots.acquire(ALICE, 50)).toBeTypeOf('function');
    expect(slots.acquire(ALICE, 1)).toBeNull();
  });
});

describe('createUploadSlots : places par compte', () => {
  it('refuse une 3e place simultanée au même compte, même avec du budget', () => {
    // Arrange
    const slots = createUploadSlots();

    // Act
    const first = slots.acquire(ALICE, 1);
    const second = slots.acquire(ALICE, 1);
    const third = slots.acquire(ALICE, 1);

    // Assert
    expect(first).toBeTypeOf('function');
    expect(second).toBeTypeOf('function');
    expect(third).toBeNull();
  });

  it('sépare les comptes : un compte saturé ne bloque pas un autre', () => {
    // Arrange
    const slots = createUploadSlots();
    slots.acquire(ALICE, 1);
    slots.acquire(ALICE, 1);

    // Act + Assert
    expect(slots.acquire(ALICE, 1)).toBeNull();
    expect(slots.acquire(BEA, 1)).toBeTypeOf('function');
  });

  it('rend une place qui peut être reprise', () => {
    // Arrange
    const slots = createUploadSlots();
    const first = slots.acquire(ALICE, 1);
    slots.acquire(ALICE, 1);

    // Act
    first?.();

    // Assert
    expect(slots.acquire(ALICE, 1)).toBeTypeOf('function');
    expect(slots.acquire(ALICE, 1)).toBeNull();
  });

  it('remet à zéro le compteur d’un compte qui a tout rendu', () => {
    // Arrange
    const slots = createUploadSlots();
    const releases = [slots.acquire(ALICE, 1), slots.acquire(ALICE, 1)];

    // Act
    for (const release of releases) {
      release?.();
    }

    // Assert : deux nouvelles places, pas plus.
    expect(slots.acquire(ALICE, 1)).toBeTypeOf('function');
    expect(slots.acquire(ALICE, 1)).toBeTypeOf('function');
    expect(slots.acquire(ALICE, 1)).toBeNull();
  });

  it('applique des plafonds sur mesure', () => {
    // Arrange
    const slots = createUploadSlots({ perAccount: 1, perAccountBytes: 10, totalBytes: 10 });

    // Act
    const release = slots.acquire(ALICE, 10);

    // Assert
    expect(slots.acquire(ALICE, 1)).toBeNull();
    expect(slots.acquire(BEA, 1)).toBeNull();
    release?.();
    expect(slots.acquire(BEA, 10)).toBeTypeOf('function');
  });
});

describe('processUploadSlots', () => {
  it('renvoie le même gestionnaire à chaque appel (budget partagé du processus)', () => {
    // Arrange
    const shared = processUploadSlots();

    // Act : tout le budget réservé par des appels distincts (64 + 64 + 32 Mio).
    const releases = [
      processUploadSlots().acquire(account(201), 64 * MIB),
      processUploadSlots().acquire(account(202), 64 * MIB),
      processUploadSlots().acquire(account(203), 32 * MIB),
    ];

    // Assert : le budget est vu plein par un autre appel, puis libéré.
    expect(processUploadSlots()).toBe(shared);
    expect(releases.every((release) => typeof release === 'function')).toBe(true);
    expect(shared.acquire(BEA, 1)).toBeNull();
    for (const release of releases) {
      release?.();
    }
    expect(shared.acquire(BEA, 1)?.()).toBeUndefined();
  });
});
