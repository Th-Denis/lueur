# 0016. Écrans web des calendriers et des destinataires

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30
- Complété par l'[ADR 0017](0017-envoi-des-photos-web.md) (5c-2) : les fichiers chiffrés ne passent
  pas par des URL d'envoi signées, mais par une route de notre origine (D3).

## Contexte

L'[ADR 0015](0015-calendriers-items-stockage.md) a posé, à l'étape 5b, la base des calendriers,
des items et du stockage, ainsi que le format chiffré des titres. Aucune route ni aucun écran ne
les utilisait encore. L'étape 5c branche le site web sur ces fonctions.

Elle porte deux sujets de taille et de risque très différents :

- **les calendriers et leurs destinataires** : titre chiffré dans le navigateur, création,
  renommage, suppression, ajout et retrait de destinataires ;
- **les photos** : traitement de l'image sur l'appareil (EXIF, redimensionnement, miniature),
  chiffrement, URL d'envoi signées, envoi en deux temps, remplacement, retrait, purge du stockage.

Suites de la relecture de sécurité de 5b à traiter en 5c : N6 (URL d'envoi sans `upsert`, test e2e
de réécriture refusée) et N10 (titre sans caractère de contrôle ni marque bidirectionnelle,
affichage isolé).

## Décision

### D1. Deux PR : 5c-1 calendriers, 5c-2 photos

Comme pour les étapes 3 et 4, une PR par sujet relisible d'un seul tenant :

- **5c-1** (cette PR) : calendriers et destinataires. N10 y est traité.
- **5c-2** : photos (traitement, chiffrement, envoi, remplacement, retrait, purge), avec N6 et les
  clés d'items d'un destinataire ajouté à un calendrier qui a déjà des photos
  (`public.add_item_keys`).

### D2. Identifiants UUID v7 générés par le client, dans `@lueur/core`

L'identifiant du calendrier est signé avec son titre : le client doit le connaître avant
d'appeler la base (ADR 0015). Il est produit par `generateUuidV7` de `@lueur/core`, une fonction
pure qui reçoit l'heure et une source d'aléa. Cette source est l'aléa de libsodium, exposé par
`LueurCrypto.randomBytes` (seul ajout à `packages/crypto`, règle 6) : la règle 2 réserve tout aléa
à `packages/crypto`, et le lint interdit l'objet global `crypto` ailleurs. L'identifiant n'est pas
un secret ; la base le vérifie (`private.is_uuid_v7`) et refuse un identifiant déjà pris.

Alternative écartée : une dépendance (`uuid`). Une vingtaine de lignes ne justifient pas une
dépendance de plus (règle 9).

### D3. Titre : validation Zod dans le navigateur, octets scellés côté serveur

Le serveur ne voit jamais le titre en clair (règle 1). Les deux côtés valident donc des choses
différentes (règle 13) :

- **dans le navigateur**, `calendarTitleSchema` (`@lueur/core`) : espaces retirés aux extrémités,
  forme Unicode NFC, 1 à 80 caractères, 254 octets UTF-8 au plus (limites du format,
  `packages/crypto`), et **refus des caractères de contrôle (`\p{Cc}`), des marques
  bidirectionnelles (U+061C, U+200E, U+200F, U+202A à U+202E, U+2066 à U+2069), des caractères
  invisibles (U+200B, U+2060 à U+2064, U+FEFF, étiquettes U+E0000 à U+E007F), des séparateurs de
  ligne et de paragraphe, et des moitiés de paires de substitution** (relectures 5b N10 et 5c-1
  N3). Un titre trompeur (un nom « retourné » par U+202E) ne peut donc pas être créé depuis Lueur ;
- **sur le serveur**, les schémas des actions bornent la forme : identifiants UUID v7, copie
  scellée de 304 octets, signature de 64 octets, révision entière, au plus 30 copies.

Un client modifié pourrait sceller un titre qui contourne `calendarTitleSchema`. L'affichage isole
donc toujours le titre (`<bdi>`, `unicode-bidi: isolate`) : ses marques ne débordent pas sur le
texte voisin.

### D4. Ne jamais sceller pour une clé changée, épinglage sur l'appareil

