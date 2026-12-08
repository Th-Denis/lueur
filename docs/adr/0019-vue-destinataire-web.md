# 0019. Vue destinataire, ouverture des photos et aperçu de l'expéditeur (étape 7a)

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici). D3 remplacée en partie par
  l'ADR 0038 (D1) : « déjà découverte » est enregistré en base, plus sur l'appareil. D3 et D4
  complétées par l'ADR 0042 (D5 : dans la visionneuse, une case déjà vue s'ouvre seule au lieu
  d'afficher sa miniature ; D1 : pivot de 420 ms).
- Date : 2026-11-30

## Contexte

Étape 7 des specs : « vue destinataire, animation d'ouverture, notifications email et web push ».
Specs, section 2 : « calendrier avec cases verrouillées / ouvertes, animation d'ouverture » ;
section 4, point 7 : à l'ouverture, une fonction unique vérifie l'accès, la signature, que l'item
signé est celui de la case affichée, la révision et l'empreinte, **avant** tout déchiffrement ;
section 5 : « l'application ne précharge jamais une photo non révélée » et l'heure de l'appareil
ne décide jamais d'un accès. Piste de design A (ADR 0014) : petite porte fermée, ouverture, photo
en Polaroid.

Acquis :

- la base donne déjà à un destinataire exactement ce dont il a besoin (ADR 0015, 0018) :
  - sa propre copie scellée du titre (`calendar_recipients`, RLS « sa ligne ») ;
  - les cases du calendrier, avec leur seule date et leur état (`public.calendar_item_slots`) ;
  - l'item (empreintes, révision) et SA clé enveloppée, **seulement une fois la case ouverte pour
    lui** (RLS par `can_access_item`) ;
  - les fichiers chiffrés par la route `GET /api/item-reveal/{item}/{part}` (ADR 0018) ;
- `openItemMedia` (`packages/crypto`) fait toutes les vérifications de la section 4 ;
- l'épinglage local des clés des contacts (ADR 0016, D4) dit si la clé d'un contact a changé.

## Décision

L'étape 7 est découpée : **7a** (cette décision) : vue destinataire, ouverture, animation et
aperçu de l'expéditeur ; **7b** : notifications email et web push (planification, clés VAPID,
service worker), dans un ADR à part.

### D1. Aucune migration : lectures sous RLS avec le jeton de l'utilisateur

- « Calendriers reçus » : lignes `calendar_recipients` du compte, jointes au calendrier (non
  supprimé), avec le propriétaire, sa révision de titre et la copie scellée du destinataire.
- Page d'un calendrier reçu : la même ligne, les cases (`calendar_item_slots`) et, pour les cases
  **déjà ouvertes**, l'item et la clé enveloppée du destinataire. La RLS rend ces deux lignes
  invisibles avant la date : le serveur ne peut pas en envoyer trop par erreur.
- Un calendrier dont le compte n'est pas destinataire, ou un identifiant mal formé, donne la même
  page 404 (aucune distinction).

### D2. Ouverture dans le navigateur, après la clé de l'expéditeur vérifiée localement

- Le navigateur ouvre la copie du titre avec sa clé privée (coffre local) et la clé publique de
  signature du **propriétaire**, prise dans le jeu de clés du contact.
- Le propriétaire est forcément un contact du destinataire (clé étrangère composite de 5b). Son
  état de vérification est recalculé dans le navigateur, épinglage compris (ADR 0016, D4). Une clé
  `changed` ou illisible bloque toute ouverture, titre et photos : message « la clé de ce contact
  a changé, revérifiez-la en personne ». Un contact jamais vérifié reste lisible (première clé
  épinglée, comme à l'envoi).
- Une photo est ouverte par `openItemMedia` : signature de l'expéditeur, item et calendrier
  attendus (ceux de la case), révision au moins égale au plancher local
  (`lueur:item-revision:v1`, monté après chaque ouverture réussie), empreinte du fichier, puis
  déchiffrement. Tout refus affiche « photo illisible », sans détail.
- La photo déchiffrée est affichée par une URL `blob:` (déjà permise par la CSP), révoquée à la
  fermeture ; ses octets ne sont jamais écrits ailleurs.

### D3. Téléchargement borné, uniquement sur action

- Le navigateur lit `GET /api/item-reveal/{item}/{part}` (même origine), en refusant toute réponse
  au-delà de `MAX_MEDIA_ENVELOPE_BYTES` lue en flux : l'en-tête `Content-Length` peut être retiré
  par Next.js (ADR 0018).
- **Aucun préchargement** : une case verrouillée n'est jamais demandée. Une case ouverte mais pas
  encore découverte n'est téléchargée qu'au clic sur « Ouvrir » ; une case déjà découverte sur cet
  appareil affiche sa miniature (une requête par miniature, dans le plafond quotidien de 2 000).
  Au plus 25 miniatures sont chargées d'office par affichage de la page (relecture de sécurité,
  N4) : au-delà, la case montre son numéro et la photo se charge au clic. Juste après une
  ouverture, la miniature n'est pas redemandée.
