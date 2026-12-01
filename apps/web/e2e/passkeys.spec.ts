/**
 * Tests end-to-end de la gestion des passkeys (ADR 0032, PR 2 : « créer et
 * gérer ses passkeys »), contre la pile Supabase locale et le build de
 * production, avec l'authentificateur WebAuthn VIRTUEL de Chromium (CDP :
 * `WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator`, protocole ctap2,
 * transport interne, passkeys découvrables, vérification de l'utilisateur,
 * extension PRF `hasPrf`, gérée par le Chromium de Playwright 1.65).
 *
 * Couvre :
 * - parcours complet : compte vérifié, « Réglages → Sécurité », « Ajouter
 *   une passkey » → « Passkey ajoutée. », ligne affichée ; en base, une
 *   enveloppe de 169 octets, version 1, qui ne contient pas la clé publique
 *   de chiffrement (premier bloc du clair) : ce n'est pas un clair ; son
 *   identifiant est celui de la passkey de l'authentificateur ; email
 *   « passkey ajoutée » reçu, sans identifiant ni contenu ; « Retirer » →
 *   « Confirmer le retrait » → « Passkey retirée. », ligne retirée de la base,
 *   email « passkey retirée » reçu, sans identifiant ni contenu ; journal
 *   d'audit `passkey_backup_registered` puis `passkey_backup_removed` ;
 * - sécurité : la sortie PRF (capturée dans le navigateur par une sonde de
 *   test) n'apparaît dans AUCUNE requête POST, sous aucun encodage ; la seule
 *   requête d'enregistrement porte exactement `credentialId`, `envelope` (169
 *   octets, version 1) et `signingPublicKey` ; l'action rejouée SANS session
 *   est refusée (`not_signed_in`), une entrée invalide (enveloppe de 168
 *   octets, compte imposé par le client) est refusée (`invalid`), sans rien
 *   écrire en base ; une clé de signature d'un autre jeu est refusée
 *   (`stale_keys`) ;
 * - authentificateur sans PRF : message « ne permet pas encore », aucune
 *   requête d'enregistrement.
 *
 * LIMITE DE L'ENVIRONNEMENT (pourquoi `localhost`) : WebAuthn refuse une
 * adresse IP comme identifiant de la partie de confiance (`SecurityError:
 * This is an invalid domain.`, vérifié sur le Chromium de Playwright), or la
 * suite tourne sur http://127.0.0.1:3100 (liens des emails de GoTrue). Le
 * compte est donc inscrit et confirmé sur 127.0.0.1, puis ses cookies de
 * session sont DÉPLACÉS (copiés puis effacés de 127.0.0.1) vers
 * http://localhost:3100, même serveur ; les clés sont créées sur localhost,
 * pour que le coffre local (propre à chaque origine) les contienne.
 *
 * Lecture de contrôle : `runSql` en superutilisateur de la pile LOCALE, en
 * lecture seule (la table des passkeys n'a aucun droit direct, même pour
 * service_role).
 *
 * Non couvert ici : la limite de 5 passkeys et le compteur par compte (10
 * changements par 24 h), couverts en pgTAP (044) et par les tests unitaires
 * (traduction du HINT) ; la remise de l'enveloppe à un nouvel appareil
 * (PR 3 de l'ADR 0032).
 */
import {
  expect,
  test,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Request,
} from '@playwright/test';

import {
  assignUniqueIp,
  newTestPseudo,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, waitForEmailWithSubject, type ReceivedEmail } from './support/local-stack';
import { runSql, sqlRows } from './support/photo-flows';

/** Origine `localhost` du même serveur de test (WebAuthn refuse les IP). */
const LOCAL_ORIGIN = 'http://localhost:3100';
/** Page des réglages de sécurité. */
const SECURITY_PAGE = '/reglages/securite';
/** Sujet de l'email d'ajout. */
const PASSKEY_ADDED_SUBJECT = 'Lueur : passkey ajoutée';
/** Sujet de l'email de retrait. */
const PASSKEY_REMOVED_SUBJECT = 'Lueur : passkey retirée';
/** Taille d'une enveloppe v1 (même taille que la sauvegarde par phrase). */
const ENVELOPE_BYTES = 169;
/** UUID canonique. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Sonde de test injectée dans la page : copie (en base64url) chaque sortie
 * PRF lue par le site, pour vérifier ensuite qu'aucune requête ne la
 * transporte. Ne modifie pas la valeur rendue au site.
 */
