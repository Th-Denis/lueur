/**
 * Tests de la règle d'ouverture automatique d'une case (ADR 0042, option A ;
 * relecture de sécurité N1 et N2).
 *
 * Pourquoi ces cas : la règle protège la règle 3 (rien de non révélé n'est
 * téléchargé) et les plafonds de téléchargement (règle 13). Chaque condition
 * est retirée à tour de rôle : une seule manquante suffit à refuser.
 */
import { describe, expect, it } from 'vitest';

import { AUTO_OPEN_DELAY_MS, shouldAutoOpen, type AutoOpenInput } from './slot-auto-open';

/** Case déjà vue, ouverte en base, prête : la seule qui s'ouvre seule. */
const READY: AutoOpenInput = {
  autoOpen: true,
  alreadyAttempted: false,
  doorPhase: 'closed',
  alreadySeen: true,
  slotIsOpen: true,
  hasItem: true,
  hasSigningKey: true,
};

describe('shouldAutoOpen', () => {
  it('ouvre seule une case déjà vue, ouverte en base, sur laquelle personne n’a agi', () => {
    expect(shouldAutoOpen(READY)).toBe(true);
  });

  it.each<[string, Partial<AutoOpenInput>]>([
    ['ouverture automatique non demandée', { autoOpen: false }],
    ['déjà tentée pour cette porte', { alreadyAttempted: true }],
    ['case jamais vue : le geste « Ouvrir » reste nécessaire', { alreadySeen: false }],
    ['case fermée selon la base (règle 3)', { slotIsOpen: false }],
    ['item absent', { hasItem: false }],
    ['clé de l’expéditeur non crue', { hasSigningKey: false }],
  ])('refuse : %s', (_label, change) => {
    expect(shouldAutoOpen({ ...READY, ...change })).toBe(false);
  });

  it.each(['loading', 'opening', 'open', 'error'] as const)(
    'ne rouvre pas une porte déjà en phase « %s » (N1 : pas de second téléchargement)',
    (doorPhase) => {
      expect(shouldAutoOpen({ ...READY, doorPhase })).toBe(false);
    },
  );
});

describe('AUTO_OPEN_DELAY_MS', () => {
  it('laisse traverser une étape en balayant sans télécharger (N2), sans se faire sentir', () => {
    expect(AUTO_OPEN_DELAY_MS).toBeGreaterThanOrEqual(200);
    expect(AUTO_OPEN_DELAY_MS).toBeLessThanOrEqual(500);
  });
});
