/**
 * Tests end-to-end du quota de volume livré par compte (lot C, ADR 0051,
 * D1), contre la pile Supabase locale (Edge Function `reveal-item` servie
 * par `edge-runtime`) et le build de production.
 *
 * Couvre :
 * - une destinataire dont le volume livré sur 24 h est placé, en base, à
 *   un octet près du quota (1 Gio − taille de la photo + 1) ouvre une case
 *   ouverte : la visionneuse affiche le message EXISTANT du plafond de
 *   téléchargements (« Trop de photos ouvertes aujourd’hui… »), sans
 *   image, sans URL ni détail (ni volume, ni plafond) ; la route répond 429
 *   vide, sans trace d'URL signée (règle 11) ; rien n'est posé : ni gel
 *   (`first_delivered_at`), ni octet ajouté à son volume ;
 * - un autre destinataire du même calendrier, sous le quota, voit la photo
 *   normalement (Polaroid, URL `blob:`) ; le gel est posé et la taille de
 *   la photo est ajoutée à SON volume seulement ;
 * - le refus du quota de volume est INDISTINGUABLE de celui du quota de
 *   fichiers (compteur `item_download` verrouillé) : même statut, même corps
 *   vide, mêmes en-têtes ;
 * - le quota porte sur des octets : la miniature, plus petite que le reste,
 *   passe encore quand la photo est refusée ;
 * - volume déjà au quota : la MÊME réponse 429 pour un item ouvert et un
 *   item inexistant (contrôle avant l'accès, aucun oracle).
 *
 * Mise en place en base : par `psql` en superutilisateur de la pile LOCALE
 * (`private.download_volume_buckets`, et `private.auth_attempts` pour le
 * quota de fichiers), sur les seuls comptes créés par ce test ; tout est
 * effacé à la fin (même en cas d'échec), pour ne pas laisser 1 Gio de
 * volume dans les signaux d'alerte des autres tests.
 *
 * Dates : photo du mois PRÉCÉDENT (ouverte pour tout fuseau), comme
 * videos.spec.ts ; l'horloge de l'appareil n'est jamais modifiée.
 *
 * Non couvert ici (pgTAP 057) : la fenêtre glissante de 24 h et ses
 * tranches horaires, le quota atteint pile, l'expéditeur compté aussi, la
 * concurrence, la purge. Non couvert (unitaire) : la traduction 23514 → 429
 * à chaque étage (Edge Function, adaptateur, cas d'usage). L'alerte `egress`
 * de bout en bout est dans maintenance.spec.ts (seul fichier qui appelle la
 * route de maintenance).
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
} from './support/auth-flows';
import { closeDay, sendPhotoForDay, shownDay } from './support/day-editor';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  createVerifiedAccount,
  runSql,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Quota de volume par compte sur 24 h (ADR 0051, D1), recopié de l'ADR. */
const VOLUME_QUOTA = 1_073_741_824;
/** Message existant du plafond de téléchargements (media-loader.ts). */
const THROTTLED_MESSAGE = 'Trop de photos ouvertes aujourd’hui. Réessayez plus tard.';
/** Nom accessible de la grille d'un destinataire. */
const RECEIVED_GRID = 'Calendrier des photos reçues';
/** Item jamais créé (UUID v7 bien formé). */
const UNKNOWN_ITEM_ID = '0190f0f0-0000-7000-8000-0000000b17e5';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Réponse de la route de révélation, relevée pour comparaison. */
interface SeenResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

/**
 * Jour du mois précédent (ouvert pour tout fuseau), au format du champ.
 *
 * @param day - Jour du mois.
 * @returns La date `AAAA-MM-JJ`.
 */
function previousMonthDay(day: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, day)).toISOString().slice(0, 10);
}

/**
 * Demande un fichier à la route web de révélation.
 *
 * @param api - Contexte de requêtes (cookies de la session compris).
 * @param itemId - Item.
 * @param part - Fichier voulu.
 * @returns La réponse relevée.
 */
async function reveal(
  api: APIRequestContext,
  itemId: string,
  part: 'photo' | 'thumbnail',
): Promise<SeenResponse> {
  const response = await api.get(`/api/item-reveal/${itemId}/${part}`, {
    headers: { 'sec-fetch-site': 'same-origin' },
    failOnStatusCode: false,
    maxRedirects: 0,
  });
  return { status: response.status(), headers: response.headers(), body: await response.body() };
}

/**
 * En-têtes comparables d'une réponse (sans la date ni le nonce de la CSP).
 *
 * @param response - Réponse relevée.
 * @returns Les en-têtes.
 */
