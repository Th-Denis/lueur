/**
 * Gestes e2e de la grille du propriétaire et de l'édition d'un jour (ADR
 * 0026, Conséquences et D4), partagés par les tests qui ajoutent,
 * remplacent ou retirent des photos. Jamais livrés.
 *
 * - `openDay` : va au mois du jour par le champ « Aller au mois », touche la
 *   case et attend la fenêtre d'édition ;
 * - `addPhotosToDay` : heure d'ouverture (une pour toute la sélection), puis
 *   sélection d'un ou plusieurs fichiers, envoyés sans retouche ;
 * - `confirmPendingPhotos` : valide la liste « Avant l'envoi » (ADR 0033) :
 *   depuis l'éditeur de photo, rien ne part avant ce bouton ;
 * - `sendPhotoForDay` : une photo, et attente de son état « prête ».
 */
import { expect, type Locator, type Page } from '@playwright/test';

import { makeJpegWithExif } from './photo-flows';

/** État d'une photo prête, dans l'édition du jour. */
export const READY = '(prête)';
/** État d'un envoi inachevé. */
export const UNFINISHED = '(envoi inachevé)';
/** État d'une photo figée (ouverte chez un destinataire). */
export const FROZEN = '(figée)';
/** État d'une photo envoyée : prête, ou déjà figée. */
export const SENT = /^\((prête|figée)\)$/;
/** Nom accessible de la grille du propriétaire. */
export const OWNER_GRID = 'Calendrier de mes photos';

/** Format des dates affichées par l'application (date flottante lue en UTC). */
const SHOWN_DAY_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Fichier choisi dans le sélecteur. */
export interface PickedFile {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

/**
 * Date d'un jour telle que l'application l'affiche.
 *
 * @param day - Jour `AAAA-MM-JJ`.
 * @returns « 24 décembre 2099 ».
 */
export function shownDay(day: string): string {
  return SHOWN_DAY_FORMAT.format(new Date(`${day}T00:00:00Z`));
}

/**
 * Échappe un texte pour une expression régulière.
 *
 * @param text - Texte.
 * @returns Le texte échappé.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Case d'un jour dans la grille du propriétaire (son nom commence par la date).
 *
 * @param page - Page du calendrier.
 * @param day - Jour `AAAA-MM-JJ`.
 * @returns Le bouton de la case.
 */
export function dayCell(page: Page, day: string): Locator {
  return page
    .getByRole('region', { name: OWNER_GRID })
    .getByRole('button', { name: new RegExp(`^${escapeRegExp(shownDay(day))} :`) });
}

/**
 * Fenêtre d'édition du jour ouverte.
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur du dialogue.
 */
export function dayEditor(page: Page): Locator {
  return page.getByRole('dialog');
}

/**
 * Ferme l'édition du jour si elle est ouverte.
 *
 * @param page - Page du calendrier.
 */
export async function closeDay(page: Page): Promise<void> {
  const dialog = dayEditor(page);
  if ((await dialog.count()) === 0) {
    return;
  }
  await dialog.getByRole('button', { name: 'Fermer' }).click();
  await expect(dialog).toHaveCount(0);
}

/**
 * Affiche le mois d'un jour, par le champ « Aller au mois ».
 *
 * @param page - Page du calendrier (édition du jour fermée).
 * @param day - Jour `AAAA-MM-JJ`.
 */
export async function goToMonth(page: Page, day: string): Promise<void> {
  await page.getByLabel('Aller au mois').fill(day.slice(0, 7));
}

/**
 * Ouvre l'édition d'un jour (en fermant d'abord celle d'un autre jour).
 *
 * @param page - Page du calendrier.
 * @param day - Jour `AAAA-MM-JJ`.
 * @returns Le dialogue.
 */
export async function openDay(page: Page, day: string): Promise<Locator> {
  await closeDay(page);
  await goToMonth(page, day);
  await dayCell(page, day).click();
  const dialog = dayEditor(page);
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(shownDay(day));
  return dialog;
}

/**
 * Lignes des photos du jour ouvert dont le texte contient un fragment.
 *
 * @param page - Page du calendrier.
 * @param fragment - Fragment (« 24 décembre 2099 à 08:00 »).
 * @returns Le localisateur.
 */
export function dayPhotoRow(page: Page, fragment: string): Locator {
  return dayEditor(page).locator('.item-list__item').filter({ hasText: fragment });
}

/**
 * Ouvre le jour, choisit l'heure, sélectionne les fichiers puis valide la
 * liste « Avant l'envoi » sans retouche (`confirmPendingPhotos`).
 *
 * @param page - Page du calendrier.
 * @param when - Date et heure `AAAA-MM-JJTHH:MM`.
 * @param files - Fichiers sélectionnés d'un coup.
 * @returns Le dialogue.
 */
export async function addPhotosToDay(
  page: Page,
  when: string,
  files: readonly PickedFile[],
): Promise<Locator> {
  const dialog = await openDay(page, when.slice(0, 10));
  await dialog.getByLabel('Heure d’ouverture').fill(when.slice(11, 16));
  await dialog.getByLabel('Ajouter des photos').setInputFiles([...files]);
  await confirmPendingPhotos(dialog);
  return dialog;
}

/**
 * Valide la liste « Avant l'envoi » (photos choisies, retouches possibles) :
 * « Envoyer la photo », « Envoyer les N photos » ou « Remplacer la photo ».
 *
 * @param scope - Fenêtre du jour (ou la page).
 */
export async function confirmPendingPhotos(scope: Locator | Page): Promise<void> {
  await scope
    .getByRole('button', { name: /^(Envoyer la photo|Envoyer les \d+ photos|Remplacer la photo)$/ })
    .click();
}

/**
 * Envoie une photo de test pour un jour et attend qu'elle soit envoyée
 * (« prête », ou « figée » si sa date est déjà passée pour un destinataire).
 *
 * @param page - Page du calendrier.
 * @param hue - Teinte de l'image de test.
 * @param when - Date et heure `AAAA-MM-JJTHH:MM`.
 * @returns Le dialogue, resté ouvert sur ce jour.
 */
export async function sendPhotoForDay(page: Page, hue: number, when: string): Promise<Locator> {
  const buffer = await makeJpegWithExif(page, hue);
  const dialog = await addPhotosToDay(page, when, [
    { name: `photo-${String(hue)}.jpg`, mimeType: 'image/jpeg', buffer },
  ]);
  const shown = `${shownDay(when.slice(0, 10))} à ${when.slice(11, 16)}`;
  // Envoyée : « prête », ou déjà « figée » si sa date est passée pour un
  // destinataire actuel.
  await expect(dayPhotoRow(page, shown).locator('.contact-list__status').first()).toHaveText(SENT, {
    timeout: 30_000,
  });
  return dialog;
}
