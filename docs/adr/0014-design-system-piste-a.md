# 0014. Design system : piste A, jetons partagés et Tailwind 4

- Statut : accepté (piste choisie par Thibaut le 2026-11-30 ; mise en œuvre décidée en autonomie,
  options recommandées)
- Date : 2026-11-30

## Contexte

Les specs (section 10) proposent trois pistes de design et prévoient un design system partagé
(`packages/design-tokens`, Tailwind sur le web, NativeWind sur mobile). Jusqu'ici, l'interface
était volontairement provisoire (décision du 2026-11-29). L'étape 5 est la première vraie interface
produit (création de calendrier, envoi de photos) : le design system se met en place maintenant
(PR 5a), avant elle.

Maquettes comparées le 2026-11-30 : A « Chaleureux et nostalgique », B « Minimal et premium »,
C « Ludique et festif », et une piste hybride (base B, thèmes A et C par calendrier).

## Décision

- **Piste A pour toute l'application** (choix de Thibaut, l'hybride n'est pas retenu) : crème
  `#F6EFE3`, kraft `#C9A27E`, rouge sapin `#9E2A2B`, vert `#2F5D50` ; titres en Fraunces, texte en
  Nunito ; cases en carton, petite porte fermée, ouverture en Polaroid (étapes suivantes).
- **`packages/design-tokens`**, source unique : `palette` (teintes) et `colors` (rôles : fond,
  texte, accent, lien, danger…), polices, taille de base, arrondis, en TypeScript pour le mobile
  (NativeWind, étape 10), et `theme.css` (thème Tailwind 4) pour le web. Les composants n'utilisent
  que les **rôles**.
- **Tests des jetons** : chaque couple texte / fond utilisé atteint **4,5:1** (WCAG AA), et
  `theme.css` reprend exactement `tokens.ts` (aucune couleur en plus ni en moins). La palette par
  défaut de Tailwind est retirée (`--color-*: initial`).
- Couleurs ajoutées aux quatre des specs, toutes dans la même famille : papier `#FBF7F0`, carton
  `#E8DCC6`, kraft foncé `#76573A` (texte secondaire : le kraft des specs n'a que 2:1 sur le
  crème), encre `#3B2A1E` (texte), survols foncés du rouge et du vert. Le kraft des specs ne sert
  qu'aux bordures et décors.
- **Lisibilité pour les seniors** : texte de base à 18 px (`font-size: 112.5%`), tailles
  relatives (le zoom s'applique), focus visible vert.
- **Tailwind 4** par PostCSS (`@tailwindcss/postcss`) : feuille de style statique servie par le
  site, compatible avec la CSP de production (`style-src 'self' 'nonce-…'`, aucun style en ligne).
- **Polices auto-hébergées** par les paquets Fontsource (variables, licence OFL) importés dans la
  mise en page : Next.js copie les fichiers dans son build. Aucune requête vers Google Fonts : rien
  ne renseigne un tiers sur les visiteurs, et la CSP `font-src 'self'` reste inchangée.
- **Pages existantes** : les classes historiques (`auth-page`, `auth-form`…) sont gardées et
  restylées avec les jetons ; les tests e2e n'ont pas à changer. Les nouveaux composants utilisent
  directement les classes Tailwind.
- **Thème clair seulement** pour la bêta : un univers de papier et de carton ; un thème sombre
  viendra, si besoin, comme un second jeu de jetons.

## Alternatives écartées

- **Piste B, C ou hybride** : choix de Thibaut (A, la plus émotionnelle et la plus lisible pour un
  public familial).
- **`next/font/google`** : télécharge les polices chez Google à chaque build (dépendance réseau du
  build et de la CI) ; les paquets Fontsource sont figés dans le lockfile.
- **Lien vers Google Fonts** : requête vers un tiers à chaque visite (vie privée) et CSP élargie.
- **CSS-in-JS** : styles injectés à l'exécution, en conflit avec la CSP sans `unsafe-inline`.
- **Garder des valeurs en dur dans `globals.css`** : divergence garantie avec le mobile.

## Conséquences

- Quatre dépendances ajoutées à `apps/web` (justifiées dans la PR, règle 9) :
  `tailwindcss` et `@tailwindcss/postcss` (outils de build), `@fontsource-variable/fraunces` et
  `@fontsource-variable/nunito` (fichiers de polices, sans code exécuté).
- Le mode sombre du système n'est plus suivi (il l'était par l'interface provisoire).
- Le mobile reprendra `@lueur/design-tokens` avec NativeWind à l'étape 10.
- Les animations de la piste A (porte qui s'ouvre, Polaroid, son de papier) arrivent avec les
  écrans du calendrier (étapes 5 et 7) et respectent `prefers-reduced-motion`.
