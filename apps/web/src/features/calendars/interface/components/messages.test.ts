/**
 * Tests des messages affichés pour les refus des actions des calendriers
 * (étape 5c-1, ADR 0016).
 *
 * Règles protégées :
 * - chaque motif de la liste fermée a son propre message ; `unavailable` (et
 *   tout motif inconnu, par exemple venu d'un serveur plus récent) reçoit le
 *   message générique ;
 * - aucun message ne cite la base, un code SQL ou une valeur reçue (règle 5).
 */
import { describe, expect, it } from 'vitest';

import type { VideoPreparationRejection } from './video-processing';

import {
  calendarErrorMessage,
  GENERIC_ERROR,
  itemErrorMessage,
  PHOTO_REJECTION_MESSAGES,
  VIDEO_REJECTION_MESSAGES,
  type CalendarErrorReason,
  type ItemErrorReason,
} from './messages';

/** Motifs de la liste fermée qui ont un message propre. */
const SPECIFIC_REASONS: readonly CalendarErrorReason[] = [
  'invalid_input',
  'not_found',
  'forbidden',
  'stale',
  'limit_reached',
  'throttled',
  'not_signed_in',
  'mfa_required',
];

describe('calendarErrorMessage', () => {
  it.each(SPECIFIC_REASONS)('donne un message propre au motif %s', (reason) => {
    // Act
    const message = calendarErrorMessage(reason);

    // Assert
    expect(message).not.toBe(GENERIC_ERROR);
    expect(message.length).toBeGreaterThan(0);
  });

  it('donne des messages distincts à des motifs distincts', () => {
    // Act
    const messages = SPECIFIC_REASONS.map(calendarErrorMessage);

    // Assert
    expect(new Set(messages).size).toBe(SPECIFIC_REASONS.length);
  });

  it('donne le message générique pour unavailable', () => {
    expect(calendarErrorMessage('unavailable')).toBe(GENERIC_ERROR);
  });

  it.each(['inconnu', '', 'UNAVAILABLE'])(
    'donne le message générique pour un motif inconnu (%s)',
    (reason) => {
      expect(calendarErrorMessage(reason as CalendarErrorReason)).toBe(GENERIC_ERROR);
    },
  );

  // DÉFAUT CONNU (signalé, non corrigé ici) : `REFUSAL_MESSAGES` est un objet
  // littéral ordinaire, et `REFUSAL_MESSAGES[reason] ?? GENERIC_ERROR` renvoie
  // les propriétés héritées d'`Object.prototype` (une fonction, un objet) au
  // lieu du message générique. `it.fails` documente le défaut : ce test
  // ÉCHOUERA dès le correctif (`Object.hasOwn` ou `Map`), il faudra alors
  // remplacer `it.fails` par `it`.
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'donne le message générique pour un nom hérité d’Object.prototype (%s)',
    (reason) => {
      expect(calendarErrorMessage(reason as CalendarErrorReason)).toBe(GENERIC_ERROR);
    },
  );

  it('ne cite ni la base, ni un code SQL, ni un identifiant', () => {
    // Act
    const all = [...SPECIFIC_REASONS, 'unavailable' as const].map(calendarErrorMessage).join('\n');

    // Assert
    expect(all).not.toMatch(/postgres|supabase|sql|rpc|42501|P0002|40001|23514|22023/i);
    expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('indique les plafonds réels de la base pour limit_reached', () => {
    expect(calendarErrorMessage('limit_reached')).toMatch(/50 calendriers.*30 destinataires/);
  });
});

/** Motifs des actions des photos qui ont un message propre (étape 5c-2). */
const ITEM_REASONS: readonly ItemErrorReason[] = [
  'invalid_input',
  'not_found',
  'forbidden',
  'stale',
  'frozen',
  'incomplete',
  'limit_reached',
  'day_full',
  'throttled',
  'not_signed_in',
  'mfa_required',
];

describe('itemErrorMessage (étape 5c-2)', () => {
  it.each(ITEM_REASONS)('donne un message propre au motif %s', (reason) => {
    // Act
    const message = itemErrorMessage(reason);

    // Assert
    expect(message).not.toBe(GENERIC_ERROR);
    expect(message.length).toBeGreaterThan(0);
  });

  it('donne des messages distincts à des motifs distincts', () => {
    expect(new Set(ITEM_REASONS.map(itemErrorMessage)).size).toBe(ITEM_REASONS.length);
  });

  it('dit qu’une case déjà ouverte est figée (frozen)', () => {
    expect(itemErrorMessage('frozen')).toMatch(/déjà ouverte/);
    expect(itemErrorMessage('frozen')).toMatch(/ne peut plus être modifiée ni retirée/);
  });

  it('indique les plafonds réels de la base pour limit_reached', () => {
    expect(itemErrorMessage('limit_reached')).toMatch(/200 photos.*300 envois/);
  });

  it('indique le plafond de 5 photos par jour pour day_full (ADR 0026, D4)', () => {
    expect(itemErrorMessage('day_full')).toMatch(/5 photos/);
    expect(itemErrorMessage('day_full')).not.toBe(itemErrorMessage('limit_reached'));
  });

  it.each(['unavailable', 'inconnu', '', 'FROZEN'])(
    'donne le message générique pour %s',
    (reason) => {
      expect(itemErrorMessage(reason as ItemErrorReason)).toBe(GENERIC_ERROR);
    },
  );

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'donne le message générique pour un nom hérité d’Object.prototype (%s)',
    (reason) => {
      expect(itemErrorMessage(reason as ItemErrorReason)).toBe(GENERIC_ERROR);
    },
  );

  it('ne cite ni la base, ni un code SQL, ni un identifiant', () => {
    // Act
    const all = [...ITEM_REASONS, 'unavailable' as const].map(itemErrorMessage).join(' | ');

    // Assert
    expect(all).not.toMatch(
      /postgres|supabase|sql|rpc|storage|bucket|42501|P0002|40001|55000|23514|22023/i,
    );
    expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });
});

