# 0047. Ajout d'un appareil par QR code depuis un appareil vérifié

- Statut : accepté (plan validé par Thibaut le 2026-12-17 : « Oui, lance la PR A avec tes
  recommandations » ; détails décidés par Claude). Met en œuvre l'« ajout d'un nouvel appareil :
  validation depuis un appareil existant » de SPECS §7 bis. Complète les ADR 0007 et 0011
  (sauvegarde par phrase, clés web), 0032 (passkey) et 0046 (kit de secours). Mis en œuvre sur le
  web : PR A (cryptographie et base), puis PR B (interface web et actions serveur, décision de
  Thibaut : « Lance la PR B avec tes recommandations »), voir
  [Mise en œuvre (PR B)](#mise-en-œuvre-pr-b).
- Date : 2026-12-17

## Contexte

Un nouvel appareil (navigateur, plus tard application mobile) obtient aujourd'hui les clés privées
du compte par la sauvegarde chiffrée, ouverte avec la phrase ou le kit (Argon2id) ou avec une
passkey (PRF). Quand un autre appareil du compte est déjà vérifié et à portée de main, ces
détours sont inutiles : Signal, WhatsApp ou 1Password lient un appareil en scannant un QR code.

Contraintes : le serveur ne voit jamais une clé privée en clair (règle 1) ; aucune primitive
maison (règle 2) ; aucune voie qui contourne la limite des remises de sauvegarde (5 par 24 h et par
compte, ADR 0032, D3).

## Décision

### D1. Parcours

1. La **cible** (nouvel appareil, connecté, non vérifié) tire une paire éphémère X25519
   (`crypto_kx_keypair`), ouvre un transfert chez le serveur avec sa clé publique et affiche un QR
   code : identifiant du transfert et clé publique.
2. La **source** (appareil vérifié du même compte) scanne le QR code. Elle obtient ainsi la clé de
   la cible **sans passer par le serveur**, tire sa propre paire éphémère et rejoint le transfert
   en publiant sa clé publique ; le serveur vérifie que la clé de la cible qu'elle présente est
   bien celle du transfert.
3. Chaque côté calcule les clés de session `crypto_kx` (source « client », cible « serveur »),
   puis, par BLAKE2b à clé (`crypto_generichash`) appliqué à la clé de session commune et à la
   transcription (domaine `lueur/device-transfer/v1`, compte, transfert, clé de la source, clé de
   la cible) : une clé de chiffrement et un **code de confirmation à 6 chiffres**. Les deux écrans
   affichent ce code.
4. L'utilisateur confirme **sur la source** que les codes sont identiques. Seulement alors, la
   source chiffre les clés privées du compte (XChaCha20-Poly1305, transcription en données associées ;
   enveloppe v1 de 169 octets, même taille que les sauvegardes) et la dépose.
5. L'utilisateur confirme aussi **sur la cible** que les codes sont identiques ; c'est cette
   confirmation-là qui protège la cible (D2). Seulement alors, la cible relève l'enveloppe (remise
   comptée, voir D3), la déchiffre, range les clés dans son coffre et signe le défi habituel : elle
   devient vérifiée, sans phrase ni passkey. Si l'utilisateur répond que les codes diffèrent, la
   cible annule le transfert sans le relever : aucune remise n'est consommée.

Sens retenu : la cible affiche, la source scanne. Cela marche avec un nouvel ordinateur sans
caméra et un téléphone déjà lié, le cas le plus courant. Le sens inverse pourra venir sur le même
protocole.

### D2. Pourquoi un code de confirmation

Le QR code garantit l'authenticité de la clé de la cible ; celle de la source arrive à la cible
par le serveur. Un serveur malveillant qui y substituerait sa propre clé établirait une session
avec la cible, mais la cible calculerait alors un secret de session différent de celui de la
source, donc un autre code. Le code est tiré du **secret** de session, et non des seules clés
publiques : le serveur ne peut pas chercher une clé qui donne le même code (il ignore le secret de
la vraie session). Une substitution n'aboutit donc qu'une fois sur un million, et chaque essai
coûte un nouveau transfert visible de l'utilisateur. Une substitution de la clé de la cible, elle,
est impossible sans altérer le QR code.

