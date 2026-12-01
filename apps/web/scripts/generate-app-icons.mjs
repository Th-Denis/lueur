/**
 * Génère les icônes PNG de l'application (ADR 0028, D6) à partir du logo
 * SVG `src/app/icon.svg`, avec le Chromium de Playwright (déjà présent pour
 * les e2e : aucune dépendance ajoutée).
 *
 * Sorties :
 * - `public/icons/icon-192.png`, `public/icons/icon-512.png` : plein cadre ;
 * - `public/icons/icon-maskable-512.png` : dessin réduit à 80 % au centre
 *   (zone sûre des icônes « maskable » d'Android) ;
 * - `src/app/apple-icon.png` (180 px) : écran d'accueil d'iOS.
 *
 * Les coins arrondis du SVG sont retirés : le système d'exploitation découpe
 * lui-même la forme de l'icône.
 *
 * Usage, depuis apps/web : `node scripts/generate-app-icons.mjs`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'src/app/icon.svg'), 'utf8');
// Fond plein cadre (sans arrondi) et dessin seul, extraits du SVG source.
const drawing = source.replace(/^[\s\S]*?<rect[^>]*rx="22"[^>]*\/>/, '').replace(/<\/svg>\s*$/, '');
const full = `<rect width="96" height="96" fill="#9E2A2B"/>${drawing}`;
const maskable = `<rect width="96" height="96" fill="#9E2A2B"/><g transform="translate(9.6 9.6) scale(0.8)">${drawing}</g>`;

const outputs = [
  { body: full, size: 192, path: 'public/icons/icon-192.png' },
  { body: full, size: 512, path: 'public/icons/icon-512.png' },
  { body: maskable, size: 512, path: 'public/icons/icon-maskable-512.png' },
  { body: full, size: 180, path: 'src/app/apple-icon.png' },
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const { body, size, path } of outputs) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0"><svg xmlns="http://www.w3.org/2000/svg" width="${String(size)}" height="${String(size)}" viewBox="0 0 96 96">${body}</svg></body></html>`,
  );
  await page.screenshot({ path: join(root, path) });
}
await browser.close();