describe('PHOTO_REJECTION_MESSAGES (étape 5c-2)', () => {
  it('a un message distinct par motif de refus avant envoi', () => {
    // Assert
    expect(Object.keys(PHOTO_REJECTION_MESSAGES).sort()).toEqual([
      'too_large',
      'undecodable',
      'unsupported',
    ]);
    expect(new Set(Object.values(PHOTO_REJECTION_MESSAGES)).size).toBe(3);
  });

  it('nomme la limite et les formats acceptés', () => {
    expect(PHOTO_REJECTION_MESSAGES.too_large).toMatch(/25 Mo/);
    expect(PHOTO_REJECTION_MESSAGES.unsupported).toMatch(/JPEG, PNG ou HEIC/);
    expect(PHOTO_REJECTION_MESSAGES.undecodable).toMatch(/HEIC/);
  });
});

describe('VIDEO_REJECTION_MESSAGES (ADR 0037, D4)', () => {
  /** Tous les motifs de refus d'une vidéo, liste fermée. */
  const VIDEO_REASONS: readonly VideoPreparationRejection[] = [
    'too_large',
    'too_long',
    'unsupported',
    'malformed',
    'undecodable',
  ];

  it('a exactement un message par motif de refus d’une vidéo', () => {
    // Assert : une clé par motif, ni plus ni moins, et des messages distincts.
    expect(Object.keys(VIDEO_REJECTION_MESSAGES).sort()).toEqual([...VIDEO_REASONS].sort());
    expect(new Set(Object.values(VIDEO_REJECTION_MESSAGES)).size).toBe(VIDEO_REASONS.length);
  });

  it('nomme les limites et les formats acceptés', () => {
    expect(VIDEO_REJECTION_MESSAGES.too_large).toMatch(/50 Mo/u);
    expect(VIDEO_REJECTION_MESSAGES.too_long).toMatch(/30 secondes/u);
    expect(VIDEO_REJECTION_MESSAGES.unsupported).toMatch(/MP4 ou MOV/u);
  });

  it('se distingue des messages des photos', () => {
    expect(VIDEO_REJECTION_MESSAGES.too_large).not.toBe(PHOTO_REJECTION_MESSAGES.too_large);
    expect(VIDEO_REJECTION_MESSAGES.unsupported).not.toBe(PHOTO_REJECTION_MESSAGES.unsupported);
    expect(VIDEO_REJECTION_MESSAGES.undecodable).not.toBe(PHOTO_REJECTION_MESSAGES.undecodable);
  });

  it('ne contient aucun détail technique (boîte, motif interne, code, identifiant)', () => {
    // Act
    const all = Object.values(VIDEO_REJECTION_MESSAGES).join(' | ');

    // Assert
    expect(all).not.toMatch(
      /ftyp|moov|mdat|mvhd|udta|worker|unsupported_format|malformed|undecodable|too_long|exception|error|stack|0x/iu,
    );
    expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/iu);
    expect(all).not.toMatch(/blob:|https?:/iu);
  });
});
