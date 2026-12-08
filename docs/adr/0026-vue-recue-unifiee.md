# 0026. Vue unifiée des calendriers reçus : une grille du mois, des filtres, une visionneuse

- Statut : accepté (choix de Thibaut du 2026-12-01 : « calendrier unique + filtres » ; détails
  décidés par Claude, options recommandées). D2 modifiée par l'ADR 0038 (D1) : « déjà vue » est
  enregistré en base, plus en mémoire locale. D2 complétée par l'ADR 0042 (transitions,
  ouverture seule d'une case déjà vue, mémoire bornée des photos déchiffrées).
- Date : 2026-12-01

## Contexte

Aujourd'hui, les calendriers reçus sont une liste (« Mes calendriers ») ; chacun s'ouvre sur sa
propre page (`/recus/{id}`, ADR 0019) avec une grille de cases. Pour ne rien rater, il faut ouvrir
chaque calendrier. Thibaut veut une page qui ressemble à un calendrier standard (des cases par
jour), simple sur téléphone, où **chaque case regroupe tous les abonnements**, avec un passage
d'une photo à l'autre et des **intercalaires** au nom du calendrier suivant, pour ouvrir ou passer
ses photos.

Le calendrier personnel partagé automatiquement avec tous les amis a été écarté pour l'instant
(décision de Thibaut du 2026-12-01) : un serveur compromis aurait pu y injecter un faux ami.

## Décision

### D1. Une page « Reçus » : la grille du mois

- Nouvelle page `/recus` : grille du mois (semaine du lundi au dimanche), cases carrées sur toute la
  largeur, navigation par flèches et par balayage horizontal sur téléphone, retour à
  « aujourd'hui ».
- Chaque case montre **un point par calendrier** ayant une photo ce jour-là : plein si au moins
  une photo est ouverte, avec cadenas sinon. La case du jour est mise en évidence.
- **Filtres** en haut : « Tous » puis une puce par calendrier reçu (« {titre} · {pseudo} »).
  Le filtre est porté par l'adresse (`/recus?calendrier={id}`), pour un lien direct ;
  `/recus/{id}` y renvoie.

### D2. La visionneuse du jour, avec intercalaires

- Un tap sur une case ouvre une visionneuse plein écran pour ce jour : pour chaque calendrier
  (dans l'ordre des filtres), une **carte intercalaire** « {titre} · {pseudo} — N photos » avec
  « Ouvrir » et « Passer », puis ses photos une à une.
- Navigation : balayage horizontal, et des boutons « Précédent » et « Suivant » équivalents
  (accessibilité) ; « Fermer » et la touche Échap reviennent à la grille.
- Une photo encore fermée affiche « s'ouvre le … » et n'est jamais demandée au serveur (D3 de
  l'ADR 0019). Une photo ouverte suit exactement le parcours actuel : téléchargement par la route
  de révélation, vérification de la signature de l'expéditeur, déchiffrement dans le navigateur,
  animation d'ouverture la première fois, mémoire locale « déjà vue ».

### D3. Rien ne change pour la sécurité

- Mêmes données qu'aujourd'hui, lues sous la RLS : la page lit, pour chaque calendrier reçu, ses
  cases et les items des cases ouvertes (`readReceived`), au plus 50 calendriers.
- Mêmes contrôles dans le navigateur : titre et photos ne s'ouvrent qu'avec la clé de
  l'expéditeur retenue par le contrôle local (clé changée : tout est bloqué pour ce calendrier,
  avec un renvoi vers la vérification) ; l'expéditeur attendu est toujours le propriétaire du
  calendrier.
- Au plus 25 miniatures chargées d'office par affichage (relecture 7a, N4) ; les autres au tap.

## Alternatives écartées

- **Un calendrier à la fois** (liste puis grille) : l'organisation actuelle ; écartée par
  Thibaut.
- **Une grille sans filtres** : aucun moyen de regarder un seul calendrier.
- **Une fonction de base qui agrège tous les calendriers** : inutile pour l'alpha (quelques
  calendriers) ; les lectures existantes, en parallèle, suffisent. À revoir si le nombre de
  calendriers reçus grandit.

## Conséquences

- La page d'un calendrier reçu (`/recus/{id}`) devient un filtre de la vue unifiée.
- La gestion de ses propres calendriers passe aussi en grille du mois (décision de Thibaut du
  2026-12-01), dans une seconde étape : une case avec une photo montre sa miniature, plusieurs
  photos donnent un effet de cartes empilées, et un tap ouvre l'édition de cette case. La grille
  est donc un composant générique, partagé par les deux vues.

### D4. Jusqu'à 5 photos par jour et par calendrier (décision de Thibaut du 2026-12-01)

- Le propriétaire peut sélectionner **jusqu'à 5 photos d'un coup** pour un même jour ; elles sont
  scellées et envoyées l'une après l'autre (chacune reste un item, avec ses propres clés et
  signatures : rien ne change au chiffrement).
- **La base refuse une 6e photo** sur un même jour d'un même calendrier (date de `reveal_local`,
  envois en attente compris : sinon deux sélections simultanées dépasseraient 5 avant d'être
  confirmées ; un envoi abandonné est purgé sous 24 h par la maintenance 8a), sous le verrou du
  calendrier : le plafond ne dépend pas du navigateur. Erreur 23514 « trop de photos ce
  jour-là ».
- Les destinataires parcourent les photos d'un jour en balayant (visionneuse de D2) ; le
  propriétaire les voit empilées dans la case et les gère une à une dans l'édition du jour.

### D5. La grille du propriétaire et l'édition d'un jour (seconde étape)

- La page d'un calendrier (`/calendriers/{id}`) remplace la liste des photos par la grille du mois
  (composant générique de D1) : une case d'une photo montre sa miniature, déchiffrée dans le
  navigateur avec l'accès du propriétaire (même parcours que l'aperçu de l'ADR 0019, D5 : aucun
  gel) ; plusieurs photos donnent 2 ou 3 cartes empilées et un badge « ×N » ; une photo figée
  porte un cadenas. Au plus 25 miniatures chargées d'office par affichage (comme D3) ; les autres
  à l'ouverture du jour. Mois initial : celui de la prochaine photo à venir, sinon le mois
  courant ; un champ « Aller au mois » mène à un mois lointain.
- Un tap ouvre l'édition du jour (`<dialog>` modal, feuille du bas sur téléphone) : photos du
  jour (miniature, heure, état « prête », « envoi inachevé » ou « figée »), « Remplacer » et
  « Retirer » pour une photo non figée, « Ajouter des photos » limité à 5 − photos présentes.
  Une heure d'ouverture (minuit par défaut) vaut pour toute la sélection ; les photos sont
  envoyées l'une après l'autre (parcours inchangé de l'ADR 0017), la première erreur arrête
  l'envoi et le bilan dit lesquelles sont passées.
- L'état « figée » vient de `public.calendar_item_slots` (`is_open` côté propriétaire, déjà
  exposé depuis l'étape 5b : aucune donnée nouvelle, jamais `first_delivered_at`). C'est un
  confort d'affichage : la base reste seule juge du gel (55000), y compris depuis une vue
  périmée (tests e2e).
- Le refus d'une 6e photo (23514 « trop de photos ce jour-là ») devient l'issue fermée
  `day_full`, distincte de `limit_reached` (200 items, compteur `item_upload`) : `create_item`
  pose le HINT stable `lueur_day_full` sur ce seul refus, et l'adaptateur le compare strictement,
  côté serveur seulement (un HINT absent retombe sur `limit_reached`) ; le client ne reçoit
  jamais le texte de la base (règle 5).
