/**
 * Parcours et accès à la pile locale pour les tests e2e des photos (étape
 * 5c-2, ADR 0017), jamais livrés.
 *
 * Contenu :
 * - comptes, contacts et calendriers (mêmes gestes que calendars.spec.ts) ;
 * - lecture de la base en superutilisateur (`psql` dans le conteneur
 *   Postgres local) et du bucket `item-media` par l'API de stockage avec la
 *   clé service_role de DÉVELOPPEMENT de la pile locale (jamais utilisée par
 *   le site testé) ;
 * - fabrication d'images de test DANS le navigateur (canevas), sans aucun
 *   fichier binaire commité : un JPEG porteur d'un segment EXIF (APP1)
 *   distinctif, pour vérifier que rien de l'original ne part au serveur.
 */
import { execFileSync } from 'node:child_process';

import { expect, type Locator, type Page } from '@playwright/test';

import { localSupabaseEnvironment } from '../../scripts/local-supabase-config.mjs';
import { newTestPseudo, setUpKeys, signUpAndConfirm, submitPseudo } from './auth-flows';
import { newTestEmail, SUPABASE_URL } from './local-stack';

/** Clé de développement service_role de la pile locale. */
const SERVICE_ROLE_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_SERVICE_ROLE_KEY'] ?? '';
/** Conteneur Postgres de la pile locale (`supabase_db_<project_id>`). */
const DB_CONTAINER = 'supabase_db_lueur';
/** Bucket des fichiers chiffrés. */
const BUCKET = 'item-media';
/** UUID quelconque. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Texte distinctif placé dans le segment EXIF des JPEG de test. */
export const EXIF_MARKER = 'LUEUR-EXIF-GPS-48.8566N-2.3522E';

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible (lettres minuscules, court).
 * @returns Le pseudo du compte.
 */
export async function createVerifiedAccount(page: Page, label: string): Promise<string> {
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, newTestEmail(label));
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  return pseudo;
}

/**
 * Rend deux comptes contacts : l'invitant invite par pseudo, l'invité accepte.
 *
 * @param inviter - Page de l'invitant.
 * @param invitee - Page de l'invité.
 * @param inviteePseudo - Pseudo de l'invité.
 * @param inviterPseudo - Pseudo de l'invitant.
 */
export async function becomeContacts(
  inviter: Page,
  invitee: Page,
  inviteePseudo: string,
  inviterPseudo: string,
): Promise<void> {
  await inviter.goto('/contacts');
  await inviter.getByLabel('Email ou pseudo').fill(inviteePseudo);
  await inviter.getByRole('button', { name: 'Inviter', exact: true }).click();
  await expect(inviter.getByRole('main').getByRole('status')).not.toBeEmpty();
  await invitee.goto('/contacts');
  await invitee
    .locator('.contact-list__item')
    .filter({ hasText: inviterPseudo })
    .getByRole('button', { name: 'Accepter' })
    .click();
  await expect(invitee.getByRole('main').getByRole('status')).toHaveText('Invitation acceptée.');
}

/**
 * Crée un calendrier et attend sa page.
 *
 * @param page - Page Playwright.
 * @param title - Titre.
 * @returns L'identifiant du calendrier.
 */