Le navigateur scelle le titre avec la clé publique de chaque contact, lue sur le serveur. Avant de
sceller, il recalcule l'état de vérification du contact avec la clé de son coffre local (comme sur
« /contacts », ADR 0013), puis le confronte aux **clés épinglées sur cet appareil**
(`contacts/interface/key-pins.ts`, relecture de sécurité 5c-1, B1) :

- une vérification valide (signée par la clé du coffre local, donc infalsifiable par le serveur)
  épingle les clés actuelles comme **vérifiées** ;
- un contact jamais vu, sans vérification : ses clés sont épinglées **non vérifiées** (confiance à
  la première utilisation). Il peut recevoir une copie ; il est signalé à côté de son pseudo, avec
  un lien vers la vérification. Exiger la vérification en personne avant tout partage rendrait la
  bêta entre amis impraticable ;
- **clé changée** : la vérification du serveur ne vaut plus pour les clés actuelles, OU le serveur
  ne présente plus de vérification pour un contact épinglé vérifié (vérification effacée), OU les
  clés d'un contact épinglé non vérifié ont changé en silence. Le scellement est alors refusé :
  le destinataire ne peut pas être ajouté et le renommage est bloqué. Seule une nouvelle
  vérification en personne lève ce blocage ;
- **clés illisibles** : refus.

Pourquoi l'épinglage : sans lui, un serveur malveillant pouvait effacer la vérification d'un
contact (qui redevenait « non vérifié »), puis substituer sa propre clé et recevoir le titre (et, en
5c-2, la clé des photos). Le même état s'affiche sur « /contacts » : c'est l'alerte « la clé d'un
contact a changé » des specs (section 4).

Les épingles ne contiennent que des identifiants et des clés publiques, dans `localStorage`, une
entrée par compte et par contact, relue à chaque lecture : deux onglets qui épinglent chacun un
contact ne s'écrasent pas. Limite assumée : un autre navigateur, ou des données du site effacées, repartent de zéro
(première utilisation). Le serveur ne peut pas imposer cette règle : elle est appliquée par le
navigateur et testée.

### D5. Plus haute révision vue, retenue dans le navigateur

`openCalendarTitle` refuse une copie plus ancienne que la plus haute révision vue (anti-rejeu,
ADR 0015). Le navigateur la retient dans `localStorage`, par compte et par calendrier. Ce n'est
pas un secret : seulement des identifiants et des entiers. Une copie refusée
(`STALE_REVISION`, signature fausse, copie d'un autre calendrier) s'affiche comme « titre
illisible », sans détail.

Le plancher n'est relevé qu'après une ouverture réussie (signature vérifiée) ou une écriture
réussie de l'appareil lui-même : une révision forgée par le serveur ne peut pas bloquer les titres.

Limites assumées : le plancher est propre à chaque navigateur (un nouvel appareil part de 1), et
effacer les données du site le remet à zéro. Le serveur pourrait alors resservir une copie plus
ancienne, mais toujours signée par le propriétaire. L'étape 7 devra reprendre le même mécanisme
pour les destinataires.

### D6. Lectures sous RLS, écritures par les fonctions `service_role`

Même répartition qu'aux étapes 4b et 4c :

- les pages lisent sous le JWT de l'utilisateur : la RLS décide de ce qu'il voit ;
- les actions serveur tirent l'identité et la session du JWT vérifié (jamais du corps), exigent
  l'étape MFA, valident par Zod, puis consomment le compteur par IP `calendar_change` (1 000 par
  24 h) avant chaque appel d'une fonction d'écriture ;
- les codes d'erreur de la base deviennent une liste fermée : `invalid_input` (22023),
  `forbidden` (42501), `not_found` (P0002), `stale` (40001 : recharger la page),
  `limit_reached` (23514), `throttled`, `unavailable` (toute autre erreur), auxquels s'ajoutent
  les refus de session `not_signed_in` et `mfa_required`. Aucun détail de la base n'atteint le
  client ni un journal (règle 5).

### D7. Écrans

- **« /calendriers »** : liste des calendriers du compte, titres ouverts dans le navigateur, et
  formulaire de création.
