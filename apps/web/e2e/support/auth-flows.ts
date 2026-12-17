/**
 * Parcours d'authentification réutilisables par les tests e2e de sécurité
 * (jamais livrés).
 *
 * Pourquoi un module à part : les scénarios de verrouillage ouvrent plusieurs
 * contextes de navigateur (un par « appareil » ou par IP) et rejouent les
 * mêmes parcours (inscription confirmée, pseudo, connexion).
 *
 * IP simulées : plage 198.19.0.0/16 (moitié haute de 198.18.0.0/15, réservée
 * aux tests), distincte de celle d'auth.spec.ts (198.18.x.y), pour que les
 * compteurs par IP des deux fichiers ne se mélangent jamais. Le serveur de
 * test fait confiance au proxy (`LUEUR_TRUST_PROXY=true`).
 */
import { randomBytes } from '@noble/hashes/utils.js';
import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import {
  decodeJwtPayload,
  randomSuffix,
  readSessionTokens,
  TEST_PASSWORD,
  waitForEmailLink,
} from './local-stack';

/** Compteur d'IP de ce processus. */
let ipCounter = 0;

/**
 * Décalage tiré au hasard à chaque lancement : deux lancements rapprochés de
 * la suite (base locale non remise à zéro) ne réutilisent pas les mêmes IP,
 * dont les compteurs (jusqu'à 1 h) feraient échouer les tests par « Trop de
 * tentatives ».
 */
const RUN_OFFSET = (randomBytes(1)[0] ?? 0) % 250;

/**
 * IP de test unique pour ce processus (un processus par worker Playwright).
 *
 * @returns Une adresse de 198.19.0.0/16.
 */
export function nextTestIp(): string {
  ipCounter += 1;
  const high = (RUN_OFFSET + process.pid * 7 + Math.floor(ipCounter / 250)) % 250;
  return `198.19.${String(high)}.${String((ipCounter % 250) + 1)}`;
}

/**
 * Donne au contexte une IP de test unique.
 *
 * @param context - Contexte Playwright.
 * @returns L'IP attribuée.
 */
export async function assignUniqueIp(context: BrowserContext): Promise<string> {
  const ip = nextTestIp();
  await context.setExtraHTTPHeaders({ 'x-forwarded-for': ip });
  return ip;
}

/**
 * Ouvre un nouveau contexte (autre « appareil ») avec sa propre IP.
 *
 * @param browser - Navigateur Playwright.
 * @param baseURL - Adresse du site testé.
 * @returns Le contexte et sa page.
 */
export async function openOtherDevice(
  browser: Browser,
  baseURL: string | undefined,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  await assignUniqueIp(context);
  return { context, page: await context.newPage() };
}

/**
 * Inscrit un compte puis ouvre le lien de confirmation dans le même navigateur.
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 */
export async function signUpAndConfirm(page: Page, email: string): Promise<void> {
  const requestedAt = new Date(Date.now() - 1000);
  await page.goto('/inscription');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('main').getByRole('status')).toContainText('email de confirmation');
  await page.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(page).toHaveURL(/\/bienvenue$/);
}

/**
 * Pseudo unique et valide.
 *
 * @param label - Préfixe lisible (lettres minuscules).
 * @returns Le pseudo (30 caractères au plus).
 */
export function newTestPseudo(label: string): string {
  const unique = `${Date.now().toString(36)}${randomSuffix()}`;
  return `${label}-${unique}`.slice(0, 30);
}

/**
 * Saisit un pseudo sur /bienvenue et l'envoie.
 *
 * @param page - Page Playwright (sur /bienvenue).
 * @param pseudo - Pseudo à soumettre.
 */
export async function submitPseudo(page: Page, pseudo: string): Promise<void> {
  await page.getByLabel('Pseudo').fill(pseudo);
  await page.getByRole('button', { name: 'Valider' }).click();
}

/** Champ de saisie de la phrase sur l'écran de restauration (étape 3c-2). */
export const RESTORE_PHRASE_LABEL = 'Phrase de récupération';

