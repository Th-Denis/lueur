# 0007. Format cryptographique v1 et bibliothèques libsodium

- Statut : accepté (décisions validées par Thibaut le 2026-11-28)
- Date : 2026-11-28

## Contexte

Les specs (section 4) imposent libsodium : `libsodium-wrappers-sumo` sur le web,
`react-native-libsodium` sur mobile, et `secretstream` pour les gros fichiers. Le plan (étape 2)
demande une preuve que le web et le mobile produisent et lisent les mêmes octets.

Vérifié avant de coder (novembre 2026) :

- `react-native-libsodium` 1.7.0 n'expose qu'une partie de libsodium : ni `crypto_secretstream_*`
  (contribution ouverte, non fusionnée), ni `memzero`, ni `memcmp`, ni données associées binaires
  pour l'AEAD (chaînes uniquement), ni SHA-256 ;
- il expose en revanche XChaCha20-Poly1305 (AEAD), `crypto_box_seal`, Ed25519, Argon2id et BLAKE2b.

## Décision

**Bibliothèques**

- Web et Node : `libsodium-wrappers-sumo` 0.8.4 (libsodium 1.0.22 en WebAssembly).
- iOS et Android : `react-native-libsodium` 1.7.0 (libsodium natif par JSI).
- Une interface commune (`SodiumBackend`) limitée à l'**intersection** des deux, choisie par Metro
  grâce à l'extension `.native.ts`. Une fonction absente du mobile ne peut pas être utilisée.

**Formats (version 1)**

| Donnée                | Construction                                                                                              | Liée à                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Photo, miniature      | XChaCha20-Poly1305 IETF en un bloc, clé de contenu aléatoire par item et par révision, nonce de 24 octets | `lueur/media/v1\|<itemId>\|<révision>\|photo\|thumbnail`                                                                                        |
| Clé de contenu        | `crypto_box_seal` pour chaque destinataire et pour l'expéditeur                                           | (couverte par la signature du destinataire)                                                                                                     |
| Authenticité          | Ed25519 détachée, **une par destinataire**, sur un message canonique (champs préfixés de leur longueur)   | item, révision, calendrier, expéditeur, `reveal_local`, type, empreintes BLAKE2b-256 des fichiers, destinataire, empreinte de sa clé enveloppée |
| Sauvegarde des clés   | Argon2id (3 passes, 64 Mio, sel de 16 octets) → XChaCha20-Poly1305                                        | `lueur/key-backup/v1\|<userId>`                                                                                                                 |
| Empreinte de sécurité | BLAKE2b-256, 6 groupes de 5 chiffres (≈ 99 bits) ; numéro de couple = codes triés                         | identifiant du compte et ses deux clés publiques                                                                                                |

Chaque enveloppe commence par un octet de version. Chaque usage a un contexte propre (séparation
de domaine).

**API offerte aux applications** : `sealItem` (chiffrer, envelopper, signer pour chaque
destinataire, effacer la clé de contenu) et `openItemMedia`, dont l'ordre est imposé :

0. paramètres bien formés (dont le fichier demandé), fichier de taille bornée avant d'être haché ;
1. l'accès reçu est bien le mien ;
2. la signature est valide ;
3. l'item signé est celui attendu par l'application (`expected` : item, calendrier, expéditeur) ;
4. la révision n'est pas plus ancienne que `minimumRevision`, **obligatoire** (1 si l'appareil
   n'a encore rien vu) ;
5. le fichier reçu a l'empreinte signée ;
6. ouverture de la clé, déchiffrement, effacement.

Les fonctions élémentaires restent internes au paquet : il est impossible de déchiffrer sans
vérifier.

**Décisions issues de la relecture de sécurité** (validées par Thibaut le 2026-11-28) :

- **N1, une signature par destinataire** : chacun vérifie avec sa seule clé enveloppée, sans voir
  les autres destinataires. Écart avec les specs (section 6, `items.signature`) : la signature est
  stockée dans `item_keys`, avec la clé enveloppée.
- **N3, numéro de révision** dans la signature et dans les données associées. L'application retient
  la plus haute révision vue par item et refuse une version plus ancienne (`STALE_REVISION`).
- **N4, empreintes des fichiers signées** : la miniature est vérifiable sans télécharger la photo.
- **N2, API composite** décrite ci-dessus.
- **N8, identifiant du compte dans l'empreinte de sécurité** : un compte qui recopierait les clés
  d'un autre n'afficherait pas le même code.
- Corrigés sans arbitrage :
  - borne haute de taille au déchiffrement (25 Mio + en-tête) ;
  - plafond mémoire d'Argon2id ramené à 256 Mio ;
  - dates de révélation impossibles refusées ;
  - écran de conformité retiré du bundle de production.

**Décisions issues de la deuxième relecture de sécurité** (format révisé, validées par Thibaut le
2026-11-28) :

