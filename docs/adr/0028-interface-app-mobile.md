# 0028. Interface « application mobile » : navigation, boutons-icônes, logo

- Statut : accepté (demande de Thibaut du 2026-12-01 ; maquettes validées le même jour, détails
  décidés par Claude). D6 modifiée par l'ADR 0029 (service worker).
- Date : 2026-12-01

## Contexte

Avant l'alpha, Thibaut demande une passe d'ergonomie « dans l'idée d'une app mobile, avec boutons
icônes ». Un audit par captures (49 écrans à 375 × 812, spec `e2e/ux-audit.spec.ts`, lancée
seulement avec `LUEUR_UX_AUDIT_DIR`) relève :

- aucune navigation persistante (une page « Mon espace » faite de liens, des « Retour à… » en bas
  de page) ;
- des pages en carte bordée collée aux bords de l'écran, des titres de 40 px sur deux lignes ;
- presque tous les boutons rouges et pleins, de même poids (valider, refuser, annuler, supprimer) ;
- des formulaires (création, invitation, renommage) avant le contenu principal ; sur la page d'un
  calendrier, la grille n'arrive qu'après un écran et demi ;
- une visionneuse et une feuille d'édition peu « app » (bouton « Fermer » texte, pas de plein
  écran, textes répétés).

## Décision

### D1. Navigation persistante, selon la largeur

- Pages connectées regroupées dans le groupe de routes `app/(app)/` (adresses inchangées), dont le
  layout affiche la navigation. Les pages d'accès (connexion, inscription, bienvenue, mot de passe)
  restent sans navigation.
- **Moins de 768 px** : barre d'onglets fixe en bas — Reçus, Mes calendriers, Contacts, Réglages —
  icône et nom, zone de toucher ≥ 48 px, marge de sécurité de l'encoche (`env(safe-area-inset-bottom)`).
- **768 px et plus** (choix de Thibaut) : barre fixe **en haut** — logo à gauche, les trois
  rubriques au centre, l'engrenage des réglages à droite.
- « Réglages » mène à `/espace`, qui devient la page du compte : pseudo, rappel de la phrase,
  rubriques (Notifications, Sécurité, Appareils), appareil partagé et déconnexion. La phrase de
  récupération reste atteinte par son bandeau de rappel (ADR 0027), seul cas où elle est à noter.
  Pourquoi garder `/espace` : c'est la page d'arrivée de tous les parcours d'authentification
  (liens d'email, liste blanche `next`, gardes testées en e2e) ; la changer toucherait du code de
  sécurité sans gain pour l'utilisateur. L'application installée s'ouvre, elle, sur `/recus`.

### D2. En-têtes compacts et boutons-icônes

- En-tête de page : retour (chevron) à gauche, titre sur une ligne (1,5 rem), actions en icônes à
  droite. Les « Retour à… » en bas de page disparaissent.
- Icônes **faites maison** en SVG (`src/ui/icons.tsx`, trait de 2 px, `currentColor`,
  `aria-hidden`) : aucune nouvelle dépendance. Chaque bouton-icône porte un `aria-label` et une
  info-bulle (`title`) visible au survol sur PC.

### D3. Hiérarchie des boutons

- Un seul bouton principal plein (rouge sapin) par écran ; les autres en contour (`secondary`), en
  texte (`ghost`) ou en rouge discret pour les actions destructrices (`danger`).
- Les pertes de données ou d'accès se font en deux temps : suppression d'un calendrier, retrait
  d'une photo, d'un contact, et désormais d'un destinataire (la corbeille est petite, facile à
  toucher par erreur). Les actions de sécurité « Déconnecter tous mes appareils » et « Retirer la
  validation en deux étapes » restent en un clic, comme avant : elles n'effacent aucune donnée et
  la seconde exige déjà une connexion récente.
- Les classes sont posées dans `globals.css` (`@layer components`), sans nouveau composant de
  bibliothèque.

### D4. Contenu d'abord

