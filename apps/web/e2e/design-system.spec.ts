/**
 * Test end-to-end : design system de la piste A (étape 5a, ADR 0014).
 *
 * Vérifie, sur un build de production et pour l'accueil et la connexion, que :
 * - la feuille de style et les polices sont servies par le site lui-même et
 *   qu'aucune requête ne part vers un autre hôte (en particulier Google
 *   Fonts : la CSP `font-src 'self'` l'interdit et ce serait une fuite
 *   d'information sur les visiteurs vers un tiers) ;
 * - les polices Fraunces et Nunito sont réellement chargées ;
 * - les styles calculés reprennent les jetons (fond crème, titres en
 *   Fraunces, texte en Nunito à 18 px, bouton rouge sapin) ;
 * - aucune violation de CSP n'est signalée.
 *
 * Les couleurs attendues sont écrites ici en dur, volontairement : importer
 * les jetons ferait passer le test même si une teinte des specs changeait.
 */
import { expect, test, type Page } from '@playwright/test';

/** Pages vérifiées : publiques, sans session ni pile Supabase nécessaire. */
const PAGES = ['/', '/connexion'] as const;

/** Fond crème des specs, #F6EFE3. */
const CREAM_RGB = 'rgb(246, 239, 227)';
/** Rouge sapin des specs, #9E2A2B. */
const FIR_RGB = 'rgb(158, 42, 43)';

/** Ce qu'une page a demandé ou signalé pendant son chargement. */
interface PageActivity {
  /** URL de toutes les requêtes émises par la page. */
  readonly requests: string[];
  /** Erreurs de console mentionnant la CSP. */
  readonly cspConsoleErrors: string[];
}

/**
 * Charge une page en enregistrant ses requêtes et ses violations de CSP.
 *
 * @param page - Page Playwright.
 * @param path - Chemin à charger.
 * @returns L'activité observée, une fois les polices prêtes.
 */
async function loadAndRecord(page: Page, path: string): Promise<PageActivity> {
  const activity: PageActivity = { requests: [], cspConsoleErrors: [] };
  page.on('request', (request) => activity.requests.push(request.url()));
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
      activity.cspConsoleErrors.push(message.text());
    }
  });
  // Les violations de CSP sont aussi relevées par l'événement DOM dédié,
  // plus fiable que la console (qui peut regrouper ou tronquer les messages).
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { __cspViolations: string[] }).__cspViolations = violations;
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });

  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  return activity;
}

/** Violations relevées par l'événement `securitypolicyviolation`. */
async function domCspViolations(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
  );
}

for (const path of PAGES) {
  test.describe(`design system sur ${path}`, () => {
    test('n’émet aucune requête vers un autre hôte que le site', async ({ page, baseURL }) => {
      // Act
      const { requests } = await loadAndRecord(page, path);

      // Assert : toutes les requêtes HTTP(S) restent sur la même origine.
      const siteOrigin = new URL(baseURL ?? '').origin;
      const httpRequests = requests.filter((url) => url.startsWith('http'));
      expect(httpRequests.length).toBeGreaterThan(0);
      const foreign = httpRequests.filter((url) => new URL(url).origin !== siteOrigin);
      expect(foreign).toEqual([]);
      // Comparaison exacte du nom d'hôte (et non une expression régulière non
      // ancrée, que CodeQL signale à raison : « evil.com/fonts.gstatic.com »).
      const googleFontHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
      expect(requests.some((url) => googleFontHosts.has(new URL(url).hostname))).toBe(false);
    });

    test('sert la feuille de style et les polices depuis la même origine', async ({
      page,
      baseURL,
    }) => {
      // Act
      const { requests } = await loadAndRecord(page, path);
      const siteOrigin = new URL(baseURL ?? '').origin;

      // Assert : au moins une feuille de style, toutes servies par le site.
      const stylesheetHrefs = await page
        .locator('link[rel="stylesheet"]')
        .evaluateAll((links) => links.map((link) => (link as HTMLLinkElement).href));
      expect(stylesheetHrefs.length).toBeGreaterThan(0);
      for (const href of stylesheetHrefs) {
        expect(new URL(href).origin).toBe(siteOrigin);
      }

      // Assert : les fichiers de police téléchargés viennent du site.
      const fontRequests = requests.filter((url) => /\.(woff2?|ttf|otf)(\?|$)/.test(url));
      expect(fontRequests.length).toBeGreaterThan(0);
      for (const url of fontRequests) {
        expect(new URL(url).origin).toBe(siteOrigin);
      }
    });

    test('charge les polices Fraunces et Nunito', async ({ page }) => {
      // Act
      await loadAndRecord(page, path);
      const fonts = await page.evaluate(() => ({
        fraunces: document.fonts.check('1rem "Fraunces Variable"'),
        nunito: document.fonts.check('1rem "Nunito Variable"'),
        loaded: [...document.fonts]
          .filter((face) => face.status === 'loaded')
          .map((face) => face.family.replace(/["']/g, '')),
      }));

      // Assert : `check` seul renverrait vrai pour une police inconnue (aucune
      // face à charger) ; la liste des faces chargées le confirme.
      expect(fonts.fraunces).toBe(true);
      expect(fonts.nunito).toBe(true);
      expect(fonts.loaded).toContain('Fraunces Variable');
      expect(fonts.loaded).toContain('Nunito Variable');
    });

    test('applique les jetons de la piste A aux styles calculés', async ({ page }) => {
      // Act
      await loadAndRecord(page, path);
      const body = await page.locator('body').evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
        };
      });
      const h1FontFamily = await page
        .locator('h1')
        .first()
        .evaluate((element) => getComputedStyle(element).fontFamily);

      // Assert
      expect(body.background).toBe(CREAM_RGB);
      expect(body.fontFamily).toMatch(/^"?Nunito Variable"?/);
      expect(body.fontSize).toBe('18px');
      expect(h1FontFamily).toMatch(/^"?Fraunces Variable"?/);
    });

    test('s’affiche sans aucune violation de CSP', async ({ page }) => {
      // Act
      const { cspConsoleErrors } = await loadAndRecord(page, path);

      // Assert
      expect(cspConsoleErrors).toEqual([]);
      expect(await domCspViolations(page)).toEqual([]);
    });
  });
}

test('le bouton principal de la connexion a le fond rouge sapin', async ({ page }) => {
  // Act
  await loadAndRecord(page, '/connexion');
  const button = page.getByRole('button', { name: 'Se connecter' });
  await expect(button).toBeVisible();
  const background = await button.evaluate((element) => getComputedStyle(element).backgroundColor);

  // Assert : fond `accent` (hors survol, la souris n'est pas sur le bouton).
  expect(background).toBe(FIR_RGB);
});
