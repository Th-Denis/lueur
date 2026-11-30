/**
 * Tests du contrôle d'origine des routes serveur qui modifient des données
 * (étape 5c-2, ADR 0017, D3 : protection CSRF de la route d'envoi).
 *
 * Règles protégées (refus fermé) :
 * - `Origin` obligatoire : absent, `null` (origine opaque), malformé ou
 *   désignant un autre hôte ou un autre port → refus ;
 * - hôte de référence : premier élément de `X-Forwarded-Host` derrière un
 *   mandataire, `Host` sinon ; aucun hôte → refus ;
 * - `Sec-Fetch-Site` : `same-origin` ou absent (navigateur ancien, client
 *   hors navigateur) acceptés ; `cross-site`, `same-site` et `none` refusés,
 *   même si `Origin` correspond.
 */
import { describe, expect, it } from 'vitest';

import { isSameOriginRequest } from './same-origin';

/**
 * En-têtes de test (noms en minuscules, comme `Headers`).
 *
 * @param values - En-têtes présents.
 * @returns Le lecteur d'en-têtes.
 */
function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

/** Requête nominale d'une page de notre origine. */
const SAME = {
  origin: 'https://lueur.example',
  host: 'lueur.example',
  'sec-fetch-site': 'same-origin',
};

describe('isSameOriginRequest', () => {
  it('accepte une requête de notre origine', () => {
    expect(isSameOriginRequest(headers(SAME))).toBe(true);
  });

  it('accepte une requête sans Sec-Fetch-Site (navigateur ancien) dont Origin correspond', () => {
    expect(
      isSameOriginRequest(headers({ origin: 'https://lueur.example', host: 'lueur.example' })),
    ).toBe(true);
  });

  it('accepte un port explicite identique', () => {
    expect(
      isSameOriginRequest(headers({ origin: 'http://127.0.0.1:3100', host: '127.0.0.1:3100' })),
    ).toBe(true);
  });

  it.each([
    ['Origin absent', { host: 'lueur.example', 'sec-fetch-site': 'same-origin' }],
    ['Origin « null » (origine opaque)', { ...SAME, origin: 'null' }],
    ['Origin d’un autre hôte', { ...SAME, origin: 'https://attaquant.example' }],
    ['Origin d’un sous-domaine', { ...SAME, origin: 'https://evil.lueur.example' }],
    ['Origin d’un hôte suffixé', { ...SAME, origin: 'https://lueur.example.attaquant.test' }],
    ['Origin d’un autre port', { ...SAME, origin: 'https://lueur.example:8443' }],
    ['Origin malformé', { ...SAME, origin: 'pas une url' }],
    ['Origin vide', { ...SAME, origin: '' }],
    ['Host absent', { origin: 'https://lueur.example', 'sec-fetch-site': 'same-origin' }],
    ['Host vide', { ...SAME, host: '' }],
  ])('refuse : %s', (_label, values) => {
    expect(isSameOriginRequest(headers(values))).toBe(false);
  });

  it.each(['cross-site', 'same-site', 'none', 'SAME-ORIGIN'])(
    'refuse Sec-Fetch-Site « %s » même si Origin correspond',
    (fetchSite) => {
      expect(isSameOriginRequest(headers({ ...SAME, 'sec-fetch-site': fetchSite }))).toBe(false);
    },
  );

  it('compare Origin au premier hôte de X-Forwarded-Host derrière un mandataire', () => {
    // Arrange : le serveur interne s'appelle autrement.
    const values = {
      origin: 'https://lueur.example',
      host: 'conteneur-interne:3000',
      'x-forwarded-host': 'lueur.example, mandataire-2.interne',
    };

    // Act + Assert
    expect(isSameOriginRequest(headers(values))).toBe(true);
  });

  it('refuse quand Origin ne correspond qu’à Host, et pas au X-Forwarded-Host présent', () => {
    // Arrange
    const values = {
      origin: 'https://conteneur-interne:3000',
      host: 'conteneur-interne:3000',
      'x-forwarded-host': 'lueur.example',
    };

    // Act + Assert
    expect(isSameOriginRequest(headers(values))).toBe(false);
  });

  it('refuse quand Origin correspond au second hôte de X-Forwarded-Host seulement', () => {
    expect(
      isSameOriginRequest(
        headers({
          origin: 'https://attaquant.example',
          host: 'lueur.example',
          'x-forwarded-host': 'lueur.example, attaquant.example',
        }),
      ),
    ).toBe(false);
  });

  it('revient à Host quand X-Forwarded-Host est vide', () => {
    expect(isSameOriginRequest(headers({ ...SAME, 'x-forwarded-host': ' ' }))).toBe(true);
  });
});
