/**
 * Tests des jetons de design.
 *
 * Règles protégées :
 * - accessibilité : chaque couple texte / fond utilisé atteint 4,5:1 (WCAG AA) ;
 * - cohérence : `theme.css` (Tailwind) reprend exactement `tokens.ts`, sans
 *   couleur ni police en plus ou en moins ;
 * - palette : teintes au format `#RRGGBB`, couleurs imposées par les specs
 *   (section 10) présentes, rôles qui pointent tous sur la palette ;
 * - lisibilité : texte de base à 18 px, polices locales (aucun Google Fonts) ;
 * - mouvement (ADR 0042) : `theme.css` reprend les durées et courbes de
 *   `motion`, une sortie reste plus brève qu'une entrée et rien ne dépasse
 *   une demi-seconde.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { contrastRatio, relativeLuminance } from './contrast';
import { baseFontSize, colors, fonts, motion, palette, radii, type ColorRole } from './tokens';

/**
 * Couples (texte, fond) réellement utilisés par l'interface. Toute nouvelle
 * combinaison d'un rôle de texte et d'un rôle de fond dans un composant ou
 * dans `globals.css` doit être ajoutée ici, sans quoi son contraste n'est
 * vérifié par rien.
 */
const TEXT_PAIRS: readonly (readonly [ColorRole, ColorRole])[] = [
  ['text', 'background'],
  ['text', 'surface'],
  ['text', 'surfaceMuted'],
  ['textMuted', 'background'],
  ['textMuted', 'surface'],
  // Titres h1 et h3 (globals.css) : rouge sapin sur crème et papier.
  ['accent', 'background'],
  ['accent', 'surface'],
  ['onAccent', 'accent'],
  ['onAccent', 'accentHover'],
  ['link', 'background'],
  ['link', 'surface'],
  ['linkHover', 'background'],
  ['danger', 'background'],
  ['danger', 'surface'],
  ['success', 'background'],
];

/** Nom CSS d'un rôle : `textMuted` → `text-muted`. */
const cssName = (role: string): string => role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Contenu du thème Tailwind, lu comme texte : le test vérifie le fichier
 * réellement importé par le web, sans dépendre de Tailwind pour le compiler.
 */
const themeCss = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

/**
 * Lit une variable déclarée dans `theme.css`.
 *
 * @param name - Nom sans les deux tirets.
 * @returns La valeur, ou `undefined`.
 */
function themeValue(name: string): string | undefined {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(themeCss)?.[1]?.trim();
}

/** Couleurs d'identité des calendriers (ADR 0048). */
const CALENDAR_ROLES = ['calendar1', 'calendar2', 'calendar3', 'calendar4'] as const;

/** Fonds sur lesquels une marque de calendrier est dessinée. */
const CALENDAR_BACKGROUNDS = ['background', 'surface', 'surfaceMuted'] as const;

