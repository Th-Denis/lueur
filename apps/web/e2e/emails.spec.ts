/**
 * Tests end-to-end de la mise en forme des emails (ADR 0041), contre la pile
 * Supabase locale : les emails sont lus dans Mailpit.
 *
 * Couvre les modèles français de Supabase Auth, générés depuis
 * `auth-email-templates.ts` et déclarés dans `supabase/config.jsonc` :
 * - confirmation d'inscription, puis réinitialisation du mot de passe :
 *   sujet français, gabarit commun (mode sombre déclaré, en-tête « Lueur »
 *   seul : aucune image, aucune source `src=`/`cid:`, aucune ressource
 *   distante, aucune partie jointe), un seul lien (celui de Supabase Auth),
 *   aucune adresse email dans le corps (règle 10), plus de consigne « tapez
 *   vous-même l'adresse », pied de page anti-hameçonnage présent ;
 * - lien de connexion et changement d'adresse (relecture de sécurité, N3) :
 *   aucune des deux adresses dans le corps, alors que le modèle anglais par
 *   défaut les affiche ;
 * - le lien du nouveau modèle fonctionne toujours (flux PKCE inchangé).
 * La mise en forme des emails du site (texte et HTML dans le même message,
 * logo joint en `cid:`) est vérifiée par e2e/notifications.spec.ts.
 *
 * Prérequis : la pile locale doit avoir été (re)démarrée après la
 * modification de `supabase/config.jsonc` (la CLI ne relit les modèles qu'au
 * démarrage).
 */
import { expect, test } from '@playwright/test';

import { assignUniqueIp, readAccessToken, signUpAndConfirm } from './support/auth-flows';
import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  newTestEmail,
  SUPABASE_URL,
  visibleEmailText,
  waitForEmailLink,
  waitForEmailWithSubject,
  type ReceivedEmail,
} from './support/local-stack';

/** Clé anon de la pile locale (publique, identique sur tous les postes). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/**
 * Vérifie qu'un email de Supabase Auth suit le gabarit commun.
 *
 * @param email - Email reçu.
 * @param recipient - Adresse du destinataire, qui ne doit pas figurer dans le corps.
 */
function expectAuthEmailLayout(email: ReceivedEmail, recipient: string): void {
  // Gabarit commun : document français, mode sombre déclaré, nom « Lueur » en tête.
  expect(email.html).toContain('<html lang="fr">');
  expect(email.html).toContain('<meta name="color-scheme" content="light dark">');
  expect(email.html).toContain('class="l-card"');
  expect(email.html).toMatch(/>Lueur<\/td>/);
  // Aucune image (Supabase Auth ne peut pas en joindre : toute source serait
  // distante ou cassée), aucune ressource distante, aucun pixel de suivi.
  expect(email.html).not.toMatch(
    /<img\b|src=|srcset|cid:|<link\b|<script\b|url\(|@import|@font-face|background-image/i,
  );
  expect(email.inline).toEqual([]);
  expect(email.attachments).toEqual([]);
  // Un seul lien, celui de Supabase Auth (bouton + copie en clair).
  const targets = new Set(
    [...email.html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]?.replaceAll('&amp;', '&')),
  );
  expect(targets.size).toBe(1);
  expect([...targets][0]).toMatch(/^https?:\/\/[^/]+\/auth\/v1\/verify\?/);
  // Aucune adresse email dans le corps (règle 10).
  expect(email.html).not.toContain(recipient);
  // Seul conseil anti-hameçonnage : le pied de page ; plus de consigne
  // « tapez vous-même l'adresse ».
  const visible = visibleEmailText(email.html);
  expect(visible).toContain(
    'Nos alertes de sécurité ne contiennent jamais de lien, et nous ne vous demanderons jamais votre mot de passe ni votre phrase de récupération.',
  );
  for (const part of [visible, email.text]) {
    expect(part).not.toMatch(/tapant vous-même|tapez vous-même|son adresse dans votre navigateur/i);
  }
}

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

