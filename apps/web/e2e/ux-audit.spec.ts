/**
 * État des lieux visuel du site à 375 px (iPhone), pour préparer une passe
 * UX/UI « application mobile ». Jamais livré, et HORS de la suite par défaut :
 * le fichier ne s'exécute que si `LUEUR_UX_AUDIT_DIR=<dossier>` est défini
 * (sinon le test est marqué « ignoré »).
 *
 * Pourquoi un fichier dédié plutôt que les captures déjà présentes dans
 * day-photos.spec.ts et received.spec.ts : ces captures sont éparses, au
 * format de l'écran visible seulement, et liées aux assertions de sécurité de
 * chaque test. Ici, un seul parcours réaliste traverse tous les écrans, dans
 * l'ordre d'un nouvel utilisateur, et enregistre chaque écran en pleine page
 * (375 × 812, densité 2) sous `NN-ecran.png`.
 *
 * Données : deux comptes A (expéditrice) et B (destinataire), contacts
 * acceptés et vérifiés, un calendrier de A partagé avec B (une pile de 3
 * photos et une photo simple au mois précédent, donc ouvertes ; une photo
 * fermée le 24 du mois suivant), un second calendrier de A avec une photo le
 * même jour que la pile (deux puces de filtre et deux intercalaires chez B).
 * Les dates sont relatives au mois courant de la machine de test, comme dans
 * received.spec.ts ; l'horloge n'est jamais modifiée.
 *
 * Aucune assertion de sécurité : les attentes servent seulement à capturer
 * des écrans stables.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Browser, type Page } from '@playwright/test';

import { assignUniqueIp, newTestPseudo, submitPseudo } from './support/auth-flows';
import {
  addPhotosToDay,
  confirmPendingPhotos,
  closeDay,
  dayCell,
  dayEditor,
  dayPhotoRow,
  goToMonth,
  openDay,
  SENT,
  sendPhotoForDay,
  shownDay,
  type PickedFile,
} from './support/day-editor';
import { newTestEmail, TEST_PASSWORD, waitForEmailLink } from './support/local-stack';
import {
  addRecipient,
  createCalendar,
  createVerifiedAccount,
  makeJpegWithExif,
} from './support/photo-flows';
import { freshTotpCode } from './support/totp';

/** Dossier des captures ; vide = fichier ignoré. */
const AUDIT_DIR = process.env['LUEUR_UX_AUDIT_DIR'] ?? '';
/** Format iPhone : 375 × 812, densité 2. */
// Téléphone par défaut ; `LUEUR_UX_AUDIT_DESKTOP=1` capture en largeur PC
// (barre de navigation en haut, page d'un calendrier en deux colonnes).
const MOBILE =
  process.env['LUEUR_UX_AUDIT_DESKTOP'] === '1'
    ? ({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } as const)
    : ({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2 } as const);
/** Titres des calendriers. */
const MAIN_TITLE = 'Avent de Béa 2026';
const SECOND_TITLE = 'Vacances à Sète';
/** Nom accessible de la grille des reçus. */
const RECEIVED_GRID = 'Calendrier des photos reçues';

test.skip(AUDIT_DIR === '', 'audit visuel : définir LUEUR_UX_AUDIT_DIR pour l’exécuter');
test.use(MOBILE);

/** Numéro de la prochaine capture. */
let shotNumber = 0;

/**
 * Enregistre une capture pleine page, numérotée dans l'ordre du parcours.
 *
 * @param page - Page Playwright.
 * @param name - Nom de l'écran (minuscules, tirets).
 * @param fullPage - `false` pour une fenêtre modale (feuille, visionneuse) :
 *   en pleine page, l'élément fixe serait posé au milieu de la page longue.
 */
async function shot(page: Page, name: string, fullPage = true): Promise<void> {
  shotNumber += 1;
  await page.waitForLoadState('networkidle').catch(() => undefined);
  // Laisse les transitions (ouverture d'une feuille, d'une visionneuse) finir.
  await page.waitForTimeout(500);
  await page.screenshot({
    path: join(AUDIT_DIR, `${String(shotNumber).padStart(2, '0')}-${name}.png`),
    fullPage,
    animations: 'disabled',
  });
}

/**
 * Ouvre un second « appareil » au format mobile, avec sa propre IP.
 *
 * @param browser - Navigateur.
 * @param baseURL - Adresse du site testé.
 * @returns La page.
 */
