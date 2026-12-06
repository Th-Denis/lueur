/**
 * Tests du rendu de la pastille de l'onglet « Reçus » (ADR 0038, D3) et de
 * son branchement dans la navigation (`AppNav`, prop `badges`).
 *
 * Pourquoi un rendu serveur (`renderToStaticMarkup`) et pas un DOM simulé :
 * le dépôt n'a aucun outil pour monter un composant avec ses effets (ni
 * jsdom, ni Testing Library), et aucune dépendance n'est ajoutée pour ces
 * tests. Le rendu suffit à vérifier la pastille et son texte accessible ; le
 * comportement temporel (vérification toutes les 60 s app visible, retour
 * dans l'app, événement « case vue », rechargement seulement si l'état
 * change, rien app cachée) est couvert de bout en bout par
 * e2e/received.spec.ts, et le calcul des délais par
 * received-status-snapshot.test.ts.
 *
 * Règles protégées :
 * - une pastille décorative (`aria-hidden`) sans chiffre et le texte
 *   « (photos à voir) » réservé aux lecteurs d'écran dès qu'une case est à
 *   voir ; rien du tout sinon, ni sans état initial ;
 * - le rendu n'appelle jamais l'action serveur (aucune requête au rendu) ;
 * - la navigation pose la pastille sur l'onglet « Reçus » seulement, dans
 *   le lien de l'onglet.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readReceivedStatusAction: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
  usePathname: () => '/calendriers',
}));
vi.mock('../received-status-actions', () => ({
  readReceivedStatusAction: mocks.readReceivedStatusAction,
}));

const { ReceivedTabBadge } = await import('./received-tab-badge');
const { AppNav } = await import('../../../../ui/app-nav');

/** Texte accessible ajouté au nom de l'onglet. */
const SR_TEXT = ' (photos à voir)';

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * Rendu HTML de la pastille.
 *
 * @param initial - État initial.
 * @returns Le HTML.
 */
function render(initial: Parameters<typeof ReceivedTabBadge>[0]['initial']): string {
  return renderToStaticMarkup(createElement(ReceivedTabBadge, { initial }));
}

describe('ReceivedTabBadge : rendu', () => {
  it('affiche une pastille décorative et le texte « (photos à voir) » quand une case est à voir', () => {
    // Act
    const html = render({ hasUnseen: true, signature: '1|1|x', nextRevealInSeconds: null });

    // Assert
    expect(html).toBe(
      `<span class="new-badge tab-badge" aria-hidden="true"></span><span class="sr-only">${SR_TEXT}</span>`,
    );
  });

  it('ne met aucun chiffre dans la pastille (ADR 0030, D1)', () => {
    // Act
    const html = render({ hasUnseen: true, signature: '12|40|x', nextRevealInSeconds: 5 });

    // Assert
    expect(html).not.toMatch(/\d/);
  });

  it('n’affiche rien quand aucune case n’est à voir', () => {
    // Act + Assert
    expect(render({ hasUnseen: false, signature: '3|3|', nextRevealInSeconds: 10 })).toBe('');
  });

  it('n’affiche rien sans état initial (base indisponible au rendu)', () => {
    // Act + Assert
    expect(render(null)).toBe('');
  });

  it('n’appelle pas l’action serveur ni ne recharge la page au rendu', () => {
    // Act
    render({ hasUnseen: true, signature: '1|1|x', nextRevealInSeconds: null });
    render(null);

    // Assert
    expect(mocks.readReceivedStatusAction).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

describe('AppNav : pastilles d’onglet', () => {
  /**
   * Contenu HTML du lien d'un onglet.
   *
   * @param html - HTML de la navigation.
   * @param href - Adresse de l'onglet.
   * @returns Le contenu du lien.
   */
  function tabContent(html: string, href: string): string {
    const match = new RegExp(`<a class="app-nav__tab"[^>]*href="${href}"[^>]*>(.*?)</a>`).exec(
      html,
    );
    expect(match).not.toBeNull();
    return match?.[1] ?? '';
  }

  it('pose la pastille dans le lien de l’onglet « Reçus » seulement', () => {
    // Arrange
    const badge = createElement(ReceivedTabBadge, {
      initial: { hasUnseen: true, signature: '1|1|x', nextRevealInSeconds: null },
    });

    // Act
    const html = renderToStaticMarkup(createElement(AppNav, { badges: { '/recus': badge } }));

    // Assert
    expect(tabContent(html, '/recus')).toContain('tab-badge');
    expect(tabContent(html, '/recus')).toContain(SR_TEXT);
    for (const href of ['/calendriers', '/contacts', '/espace']) {
      expect(tabContent(html, href)).not.toContain('badge');
    }
  });

  it('place le texte « (photos à voir) » APRÈS le nom de l’onglet : nom accessible « Reçus (photos à voir) »', () => {
    // Arrange
    const badge = createElement(ReceivedTabBadge, {
      initial: { hasUnseen: true, signature: '1|1|x', nextRevealInSeconds: null },
    });

    // Act
    const content = tabContent(
      renderToStaticMarkup(createElement(AppNav, { badges: { '/recus': badge } })),
      '/recus',
    );

    // Assert : l'ordre du DOM fait le nom accessible (ADR 0038, D3).
    const label = content.indexOf('<span class="app-nav__label">Reçus</span>');
    expect(label).toBeGreaterThanOrEqual(0);
    expect(content.indexOf(SR_TEXT)).toBeGreaterThan(label);
  });

  it('rend la navigation sans pastille quand aucune n’est fournie', () => {
    // Act
    const html = renderToStaticMarkup(createElement(AppNav, {}));

    // Assert
    expect(html).not.toContain('tab-badge');
    expect(html).not.toContain(SR_TEXT);
  });
});