describe('contraste', () => {
  it.each(TEXT_PAIRS)('%s sur %s atteint 4,5:1', (foreground, background) => {
    expect(contrastRatio(colors[foreground], colors[background])).toBeGreaterThanOrEqual(4.5);
  });

  // Marques de calendrier : éléments graphiques (3:1 exigés), tenus à 4,5:1
  // pour rester nettes sur tous les fonds, même en petit (ADR 0048).
  it.each(CALENDAR_ROLES.flatMap((role) => CALENDAR_BACKGROUNDS.map((bg) => [role, bg] as const)))(
    'la couleur de calendrier %s sur %s atteint 4,5:1',
    (role, background) => {
      expect(contrastRatio(colors[role], colors[background])).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('réserve les couleurs de l’app : aucune couleur de calendrier n’est celle d’un autre rôle', () => {
    const calendarColors = CALENDAR_ROLES.map((role) => colors[role]);
    const appColors = new Set(
      Object.entries(colors)
        .filter(([role]) => !(CALENDAR_ROLES as readonly string[]).includes(role))
        .map(([, value]) => value),
    );
    expect(calendarColors.filter((value) => appColors.has(value))).toEqual([]);
    expect(new Set(calendarColors).size).toBe(CALENDAR_ROLES.length);
  });

  it('calcule les valeurs de référence du W3C', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBe(1);
    expect(relativeLuminance('#000000')).toBe(0);
  });

  it('refuse une couleur mal formée', () => {
    expect(() => relativeLuminance('red')).toThrow('#RRGGBB');
  });
});

describe('theme.css', () => {
  it('déclare chaque rôle de couleur avec la même valeur', () => {
    for (const [role, value] of Object.entries(colors)) {
      expect(themeValue(`color-${cssName(role)}`), role).toBe(value.toLowerCase());
    }
  });

  it('ne déclare aucune couleur absente des jetons', () => {
    const declared = [...themeCss.matchAll(/--color-([a-z0-9-]+):\s*#/g)].map((m) => m[1]);
    expect(declared.sort()).toEqual(Object.keys(colors).map(cssName).sort());
  });

  it('retire la palette par défaut de Tailwind', () => {
    expect(themeCss).toContain('--color-*: initial;');
  });

  it('déclare les mêmes polices et arrondis', () => {
    expect(themeValue('font-display')).toBe(fonts.display);
    expect(themeValue('font-body')).toBe(fonts.body);
    expect(themeValue('font-mono')).toBe(fonts.mono);
    expect(themeValue('radius-sm')).toBe(radii.sm);
    expect(themeValue('radius-md')).toBe(radii.md);
  });

  it('déclare les mêmes durées et courbes de mouvement (ADR 0042)', () => {
    expect(themeValue('duration-fast')).toBe(`${String(motion.durationsMs.fast)}ms`);
    expect(themeValue('duration-base')).toBe(`${String(motion.durationsMs.base)}ms`);
    expect(themeValue('duration-slow')).toBe(`${String(motion.durationsMs.slow)}ms`);
    expect(themeValue('ease-out')).toBe(motion.easings.out);
    expect(themeValue('ease-in')).toBe(motion.easings.in);
    expect(themeValue('ease-in-out')).toBe(motion.easings.inOut);
  });

  it('garde la sortie plus brève que l’entrée, et tout sous une demi-seconde', () => {
    const { fast, base, slow } = motion.durationsMs;
    expect(fast).toBeLessThan(base);
    expect(base).toBeLessThan(slow);
    expect(slow).toBeLessThanOrEqual(500);
  });
});

describe('palette', () => {
  it.each(Object.entries(palette))('la teinte %s est au format #RRGGBB', (_name, value) => {
    expect(value).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('reprend les couleurs imposées par les specs (piste A)', () => {
    // Specs, section 10 : crème, kraft, rouge sapin et vert.
    expect(palette.cream).toBe('#F6EFE3');
    expect(palette.kraft).toBe('#C9A27E');
    expect(palette.fir).toBe('#9E2A2B');
    expect(palette.forest).toBe('#2F5D50');
  });

  it('ne contient aucune teinte en double', () => {
    const values = Object.values(palette);
    expect(new Set(values).size).toBe(values.length);
  });

  it.each(Object.entries(colors))(
    'le rôle %s pointe sur une teinte de la palette',
    (_role, value) => {
      // Une valeur écrite en dur dans `colors` échapperait aux vérifications de
      // la palette : chaque rôle doit en reprendre une teinte.
      expect(Object.values(palette)).toContain(value);
    },
  );

  it('n’utilise jamais le kraft (contraste insuffisant) comme couleur de texte', () => {
    const textRoles = new Set(TEXT_PAIRS.map(([foreground]) => foreground));
    for (const role of textRoles) {
      expect(colors[role], role).not.toBe(palette.kraft);
    }
  });
});

describe('typographie', () => {
  it('fixe la taille de base à 18 px (1,125 rem)', () => {
    expect(baseFontSize).toBe('1.125rem');
    expect(Number.parseFloat(baseFontSize) * 16).toBe(18);
  });

  it('nomme les polices variables servies par Fontsource, avec un repli générique', () => {
    expect(fonts.display.startsWith("'Fraunces Variable'")).toBe(true);
    expect(fonts.body.startsWith("'Nunito Variable'")).toBe(true);
    expect(fonts.display.endsWith('serif')).toBe(true);
    expect(fonts.body.endsWith('sans-serif')).toBe(true);
    expect(fonts.mono.endsWith('monospace')).toBe(true);
  });

  it('ne référence aucun hébergeur de polices tiers dans le thème', () => {
    // CSP `font-src 'self'` : une `@import url(...)` vers Google Fonts serait
    // bloquée en production et renseignerait un tiers sur les visiteurs.
    expect(themeCss).not.toMatch(/googleapis|gstatic|@import\s+url|https?:\/\//);
  });
});
