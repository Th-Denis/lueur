/**
 * Aides des tests end-to-end du kit de secours (ADR 0046).
 *
 * Sur un poste de bureau (pointeur fin), « Enregistrer mon kit de secours »
 * télécharge le PDF : Playwright l'intercepte (événement `download`) et ces
 * aides relisent les 12 mots qu'il contient, pour vérifier son contenu, puis
 * s'en servir comme l'utilisateur (restauration sur un autre appareil) et
 * contrôler qu'aucun mot ne part vers le serveur (règle 1).
 *
 * Format relu (voir packages/core/src/recovery-kit/recovery-kit.ts) : chaque
 * mot est une ligne de texte PDF `(<n>. <mot>) Tj`, en Windows-1252. Le
 * français BIP39 n'a que des lettres de Latin-1 (é, è, ê, ï…) : la lecture
 * en `latin1` les restitue telles quelles.
 */
import { readFile } from 'node:fs/promises';

import { expect, type Download, type Page } from '@playwright/test';

/** Nom du fichier proposé au téléchargement. */
export const KIT_FILENAME = 'kit-de-secours-lueur.pdf';

/** Titre de l'étape du kit à l'inscription. */
export const KIT_HEADING = 'Enregistrez votre kit de secours';

/**
 * Lit les 12 mots d'un kit de secours PDF.
 *
 * @param pdf - Contenu du fichier.
 * @returns Les mots, dans l'ordre (12, sinon l'assertion échoue).
 */
export function kitWords(pdf: Buffer): string[] {
  const text = pdf.toString('latin1');
  expect(text.startsWith('%PDF-')).toBe(true);
  const words: string[] = [];
  for (const match of text.matchAll(/\((\d{1,2})\. (\p{Ll}+)\) Tj/gu)) {
    words[Number(match[1]) - 1] = match[2] ?? '';
  }
  expect(words).toHaveLength(12);
  expect(words.every((word) => word.length > 0)).toBe(true);
  return words;
}

/**
 * Enregistre le kit depuis l'étape « Enregistrez votre kit de secours »
 * (téléchargement intercepté) et renvoie ses mots.
 *
 * @param page - Page Playwright, sur l'étape du kit.
 * @returns Les 12 mots du kit téléchargé.
 */
export async function downloadKit(page: Page): Promise<string[]> {
  await expect(page.getByRole('heading', { name: KIT_HEADING })).toBeVisible({ timeout: 30_000 });
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Enregistrer mon kit de secours' }).click();
  const download: Download = await downloading;
  expect(download.suggestedFilename()).toBe(KIT_FILENAME);
  const path = await download.path();
  return kitWords(await readFile(path));
}

/**
 * Enregistre le kit puis termine l'inscription (« C'est fait, continuer »),
 * jusqu'à l'espace.
 *
 * @param page - Page Playwright, sur l'étape du kit.
 * @returns Les 12 mots du kit téléchargé.
 */
export async function saveKitAndContinue(page: Page): Promise<string[]> {
  const words = await downloadKit(page);
  await page.getByRole('button', { name: 'C’est fait, continuer' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  return words;
}
