# 0042. Transitions douces de la visionneuse

- Statut : accepté (plan et démo validés par Thibaut le 2026-12-08, options A et B comprises)
- Date : 2026-12-08

## Contexte

La visionneuse d'un jour (`/recus`, ADR 0026) et l'ouverture d'une case (ADR 0019) donnaient une
impression saccadée sur téléphone :

- **d'une étape à l'autre** (photo, intercalaire ; flèches, clavier, balayage), l'échange était
  instantané ; le Polaroid (environ 26 rem) laissait place à la porte (16 rem) : la mise en page sautait ;
- **revenir sur une photo déjà affichée** imposait de toucher de nouveau sa porte, puis la
  retéléchargeait et la redéchiffrait (l'URL `blob:` était révoquée à chaque changement d'étape) ;
- **à l'ouverture d'une case**, la porte pivotait 0,7 s puis disparaissait, et le Polaroid apparaissait
  ailleurs avec sa propre animation, alors que son `<img>` n'était **pas encore décodée et sans
  dimensions** : l'animation partait sur un cadre vide, puis la hauteur sautait ;
- la visionneuse (`<dialog>`) s'ouvrait et se fermait d'un coup ; le balayage ne suivait pas le doigt.

Contraintes : ne jamais précharger ni afficher une photo non révélée (règle 3) ; jamais d'URL signée
dans les logs (règle 11) ; l'animation d'ouverture ne révèle rien avant la réponse du serveur ; une
image est déchiffrée et décodée avant d'être animée ; `prefers-reduced-motion` respecté ; dépendances
justifiées (règle 9), solutions natives préférées.

## Décision

### D1. Jetons de mouvement

`@lueur/design-tokens` gagne `motion` : durées 160 / 260 / 420 ms (`--duration-fast`, `-base`,
`-slow`) et trois courbes (`--ease-out` cubic-bezier(0.2, 0.8, 0.2, 1), `--ease-in`
cubic-bezier(0.4, 0, 1, 1), `--ease-in-out` cubic-bezier(0.4, 0, 0.2, 1)), qui remplacent celles de
Tailwind. Une sortie est plus brève que l'entrée ; rien ne dépasse une demi-seconde.
`DOOR_OPENING_MS` lit `motion.durationsMs.slow` : la durée CSS du pivot et le délai JS ne peuvent plus
diverger (le pivot passe de 700 à 420 ms).

### D2. Outils natifs, aucune dépendance

- **View Transitions API**, par `<ViewTransition>` et `addTransitionType` de React 19.3 (stables) :
  changements d'étape et transformation porte → Polaroid ;
- **CSS `@starting-style`** : ouverture de la visionneuse ;
- **Pointer events** (déjà utilisés) : suivi du doigt.

Une bibliothèque d'animation (Motion, React Spring) a été écartée : la plateforme suffit, et chaque
dépendance est une surface d'attaque de plus (règle 9). Sans View Transitions (ancien navigateur), les
changements restent instantanés et le Polaroid garde son apparition d'origine (`@supports`).

### D3. Les transitions

| Moment                               | Effet                                                                             | Durée, courbe                         |
| ------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------- |
| Case touchée → visionneuse           | grandit depuis le centre de la case (0,9 → 1) et fondu, fond compris              | 260 ms, `ease-out`                    |
| Fermeture (croix, Échap, « Passer ») | fondu et léger recul (1 → 0,96), puis `close()`                                   | 160 ms, `ease-in`                     |
| Étape suivante / précédente          | la sortante glisse de 1,75 rem et s'efface, l'arrivante entre du côté opposé      | 160 ms `ease-in` / 260 ms `ease-out`  |
| Balayage en cours                    | l'étape suit le doigt (60 %, bornée à 120 px, résistance au quart aux extrémités) | —                                     |
| Téléchargement et déchiffrement      | la porte « respire » (échelle 0,97, légère pénombre), **sans rien montrer**       | 1,2 s en boucle, `ease-in-out`        |
| Première ouverture                   | pivot de la porte, puis le cadre de la porte devient le Polaroid                  | 420 ms, `ease-in-out` puis `ease-out` |
| Point de progression                 | le point courant s'allonge                                                        | 260 ms, `ease-out`                    |

Les classes (`viewer-step-*`, `viewer-media-morph`) sont posées par `<ViewTransition>` selon le type
de transition (`viewer-next`, `viewer-previous`, `viewer-media-shown`), définis dans
`received-month/viewer-motion.ts` ; leur CSS est dans `globals.css`.

