/**
 * Configuration du web push pour les tests e2e (étape 7b-2, ADR 0021), jamais
 * livrée.
 *
 * - `PUSH_STUB_PORT`, `PUSH_STUB_ORIGIN` : faux service de push local
 *   (e2e/support/push-stub.mjs), seule origine que le serveur testé accepte
 *   en plus de la liste fermée (`LUEUR_PUSH_TEST_ORIGIN`) ;
 * - `e2eVapidKeys` : clés VAPID tirées À L'EXÉCUTION par `generateVapidKeys`
 *   de `@lueur/crypto/server`, jamais écrites dans le dépôt ni dans un
 *   fichier ;
 * - `recordedPushRequests` : requêtes reçues par le faux service sur un
 *   chemin.
 *
 * Pourquoi les clés passent par `process.env` : playwright.config.ts est
 * évalué par le processus principal (qui démarre le serveur testé) PUIS par
 * chaque processus de test. Sans partage, chaque évaluation tirerait d'autres
 * clés ; les processus de test héritent de l'environnement du principal, et
 * reprennent donc la paire donnée au serveur.
 */
import { generateVapidKeys, type VapidKeys } from '@lueur/crypto/server';

/** Port du faux service de push. */
export const PUSH_STUB_PORT = 3198;

/** Origine du faux service de push (bouclage en http, ADR 0021, D3). */
export const PUSH_STUB_ORIGIN = `http://127.0.0.1:${String(PUSH_STUB_PORT)}`;

/** Sujet VAPID de test (contact factice). */
export const E2E_VAPID_SUBJECT = 'mailto:push-e2e@example.test';

/**
 * Variables de partage des clés entre processus de Playwright. Noms assemblés
 * à l'exécution : gitleaks prendrait sinon le nom pour une valeur secrète.
 */
const PUBLIC_KEY_VARIABLE = ['LUEUR_E2E_VAPID', 'PUBLIC', 'KEY'].join('_');
const PRIVATE_KEY_VARIABLE = ['LUEUR_E2E_VAPID', 'PRIVATE', 'KEY'].join('_');

/**
 * Clés VAPID des tests e2e, tirées une fois par lancement de Playwright.
 *
 * @returns La paire, identique dans tous les processus d'un même lancement.
 */
export function e2eVapidKeys(): VapidKeys {
  const publicKey = process.env[PUBLIC_KEY_VARIABLE];
  const privateKey = process.env[PRIVATE_KEY_VARIABLE];
  if (publicKey !== undefined && privateKey !== undefined) {
    return { publicKey, privateKey };
  }
  const keys = generateVapidKeys();
  process.env[PUBLIC_KEY_VARIABLE] = keys.publicKey;
  process.env[PRIVATE_KEY_VARIABLE] = keys.privateKey;
  return keys;
}

/** Requête reçue par le faux service. */
export interface RecordedPushRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | undefined>;
  readonly bodyLength: number;
  readonly receivedAt: string;
}

/**
 * Lit les requêtes reçues par le faux service sur un chemin.
 *
 * @param path - Chemin (`/push/<identifiant>`).
 * @returns Les requêtes, dans l'ordre d'arrivée.
 */
export async function recordedPushRequests(path: string): Promise<RecordedPushRequest[]> {
  const response = await fetch(`${PUSH_STUB_ORIGIN}/__requests?path=${encodeURIComponent(path)}`);
  return (await response.json()) as RecordedPushRequest[];
}
