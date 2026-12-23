/**
 * Test end-to-end : en-têtes de sécurité et CSP sur le vrai serveur.
 *
 * Vérifie, sur un build de production, que :
 * - chaque réponse porte la CSP et les en-têtes de sécurité attendus ;
 * - le nonce change à chaque requête et figure sur les scripts de la page ;
 * - la page s'affiche sans aucune violation de CSP dans la console.
 */
import { request as httpRequest } from 'node:http';

import { expect, test, type Page, type Response } from '@playwright/test';

import { assignUniqueIp, signUpAndConfirm } from './support/auth-flows';
import { newTestEmail } from './support/local-stack';

/** Extrait le nonce de la directive script-src d'une CSP. */
function extractNonce(policy: string): string | undefined {
  return /'nonce-([^']+)'/.exec(policy)?.[1];
}

/** Charge la page d'accueil et renvoie la réponse HTTP, en échouant si elle manque. */
async function loadHomePage(page: Page): Promise<Response> {
  const response = await page.goto('/');
  if (response === null) {
    throw new Error('Aucune réponse HTTP pour la page d’accueil.');
  }
  return response;
}

test('la page d’accueil s’affiche sans violation de CSP', async ({ page }) => {
  // Arrange : toute violation de CSP apparaît comme une erreur de console.
  const cspViolations: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
      cspViolations.push(message.text());
    }
  });

  // Act
  await loadHomePage(page);

  // Assert
  await expect(page.getByRole('heading', { level: 1, name: 'Lueur' })).toBeVisible();
  expect(cspViolations).toEqual([]);
});

test('la réponse porte une CSP stricte avec nonce', async ({ page }) => {
  // Act
  const headers = (await loadHomePage(page)).headers();
  const policy = headers['content-security-policy'] ?? '';

  // Assert
  expect(extractNonce(policy)).toBeDefined();
  expect(policy).toContain("'strict-dynamic'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("object-src 'none'");
  expect(policy).not.toContain("'unsafe-eval'");
  expect(policy).not.toContain("'unsafe-inline'");
});

test('le nonce change à chaque requête et figure sur les scripts', async ({ page, request }) => {
  // Act
  const policy = (await loadHomePage(page)).headers()['content-security-policy'] ?? '';
  const nonce = extractNonce(policy);
  const otherPolicy = (await request.get('/')).headers()['content-security-policy'] ?? '';

  // Assert : nonce différent d'une requête à l'autre.
  expect(nonce).toBeDefined();
  expect(extractNonce(otherPolicy)).not.toBe(nonce);

  // Assert : chaque script avec une source porte le nonce de la requête.
  const scriptNonces = await page
    .locator('script[src]')
    .evaluateAll((scripts) => scripts.map((script) => (script as HTMLScriptElement).nonce));
  expect(scriptNonces.length).toBeGreaterThan(0);
  for (const scriptNonce of scriptNonces) {
    expect(scriptNonce).toBe(nonce);
  }
});

test('la réponse porte les en-têtes de sécurité et ne révèle pas la technologie', async ({
  page,
}) => {
  // Act
  const headers = (await loadHomePage(page)).headers();

  // Assert
  expect(headers['strict-transport-security']).toContain('max-age=63072000');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['cross-origin-opener-policy']).toBe('same-origin');
  expect(headers['x-powered-by']).toBeUndefined();
});

test('aucune page ni charge RSC n’est gardée ; les fichiers publics le restent', async ({
  request,
}) => {
  // Arrange : page, charge RSC et préchargement (ce dernier évite le proxy).
  const rsc = { RSC: '1' };
  const pages: [string, Record<string, string>][] = [
    ['/', {}],
    ['/connexion', {}],
    ['/connexion', rsc],
    ['/connexion', { ...rsc, 'Next-Router-Prefetch': '1' }],
    ['/espace', {}],
    ['/espace', rsc],
  ];

  // Act + Assert (ASVS 14.3.2)
  for (const [path, headers] of pages) {
    const response = await request.get(path, { headers, maxRedirects: 0 });
    expect(response.headers()['cache-control'], `${path} ${JSON.stringify(headers)}`).toBe(
      'private, no-store',
    );
  }
  // Page introuvable : Next.js impose sa propre valeur, au moins aussi stricte.
  expect((await request.get('/page-inexistante')).headers()['cache-control']).toContain('no-store');
  expect((await request.get('/sw.js')).headers()['cache-control']).toBe('no-cache');
  expect((await request.get('/icons/icon-192.png')).headers()['cache-control']).not.toContain(
    'no-store',
  );
});

test('page privée rendue avec une session, sa charge RSC et le retour d’un lien : jamais gardés', async ({
  page,
}) => {
  // Arrange : compte connecté, à l'étape du pseudo.
  await assignUniqueIp(page.context());
  await signUpAndConfirm(page, newTestEmail('sans-copie'));

  // Act + Assert
  const document = await page.goto('/bienvenue');
  expect(document?.status()).toBe(200);
  expect(document?.headers()['cache-control']).toBe('private, no-store');
  // Next.js renvoie d'abord vers la même adresse avec son paramètre `_rsc`.
  // Depuis la page : un contexte de requêtes n'envoie pas les cookies `Secure` en http.
  const rsc = await page.evaluate(async () => {
    const response = await fetch('/bienvenue', { headers: { RSC: '1' } });
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      cache: response.headers.get('cache-control'),
    };
  });
  expect(rsc).toEqual({ status: 200, type: 'text/x-component', cache: 'private, no-store' });
  const callback = await page.request.get('/auth/callback', { maxRedirects: 0 });
  expect(callback.headers()['cache-control']).toBe('private, no-store');
});

test('TRACE n’est jamais renvoyé en écho', async ({ baseURL }) => {
  // Act : `fetch` interdit TRACE, d'où une requête HTTP directe (ASVS 13.4.4).
  const { status, body } = await new Promise<{ status: number; body: string }>(
    (resolve, reject) => {
      const outgoing = httpRequest(
        new URL('/', baseURL),
        { method: 'TRACE', headers: { 'X-Temoin': 'valeur-temoin' } },
        (incoming) => {
          let text = '';
          incoming.setEncoding('utf8');
          incoming.on('data', (chunk: string) => (text += chunk));
          incoming.on('end', () => {
            resolve({ status: incoming.statusCode ?? 0, body: text });
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    },
  );

  // Assert
  expect(body).not.toContain('valeur-temoin');
  expect(status).toBeGreaterThanOrEqual(400);
});
