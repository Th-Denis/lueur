/**
 * Tests du nom lisible d'un appareil web.
 *
 * Règles protégées : libellé grossier (famille du navigateur et du système
 * seulement, minimisation des données), toujours conforme à la contrainte
 * `devices_name_check` (1 à 64 caractères, sans caractère de contrôle), quel
 * que soit l'en-tête reçu (il vient du client et peut mentir).
 */
import { describe, expect, it } from 'vitest';

import { deviceNameFromUserAgent } from './device-name';

describe('deviceNameFromUserAgent', () => {
  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Firefox sur Linux'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      'Chrome sur Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
      'Edge sur Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 OPR/120.0.0.0',
      'Opera sur Windows',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      'Safari sur macOS',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'Safari sur iOS',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1',
      'Chrome sur iOS',
    ],
    [
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
      'Chrome sur Android',
    ],
    [
      'Mozilla/5.0 (X11; CrOS x86_64 16000.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      'Chrome sur ChromeOS',
    ],
  ])('reconnaît la famille du navigateur et du système', (userAgent, expected) => {
    expect(deviceNameFromUserAgent(userAgent)).toBe(expected);
  });

  it('donne un libellé générique sans en-tête', () => {
    expect(deviceNameFromUserAgent(null)).toBe('Navigateur web');
    expect(deviceNameFromUserAgent('')).toBe('Navigateur web');
  });

  it('ne reprend jamais le texte libre de l’en-tête (version, modèle, injection)', () => {
    // Arrange
    const hostile = `curl/8.0 <script>alert(1)</script>\u0000\n${'x'.repeat(5000)}`;

    // Act
    const name = deviceNameFromUserAgent(hostile);

    // Assert : libellé tiré d'une liste fermée, conforme à devices_name_check.
    expect(name).toBe('Navigateur web');
    expect(name.length).toBeGreaterThanOrEqual(1);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).not.toMatch(/\p{Cc}/u);
  });

  it('ne lit que les 512 premiers caractères de l’en-tête', () => {
    // Arrange : la marque Firefox est rejetée au-delà de 512 caractères.
    const userAgent = `${'x'.repeat(512)} Firefox/140.0 (Windows)`;

    // Assert
    expect(deviceNameFromUserAgent(userAgent)).toBe('Navigateur web');
  });
});