### D4. Décodage avant animation

`SlotDoor` appelle `decodeImage` (`HTMLImageElement.decode()`) sur l'URL `blob:` déchiffrée **avant**
le pivot et avant `onShow`. Les dimensions lues sont posées sur l'`<img>` (`width`, `height`) : sa place
est réservée. Une vidéo n'est pas décodée ici (son lecteur affiche sa première image). Un échec de
décodage n'est pas une erreur : l'image s'affiche comme avant, sans dimensions réservées.

### D5. Option A : une case déjà vue s'ouvre seule

Dans la visionneuse, une case **déjà vue** (état en base ou visite en cours, ADR 0038) s'ouvre seule à
l'arrivée sur son étape (`SlotDoor`, `autoOpen`), par **le même parcours qu'un toucher** : route de
révélation (heure du serveur, fuseau effectif, URL signée de 60 s), vérification de la signature du
propriétaire, déchiffrement local. Sa miniature n'est alors pas chargée (un téléchargement de moins).
Une case jamais vue attend toujours le geste « Ouvrir » (moment de découverte, ADR 0019) ; une case
fermée ne déclenche jamais aucun appel. Aucune photo voisine n'est préchargée.

Deux garde-fous, issus de la relecture de sécurité (`slot-auto-open.ts`, testé seul) :

- seule une porte sur laquelle **personne n'a encore agi** s'ouvre seule : une case que l'on vient
  d'ouvrir à la main n'est pas retéléchargée (N1) ;
- l'ouverture attend **300 ms de présence** sur l'étape (`AUTO_OPEN_DELAY_MS`) : un balayage rapide sur
  plusieurs cases déjà vues ne lance pas une révélation par case traversée (N2).

### D6. Option B : mémoire des médias de la visionneuse

Les médias déchiffrés pendant une ouverture de la visionneuse restent en mémoire
(`received-month/media-cache.ts`) : revenir sur une photo l'affiche aussitôt, sans nouveau
téléchargement. Garde-fous :

- mémoire **bornée** (`MAX_CACHED_MEDIA` = 8, ordre du dernier affichage) : au-delà, l'URL `blob:` la
  plus ancienne est révoquée ;
- **tout est révoqué à la fermeture** (démontage de la visionneuse) ;
- seules des URL `blob:` locales y entrent, après vérification et déchiffrement ; jamais d'URL signée,
  rien n'est journalisé.

### D7. Mouvement réduit

Sous `prefers-reduced-motion: reduce` : ni zoom, ni glissement, ni pivot, ni respiration ; des fondus de
160 ms (`--duration-fast`) entre les étapes ; la porte s'efface en fondu sur la durée du pivot
(`--duration-slow`, le délai `DOOR_OPENING_MS` restant le même) et la porte en cours de chargement
pâlit au lieu de respirer ; la morphose porte → Polaroid n'a plus de déplacement ; le suivi du doigt
est désactivé (testé aussi en JS, `prefersReducedMotion`) ; la fermeture est immédiate.

## Conséquences

- La visionneuse paraît plus fluide, sans dépendance nouvelle.
- **Moins de téléchargements** en aller-retour (option B), **un peu plus** à l'arrivée sur une case
  déjà vue quand on ne l'aurait pas touchée, après 300 ms de présence sur l'étape (option A ; un transfert
  déjà lancé n'est pas interrompu si l'on repart aussitôt, sa réponse est seulement jetée et son URL
  révoquée) ; les deux restent sous le plafond quotidien des
  téléchargements, et la miniature n'est plus chargée en plus de la photo.
- Une photo déchiffrée reste en mémoire tant que la visionneuse est ouverte (au plus 8) au lieu d'être
  révoquée à chaque changement d'étape : exposition comparable (même origine, même session), bornée et
  close à la fermeture.
- Échap passe par la même fermeture animée quand le navigateur permet de la retenir (`cancelable`) ;
  sinon la visionneuse se ferme aussitôt.
- Navigateurs sans View Transitions (ou sans `view-transition-class`) : changements instantanés,
  fonctionnalité intacte.

## Alternatives écartées

- **Bibliothèque d'animation** : dépendance non nécessaire (D2).
- **Garder les photos voisines montées et les faire défiler (carrousel à défilement natif)** : imposerait
  de télécharger les voisines à l'avance, donc un préchargement que la règle 3 et l'ADR 0019 excluent.
- **Ouvrir seules aussi les cases jamais vues** : supprimerait le moment de découverte de la porte.
