# 0037. Vidéos courtes : chiffrées en un bloc, métadonnées neutralisées sur l'appareil

- Statut : accepté (demande de Thibaut du 2026-12-03 ; plan et chiffrement en un bloc validés le
  jour même, détails décidés par Claude)
- Date : 2026-12-03

## Contexte

Thibaut veut pouvoir programmer de courtes vidéos en plus des photos. Les specs (sections 4 et 5)
et l'ADR 0007 prévoyaient pour la vidéo un format chiffré v2 en flux (`crypto_secretstream`), mais
ce mode est absent de `react-native-libsodium` : l'adopter bloquerait le mobile ou obligerait à
changer de format plus tard.

Contraintes :

- règle 1 : la vidéo est aussi privée qu'une photo, et ses métadonnées (lieu de tournage, modèle
  d'appareil, dates) aussi ;
- règle 2 : aucune primitive maison, uniquement libsodium via `packages/crypto` ;
- règle 3 : même livraison que les photos (révélation, URL signée de 60 s) ;
- la colonne `media_type` existe depuis 5b pour cette évolution (ADR 0015) ;
- le web passe avant le mobile, mais tout code partageable va dans `packages/`.

## Décision

### D1. Format : XChaCha20-Poly1305 en un seul bloc, comme les photos

- Même enveloppe v1 que les photos (`version | nonce | chiffré + étiquette`), même clé de contenu
  par révision, même signature par destinataire (ADR 0007).
- Le fichier principal d'un item vidéo est lié à son rôle `video` dans les données associées :
  `lueur/media/v1|<item>|<révision>|video`. Le type de média est déjà signé (`mediaType`) : un
  serveur ne peut ni faire passer une vidéo pour une photo, ni l'inverse.
- Plafond du fichier en clair : **50 Mio** pour une vidéo, 25 Mio pour une photo et pour toute
  miniature. Le plafond est vérifié au chiffrement, et au déchiffrement selon le type signé.
- Pourquoi pas `secretstream` : absent du mobile ; 50 Mio tiennent en mémoire sur un téléphone ou
  un navigateur ; la lecture en continu demanderait de toute façon un lecteur bien plus complexe
  (Media Source Extensions). Un format v2 en flux reste possible si de longues vidéos arrivent.

### D2. Préparation sur l'appareil, sans réencodage

Module pur `packages/core/src/media/video-format.ts`, partagé avec le futur mobile :

- **Formats acceptés** : MP4 et MOV (ISO BMFF), reconnus par leur signature binaire (`ftyp` et
  marque principale), jamais par l'extension ni le type annoncé.
- **Durée** : lue dans `mvhd` (durée ÷ échelle de temps), **30 s au plus**. Un fichier sans
  `moov` lisible est refusé.
- **Métadonnées neutralisées par liste blanche** (relecture de sécurité, N1/N2) : on ne garde
  que ce qu'un lecteur exige, tout le reste est renommé `free` **sans changer de taille** et mis à
  zéro. Pourquoi une liste blanche plutôt qu'une liste de boîtes à retirer (`udta`, `meta`…) : les
  fabricants rangent lieu, numéro de série ou logiciel dans des boîtes propriétaires qu'aucune
  liste noire ne peut prévoir.
  - à la racine : `ftyp`, `moov`, `mdat` et les bourrages `free`, `skip`, `wide` (mis à zéro) ;
  - sous `moov` : `mvhd` et `trak` ; sous `trak` : `tkhd`, `edts`, `tref`, `tapt`, `mdia` ; sous
    `mdia` : `mdhd`, `hdlr`, `elng`, `minf` ; sous `minf` : `vmhd`, `smhd`, `hdlr`, `dinf`,
    `stbl` ;
  - seules les pistes vidéo (`vide`) et son (`soun`) sont gardées ; les autres (métadonnées
    temporelles, GPS, code temporel, texte) sont neutralisées, et **leurs échantillons effacés de
    `mdat`** : tout octet de `mdat` qui n'appartient pas à un échantillon gardé est mis à zéro ;
  - une vidéo sans piste vidéo, ou fragmentée (`moof`, `mvex`), est refusée.
- Pourquoi garder la taille : les décalages des échantillons (`stco`, `co64`) restent valides,
  donc aucune réécriture des tables et aucun réencodage ; une boîte `free` est ignorée par tous
  les lecteurs.
- Les dates de création et de modification de `mvhd`, `tkhd` et `mdhd` sont mises à zéro.
- Le nom libre de chaque `hdlr` (où certains fabricants écrivent leur marque) est mis à zéro, et
  les références de données (`dinf/dref`), qui peuvent porter un chemin ou une adresse, sont
  réduites à « données dans ce fichier ».
- Travail borné (N3) : chaque lecture est bornée à sa boîte, et le total des morceaux,
  échantillons et entrées annoncés par toutes les pistes ne peut dépasser la taille du fichier
  (sinon `malformed`) : un fichier piégé ne fige pas l'onglet.
- La miniature est une image tirée de la vidéo (plateforme : `<video>` et `canvas` sur le web),
  puis traitée et chiffrée comme celle d'une photo.

### D3. Base de données et livraison

- `ALTER TYPE public.media_type ADD VALUE 'video'`.
- La taille d'une enveloppe dépend du type : le domaine `media_envelope_size` passe à la borne
  vidéo, et un CHECK sur `items` impose 25 Mio + surcoût pour une photo et pour toute miniature.
- Le compartiment `item-media` accepte la nouvelle taille maximale ; le type MIME reste
  `application/octet-stream` (fichier opaque).
- Le remplacement d'un média peut changer son type (photo ↔ vidéo) : le type est signé à chaque
  révision, rien ne justifie de l'interdire.