- **Contexte attendu obligatoire** : sans lui, un serveur malveillant pouvait servir, pour une
  case, un autre item authentique du même expéditeur (autre jour, autre calendrier), ou un item
  réellement signé par un tiers présenté comme expéditeur. `openItemMedia` compare désormais
  `itemId`, `calendarId` et `senderId` signés au contexte affiché (`INVALID_SIGNATURE`).
- **`minimumRevision` obligatoire** : un champ facultatif s'oublie, et l'anti-rejeu disparaît sans
  bruit. Limite assumée (SECURITY.md) : un appareil neuf ne détecte pas le rejeu d'une révision
  remplacée avant d'avoir vu la plus récente.
- Corrigés sans arbitrage : fichier demandé validé avant toute opération, taille bornée avant le
  calcul d'empreinte, aléa protégé (`RANDOM_SOURCE_UNAVAILABLE`), derniers appels libsodium
  protégés, sauvegarde ou paramètres absents refusés par une erreur typée, comparaison non
  constante des empreintes justifiée (données publiques, `memcmp` absent du mobile).
- Transmis à l'étape 5 (data-architect) : `items.reveal_local` doit refuser les fractions de
  seconde, puisque la date est signée à la seconde (DATA_MODEL.md).

**Décisions validées**

1. **AEAD en un seul bloc** au lieu de `secretstream` pour la V1 : une photo redimensionnée
   (2 048 px) pèse quelques Mo et tient en mémoire. Le découpage maison en morceaux est exclu.
   Mise à jour ([ADR 0037](0037-videos-courtes.md)) : les vidéos courtes (50 Mio au plus) restent elles aussi en un bloc ;
   `secretstream` (format v2) n'arrivera que si de longs fichiers le justifient et que le mobile
   le prend en charge.
2. **Phrase de récupération générée par l'application**, et non choisie par l'utilisateur (écart
   assumé avec les specs) : 12 mots tirés uniformément dans la liste française BIP39 de 2 048 mots,
   soit 132 bits. Pas de somme de contrôle (elle exigerait SHA-256, absent du mobile) : un mot
   inconnu est refusé, et une phrase fausse fait échouer l'authentification de la sauvegarde.
   Saisie tolérante aux accents et aux majuscules (les 2 048 mots restent distincts sans accents).
   Un mot peut apparaître deux fois : c'est normal pour un tirage uniforme (environ 3 % des
   phrases), et une phrase saisie avec un doublon est acceptée.
3. **Argon2id à 3 passes et 64 Mio**, au-dessus du minimum OWASP. Ce sont aussi les minimums
   acceptés à la restauration, avec des plafonds (10 passes, 256 Mio) contre un serveur qui
   tenterait de bloquer l'appareil (plafond mémoire abaissé de 512 à 256 Mio après la relecture
   de sécurité, pour les téléphones modestes). Paramètres stockés avec chaque sauvegarde.
4. **Preuve de compatibilité** : la même suite de conformité (vecteurs officiels et vecteurs
   d'interopérabilité produits par le web et figés dans le dépôt) tourne dans Node et dans
   Chromium en CI, et dans l'app Expo sur l'émulateur Android en local. Un job Android en CI
   viendra à l'étape 10.

Les erreurs inattendues de libsodium pendant un chiffrement, une signature, un calcul d'empreinte
ou une dérivation (mémoire insuffisante, par exemple) sont converties en `CryptoError`
`OPERATION_FAILED`, sans jamais relayer l'erreur d'origine (règle 5).

## Alternatives écartées

- **Découper les fichiers en morceaux AEAD** : c'est réinventer `secretstream` (troncature,
  réordonnancement), donc une construction maison.
- **Une seule paire Ed25519 convertie en X25519** : possible, mais lie la sécurité des deux usages.
- **BIP39 complet avec somme de contrôle** (`@scure/bip39`) : introduirait SHA-256 hors de
  libsodium. Seule la liste de mots de ce paquet est utilisée.
- **Phrase choisie par l'utilisateur** : entropie humaine trop faible face à une attaque hors ligne
  sur la sauvegarde stockée par le serveur.

## Conséquences

- La taille d'un média chiffré est bornée à 25 Mio.
- Un changement de format exige une nouvelle version et de nouveaux vecteurs ; les encodages v1 sont
  figés par des tests (instantanés des messages signés, des empreintes et de la liste de mots).
- Sur mobile, l'effacement des secrets en mémoire est un remplissage de zéros, sans garantie (aucun
  moteur JavaScript n'en offre).
- `react-native-libsodium` livre des binaires libsodium précompilés : un risque de chaîne
  d'approvisionnement accepté, documenté dans SECURITY.md, à réévaluer avant la publication sur les
  stores (étape 10).
- Un correctif pnpm (`patches/react-native-libsodium@1.7.0.patch`) corrige la compilation Android
  sous Windows (chemin passé à CMake avec des antislashs). Sans effet sous Linux et macOS ; à
  proposer en amont et à retirer quand une version corrigée sera publiée.