export async function createCalendar(page: Page, title: string): Promise<string> {
  await page.goto('/calendriers');
  await openCalendarCreation(page);
  await page.getByLabel('Titre du nouveau calendrier').fill(title);
  await page.getByRole('button', { name: 'Créer le calendrier' }).click();
  await expect(page).toHaveURL(/\/calendriers\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  return sqlUuid(new URL(page.url()).pathname.split('/').pop() ?? '');
}

/**
 * Déplie le formulaire de création de « Mes calendriers » (replié derrière
 * « Nouveau calendrier » dès qu'un calendrier existe, ADR 0028, D4).
 *
 * @param page - Page Playwright, sur « /calendriers ».
 */
export async function openCalendarCreation(page: Page): Promise<void> {
  const creation = page.locator('details', { has: page.getByText('Nouveau calendrier') });
  if ((await creation.getAttribute('open')) === null) {
    await creation.locator('summary').click();
  }
}

/**
 * Déplie « Ajouter un destinataire » sur la page d'un calendrier (replié dès
 * qu'il y a un destinataire, ADR 0028, D4).
 *
 * @param page - Page Playwright, sur la page d'un calendrier.
 */
export async function openAddRecipients(page: Page): Promise<void> {
  const adding = page.locator('details', { has: page.getByText('Ajouter un destinataire') });
  if ((await adding.getAttribute('open')) === null) {
    await adding.locator('summary').click();
  }
}

/**
 * Élément d'une liste de contacts de la page d'un calendrier.
 *
 * @param page - Page Playwright.
 * @param list - « Destinataires » ou « Contacts à ajouter ».
 * @param pseudo - Pseudo.
 * @returns Le localisateur.
 */
export function contactIn(
  page: Page,
  list: 'Destinataires' | 'Contacts à ajouter',
  pseudo: string,
): Locator {
  return page
    .getByRole('list', { name: list, exact: true })
    .locator('.contact-list__item')
    .filter({ hasText: pseudo });
}

/**
 * Ajoute un contact aux destinataires du calendrier affiché.
 *
 * @param page - Page du calendrier.
 * @param pseudo - Pseudo du contact.
 */
export async function addRecipient(page: Page, pseudo: string): Promise<void> {
  await openAddRecipients(page);
  await contactIn(page, 'Contacts à ajouter', pseudo)
    .getByRole('button', { name: `Ajouter ${pseudo}` })
    .click();
  await expect(contactIn(page, 'Destinataires', pseudo)).toBeVisible();
}

/**
 * Garde contre toute valeur inattendue avant de l'interpoler dans du SQL.
 *
 * @param value - Identifiant.
 * @returns L'identifiant, s'il a la forme d'un UUID.
 */
export function sqlUuid(value: string): string {
  expect(value).toMatch(UUID);
  return value;
}

/**
 * Exécute du SQL en superutilisateur dans la base locale (serveur compromis,
 * ou simple lecture de contrôle).
 *
 * @param sql - Instructions SQL (identifiants passés par `sqlUuid`).
 * @returns La sortie de `psql` (non alignée, sans en-tête, lignes séparées).
 */
export function runSql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', sql],
    { encoding: 'utf8' },
  ).trim();
}

/**
 * Lignes de sortie non vides d'une requête.
 *
 * @param sql - Requête.
 * @returns Les lignes.
 */
export function sqlRows(sql: string): string[] {
  return runSql(sql)
    .split(/\r?\n/)
    .filter((line) => line !== '');
}

/** Entrée d'une liste du stockage. */
export interface StorageEntry {
  readonly name: string;
  readonly id: string | null;
  readonly updated_at: string | null;
}

/**
 * Liste un dossier du bucket `item-media` (clé service_role de développement).
 *
 * @param prefix - Dossier (`{calendrier}/{item}` ou `{calendrier}/{item}/{révision}`).
 * @returns Les entrées.
 */
export async function listBucket(prefix: string): Promise<StorageEntry[]> {
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefix, limit: 100 }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as StorageEntry[];
}

/**
 * Noms triés d'un dossier du bucket.
 *
 * @param prefix - Dossier.
 * @returns Les noms.
 */
export async function bucketNames(prefix: string): Promise<string[]> {
  return (await listBucket(prefix)).map((entry) => entry.name).sort();
}

/**
 * Télécharge un fichier du bucket (contrôle de son contenu exact).
 *
 * @param path - Chemin du fichier.
 * @returns Les octets.
 */
export async function downloadObject(path: string): Promise<Buffer> {
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  });
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Segment APP1 « Exif » minimal et valide (TIFF gros-boutiste, IFD vide),
 * suivi d'un texte distinctif.
 *
 * @returns Les octets du segment, marqueur FF E1 compris.
 */
