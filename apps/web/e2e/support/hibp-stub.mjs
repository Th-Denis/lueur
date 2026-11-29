/**
 * Bouchon de l'API Have I Been Pwned pour les tests e2e (jamais livré).
 *
 * Rôle : rendre les tests déterministes et sans réseau. Le bouchon répond au
 * format de l'API réelle (`GET /range/<préfixe>`, lignes « SUFFIXE:NOMBRE »)
 * et ne connaît qu'un seul mot de passe « fuité » : `fuite-connue-e2e-2026`
 * (SHA-1 précalculé ci-dessous, pour ne faire aucune cryptographie ici).
 *
 * Usage : `node e2e/support/hibp-stub.mjs <port>` (lancé par Playwright).
 */
import { createServer } from 'node:http';

/** SHA-1 majuscule de « fuite-connue-e2e-2026 », découpé 5 + 35. */
const PWNED_PREFIX = 'CD033';
const PWNED_SUFFIX = '5D22381864A59AD8CCEA405D0AA5694992D';

const port = Number(process.argv[2] ?? '3199');

createServer((request, response) => {
  const match = /^\/range\/([0-9A-F]{5})$/.exec(request.url ?? '');
  if (request.method !== 'GET' || match === null) {
    response.writeHead(404).end();
    return;
  }
  // Une ligne factice (nombre 0) imite le bourrage de l'API réelle.
  const lines = ['0000000000000000000000000000000000A:0'];
  if (match[1] === PWNED_PREFIX) {
    lines.push(`${PWNED_SUFFIX}:42`);
  }
  response.writeHead(200, { 'Content-Type': 'text/plain' }).end(lines.join('\r\n'));
}).listen(port, '127.0.0.1');
