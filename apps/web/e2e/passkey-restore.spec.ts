/**
 * Tests end-to-end de la restauration des clés par passkey sur un nouvel
 * appareil (ADR 0032, PR 3 : « retrouver ses clés avec la passkey ») et des
 * rejeux du retrait (relecture de la PR 2, N8), contre la pile Supabase
 * locale et le build de production, avec l'authentificateur WebAuthn VIRTUEL
 * de Chromium (PRF simulée ; voir e2e/support/passkey-flows.ts, qui explique
 * aussi pourquoi les comptes vivent sur `localhost`).
 *
 * « Nouvel appareil » : le MÊME contexte, « oublié » (cookies effacés, coffre
 * IndexedDB et localStorage vidés, nouvelle IP) puis reconnecté par mot de
 * passe : nouvelle session, donc nouvel appareil non vérifié en base, coffre
 * vide. Seul l'authentificateur virtuel (le trousseau iCloud ou Google) est
 * gardé : CDP ne transmet pas le secret PRF d'une passkey, une passkey
 * importée dans un autre contexte par `WebAuthn.addCredential` ne rend
 * aucune sortie PRF (vérifié).
 *
 * Couvre :
 * - parcours : passkey ajoutée sur A (Réglages → Sécurité) ; sur B, écran des
 *   clés → « Retrouver mes clés avec ma passkey » → espace ; en base, deux
 *   appareils vérifiés et toujours un seul jeu de clés ; email « nouvel
 *   appareil » reçu une fois, sans lien ni identifiant ; journal
 *   `passkey_backup_delivered` ; remise comptée dans le MÊME compteur que la
 *   phrase (`key_backup_delivery`, sujet : le compte) ; la seule requête de
 *   remise ne porte que `credentialId` ;
 * - rejeux de la remise : action sans session → `not_signed_in` ; passkey
 *   d'un AUTRE compte → `no_backup`, réponse identique à celle d'une passkey
 *   inconnue (non-énumération), sans remise ni comptage ; passkey d'un autre
 *   compte présentée dans le navigateur (`userHandle` différent) → message
 *   « appartient à un autre compte » et AUCUNE requête de remise ; témoin :
 *   la requête authentique aboutit ;
 * - rejeux du retrait (N8) : sans session → refus, rien retiré ; passkey d'un
 *   autre compte → réponse « ok » sans effet (passkey de l'autre compte
 *   intacte, aucun email, aucun journal) ; deux retraits successifs de la
 *   même passkey → un seul email, un seul événement d'audit.
 *
 * Non couvert ici : le refus d'une enveloppe dont les clés déchiffrées ne
 * sont pas celles du jeu actif (relecture N4) ; il faudrait une enveloppe
 * périmée encore remise, ce que la base empêche (`deliver_passkey_backup` ne
 * remet que l'enveloppe du jeu actif, pgTAP 044). Deux retraits CONCURRENTS
 * (verrou FOR UPDATE) : non reproductibles de façon fiable en e2e, la base
 * étant juge (pgTAP 045, résultat booléen). La limite de 5 remises par 24 h :
 * pgTAP (044) et tests unitaires (traduction 23514).
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  attemptSignIn,
  openOtherDevice,
  RESTORE_PHRASE_LABEL,
} from './support/auth-flows';
import {
  countEmailsWithSubject,
  TEST_PASSWORD,
  waitForEmailWithSubject,
} from './support/local-stack';
import {
  addPasskeyInSettings,
  addVirtualAuthenticator,
  captureAction,
  leakForms,
  PRF_PROBE,
  createLocalhostAccount,
  LOCAL_ORIGIN,
  moveSessionToLocalhost,
  PASSKEY_REMOVED_SUBJECT,
  passkeyAuditActions,
  replayAction,
  SECURITY_PAGE,
  storedPasskeys,
  UUID,
  type VirtualCredential,
} from './support/passkey-flows';
import { runSql, sqlRows } from './support/photo-flows';

/** Page des clés (écran de restauration d'un nouvel appareil). */
const KEYS_PAGE = '/bienvenue/cles';
/** Bouton de restauration par passkey. */
const RESTORE_WITH_PASSKEY = 'Retrouver mes clés avec ma passkey';
/** Sujet de l'email envoyé avant la remise d'une sauvegarde. */
const NEW_DEVICE_SUBJECT = 'Lueur : nouvel appareil';
/** Message affiché quand la passkey présentée est celle d'un autre compte. */
const OTHER_ACCOUNT_MESSAGE = 'Cette passkey appartient à un autre compte Lueur';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Compte complet sur localhost, avec une passkey enregistrée. */
interface AccountWithPasskey {
  readonly email: string;
  readonly userId: string;
  readonly credential: VirtualCredential;
  readonly credentialId: string;
}

