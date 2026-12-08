/**
 * Test end-to-end des réactions sur une photo reçue (ADR 0036), contre la
 * pile Supabase locale (Edge Function `reveal-item` comprise) et le build de
 * production.
 *
 * Couvre :
 * - la destinataire ouvre une photo déjà ouverte pour elle, choisit ❤️ puis
 *   écrit un mot ; la barre de réaction n'apparaît que sous la photo
 *   affichée ;
 * - règle 1 : aucune requête POST (actions serveur comprises) ne contient
 *   le mot ni l'emoji en clair ; en base, la ligne de `item_reactions` ne
 *   porte que des scellés de 2 096 octets et une signature de 64 ;
 * - après rechargement, la destinataire retrouve sa réaction (relue depuis
 *   SA copie scellée, signature vérifiée) ;
 * - l'expéditrice voit la pastille sur le jour (nom accessible « …, avec
 *   des réactions ») et, dans l'édition du jour, le pseudo, ❤️ et le mot ;
 * - la destinataire retire sa réaction (mot effacé, puis emoji
 *   désélectionné) : la ligne devient une « tombe » signée (révision 4,
 *   scellés NULL, signature de 64 octets, ADR 0036 D2.5) et l'expéditrice ne
 *   la voit plus ;
 * - la destinataire réagit de nouveau (😂) : révision 5, jamais repartie à 1,
 *   et l'expéditrice, qui a déjà vu les révisions 2 et 4, l'affiche.
 *
 * Dates : photo du 1er du mois PRÉCÉDENT (au moins 26 jours passés : ouverte
 * pour tout fuseau), comme `received.spec.ts`. L'horloge de l'appareil n'est
 * jamais modifiée.
 *
 * Non couvert ici (couvert ailleurs) : le refus d'une réaction sur une case
 * fermée, par un non-destinataire ou par l'expéditeur, la révision suivante
 * exacte et la RLS entre destinataires (pgTAP 046) ; les altérations
 * cryptographiques, le rejeu et les auteurs non crus (unitaires
 * `reaction-copies.test.ts`, `owner-reactions.test.ts`).
 */
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';

import {
  assignUniqueIp,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
} from './support/auth-flows';
import { dayCell, openDay, sendPhotoForDay, shownDay } from './support/day-editor';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  createVerifiedAccount,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Titre du calendrier. */
const TITLE = 'Réactions de l’Avent';
/** Mot de la réaction : ASCII et unique, pour le repérer dans un corps encodé. */
const REACTION_WORD = 'MotDeBeaPourLueur';
/** Emoji choisi (cœur avec sélecteur de variante). */
const HEART = '❤️';
/** Second emoji, pour la nouvelle réaction après le retrait. */
const LAUGH = '😂';
/** Nom accessible de la grille de la destinataire. */
const RECEIVED_GRID = 'Calendrier des photos reçues';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Premier jour du mois précédent (AAAA-MM-JJ), selon l'horloge de la machine
 * de test.
 *
 * @returns Le jour.
 */
function firstDayOfPreviousMonth(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1)).toISOString().slice(0, 10);
}

/**
 * Relève le corps de chaque requête POST de la page (actions serveur
 * comprises), en texte UTF-8.
 *
 * @param page - Page Playwright.
 * @returns Le tableau des corps, rempli au fil des requêtes.
 */
function recordPostBodies(page: Page): string[] {
  const bodies: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() === 'POST') {
      bodies.push(`${request.url()}\n${request.postDataBuffer()?.toString('utf8') ?? ''}`);
    }
  });
  return bodies;
}

/**
 * Ouvre la visionneuse du jour sur `/recus` et affiche la photo.
 *
 * @param page - Page de la destinataire.
 * @param day - Jour (AAAA-MM-JJ) du mois précédent.
 * @returns La visionneuse.
 */
async function openReceivedPhoto(page: Page, day: string): Promise<Locator> {
  const shown = shownDay(day);
  await page.goto('/recus');
  const grid = page.getByRole('region', { name: RECEIVED_GRID });
  await grid.getByRole('button', { name: 'Mois précédent' }).click();
  await grid.getByRole('button', { name: new RegExp(`^${shown} : `) }).click();
  const viewer = page.getByRole('dialog', { name: shown });
  // Première fois : « Ouvrir la case », à toucher. Ensuite, déjà vue, la
  // case s'ouvre seule (ADR 0042, option A) : on attend la photo sans cliquer.
  const photo = viewer.locator('figure.polaroid img');
  const firstDoor = viewer.getByRole('button', {
    name: new RegExp(`^Ouvrir la case du ${shown}`),
  });
  await expect(firstDoor.or(photo)).toBeVisible({ timeout: 30_000 });
  if (await firstDoor.isVisible()) {
    await expect(firstDoor).toBeEnabled({ timeout: 30_000 });
    await firstDoor.click();
  }
  await expect(photo).toBeVisible({ timeout: 30_000 });
  return viewer;
}