async function mobileDevice(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const context = await browser.newContext({
    ...MOBILE,
    ...(baseURL === undefined ? {} : { baseURL }),
  });
  await assignUniqueIp(context);
  return context.newPage();
}

/**
 * Jour `AAAA-MM-JJ` relatif au mois courant.
 *
 * @param monthOffset - Décalage en mois.
 * @param day - Jour du mois.
 * @returns Le jour.
 */
function relativeDay(monthOffset: number, day: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() + monthOffset, day))
    .toISOString()
    .slice(0, 10);
}

/**
 * Photos de test distinctes.
 *
 * @param page - Page de notre origine (canevas).
 * @param count - Nombre de photos.
 * @param firstHue - Teinte de la première.
 * @returns Les fichiers.
 */
async function testPhotos(page: Page, count: number, firstHue: number): Promise<PickedFile[]> {
  const files: PickedFile[] = [];
  for (let index = 0; index < count; index += 1) {
    files.push({
      name: `photo-${String(index + 1)}.jpg`,
      mimeType: 'image/jpeg',
      buffer: await makeJpegWithExif(page, firstHue + index * 50),
    });
  }
  return files;
}

/**
 * Bouton d'un jour de la grille des reçus.
 *
 * @param page - Page `/recus`.
 * @param day - Jour `AAAA-MM-JJ`.
 * @returns Le localisateur.
 */
function receivedDay(page: Page, day: string) {
  return page
    .getByRole('region', { name: RECEIVED_GRID })
    .getByRole('button', { name: new RegExp(`^${shownDay(day)} : `) });
}

/**
 * Change de mois dans la grille des reçus.
 *
 * @param page - Page `/recus`.
 * @param direction - « Mois précédent » ou « Mois suivant ».
 */
async function stepMonth(page: Page, direction: 'Mois précédent' | 'Mois suivant'): Promise<void> {
  await page
    .getByRole('region', { name: RECEIVED_GRID })
    .getByRole('button', { name: direction })
    .click();
}