test('confirmation d’inscription : modèle français mis en forme, lien fonctionnel', async ({
  page,
}) => {
  const email = newTestEmail('gabarit-inscription');
  const startedAt = new Date(Date.now() - 1000);

  // Act : inscription et confirmation (le lien du nouveau modèle est suivi).
  await signUpAndConfirm(page, email);

  // Assert
  const received = await waitForEmailWithSubject(email, 'Lueur : confirmez votre adresse email', {
    after: startedAt,
  });
  expectAuthEmailLayout(received, email);
  const visible = visibleEmailText(received.html);
  expect(visible).toContain('Confirmez votre adresse email');
  expect(visible).toContain('Pour terminer la création de votre compte Lueur');
  expect(visible).toContain('Confirmer mon adresse');
});

test('réinitialisation : modèle français mis en forme, lien fonctionnel', async ({
  page,
  browser,
}) => {
  const email = newTestEmail('gabarit-reinit');
  await signUpAndConfirm(page, email);

  // Act : demande depuis un autre navigateur, sans session.
  const other = await browser.newContext();
  await assignUniqueIp(other);
  const otherPage = await other.newPage();
  const requestedAt = new Date(Date.now() - 1000);
  await otherPage.goto('/mot-de-passe/oubli');
  await otherPage.getByLabel('Adresse email').fill(email);
  await otherPage.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(otherPage.getByRole('main').getByRole('status')).toBeVisible();

  // Assert : email reçu, mis en forme, puis lien suivi dans le navigateur de la demande.
  const received = await waitForEmailWithSubject(email, 'Lueur : choisir un nouveau mot de passe', {
    after: requestedAt,
  });
  expectAuthEmailLayout(received, email);
  const visible = visibleEmailText(received.html);
  expect(visible).toContain('Choisir un nouveau mot de passe');
  expect(visible).toContain('Si vous n’avez rien demandé, ignorez simplement cet email');

  await otherPage.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(otherPage).toHaveURL(/\/mot-de-passe\/nouveau$/);
  await other.close();
});

test('lien de connexion : modèle français mis en forme, lien fonctionnel', async ({
  page,
  browser,
}) => {
  const email = newTestEmail('gabarit-lien');
  await signUpAndConfirm(page, email);

  // Act : demande depuis un autre navigateur, sans session.
  const other = await browser.newContext();
  await assignUniqueIp(other);
  const otherPage = await other.newPage();
  const requestedAt = new Date(Date.now() - 1000);
  await otherPage.goto('/connexion/lien');
  await otherPage.getByLabel('Adresse email').fill(email);
  await otherPage.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(otherPage.getByRole('main').getByRole('status')).toBeVisible();

  // Assert
  const received = await waitForEmailWithSubject(email, 'Lueur : votre lien de connexion', {
    after: requestedAt,
  });
  expectAuthEmailLayout(received, email);
  expect(visibleEmailText(received.html)).toContain('Me connecter à Lueur');
  await otherPage.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(otherPage).toHaveURL(/\/(espace|bienvenue)$/);
  await other.close();
});

test('changement d’adresse : les deux boîtes reçoivent le modèle français, sans aucune adresse', async ({
  page,
  context,
}) => {
  const email = newTestEmail('gabarit-ancienne');
  const newEmail = newTestEmail('gabarit-nouvelle');
  await signUpAndConfirm(page, email);

  // Act : demande de changement directement à Supabase Auth, avec la session
  // du compte (le site n'a pas encore de page pour cela).
  const requestedAt = new Date(Date.now() - 1000);
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    method: 'PUT',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${await readAccessToken(context)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email: newEmail }),
  });
  expect(response.ok).toBe(true);

  // Assert : double confirmation (`double_confirm_changes`), même modèle,
  // et ni l'ancienne ni la nouvelle adresse dans le corps (règle 10).
  for (const recipient of [email, newEmail]) {
    const received = await waitForEmailWithSubject(
      recipient,
      'Lueur : confirmez le changement d’adresse',
      { after: requestedAt },
    );
    expectAuthEmailLayout(received, recipient);
    for (const address of [email, newEmail]) {
      expect(received.html).not.toContain(address);
    }
    const visible = visibleEmailText(received.html);
    expect(visible).toContain('Confirmer le changement');
    expect(visible).toContain(
      'Ce n’est pas vous ? N’ouvrez pas ce lien, et changez votre mot de passe depuis Lueur.',
    );
  }
});
