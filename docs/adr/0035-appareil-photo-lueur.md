# 0035. Appareil photo intégré à Lueur

- Statut : accepté (demande de Thibaut du 2026-12-01 : « avoir les options lors de la prise de
  photo (comme le minuteur, la qualité, le format, etc. sur iPhone) » ; approche choisie : « Caméra
  Lueur + bouton natif »)
- Date : 2026-12-01

## Contexte

Thibaut veut prendre une photo depuis Lueur avec des réglages proches de ceux de l'appareil photo de
l'iPhone (minuteur, format…).

Un site web ne peut pas ouvrir l'application Appareil photo de l'iPhone avec ses réglages. Le
sélecteur de fichier n'ouvre qu'un appareil photo simplifié d'iOS, sans minuteur ni réglage. Seule
l'API `getUserMedia` donne accès au flux de la caméra, à partir duquel Lueur peut proposer ses
propres réglages.

Contraintes :

- Règle 1 : le serveur ne voit jamais une photo en clair.
- L'en-tête `Permissions-Policy` coupait la caméra pour tout le site (`camera=()`).
- Règle 9 : aucune dépendance sans justification.

## Décision

### D1. Deux voies, côte à côte

- **« Ajouter des photos »** reste, pour les photos prises avec l'appareil photo de l'iPhone, à sa
  meilleure qualité (mode nuit, fusion des détails, HEIC). Elles sont ré-encodées en JPEG avant le
  chiffrement, comme toujours.
- **« Prendre une photo »** ouvre l'appareil photo de Lueur (`CameraCapture`), proposé seulement si
  le navigateur sait ouvrir la caméra dans un contexte sécurisé.

### D2. Réglages de l'appareil photo de Lueur

- Minuteur de 3 ou 10 secondes, annulable d'un second appui sur le déclencheur.
- Caméra arrière ou avant. La caméra avant est en miroir, à l'aperçu comme sur la photo (réglage
  par défaut de l'iPhone).
- Proportions 4:3, carré ou 16:9, orientées comme l'écran.
- Grille des tiers.
- Zoom et lampe quand la caméra les propose (`getCapabilities`).
- Résolution : la plus haute que la caméra accepte (4032 × 3024 demandés).
- Ce qui est vu dans le cadre est exactement ce qui est gardé. L'aperçu est rogné au centre
  (`object-fit: cover`), et la capture rogne la même zone (`captureRect`, fonctions pures testées).
- Les réglages « qualité » et « format » de l'iPhone (HEIC, ProRAW) n'ont pas d'équivalent ici :
  Lueur ré-encode toujours en JPEG pour retirer les métadonnées (ADR 0017).

### D3. Confidentialité et sécurité

- La photo prise devient un fichier JPEG **en mémoire**. Elle suit exactement le chemin d'une photo
  choisie : liste « Avant l'envoi », éditeur (ADR 0033), ré-encodage sans EXIF, chiffrement. Rien ne
  part au serveur avant « Envoyer ».
- La caméra est coupée dès que la fenêtre se ferme ou que l'on change de caméra : toutes les
  pistes sont arrêtées et le voyant s'éteint.
- Vidéo seulement : le micro n'est jamais demandé.
- **`Permissions-Policy` : `camera=()` devient `camera=(self)`.** La caméra est permise sur les
  pages de Lueur seulement, jamais dans un cadre d'un autre site, et tout le reste reste coupé.
  C'est un assouplissement volontaire, conséquence directe du choix de Thibaut, relu par
  security-reviewer.

### D4. Relectures

- **Relecture de sécurité : non bloquante.**
  - N1 : une photo dont l'encodage finit après la fermeture de la fenêtre est ignorée.
  - N3 : tests ajoutés.
- **N2, caméra limitée à la page d'un calendrier : essayée, puis écartée.**
  - Le navigateur applique `Permissions-Policy` au document chargé au départ, et Lueur navigue
    sans recharger la page.
  - Qui arrive sur un calendrier depuis une autre page de Lueur garde donc l'en-tête de départ, et
    la caméra reste bloquée : l'e2e l'a montré.
  - D'où `camera=(self)` sur tout le site. La dernière barrière reste la demande d'autorisation du
    navigateur, et une XSS est déjà bornée par la CSP à nonce et par `connect-src 'self'`.
- **test-writer** :
  - 246 tests unitaires de `camera-math.ts` ;
  - e2e `camera.spec.ts` avec une caméra simulée :
    - fermeture par la croix ou Échap sans fermer le jour, caméra coupée ;
    - photo carrée envoyée chiffrée, sans EXIF ;
    - aucune requête avant « Envoyer », aucune piste audio ;
    - minuteur annulable ;
    - en-têtes et CSP vérifiés.

## Alternatives écartées

- **Le seul appareil photo natif simplifié** (sélecteur de fichier avec `capture`) : meilleure
  qualité, mais ni minuteur ni réglage. Apple ne l'ouvre pas davantage.
- **La caméra de Lueur seule** : elle ferait perdre les photos prises avec l'appareil de l'iPhone,
  de meilleure qualité.
- **`ImageCapture.takePhoto()`** : pleine résolution du capteur, mais absente de Safari.
- **`camera=(self)` sur la seule page d'un calendrier** : incompatible avec la navigation sans
  rechargement (voir D4).

## Conséquences

- Les photos prises dans Lueur viennent de l'image vidéo de la caméra. Elles sont un peu moins
  bonnes qu'avec l'appareil natif : pas de traitement d'image d'Apple ni de mode nuit. Pour la
  meilleure qualité, il faut prendre la photo avec l'appareil de l'iPhone, puis « Ajouter des
  photos ».
- Le navigateur demande l'accès à la caméra à la première utilisation. En cas de refus, un message
  explique comment l'autoriser, et le choix d'une photo reste possible.
- Aucune dépendance ajoutée. Aucune modification de la crypto, de la base ni des politiques RLS.