**La comparaison qui compte est celle de la cible**, et elle doit précéder la relève. La source ne
risque rien : elle chiffre pour la vraie clé de la cible, lue dans le QR code, que seul le nouvel
appareil peut ouvrir. La cible, elle, ouvrirait sans broncher une enveloppe forgée par un serveur
qui aurait substitué sa clé à celle de la source, et rangerait alors des clés connues de lui
(relecture de sécurité de la PR A, constat B1). L'interface (PR B) bloque donc la relève derrière
« Les codes sont identiques » sur la cible, et un test e2e dédié le prouve. La confirmation sur la source
sert l'ergonomie et l'alerte contre l'hameçonnage.

### D3. Serveur : relais limité, jamais de secret

Table `public.device_transfers`, RLS activée sans aucune politique : tout passe par des fonctions
`SECURITY DEFINER` appelées par des actions serveur (`service_role`), qui vérifient la session et
l'appareil (cible non vérifiée, source vérifiée, même compte, transfert non expiré). Le transfert
expire au bout de **5 minutes**, ne se rejoint, ne se scelle et ne se relève qu'**une fois** ;
l'enveloppe est effacée de la ligne dès qu'elle est relevée, et la maintenance purge les transferts
expirés ou terminés. Un transfert inconnu, d'un autre compte, expiré ou présenté avec une autre clé
de cible reçoit la même réponse (aucune énumération).

La relève compte dans le **budget commun des remises** (`key_backup_delivery`, 5 par 24 h et par
compte, avec la phrase et la passkey), et l'enveloppe n'est remise que si le jeu de clés actif est
toujours celui du moment du dépôt. Elle est journalisée (audit, sans contenu) ; l'action serveur
de relève envoie l'email d'alerte « nouvel appareil » sans contenu, comme les autres remises.

### D4. Cryptographie

Module `packages/crypto/src/device-transfer.ts` : `crypto_kx` (ajouté à l'interface
`SodiumBackend`, disponible dans `libsodium-wrappers-sumo`),
`crypto_generichash`, `crypto_aead_xchacha20poly1305_ietf`. La clé privée éphémère de la source et
les clés de session sont effacées dès le calcul ; la clé dérivée l'est par
`wipeDeviceTransferSession` à la fin du transfert. Des vecteurs figés
(`conformance/device-transfer-vectors.ts`) figent le code et l'enveloppe calculés par le web.

### D5. Web seulement pour l'instant

`react-native-libsodium` 1.7.0, la libsodium de l'application mobile, n'expose pas `crypto_kx` en
natif (relecture de sécurité de la PR A, constat N1). Décision de Thibaut (2026-12-17) : garder
`crypto_kx` et réserver le transfert au web. L'implémentation mobile de `SodiumBackend` déclare
`keyExchangeAvailable: false`, et le module refuse alors explicitement le transfert
(`OPERATION_FAILED`) ; la suite de conformité vérifie ce refus sur mobile. Le mobile vient après
la bêta : on y ouvrira le transfert quand la bibliothèque exposera `crypto_kx` (version amont ou
contribution), sans changer le protocole, et les vecteurs figés vérifieront alors l'interopérabilité.
Une construction de remplacement faite des seules primitives présentes en natif a été écartée :
elle reviendrait à assembler un échange de clés maison (règle 2).

## Alternatives écartées

- **`crypto_box_seal` vers la clé de la cible** : chiffre bien pour la cible, mais n'authentifie
  pas l'expéditeur ; un serveur pourrait sceller d'autres clés à la cible, sans qu'un code permette
  de le voir.
- **Code tiré des seules clés publiques** : le serveur, qui voit passer la clé de la source avant
  de répondre, pourrait chercher en un million d'essais une clé de remplacement donnant le même
  code.
- **Mettre l'enveloppe dans le QR code** (sens inverse, l'appareil vérifié affiche) : les clés
  chiffrées passeraient par une image affichée, photographiable ; et il faudrait de toute façon un
  canal de retour pour la clé de la cible.
- **Budget de remises séparé** : ouvrirait une voie de plus pour qui aurait pris la session d'un
  appareil vérifié ; le budget commun garde la même limite quel que soit le moyen.

