# 0017. Envoi des photos chiffrées depuis le web

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30

## Contexte

L'[ADR 0015](0015-calendriers-items-stockage.md) a posé la base des items, le bucket privé
`item-media` et l'envoi en deux temps (`pending` puis `ready`). L'[ADR
0016](0016-ecrans-calendriers-web.md) a livré les écrans des calendriers et des destinataires
(5c-1), avec la règle de scellement : jamais pour une clé changée (D4, épinglage local).

L'étape 5c-2 livre l'envoi des photos : préparation de l'image, chiffrement, dépôt des fichiers,
remplacement, retrait, purge du stockage, et accès d'un destinataire ajouté à un calendrier qui
a déjà des photos. Suites de la relecture de sécurité de 5b à traiter : N6 (aucun fichier ne doit
pouvoir être réécrit, test e2e à l'appui).

## Décision

### D1. Une fonction composite pour l'accès d'un destinataire ajouté (`packages/crypto`, règle 6)

Un destinataire ajouté après coup n'a aucune clé pour les photos déjà envoyées. Rechiffrer
chaque photo changerait ses empreintes et coûterait cher ; il suffit d'envelopper la clé de
contenu existante pour lui et de signer son accès, comme `sealItem` l'aurait fait.

`extendItemGrant` impose l'ordre : l'expéditeur vérifie **sa propre signature** sur ses champs et
sur son accès, puis que l'item est celui attendu et que la révision n'est pas rejouée, **avant**
d'ouvrir la clé ; il l'enveloppe pour le destinataire, signe, puis efface la clé. Un serveur
malveillant ne peut donc ni lui faire envelopper une clé substituée, ni lui faire signer des
champs falsifiés (autre date, autres empreintes). Aucune primitive nouvelle ; les fonctions
élémentaires restent internes.

Le navigateur donne cet accès aussitôt après l'ajout du destinataire, pour les items **prêts**.
Si ce partage échoue, le bouton « Partager les photos avec … » le reprend : le dépôt
(`public.add_item_keys`) laisse en place une clé déjà déposée.

### D2. Préparation de l'image dans le navigateur, sans dépendance

Avant tout chiffrement, et rien n'est envoyé avant :

1. 25 Mio au plus ;
2. format **réel** reconnu à la signature binaire (JPEG, PNG, HEIC), jamais à l'extension
   (`detectImageFormat`, `@lueur/core`, partagé avec le futur mobile) ; un AVIF, qui annonce
   pourtant la marque HEIF générique `mif1`, est refusé (format hors V1) ;
3. décodage par le navigateur (`createImageBitmap`, orientation de l'appareil photo appliquée ;
   repli sur un élément `<img>`) ;
4. redessin dans un canevas, 2 048 px au plus sur le grand côté, miniature de 480 px ;
5. ré-encodage en JPEG (qualité 0,86 et 0,8).

Le canevas ne contient que des pixels : le JPEG produit n'a **aucune métadonnée** de l'original
(localisation, appareil, date). Limite assumée : le HEIC n'est décodé que par les navigateurs qui
le savent (Safari) ; ailleurs, un message invite à convertir la photo. Une bibliothèque de
décodage HEIC (plusieurs Mo de WebAssembly) n'est pas justifiée pour la bêta (règle 9).

### D3. Dépôt des fichiers par une route de notre origine, pas par une URL signée

L'ADR 0015 prévoyait que l'action serveur remette au navigateur deux URL d'envoi signées. Ce
choix est remplacé :

- le navigateur ne parle jamais à Supabase (ADR 0009, CSP `connect-src 'self'`) ; l'ouvrir au
  domaine de Supabase pour l'envoi élargirait la CSP de tout le site ;
- une URL signée ne doit jamais être transmise (règle 11).

Le navigateur envoie donc chaque fichier chiffré à `PUT /api/item-media/{item}/{révision}/{photo
|thumbnail}`. La route :

- refuse une origine étrangère (`Origin` obligatoire et égal à l'hôte, `Sec-Fetch-Site` à
  `same-origin` s'il est présent) : une route n'a pas la protection CSRF des actions serveur ;
- exige la session, l'étape MFA et un corps `application/octet-stream` ;
- consomme le compteur par IP `calendar_change` ;
- vérifie sous RLS que l'item est au compte, dans un calendrier non supprimé, **en attente**, à
  **cette** révision ;
- prend une **place d'envoi** avant de lire le corps (2 par compte, 8 en tout par processus,
  429 sinon ; relecture N2 ci-dessous) ;
- vérifie que le corps a **exactement** la taille annoncée à la création (lu au plus jusqu'à
  cette taille, jamais au-delà) ;
- écrit avec le client `service_role` et **`upsert: false`** : un fichier existant n'est jamais
  remplacé (409), ce qui règle N6. Le navigateur traite 409 comme « déjà en place » après une
  reprise ; la confirmation vérifie ensuite la taille, et le destinataire l'empreinte signée.

Le navigateur envoie les deux fichiers l'un après l'autre. Une coupure réseau, un refus ou un
fichier manquant laissent l'item `pending` : il apparaît « envoi inachevé », et le propriétaire
peut le retirer.

La route est exclue du proxy : celui-ci ne garde en mémoire que les 10 premiers Mo d'un corps
(`proxyClientMaxBodySize`) et tronquerait une photo sans erreur. Relever cette limite pour tout le
site exposerait chaque page à des corps démesurés.

Le serveur ne voit que des fichiers chiffrés opaques (règle 1).

### D4. Purge après confirmation, en tâche de fond

- **Remplacement** : l'ancienne révision reste la seule complète tant que la nouvelle n'est pas
  confirmée. Après `mark_item_uploaded`, et seulement si l'item est encore à la révision
  confirmée, le serveur supprime les fichiers des révisions **strictement plus anciennes** (lues
  dans le bucket, pas déduites : une purge précédente a pu échouer). Une révision plus récente,
  créée depuis un autre onglet, n'est jamais touchée (relecture N1).
- **Retrait** : après `delete_item`, tous les fichiers de l'item.
- Purges exécutées **après la réponse** (`after()`), sans jamais lever ; un échec est signalé par
  un événement technique anonyme, et les orphelins seront rattrapés par la réconciliation de
  l'étape 8. La suppression d'un calendrier entier reste à l'étape 8 (ADR 0015).

### D5. Mêmes règles que les titres

- Scellement : le propriétaire et **tous** les destinataires actuels (la base exige l'ensemble
  exact), refusé si l'un d'eux est à l'état « clé changée » ou a des clés illisibles (ADR 0016,
  D4).