const PRF_PROBE = `(() => {
  window.__lueurPrfOutputs = [];
  const original = PublicKeyCredential.prototype.getClientExtensionResults;
  PublicKeyCredential.prototype.getClientExtensionResults = function () {
    const results = original.call(this);
    const first = results && results.prf && results.prf.results && results.prf.results.first;
    if (first) {
      const bytes = first instanceof ArrayBuffer
        ? new Uint8Array(first)
        : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      window.__lueurPrfOutputs.push(
        btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
      );
    }
    return results;
  };
})();`;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Déplace la session du contexte de 127.0.0.1 vers localhost : cookies
 * copiés (propres à l’hôte, comme l’exige le préfixe `__Host-`), puis effacés de
 * 127.0.0.1 (une seule copie du refresh token, qui tourne à chaque usage).
 *
 * @param context - Contexte Playwright.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 */
async function moveSessionToLocalhost(
  context: BrowserContext,
  baseURL: string | undefined,
): Promise<void> {
  const cookies = await context.cookies(baseURL);
  expect(cookies.length).toBeGreaterThan(0);
  await context.addCookies(
    cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      // Domaine sans point initial : cookie propre à l’hôte, comme l’exige
      // `__Host-` (la forme `url` est refusée par CDP pour un cookie sécurisé
      // en http).
      domain: 'localhost',
      path: '/',
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
    })),
  );
  await context.clearCookies({ domain: '127.0.0.1' });
}

/**
 * Compte complet dont la session et les clés vivent sur localhost : inscrit
 * et confirmé (127.0.0.1), pseudo choisi, session déplacée, clés créées.
 *
 * @param page - Page Playwright.
 * @param context - Contexte de la page.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 * @param label - Préfixe lisible de l'email et du pseudo.
 * @returns L'email, le pseudo et l'identifiant du compte.
 */
async function createLocalhostAccount(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  label: string,
): Promise<{ email: string; pseudo: string; userId: string }> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await moveSessionToLocalhost(context, baseURL);
  await page.goto(`${LOCAL_ORIGIN}/bienvenue/cles`);
  await setUpKeys(page);
  // L'adresse vient de newTestEmail ; contrôlée avant d'entrer dans la requête.
  expect(email).toMatch(/^[a-z0-9.+-]+@example\.test$/);
  const userId = runSql(`select id from auth.users where email = '${email}'`);
  expect(userId).toMatch(UUID);
  return { email, pseudo, userId };
}

/**
 * Ajoute l'authentificateur virtuel de Chromium à la page.
 *
 * @param page - Page Playwright.
 * @param hasPrf - Authentificateur avec ou sans extension PRF.
 * @returns La session CDP et l'identifiant de l'authentificateur.
 */
async function addVirtualAuthenticator(
  page: Page,
  hasPrf: boolean,
): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

/**
 * Lignes des passkeys du compte en base (lecture de contrôle) : taille et
 * premier octet de l'enveloppe, identifiant, et présence de la clé publique
 * de chiffrement du compte dans l'enveloppe (elle le serait dans un clair).
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Une ligne `taille|version|identifiant|clé en clair` par passkey.
 */
function storedPasskeys(userId: string): string[] {
  expect(userId).toMatch(UUID);
  return sqlRows(
    `select length(b.envelope::bytea), get_byte(b.envelope::bytea, 0), b.credential_id,
            position(k.enc_public_key in b.envelope::bytea) > 0
     from public.user_key_passkey_backups as b
     join public.user_keys as k on k.id = b.user_key_id
     where b.user_id = '${userId}'
     order by b.created_at`,
  );
}

/**
 * Actions du journal d'audit liées aux passkeys pour ce compte.
 *
 * @param userId - Compte (UUID contrôlé).
 * @returns Les actions, dans l'ordre.
 */