## Conséquences

- Qui contrôle un appareil vérifié déverrouillé peut lier un nouvel appareil, comme il pourrait
  déjà lire les photos ; l'email d'alerte et la liste des appareils permettent de le voir et de
  révoquer.
- Hameçonnage : un tiers qui connaît le mot de passe pourrait envoyer une capture de son QR code en
  demandant de « scanner pour vérifier ». L'interface de la source dit clairement qu'elle ajoute
  un appareil au compte, affiche le nom et la date de connexion de l'appareil cible et exige la
  comparaison des codes, que le tiers devrait aussi transmettre (textes ci-dessous).
- Le module n'utilise aucune API Web ; le mobile le réutilisera tel quel une fois `crypto_kx`
  disponible dans sa libsodium (D5).

## Mise en œuvre (PR B)

Précisions apportées par la PR B, sans changer les décisions ci-dessus :

- **QR code** (`packages/core/src/devices/device-transfer.ts`) : texte versionné
  `LUEUR-T1:<transfert>:<clé publique base64url>`, données publiques seulement, sans adresse ni
  URL ; matrice par `uqr` (correction d'erreur M) ; le parseur ignore tout autre QR code. Les
  schémas Zod des six actions serveur y sont aussi, pour le futur client mobile.
- **Compteur `device_transfer_poll`** (migration `20261219090000`) : la cible interroge le
  transfert toutes les 2 s, soit environ 150 appels par transfert, que `device_transfer` (30 par
  heure et par IP) ne peut pas absorber sans affaiblir la limite des ouvertures. Compteur dédié,
  par IP seulement, 600 par heure (verrou de 15 minutes doublé, plafonné à 1 h, comme
  `item_view`), pour l'interrogation, le dépôt et l'annulation. L'ouverture et la jonction restent
  sur `device_transfer` (30 par heure et par IP), la relève sur `key_backup_delivery` par IP.
- **Alerte dédiée `device_transfer_delivered`** plutôt que `key_backup_delivered` : le texte de
  cette dernière dit que la sauvegarde ne s'ouvre qu'avec la phrase, ce qui serait faux ici.
  Envoyée après chaque relève réussie (« Un appareil de votre compte Lueur vient d'en ajouter un
  nouveau en scannant son QR code »), elle échappe au plafond `security_email` comme
  `key_backup_delivered` : chaque remise est déjà bornée en base par le budget commun.
- **Textes de l'écran de la source contre l'hameçonnage** : après la jonction et avant la
  comparaison, « Vous allez donner à « nom », connecté le …, un accès complet à votre compte et à
  vos photos. Ne continuez que si c'est votre appareil et qu'il est devant vous. Si quelqu'un vous
  a envoyé ce QR code, arrêtez. » Le nom et la date viennent de la base, pas du QR code.
- **Contrôle de cohérence sur la cible** : après ouverture de l'enveloppe, les clés publiques des
  clés reçues doivent être celles du jeu actif renvoyé par la relève ; sinon les clés privées
  ouvertes sont effacées et rien n'est enregistré. Il n'arrête pas un serveur malveillant (qui
  fournit aussi ces clés publiques : c'est le code qui le trahit, D2) ; il attrape une enveloppe
  incohérente (bogue, ancien jeu). Suivi N5 de la relecture de la PR B, fait dans une PR
  `packages/crypto` dédiée : `openDeviceTransfer` (comme les deux autres restaurations) vérifie
  aussi que chaque clé publique est celle de sa clé privée (`assertKeyPairsConsistent`).
- **Secrets effacés** : sur la cible, la clé privée éphémère dès la session établie, la session à
  la fin, à l'annulation ou au démontage de l'écran (le transfert est alors annulé) ; sur la
  source, la copie des clés privées lue dans le coffre dès le scellement, la session au dépôt, à
  l'annulation ou au démontage.
- **Test e2e** (`apps/web/e2e/device-transfer.spec.ts`) : deux navigateurs, caméra simulée ; il
  prouve qu'aucune remise n'a lieu avant la confirmation sur la cible (aucun email de remise tant
  qu'elle n'a pas confirmé, même enveloppe déposée) et que « Les codes sont différents » annule.
