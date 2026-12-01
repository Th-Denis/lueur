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
 * (traduction du HINT) ; la remise de l'enveloppe à un nouvel appareil et
 * les rejeux du retrait (PR 3 de l'ADR 0032), dans
 * e2e/passkey-restore.spec.ts. Aides communes : e2e/support/passkey-flows.ts.
 */
import { expect, test, type Page, type Request } from '@playwright/test';

import { assignUniqueIp } from './support/auth-flows';
import { waitForEmailWithSubject } from './support/local-stack';
import {
  addVirtualAuthenticator,
  captureAction,
  createLocalhostAccount,
  expectAlertWithoutContent,
  leakForms,
  LOCAL_ORIGIN,
  PASSKEY_ADDED_SUBJECT,
  PASSKEY_REMOVED_SUBJECT,
  passkeyAuditActions,
  PRF_PROBE,
  replayAction,
  SECURITY_PAGE,
  storedPasskeys,
} from './support/passkey-flows';

/** Taille d'une enveloppe v1 (même taille que la sauvegarde par phrase). */
const ENVELOPE_BYTES = 169;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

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
  return captureAction(
    page,
    SECURITY_PAGE,
    (body) => body.includes('"envelope"'),
    () => page.getByRole('button', { name: 'Ajouter une passkey' }).click(),
  );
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