/**
 * Crée un compte complet sur localhost dans la page donnée et y ajoute une
 * passkey (Réglages → Sécurité).
 *
 * @param page - Page Playwright (premier appareil du compte).
 * @param context - Contexte de la page.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 * @param label - Préfixe lisible de l'email.
 * @returns Le compte et sa passkey.
 */
async function accountWithPasskey(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  label: string,
): Promise<AccountWithPasskey> {
  const { email, userId } = await createLocalhostAccount(page, context, baseURL, label);
  const authenticator = await addVirtualAuthenticator(page, true);
  const { credential, credentialId } = await addPasskeyInSettings(page, authenticator);
  expect(storedPasskeys(userId)).toHaveLength(1);
  return { email, userId, credential, credentialId };
}

/**
 * Fait de ce contexte un appareil « oublié » : toutes ses pages quittent le
 * site, cookies effacés (127.0.0.1 et localhost), coffre local (IndexedDB) et
 * préférences (localStorage) de localhost vidés, nouvelle IP. Les
 * authentificateurs virtuels des pages, eux, restent : c'est le trousseau de
 * la personne (iCloud, Google), qui suit d'un appareil à l'autre.
 *
 * Pourquoi pas un autre contexte : l'authentificateur virtuel est attaché à
 * une page, et CDP ne transmet pas le secret PRF d'une passkey
 * (`WebAuthn.Credential` n'a pas de champ PRF) : une passkey importée par
 * `WebAuthn.addCredential` ne rend aucune sortie PRF (vérifié : « ne permet
 * pas de retrouver vos clés »).
 *
 * @param context - Contexte Playwright.
 * @param pages - Pages du contexte (la première sert au nettoyage).
 */
async function forgetDevice(context: BrowserContext, pages: readonly Page[]): Promise<void> {
  const [main] = pages;
  if (main === undefined) {
    throw new Error('Aucune page.');
  }
  // Pages hors du site : aucune connexion IndexedDB ouverte ne bloque la
  // suppression du coffre.
  for (const page of pages) {
    await page.goto('about:blank');
  }
  await context.clearCookies();
  await main.goto(`${LOCAL_ORIGIN}/connexion`);
  const remaining = await main.evaluate(async () => {
    const databases = await indexedDB.databases();
    await Promise.all(
      databases.map(
        ({ name }) =>
          new Promise<void>((resolve, reject) => {
            if (name === undefined) {
              resolve();
              return;
            }
            const deletion = indexedDB.deleteDatabase(name);
            deletion.onsuccess = () => {
              resolve();
            };
            deletion.onerror = () => {
              reject(new Error('Suppression impossible.'));
            };
          }),
      ),
    );
    localStorage.clear();
    return (await indexedDB.databases()).length;
  });
  expect(remaining).toBe(0);
  await main.goto('about:blank');
  await assignUniqueIp(context);
}

/**
 * Connecte le compte sur cet appareil « oublié » (nouvelle session, donc
 * nouvel appareil en base, coffre vide) et ouvre l'écran de restauration sur
 * localhost dans les pages données.
 *
 * @param context - Contexte Playwright (déjà passé par `forgetDevice`).
 * @param pages - Pages à placer sur l'écran des clés (la première se connecte).
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 * @param email - Compte à connecter.
 */