/**
 * Lance la création des clés (« Créer mes clés ») et attend l'affichage des
 * 12 mots de la phrase.
 *
 * Passkey par défaut (ADR 0045) : elle est proposée si le navigateur annonce
 * un authentificateur de l'appareil (Windows Hello sur un poste de
 * développement, authentificateur virtuel) ; on continue sans. Puis le kit de
 * secours est demandé (ADR 0046) : on choisit de noter les 12 mots, parcours
 * que testent les suites qui passent par ici. Les parcours par passkey et par
 * kit sont dans e2e/passkey-signup.spec.ts et e2e/recovery-kit.spec.ts.
 *
 * @param page - Page Playwright (sur /bienvenue/cles).
 * @returns Les 12 mots affichés.
 */
export async function createKeysShowingPhrase(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  // Argon2id (64 Mio) dans un Web Worker : quelques secondes.
  const withoutPasskey = page.getByRole('button', { name: 'Continuer sans passkey' });
  const writeWords = page.getByRole('button', {
    name: 'Je préfère noter les 12 mots à la main',
  });
  await expect(writeWords.or(withoutPasskey)).toBeVisible({ timeout: 30_000 });
  if (await withoutPasskey.isVisible()) {
    await withoutPasskey.click();
  }
  await writeWords.click();
  const words = page.locator('.recovery-phrase li');
  await expect(words).toHaveCount(12);
  return words;
}

/**
 * Crée les clés du compte sur /bienvenue/cles jusqu'à l'envoi de la
 * ressaisie (génération, lecture de la phrase, ressaisie des 3 mots
 * demandés), SANS attendre la vérification de l'appareil.
 *
 * Pourquoi séparé de `setUpKeys` : le test de rejeu d'un défi (N7) intercepte
 * la réponse au défi au lieu de la laisser aboutir.
 *
 * @param page - Page Playwright (sur /bienvenue/cles).
 * @returns Les 12 mots de la phrase de récupération.
 */
export async function submitNewKeys(page: Page): Promise<string[]> {
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  const words = await createKeysShowingPhrase(page);
  const phrase = await words.allTextContents();
  await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();
  for (const field of await page.getByLabel(/^Mot n° \d+$/).all()) {
    const label = (await field.getAttribute('name')) ?? '';
    const position = Number(label.replace('word-', ''));
    await field.fill(phrase[position] ?? '');
  }
  await page.getByRole('button', { name: 'Valider' }).click();
  return phrase;
}

/**
 * Crée les clés du compte sur /bienvenue/cles (étape 3c-1) : génération,
 * lecture de la phrase, ressaisie des 3 mots demandés, puis vérification de
 * l'appareil ; attend l'arrivée dans l'espace.
 *
 * @param page - Page Playwright (sur /bienvenue/cles).
 * @returns Les 12 mots de la phrase de récupération.
 */
export async function setUpKeys(page: Page): Promise<string[]> {
  const phrase = await submitNewKeys(page);
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  return phrase;
}

/**
 * Ressaisit les mots demandés (« Mot n° … ») à partir de la phrase notée,
 * puis valide.
 *
 * @param page - Page Playwright (formulaire de ressaisie affiché).
 * @param phrase - Les 12 mots.
 */
export async function typeCheckedWords(page: Page, phrase: readonly string[]): Promise<void> {
  for (const field of await page.getByLabel(/^Mot n° \d+$/).all()) {
    const position = Number(((await field.getAttribute('name')) ?? '').replace('word-', ''));
    await field.fill(phrase[position] ?? '');
  }
  await page.getByRole('button', { name: 'Valider' }).click();
}

/**
 * Indique si le coffre local de la page garde une phrase « à noter plus
 * tard » pour un compte (ADR 0027) : lecture de la SEULE clé de
 * l'enregistrement dans IndexedDB (base `lueur`, magasin `key-vault`), sans
 * rien déchiffrer.
 *
 * À n'appeler qu'une fois le coffre créé (après la mise en place des clés) :
 * ouvrir une base absente la créerait sans son magasin.
 *
 * @param page - Page Playwright, sur l'origine de l'application.
 * @param userId - Compte.
 * @returns `true` si l'emplacement existe.
 */
