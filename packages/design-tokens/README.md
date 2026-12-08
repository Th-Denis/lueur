# @lueur/design-tokens

Jetons de design de Lueur : couleurs, polices, taille de texte de base, arrondis et mouvement
(durées et courbes des transitions) de la piste A « Chaleureux et nostalgique » (specs,
section 10). Source unique, partagée par le web (Tailwind 4) et, à l'étape 10, par le mobile
(NativeWind). Décisions : [ADR 0014](../../docs/adr/0014-design-system-piste-a.md) ; jetons de
mouvement : [ADR 0042](../../docs/adr/0042-transitions-visionneuse.md).

## Points d'entrée

| Import                           | Contenu                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `@lueur/design-tokens`           | `palette`, `colors`, `fonts`, `baseFontSize`, `radii`, `motion`, type `ColorRole`, contraste |
| `@lueur/design-tokens/theme.css` | Thème Tailwind 4 (`@theme`) : mêmes valeurs, sous forme de variables CSS et de classes       |

Comme les autres paquets du monorepo, il est consommé en TypeScript source, sans étape de build
(`transpilePackages` de `apps/web/next.config.ts`).

## Rôles de couleur et palette

Deux niveaux, dans `src/tokens.ts` :

- **`palette`** : les teintes, nommées d'après ce qu'elles évoquent (`cream`, `kraft`, `fir`,
  `forest`…). Les quatre couleurs des specs y sont, avec quelques teintes de la même famille
  (papier, carton, kraft foncé, encre, survols foncés).
- **`colors`** : le **rôle** de chaque teinte dans l'interface (`background`, `surface`, `text`,
  `textMuted`, `accent`, `link`, `focus`, `danger`…). Chaque rôle pointe sur une teinte de la
  palette, jamais sur une valeur en dur.

Les composants n'utilisent **que les rôles** (`bg-surface`, `text-text-muted`,
`var(--color-accent)`), jamais les teintes : changer une teinte, ou la réaffecter à un autre rôle,
ne touche aucun composant. La palette par défaut de Tailwind est retirée (`--color-*: initial`) :
une classe comme `bg-blue-500` ne produit rien.

Le kraft des specs (`#C9A27E`) n'a qu'un contraste d'environ 2:1 sur le crème : il ne sert qu'aux
bordures et décors ; le texte secondaire utilise le kraft foncé (`textMuted`).

## Mouvement

`motion`, dans `src/tokens.ts` (ADR 0042) :

| Jeton                     | Variable CSS      | Valeur                           | Usage                                           |
| ------------------------- | ----------------- | -------------------------------- | ----------------------------------------------- |
| `motion.durationsMs.fast` | `--duration-fast` | 160 ms                           | Sorties, fermetures, fondus du mouvement réduit |
| `motion.durationsMs.base` | `--duration-base` | 260 ms                           | Entrées, glissements d'une étape à l'autre      |
| `motion.durationsMs.slow` | `--duration-slow` | 420 ms                           | Pivot de la porte, porte → Polaroid             |
| `motion.easings.out`      | `--ease-out`      | `cubic-bezier(0.2, 0.8, 0.2, 1)` | Ce qui arrive (décélération)                    |
| `motion.easings.in`       | `--ease-in`       | `cubic-bezier(0.4, 0, 1, 1)`     | Ce qui part (accélération)                      |
| `motion.easings.inOut`    | `--ease-in-out`   | `cubic-bezier(0.4, 0, 0.2, 1)`   | Mouvement complet (pivot, respiration)          |

Règles : une sortie est plus brève qu'une entrée, et rien ne dépasse une demi-seconde (vérifié par
les tests). Les durées sont des nombres (millisecondes) parce que le code attend parfois la fin d'une
animation CSS : `DOOR_OPENING_MS` (`apps/web/.../slot-door.tsx`) lit `motion.durationsMs.slow`, la
même valeur que `--duration-slow`. Les trois courbes **remplacent** volontairement celles de
Tailwind (`ease-out`, `ease-in`, `ease-in-out`). Toute animation doit prévoir sa variante
`prefers-reduced-motion: reduce` (fondu bref, sans déplacement).

