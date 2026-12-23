// Faux site pour test/deploy.sh, lancé par la vraie commande de compose.yaml.
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');

if (process.env.BROKEN === '1') process.exit(1);
// Premier processus du conteneur : sans cela, chaque arrêt attendrait 10 s.
process.on('SIGTERM', () => process.exit(0));

console.error('{"level":"error","event":"essai"}');
console.error(
  '16:24:00 172.18.0.2:443->203.0.113.9:5555 [2001:db8::7]:443 /auth/callback?code=x pour:2001:db8::8: fin',
);
console.error('x'.repeat(6000));

createServer((request, response) => {
  if (request.url === '/api/internal/maintenance') {
    const expected = `Bearer ${process.env.LUEUR_NOTIFICATION_DISPATCH_SECRET}`;
    response.statusCode = request.headers.authorization === expected ? 200 : 404;
  } else if (request.url.startsWith('/hash/')) {
    // Empreinte, pour comparer ce que Node a compris sans afficher la valeur.
    const value = process.env[request.url.slice(6)] ?? '';
    response.write(createHash('sha256').update(value).digest('hex'));
  } else {
    response.write(`version=${process.env.VERSION}`);
  }
  response.end();
}).listen(8080);