function passkeyAuditActions(userId: string): string[] {
  expect(userId).toMatch(UUID);
  return sqlRows(
    `select action from audit.audit_log
     where actor_id = '${userId}' and action::text like 'passkey_backup_%'
     order by created_at, id`,
  );
}

/**
 * Vérifie qu'un email d'alerte ne contient ni identifiant ni contenu.
 *
 * @param received - Email reçu.
 * @param secrets - Valeurs qui ne doivent pas y figurer.
 */
function expectAlertWithoutContent(received: ReceivedEmail, secrets: readonly string[]): void {
  const whole = `${received.subject}\n${received.text}\n${received.html}`;
  for (const secret of secrets) {
    expect(whole).not.toContain(secret);
  }
  // Aucune donnée variable : ni chiffre, ni base64/hexadécimal long, ni lien.
  expect(received.text).not.toMatch(/\d/);
  expect(received.text).not.toMatch(/[A-Za-z0-9_-]{22,}/);
  expect(whole).not.toMatch(/https?:/i);
}

/**
 * Formes sous lesquelles des octets (base64url) pourraient fuir dans un corps.
 *
 * @param base64Url - Octets en base64url.
 * @returns Les chaînes à rechercher.
 */
function leakForms(base64Url: string): string[] {
  const bytes = Buffer.from(base64Url, 'base64url');
  return [
    base64Url,
    bytes.toString('base64'),
    bytes.toString('hex'),
    bytes.toString('base64').replace(/=+$/, ''),
    Array.from(bytes).join(','),
  ];
}

/**
 * Corps décodés des actions d'enregistrement (`credentialId`, `envelope`…).
 *
 * @param bodies - Corps des requêtes POST.
 * @returns Les arguments de chaque appel.
 */
function registerCalls(bodies: readonly string[]): Record<string, unknown>[] {
  return bodies
    .filter((body) => body.includes('"envelope"'))
    .map((body) => (JSON.parse(body) as Record<string, unknown>[])[0] ?? {});
}

/**
 * Capture, sans l'envoyer, le prochain appel de l'action d'enregistrement.
 *
 * @param page - Page Playwright (sur la page de sécurité).
 * @returns La requête capturée.
 */
async function captureRegisterAction(page: Page): Promise<Request> {
  const captured: Request[] = [];
  await page.route(
    (url) => url.pathname === SECURITY_PAGE,
    async (route) => {
      const request = route.request();
      if (request.method() === 'POST' && (request.postData() ?? '').includes('"envelope"')) {
        captured.push(request);
        await route.abort();
        return;
      }
      await route.continue();
    },
  );
  await page.getByRole('button', { name: 'Ajouter une passkey' }).click();
  await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
  await page.unrouteAll({ behavior: 'wait' });
  const [request] = captured;
  if (request === undefined) {
    throw new Error('Aucune action capturée.');
  }
  return request;
}

/**
 * Rejoue une action capturée avec un autre corps, sous les cookies d'un
 * contexte donné.
 *
 * @param request - Action capturée.
 * @param context - Contexte dont les cookies (session ou aucune) sont utilisés.
 * @param body - Corps à envoyer.
 * @returns Le corps de la réponse.
 */
async function replayAction(
  request: Request,
  context: BrowserContext,
  body: string,
): Promise<string> {
  const headers = Object.fromEntries(
    Object.entries(await request.allHeaders()).filter(([name]) =>
      ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
        name.toLowerCase(),
      ),
    ),
  );
  expect(headers['next-action']).toBeTruthy();
  const response = await context.request.post(request.url(), { headers, data: body });
  return response.text();
}

