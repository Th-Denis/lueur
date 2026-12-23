/**
 * Tests des en-têtes de sécurité statiques.
 */
import { describe, expect, it } from 'vitest';

import { NO_STORE_HEADER, PRIVATE_PAGES_SOURCE, SECURITY_HEADERS } from './security-headers';

/** Retrouve la valeur d'un en-tête, sans tenir compte de la casse. */
function headerValue(name: string): string | undefined {
  return SECURITY_HEADERS.find((header) => header.key.toLowerCase() === name.toLowerCase())?.value;
}

describe('SECURITY_HEADERS', () => {
  it('impose HTTPS pendant au moins un an, sous-domaines compris', () => {
    const hsts = headerValue('Strict-Transport-Security') ?? '';
    const maxAge = Number(/max-age=(\d+)/.exec(hsts)?.[1]);

    expect(maxAge).toBeGreaterThanOrEqual(31_536_000);
    expect(hsts).toContain('includeSubDomains');
  });

  it('interdit l’intégration du site dans un cadre', () => {
    expect(headerValue('X-Frame-Options')).toBe('DENY');
  });

  it('désactive la détection automatique du type de contenu', () => {
    expect(headerValue('X-Content-Type-Options')).toBe('nosniff');
  });

  it('ne transmet jamais l’URL de la page aux sites externes', () => {
    expect(headerValue('Referrer-Policy')).toBe('no-referrer');
  });

  it('caméra pour nos pages seulement (ADR 0035), micro et géolocalisation coupés', () => {
    const permissions = headerValue('Permissions-Policy') ?? '';

    expect(permissions).toContain('camera=(self)');
    expect(permissions).toContain('microphone=()');
    expect(permissions).toContain('geolocation=()');
  });

  it('ne déclare aucun en-tête en double', () => {
    const names = SECURITY_HEADERS.map((header) => header.key.toLowerCase());

    expect(new Set(names).size).toBe(names.length);
  });
});

describe('PRIVATE_PAGES_SOURCE (ASVS 14.3.2)', () => {
  const pattern = new RegExp(`^${PRIVATE_PAGES_SOURCE}$`);

  it('interdit toute copie', () => {
    expect(NO_STORE_HEADER).toEqual({ key: 'Cache-Control', value: 'private, no-store' });
  });

  it.each([
    '/',
    '/espace',
    '/calendriers/abc',
    '/auth/callback',
    '/icons',
    '/page.future',
    '/sw.jsx',
  ])('couvre %s', (path) => {
    expect(pattern.test(path)).toBe(true);
  });

  it.each([
    '/_next/static/chunks/a.js',
    '/api/item-reveal/x/photo',
    '/icons/icon-192.png',
    '/sw.js',
    '/icon.svg',
    '/apple-icon.png',
    '/manifest.webmanifest',
  ])('laisse %s poser le sien', (path) => {
    expect(pattern.test(path)).toBe(false);
  });
});
