/**
 * Tests de `isActiveSection` : l'onglet actif suit la rubrique et ses
 * sous-pages, jamais un simple début de mot.
 */
import { describe, expect, it } from 'vitest';

import { isActiveSection } from './nav-sections';

describe('isActiveSection', () => {
  it('active la rubrique elle-même et ses sous-pages', () => {
    expect(isActiveSection('/calendriers', ['/calendriers'])).toBe(true);
    expect(
      isActiveSection('/calendriers/0190a1b2-0000-7000-8000-000000000001', ['/calendriers']),
    ).toBe(true);
  });

  it('regroupe le compte et les réglages sous le même onglet', () => {
    expect(isActiveSection('/espace', ['/espace', '/reglages'])).toBe(true);
    expect(isActiveSection('/reglages/securite', ['/espace', '/reglages'])).toBe(true);
  });

  it('ne confond pas un simple début de mot ni une autre rubrique', () => {
    expect(isActiveSection('/recusables', ['/recus'])).toBe(false);
    expect(isActiveSection('/contacts', ['/calendriers'])).toBe(false);
    expect(isActiveSection('/', ['/recus'])).toBe(false);
  });
});