- Listes de contacts et de calendriers avant les formulaires. La création d'un calendrier se replie
  derrière « + Nouveau calendrier » (ouverte d'office sans aucun calendrier) ; le formulaire
  d'invitation reste ouvert, mais après les invitations reçues et la liste des contacts.
- Page d'un calendrier : en-tête (crayon pour renommer, menu « ⋮ » pour supprimer), destinataires
  en pastilles avec bouclier « vérifié », puis la grille. Sur PC (≥ 1024 px), deux colonnes : la
  grille et le panneau des destinataires ; l'édition d'un jour s'ouvre en panneau latéral (la même
  feuille, posée à droite) au lieu de monter du bas.

### D5. Visionneuse et feuilles

- Visionneuse plein écran sur un **fond brun très sombre et chaud** (choix de Thibaut), dérivé de
  l'encre de la palette ; croix pour fermer, flèches et balayage, points de pagination ; titre et
  pseudo rappelés en haut.
- La carte intercalaire (« titre · pseudo — N photos », « Ouvrir » / « Passer ») n'apparaît que si
  **plusieurs calendriers** ont des photos ce jour-là ; sinon les photos s'ouvrent directement
  (demande de Thibaut).
- Feuilles du bas avec poignée et croix ; un seul texte d'aide par feuille, pas un par photo.

### D6. Logo et installation sur l'écran d'accueil

- Logo « porte entrouverte » (piste A, choix de Thibaut) : une porte de calendrier crème,
  entrouverte sur un fond rouge sapin, d'où filtre une lueur. SVG maison, décliné en favicon,
  icônes d'application et logo de la barre du haut. Les PNG sont tirés de `app/icon.svg` par
  `apps/web/scripts/generate-app-icons.mjs` (Chromium de Playwright, aucune dépendance ajoutée).
- Manifeste d'application web (`app/manifest.ts`) : `display: standalone`, ouverture sur `/recus`,
  couleurs de la palette. Aucun service worker : pas de cache hors ligne de pages ni de données (le
  service worker des notifications push reste le seul, inchangé). La CSP autorise déjà
  `manifest-src 'self'`.
- _Modifié par l'ADR 0029 (2026-12-01)_ : `/sw.js` est désormais enregistré sur toutes les pages
  et reçoit un écouteur `fetch` limité aux navigations, toujours sans aucun cache, pour proposer
  l'installation (`beforeinstallprompt`) et servir une page « Pas de connexion » embarquée.

## Alternatives écartées

- **Colonne de navigation à gauche sur PC** (première proposition) : écartée par Thibaut, une
  barre en haut prend moins de place pour trois rubriques et laisse toute la largeur à la grille.
- **Bibliothèque d'icônes** (Lucide, Heroicons…) : une vingtaine de pictogrammes suffisent ; une
  dépendance de plus à justifier et à surveiller (règle 9) pour peu de gain.
- **Déplacer l'arrivée des parcours d'authentification de `/espace` vers `/recus`** : aurait
  touché la liste blanche `next`, les liens d'email et des dizaines d'assertions e2e de sécurité,
  sans bénéfice visible ; l'application installée s'ouvre déjà sur `/recus`.
- **Service worker pour un fonctionnement hors ligne** : aurait mis en cache des pages d'un compte
  sur l'appareil ; inutile pour l'alpha et contraire à la prudence sur les données locales.
  _Modifié par l'ADR 0029_ : le cache reste écarté, mais un écouteur `fetch` limité aux
  navigations, sans cache, sert désormais une page hors ligne embarquée.
- **Visionneuse sur fond crème** : la photo y ressort moins et l'écran éblouit le soir ; fond brun
  sombre retenu par Thibaut.

## Conséquences

- Les adresses ne changent pas ; les e2e qui cherchaient des liens de « Mon espace » ou des
  boutons texte sont adaptés, sans retirer d'assertion de sécurité.
- Les miniatures dans les cases des **calendriers reçus** ne sont pas incluses : il faudrait
  télécharger et déchiffrer chaque photo ouverte du mois par la fonction de révélation (budget de
  téléchargement, limites de débit). Les cases ouvertes sont mises en valeur sans photo ; les
  miniatures feront l'objet d'une décision à part.
- Hors périmètre, pour une passe suivante : interrupteurs et enregistrement automatique des
  notifications, bouton « copier » des codes de secours et lien `otpauth://`, empreintes de
  sécurité en grille, écrans de clés.
- Aucune modification de `packages/crypto`, de la base, des politiques RLS ni des en-têtes de
  sécurité.
