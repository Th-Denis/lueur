/**
 * Faux service de push pour les tests e2e du web push (étape 7b-2, ADR 0021,
 * D3), jamais livré.
 *
 * Rôle : remplacer le service de push du navigateur (FCM, Mozilla, Apple…),
 * que Chromium sans tête ne joint pas, pour observer exactement ce que le
 * serveur de Lueur lui envoie. Le serveur testé ne l'accepte que parce que
 * `LUEUR_PUSH_TEST_ORIGIN` vaut `http://127.0.0.1:<port>` (adresse de
 * bouclage imposée par la configuration et par la base).
 *
 * - `<méthode> /push/<identifiant>` : requête d'envoi. Elle est enregistrée
 *   (méthode, chemin, en-têtes, TAILLE du corps : le corps lui-même n'est pas
 *   gardé), puis le service répond 410 (abonnement expiré) si l'identifiant
 *   commence par `gone-`, 201 (accepté) sinon, comme un vrai service.
 * - `GET /__requests?path=/push/<identifiant>` : lecture, par les tests, des
 *   requêtes reçues sur ce chemin (JSON). Préfixe distinct de `/push/` : une
 *   lecture n'est jamais enregistrée comme un envoi.
 * - Toute autre requête : 404.
 *
 * Les identifiants sont tirés au hasard par chaque test : les tests tournent
 * en parallèle contre le même faux service et ne lisent que leurs chemins.
 * Mémoire bornée (les plus anciennes requêtes sont oubliées).
 *
 * Usage : `node e2e/support/push-stub.mjs <port>` (lancé par Playwright).
 */
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? '3198');

/** Nombre maximal de requêtes gardées. */
const MAX_RECORDS = 2000;

/**
 * Requêtes d'envoi reçues, dans l'ordre d'arrivée.
 *
 * @type {{ method: string, path: string, headers: Record<string, string | string[] | undefined>, bodyLength: number, receivedAt: string }[]}
 */
const records = [];

createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${String(port)}`);

  if (request.method === 'GET' && url.pathname === '/__requests') {
    const path = url.searchParams.get('path');
    const matching = records.filter((record) => path === null || record.path === path);
    response
      .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(matching));
    return;
  }

  if (!url.pathname.startsWith('/push/')) {
    response.writeHead(404).end();
    return;
  }

  // Corps lu en entier pour mesurer sa taille (le serveur doit n'en envoyer
  // aucun : règle 10).
  let bodyLength = 0;
  request.on('data', (chunk) => {
    bodyLength += chunk.length;
  });
  request.on('end', () => {
    records.push({
      method: request.method ?? '',
      path: url.pathname,
      headers: request.headers,
      bodyLength,
      receivedAt: new Date().toISOString(),
    });
    if (records.length > MAX_RECORDS) {
      records.splice(0, records.length - MAX_RECORDS);
    }
    const gone = url.pathname.startsWith('/push/gone-');
    response.writeHead(gone ? 410 : 201).end();
  });
}).listen(port, '127.0.0.1');