- Identifiant d'item UUID v7 tiré dans le navigateur avec l'aléa de libsodium (ADR 0016, D2).
- Plus haute révision vue de chaque item retenue dans `localStorage`
  (`lueur:item-revision:v1:<compte>:<item>`), relevée après un envoi confirmé ou un accès
  vérifié ; posée à la plus grande révision possible en base (2^31 − 1) après le retrait d'un
  item, pour qu'il ne puisse plus être repartagé depuis cet appareil (relecture N3) ; effacée
  avec l'option « appareil partagé ».
- Lectures sous RLS ; écritures par les fonctions `service_role` ; compteur par IP
  `calendar_change` avant chaque écriture ; erreurs en liste fermée (`frozen` pour une case déjà
  ouverte, `incomplete` pour un envoi inachevé).
- Date d'ouverture saisie à la minute, envoyée sous la forme signée `AAAA-MM-JJTHH:MM:SS`, entre
  2020 et 2100 (`revealLocalSchema`) ; affichée telle quelle, sans conversion de fuseau.

### D6. Pas d'aperçu des photos envoyées

Afficher ses propres photos supposerait de les télécharger. Le téléchargement passe
obligatoirement par l'Edge Function de révélation et une URL signée de 60 s (règle 3, étape 6).
En 5c-2, la liste des photos ne montre que la date d'ouverture et l'état (« photo envoyée » ou
« envoi inachevé »).

