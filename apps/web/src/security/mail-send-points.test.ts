/**
 * Test d'architecture : points d'envoi des emails (étape 8b-1, ADR 0023, D1,
 * relecture 8b-1, N5).
 *
 * Pourquoi : le plafond des alertes de sécurité n'a de sens que si TOUT email
 * passe par l'un des deux points prévus :
 * - `features/auth/application/security-alerts.ts` (alertes plafonnées par
 *   compte et par type) ;
 * - `features/notifications/application/dispatch.ts` (emails planifiés,
 *   réservés en base avant l'envoi) ;
 * - `features/maintenance/application/security-alerts.ts` (alertes
 *   d'exploitation, 8c, ADR 0040 : réservées en base avant l'envoi, au plus
 *   une par catégorie toutes les 6 h, vers la seule adresse d'exploitation).
 * Un `mailer.send(` ajouté ailleurs contournerait le plafond (rafale
 * d'alertes) ou la réservation (email d'invitation immédiat, énumération par
 * la durée). Ce test lit les sources de `src/` (fichiers de test et doublures
 * exclus) et échoue s'il en trouve un.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/** Racine des sources du site. */
const SOURCE_ROOT = path.join(import.meta.dirname, '..');

/** Seuls fichiers autorisés à appeler le mailer (chemins relatifs à `src/`). */
const ALLOWED_SEND_POINTS = [
  'features/auth/application/security-alerts.ts',
  'features/notifications/application/dispatch.ts',
  'features/maintenance/application/security-alerts.ts',
];

/**
 * Appel du mailer : `mailer.send(`, `mailer?.send(`, avec espaces ou retour
 * à la ligne éventuels (`dependencies.auth.mailer\n  .send(`).
 */
const MAILER_SEND = /\bmailer\s*\??\.\s*send\s*\(/;

/**
 * Liste récursivement les fichiers TypeScript livrés (hors tests et doublures).
 *
 * @param directory - Dossier à parcourir.
 * @returns Les chemins absolus.
 */
function listShippedSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' ? [] : listShippedSources(fullPath);
    }
    const isSource = /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts');
    const isTestOnly = /\.test\.tsx?$/.test(entry.name) || entry.name.endsWith('test-doubles.ts');
    return isSource && !isTestOnly ? [fullPath] : [];
  });
}

/**
 * Retire les commentaires d'un source (un exemple de JSDoc n'est pas un appel).
 *
 * @param source - Texte du fichier.
 * @returns Le texte sans commentaires de bloc ni de ligne.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * Indique si un source appelle le mailer.
 *
 * @param source - Texte du fichier.
 * @returns `true` si un appel `mailer.send(` y figure hors commentaire.
 */
function callsMailer(source: string): boolean {
  return MAILER_SEND.test(stripComments(source));
}

describe('points d’envoi des emails (relecture 8b-1, N5)', () => {
  it('n’appelle mailer.send( que depuis les trois points autorisés', () => {
    // Arrange
    const sources = listShippedSources(SOURCE_ROOT);

    // Act
    const offenders = sources
      .filter((file) => callsMailer(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SOURCE_ROOT, file).split(path.sep).join('/'))
      .filter((relative) => !ALLOWED_SEND_POINTS.includes(relative));

    // Assert
    expect(offenders).toEqual([]);
  });

  it('trouve bien un appel dans chacun des points autorisés (le test n’est pas aveugle)', () => {
    // Act + Assert : si un point d'envoi est renommé, la liste doit suivre.
    for (const relative of ALLOWED_SEND_POINTS) {
      const source = readFileSync(path.join(SOURCE_ROOT, relative), 'utf8');
      expect(callsMailer(source), relative).toBe(true);
    }
  });

  it.each([
    ['appel direct', 'await dependencies.mailer.send(email, notice);', true],
    ['appel sur deux lignes', 'await dependencies.auth.mailer\n  .send(email, notice);', true],
    ['appel optionnel', 'await deps.mailer?.send(email, notice);', true],
    ['exemple dans un commentaire', '/** await mailer.send(email, notice); */', false],
    ['commentaire de ligne', '// mailer.send(email, notice)', false],
  ])('reconnaît un %s', (_label, source, expected) => {
    // Act + Assert
    expect(callsMailer(source)).toBe(expected);
  });
});