async function signInAsNewDevice(
  context: BrowserContext,
  pages: readonly Page[],
  baseURL: string | undefined,
  email: string,
): Promise<void> {
  const [main] = pages;
  if (main === undefined) {
    throw new Error('Aucune page.');
  }
  expect(await attemptSignIn(main, email, TEST_PASSWORD)).toBeNull();
  await expect(main.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();
  await moveSessionToLocalhost(context, baseURL);
  for (const page of pages) {
    await page.goto(`${LOCAL_ORIGIN}${KEYS_PAGE}`);
    // Bouton présent : l'appareil n'a pas les clés (sinon : espace) et
    // l'authentificateur de la page est détecté.
    await expect(page.getByRole('button', { name: RESTORE_WITH_PASSKEY })).toBeVisible();
  }
}

/**
 * Remises de sauvegarde comptées pour ce compte, dans le compteur commun à la
 * phrase et aux passkeys (`key_backup_delivery`, sujet : SHA-256 du compte).
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Le nombre de remises comptées (0 si aucune ligne).
 */
function deliveriesCounted(userId: string): number {
  expect(userId).toMatch(UUID);
  return Number(
    runSql(
      `select coalesce(sum(attempt_count), 0) from private.auth_attempts
       where action = 'key_backup_delivery' and subject_kind = 'identifier'
         and subject_hash = sha256(uuid_send('${userId}'::uuid))`,
    ),
  );
}

/**
 * Appareils vérifiés et non révoqués du compte (lecture de contrôle).
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Leur nombre.
 */
function verifiedDevices(userId: string): number {
  expect(userId).toMatch(UUID);
  return Number(
    runSql(
      `select count(*) from public.devices
       where user_id = '${userId}' and verified_at is not null and revoked_at is null`,
    ),
  );
}

/**
 * Indique si un corps de requête est un appel de remise ou de retrait
 * (seules actions dont l’argument est `{ credentialId }`).
 *
 * @param body - Corps POST.
 * @returns `true` pour `[{"credentialId": …}]` sans autre champ connu.
 */
function isCredentialIdCall(body: string): boolean {
  return body.includes('"credentialId"') && !body.includes('"envelope"');
}

test.describe('restauration des clés par passkey (ADR 0032, PR 3)', () => {
  test('nouvel appareil : « Retrouver mes clés avec ma passkey » ouvre l’espace, titulaire prévenu, remise comptée avec la phrase', async ({
    page,
    context,
    baseURL,
  }) => {
    // Deux connexions et une création de clés (Argon2id) : délai triplé.
    test.slow();

    // Arrange : compte complet avec passkey (premier appareil).
    const account = await accountWithPasskey(page, context, baseURL, 'pk-restore');
    expect(verifiedDevices(account.userId)).toBe(1);
    expect(deliveriesCounted(account.userId)).toBe(0);

    // Arrange : nouvel appareil (coffre vide, nouvelle session, autre IP),
    // même trousseau ; requêtes POST notées.
    // Sonde PRF (relecture PR 3, N5) : copie chaque sortie PRF lue par le site.
    await forgetDevice(context, [page]);
    await page.addInitScript(PRF_PROBE);
    const signedInAt = new Date(Date.now() - 1000);
    await signInAsNewDevice(context, [page], baseURL, account.email);
    const bodies: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        bodies.push(request.postDataBuffer()?.toString('latin1') ?? '');
      }
    });

    // Act
    await page.getByRole('button', { name: RESTORE_WITH_PASSKEY }).click();

    // Assert : appareil vérifié, espace ouvert, toujours un seul jeu de clés.
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    expect(verifiedDevices(account.userId)).toBe(2);
    expect(
      sqlRows(`select id from public.user_keys where user_id = '${account.userId}'`),
    ).toHaveLength(1);

    // Assert : une seule requête de remise, qui ne porte que l'identifiant.
    const deliveries = bodies.filter(isCredentialIdCall);
    expect(deliveries).toHaveLength(1);
    expect(JSON.parse(deliveries[0] ?? '[]')).toEqual([{ credentialId: account.credentialId }]);

    // Assert (règle 1) : la sortie PRF a été lue par le site, mais n'apparaît
    // dans AUCUN corps POST de la restauration (remise, défi, réponse), sous
    // aucun encodage.
    const prfOutputs = await page.evaluate(
      () => (window as unknown as { __lueurPrfOutputs: string[] }).__lueurPrfOutputs,
    );
    expect(prfOutputs.length).toBeGreaterThan(0);
    for (const output of prfOutputs) {
      for (const form of leakForms(output)) {
        for (const body of bodies) {
          expect(body).not.toContain(form);
        }
      }
    }

    // Assert : titulaire prévenu une fois, sans lien ni identifiant (règle 10).
    const notice = await waitForEmailWithSubject(account.email, NEW_DEVICE_SUBJECT, {
      after: signedInAt,
    });
    const whole = `${notice.subject}\n${notice.text}\n${notice.html}`;
    expect(whole).not.toMatch(/https?:/i);
    expect(whole).not.toContain(account.credentialId);
    expect(whole).not.toContain(account.userId);
    expect(await countEmailsWithSubject(account.email, NEW_DEVICE_SUBJECT)).toBe(1);

    // Assert : remise journalisée, comptée dans le compteur de la phrase.
    expect(passkeyAuditActions(account.userId)).toEqual([
      'passkey_backup_registered',
      'passkey_backup_delivered',
    ]);
    expect(deliveriesCounted(account.userId)).toBe(1);

    // Assert : clés rangées dans le coffre (l'espace reste ouvert au
    // rechargement, sans renvoi vers la restauration).
    await page.reload();
    await expect(page).toHaveURL(/\/espace$/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('rejeux : sans session refusé, passkey d’un autre compte = passkey inconnue, aucune remise si la passkey est d’un autre compte', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    test.slow();

    // Arrange : dans le même navigateur, deux pages, chacune avec son
    // authentificateur : la passkey du compte O (autre personne) dans
    // `otherPage`, celle du compte A dans `page`.
    const otherPage = await context.newPage();
    const other = await accountWithPasskey(otherPage, context, baseURL, 'pk-replay-o');
    await forgetDevice(context, [otherPage, page]);
    const account = await accountWithPasskey(page, context, baseURL, 'pk-replay');
    expect(other.credentialId).not.toBe(account.credentialId);

    // Arrange : nouvel appareil de A ; les deux pages sur l'écran des clés.
    await forgetDevice(context, [page, otherPage]);
    await signInAsNewDevice(context, [page, otherPage], baseURL, account.email);
    const bodies: string[] = [];
    otherPage.on('request', (request) => {
      if (request.method() === 'POST') {
        bodies.push(request.postData() ?? '');
      }
    });

    // Act : A présente la passkey de O.
    await otherPage.getByRole('button', { name: RESTORE_WITH_PASSKEY }).click();

    // Assert : refus local (userHandle d'un autre compte), aucune remise.
    await expect(otherPage.getByRole('main')).toContainText(OTHER_ACCOUNT_MESSAGE, {
      timeout: 15_000,
    });
    expect(bodies.filter(isCredentialIdCall)).toEqual([]);
    expect(deliveriesCounted(account.userId)).toBe(0);
    await otherPage.close();

    // Arrange : l'appel de remise de la vraie passkey de A, capturé sans
    // être exécuté.
    const request = await captureAction(page, KEYS_PAGE, isCredentialIdCall, () =>
      page.getByRole('button', { name: RESTORE_WITH_PASSKEY }).click(),
    );
    const genuineBody = request.postData() ?? '';
    expect(JSON.parse(genuineBody)).toEqual([{ credentialId: account.credentialId }]);

    // Act + Assert : rejouée SANS session (aucun cookie) → refus.
    const anonymous = await browser.newContext();
    await assignUniqueIp(anonymous);
    const withoutSession = await replayAction(request, anonymous, genuineBody);
    expect(withoutSession).toContain('"reason":"not_signed_in"');
    expect(withoutSession).not.toContain('"envelope"');
    await anonymous.close();

    // Act : session de A, passkey de O ; puis passkey inconnue de tous.
    const forOtherAccount = await replayAction(
      request,
      context,
      JSON.stringify([{ credentialId: other.credentialId }]),
    );
    const forUnknown = await replayAction(
      request,
      context,
      JSON.stringify([{ credentialId: Buffer.alloc(16, 0x5a).toString('base64url') }]),
    );

    // Assert : même refus, même réponse (non-énumération), sans enveloppe ;
    // rien de compté ni journalisé, la passkey de O jamais remise.
    expect(forOtherAccount).toContain('"reason":"no_backup"');
    expect(forOtherAccount).not.toContain('"envelope"');
    expect(forOtherAccount).toBe(forUnknown);
    expect(deliveriesCounted(account.userId)).toBe(0);
    expect(deliveriesCounted(other.userId)).toBe(0);
    expect(passkeyAuditActions(other.userId)).toEqual(['passkey_backup_registered']);
    expect(
      runSql(
        `select count(*) from public.user_key_passkey_backups
         where user_id = '${other.userId}' and last_used_at is not null`,
      ),
    ).toBe('0');

    // Témoin : la requête authentique, rejouée dans la session de A, aboutit
    // (le refus venait bien de la passkey, pas du rejeu).
    const genuine = await replayAction(request, context, genuineBody);
    expect(genuine).toContain('"status":"ok"');
    expect(deliveriesCounted(account.userId)).toBe(1);
    expect(await countEmailsWithSubject(other.email, NEW_DEVICE_SUBJECT)).toBe(0);
  });
});