test('audit UX : parcours complet en 375 px', async ({ page, context, browser, baseURL }) => {
  test.setTimeout(600_000);
  mkdirSync(AUDIT_DIR, { recursive: true });
  await assignUniqueIp(context);

  const pileDay = relativeDay(-1, 3);
  const singleDay = relativeDay(-1, 5);
  const closedDay = relativeDay(1, 24);

  // --- Écrans publics ---------------------------------------------------
  await page.goto('/');
  await shot(page, 'accueil');
  await page.goto('/connexion');
  await shot(page, 'connexion');
  await page.goto('/connexion/lien');
  await shot(page, 'connexion-lien');
  await page.goto('/mot-de-passe/oubli');
  await shot(page, 'mot-de-passe-oubli');
  await page.goto('/inscription');
  await shot(page, 'inscription');

  // --- Inscription de A, pseudo, clés -------------------------------------
  const emailA = newTestEmail('ux-a');
  const requestedAt = new Date(Date.now() - 1000);
  await page.getByLabel('Adresse email').fill(emailA);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('main').getByRole('status')).toContainText('email de confirmation');
  await shot(page, 'inscription-envoyee');
  await page.goto(await waitForEmailLink(emailA, { after: requestedAt }));
  await expect(page).toHaveURL(/\/bienvenue$/);
  await shot(page, 'bienvenue-pseudo');
  const alice = newTestPseudo('alice');
  await submitPseudo(page, alice);
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await shot(page, 'cles-intro');
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  const words = page.locator('.recovery-phrase li');
  await expect(words).toHaveCount(12, { timeout: 30_000 });
  const phrase = await words.allTextContents();
  await shot(page, 'cles-phrase');
  await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();
  await shot(page, 'cles-ressaisie');
  for (const field of await page.getByLabel(/^Mot n° \d+$/).all()) {
    const position = Number(((await field.getAttribute('name')) ?? '').replace('word-', ''));
    await field.fill(phrase[position] ?? '');
  }
  await page.getByRole('button', { name: 'Valider' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  await shot(page, 'espace');

  // --- B, contacts --------------------------------------------------------
  const beaPage = await mobileDevice(browser, baseURL);
  const bea = await createVerifiedAccount(beaPage, 'bea');
  await page.goto('/contacts');
  await shot(page, 'contacts-vide');
  await page.getByLabel('Email ou pseudo').fill(bea);
  await page.getByRole('button', { name: 'Inviter', exact: true }).click();
  await expect(page.getByRole('main').getByRole('status')).not.toBeEmpty();
  await shot(page, 'contacts-invitation-envoyee');
  await beaPage.goto('/contacts');
  await expect(beaPage.locator('.contact-list__item').filter({ hasText: alice })).toBeVisible();
  await shot(beaPage, 'contacts-invitation-recue-b');
  await beaPage
    .locator('.contact-list__item')
    .filter({ hasText: alice })
    .getByRole('button', { name: 'Accepter' })
    .click();
  await expect(beaPage.getByRole('main').getByRole('status')).toHaveText('Invitation acceptée.');
  await page.goto('/contacts');
  await shot(page, 'contacts-accepte');
  const beaItem = page.locator('.contact-list__item').filter({ hasText: bea });
  await beaItem.getByRole('button', { name: 'Vérifier', exact: true }).click();
  await expect(page.getByLabel(`Numéro de sécurité avec ${bea}`)).toBeVisible();
  await shot(page, 'contacts-verification-empreinte');
  await page.getByRole('button', { name: 'Les numéros sont identiques' }).click();
  await expect(beaItem.getByRole('button', { name: 'Vérifier', exact: true })).toHaveCount(0, {
    timeout: 15_000,
  });
  await shot(page, 'contacts-verifie');
  // B vérifie aussi A, pour un état « tout vert ».
  const aliceItem = beaPage.locator('.contact-list__item').filter({ hasText: alice });
  await aliceItem.getByRole('button', { name: 'Vérifier', exact: true }).click();
  await beaPage.getByRole('button', { name: 'Les numéros sont identiques' }).click();
  await expect(aliceItem.getByRole('button', { name: 'Vérifier', exact: true })).toHaveCount(0, {
    timeout: 15_000,
  });

  // --- Calendriers de A ---------------------------------------------------
  await page.goto('/calendriers');
  await shot(page, 'calendriers-liste-vide');
  await page.getByLabel('Titre du nouveau calendrier').fill(MAIN_TITLE);
  await shot(page, 'calendriers-creation-saisie');
  const mainId = await createCalendar(page, MAIN_TITLE);
  await shot(page, 'calendrier-nouveau');
  await addRecipient(page, bea);

  // Pile de 3 photos (mois précédent), une photo simple, une photo fermée.
  const pileDialog = await addPhotosToDay(page, `${pileDay}T08:00`, await testPhotos(page, 3, 20));
  await expect(pileDialog.locator('.item-list__item .contact-list__status')).toHaveText(
    [SENT, SENT, SENT],
    { timeout: 120_000 },
  );
  await closeDay(page);
  // Photo simple, retouchée avant l'envoi (éditeur : carré, filtre, rotation).
  const singleDialog = await openDay(page, singleDay);
  await singleDialog.getByLabel('Heure d’ouverture').fill('18:00');
  await singleDialog.getByLabel('Ajouter des photos').setInputFiles(await testPhotos(page, 1, 200));
  await expect(singleDialog.getByRole('heading', { name: 'Avant l’envoi' })).toBeVisible();
  await shot(page, 'jour-avant-envoi', false);
  await singleDialog.getByRole('button', { name: /^Retoucher / }).click();
  const photoEditor = page.getByRole('dialog', { name: 'Retoucher la photo' });
  await expect(photoEditor.getByRole('group', { name: 'Cadre de recadrage' })).toBeVisible({
    timeout: 30_000,
  });
  await shot(page, 'editeur-photo', false);
  await photoEditor.getByRole('button', { name: 'Carré' }).click();
  await photoEditor.getByRole('button', { name: 'Chaud' }).click();
  await photoEditor.getByRole('button', { name: 'Pivoter à droite' }).click();
  await shot(page, 'editeur-photo-retouchee', false);
  await photoEditor.getByRole('button', { name: 'Valider' }).click();
  await expect(singleDialog.getByText('(retouchée)')).toBeVisible();
  await shot(page, 'jour-avant-envoi-retouchee', false);
  await confirmPendingPhotos(singleDialog);
  await expect(singleDialog.locator('.item-list__item .contact-list__status')).toHaveText([SENT], {
    timeout: 60_000,
  });
  await closeDay(page);
  await sendPhotoForDay(page, 280, `${closedDay}T08:00`);
  await closeDay(page);

  // Second calendrier : une photo le jour de la pile.
  const secondId = await createCalendar(page, SECOND_TITLE);
  await addRecipient(page, bea);
  await sendPhotoForDay(page, 120, `${pileDay}T10:00`);
  await closeDay(page);
  await page.goto('/calendriers');
  await shot(page, 'calendriers-liste');

  // --- B : reçus -----------------------------------------------------------
  await beaPage.goto('/espace');
  await shot(beaPage, 'espace-b');
  await beaPage.goto('/calendriers');
  await expect(beaPage.getByRole('link', { name: MAIN_TITLE })).toBeVisible({ timeout: 30_000 });
  await shot(beaPage, 'calendriers-liste-b-recus');
  await beaPage.goto('/recus');
  await expect(
    beaPage.getByRole('group', { name: 'Filtrer par calendrier' }).getByRole('button'),
  ).toHaveCount(3, { timeout: 30_000 });
  await shot(beaPage, 'recus-mois-courant');
  await stepMonth(beaPage, 'Mois précédent');
  await expect(receivedDay(beaPage, pileDay)).toBeVisible();
  await shot(beaPage, 'recus-grille-mois-passe');
  await beaPage.goto(`/recus?calendrier=${mainId}`);
  await stepMonth(beaPage, 'Mois précédent');
  await expect(receivedDay(beaPage, singleDay)).toBeVisible({ timeout: 30_000 });
  await shot(beaPage, 'recus-filtre-un-calendrier');

  // Visionneuse : jour à deux calendriers (intercalaire), puis jour simple.
  await beaPage.goto('/recus');
  await stepMonth(beaPage, 'Mois précédent');
  await receivedDay(beaPage, pileDay).click();
  const pileViewer = beaPage.getByRole('dialog', { name: shownDay(pileDay) });
  await expect(pileViewer).toBeVisible();
  await shot(beaPage, 'visionneuse-intercalaire-deux-calendriers', false);
  await pileViewer.getByRole('button', { name: 'Ouvrir', exact: true }).click();
  await expect(
    pileViewer
      .getByRole('button', { name: new RegExp(`^Ouvrir la case du ${shownDay(pileDay)}`) })
      .first(),
  ).toBeEnabled({ timeout: 30_000 });
  await shot(beaPage, 'visionneuse-pile-cases-a-ouvrir', false);
  await beaPage.keyboard.press('Escape');
  await expect(pileViewer).toHaveCount(0);

  await receivedDay(beaPage, singleDay).click();
  // Un seul calendrier ce jour-là : pas d'intercalaire (ADR 0028, D5).
  const viewer = beaPage.getByRole('dialog', { name: shownDay(singleDay) });
  const openButton = viewer.getByRole('button', {
    name: new RegExp(`^Ouvrir la case du ${shownDay(singleDay)}`),
  });
  await expect(openButton).toBeEnabled({ timeout: 30_000 });
  await shot(beaPage, 'visionneuse-case-a-ouvrir', false);
  await openButton.click();
  const photo = viewer.locator('figure.polaroid img');
  await expect(photo).toBeVisible({ timeout: 30_000 });
  await photo.evaluate(async (image: HTMLImageElement) => image.decode().catch(() => undefined));
  await shot(beaPage, 'visionneuse-photo-ouverte', false);

  // Plein écran : la photo seule, puis agrandie d'un double-clic.
  await viewer.getByRole('button', { name: 'Voir la photo en plein écran' }).click();
  const fullscreen = viewer.locator('.photo-zoom');
  await expect(fullscreen).toBeVisible();
  await shot(beaPage, 'visionneuse-plein-ecran', false);
  await fullscreen.locator('.photo-zoom__stage').dblclick();
  await expect(viewer.getByRole('button', { name: 'Réduire' })).toBeEnabled();
  await shot(beaPage, 'visionneuse-plein-ecran-zoom', false);
  // Échap quitte le plein écran seulement ; un second Échap ferme la visionneuse.
  await beaPage.keyboard.press('Escape');
  await expect(fullscreen).toHaveCount(0);
  await expect(viewer).toBeVisible();
  await beaPage.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await shot(beaPage, 'recus-apres-ouverture');

  // Photo fermée (mois suivant).
  await beaPage.goto('/recus');
  await stepMonth(beaPage, 'Mois suivant');
  await receivedDay(beaPage, closedDay).click();
  const closedViewer = beaPage.getByRole('dialog', { name: shownDay(closedDay) });
  await expect(closedViewer).toContainText('S’ouvre le');
  await shot(beaPage, 'visionneuse-photo-fermee', false);
  await beaPage.keyboard.press('Escape');

  // --- A : page du calendrier, édition d'un jour, aperçu --------------------
  await page.goto(`/calendriers/${mainId}`);
  await goToMonth(page, pileDay);
  await expect(dayCell(page, pileDay).locator('img').first()).toHaveAttribute('src', /^blob:/, {
    timeout: 30_000,
  });
  await expect(dayCell(page, singleDay).locator('img')).toHaveAttribute('src', /^blob:/, {
    timeout: 30_000,
  });
  await shot(page, 'calendrier-grille-pile-et-simple');
  await openDay(page, pileDay);
  await expect(dayEditor(page).locator('.item-list__item')).toHaveCount(3);
  await shot(page, 'edition-jour-pile', false);
  const previewButton = dayPhotoRow(page, shownDay(pileDay))
    .getByRole('button', { name: /^Aperçu de la photo/ })
    .first();
  await previewButton.click();
  await expect(
    dayPhotoRow(page, shownDay(pileDay))
      .getByRole('img', { name: /^Aperçu de la photo/ })
      .first(),
  ).toBeVisible({ timeout: 30_000 });
  await shot(page, 'edition-jour-apercu', false);
  // « Fermer » exact : l'aperçu ouvert a aussi son « Fermer l’aperçu ».
  await dayEditor(page).getByRole('button', { name: 'Fermer', exact: true }).click();
  await expect(dayEditor(page)).toHaveCount(0);
  await openDay(page, singleDay);
  await shot(page, 'edition-jour-photo-ouverte-figee', false);
  await openDay(page, relativeDay(-1, 12));
  await shot(page, 'edition-jour-vide', false);
  await closeDay(page);
  await page.goto(`/calendriers/${mainId}`);
  await goToMonth(page, closedDay);
  await shot(page, 'calendrier-grille-mois-a-venir');
  await page.goto(`/calendriers/${secondId}`);
  await shot(page, 'calendrier-second');

  // --- Réglages ------------------------------------------------------------
  await page.goto('/reglages/notifications');
  await shot(page, 'reglages-notifications');
  await page.goto('/reglages/appareils');
  await shot(page, 'reglages-appareils');
  await page.goto('/reglages/securite');
  await shot(page, 'reglages-securite');
  // Sans connexion récente (moins de 10 minutes), l'activation est refusée :
  // l'écran de ce refus fait aussi partie de l'audit.
  await page.getByRole('button', { name: 'Activer la validation en deux étapes' }).click();
  await expect(page.getByRole('main').getByRole('alert').first()).toContainText('10 minutes');
  await shot(page, 'reglages-securite-reconnexion-exigee');
  await page.goto('/espace');
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page).toHaveURL(/\/connexion$/);
  await page.getByLabel('Adresse email').fill(emailA);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 15_000 });
  await page.goto('/reglages/securite');
  await page.getByRole('button', { name: 'Activer la validation en deux étapes' }).click();
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  await shot(page, 'mfa-activation-qr');
  const secret = (await page.locator('.totp-secret').textContent()) ?? '';
  await page
    .getByLabel('Code à 6 chiffres affiché par l’application')
    .fill(await freshTotpCode(secret));
  await page.getByRole('button', { name: 'Activer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Vos codes de secours' })).toBeVisible();
  await shot(page, 'mfa-codes-secours');
  await page.goto('/reglages/securite');
  await shot(page, 'reglages-securite-mfa-active');

  // --- Nouvel appareil de A : MFA puis restauration des clés --------------
  const otherDevice = await mobileDevice(browser, baseURL);
  await otherDevice.goto('/connexion');
  await otherDevice.getByLabel('Adresse email').fill(emailA);
  await otherDevice.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await otherDevice.getByRole('button', { name: 'Se connecter' }).click();
  await expect(otherDevice).toHaveURL(/\/connexion\/verification/, { timeout: 15_000 });
  await shot(otherDevice, 'connexion-verification-mfa');
  await otherDevice
    .getByLabel(/Code/)
    .first()
    .fill(await freshTotpCode(secret));
  await otherDevice.getByRole('button', { name: 'Valider' }).click();
  await expect(otherDevice.getByLabel('Phrase de récupération', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await shot(otherDevice, 'nouvel-appareil-restauration');
});