## Relecture de sécurité (5c-2) : suites données

Verdict **NON BLOQUANT**.

- **N1** (une purge pouvait effacer une révision PLUS RÉCENTE, confirmée depuis un autre onglet,
  et perdre la photo) : corrigé. Seules les révisions strictement plus anciennes sont purgées, et
  la purge n'est planifiée que si l'item est encore à la révision confirmée.
- **N2** (jusqu'à 25 Mio en mémoire par requête, sans plafond de simultanéité) : corrigé par des
  places d'envoi par processus (`server/security/upload-slots.ts`) : 2 envois simultanés par
  compte, 8 en tout, prises avant de lire le corps (429 sinon). Un compteur par compte sur 24 h,
  tenu en base, est reporté au durcissement de l'étape 8 : les items créés restent plafonnés en
  base (200 par calendrier, 300 envois par 24 h), et chaque item n'accepte que deux fichiers.
- **N3** (un serveur malveillant pourrait resservir un item retiré, ou une ancienne révision, et le
  faire repartager à un destinataire ajouté) : réduit. Après un retrait, le navigateur pose le
  plancher de révision de l'item au maximum : `extendItemGrant` le refuse ensuite. **Limite
  assumée** : un autre appareil, ou des données du site effacées, n'ont pas cette mémoire ; la
  signature vérifiée reste celle du propriétaire, et seule une photo qu'il a lui-même envoyée peut
  être repartagée.
- **N4** (au remplacement, la date d'ouverture vient de la liste du serveur et est signée sans
  revérifier l'ancienne signature) : **limite assumée**, documentée. Un serveur malveillant
  pourrait faire signer une autre date au prochain remplacement ; le verrouillage temporel repose
  de toute façon sur le serveur (specs, section 5, règle 3), et la date signée est celle affichée
  au propriétaire. Une fonction composite de vérification préalable ajouterait une surface à
  `packages/crypto` sans gain réel tant que le serveur décide de l'ouverture.
- **N5** (photo préparée non effacée si le chiffrement échoue) : corrigé (`finally`).
- **N6** (dépôt accepté pour un item d'un calendrier supprimé, fichier orphelin) : corrigé, la
  lecture de l'item exclut les calendriers supprimés.
- **N7** (tests de sécurité de la route, règle 14) : écrits dans cette PR (unitaires et e2e).
- **N8** (règle 6) : `extendItemGrant` signalé dans la description de la PR.

## Alternatives écartées

- **URL d'envoi signées remises au navigateur** (prévu par l'ADR 0015) : CSP élargie à Supabase
  et règle 11 enfreinte (D3).
- **Relever `proxyClientMaxBodySize`** : toutes les pages accepteraient des corps de 26 Mo.
- **Rechiffrer les photos pour un destinataire ajouté** : coûteux, change les empreintes, sans
  gain de sécurité par rapport à D1.
- **Bibliothèque de décodage HEIC** : poids et surface d'attaque disproportionnés pour la bêta.

## Conséquences

- L'ADR 0015 est remplacé en partie (dépôt par URL d'envoi signées) ; une note l'indique en
  tête de l'ADR 0015.
- Le chemin complet d'une photo (préparation, chiffrement, dépôt, confirmation) est vérifiable en
  e2e, et la réécriture d'un fichier est refusée.
- Un item resté `pending` (onglet fermé ou coupure réseau pendant l'envoi) apparaît « envoi
  inachevé » : le propriétaire peut le retirer. La purge des items abandonnés reste à l'étape 8.
- Limite assumée : un destinataire ajouté **pendant** l'envoi d'une photo (entre la création de
  l'item et sa confirmation) n'a pas d'accès à cette photo ; « Partager les photos » le lui
  donne une fois l'item prêt. Un seul propriétaire envoie dans un calendrier : la fenêtre est
  courte.
- `packages/crypto` gagne `extendItemGrant` (règle 6).