/**
 * Lignes de réaction d'un item, en base (superutilisateur) : auteur,
 * révision et tailles des colonnes binaires (`null` pour une tombe).
 *
 * @param itemId - Item.
 * @returns Les lignes, en texte.
 */
function reactionRows(itemId: string): string[] {
  return sqlRows(
    `select author_id || '|' || revision || '|' ||
            coalesce(octet_length(sealed_for_sender)::text, 'null') || '|' ||
            coalesce(octet_length(sealed_for_author)::text, 'null') || '|' ||
            coalesce(octet_length(author_signature)::text, 'null')
       from public.item_reactions where item_id = '${sqlUuid(itemId)}';`,
  );
}

test.describe('réactions sur une photo reçue', () => {
  test('la destinataire réagit (❤️ et un mot, jamais en clair sur le réseau), relit sa réaction, l’expéditrice la voit, la destinataire la retire (tombe) puis réagit de nouveau', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Deux comptes (Argon2id), un envoi et plusieurs rechargements.
    test.setTimeout(300_000);

    // Arrange : A (expéditrice) et B (destinataire) en contact ; une photo
    // du mois précédent, donc ouverte pour B.
    const alice = await createVerifiedAccount(page, 're-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 're-b');
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);
    const day = firstDayOfPreviousMonth();
    await sendPhotoForDay(page, 45, `${day}T00:00`);
    const [itemId = ''] = sqlRows(
      `select id from public.items where calendar_id = '${sqlUuid(calendarId)}';`,
    ).map(sqlUuid);
    const beaPage = second.page;
    const postBodies = recordPostBodies(beaPage);

    // Act (a) : B ouvre la photo, choisit ❤️.
    const viewer = await openReceivedPhoto(beaPage, day);
    const emojis = viewer.getByRole('group', { name: 'Réagir à la photo' });
    const heart = emojis.getByRole('button', { name: HEART, exact: true });
    await expect(heart).toHaveAttribute('aria-pressed', 'false', { timeout: 30_000 });
    await heart.click();

    // Assert (a) : réaction enregistrée, emoji sélectionné.
    await expect(viewer.getByRole('status').filter({ hasText: 'Réaction envoyée.' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(heart).toHaveAttribute('aria-pressed', 'true');

    // Act (b) : B ajoute un mot.
    await viewer.getByRole('button', { name: 'Ajouter un mot' }).click();
    await viewer.getByLabel('Votre mot pour l’expéditeur').fill(REACTION_WORD);
    await viewer.getByRole('button', { name: 'Envoyer' }).click();

    // Assert (b) : mot affiché, révision 2 en base, seulement des scellés.
    await expect(viewer.locator('.reaction-bar__saved-comment')).toHaveText(REACTION_WORD, {
      timeout: 30_000,
    });
    await expect.poll(() => reactionRows(itemId)).toEqual([`${beaId}|2|2096|2096|64`]);

    // Assert (b) : règle 1, ni le mot ni l'emoji en clair dans un corps POST.
    expect(postBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of postBodies) {
      expect(body).not.toContain(REACTION_WORD);
      expect(body).not.toContain('❤');
      expect(body.toLowerCase()).not.toContain('\\u2764');
      expect(body).not.toContain('%E2%9D%A4');
    }

    // Act (c) : B recharge la page et rouvre la photo.
    await beaPage.reload();
    const reopened = await openReceivedPhoto(beaPage, day);

    // Assert (c) : sa réaction est relue depuis sa copie scellée.
    await expect(
      reopened
        .getByRole('group', { name: 'Réagir à la photo' })
        .getByRole('button', { name: HEART, exact: true }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 });
    await expect(reopened.locator('.reaction-bar__saved-comment')).toHaveText(REACTION_WORD);
    await expect(reopened.getByRole('button', { name: 'Modifier mon mot' })).toBeVisible();

    // Act (d) : A ouvre son calendrier.
    await page.goto(`/calendriers/${calendarId}`);
    await page.getByLabel('Aller au mois').fill(day.slice(0, 7));

    // Assert (d) : pastille sur le jour, puis pseudo, ❤️ et mot dans
    // l'édition du jour.
    await expect(dayCell(page, day)).toHaveAccessibleName(/, avec des réactions$/, {
      timeout: 30_000,
    });
    await expect(dayCell(page, day).locator('.owner-cell__reaction')).toHaveCount(1);
    const editor = await openDay(page, day);
    const list = editor.getByRole('list', { name: /^Réactions à la / });
    await expect(list).toHaveCount(1);
    const entry = list.getByRole('listitem');
    await expect(entry).toHaveCount(1);
    await expect(entry).toContainText(bea);
    await expect(entry).toContainText(HEART);
    await expect(entry).toContainText(REACTION_WORD);

    // Act (e) : B retire sa réaction : mot effacé, puis emoji désélectionné.
    await reopened.getByRole('button', { name: 'Modifier mon mot' }).click();
    await reopened.getByLabel('Votre mot pour l’expéditeur').fill('');
    await reopened.getByRole('button', { name: 'Envoyer' }).click();
    await expect(reopened.locator('.reaction-bar__saved-comment')).toHaveCount(0, {
      timeout: 30_000,
    });
    await reopened
      .getByRole('group', { name: 'Réagir à la photo' })
      .getByRole('button', { name: HEART, exact: true })
      .click();

    // Assert (e) : réaction retirée ; en base, une tombe signée (révision 4 :
    // ❤️, mot, mot effacé, retrait), sans scellé.
    await expect(reopened.getByRole('status').filter({ hasText: 'Réaction retirée.' })).toBeVisible(
      { timeout: 30_000 },
    );
    await expect.poll(() => reactionRows(itemId)).toEqual([`${beaId}|4|null|null|64`]);
    await expect(
      reopened
        .getByRole('group', { name: 'Réagir à la photo' })
        .getByRole('button', { name: HEART, exact: true }),
    ).toHaveAttribute('aria-pressed', 'false');

    // Assert (e) : A ne la voit plus (ni pastille, ni liste).
    await page.goto(`/calendriers/${calendarId}`);
    await page.getByLabel('Aller au mois').fill(day.slice(0, 7));
    await expect(dayCell(page, day)).toBeVisible({ timeout: 30_000 });
    // La lecture des réactions est asynchrone (action serveur, puis ouverture
    // dans le navigateur) : on attend la fin du réseau pour qu'une absence
    // ne soit pas constatée trop tôt.
    await page.waitForLoadState('networkidle');
    await expect(dayCell(page, day)).not.toHaveAccessibleName(/avec des réactions/);
    await expect(dayCell(page, day).locator('.owner-cell__reaction')).toHaveCount(0);
    const editorAfter = await openDay(page, day);
    await expect(editorAfter.locator('.item-list__item')).toHaveCount(1, { timeout: 30_000 });
    await expect(editorAfter.getByRole('list', { name: /^Réactions à la / })).toHaveCount(0);

    // Act (f) : B réagit de nouveau, après rechargement (sa tombe est relue).
    await beaPage.reload();
    const again = await openReceivedPhoto(beaPage, day);
    const laugh = again
      .getByRole('group', { name: 'Réagir à la photo' })
      .getByRole('button', { name: LAUGH, exact: true });
    await expect(laugh).toHaveAttribute('aria-pressed', 'false', { timeout: 30_000 });
    await expect(again.locator('.reaction-bar__message')).not.toContainText('illisible');
    await laugh.click();

    // Assert (f) : révision 5 (la révision ne repart jamais à 1), scellés présents.
    await expect(again.getByRole('status').filter({ hasText: 'Réaction envoyée.' })).toBeVisible({
      timeout: 30_000,
    });
    await expect.poll(() => reactionRows(itemId)).toEqual([`${beaId}|5|2096|2096|64`]);

    // Assert (f) : A, qui a vu les révisions 2 et 4, affiche la nouvelle réaction.
    await page.goto(`/calendriers/${calendarId}`);
    await page.getByLabel('Aller au mois').fill(day.slice(0, 7));
    await expect(dayCell(page, day)).toHaveAccessibleName(/, avec des réactions$/, {
      timeout: 30_000,
    });
    const editorAgain = await openDay(page, day);
    const entryAgain = editorAgain
      .getByRole('list', { name: /^Réactions à la / })
      .getByRole('listitem');
    await expect(entryAgain).toHaveCount(1);
    await expect(entryAgain).toContainText(bea);
    await expect(entryAgain).toContainText(LAUGH);
    await expect(entryAgain).not.toContainText(REACTION_WORD);

    // Assert : aucun corps POST n'a jamais porté le mot, du début à la fin.
    for (const body of postBodies) {
      expect(body).not.toContain(REACTION_WORD);
      expect(body).not.toContain('❤');
      expect(body).not.toContain(LAUGH);
      expect(body.toLowerCase()).not.toContain('\\ud83d\\ude02');
    }

    await second.context.close();
  });
});