## Ce que les tests garantissent

`src/tokens.test.ts` (`pnpm --filter @lueur/design-tokens test`) :

- chaque couple texte / fond utilisé (liste `TEXT_PAIRS`) atteint **4,5:1** (WCAG AA), calculé
  par `src/contrast.ts` selon la formule du W3C ;
- `theme.css` déclare exactement les rôles de `colors`, avec les mêmes valeurs, et les mêmes
  polices, arrondis, durées et courbes : aucune couleur en plus ni en moins ;
- les durées de `motion` restent croissantes (`fast` < `base` < `slow`) et sous 500 ms ;
- la palette contient les couleurs des specs, au format `#RRGGBB`, sans doublon, et chaque rôle y
  pointe ;
- la taille de base vaut 18 px et le thème ne référence aucun hébergeur de polices tiers.

## Ajouter ou modifier un jeton

1. **`src/tokens.ts`** : ajouter la teinte dans `palette` si elle est nouvelle, puis le rôle dans
   `colors` (avec sa JSDoc : à quoi il sert).
2. **`src/theme.css`** : déclarer la variable correspondante dans `@theme`. Le nom CSS est le nom
   du rôle en kebab-case (`surfaceMuted` → `--color-surface-muted`), la valeur en minuscules.
3. **`src/tokens.test.ts`** : ajouter à `TEXT_PAIRS` chaque nouveau couple texte / fond que
   l'interface utilisera. Sans cela, son contraste n'est vérifié par rien.
4. `pnpm --filter @lueur/design-tokens test` : un oubli à l'étape 2 ou un contraste insuffisant
   fait échouer le test, donc la CI.

La taille de texte de base (`baseFontSize`) n'est pas dans `theme.css` : le web l'applique par
`font-size: 112.5%` sur `:root` dans `apps/web/src/app/globals.css`. Les deux valeurs se changent
ensemble.

Une nouvelle couleur hors de la famille de la piste A, ou un second thème (sombre, par exemple),
est une décision structurante : nouvel ADR.

## Usage sur le web (Tailwind 4)

Chaîne de compilation : `apps/web/postcss.config.mjs` active `@tailwindcss/postcss` ;
`apps/web/src/app/globals.css` importe `tailwindcss` puis `@lueur/design-tokens/theme.css`. Next.js
produit une feuille de style statique servie par le site : aucun style en ligne, compatible avec
la CSP de production (`style-src 'self' 'nonce-…'`).

```tsx
// Classes générées à partir du thème
<section className="bg-surface border border-border rounded-md text-text">
  <h2 className="font-display text-link">Mes calendriers</h2>
  <p className="text-text-muted">Aucun calendrier pour l'instant.</p>
</section>
```

```css
/* Dans une feuille de style : les mêmes jetons en variables CSS */
.ma-carte {
  background: var(--color-surface);
  border-radius: var(--radius-md);
}
```

Les polices (Fraunces pour les titres, Nunito pour le texte) sont auto-hébergées par les paquets
Fontsource, importés dans `apps/web/src/app/layout.tsx` : les fichiers sont servis par le site,
aucune requête vers Google Fonts (CSP `font-src 'self'`).

## Usage sur le mobile (prévu, étape 10)

Le mobile importera `@lueur/design-tokens` depuis TypeScript et passera `colors`, `fonts` et
`radii` à la configuration de NativeWind. Les polices y seront embarquées dans l'application. Ce
paquet ne dépend d'aucune API propre à une plateforme pour rester utilisable des deux côtés.

## Organisation

| Fichier              | Rôle                                                                    |
| -------------------- | ----------------------------------------------------------------------- |
| `src/index.ts`       | Exports publics                                                         |
| `src/tokens.ts`      | Palette, rôles de couleur, polices, taille de base, arrondis, mouvement |
| `src/theme.css`      | Thème Tailwind 4, copie exacte des jetons                               |
| `src/contrast.ts`    | Luminance relative et rapport de contraste WCAG 2.x                     |
| `src/tokens.test.ts` | Contrastes, cohérence avec `theme.css`, palette, typographie, mouvement |
