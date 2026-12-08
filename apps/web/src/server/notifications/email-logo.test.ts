/**
 * Tests du logo joint aux emails du serveur web (ADR 0041, D2 révisée).
 *
 * Règles protégées :
 * - le logo encodé dans le code est exactement l'icône du site
 *   (`public/icons/icon-192.png`) : une image modifiée ou tronquée dans le
 *   code, ou une icône changée sans régénérer le module, fait échouer la CI ;
 * - c'est bien un PNG (le type annoncé dans la pièce jointe est `image/png`) ;
 * - l'identifiant de contenu est fixe, neutre (aucune donnée de compte) et
 *   sans caractère qui casserait la référence `cid:` dans le HTML.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { EMAIL_LOGO_CID, EMAIL_LOGO_PNG_BASE64 } from './email-logo';

/** Icône du site, source du logo des emails. */
const SITE_ICON_PATH = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'public',
  'icons',
  'icon-192.png',
);

/** Signature des fichiers PNG (8 premiers octets). */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('EMAIL_LOGO_PNG_BASE64', () => {
  it('décode exactement les octets de l’icône du site', () => {
    // Arrange
    const siteIcon = readFileSync(SITE_ICON_PATH);

    // Act
    const decoded = Buffer.from(EMAIL_LOGO_PNG_BASE64, 'base64');

    // Assert : mêmes octets (et donc même taille), un à un.
    expect(decoded.length).toBe(siteIcon.length);
    expect(decoded.equals(siteIcon)).toBe(true);
  });

  it('est un base64 strict, sans espace ni caractère parasite', () => {
    // Pourquoi : `Buffer.from(…, 'base64')` ignore silencieusement les
    // caractères invalides ; on vérifie donc l'alphabet et le remplissage.
    expect(EMAIL_LOGO_PNG_BASE64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(EMAIL_LOGO_PNG_BASE64.length % 4).toBe(0);
  });

  it('est un PNG carré de 192 pixels', () => {
    // Act
    const decoded = Buffer.from(EMAIL_LOGO_PNG_BASE64, 'base64');

    // Assert : signature PNG, puis largeur et hauteur de l'en-tête IHDR.
    expect(decoded.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(decoded.subarray(12, 16).toString('latin1')).toBe('IHDR');
    expect(decoded.readUInt32BE(16)).toBe(192);
    expect(decoded.readUInt32BE(20)).toBe(192);
  });
});

describe('EMAIL_LOGO_CID', () => {
  it('vaut l’identifiant fixe logo@lueur.photo', () => {
    expect(EMAIL_LOGO_CID).toBe('logo@lueur.photo');
  });

  it('ne contient aucun caractère qui casserait l’attribut src ou l’en-tête Content-ID', () => {
    expect(EMAIL_LOGO_CID).toMatch(/^[a-z0-9.-]+@[a-z0-9.-]+$/);
  });
});
