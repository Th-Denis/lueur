/**
 * Tests de la lecture des indicateurs de sauvegarde d'une passkey
 * (ADR 0045) : BE et BS levés ensemble seulement, réponse prudente sinon.
 */
import { describe, expect, it } from 'vitest';

import { isCredentialBackedUp } from './authenticator-flags';

/**
 * Données d'authentificateur minimales : 32 octets d'empreinte, l'octet
 * d'indicateurs, puis le compteur de signatures (4 octets).
 *
 * @param flags - Octet d'indicateurs.
 * @returns Les données.
 */
function authenticatorData(flags: number): Uint8Array {
  const data = new Uint8Array(37);
  data[32] = flags;
  return data;
}

describe('isCredentialBackedUp', () => {
  it('rend vrai quand BE et BS sont levés (passkey synchronisée)', () => {
    // UP (0x01) + UV (0x04) + BE (0x08) + BS (0x10).
    expect(isCredentialBackedUp(authenticatorData(0x1d))).toBe(true);
  });

  it('rend faux pour une passkey synchronisable mais pas synchronisée (BE seul)', () => {
    expect(isCredentialBackedUp(authenticatorData(0x0d))).toBe(false);
  });

  it('rend faux pour une passkey liée à l’appareil (ni BE ni BS)', () => {
    expect(isCredentialBackedUp(authenticatorData(0x05))).toBe(false);
  });

  it('rend faux pour BS sans BE, combinaison interdite par la norme', () => {
    expect(isCredentialBackedUp(authenticatorData(0x15))).toBe(false);
  });

  it('rend faux pour des données trop courtes', () => {
    expect(isCredentialBackedUp(new Uint8Array(32))).toBe(false);
    expect(isCredentialBackedUp(new Uint8Array(0))).toBe(false);
  });
});