export async function hasPendingPhraseSlot(page: Page, userId: string): Promise<boolean> {
  return page.evaluate(
    (key) =>
      new Promise<boolean>((resolve, reject) => {
        const request = indexedDB.open('lueur');
        request.onerror = () => {
          reject(new Error('IndexedDB indisponible.'));
        };
        request.onsuccess = () => {
          const database = request.result;
          const lookup = database
            .transaction('key-vault', 'readonly')
            .objectStore('key-vault')
            .getKey(key);
          lookup.onsuccess = () => {
            database.close();
            resolve(lookup.result !== undefined);
          };
          lookup.onerror = () => {
            database.close();
            reject(new Error('Lecture IndexedDB impossible.'));
          };
        };
      }),
    `${userId}#recovery-phrase`,
  );
}

/**
 * Choisit un pseudo, crée les clés et attend l'arrivée dans l'espace.
 *
 * @param page - Page Playwright (sur /bienvenue).
 * @param pseudo - Pseudo libre.
 */
export async function choosePseudo(page: Page, pseudo: string): Promise<void> {
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
}

/**
 * Crée un compte confirmé, avec pseudo, et le déconnecte.
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 * @param pseudo - Pseudo à choisir.
 */
export async function createSignedOutAccount(
  page: Page,
  email: string,
  pseudo: string,
): Promise<void> {
  await signUpAndConfirm(page, email);
  await choosePseudo(page, pseudo);
  await signOut(page);
}

/**
 * Se déconnecte depuis l'espace.
 *
 * @param page - Page Playwright (sur /espace).
 */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page).toHaveURL(/\/connexion$/);
}

/**
 * Tente une connexion par mot de passe et renvoie le message affiché, ou
 * `null` si la connexion a abouti (redirection hors de /connexion).
 *
 * @param page - Page Playwright.
 * @param email - Adresse.
 * @param password - Mot de passe.
 * @returns Le texte de l'alerte, ou `null` en cas de succès.
 */
export async function attemptSignIn(
  page: Page,
  email: string,
  password: string,
): Promise<string | null> {
  await page.goto('/connexion');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(password);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  const alert = page.getByRole('main').getByRole('alert');
  // Connexion réussie : l'espace, le choix du pseudo, ou, sur un autre
  // appareil sans clés dans son coffre, l'écran de restauration (étape 3c-2).
  await expect(
    alert
      .or(page.getByRole('heading', { level: 1, name: /Bonjour|Bienvenue/ }))
      .or(page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })),
  ).toBeVisible({ timeout: 15_000 });
  return (await alert.count()) > 0 ? ((await alert.textContent()) ?? '') : null;
}

/** Message d'identifiants refusés (début, commun à tous les refus). */
export const REJECTED_MESSAGE = 'Email ou mot de passe incorrect';
/** Message de verrouillage. */
export const THROTTLED_MESSAGE = 'Trop de tentatives';

/**
 * Nom d'un cookie de session (`__Host-lueur-session`, éventuellement découpé
 * en morceaux `.0`, `.1`…, voir `SESSION_COOKIE_NAME` dans
 * src/server/supabase/clients.ts).
 */
export const SESSION_COOKIE_PATTERN = /^__Host-lueur-session(\.\d+)?$/;

/**
 * Lit le jeton d'accès de la session dans les cookies du contexte de test.
 *
 * @param context - Contexte Playwright.
 * @returns Le jeton d'accès.
 * @throws {Error} si le contexte n'a pas de session.
 */
export async function readAccessToken(context: BrowserContext): Promise<string> {
  const tokens = await readSessionTokens(context);
  if (tokens === null) {
    throw new Error('Aucune session dans ce contexte.');
  }
  return tokens.accessToken;
}

/**
 * Identifiants du compte et de la session d'un jeton d'accès.
 *
 * @param accessToken - Jeton d'accès.
 * @returns `sub` et `session_id`.
 */
export function sessionIdentity(accessToken: string): { userId: string; sessionId: string } {
  const claims = decodeJwtPayload(accessToken);
  return { userId: String(claims['sub']), sessionId: String(claims['session_id']) };
}