function stableHeaders(response: SeenResponse): Record<string, string> {
  return Object.fromEntries(
    Object.entries(response.headers)
      .filter(([name]) => name !== 'date')
      .map(([name, value]) => [name, value.replace(/'nonce-[^']+'/g, "'nonce-…'")]),
  );
}

/**
 * Vérifie un refus « trop de téléchargements » : 429, corps vide, jamais mis
 * en cache, aucune trace d'URL signée (règle 11).
 *
 * @param response - Réponse relevée.
 * @param label - Libellé du contrôle.
 */
function expectThrottled(response: SeenResponse, label: string): void {
  expect(response.status, label).toBe(429);
  expect(response.body, label).toHaveLength(0);
  expect(response.headers['cache-control'], label).toBe('no-store, private');
  expect(response.headers['x-content-type-options'], label).toBe('nosniff');
  const text = JSON.stringify(response.headers);
  expect(text, label).not.toContain('token=');
  expect(text, label).not.toContain('/object/sign/');
}

/**
 * Remplace le volume livré d'un compte sur la fenêtre par une seule tranche
 * (heure en cours) de `bytes` octets, ou l'efface si `bytes` vaut 0.
 *
 * @param userId - Compte (créé par le test).
 * @param bytes - Octets.
 */
function setDeliveredVolume(userId: string, bytes: number): void {
  const id = sqlUuid(userId);
  runSql(
    `begin;
     delete from private.download_volume_buckets where user_id = '${id}';
     ${
       bytes > 0
         ? `insert into private.download_volume_buckets (user_id, bucket_start, byte_count)
              values ('${id}', private.download_volume_bucket_start(now()), ${String(bytes)});`
         : ''
     }
     commit;`,
  );
}

/**
 * Volume livré à un compte sur la fenêtre du quota, lu par la base.
 *
 * @param userId - Compte.
 * @returns Les octets.
 */
function deliveredVolume(userId: string): number {
  return Number(runSql(`select private.download_volume_used('${sqlUuid(userId)}');`));
}

/**
 * Verrouille (ou libère) le compteur de fichiers `item_download` d'un compte,
 * comme après 2 000 téléchargements (quota de fichiers épuisé).
 *
 * @param userId - Compte (créé par le test).
 * @param locked - `true` : verrouillé pour une heure ; `false` : compteur effacé.
 */
function setFileQuotaLocked(userId: string, locked: boolean): void {
  const hash = `pg_catalog.sha256(pg_catalog.uuid_send('${sqlUuid(userId)}'::uuid))`;
  runSql(
    locked
      ? `insert into private.auth_attempts
           (action, subject_kind, subject_hash, attempt_count, locked_until)
         values ('item_download', 'identifier', ${hash}, 2000, now() + interval '1 hour')
         on conflict on constraint auth_attempts_pkey
         do update set attempt_count = 2000, locked_until = now() + interval '1 hour';`
      : `delete from private.auth_attempts
           where action = 'item_download' and subject_kind = 'identifier'
             and subject_hash = ${hash};`,
  );
}

/**
 * Ouvre, chez un destinataire, la visionneuse du jour puis clique « Ouvrir
 * la case du … ».
 *
 * @param page - Page du destinataire.
 * @param calendarId - Calendrier reçu.
 * @param day - Jour `AAAA-MM-JJ` (mois précédent).
 * @returns La visionneuse.
 */
async function openReceivedCase(page: Page, calendarId: string, day: string) {
  await page.goto(`/recus?calendrier=${calendarId}`);
  const grid = page.getByRole('region', { name: RECEIVED_GRID });
  await grid.getByRole('button', { name: 'Mois précédent' }).click();
  await grid.getByRole('button', { name: new RegExp(`^${shownDay(day)} : `) }).click();
  const viewer = page.getByRole('dialog', { name: shownDay(day) });
  const openButton = viewer.getByRole('button', {
    name: new RegExp(`^Ouvrir la case du ${shownDay(day)} à 08:00$`),
  });
  await expect(openButton).toBeEnabled({ timeout: 30_000 });
  await openButton.click();
  return viewer;
}

test.describe('quota de volume livré par compte (ADR 0051)', () => {
  test('près du quota : message existant, rien ne fuit, rien n’est posé ; un autre destinataire voit la photo', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Trois comptes (Argon2id) et un envoi : délai élargi.
    test.setTimeout(360_000);

    // Arrange : A (expéditrice), B et C (destinataires), contacts de A.
    const alice = await createVerifiedAccount(page, 'vq-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'vq-b');
    const third = await openOtherDevice(browser, baseURL);
    const chloe = await createVerifiedAccount(third.page, 'vq-c');
    await becomeContacts(second.page, page, alice, bea);
    await becomeContacts(third.page, page, alice, chloe);
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    const chloeId = sessionIdentity(await readAccessToken(third.context)).userId;

    try {
      // Arrange : un calendrier, deux destinataires, une photo ouverte.
      const calendarId = await createCalendar(page, 'Calendrier de l’hiver');
      await addRecipient(page, bea);
      await addRecipient(page, chloe);
      const day = previousMonthDay(6);
      await sendPhotoForDay(page, 45, `${day}T08:00`);
      await closeDay(page);
      const [row = ''] = sqlRows(
        `select id || '|' || photo_size || '|' || thumbnail_size from public.items
           where calendar_id = '${sqlUuid(calendarId)}';`,
      );
      const [rawId = '', rawPhotoSize = '', rawThumbnailSize = ''] = row.split('|');
      const itemId = sqlUuid(rawId);
      const photoSize = Number(rawPhotoSize);
      const thumbnailSize = Number(rawThumbnailSize);
      expect(photoSize).toBeGreaterThan(thumbnailSize);
      const isFrozen = () =>
        runSql(
          `select (first_delivered_at is not null)::text from public.items where id = '${itemId}';`,
        ) === 'true';

      // Arrange : volume de B à UN octet de trop pour cette photo.
      const nearQuota = VOLUME_QUOTA - photoSize + 1;
      setDeliveredVolume(beaId, nearQuota);
      const requested: string[] = [];
      second.page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/api/item-reveal/')) {
          requested.push(pathname);
        }
      });
      const statuses: number[] = [];
      second.page.on('response', (response) => {
        if (new URL(response.url()).pathname.startsWith('/api/item-reveal/')) {
          statuses.push(response.status());
        }
      });

      // Act (a) : B ouvre la case.
      const beaViewer = await openReceivedCase(second.page, calendarId, day);

      // Assert (a) : le message existant, et lui seul ; aucune image.
      const alert = beaViewer.getByRole('alert');
      await expect(alert).toHaveText(THROTTLED_MESSAGE, { timeout: 30_000 });
      await expect(beaViewer.locator('figure.polaroid img')).toHaveCount(0);
      await second.page.waitForLoadState('networkidle');
      expect(requested).toEqual([`/api/item-reveal/${itemId}/photo`]);
      expect(statuses).toEqual([429]);
      // Ni URL, ni nombre d'octets, ni plafond dans la page ni la visionneuse.
      const pageHtml = await second.page.content();
      expect(pageHtml).not.toMatch(/token=|\/object\/sign\//);
      const viewerText = await beaViewer.innerText();
      expect(viewerText).not.toMatch(/\d\s?(Gio|Mio|Ko|octets?)\b|quota|volume|1073741824/i);
      // Rien n'est posé : ni gel, ni octet ajouté au volume de B.
      expect(isFrozen()).toBe(false);
      expect(deliveredVolume(beaId)).toBe(nearQuota);

      // Act + Assert (b) : C, sous le quota, voit la photo normalement.
      const chloeViewer = await openReceivedCase(third.page, calendarId, day);
      const photo = chloeViewer
        .locator('figure.polaroid')
        .getByRole('img', { name: new RegExp(`^Photo du ${shownDay(day)}`) });
      await expect(photo).toBeVisible({ timeout: 30_000 });
      expect(await photo.getAttribute('src')).toMatch(/^blob:/);
      await expect(chloeViewer.getByRole('alert')).toHaveCount(0);
      // Gel posé ; la taille de la photo comptée pour C, et pour C seulement.
      expect(isFrozen()).toBe(true);
      expect(deliveredVolume(chloeId)).toBe(photoSize);
      expect(deliveredVolume(beaId)).toBe(nearQuota);

      // Act + Assert (c) : refus du volume (B) et refus du quota de fichiers
      // (C, compteur verrouillé) : indistinguables.
      const beaApi = second.context.request;
      const chloeApi = third.context.request;
      const volumeRefusal = await reveal(beaApi, itemId, 'photo');
      expectThrottled(volumeRefusal, 'quota de volume');
      setFileQuotaLocked(chloeId, true);
      const fileRefusal = await reveal(chloeApi, itemId, 'photo');
      setFileQuotaLocked(chloeId, false);
      expectThrottled(fileRefusal, 'quota de fichiers');
      expect(stableHeaders(volumeRefusal)).toEqual(stableHeaders(fileRefusal));
      expect(volumeRefusal.body.equals(fileRefusal.body)).toBe(true);
      expect(deliveredVolume(beaId)).toBe(nearQuota);

      // Act + Assert (d) : le quota porte sur des octets ; la miniature, plus
      // petite que ce qui reste, passe encore.
      const thumbnail = await reveal(beaApi, itemId, 'thumbnail');
      expect(thumbnail.status).toBe(200);
      expect(thumbnail.body).toHaveLength(thumbnailSize);
      expect(deliveredVolume(beaId)).toBe(nearQuota + thumbnailSize);

      // Act + Assert (e) : volume au quota pile → la même réponse pour l'item
      // ouvert et un item inexistant (contrôle avant l'accès).
      setDeliveredVolume(beaId, VOLUME_QUOTA);
      const atQuotaOpened = await reveal(beaApi, itemId, 'thumbnail');
      const atQuotaUnknown = await reveal(beaApi, UNKNOWN_ITEM_ID, 'photo');
      expectThrottled(atQuotaOpened, 'au quota, item ouvert');
      expectThrottled(atQuotaUnknown, 'au quota, item inexistant');
      expect(stableHeaders(atQuotaUnknown)).toEqual(stableHeaders(atQuotaOpened));
      expect(stableHeaders(atQuotaOpened)).toEqual(stableHeaders(volumeRefusal));
      expect(deliveredVolume(beaId)).toBe(VOLUME_QUOTA);
    } finally {
      // Nettoyage (voir l'en-tête) : aucun volume ni verrou laissé derrière.
      setDeliveredVolume(beaId, 0);
      setDeliveredVolume(chloeId, 0);
      setFileQuotaLocked(chloeId, false);
    }
  });
});