- « Déjà découverte » est mémorisé **sur l'appareil seulement** (`lueur:item-seen:v1`), jamais en
  base : le serveur n'apprend rien de plus que la livraison qu'il voit déjà. Ces traces sont
  effacées avec l'option « appareil partagé » de la déconnexion.
- **Remplacé par l'ADR 0038 (D1)** : « déjà vue » est désormais enregistré en base
  (`public.item_views`), lisible du seul destinataire (aucun accusé de lecture pour l'expéditeur),
  et c'est la seule source : le `localStorage` n'est plus ni lu ni écrit (ses anciennes entrées
  restent effacées par l'option « appareil partagé »). Une case déjà vue, sur n'importe quel
  appareil du compte, affiche donc sa miniature dans les mêmes limites.

### D4. Animation d'ouverture accessible

- Case verrouillée : carton en pointillés, numéro du jour et cadenas (le ruban est réservé aux
  portes qu'on peut ouvrir, pour les distinguer d'un coup d'œil), date « s'ouvre le 1er décembre à 00:00 (heure
  de chez vous) ». La date est la date flottante signée, affichée telle quelle : aucune heure de
  l'appareil n'entre dans le calcul.
- Case ouverte, pas encore découverte : porte fermée sans cadenas, bouton « Ouvrir ». Au clic,
  téléchargement et ouverture, puis la porte pivote et la photo apparaît en Polaroid.
- CSS seulement (aucune bibliothèque) ; `prefers-reduced-motion` remplace l'animation par un
  fondu ; chaque case est un bouton accessible au clavier, avec un nom explicite.

### D5. Aperçu de l'expéditeur

Dans la page de son calendrier, l'expéditeur peut voir chaque photo prête (bouton « Aperçu »). Elle
est ouverte avec son propre accès (`ownerGrant`) et sa propre clé de signature, par la même
fonction et la même route. L'Edge Function ne pose aucun gel pour l'expéditeur (ADR 0018, D1) :
l'aperçu ne fige rien.

## Conséquences

- La page « Mes calendriers » montre aussi les calendriers reçus ; la vue d'un calendrier reçu est
  `/recus/{calendrier}`.
- Une photo ouverte reste lisible tant que la clé de l'expéditeur ne change pas ; après un
  changement, le destinataire doit revérifier le contact.
- 7b ajoutera les notifications sans toucher à ce parcours.
- `useContactVerification` étiquette son résultat par la liste de contacts calculée : une nouvelle
  liste (rafraîchissement, navigation) rend `loading` jusqu'au nouveau calcul. Sans cela, une clé
  substituée reçue lors d'un rafraîchissement aurait été jugée avec l'ancien état, le temps d'une
  lecture du coffre (relecture de sécurité, N1). La correction couvre aussi l'éditeur de 5c-1.
- Les URL `blob:` créées après le départ de la page sont révoquées aussitôt, et la copie de
  travail de l'image est effacée après la création de la `Blob` (N2, N3).

## Alternatives écartées

- **Enregistrer « découverte » en base** : donnerait un accusé de lecture à l'expéditeur
  (specs 7 bis, métadonnées). Retenu ensuite par l'ADR 0038 sous une forme qui l'évite : lignes
  lisibles du seul destinataire, sans date ; seul l'opérateur peut les reconstituer.
- **Afficher toutes les miniatures des cases ouvertes dès l'arrivée** : supprimerait la surprise de
  l'ouverture et multiplierait les téléchargements.
- **Compte à rebours calculé avec l'heure de l'appareil** : sans effet sur l'accès, mais trompeur
  si l'horloge est fausse ; la date suffit en 7a.
- **Bibliothèque d'animation** : dépendance inutile pour une transition CSS.
