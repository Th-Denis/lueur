/**
 * Tests du gabarit commun des emails (ADR 0041).
 *
 * Règles protégées :
 * - aucun chargement distant (pas de pixel de suivi) ; en-tête « nom seul »
 *   par défaut, sans aucune image (modèles de Supabase Auth) ; en-tête
 *   `image` : UNE seule image, dont la source est exactement la pièce jointe
 *   `cid:` du logo (emails du site), jamais une adresse ;
 * - textes échappés : un texte ne peut pas injecter de balise ;
 * - seul lien possible : le marqueur `{{ .ConfirmationURL }}` de Supabase
 *   Auth, sur un bouton (règle 11 : aucune URL calculée) ;
 * - sans bouton, aucun lien ni marqueur de gabarit (emails du site, règle 10) ;
 * - couleurs reprises des jetons de la piste A ; contrastes WCAG AA (4,5:1)
 *   en clair comme en sombre (public visé : grands-parents compris) ;
 * - mode sombre : les règles CSS appliquent bien EMAIL_DARK_COLORS (dont les
 *   contrastes sont vérifiés) et chaque texte ou fond clair en dépend ;
 * - aperçu masqué partout (Outlook compris), placé avant tout contenu ;
 * - rendu déterministe : même contenu, même HTML (aucune donnée variable) ;
 * - version texte équivalente au HTML, sans balise ni décor.
 */
import { contrastRatio, palette } from '@lueur/design-tokens';
import { describe, expect, it } from 'vitest';

import { EMAIL_LOGO_CID } from './email-logo';
import {
  EMAIL_DARK_COLORS,
  EMAIL_FOOTER,
  EMAIL_LIGHT_COLORS,
  EMAIL_SIGNATURE,
  escapeHtml,
  renderEmailHtml,
  renderEmailText,
  type EmailContent,
} from './email-layout';

/** Contenu exerçant chaque type de bloc. */
const CONTENT: EmailContent = {
  title: 'Titre <b>fort</b>',
  preheader: 'Aperçu & suite',
  blocks: [
    { kind: 'strip' },
    { kind: 'paragraph', text: 'Bonjour,' },
    { kind: 'paragraph', text: 'Un "texte" avec <script>alert(1)</script> & des chevrons.' },
    { kind: 'note', text: 'Petite note.' },
    { kind: 'callout', title: 'Ce n’est pas vous ?', text: 'Changez votre mot de passe.' },
    { kind: 'button', label: 'Continuer', href: '{{ .ConfirmationURL }}' },
  ],
};

describe('escapeHtml', () => {
  it('neutralise les caractères interprétables par le HTML', () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });
});

