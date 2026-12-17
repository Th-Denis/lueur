# 0048. Pastilles cohérentes : la forme dit ce que c'est, la couleur de quel calendrier

- Statut : accepté (remarque de Thibaut du 2026-12-17 ; inventaire puis maquette avant / après
  validés le jour même ; palette sans couleur de l'app demandée par Thibaut ; détails décidés par
  Claude). Précise l'ADR 0038 (D2, pastilles « à voir ») sans en changer le comportement.
- Date : 2026-12-17

## Contexte

Thibaut confondait la pastille « à voir » d'une case avec le point de couleur d'un calendrier
reçu. L'inventaire des pastilles a confirmé une vraie collision :

- la palette des calendriers commençait par la **couleur d'accent** (rouge sapin) ; le point du
  premier calendrier (rond plein de 0,6 rem) était donc **identique** à la pastille « à voir »
  (rond plein de 0,6 rem, accent) ; dans les filtres, deux ronds rouges se suivaient ;
- « à voir » était dit deux fois dans une case : la pastille de coin et un contour autour du point
  du calendrier concerné ;
- l'accent servait aussi à aujourd'hui, au compteur ×N et à l'onglet actif : il ne signifiait plus
  rien de précis ;
- le même cadenas disait « à venir » (portes, photos pas encore ouvertes) et « figée » (photo déjà
  ouverte chez un destinataire, côté expéditeur).

## Décision

### D1. Couleurs de l'app réservées, palette propre aux calendriers

Les couleurs de fonctionnement de l'app (rouge sapin des actions et de « à voir », vert des liens,
du focus et des réussites, bruns du texte) ne servent **jamais** à identifier un calendrier. Les
calendriers reçus prennent quatre rôles dédiés (`calendar1` à `calendar4` dans
`packages/design-tokens`) : **bleu nuit** `#2E4F7A`, **prune** `#6A3D6B`, **olive** `#4F6324`,
**moutarde** `#7A5600`. Teintes choisies loin de celles de l'app (rouge, vert, bruns), toutes à
4,5:1 au moins sur le fond, le papier et le carton (les éléments graphiques n'exigent que 3:1 ; la
marge les garde nettes en petit). `tokens.test.ts` vérifie le contraste et qu'aucune couleur de
calendrier n'est celle d'un autre rôle.

### D2. La forme dit ce que c'est

- **Rond plein rouge** (`.new-badge`) : « à voir », et rien d'autre (case, puce de filtre, liste des
  calendriers reçus, onglet « Reçus »).
- **Petit carré** à la couleur du calendrier (`.day-dot--open`, arrondi de 0,15 rem) : un calendrier
  (photo ouverte dans la grille, puce de filtre, et désormais devant le titre dans la liste des
  calendriers reçus, pour faire le lien avec la grille).
- **Cadenas** : à venir (seulement).
- **Œil** dans une pastille claire (`.photo-seen`, `EyeIcon`) : photo déjà vue par un destinataire,
  donc figée (côté expéditeur, case et éditeur du jour).

### D3. Un seul signal « à voir » par case

Le contour `.day-dot--unseen` est supprimé : la pastille de coin suffit. Pour savoir quel
calendrier a quelque chose à voir, la puce de filtre porte sa propre pastille. Les noms
accessibles des cases (« 1 photo à voir de … ») sont inchangés.

### D4. Plus de rouge hors de « à voir » et des actions

- Aujourd'hui : bordure épaisse **brune** (encre) au lieu du rouge.
- Compteur ×N : gélule neutre (papier, encre, liseré encre) au lieu du rouge.
- Onglet actif : encre brune et trait en haut au lieu du rouge (la pastille « à voir » se pose
  justement sur un onglet).

Les boutons d'action principaux et les titres gardent le rouge sapin : ce sont des actions ou de
la typographie, jamais un petit signal de même forme que la pastille.

## Alternatives écartées

- **Changer seulement la couleur de la pastille** (la sortir de l'accent) : la collision de forme
  (deux ronds pleins de même taille) restait, et la pastille aurait perdu la couleur la plus
  visible de la piste A.
- **Garder le vert sapin comme couleur de calendrier** (proposé dans la maquette) : refusé par
  Thibaut, qui réserve aux usages de l'app toutes ses couleurs de fonctionnement.
- **Un flocon pour « figée »** : moins parlant qu'un œil (« déjà vue ») pour un public familial.

## Conséquences

- Aucun changement de données ni de comportement : styles, un composant d'icône, une marque dans la
  liste des calendriers reçus ; les noms accessibles ne changent pas.
- Tout nouveau signal d'état doit choisir une forme qui n'est ni le rond plein (« à voir ») ni le
  carré (calendrier) ; toute nouvelle couleur d'identité va dans les rôles `calendarN`, jamais dans
  un rôle de l'app.
- Au-delà de quatre calendriers reçus, les couleurs se répètent (comme avant) ; la puce de filtre
  et le titre restent la référence.