test.describe('gestion des passkeys', () => {
  test('ajout puis retrait d’une passkey : enveloppe chiffrée en base, emails d’alerte sans contenu, audit', async ({
    page,
    context,
    baseURL,
  }) => {
    // Création du compte (Argon2id) : délai triplé, la suite tournant en parallèle.
    test.slow();

    // Arrange : compte complet sur localhost, authentificateur avec PRF.
    const { email, pseudo, userId } = await createLocalhostAccount(
      page,
      context,
      baseURL,
      'passkey',
    );
    const { cdp, authenticatorId } = await addVirtualAuthenticator(page, true);
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
    await expect(page.getByRole('heading', { name: 'Passkeys' })).toBeVisible();
    await expect(page.getByText('Aucune passkey pour l’instant.')).toBeVisible();
    const addedAfter = new Date(Date.now() - 1000);

    // Act : ajout.
    await page.getByRole('button', { name: 'Ajouter une passkey' }).click();

    // Assert : message, ligne affichée.
    await expect(page.getByText('Passkey ajoutée.')).toBeVisible({ timeout: 15_000 });
    const list = page.getByRole('list', { name: 'Passkeys enregistrées' });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await expect(list.getByRole('listitem')).toContainText('Passkey 1 · ajoutée le');

    // Assert : en base, une enveloppe v1 de 169 octets, pas un clair, pour la
    // passkey réellement créée par l'authentificateur.
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    expect(credentials).toHaveLength(1);
    const credentialId = Buffer.from(credentials[0]?.credentialId ?? '', 'base64').toString(
      'base64url',
    );
    expect(storedPasskeys(userId)).toEqual([`${String(ENVELOPE_BYTES)}|1|${credentialId}|f`]);

    // Assert : email d'alerte reçu, sans identifiant ni contenu (règle 10).
    const added = await waitForEmailWithSubject(email, PASSKEY_ADDED_SUBJECT, {
      after: addedAfter,
    });
    expectAlertWithoutContent(added, [credentialId, userId, pseudo, email]);

    // Act : retrait en deux temps.
    const removedAfter = new Date(Date.now() - 1000);
    await list.getByRole('button', { name: /^Retirer/ }).click();
    await page.getByRole('button', { name: 'Confirmer le retrait' }).click();

    // Assert : message, liste vide, plus rien en base, email de retrait.
    await expect(page.getByText('Passkey retirée.')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Aucune passkey pour l’instant.')).toBeVisible();
    expect(storedPasskeys(userId)).toEqual([]);
    const removed = await waitForEmailWithSubject(email, PASSKEY_REMOVED_SUBJECT, {
      after: removedAfter,
    });
    expectAlertWithoutContent(removed, [credentialId, userId, pseudo, email]);

    // Assert : journal d'audit, sans identifiant de passkey (colonnes fixes).
    expect(passkeyAuditActions(userId)).toEqual([
      'passkey_backup_registered',
      'passkey_backup_removed',
    ]);
  });

  test('aucune requête ne transporte la sortie PRF ; action refusée sans session ou avec une entrée invalide', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    test.slow();

    // Arrange : compte complet, sonde PRF, journal de toutes les requêtes POST.
    const { userId } = await createLocalhostAccount(page, context, baseURL, 'passkey-sec');
    await page.addInitScript(PRF_PROBE);
    await addVirtualAuthenticator(page, true);
    const bodies: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        bodies.push(request.postDataBuffer()?.toString('latin1') ?? '');
      }
    });
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
    await expect(page.getByRole('button', { name: 'Ajouter une passkey' })).toBeEnabled();

    // Act : l'ajout part vers le serveur, capturé sans être exécuté.
    const request = await captureRegisterAction(page);

    // Assert : la sortie PRF a bien été lue par le site (sonde)…
    const prfOutputs = await page.evaluate(
      () => (window as unknown as { __lueurPrfOutputs: string[] }).__lueurPrfOutputs,
    );
    expect(prfOutputs.length).toBeGreaterThan(0);
    for (const output of prfOutputs) {
      expect(Buffer.from(output, 'base64url')).toHaveLength(32);
    }
    // … et n'apparaît dans AUCUN corps de requête POST, sous aucun encodage.
    // (Le journal contient aussi la requête capturée : l'événement `request`
    // précède l'interception.)
    const sent = [...bodies];
    expect(sent).toContain(request.postDataBuffer()?.toString('latin1') ?? 'absent');
    for (const output of prfOutputs) {
      for (const form of leakForms(output)) {
        for (const body of sent) {
          expect(body).not.toContain(form);
        }
      }
    }
    // Seule l'enveloppe chiffrée part : un seul appel, trois champs exacts.
    const calls = registerCalls(sent);
    expect(calls).toHaveLength(1);
    const call = calls[0] ?? {};
    expect(Object.keys(call).sort()).toEqual(['credentialId', 'envelope', 'signingPublicKey']);
    const envelope = Buffer.from(String(call['envelope']), 'base64url');
    expect(envelope).toHaveLength(ENVELOPE_BYTES);
    expect(envelope[0]).toBe(1);
    expect(Buffer.from(String(call['signingPublicKey']), 'base64url')).toHaveLength(32);
    const genuineBody = request.postData() ?? '';

    // Act + Assert : rejouée SANS session (autre contexte, aucun cookie) → refus.
    const anonymous = await browser.newContext();
    await assignUniqueIp(anonymous);
    const withoutSession = await replayAction(request, anonymous, genuineBody);
    expect(withoutSession).toContain('"reason":"not_signed_in"');
    expect(withoutSession).not.toContain('"status":"ok"');
    await anonymous.close();

    // Act + Assert : entrée invalide (enveloppe de 168 octets) → refus Zod.
    const shortEnvelope = JSON.stringify([
      { ...call, envelope: envelope.subarray(0, ENVELOPE_BYTES - 1).toString('base64url') },
    ]);
    const invalid = await replayAction(request, context, shortEnvelope);
    expect(invalid).toContain('"reason":"invalid"');

    // Act + Assert : compte imposé par le client → refus Zod (schéma strict).
    const forcedAccount = JSON.stringify([
      { ...call, userId: '0190f0f0-0000-7000-8000-000000000002' },
    ]);
    expect(await replayAction(request, context, forcedAccount)).toContain('"reason":"invalid"');

    // Assert : rien n'a été écrit en base.
    expect(storedPasskeys(userId)).toEqual([]);
  });

  test('une enveloppe des clés d’un autre jeu est refusée (stale_keys) ; la vraie aboutit', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();

    // Arrange : compte complet, appel d'enregistrement capturé.
    const { userId } = await createLocalhostAccount(page, context, baseURL, 'passkey-stale');
    await addVirtualAuthenticator(page, true);
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
    await expect(page.getByRole('button', { name: 'Ajouter une passkey' })).toBeEnabled();
    const request = await captureRegisterAction(page);
    const genuineBody = request.postData() ?? '';
    const call = (JSON.parse(genuineBody) as Record<string, unknown>[])[0] ?? {};

    // Act : même enveloppe, annoncée pour une autre clé de signature.
    const otherKey = Buffer.alloc(32, 9).toString('base64url');
    const stale = await replayAction(
      request,
      context,
      JSON.stringify([{ ...call, signingPublicKey: otherKey }]),
    );

    // Assert : refus, rien en base.
    expect(stale).toContain('"reason":"stale_keys"');
    expect(storedPasskeys(userId)).toEqual([]);

    // Témoin : la requête authentique, rejouée telle quelle, aboutit.
    expect(await replayAction(request, context, genuineBody)).toContain('"status":"ok"');
    expect(storedPasskeys(userId)).toHaveLength(1);
  });

  test('authentificateur sans PRF : message « ne permet pas encore », aucun enregistrement envoyé', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();

    // Arrange : compte complet, authentificateur SANS extension PRF.
    const { userId } = await createLocalhostAccount(page, context, baseURL, 'passkey-noprf');
    await addVirtualAuthenticator(page, false);
    const bodies: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        bodies.push(request.postData() ?? '');
      }
    });
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);

    // Act
    await page.getByRole('button', { name: 'Ajouter une passkey' }).click();

    // Assert : message explicite, la phrase reste le secours ; rien d'envoyé.
    await expect(
      page.getByText('Cet appareil ne permet pas encore de retrouver vos clés avec une passkey'),
    ).toBeVisible({ timeout: 15_000 });
    expect(registerCalls(bodies)).toEqual([]);
    expect(storedPasskeys(userId)).toEqual([]);
  });
});