describe('renderEmailHtml', () => {
  const html = renderEmailHtml(CONTENT);

  it('échappe le titre, l’aperçu et les textes', () => {
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('Titre &lt;b&gt;fort&lt;/b&gt;');
    expect(html).toContain('Aperçu &amp; suite');
    expect(html).toContain('Un &quot;texte&quot; avec &lt;script&gt;');
  });

  it('ne charge aucune ressource distante et ne contient aucune image', () => {
    expect(html).not.toMatch(/<img\b|<link\b|<script\b|<iframe\b|<object\b|<video\b/i);
    expect(html).not.toMatch(/url\(|@import|@font-face|background-image/i);
    expect(html).not.toMatch(/https?:|\/\/[a-z]/i);
  });

  it('ne met qu’un seul lien : le marqueur de Supabase Auth, sur le bouton', () => {
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="{{ .ConfirmationURL }}"']);
    // Lien en clair sous le bouton, pour les messageries qui ne l'affichent pas.
    expect(html).toContain('copiez ce lien dans votre navigateur&nbsp;: {{ .ConfirmationURL }}');
  });

  it('déclare le mode sombre et prévoit ses couleurs', () => {
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).toContain(`.l-text{color:${EMAIL_DARK_COLORS.text} !important}`);
  });

  it('est un document complet en français, avec signature et pied de page', () => {
    expect(html).toMatch(/^<!DOCTYPE html>\n<html lang="fr">/);
    expect(html).toContain(EMAIL_SIGNATURE);
    expect(html).toContain(escapeHtml(EMAIL_FOOTER));
  });

  it('donne toujours le même HTML pour le même contenu (aucune donnée variable)', () => {
    expect(renderEmailHtml(CONTENT)).toBe(html);
  });

  it('masque l’aperçu, placé avant tout contenu visible', () => {
    // Act
    const hidden = /<body[^>]*>\n<div style="([^"]*)">([^<]*)<\/div>/.exec(html);

    // Assert : premier élément du corps, invisible partout (Outlook compris).
    expect(hidden?.[2]).toBe('Aperçu &amp; suite');
    expect(hidden?.[1]).toContain('display:none');
    expect(hidden?.[1]).toContain('mso-hide:all');
  });

  it('ne met aucun lien ni marqueur de gabarit quand le contenu n’a pas de bouton', () => {
    // Arrange : tous les blocs sauf le bouton (cas des emails du site).
    const withoutButton: EmailContent = {
      ...CONTENT,
      blocks: CONTENT.blocks.filter((block) => block.kind !== 'button'),
    };

    // Act
    const rendered = renderEmailHtml(withoutButton);

    // Assert
    expect(rendered).not.toMatch(/href|<a\b|\{\{|copiez ce lien/i);
    expect(renderEmailText(withoutButton)).not.toMatch(/\{\{|copiez ce lien/i);
  });
});

describe('renderEmailHtml : en-tête', () => {
  /**
   * Balises `<img>` d'un HTML.
   *
   * @param html - Document HTML.
   * @returns Les balises, dans l'ordre.
   */
  function imageTags(html: string): string[] {
    return html.match(/<img\b[^>]*>/gi) ?? [];
  }

  it('n’affiche par défaut que le nom « Lueur », sans aucune image', () => {
    // Act
    const html = renderEmailHtml(CONTENT);

    // Assert : identique au rendu `wordmark` explicite, et aucune source d'image.
    expect(html).toBe(renderEmailHtml(CONTENT, 'wordmark'));
    expect(imageTags(html)).toEqual([]);
    expect(html).not.toMatch(/src=|cid:/i);
    expect(html).toMatch(/>Lueur<\/td>/);
  });

  it('met avec `image` une seule image, dont la source est exactement le logo joint', () => {
    // Act
    const html = renderEmailHtml(CONTENT, 'image');

    // Assert : une balise, un seul `src`, valeur exacte ; décorative (`alt=""`).
    const images = imageTags(html);
    expect(images).toHaveLength(1);
    expect(html.match(/src=/gi)).toHaveLength(1);
    expect(images[0]).toContain(`src="cid:${EMAIL_LOGO_CID}"`);
    expect(images[0]).toContain('alt=""');
    expect(html).toMatch(/>Lueur<\/td>/);
  });

  it('ne charge rien de distant avec `image` : hors du logo joint, aucune source ni adresse', () => {
    // Act : HTML sans la seule balise d'image autorisée.
    const html = renderEmailHtml(CONTENT, 'image');
    const withoutLogo = html.replace(/<img\b[^>]*>/i, '');

    // Assert
    expect(withoutLogo).not.toMatch(/<img\b|src=|cid:|srcset|background=/i);
    expect(html).not.toMatch(/https?:|\/\/[a-z]|url\(|@import|@font-face|background-image/i);
    expect(html).not.toMatch(/<link\b|<script\b|<iframe\b|<object\b|<video\b/i);
  });

  it('ne change que l’en-tête entre `image` et `wordmark`', () => {
    // Act
    const withImage = renderEmailHtml(CONTENT, 'image');
    const withoutImage = renderEmailHtml(CONTENT);

    // Assert : retirer la cellule de l'icône redonne exactement le rendu sans image.
    expect(withImage.replace(/<td\b[^>]*><img\b[^>]*><\/td>\n/i, '')).toBe(withoutImage);
  });
});

describe('renderEmailHtml : mode sombre', () => {
  const html = renderEmailHtml(CONTENT);

  /** Règles de la media query sombre, par classe (`.l-x{a:b;c:d}`). */
  const darkRules = new Map(
    [
      ...(/@media \(prefers-color-scheme: dark\)\{(.*)\}$/m.exec(html)?.[1] ?? '').matchAll(
        /\.(l-[a-z]+)\{([^}]*)\}/g,
      ),
    ].map(([, className, declarations]) => [className ?? '', declarations ?? '']),
  );

  /**
   * Valeur d'une propriété dans une règle sombre, sans `!important`.
   *
   * @param className - Classe visée.
   * @param property - Propriété CSS.
   * @returns La valeur, ou `undefined`.
   */
  function darkValue(className: string, property: string): string | undefined {
    const declaration = (darkRules.get(className) ?? '')
      .split(';')
      .find((item) => item.startsWith(`${property}:`));
    return declaration?.slice(property.length + 1).replace(' !important', '');
  }

  /** Éléments du HTML (hors aperçu) avec leurs classes et leur style en ligne. */
  const elements = [...html.matchAll(/<([a-z0-9]+)\b([^>]*)>/g)].map(([, tag, attributes]) => ({
    tag,
    classes: (/class="([^"]*)"/.exec(attributes ?? '')?.[1] ?? '').split(' '),
    style: /style="([^"]*)"/.exec(attributes ?? '')?.[1] ?? '',
  }));

  it('applique aux rôles les couleurs de EMAIL_DARK_COLORS dont les contrastes sont vérifiés', () => {
    // Assert : chaque rôle visé par les tests de contraste a bien sa règle.
    expect(darkValue('l-page', 'background')).toBe(EMAIL_DARK_COLORS.page);
    expect(darkValue('l-card', 'background')).toBe(EMAIL_DARK_COLORS.card);
    expect(darkValue('l-card', 'border-color')).toBe(EMAIL_DARK_COLORS.border);
    expect(darkValue('l-text', 'color')).toBe(EMAIL_DARK_COLORS.text);
    expect(darkValue('l-muted', 'color')).toBe(EMAIL_DARK_COLORS.textMuted);
    expect(darkValue('l-callout', 'background')).toBe(EMAIL_DARK_COLORS.callout);
    expect(darkValue('l-callout', 'border-color')).toBe(EMAIL_DARK_COLORS.calloutEdge);
    expect(darkValue('l-cell', 'background')).toBe(EMAIL_DARK_COLORS.callout);
  });

  it('n’utilise en mode sombre que des teintes de EMAIL_DARK_COLORS (hors liseré rouge de la carte)', () => {
    // Arrange
    const block = /@media \(prefers-color-scheme: dark\)\{(.*)\}$/m.exec(html)?.[1] ?? '';
    const allowed = new Set<string>([
      ...Object.values(EMAIL_DARK_COLORS),
      // Liseré supérieur de la carte : le rouge sapin reste lisible sur fond sombre.
      EMAIL_LIGHT_COLORS.accent,
    ]);

    // Act
    const used = new Set(block.match(/#[0-9a-f]{3,8}\b/gi));

    // Assert : aucune teinte inconnue, et chaque teinte sombre sert.
    expect([...used].filter((color) => !allowed.has(color))).toEqual([]);
    for (const color of Object.values(EMAIL_DARK_COLORS)) {
      expect(used).toContain(color);
    }
  });

  it('marque chaque déclaration sombre !important pour l’emporter sur les styles en ligne', () => {
    for (const declarations of darkRules.values()) {
      for (const declaration of declarations.split(';')) {
        expect(declaration).toMatch(/ !important$/);
      }
    }
  });

  it('donne une classe du mode sombre à chaque texte en couleur claire', () => {
    // Arrange : couleurs de texte qui seraient illisibles sur fond sombre.
    const lightTextColors = [EMAIL_LIGHT_COLORS.text, EMAIL_LIGHT_COLORS.textMuted];

    // Act : éléments dont le style en ligne fixe l'une de ces couleurs.
    const colored = elements.filter((element) =>
      lightTextColors.some((color) =>
        new RegExp(`(?:^|;)color:${color}(?:;|$)`).test(element.style),
      ),
    );

    // Assert : chacun porte une classe dont la règle sombre change la couleur
    // (l'encadré : ses enfants portent `l-text`).
    expect(colored.length).toBeGreaterThan(0);
    for (const element of colored) {
      expect(
        element.classes.some((name) => ['l-text', 'l-muted', 'l-callout'].includes(name)),
      ).toBe(true);
    }
  });

  it('donne une classe du mode sombre à chaque fond clair qui porte du texte', () => {
    // Arrange : fonds clairs ; les cellules de la frise (`l-cell`) et toute
    // cellule de taille de police nulle sont un décor sans texte.
    const lightBackgrounds = [
      EMAIL_LIGHT_COLORS.page,
      EMAIL_LIGHT_COLORS.card,
      EMAIL_LIGHT_COLORS.callout,
    ];

    // Act
    const withLightBackground = elements.filter(
      (element) =>
        !element.classes.includes('l-cell') &&
        !element.style.includes('font-size:0') &&
        lightBackgrounds.some((color) => element.style.includes(`background:${color}`)),
    );

    // Assert
    expect(withLightBackground.length).toBeGreaterThan(0);
    for (const element of withLightBackground) {
      expect(element.classes.some((name) => darkRules.has(name))).toBe(true);
    }
  });

  it('prévoit une règle pour chaque classe utilisée dans le corps', () => {
    // Arrange : `l-pad` relève de la media query « téléphone », pas du mode sombre.
    const used = new Set(
      elements.flatMap((element) => element.classes).filter((name) => name.startsWith('l-')),
    );
    used.delete('l-pad');

    // Assert
    expect([...used].sort()).toEqual([...darkRules.keys()].sort());
    expect(html).toContain('@media (max-width:600px){.l-pad{');
  });
});

describe('renderEmailText', () => {
  it('reprend les phrases sans décor, puis la signature et le pied de page', () => {
    expect(renderEmailText(CONTENT)).toBe(
      [
        'Bonjour,',
        'Un "texte" avec <script>alert(1)</script> & des chevrons.',
        'Petite note.',
        'Ce n’est pas vous ? Changez votre mot de passe.',
        'Continuer :\n{{ .ConfirmationURL }}',
        EMAIL_SIGNATURE,
        `-- \n${EMAIL_FOOTER}`,
      ].join('\n\n'),
    );
  });

  it('ne met aucune balise, aucun style ni aucune entité HTML', () => {
    // Arrange : contenu sans caractère spécial (cas des emails réels).
    const plain: EmailContent = {
      title: 'Titre',
      preheader: 'Aperçu',
      blocks: [
        { kind: 'strip' },
        { kind: 'paragraph', text: 'Bonjour,' },
        { kind: 'callout', title: 'Ce n’est pas vous ?', text: 'Changez votre mot de passe.' },
        { kind: 'note', text: 'Petite note.' },
      ],
    };

    // Act
    const text = renderEmailText(plain);

    // Assert : ni décor (frise, classes, couleurs), ni balise, ni entité.
    expect(text).not.toMatch(/<[a-z!/]|&[a-z#0-9]+;|class=|style=|#[0-9a-f]{6}|✦/i);
    expect(text.startsWith('Bonjour,\n\n')).toBe(true);
  });
});

describe('couleurs des emails', () => {
  it('reprennent les jetons de la piste A en thème clair', () => {
    expect(EMAIL_LIGHT_COLORS).toMatchObject({
      page: palette.cream,
      card: palette.paper,
      text: palette.ink,
      accent: palette.fir,
    });
  });

  /** Couples texte / fond affichés, en clair puis en sombre. */
  const PAIRS: readonly [string, string, string][] = [
    ['clair : texte sur carte', EMAIL_LIGHT_COLORS.text, EMAIL_LIGHT_COLORS.card],
    ['clair : texte secondaire sur carte', EMAIL_LIGHT_COLORS.textMuted, EMAIL_LIGHT_COLORS.card],
    ['clair : texte secondaire sur page', EMAIL_LIGHT_COLORS.textMuted, EMAIL_LIGHT_COLORS.page],
    ['clair : texte sur encadré', EMAIL_LIGHT_COLORS.text, EMAIL_LIGHT_COLORS.callout],
    ['clair : bouton', EMAIL_LIGHT_COLORS.onAccent, EMAIL_LIGHT_COLORS.accent],
    // Nom « Lueur » de l'en-tête et pied de page : posés sur la page, hors carte.
    ['clair : texte sur page', EMAIL_LIGHT_COLORS.text, EMAIL_LIGHT_COLORS.page],
    ['sombre : texte sur page', EMAIL_DARK_COLORS.text, EMAIL_DARK_COLORS.page],
    ['sombre : texte sur carte', EMAIL_DARK_COLORS.text, EMAIL_DARK_COLORS.card],
    ['sombre : texte secondaire sur carte', EMAIL_DARK_COLORS.textMuted, EMAIL_DARK_COLORS.card],
    ['sombre : texte secondaire sur page', EMAIL_DARK_COLORS.textMuted, EMAIL_DARK_COLORS.page],
    ['sombre : texte sur encadré', EMAIL_DARK_COLORS.text, EMAIL_DARK_COLORS.callout],
  ];

  it.each(PAIRS)('atteignent 4,5:1 au moins (%s)', (_label, foreground, background) => {
    expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5);
  });
});
