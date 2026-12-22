# @lueur/crypto

Toute la cryptographie de Lueur, et uniquement ici (règle 2 du [CLAUDE.md](../../CLAUDE.md),
vérifiée par ESLint). Toutes les opérations passent par libsodium ; aucune primitive n'est écrite
à la main. Décisions et format : [ADR 0007](../../docs/adr/0007-format-cryptographique-v1.md).

> Toute modification de ce paquet doit être signalée explicitement dans la description de la PR
> (règle 6) et relue par le sous-agent `security-reviewer`.

## Bibliothèques

| Plateforme   | Bibliothèque                                          | Fichier                        |
| ------------ | ----------------------------------------------------- | ------------------------------ |
| Web, Node    | `libsodium-wrappers-sumo` 0.8.4 (WebAssembly)         | `src/sodium/backend.ts`        |
| iOS, Android | `react-native-libsodium` 1.7.0 (libsodium natif, JSI) | `src/sodium/backend.native.ts` |

Metro choisit `backend.native.ts` sur mobile grâce à l'extension `.native.ts`. Les deux
implémentent l'interface `SodiumBackend` (`src/sodium/sodium-backend.ts`), limitée aux fonctions
présentes **dans les deux** : une fonction absente du mobile ne peut pas être utilisée par erreur
sur le web.

Exceptions étroites et documentées, toutes dans ce paquet :

- le nonce CSP du site (`@lueur/crypto/csp-nonce`) utilise `crypto.getRandomValues`
  ([ADR 0004](../../docs/adr/0004-nonce-csp-web-crypto.md)) ;
- le secret d'appel de l'Edge Function `reveal-item` (`@lueur/crypto/shared-secret`) est comparé en
  temps constant par HMAC-SHA-256 de WebCrypto, le runtime Deno n'embarquant pas libsodium
  ([ADR 0052](../../docs/adr/0052-revelation-reservee-au-serveur.md)) ;
- le SHA-1 de la requête Have I Been Pwned est calculé par `node:crypto`
  (`src/server/hibp.ts`, [ADR 0009](../../docs/adr/0009-authentification-web-serveur.md)) ;
- le coffre local du navigateur chiffre les clés privées par AES-GCM de WebCrypto, seul capable
  de créer une clé non extractable (`src/web/key-vault.ts`,
  [ADR 0011](../../docs/adr/0011-cles-web-coffre-local-et-defi-signe.md)). Le nonce y est tiré
  par libsodium. Depuis l'[ADR 0027](../../docs/adr/0027-phrase-de-recuperation-plus-tard.md), un
  troisième emplacement, `recovery-phrase`, y garde de la même façon la phrase de récupération
  notée « plus tard » (12 index de mots, liés à la clé publique de signature du jeu sauvegardé ;
  rendue seulement si ce jeu est le jeu actif). Aucune primitive nouvelle ;
- le jeton VAPID du web push est signé ES256 (ECDSA P-256) par `node:crypto`, libsodium n'ayant
  pas P-256 (`src/server/vapid.ts`, [ADR 0021](../../docs/adr/0021-notifications-web-push.md),
  D1, validée par Thibaut le 2026-11-30). Portée : tirer une paire de clés, vérifier leur
  appariement, signer le jeton ; aucun chiffrement de contenu (les notifications sont vides) et
  aucune donnée d'utilisateur protégée par cette clé.

## Points d'entrée

| Import                      | Contenu                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lueur/crypto`             | API publique (`loadLueurCrypto`), types, `CryptoError`                                                                                          |
| `@lueur/crypto/server`      | Serveur Node seulement : pseudonymisation, cookie d'appareil, HIBP, codes MFA, défis d'appareil, secret des routes internes, jeton VAPID (7b-2) |
| `@lueur/crypto/web`         | Navigateur seulement : coffre local des clés privées (`openBrowserKeyVault`, IndexedDB, 3c-1 ; phrase à noter, ADR 0027)                        |
| `@lueur/crypto/conformance` | Suite de conformité (`runConformanceSuite`), tests seulement                                                                                    |
| `@lueur/crypto/csp-nonce`   | `generateCspNonce`, pour le proxy Next.js                                                                                                       |

## API publique

```ts
import { loadLueurCrypto, CryptoError } from '@lueur/crypto';

