/**
 * Test end-to-end : barre d'onglets sur écran tactile (ADR 0028, D1).
 *
 * Bug corrigé : sur téléphone, deux touchers rapides sur deux onglets
 * menaient bien au second, mais le premier restait coloré comme l'onglet
 * actif. Cause : l'état `:hover`, que les navigateurs tactiles laissent
 * « collé » à l'élément touché, colorait l'onglet. Le survol n'est
 * désormais appliqué que si l'appareil survole vraiment (`hover: hover`).
 *
 * Vérifie, dans un contexte tactile (sans survol) :
 * - un onglet survolé (pointeur posé dessus) garde la couleur d'un onglet
 *   inactif ;
 * - après deux touchers rapides, seul le second onglet est marqué actif
 *   (`aria-current`) et coloré ; le premier a la couleur d'un onglet inactif.
 *
 * Non couvert ici : le survol sur ordinateur (inchangé, purement visuel).
 */
import { expect, test, type Locator } from '@playwright/test';

import {
  assignUniqueIp,
  newTestPseudo,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';

// Téléphone tactile : écran étroit (barre en bas), toucher, pas de survol.
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/**
 * Couleur calculée d'un onglet.
 *
 * @param tab - Lien de l'onglet.
 * @returns La valeur CSS `color`.
 */
function colorOf(tab: Locator): Promise<string> {
  return tab.evaluate((element) => getComputedStyle(element).color);
}

test.describe('barre d’onglets tactile', () => {
  test('deux touchers rapides : seul le second onglet reste en surbrillance', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);

    // Arrange : compte prêt, sur /espace (onglet Réglages actif).
    await assignUniqueIp(context);
    await signUpAndConfirm(page, newTestEmail('onglets'));
    await submitPseudo(page, newTestPseudo('onglets'));
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);
    await setUpKeys(page);
    const nav = page.getByRole('navigation', { name: 'Navigation principale' });
    const received = nav.getByRole('link', { name: 'Reçus' });
    const calendars = nav.getByRole('link', { name: 'Mes calendriers' });
    const contacts = nav.getByRole('link', { name: 'Contacts' });
    await expect(nav.getByRole('link', { name: 'Réglages' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // Contexte bien sans survol, sinon le test ne prouverait rien.
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
    const inactiveColor = await colorOf(received);

    // Act (a) : pointeur posé sur un onglet inactif.
    await contacts.hover();

    // Assert (a) : aucune couleur de survol.
    expect(await colorOf(contacts)).toBe(inactiveColor);

    // Act (b) : deux touchers rapides, sans attendre la première navigation.
    await contacts.tap();
    await calendars.tap();

    // Assert (b) : on arrive sur le second ; lui seul est actif et coloré.
    await expect(page).toHaveURL(/\/calendriers$/);
    await expect(calendars).toHaveAttribute('aria-current', 'page');
    await expect(contacts).not.toHaveAttribute('aria-current', 'page');
    expect(await colorOf(contacts)).toBe(inactiveColor);
    expect(await colorOf(calendars)).not.toBe(inactiveColor);
  });
});
