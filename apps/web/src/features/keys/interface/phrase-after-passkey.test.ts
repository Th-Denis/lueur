/**
 * Tests de la raison d'afficher la phrase après une passkey (ADR 0045) :
 * liste fermée, valeurs inconnues ignorées, adresse construite.
 */
import { describe, expect, it } from 'vitest';

import { parsePhraseAfterPasskeyReason, phrasePageFor } from './phrase-after-passkey';

describe('parsePhraseAfterPasskeyReason', () => {
  it('reconnaît les deux raisons prévues', () => {
    expect(parsePhraseAfterPasskeyReason('passkey-locale')).toBe('passkey-locale');
    expect(parsePhraseAfterPasskeyReason('passkey-echec')).toBe('passkey-echec');
  });

  it('ignore une valeur absente, inconnue ou répétée', () => {
    expect(parsePhraseAfterPasskeyReason(undefined)).toBeNull();
    expect(parsePhraseAfterPasskeyReason('')).toBeNull();
    expect(parsePhraseAfterPasskeyReason('<script>')).toBeNull();
    expect(parsePhraseAfterPasskeyReason(['passkey-locale', 'passkey-echec'])).toBeNull();
  });
});

describe('phrasePageFor', () => {
  it('construit l’adresse de la page de la phrase avec sa raison', () => {
    expect(phrasePageFor('passkey-locale')).toBe('/espace/phrase?raison=passkey-locale');
  });

  it('rend une adresse dont la raison se relit à l’identique', () => {
    const url = new URL(phrasePageFor('passkey-echec'), 'https://lueur.photo');
    expect(parsePhraseAfterPasskeyReason(url.searchParams.get('raison'))).toBe('passkey-echec');
  });
});