function exifSegment(): Buffer {
  const payload = Buffer.concat([
    Buffer.from('Exif\0\0', 'latin1'),
    // En-tête TIFF : « MM », 42, IFD à l'octet 8 ; IFD sans entrée, pas de suivant.
    Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0, 0, 0, 0]),
    Buffer.from(EXIF_MARKER, 'latin1'),
  ]);
  const length = payload.length + 2;
  return Buffer.concat([Buffer.from([0xff, 0xe1, length >> 8, length & 0xff]), payload]);
}

/**
 * Fabrique un JPEG de test dans le navigateur (canevas) et y insère un
 * segment EXIF distinctif juste après le début d'image.
 *
 * @param page - Page Playwright (toute page de notre origine).
 * @param hue - Teinte, pour distinguer deux images.
 * @returns Les octets du JPEG.
 */
export async function makeJpegWithExif(page: Page, hue: number): Promise<Buffer> {
  const dataUrl = await page.evaluate((h) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('canevas indisponible');
    }
    const gradient = context.createLinearGradient(0, 0, 640, 480);
    gradient.addColorStop(0, `hsl(${String(h)}, 80%, 50%)`);
    gradient.addColorStop(1, `hsl(${String((h + 120) % 360)}, 70%, 40%)`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, 640, 480);
    context.fillStyle = '#ffffff';
    context.font = '48px sans-serif';
    context.fillText(`Lueur ${String(h)}`, 40, 240);
    return canvas.toDataURL('image/jpeg', 0.92);
  }, hue);
  return insertExif(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
}

/**
 * Insère le segment EXIF distinctif juste après le début d'un JPEG (pour les
 * tests qui dessinent leur propre image de test).
 *
 * @param jpeg - Octets d'un JPEG sans EXIF.
 * @returns Les octets du JPEG avec le segment EXIF.
 */
export function insertExif(jpeg: Buffer): Buffer {
  expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  return Buffer.concat([jpeg.subarray(0, 2), exifSegment(), jpeg.subarray(2)]);
}

/** Corps d'un dépôt relevé dans la page. */
export interface RecordedUpload {
  readonly url: string;
  readonly body: Buffer;
}

/**
 * Script injecté avant le code de la page : relève une copie du corps de
 * chaque `PUT /api/item-media/...` puis le transmet INCHANGÉ.
 *
 * Pourquoi : Chromium ne rend pas à Playwright le corps d'un `fetch` dont le
 * corps est un `Blob` (`postDataBuffer()` vide) ; la règle 1 doit pourtant
 * être vérifiée sur les octets réellement envoyés.
 */
const UPLOAD_RECORDER = `(() => {
  const original = window.fetch;
  window.__lueurUploads = [];
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init && init.method === 'PUT' && init.body instanceof Blob && url.includes('/api/item-media/')) {
      const bytes = new Uint8Array(await init.body.arrayBuffer());
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      window.__lueurUploads.push({ url: new URL(url, location.href).href, body: btoa(binary) });
    }
    return original.call(this, input, init);
  };
})();`;

/**
 * Installe le relevé des dépôts ; effectif au prochain chargement de page.
 *
 * @param page - Page Playwright.
 */
export async function installUploadRecorder(page: Page): Promise<void> {
  await page.addInitScript({ content: UPLOAD_RECORDER });
}

/**
 * Dépôts relevés depuis le dernier chargement de la page.
 *
 * @param page - Page Playwright.
 * @returns Adresse et corps de chaque dépôt, dans l'ordre.
 */
export async function recordedUploads(page: Page): Promise<RecordedUpload[]> {
  const raw = await page.evaluate(
    () =>
      (window as unknown as { __lueurUploads?: { url: string; body: string }[] }).__lueurUploads ??
      [],
  );
  return raw.map((upload) => ({ url: upload.url, body: Buffer.from(upload.body, 'base64') }));
}