test.describe('rejeux du retrait d’une passkey (relecture PR 2, N8)', () => {
  test('sans session refusé ; passkey d’un autre compte sans effet ni email ; deux retraits = un seul email', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    test.slow();

    // Arrange : compte A et compte O, chacun avec sa passkey.
    const account = await accountWithPasskey(page, context, baseURL, 'pk-remove');
    const otherDevice = await openOtherDevice(browser, baseURL);
    const other = await accountWithPasskey(
      otherDevice.page,
      otherDevice.context,
      baseURL,
      'pk-remove-o',
    );

    // Arrange : l'appel de retrait de A est capturé sans être exécuté.
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
    const list = page.getByRole('list', { name: 'Passkeys enregistrées' });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    const request = await captureAction(page, SECURITY_PAGE, isCredentialIdCall, async () => {
      await list.getByRole('button', { name: /^Retirer/ }).click();
      await page.getByRole('button', { name: 'Confirmer le retrait' }).click();
    });
    const genuineBody = request.postData() ?? '';
    expect(JSON.parse(genuineBody)).toEqual([{ credentialId: account.credentialId }]);

    // Act + Assert : rejoué SANS session → refus, rien retiré.
    const anonymous = await browser.newContext();
    await assignUniqueIp(anonymous);
    expect(await replayAction(request, anonymous, genuineBody)).toContain(
      '"reason":"not_signed_in"',
    );
    await anonymous.close();
    expect(storedPasskeys(account.userId)).toHaveLength(1);

    // Act : session de A, passkey de O.
    const forOtherAccount = await replayAction(
      request,
      context,
      JSON.stringify([{ credentialId: other.credentialId }]),
    );

    // Assert : même réponse qu'un retrait (idempotent), mais sans effet : la
    // passkey de O reste, aucun journal de retrait pour personne.
    expect(forOtherAccount).toContain('"status":"ok"');
    expect(storedPasskeys(other.userId)).toHaveLength(1);
    expect(storedPasskeys(account.userId)).toHaveLength(1);
    expect(passkeyAuditActions(other.userId)).toEqual(['passkey_backup_registered']);
    expect(passkeyAuditActions(account.userId)).toEqual(['passkey_backup_registered']);

    // Act : deux retraits successifs de la passkey de A.
    const removedAfter = new Date(Date.now() - 1000);
    const first = await replayAction(request, context, genuineBody);
    const second = await replayAction(request, context, genuineBody);

    // Assert : deux réponses « ok », passkey retirée, un seul événement.
    expect(first).toContain('"status":"ok"');
    expect(second).toContain('"status":"ok"');
    expect(storedPasskeys(account.userId)).toEqual([]);
    expect(passkeyAuditActions(account.userId)).toEqual([
      'passkey_backup_registered',
      'passkey_backup_removed',
    ]);

    // Assert : un seul email de retrait pour A (l'envoi est attendu avant la
    // réponse de l'action : les deux réponses reçues, tout email serait là),
    // aucun pour O.
    await waitForEmailWithSubject(account.email, PASSKEY_REMOVED_SUBJECT, {
      after: removedAfter,
    });
    expect(await countEmailsWithSubject(account.email, PASSKEY_REMOVED_SUBJECT)).toBe(1);
    expect(await countEmailsWithSubject(other.email, PASSKEY_REMOVED_SUBJECT)).toBe(0);

    await otherDevice.context.close();
  });
});
