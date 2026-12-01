/**
 * Test end-to-end : squelettes de chargement des pages de l'app (ADR 0034).
 *
 * Vérifie, sur un build de production, qu'un toucher sur un onglet donne un
 * retour immédiat : tant que le serveur n'a pas répondu, le squelette
 * (`loading.tsx`, message accessible « Chargement… ») s'affiche sous la barre
 * de navigation, puis la page le remplace dès que la réponse arrive.
 *
 * Pourquoi retenir les requêtes de navigation (`RSC`, hors préchargement)
 * plutôt qu'attendre : la pile locale répond trop vite pour voir le
 * squelette. Les réponses sont retenues jusqu'à ce que le squelette soit
 * constaté, puis libérées : aucune attente arbitraire.
 *
 * Non couvert ici : la forme « grille du mois » (même composant, autre
 * variante, sans règle de sécurité) et l'absence de données dans le
 * squelette (composant statique, sans lecture).
 */
import { expect, test, type Route } from '@playwright/test';

import {
  assignUniqueIp,
  newTestPseudo,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';

test.describe('squelettes de chargement', () => {
  test('un clic sur un onglet affiche le squelette, puis la page', async ({ page, context }) => {
    test.setTimeout(90_000);

    // Arrange : compte prêt (pseudo, clés, appareil vérifié), sur /espace.
    await assignUniqueIp(context);
    await signUpAndConfirm(page, newTestEmail('squelette'));
    await submitPseudo(page, newTestPseudo('squelette'));
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);
    await setUpKeys(page);
    // Laisse le routeur précharger les onglets visibles (dont le squelette).
    await page.waitForLoadState('networkidle');

    // Retient les requêtes de navigation (pas les préchargements) jusqu'à
    // l'ouverture de la barrière.
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let heldRequests = 0;
    await page.route('**/*', async (route: Route) => {
      const headers = route.request().headers();
      const isNavigation = headers['rsc'] === '1' && headers['next-router-prefetch'] === undefined;
      if (isNavigation) {
        heldRequests += 1;
        await gate;
      }
      await route.continue();
    });
    const tab = page
      .getByRole('navigation', { name: 'Navigation principale' })
      .getByRole('link', { name: 'Contacts' });

    // Act
    await tab.click();

    // Assert : le squelette apparaît pendant que la réponse est retenue.
    const status = page.getByRole('status').filter({ hasText: 'Chargement…' });
    await expect(status).toBeAttached();
    await expect(page.locator('main.page-skeleton')).toBeVisible();
    await expect(page.locator('main.page-skeleton')).toHaveAttribute('aria-busy', 'true');
    // La barre de navigation reste en place.
    await expect(tab).toBeVisible();
    expect(heldRequests).toBeGreaterThan(0);

    // Act : la réponse du serveur arrive.
    openGate();

    // Assert : la page remplace le squelette.
    await expect(page).toHaveURL(/\/contacts$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
    await expect(page.locator('main.page-skeleton')).toHaveCount(0);
  });
});