- La révélation (`reveal-item`) et l'envoi (`PUT /api/item-media/...`) ne changent pas de
  principe ; seules les bornes de taille changent : selon le type de l'item à l'envoi, selon le
  rôle à la livraison (le fichier principal peut atteindre la borne vidéo, la miniature reste à
  25 Mio + 41), puis selon le type signé dans le navigateur (`openItemMedia`).
- La vue des cases (`calendar_item_slots`) ne donne le type de média que d'une case ouverte
  (relecture de sécurité, N4) : avant l'ouverture, savoir qu'une case cache une vidéo serait
  déjà une indication sur son contenu. Le propriétaire lit toujours le type dans `items`.
- Mémoire de la route d'envoi (relecture de sécurité, B1) : le corps est lu dans un seul tampon
  de la taille exacte annoncée (pas de morceaux puis copie). La simultanéité est bornée par un
  **budget de 160 Mio de corps réservés par processus**, 64 Mio et 2 envois au plus par compte :
  chaque envoi réserve sa taille avant de lire, au-delà la route répond 429. Même avec une copie de
  plus dans le client de stockage, les corps restent sous 320 Mio, dans un conteneur de 768 Mio.
- Lecture du corps bornée dans le temps (2e passe, N1) : 20 s plus 1 s par 256 Kio (220 s pour
  50 Mio), sinon 400 et place rendue. Pourquoi : un client qui enverrait au compte-gouttes
  immobiliserait le budget commun ; le plafond par compte oblige un attaquant à multiplier les
  comptes vérifiés pour le saturer.
- Infrastructure : la limite de corps de Caddy passe de 30 à 55 Mo.

### D4. Interface

- Choix d'une vidéo depuis la galerie, par le même sélecteur que les photos (MP4 et MOV
  proposés) ; le type réel est reconnu à la signature binaire à l'envoi. Refus clair, avant tout
  envoi, au-delà de 30 s ou de 50 Mio (« filmez en 1080p »), sans recompression dans le
  navigateur (dépendance de 30 Mo environ, refusée). Pas de retouche pour une vidéo.
- `prepareVideo` s'exécute dans un **Web Worker** (`video-preparation.worker.ts`) : la page ne se
  fige jamais, même sur un fichier piégé (2e passe de la relecture, N2). Les octets sont
  transférés, sans copie, et la source est effacée après usage. Le Worker est arrêté après sa
  réponse ou au bout de **30 s** ; au-delà, l'envoi est refusé sans détail.
- Miniature : une image vers 0,5 s, tirée de la vidéo **nettoyée** (`<video>` et canevas), réduite
  à 480 px et ré-encodée en JPEG ; ce qui est montré est ce qui part. Chaque étape de lecture
  (métadonnées, image) est bornée à **15 s** ; au-delà, ou si le navigateur ne sait pas lire la
  vidéo, l'envoi est refusé et la vidéo en clair effacée.
- Lecture dans la visionneuse et l'aperçu du propriétaire : `<video>` natif avec contrôles, sans
  son au départ, `playsinline`, sans téléchargement proposé, à partir d'une URL `blob:` révoquée au
  changement de case ou à la fermeture. Le choix entre `<img>` et `<video>` suit le type **signé**
  de l'item, vérifié à l'ouverture (relecture, N7) ; le fichier déchiffré est annoncé
  `video/mp4` (les MOV des téléphones ne sont lus par Chrome et Firefox que sous ce type). Pas de
  zoom d'image : le lecteur a son propre plein écran. Un format non lu par le navigateur (HEVC)
  donne un message, sans détail du fichier.
- Repères : pictogramme « vidéo » sur la miniature du propriétaire, mention « vidéo » dans la
  liste du jour. Chez le destinataire, rien avant l'ouverture (le type d'une case fermée est
  masqué, D3).
- Les réactions (ADR 0036) s'appliquent aux vidéos sans changement.
- Hors périmètre : filmer avec l'appareil photo de Lueur, retoucher une vidéo.

## Alternatives écartées

- **`secretstream` (format v2)** : absent du mobile (voir D1).
- **Découpage maison en blocs AEAD** : ce serait une construction cryptographique maison (règle 2).
- **Réencodage dans le navigateur** (ffmpeg.wasm, WebCodecs) : dépendance lourde ou API inégale
  selon les navigateurs ; il supprimerait aussi les métadonnées, mais au prix d'une perte de
  qualité et d'un long traitement.
- **Supprimer les boîtes de métadonnées** au lieu de les renommer : décalerait les données et
  imposerait de réécrire `stco`/`co64`, source d'erreurs pour un gain nul.

## Conséquences

- Modification de `packages/crypto` (rôle `video`, plafond selon le type) et des contraintes de
  base, à signaler dans la PR (règle 6). Aucune dépendance ajoutée.
- Les specs (sections 4 et 5) et l'ADR 0007 sont mis à jour : la vidéo n'utilise pas
  `secretstream`.
- Limites :
  - une vidéo HEVC (iPhone) se lit sur Safari et sur les navigateurs dont l'appareil décode le
    HEVC ; ailleurs, le destinataire voit un message « format non lu par ce navigateur » ;
  - une vidéo se télécharge en entier avant de jouer (50 Mio au plus) ;
  - le volume transféré (Supabase, sortie réseau) grossit nettement : à suivre pendant la bêta ;
  - les métadonnées propres au flux vidéo lui-même (SEI H.264/HEVC) ne sont pas réécrites ; les
    appareils courants n'y mettent ni lieu ni identité ;
  - les descriptions d'échantillons (`stsd`) sont gardées telles quelles : elles peuvent contenir
    des boîtes d'extension propres à un fabricant (indice faible sur le modèle d'appareil, ni lieu
    ni date) ; les réécrire demanderait de connaître chaque codec.