- **« /calendriers/[identifiant] »** : renommer, gérer les destinataires (ajout parmi les
  contacts, retrait), supprimer avec confirmation.
- Lien depuis « /espace ». Style de la piste A (ADR 0014), sans nouvelle dépendance.

Les calendriers reçus (vue destinataire) viennent à l'étape 7.

### D8. Traces locales effacées avec le coffre

Les épingles (D4) et les révisions (D5) révèlent l'identifiant du compte et de ses contacts. La
déconnexion avec l'option « appareil partagé », qui efface déjà le coffre (ADR 0011), les efface
aussi (relecture 5c-1, N5). Sans cette option, elles restent, comme le coffre : elles sont la
mémoire qui protège l'appareil.

## Relecture de sécurité (5c-1) : suites données

Verdict initial **BLOQUANT** (B1), levé par les corrections ci-dessous.

- **B1** (vérification effacée puis clé substituée) : corrigé par l'épinglage sur l'appareil (D4).
- **N1** (documentation de la source d'aléa) : corrigée (D2, `uuid-v7.ts`).
- **N2** (`randomBytes` sans `guardRandom`) : corrigé ; une panne de la source d'aléa devient une
  `CryptoError` `RANDOM_SOURCE_UNAVAILABLE`, comme les autres tirages.
- **N3** (caractères bidirectionnels écrits en littéral dans le source, liste incomplète) :
  échappements `\u{…}` ; ajout de U+200B, U+2060 à U+2064, U+FEFF, U+2028, U+2029 et des
  étiquettes U+E0000 à U+E007F. Les drapeaux de subdivision (écrits avec des étiquettes) sont donc
  refusés dans un titre.
- **N4** (tests) : écrits par test-writer dans cette PR (unitaires et e2e).
- **N5** (traces locales après déconnexion) : D8.
- **N6** (plancher de révision) : choix confirmé ; limites ajoutées à D5 et à SECURITY.md.

## Contre-relecture de sécurité (5c-1) : suites données

Verdict **NON BLOQUANT** après les corrections ci-dessus. Constats de la contre-relecture (préfixe
CR pour les distinguer de ceux de la première relecture) :

- **CR-N1** (`SECURITY.md` encore muet sur l'épinglage) : corrigé.
- **CR-N2** (perte d'écriture entre onglets : toutes les épingles d'un compte dans une seule
  entrée réécrite en bloc) : corrigé, une entrée de stockage par contact, relue à chaque lecture,
  avec un test « deux onglets ».
- **CR-N3** (un état « vérifié » remplace l'épingle sans condition : un serveur qui représenterait
  un ancien jeu de clés avec son ancienne signature écraserait une épingle plus récente) : sans
  objet tant qu'aucune rotation de clés n'existe. C'est la limite 4c N1 déjà consignée ; la
  condition bloquante de l'étape qui introduira la rotation reste valable.
- **Question tranchée en autonomie** : la clé changée d'un contact NON vérifié bloque tout partage
  jusqu'à une vérification en personne, sans bouton « accepter la nouvelle clé ». C'est le choix
  le plus sûr ; à revoir après la bêta si la friction est réelle.

## Alternatives écartées

- **Une seule PR 5c** : trop grosse pour une relecture de sécurité sérieuse.
- **Une dépendance `uuid`** : voir D2.
- **Exiger un contact vérifié** pour l'ajouter : sûr, mais bloquant pour la bêta (D4).
- **Retenir la révision dans IndexedDB** : plus robuste en apparence, mais effacé dans les mêmes
  cas que `localStorage` ; aucun gain.

## Conséquences

- Le titre ne transite qu'en copies scellées ; ni la page ni une action serveur ne le reçoivent en
  clair.
- Un renommage rescelle le titre pour chaque destinataire : il échoue si la clé d'un destinataire
  a changé. Le propriétaire doit revérifier ce contact, ou le retirer.
- Supprimer un calendrier est définitif (suppression logique, purge à l'étape 8).
- La limite « effacement d'une vérification par le serveur » de l'étape 4c (SECURITY.md) est
  levée par l'épinglage (D4), dans les limites d'un état propre à chaque navigateur.