// Une fois au démarrage : charge libsodium (WebAssembly ou natif). Ensuite, tout est synchrone.
const crypto = await loadLueurCrypto();
```

| Méthode                             | Rôle                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `generateUserKeyPairs()`            | Paires X25519 (chiffrement) et Ed25519 (signature) d'un nouvel utilisateur  |
| `getPublicKeys(keys)`               | Clés publiques à publier dans `user_keys`                                   |
| `sealItem(input)`                   | Chiffre la photo ou vidéo et la miniature, enveloppe la clé, signe          |
| `openItemMedia(input)`              | Vérifie puis déchiffre la photo ou vidéo, ou la miniature                   |
| `extendItemGrant(input)`            | Donne l'accès à un item existant à un destinataire ajouté (5c-2)            |
| `computeKeyFingerprint(identity)`   | Empreinte de sécurité : 6 groupes de 5 chiffres                             |
| `computeSafetyNumber(mine, theirs)` | Numéro de sécurité d'un couple, identique sur les deux appareils            |
| `generateRecoveryPhrase()`          | 12 mots de la liste française BIP39, générés par l'application              |
| `pickRecoveryPhraseCheck()`         | 3 positions distinctes à faire ressaisir, tirées sans biais (3c-1)          |
| `normalizeRecoveryPhrase(phrase)`   | Valide une phrase saisie (accents et majuscules tolérés)                    |
| `createKeyBackup(input)`            | Chiffre les clés privées pour le serveur (Argon2id puis XChaCha20-Poly1305) |
| `restoreKeyBackup(input)`           | Restaure les clés privées à partir de la sauvegarde et de la phrase         |
| `signDeviceChallenge(challenge, k)` | Signe le défi de vérification de l'appareil (Ed25519, 3c-1)                 |
| `signContactVerification(s, k)`     | Signe la vérification des clés d'un contact (Ed25519, 4c)                   |
| `verifyContactVerification(s, ...)` | Revérifie cette signature avec la clé du coffre local ; `false` si invalide |
| `sealCalendarTitle(input)`          | Remplit, scelle et signe le titre d'un calendrier pour chaque membre (5b)   |
| `openCalendarTitle(input)`          | Vérifie puis ouvre ma copie du titre d'un calendrier (5b)                   |
| `randomBytes(length)`               | Octets aléatoires de libsodium, 1 à 1 024 (identifiants UUID v7, 5c-1)      |
| `wipe(buffer)`                      | Efface au mieux un tampon contenant un secret                               |

### Aléa pour les identifiants (5c-1)

`randomBytes` expose `randombytes_buf` de libsodium
([documentation](https://doc.libsodium.org/generating_random_data)) pour une seule raison : les
parties aléatoires des UUID v7 tirés par le client (`generateUuidV7` de `@lueur/core`, qui reçoit
l'aléa en paramètre pour rester indépendant de toute plateforme). L'identifiant d'un calendrier
est signé avec son titre : le client doit le connaître avant l'appel à la base. La règle 2
réserve tout aléa à ce paquet, et le lint interdit l'objet global `crypto` ailleurs
([ADR 0016](../../docs/adr/0016-ecrans-calendriers-web.md), D2).

- Le tirage passe par `guardRandom` : une panne du générateur devient une `CryptoError`
  `RANDOM_SOURCE_UNAVAILABLE`, comme pour les autres tirages du paquet.
- Une longueur qui n'est pas un entier de 1 à 1 024 lève une `RangeError` (erreur de
  programmation, pas une `CryptoError`).
- Jamais pour une clé : les clés sont tirées par les fonctions qui les utilisent.

```ts
const calendarId = generateUuidV7((bytes) => bytes.set(crypto.randomBytes(bytes.length)));
```

### Vérification des clés d'un contact (4c)

Après comparaison en personne du numéro de sécurité, le propriétaire signe sur son appareil le
message `lueur/contact-verification/v1`, identifiant du propriétaire, identifiant du contact, clé
X25519 et clé Ed25519 du contact (chaque champ préfixé de sa longueur). Le serveur ne fait que
stocker la signature ; c'est l'appareil qui décide, à chaque affichage, en revérifiant avec la clé
publique de signature lue dans son **coffre local** et les clés **actuelles** du contact
([ADR 0013](../../docs/adr/0013-contacts-et-invitations.md)).

- `encodeContactVerification` refuse un propriétaire égal au contact (`INVALID_INPUT`).
- `verifyContactVerification` ne lève jamais pour une donnée venue du serveur (signature,
  identifiants, clés du contact) : toute forme inattendue vaut `false` (échec fermé). Seule une
  clé du propriétaire mal formée, venue du coffre local, lève `INVALID_INPUT`.
- Limite : le message ne dit pas quel jeu de clés du contact est le plus récent ; la parade est
  une condition bloquante de l'étape qui introduira la rotation des clés (ADR 0013, conséquences).

### Titre d'un calendrier (5b)

Le titre est une donnée privée : le serveur ne doit jamais le lire
([ADR 0015](../../docs/adr/0015-calendriers-items-stockage.md), `src/calendar-title.ts`).

`sealCalendarTitle` reçoit le calendrier, le propriétaire, la révision du titre (1 à la création,
+1 à chaque renommage), le titre en clair, les membres (propriétaire compris, pour qu'il puisse
relire son titre) et la clé privée de signature du propriétaire. Pour chaque membre :

1. le titre (1 à 80 caractères, 254 octets UTF-8 au plus) est rempli à **256 octets** : 2 octets
   de longueur, le texte, des zéros. Le serveur n'apprend pas sa longueur ;
2. `crypto_box_seal` avec la clé X25519 du membre : scellé de **304 octets** exactement
   (`SEALED_CALENDAR_TITLE_BYTES`, imposé aussi par un `CHECK` en base) ;
3. signature Ed25519 du propriétaire sur `lueur/calendar-title/v1`, calendrier, propriétaire,
   révision (4 octets), membre et empreinte BLAKE2b-256 du scellé : une « sealed box »
   n'authentifiant pas son auteur, c'est la signature qui empêche le serveur de fabriquer un titre
   ou de servir celui d'un autre calendrier.

Il renvoie une copie `{ memberId, sealedTitle, signature }` par membre, dans l'ordre reçu ; un
membre en double ou une liste vide donnent `INVALID_INPUT`.

`openCalendarTitle` impose l'ordre des vérifications :

1. les paramètres de l'application sont bien formés (`INVALID_INPUT`) ;
2. la copie reçue est bien la mienne (`INVALID_SIGNATURE`) ;
3. la signature du propriétaire couvre le calendrier et le propriétaire **attendus** (`expected`),
   la révision reçue, moi et ce scellé (`INVALID_SIGNATURE`) ;
4. la révision n'est pas plus ancienne que `minimumTitleRevision` (obligatoire : plus haute
   révision vue sur l'appareil, ou 1 ; `STALE_REVISION`) ;
5. ouverture du scellé, puis contrôle strict du remplissage (longueur, zéros, UTF-8 valide) ;
   toute erreur donne `DECRYPTION_FAILED`, sans distinguer les cas (aucun oracle) ;
6. effacement du bloc ouvert.

Limite : comme pour les items, un appareil neuf (sans révision retenue) ne détecte pas qu'un
serveur lui sert un ancien titre correctement signé. Sur le web, la plus haute révision vue est
retenue dans le `localStorage` du navigateur depuis 5c-1 (ADR 0016, D5).

### Étiquettes de séparation de domaine

Définies dans `src/constants.ts` (`DOMAIN`) ; chaque usage d'une clé ou d'une signature commence
par la sienne, si bien qu'aucune signature ne peut être présentée comme preuve d'autre chose.

| Étiquette                       | Usage                                          |
| ------------------------------- | ---------------------------------------------- |
| `lueur/media/v1`                | Chiffrement des fichiers                       |
| `lueur/key-backup/v1`           | Sauvegarde chiffrée des clés                   |
| `lueur/item-signature/v1`       | Signature d'un item par l'expéditeur           |
| `lueur/fingerprint/v1`          | Empreintes et numéro de sécurité               |
| `lueur/device-challenge/v1`     | Défi de vérification d'un appareil (3c-1)      |
| `lueur/contact-verification/v1` | Vérification signée des clés d'un contact (4c) |
| `lueur/calendar-title/v1`       | Copie signée du titre d'un calendrier (5b)     |

### `sealItem`, `openItemMedia` et `extendItemGrant`

Ce sont les **seules** voies offertes aux applications pour chiffrer et déchiffrer un contenu, ou
en donner l'accès. Les fonctions élémentaires (`media.ts`, `key-wrapping.ts`, `signature.ts`)
restent internes : il est impossible de déchiffrer un fichier non vérifié, ou d'ouvrir une clé
de contenu pour un tiers sans vérification préalable, par oubli.

`sealItem` reçoit l'item (identifiant, révision, calendrier, expéditeur, `revealLocal`, type), la
photo et la miniature **déjà nettoyées des EXIF et redimensionnées**, les destinataires
(expéditeur compris, pour qu'il puisse relire sa photo) et la clé privée de signature. Il
renvoie :

- `fields` : champs à stocker dans `items` (dont `revision`, `photoHash`, `thumbnailHash`) ;
- `photoEnvelope`, `thumbnailEnvelope` : fichiers chiffrés à déposer dans le Storage ;
- `grants` : une ligne `item_keys` par destinataire (`wrappedKey`, `signature`).

Une clé de contenu neuve est tirée à chaque appel ; elle est effacée avant le retour.

Vidéos courtes ([ADR 0037](../../docs/adr/0037-videos-courtes.md)) : avec `mediaType: 'video'`,
le fichier principal (champ `photo`, nom historique) est une vidéo déjà préparée par
`prepareVideo` de `@lueur/core` (métadonnées neutralisées). Il est chiffré dans la même enveloppe
v1 en un seul bloc (pas de `secretstream`, absent du mobile), avec le rôle `video` dans les
données associées, et 50 Mio au plus en clair (`MAX_VIDEO_BYTES`) ; photo et toute miniature
restent à 25 Mio (`MAX_MEDIA_BYTES`). À l'ouverture, le rôle et le plafond découlent du type
**signé**, jamais d'une valeur du serveur ou de l'application.

`openItemMedia` impose l'ordre des vérifications :

1. les paramètres sont bien formés et le fichier ne dépasse pas la taille maximale ;
2. l'accès reçu est bien celui de l'utilisateur (`recipientId`) ;
3. la signature de l'expéditeur couvre l'item **et** cette clé enveloppée ;
4. l'item signé est celui de la case affichée (`expected` : `itemId`, `calendarId`, `senderId`,
   obligatoire) ;
5. la révision n'est pas plus ancienne que `minimumRevision` (obligatoire : dernière révision vue
   sur l'appareil, à conserver par l'application, ou 1) ;
6. le fichier téléchargé a l'empreinte signée ;
7. ouverture de la clé, déchiffrement, effacement de la clé.

`extendItemGrant` (5c-2, `src/item-grant.ts`,
[ADR 0017](../../docs/adr/0017-envoi-des-photos-web.md), D1) donne l'accès à un item **existant**
à un destinataire ajouté après coup, sans rechiffrer la photo (ses empreintes ne changent pas).
Il reçoit l'item attendu (`expected` : `itemId`, `calendarId`, `senderId` = moi), les champs
signés tels que reçus du serveur (`fields`), mon propre accès (`senderGrant`), mes deux paires de
clés, `minimumRevision` (obligatoire : plus haute révision vue, ou 1) et le destinataire. Ordre
imposé :

1. les paramètres de l'application sont bien formés, et le destinataire n'est pas l'expéditeur
   (`INVALID_INPUT`) ;
2. l'accès fourni est bien le mien (`recipientId` = `senderId`, sinon `INVALID_SIGNATURE`) ;
3. **ma propre signature** couvre les champs reçus et ma clé enveloppée, vérifiée avec ma clé
   publique Ed25519 (`INVALID_SIGNATURE` ; `INVALID_INPUT` si un champ ou une clé est mal
   formé) : le serveur ne peut ni substituer la clé, ni modifier la date ou les empreintes ;
4. l'item signé est celui attendu (`INVALID_SIGNATURE`) ;
5. la révision n'est pas plus ancienne que `minimumRevision` (`STALE_REVISION`) ; après le retrait
   d'un item, le web pose ce plancher à la plus grande révision possible en base (2^31 − 1) pour
   qu'il ne puisse plus être repartagé ;
6. ouverture de ma clé enveloppée (`DECRYPTION_FAILED`) ;
7. enveloppe (`crypto_box_seal`) pour le destinataire et signature du **même** message que
   `sealItem` : le destinataire ne distingue pas un accès donné après coup ;
8. effacement de la clé de contenu, même en cas d'erreur.

Il renvoie `{ recipientId, wrappedKey, signature }`, à déposer par `public.add_item_keys`. Un
échec inattendu de libsodium donne `OPERATION_FAILED`. Aucune primitive nouvelle.

### Erreurs

Toute erreur documentée est une `CryptoError` dont `code` est stable :

| Code                         | Signification                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`              | Paramètre mal formé, détecté avant toute opération                                              |
| `INVALID_SIGNATURE`          | Signature invalide, accès d'un autre, item inattendu ou fichier différent                       |
| `STALE_REVISION`             | Version plus ancienne qu'une version déjà vue (rejeu)                                           |
| `DECRYPTION_FAILED`          | Déchiffrement impossible ; volontairement indistinct (pas d'oracle)                             |
| `UNSUPPORTED_FORMAT_VERSION` | Fichier ou sauvegarde d'un format inconnu                                                       |
| `INVALID_RECOVERY_PHRASE`    | Phrase mal formée (nombre de mots, mot hors liste)                                              |
| `WEAK_KDF_PARAMETERS`        | Paramètres Argon2id sous les minimums ou au-delà des plafonds                                   |
| `RANDOM_SOURCE_UNAVAILABLE`  | Générateur aléatoire sécurisé indisponible (y compris pour le nonce CSP) : ne pas réessayer     |
| `OPERATION_FAILED`           | Échec inattendu de libsodium (mémoire insuffisante, par exemple) ou du stockage du coffre local |

Les messages ne contiennent jamais de clé, de donnée en clair ni d'aléa, et l'erreur d'origine de
libsodium n'est jamais relayée (règle 5). Ne journalisez que le `code`.

## Commandes

À lancer depuis la racine du dépôt :

| Commande                                       | Rôle                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/crypto test`             | Tests unitaires dans Node, avec seuils de couverture à 100 %                                                   |
| `pnpm --filter @lueur/crypto test:browser`     | Suite de conformité, vecteurs officiels, constantes et stockage IndexedDB du coffre dans Chromium (Playwright) |
| `pnpm --filter @lueur/crypto vectors:generate` | Régénère `src/conformance/interop-vectors.ts` (uniquement pour une nouvelle version de format)                 |
| `pnpm --filter @lueur/crypto lint`             | ESLint                                                                                                         |
| `pnpm --filter @lueur/crypto typecheck`        | Vérification des types                                                                                         |

`test:browser` demande Chromium : `pnpm --filter @lueur/web exec playwright install chromium`
(même version de Playwright que les tests e2e).

## Suite de conformité

Objectif (plan de développement, étape 2) : prouver que le web et le mobile produisent et lisent
**exactement les mêmes octets**.

- `src/conformance/interop-inputs.ts` : entrées fixes et fictives (graines de clés, texte tenant
  lieu de photo, phrase de démonstration). Jamais utilisées pour un vrai compte.
- `src/conformance/interop-vectors.ts` : **fichier généré**, à ne pas modifier à la main. Item
  scellé, sauvegarde de clés, empreintes et clés produits par l'implémentation web.
- `src/conformance/conformance-suite.ts` : vérifications sans framework de test (vecteurs RFC 8032
  et RFC 7693, clés déterministes, empreinte, Argon2id, ouverture de l'item et de la sauvegarde
  du web, scellement complet, refus des altérations et du rejeu ; depuis 5b, aller-retour du
  titre d'un calendrier, refus d'un scellé altéré et d'une révision ancienne ; depuis 5c-2, accès
  donné après coup à un nouveau destinataire et refus de champs altérés). Chaque échec ne rapporte qu'un
  code d'erreur, jamais une donnée.

La même suite s'exécute à trois endroits :

| Environnement    | Lancement                                                                                          | En CI          |
| ---------------- | -------------------------------------------------------------------------------------------------- | -------------- |
| Node             | `conformance-suite.test.ts`, dans `test`                                                           | Oui            |
| Chromium         | `test:browser`                                                                                     | Oui            |
| Android (et iOS) | Écran `lueur://conformance` d'un build de développement, `pnpm --filter @lueur/mobile e2e:maestro` | Non (étape 10) |

L'écran mobile n'existe que si `__DEV__` est vrai : il est retiré du bundle de production.

Les vecteurs officiels complets (Ed25519 RFC 8032, X25519 RFC 7748, BLAKE2b RFC 7693,
XChaCha20-Poly1305, Argon2id comparé à `@noble/hashes`) sont dans `src/vectors.test.ts`.
`@noble/hashes` n'y sert que d'oracle de test : il n'est jamais utilisé par le code livré.

## Organisation

| Fichier                       | Rôle                                                                     |
| ----------------------------- | ------------------------------------------------------------------------ |
| `src/index.ts`                | Exports publics                                                          |
| `src/api.ts`                  | `LueurCrypto`, `loadLueurCrypto`, `createLueurCrypto`                    |
| `src/item.ts`                 | `sealItem`, `openItemMedia`                                              |
| `src/item-grant.ts`           | `extendItemGrant` : accès d'un destinataire ajouté après coup (5c-2)     |
| `src/media.ts`                | Chiffrement des fichiers (XChaCha20-Poly1305, format v1)                 |
| `src/key-wrapping.ts`         | Enveloppement de la clé de contenu (`crypto_box_seal`)                   |
| `src/signature.ts`            | Message canonique signé et signature Ed25519                             |
| `src/keys.ts`                 | Paires de clés de l'utilisateur                                          |
| `src/fingerprint.ts`          | Empreintes et numéro de sécurité                                         |
| `src/recovery.ts`             | Phrase de récupération et sauvegarde chiffrée des clés                   |
| `src/constants.ts`            | Tailles, versions de format, contextes, paramètres Argon2id              |
| `src/bytes.ts`                | Encodages et vérifications d'octets (aucune cryptographie)               |
| `src/errors.ts`               | `CryptoError`, `guardSodium`                                             |
| `src/csp-nonce.ts`            | Nonce CSP du site web                                                    |
| `src/device-challenge.ts`     | Défi de vérification d'un appareil : message, signature, vérification    |
| `src/contact-verification.ts` | Vérification signée des clés d'un contact (4c)                           |
| `src/calendar-title.ts`       | Titre d'un calendrier : remplissage, scellé et signature par membre (5b) |
| `src/server/`                 | Point d'entrée `@lueur/crypto/server` (serveur seulement)                |
| `src/web/`                    | Point d'entrée `@lueur/crypto/web` : coffre local, IndexedDB             |
| `src/sodium/`                 | Interface `SodiumBackend` et ses deux implémentations                    |
| `src/conformance/`            | Suite de conformité et vecteurs d'interopérabilité                       |
