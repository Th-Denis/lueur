# Architecture de Lueur

Vue d'ensemble technique du projet. Le « pourquoi » des choix structurants est dans les
[ADR](docs/adr/README.md) ; le modèle de données dans [DATA_MODEL.md](docs/DATA_MODEL.md) ; la
sécurité dans [SECURITY.md](SECURITY.md).

> État : **kit de secours obligatoire à l'inscription** (PDF des 12 mots et d'un QR code créé
> dans le navigateur, partagé ou téléchargé ; fin du « Plus tard » ; « Scanner mon kit » à la
> restauration ; voir [ADR 0046](docs/adr/0046-kit-de-secours.md) et
> [Kit de secours](#kit-de-secours-adr-0046)), après la **passkey proposée par défaut à
> l'inscription** ([ADR 0045](docs/adr/0045-passkey-par-defaut.md)), après la
> **sauvegarde des clés par passkey** (ajout et gestion dans Réglages → Sécurité,
> restauration sur un nouvel appareil ; voir
> [ADR 0032](docs/adr/0032-sauvegarde-des-cles-par-passkey.md) et
> [Nouvel appareil par passkey](#nouvel-appareil-par-passkey-adr-0032)), après la
> **pastille et notifications de l'app en priorité** (pastille sans chiffre posée
> par `/sw.js` à chaque push, clic menant à `/recus`, email du jour de révélation réservé aux
> comptes sans abonnement web push ; voir
> [ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md)), après l'**installation en un geste
> et page hors ligne** (service worker enregistré sur toutes les pages, écouteur `fetch` limité
> aux navigations et sans cache, ligne « Installer l'application » ; voir
> [ADR 0029](docs/adr/0029-service-worker-installation-hors-ligne.md)), après l'**interface « application mobile »** (navigation persistante, en-têtes compacts et
> boutons-icônes, logo, manifeste d'application web ; voir
> [ADR 0028](docs/adr/0028-interface-app-mobile.md) et
> [Interface « application mobile »](#interface--application-mobile--adr-0028)), après la
> **phrase de récupération notable « plus tard »** (emplacement « phrase à noter »
> du coffre local, bandeau de rappel, page `/espace/phrase` ; « Plus tard » retiré par
> l'ADR 0046, la page et le bandeau ne servent plus qu'aux comptes créés avant ; voir
> [ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md) et
> [Phrase gardée par les comptes créés avant l'ADR 0046](#phrase-gardée-par-les-comptes-créés-avant-ladr-0046-adr-0027)), après la **vue reçue
> unifiée** (page `/recus` en grille du mois avec filtres et
> visionneuse du jour, grille du propriétaire, 5 photos par jour au plus, plafond imposé par la
> base ; voir [ADR 0026](docs/adr/0026-vue-recue-unifiee.md),
> [Vue unifiée](#vue-unifiée-des-calendriers-reçus-adr-0026-d1-à-d3) et
> [Grille du propriétaire](#grille-du-propriétaire-et-édition-dun-jour-adr-0026-d4-et-d5)), après
> l'**étape 8b** : 8b-2 (récupération : la preuve par email permet la
> reprise d'une inscription pendant l'heure d'amorçage et exempte la connexion par lien de la
> limite des nouveaux appareils ; voir [ADR 0024](docs/adr/0024-recuperation-preuve-email.md) et
> [Reprise d'une inscription abandonnée](#reprise-dune-inscription-abandonnée-étapes-3c-2-et-8b-2)),
> après 8b-1 (emails : plafond commun des alertes de sécurité par compte et
> par type, point d'envoi unique `sendSecurityAlert` ; email d'invitation différé et regroupé
> par le planificateur ; voir [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md)
> et [Contacts et invitations](#contacts-et-invitations-étapes-4b-et-4c)), après l'étape 8a
> (hygiène des données : route interne de maintenance appelée
> chaque heure, purges des lignes échues, des calendriers supprimés et des envois abandonnés
> (et, depuis l'ADR 0050, des sessions échues),
> nettoyage des fichiers orphelins, compteur par compte des dépôts ; voir
> [Hygiène des données](#hygiène-des-données-étape-8a) ; depuis 8c-1, alertes sur comportements
> anormaux contrôlées par la même route, voir [ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md)
> et [Alertes sur comportements anormaux](#alertes-sur-comportements-anormaux-étape-8c-1)), l'étape 7b-2 (notifications web
> push sans contenu : abonnement par appareil, service worker du site, envoi vide signé VAPID par
> le planificateur ; voir [Notifications web push](#notifications-web-push-étape-7b-2)), l'étape 7b-1
> (notifications du jour de révélation par email : route interne appelée par un planificateur,
> décision et réservation en base, préférence par compte ; voir
> [Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1)),
> l'étape 7a (vue destinataire, ouverture et déchiffrement des photos dans le navigateur,
> animation d'ouverture, aperçu de l'expéditeur ; voir
> [Vue destinataire et ouverture des photos](#vue-destinataire-et-ouverture-des-photos-étape-7a)),
> l'étape 6 (révélation des fichiers chiffrés par l'Edge Function `reveal-item` et une URL
> signée de 60 s, gel définitif à la première livraison ; voir
> [Révélation des fichiers chiffrés](#révélation-des-fichiers-chiffrés-étape-6)), l'étape 5
> (création de calendriers et envoi de photos ; design system de la piste A, étape 5a ; base de
> données, stockage et format chiffré des titres, étape 5b ; écrans web des calendriers et des
> destinataires, étape 5c-1 ; envoi des photos chiffrées depuis le web, étape 5c-2) et les étapes 1 (fondations), 2 (bibliothèque cryptographique),
> 3 (authentification et appareils : schéma, étape 3a ; authentification web, 3b-1 ; MFA, 3b-2 ;
> clés générées dans le navigateur et vérification des appareils, 3c-1 ; nouvel appareil par la
> phrase et reprise d'une inscription abandonnée, 3c-2 ; gestion des appareils et
> réauthentification sans nouvelle session, 3d) et 4 (contacts et invitations : schéma, 4a ; page
> `/contacts`, 4b ; vérification signée des clés des contacts, 4c). Les sections
> marquées « prévu » décrivent la cible des [spécifications](docs/SPECS.md) et seront complétées
> au fil des étapes.

## Vue d'ensemble

![Architecture d'ensemble de Lueur en alpha : navigateur et @lueur/crypto sur l'appareil, Caddy, site Next.js et minuteries sur l'instance Scaleway, Supabase Auth, Postgres, Edge Function reveal-item et Storage à Paris, services SMTP, Web Push et Have I Been Pwned](docs/diagrammes/architecture-ensemble.svg)

Déploiement de l'alpha (commit `83fc4dd`) ; diagramme Archify dont chaque composant renvoie à son
code source, à régénérer quand l'architecture change ([docs/diagrammes](docs/diagrammes/README.md)).
L'application mobile (après la bêta) et `@lueur/core` n'y sont pas dessinés : le mobile utilisera
les mêmes paquets `@lueur/crypto` et `@lueur/core` que le web.

Le serveur ne reçoit que des données chiffrées sur l'appareil ; il connaît les dates et qui envoie
à qui, jamais le contenu (règle 1 du CLAUDE.md).

Sur le web, le navigateur ne parle jamais directement à Supabase (CSP `connect-src 'self'`, jetons
en cookies `httpOnly`, ADR 0009) : les appels partent du serveur Next.js (actions serveur et routes
`/api/…`), qui appelle Supabase et l'Edge Function au nom de l'utilisateur. L'Edge Function
`reveal-item` décide avec la base si un fichier peut être livré et signe une URL de 60 s, que le
site lit sans jamais la transmettre. L'application mobile (étape 10) appellera l'Edge Function
directement.

## Organisation du dépôt

| Dossier                  | Rôle                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `apps/web`               | Site web responsive (Next.js, App Router), CSP stricte à nonce                                  |
| `apps/mobile`            | Application Expo, squelette développé après la bêta                                             |
| `packages/crypto`        | **Toute** la cryptographie (libsodium) ; interdite ailleurs par le lint                         |
| `packages/core`          | Types du domaine, schémas Zod, erreurs métier, client API                                       |
| `packages/design-tokens` | Jetons de design (piste A) : couleurs par rôle, polices, arrondis, mouvement ; thème Tailwind 4 |
| `supabase/`              | Configuration locale, migrations, retours arrière, tests pgTAP                                  |
| `supabase/functions/`    | Edge Functions : points d'entrée Deno ; code testé dans `_shared` (étape 6)                     |
| `docs/`                  | Spécifications, modèle de données, ADR, documents légaux                                        |
| `.github/`               | CI, analyses de sécurité, Dependabot                                                            |
| `.claude/`               | Sous-agents, hooks et permissions de Claude Code                                                |

Paquets prévus par les specs : `packages/ui-web`, `packages/ui-native`.

### Dépendances entre paquets

```mermaid
flowchart TD
  web["@lueur/web"] --> core["@lueur/core"]
  web --> crypto["@lueur/crypto"]
  web --> tokens["@lueur/design-tokens"]
  mobile["@lueur/mobile"] --> core
  mobile --> crypto
  mobile -.->|étape 10| tokens
  edge["@lueur/edge-functions<br/>(supabase/functions/_shared)"]
```

`@lueur/edge-functions` (étape 6) ne dépend d'aucun paquet du monorepo : son code est servi par
Deno (edge-runtime), qui ne voit que les fichiers de `supabase/functions/`. Sa seule dépendance
d'exécution est `zod`, servie par une copie locale (voir
[Révélation des fichiers chiffrés](#révélation-des-fichiers-chiffrés-étape-6)).

Les paquets partagés sont consommés directement en TypeScript (sans étape de build) et ne
dépendent d'aucune API propre à une plateforme. Seule exception assumée : `@lueur/crypto` a deux
implémentations de libsodium, choisies à la compilation (voir ci-dessous).
`@lueur/design-tokens` ne dépend d'aucun autre paquet.

Dépendances externes ajoutées à l'étape 3b-2
([ADR 0010](docs/adr/0010-mfa-codes-de-secours-et-alertes.md)), versions figées dans le catalogue
de `pnpm-workspace.yaml` :

- `nodemailer` (dépendance du web, serveur uniquement, aucune dépendance indirecte) : envoi SMTP
  des emails de sécurité ;
- `@noble/hashes` (dépendance de **développement** du web) : HMAC du calcul TOTP des tests e2e.
  Il n'est jamais importé par le code livré, où toute la cryptographie passe par libsodium
  (règle 2).

Dépendances externes ajoutées à l'étape 5a
([ADR 0014](docs/adr/0014-design-system-piste-a.md)), même catalogue :

- `tailwindcss` et `@tailwindcss/postcss` (dépendances de **développement** du web) : compilation
  de la feuille de style, rien n'est livré au navigateur en dehors du CSS produit ;
- `@fontsource-variable/fraunces` et `@fontsource-variable/nunito` (dépendances du web) : fichiers
  de polices et feuille `@font-face`, sans code exécuté.

Dépendance externe ajoutée à l'étape 6
([ADR 0018](docs/adr/0018-revelation-et-urls-signees.md), D5), même catalogue :

- `rolldown` (dépendance de **développement** de `@lueur/edge-functions`, déjà présent dans le
  lockfile par Vite, même version) : construit `supabase/functions/_shared/vendor/zod.js`, la
  copie de `zod` servie à l'Edge Function. Rien de Rolldown n'est livré.

Dépendances externes ajoutées par l'[ADR 0046](docs/adr/0046-kit-de-secours.md) (kit de secours,
D6), même catalogue :

- `uqr` 0.1.3 (dépendance de `@lueur/core`, MIT, aucune dépendance indirecte) : encodage du QR
  code du kit en matrice de modules, sans DOM ni API Web, pour que le mobile partage le module
  (réutilisé depuis l'ADR 0047 pour le QR code d'un transfert entre appareils) ;
- `jsqr` 1.4.0 (dépendance du web, Apache-2.0, aucune dépendance indirecte) : décodage du QR code
  depuis les pixels de la caméra (« Scanner mon kit », puis, depuis l'ADR 0047, scan du QR code
  d'un nouvel appareil), chargé à la demande après l'accord de la
  caméra. Choisi plutôt que `BarcodeDetector`, absent de Firefox et de Safari sur ordinateur.

## Paquet `@lueur/crypto` (étape 2)

Détail et commandes : [packages/crypto/README.md](packages/crypto/README.md) ; décisions :
[ADR 0007](docs/adr/0007-format-cryptographique-v1.md).

```mermaid
flowchart TD
  App["Applications<br/>loadLueurCrypto()"] --> API["api.ts<br/>LueurCrypto"]
  API --> Item["item.ts<br/>sealItem · openItemMedia"]
  API --> Grant["item-grant.ts<br/>extendItemGrant"]
  Grant --> Wrap
  Grant --> Sig
  API --> Title["calendar-title.ts<br/>sealCalendarTitle · openCalendarTitle"]
  API --> Reaction["item-reaction.ts<br/>sealItemReaction · openItemReaction<br/>signItemReactionRemoval · verifyItemReactionRemoval"]
  API --> Keys["keys.ts · fingerprint.ts · recovery.ts"]
  API --> Transfer["device-transfer.ts (ADR 0047)<br/>crypto_kx · BLAKE2b · XChaCha20-Poly1305"]
  Item --> Media["media.ts<br/>XChaCha20-Poly1305"]
  Item --> Wrap["key-wrapping.ts<br/>crypto_box_seal"]
  Item --> Sig["signature.ts<br/>Ed25519"]
  Media & Wrap & Sig & Keys & Title & Reaction & Transfer --> Backend["SodiumBackend<br/>(intersection web / mobile)"]
  Backend --> WebLib["backend.ts<br/>libsodium-wrappers-sumo (WebAssembly)"]
  Backend --> NativeLib["backend.native.ts<br/>react-native-libsodium (JSI)"]
```

- Les applications n'ont accès qu'à `sealItem`, `openItemMedia` et `extendItemGrant` (5c-2) pour
  les contenus : les fonctions élémentaires restent internes, pour qu'aucun déchiffrement ne
  puisse précéder la vérification de la signature, de la révision et de l'empreinte du fichier,
  et qu'aucune clé de contenu ne soit ouverte pour un tiers avant la vérification de la propre
  signature de l'expéditeur.
- Metro choisit `backend.native.ts` sur iOS et Android (extension `.native.ts`) ; le web, Node et
  les tests utilisent `backend.ts`. L'interface `SodiumBackend` n'expose que les fonctions
  présentes dans les deux.
- Une suite de conformité unique (`@lueur/crypto/conformance`) s'exécute dans Node, dans
  Chromium et dans l'app Expo (écran de développement `lueur://conformance`, flow Maestro).

Points d'entrée du paquet, chacun réservé à son environnement :

| Import                        | Environnement          | Contenu                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lueur/crypto`               | Partout                | API `LueurCrypto` (dont `pickRecoveryPhraseCheck` et `signDeviceChallenge`, 3c-1 ; `randomBytes`, 5c-1 ; `extendItemGrant`, 5c-2), types, `CryptoError`                                                                                                                                   |
| `@lueur/crypto/server`        | Serveur Node seulement | Pseudonymisation, cookie d'appareil, HIBP, codes de secours, anti-rejeu TOTP, tirage et vérification des défis d'appareil (3c-1), secret d'appel interne comparé à temps constant (`matchesBearerSecret`, 7b-1), jeton VAPID du web push (`createVapidSigner`, `generateVapidKeys`, 7b-2) |
| `@lueur/crypto/web`           | Navigateur seulement   | Coffre local des clés privées (`openBrowserKeyVault` : IndexedDB, AES-GCM de WebCrypto à clé non extractable, ADR 0011), 3c-1 ; phrase à noter « plus tard » (ADR 0027 ; plus écrite depuis l'ADR 0046, relue et effacée seulement)                                                       |
| `@lueur/crypto/csp-nonce`     | Proxy Next.js          | Nonce CSP (ADR 0004)                                                                                                                                                                                                                                                                      |
| `@lueur/crypto/shared-secret` | Edge Functions (Deno)  | Comparaison en temps constant du secret d'appel de `reveal-item` (`matchesSharedSecret`, HMAC-SHA-256 de WebCrypto, ADR 0052)                                                                                                                                                             |
| `@lueur/crypto/conformance`   | Tests                  | Suite de conformité                                                                                                                                                                                                                                                                       |

- `calendar-title.ts` (5b) remplit le titre d'un calendrier à 256 octets, le scelle
  (`crypto_box_seal`) pour chaque membre et signe chaque copie (`lueur/calendar-title/v1`,
  calendrier, propriétaire, révision du titre, membre, empreinte du scellé) ; à l'ouverture,
  signature et révision sont vérifiées avant le scellé
  ([ADR 0015](docs/adr/0015-calendriers-items-stockage.md)).
- `item-reaction.ts` ([ADR 0036](docs/adr/0036-reactions-sur-les-photos.md)) remplit la réaction
  d'un destinataire (emoji et mot) à 2 048 octets, la scelle (`crypto_box_seal`) pour
  l'expéditeur et pour l'auteur, et la signe par l'auteur (`lueur/item-reaction/v1` : item,
  révision de la photo, expéditeur, auteur, révision de la réaction, empreintes des deux
  scellés) ; le retrait est une tombe signée (`lueur/item-reaction-removal/v1`, sans scellé). À
  l'ouverture, signature et révision sont vérifiées avant le scellé. `text.ts` regroupe le
  comptage des points de code et le décodage UTF-8 strict, partagés avec `calendar-title.ts`.
  Aucune primitive nouvelle.
- `media.ts` chiffre aussi les vidéos courtes
  ([ADR 0037](docs/adr/0037-videos-courtes.md)) : même enveloppe v1 en un seul bloc, rôle `video`
  dans les données associées pour le fichier principal d'un item vidéo (rôle tiré du type signé
  par `item.ts`), plafond en clair de 50 Mio (`MAX_VIDEO_BYTES`) au lieu de 25 Mio
  (`MAX_MEDIA_BYTES`, photo et toute miniature). Pas de `secretstream`, absent du mobile. Aucune
  primitive nouvelle.
- `randomBytes` (5c-1) expose l'aléa de libsodium (`randombytes_buf`, borné à 1 024 octets,
  panne convertie en `CryptoError` `RANDOM_SOURCE_UNAVAILABLE` par `guardRandom`) pour les
  parties aléatoires des UUID v7 tirés par le client (`generateUuidV7` de `@lueur/core`, qui
  reçoit l'aléa en paramètre) ; jamais pour une clé
  ([ADR 0016](docs/adr/0016-ecrans-calendriers-web.md), D2).
- `item-grant.ts` (5c-2, `extendItemGrant`) donne l'accès à un item existant à un destinataire
  ajouté après coup : l'expéditeur vérifie sa propre signature sur les champs et sur son accès,
  l'item attendu et la révision minimale, puis ouvre la clé de contenu, l'enveloppe pour le
  destinataire, signe le même message que `sealItem` et efface la clé. Aucune primitive nouvelle
  ([ADR 0017](docs/adr/0017-envoi-des-photos-web.md), D1).
- `device-challenge.ts` (3c-1) construit le message canonique du défi de vérification
  (`lueur/device-challenge/v1`, compte, session, défi), le signe sur l'appareil et le vérifie sur
  le serveur ([ADR 0011](docs/adr/0011-cles-web-coffre-local-et-defi-signe.md)).
- `device-transfer.ts` ([ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md), PR A) transfère
  les clés privées d'un appareil vérifié vers un nouvel appareil par QR code : paires éphémères et
  clés de session `crypto_kx` (source « client », cible « serveur » au sens de libsodium), clé de
  l'enveloppe et code de confirmation à 6 chiffres tirés par BLAKE2b à clé du **secret** de
  session et de la transcription (`lueur/device-transfer/v1`, compte, transfert, clé de la source,
  clé de la cible), enveloppe v1 de 169 octets en XChaCha20-Poly1305 avec la transcription en
  données associées. Fonctions exposées par `LueurCrypto` : `createDeviceTransferKeyPair`,
  `joinDeviceTransferAsSource`, `deviceTransferSessionForTarget`, `sealDeviceTransfer`,
  `openDeviceTransfer`, `wipeDeviceTransferSession`. L'interface `SodiumBackend` gagne
  `kxKeyPair`, `kxSeedKeyPair` (vecteurs de test seulement), `kxClientSessionKeys` et
  `kxServerSessionKeys`, présentes dans `libsodium-wrappers-sumo` mais absentes de
  `react-native-libsodium` 1.7.0 : le backend mobile déclare `keyExchangeAvailable: false` et le
  transfert est réservé au web (ADR 0047, D5). Vecteurs figés dans
  `conformance/device-transfer-vectors.ts` ; sur mobile, la suite de conformité vérifie le refus. Aucune primitive hors libsodium.
- Exceptions étroites à la règle 2, toutes dans ce paquet : nonce CSP par
  `crypto.getRandomValues` (ADR 0004), SHA-1 de Have I Been Pwned par `node:crypto` (ADR 0009),
  AES-GCM de WebCrypto pour le coffre local (`web/key-vault.ts`, ADR 0011), seul WebCrypto
  sachant créer une clé non extractable, et, depuis 7b-2, signature ES256 (ECDSA P-256) du jeton
  VAPID par `node:crypto` (`server/vapid.ts`, ADR 0021, D1, validée par Thibaut le 2026-11-30),
  libsodium n'ayant pas P-256 ; elle ne protège aucune donnée d'utilisateur ; enfin HMAC-SHA-256
  de WebCrypto pour comparer le secret d'appel de `reveal-item` (`shared-secret.ts`, ADR 0052, D2,
  validée par Thibaut le 2026-12-21), le runtime Deno n'embarquant pas libsodium. `web/indexeddb-storage.ts` n'est testé que dans Chromium
  et exclu de la couverture Node, comme `backend.native.ts`.

## Design system (étape 5a)

Détail et ajout d'un jeton : [packages/design-tokens/README.md](packages/design-tokens/README.md) ;
décisions : [ADR 0014](docs/adr/0014-design-system-piste-a.md) ; jetons de mouvement (`motion`,
`--duration-*`, `--ease-*`) : [ADR 0042](docs/adr/0042-transitions-visionneuse.md).

```mermaid
flowchart LR
  Tokens["tokens.ts<br/>palette · colors · fonts · radii · motion"] -.-|test de cohérence| Theme["theme.css<br/>@theme Tailwind 4"]
  Theme --> Globals["apps/web globals.css<br/>@import tailwindcss + thème"]
  Globals --> PostCSS["postcss.config.mjs<br/>@tailwindcss/postcss"]
  PostCSS --> CSS["Feuille de style statique<br/>servie par le site"]
  Fonts["@fontsource-variable<br/>fraunces · nunito"] --> Layout["layout.tsx"]
  Layout --> Files["Fichiers WOFF2<br/>copiés dans le build"]
  Tokens -.->|étape 10| Native["NativeWind (mobile)"]
```

- **Source unique** : `tokens.ts` (TypeScript, pour le mobile) et `theme.css` (thème Tailwind 4,
  pour le web) portent les mêmes valeurs ; `tokens.test.ts` fait échouer la CI à la moindre
  divergence et vérifie le contraste AA (4,5:1) de chaque couple texte / fond utilisé.
- **Rôles, pas teintes** : les composants n'utilisent que les rôles (`background`, `surface`,
  `text`, `accent`, `link`…) ; la palette par défaut de Tailwind est retirée.
- **Couleurs réservées** (ADR 0048) : les rôles de l'app (accent, lien, texte…) ne servent jamais à
  identifier un calendrier ; les calendriers reçus ont leurs propres rôles `calendar1` à
  `calendar4`, vérifiés distincts de tous les autres. Côté formes : rond plein rouge = « à voir »,
  petit carré = un calendrier, cadenas = à venir, œil = déjà vue (figée).
- **Chaîne de compilation** : Next.js passe `globals.css` à PostCSS, dont le seul greffon est
  `@tailwindcss/postcss` ; le résultat est une feuille de style statique servie par le site.
  Aucun style en ligne ni CSS-in-JS : la CSP de production (`style-src 'self' 'nonce-…'`) est
  inchangée. `tailwindcss` et `@tailwindcss/postcss` sont des dépendances de développement : rien
  d'autre que le CSS produit n'arrive au navigateur.
- **Polices auto-hébergées** : les paquets Fontsource (Fraunces et Nunito variables, licence OFL)
  sont importés dans `layout.tsx` ; Next.js copie leurs fichiers dans son build. Aucune requête
  vers Google Fonts, `font-src 'self'` inchangée.
- **Lisibilité** : texte de base à 18 px (`font-size: 112.5%` sur `:root`), tailles relatives,
  focus visible ; thème clair seulement pour la bêta.
- **Pages existantes** : leurs classes historiques (`auth-page`, `auth-form`…) sont restylées
  avec les jetons dans `globals.css` (`@layer components`) ; les nouveaux composants utilisent
  directement les classes Tailwind.

## Interface « application mobile » (ADR 0028)

Décisions : [ADR 0028](docs/adr/0028-interface-app-mobile.md). Aucune nouvelle dépendance, aucune
modification de la base, de `packages/crypto` ni des en-têtes de sécurité ; les adresses ne
changent pas.

- **Groupe de routes `app/(app)/`** : `/recus`, `/calendriers`, `/contacts`, `/espace` et
  `/reglages/…` y sont regroupées ; son `layout.tsx` pose la navigation autour des pages et
  exige une session vérifiée (vrai 307 vers `/connexion`, au-dessus des squelettes de
  chargement). Chaque page garde sa garde complète (`requireReadyPage` : session, MFA, pseudo,
  clés, appareil). Les pages d'accès (connexion, inscription, bienvenue, mot de passe) restent
  hors du groupe, sans navigation.
- **Allers-retours et squelettes** (ADR 0034) :
  - la session vérifiée, les facteurs MFA, le pseudo et l'état des clés sont lus une fois par
    rendu de page (`server/supabase/render-memo.ts`, jamais hors rendu) ;
  - la garde lit tout cela en parallèle ;
  - les pages lancent leurs lectures pendant la garde (`server/start-early.ts`) ;
  - les squelettes (`ui/page-skeleton.tsx`, `loading.tsx`) ne sont jamais au-dessus d'une page
    qui répond 404 (`[calendarId]`).
- **Navigation** (`src/ui/app-nav.tsx`, logique pure `nav-sections.ts`) : un seul balisage, deux
  dispositions par la CSS : barre d'onglets fixe en bas sous 768 px (Reçus, Mes calendriers,
  Contacts, Réglages), barre fixe en haut au-delà (logo, trois rubriques, engrenage). L'onglet
  « Réglages » mène à `/espace`, devenu la page du compte ; l'adresse est gardée parce qu'elle
  est l'arrivée de tous les parcours d'authentification.
- **Composants partagés** de `apps/web/src/ui/` : icônes SVG faites maison (`icons.tsx`,
  décoratives, le bouton porteur donne le nom accessible), logo « porte entrouverte »
  (`logo.tsx`, recopié dans `app/icon.svg`, `app/apple-icon.png` et `public/icons/`), en-tête de
  page compact (`page-header.tsx` : retour, titre, actions en icônes) qui remplace les liens
  « Retour à… » en bas de page. Hiérarchie des boutons (`button-secondary`, `button-ghost`,
  `button-danger`, `icon-button`) par des classes de `globals.css`.
- **Installation sur l'écran d'accueil** : manifeste d'application web (`app/manifest.ts`, servi à
  `/manifest.webmanifest`, `display: standalone`, ouverture sur `/recus`) et métadonnées
  `appleWebApp` de `app/layout.tsx`. La CSP autorisait déjà `manifest-src 'self'`.
- **Service worker et installation** ([ADR 0029](docs/adr/0029-service-worker-installation-hors-ligne.md)) :
  `AppStartup` (`src/ui/install/app-startup.tsx`, monté par `app/layout.tsx`) enregistre `/sw.js`
  (portée `/`) sur toutes les pages, sans demander de permission, et capte `beforeinstallprompt`
  dès le chargement (`install-prompt.ts`). `/sw.js` reste le seul service worker : son écouteur
  `fetch` ne traite que les navigations, transmises au réseau (préchargement de navigation), et
  répond par une page « Pas de connexion » embarquée (503, CSP propre, `no-store`) si le réseau
  est injoignable ; **aucun cache** (ni `caches`, ni IndexedDB). La ligne « Installer
  l'application » de `/espace` (`install-app-row.tsx`) ouvre la fenêtre du système quand
  l'événement est disponible, affiche sinon les consignes de Safari (iPhone, iPad) ou du menu du
  navigateur, et se masque en mode `standalone`. Les e2e bloquent les service workers par défaut
  (`serviceWorkers: 'block'`) ; `push.spec.ts` et `offline-install.spec.ts` les autorisent.
- **Pastille de l'icône** ([ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md)) : à chaque
  push, `/sw.js` pose une pastille **sans chiffre** (`navigator.setAppBadge()` sans argument) là
  où l'API existe ; il la retire au clic sur la notification, et `ClearAppBadge`
  (`src/ui/install/clear-app-badge.tsx`, monté par `app/(app)/recus/page.tsx`) la retire à
  l'ouverture de `/recus`. Sans l'API, rien ne se passe ; un échec est ignoré.

## Couches

Chaque fonctionnalité suit quatre couches (CLAUDE.md, « Style de code ») :

| Couche         | Contenu                                           | Dépend de              |
| -------------- | ------------------------------------------------- | ---------------------- |
| Domaine        | Règles métier pures, types, erreurs métier typées | Rien d'externe         |
| Application    | Cas d'usage (envoyer une photo, ouvrir une case…) | Domaine                |
| Infrastructure | Supabase, stockage, push, cryptographie           | Domaine, bibliothèques |
| Interface      | Pages Next.js, écrans Expo, composants            | Application            |

Le domaine et l'application vivent dans `packages/` pour être partagés par le web et le mobile.
En 3b-1, les cas d'usage de l'authentification web, qui ne s'exécutent que dans les actions
serveur Next.js, vivent dans `apps/web/src/features/` ; leurs schémas Zod sont partagés dans
`packages/core`. Il en va de même en 3c-1 pour les clés (`features/keys`), dont les schémas Zod
(`packages/core/src/keys/schemas.ts`) et l'encodage des octets
(`packages/core/src/encoding/bytes.ts` : base64url et hexadécimal stricts, aucune cryptographie)
sont partagés entre le navigateur et le serveur. En 3d, la gestion des appareils
(`features/devices`) suit le même découpage ; ses schémas Zod sont dans
`packages/core/src/devices/schemas.ts`. Elle réutilise les cas d'usage de l'authentification
(compteurs de connexion et de l'étape MFA, anti-rejeu TOTP, retrait des facteurs inconnus) : la
dépendance va de `features/devices` vers `features/auth`, jamais l'inverse. En 4b, les contacts
et invitations (`features/contacts`) suivent le même découpage, avec leurs schémas Zod dans
`packages/core/src/contacts/schemas.ts` ; ils réutilisent eux aussi `features/auth` (session,
étape MFA, compteurs, horloge, API admin, emails), dans le même sens de dépendance. En 4c, la
vérification des clés d'un contact s'y ajoute : signature et revérification par
`@lueur/crypto` (`contact-verification.ts`) dans le navigateur seulement, avec le coffre local de
`@lueur/crypto/web`. En 5c-1, les calendriers et leurs destinataires (`features/calendars`)
suivent le même découpage : schémas Zod dans `packages/core/src/calendars/schemas.ts` (titre
validé dans le navigateur, entrées des actions validées des deux côtés) et identifiants dans
`packages/core/src/ids/uuid-v7.ts` (fonction pure qui reçoit l'heure et l'aléa). Ils dépendent de
`features/auth` (session, étape MFA, compteurs) et de `features/contacts` (lecture des contacts
et de leurs clés, état de vérification, épinglage), jamais l'inverse ; seul le module
d'effacement local de `features/keys` (`interface/local-account-wipe.ts`, partagé depuis
l'ADR 0049 par la déconnexion « appareil partagé » et la suppression du compte) importe les
préfixes des traces locales à effacer. En 5c-2, les
photos s'ajoutent à `features/calendars` : schémas Zod dans `packages/core/src/items/schemas.ts`
(entrées des actions, date d'ouverture, adresse d'un dépôt) et reconnaissance du format réel
d'une image dans `packages/core/src/media/image-format.ts` (fonctions pures, réutilisables par le
mobile ; le décodage et le redimensionnement restent propres à chaque plateforme). Depuis
l'[ADR 0033](docs/adr/0033-photo-plein-ecran-et-editeur.md), les retouches avant chiffrement
(rotation, recadrage, filtre, et leur schéma Zod) sont décrites dans
`packages/core/src/media/photo-edits.ts`, selon le même partage : `@lueur/core` dit quoi dessiner,
le canevas reste dans l'interface. Depuis l'[ADR 0037](docs/adr/0037-videos-courtes.md), la
préparation d'une vidéo courte (format, durée, neutralisation des métadonnées) est dans
`packages/core/src/media/video-format.ts`, fonctions pures elles aussi. Depuis
l'[ADR 0046](docs/adr/0046-kit-de-secours.md), le PDF du kit de secours est créé par
`packages/core/src/recovery-kit/` (`recovery-kit.ts` : PDF d'une page écrit à la main, QR code
encodé par `uqr` ; `cp1252.ts` : encodage Windows-1252 des textes), sans API de plateforme pour
servir aussi au mobile ; la remise du fichier et la lecture du QR par la caméra restent dans
`features/keys`. Depuis l'[ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md) (PR B), le
texte et la matrice du QR code d'un transfert entre appareils, son parseur et les schémas Zod
des six actions serveur sont dans `packages/core/src/devices/device-transfer.ts` (aucune
cryptographie, matrice par `uqr`), pour que le mobile affiche et lise le même QR code. Le contrôle
d'origine des routes serveur est dans `server/http/same-origin.ts`. En 6, la livraison des
fichiers chiffrés s'ajoute à `features/calendars` (`application/item-reveal.ts`,
`application/download-limit.ts`, `infrastructure/edge-revealer.ts`) ; la décision d'accès reste
en base, derrière l'Edge Function. En 7a, la vue destinataire s'ajoute à `features/calendars`
(`application/received-calendars.ts` et `received-ports.ts`,
`infrastructure/supabase-received.ts`, ouverture et téléchargement dans `interface/`) : lectures
sous RLS seulement, aucune migration ; elle dépend de `features/contacts` (contact propriétaire,
`useContactVerification`), jamais l'inverse. En 7b-1, les notifications du jour de révélation
forment leur propre fonctionnalité (`features/notifications`) : envoi d'un passage du
planificateur (`application/dispatch.ts`) et préférences du compte (`application/settings.ts`,
schéma Zod partagé par le formulaire et le cas d'usage dans `packages/core`, `notificationSettingsSchema`).
Elle dépend de `features/auth` (session, étape MFA, compteurs, contexte de requête) et de
`features/calendars` (`requireCalendarSession`), et sa page de `features/keys` (garde « appareil
vérifié ») ; aucune ne dépend d'elle. L'envoi réutilise `server/notifications/security-mailer.ts`.
En 7b-2, le web push s'ajoute à `features/notifications` : abonnement de cet appareil
(`application/push-settings.ts`, même compteur que les préférences), envoi par le même passage du
planificateur (`dispatchPushNotifications` dans `application/dispatch.ts`), abonnement dans le
navigateur (`interface/push-browser.ts`) et bloc « Sur cet appareil »
(`interface/components/push-device-form.tsx`). La liste fermée des services de push et le
contrôle d'une adresse (`isKnownPushServiceUrl`, `isAllowedPushEndpoint`) sont dans
`packages/core/src/notifications/schemas.ts`, partagés par le navigateur et le serveur ; la
requête HTTP vers le service de push est dans `server/notifications/push-sender.ts`, la
signature VAPID dans `@lueur/crypto/server`. En 8a, la maintenance planifiée forme sa propre
fonctionnalité (`features/maintenance`) : elle ne dépend d'aucune autre fonctionnalité, sauf de
la constante `ITEM_MEDIA_BUCKET` de `features/calendars/infrastructure/supabase-items.ts`, et
aucune ne dépend d'elle. Le contrôle d'accès des routes internes (secret du planificateur,
comparaison à temps constant, 404 vide identique) est sorti de la route des notifications dans
`server/http/internal-route.ts`, partagé par les deux routes internes. Depuis
l'[ADR 0049](docs/adr/0049-suppression-du-compte.md), la suppression du compte forme sa propre
fonctionnalité (`features/account`) : cas d'usage `application/account-deletion.ts` (Zod,
session et étape MFA, appareil vérifié lu sous RLS avant tout secret, adresse lue avant,
réauthentification de `features/devices`, puis `public.delete_own_account` et alerte
`account_deleted`) et ses ports ; adaptateur `infrastructure/supabase-accounts.ts` (RPC avec le
client **utilisateur**, jamais `service_role`) ; action serveur, racine de composition et
formulaire client `AccountDeletionForm` dans `interface/`, monté en bas de
`/reglages/securite` ; page publique d'arrivée `app/compte-supprime/`. Elle dépend de
`features/auth` (session, étape MFA, alertes), de `features/devices` (réauthentification par
session de preuve, ADR 0012), de `features/keys` (`local-account-wipe.ts`) et de
`features/notifications` (désabonnement push du navigateur) ; aucune ne dépend d'elle. Le
schéma Zod de la confirmation tapée est dans `packages/core/src/account/schemas.ts`.

### Couches de `apps/web/src` (étapes 3b à 8a)

| Dossier                                  | Couche         | Contenu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`                                   | Interface      | Pages et route `/auth/callback` (App Router), dont `/connexion/verification` (étape MFA), `/reglages/securite` (3b-2), `/bienvenue/cles` (3c-1), `/bienvenue/reprise` (3c-2), `/reglages/appareils` (3d), `/contacts` (4b), `/calendriers` et `/calendriers/[calendarId]` (5c-1), route d'envoi des fichiers chiffrés `PUT /api/item-media/[itemId]/[revision]/[part]` (5c-2), route de livraison `GET /api/item-reveal/[itemId]/[part]` (6), `/recus` (calendriers reçus, grille du mois et filtres, ADR 0026) et `/recus/[calendarId]` (7a, renvoi vers `/recus?calendrier=…`), `/reglages/notifications` et route interne du planificateur `POST /api/internal/notifications/dispatch` (7b-1, envoi push en plus depuis 7b-2), `/compte-supprime` (ADR 0049)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `features/auth/application/`             | Application    | Cas d'usage (inscription, connexion, liens email, session, MFA, sécurité du compte), ports, durées plancher                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `features/auth/infrastructure/`          | Infrastructure | Adaptateurs Supabase Auth (GoTrue, API admin) et profil, appareil, pseudo, registre des enrôlements MFA                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `features/auth/interface/`               | Interface      | Actions serveur (dont celles des réglages de sécurité), racine de composition, gardes de page, formulaires client, messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `features/keys/application/`             | Application    | Cas d'usage des clés : premier jeu et défi signé (3c-1, `key-setup.ts`) ; remise de la sauvegarde et reprise d'une inscription abandonnée (3c-2, `key-recovery.ts`) ; contrôles communs (`authorization.ts`) ; ports ; doublures de test (`test-doubles.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `features/keys/infrastructure/`          | Infrastructure | Adaptateurs Supabase : clés et sauvegarde au nom de l'utilisateur (RLS d'amorçage) ; défis, `mark_device_verified`, `deliver_key_backup`, `reset_abandoned_signup` (`service_role`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `features/keys/interface/`               | Interface      | Actions serveur des clés, racine de composition, garde « appareil vérifié », Web Worker des clés (génération et restauration), composants client (clés, reprise, déconnexion)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `features/devices/application/`          | Application    | Cas d'usage des appareils (3d, `device-management.ts`) : liste, réauthentification par une session de preuve, déconnexion d'un autre appareil ; ports ; doublures de test (`test-doubles.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `features/devices/infrastructure/`       | Infrastructure | Adaptateurs Supabase : registre des appareils (client utilisateur, RLS), ouvreur de sessions de preuve (client isolé), `record_session_reauthentication` (`service_role`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `features/devices/interface/`            | Interface      | Actions serveur des appareils, racine de composition, composant client `DeviceList`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `features/contacts/application/`         | Application    | Cas d'usage des contacts (4b, `contact-management.ts`) : lecture, invitation à durée constante (1 s) sans email (envoyé par le planificateur, 8b-1), acceptation, refus, retrait, enregistrement d'une vérification signée (4c) ; ports ; doublures de test (`test-doubles.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `features/contacts/infrastructure/`      | Infrastructure | Adaptateurs Supabase : lecture sous RLS (`contacts` avec la vérification enregistrée, `contact_invitations`, vue `contact_profiles`, jeux actifs de `user_keys`) ; `send_contact_invitation`, `accept_contact_invitation`, `decline_contact_invitation`, `remove_contact`, `set_contact_verification` (`service_role`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `features/contacts/interface/`           | Interface      | Actions serveur des contacts, racine de composition, composant client `ContactsPanel` ; état de vérification calculé dans le navigateur (`verification-status.ts`, `components/contact-verification.tsx`, 4c) et confronté aux clés épinglées sur l'appareil (`key-pins.ts`, 5c-1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `features/calendars/application/`        | Application    | Cas d'usage des calendriers (5c-1, `calendar-management.ts`) : liste et lecture d'un calendrier avec les contacts du compte, création, renommage, suppression, ajout et retrait d'un destinataire, compteur `calendar_change` par IP avant chaque écriture ; photos (5c-2, `item-management.ts`) : liste, création, remplacement, dépôt d'un fichier chiffré, confirmation et purge après la réponse, retrait, accès d'un destinataire ajouté ; livraison d'un fichier chiffré (6, `item-reveal.ts`) et compteur `item_download` par IP (`download-limit.ts`) ; vue destinataire (7a, `received-calendars.ts`) : liste des calendriers reçus et lecture d'un calendrier reçu, avec le contact propriétaire et l'état « vu » (ADR 0038) ; cases vues (ADR 0038, `item-views.ts`) : marquage, compteur `item_view` par compte ; ports (`ports.ts`, `item-ports.ts`, port `ItemRevealer`, `received-ports.ts`) ; doublures de test (`test-doubles.ts`, `item-test-doubles.ts`)                                                                                                                                                                                                                                            |
| `features/calendars/infrastructure/`     | Infrastructure | Adaptateurs Supabase : lecture sous RLS (`calendars`, `calendar_recipients`, colonnes nommées, lectures bornées) ; `create_calendar`, `set_calendar_title`, `delete_calendar`, `add_calendar_recipient`, `remove_calendar_recipient` (`service_role`), codes SQLSTATE traduits en liste fermée ; photos (5c-2, `supabase-items.ts`) : lecture sous RLS (`items`, sa propre ligne de `item_keys`), `create_item`, `replace_item_media`, `mark_item_uploaded`, `delete_item`, `add_item_keys` (`service_role`), dépôt (`upsert: false`) et purge des fichiers du bucket `item-media` (`service_role`) ; adaptateur de l'Edge Function de révélation (6, `edge-revealer.ts`) : appel au nom de la session, puis téléchargement par le chemin signé préfixé par l'adresse de Supabase de la configuration ; calendriers reçus (7a, `supabase-received.ts`) : lecture sous RLS de la ligne `calendar_recipients` du compte, de `calendar_item_slots`, et des seules lignes `items` et `item_keys` des cases déjà ouvertes ; cases vues (ADR 0038) : lecture sous RLS de `item_views` et de `received_unseen_calendars`, écriture par `mark_items_seen` (`service_role`, `supabase-item-views.ts`)                           |
| `features/calendars/interface/`          | Interface      | Actions serveur des calendriers, racine de composition (dont `createRevealDependencies`, 6) ; scellement et ouverture des titres et plancher de révision (`title-copies.ts`, fonctions pures) ; composants client qui scellent dans le navigateur (`CalendarsOverview`, `CalendarEditor`, clés du coffre le temps d'une opération dans `owner-keys.ts`) et affichage isolé du titre (`CalendarTitleText`, `<bdi>`) ; photos (5c-2) : actions serveur (`item-actions.ts`), scellement et accès d'un destinataire ajouté (`item-sealing.ts`, fonctions pures), préparation de l'image (`components/image-processing.ts`) et section `CalendarItems` ; vue destinataire (7a) : ouverture du titre reçu et règle `canOpenFrom` (`title-copies.ts`), ouverture d'une photo (`media-opening.ts`, fonction pure), téléchargement borné (`envelope-fetch.ts`), mémoire des cases vues (`seen-items.ts` ; état en base et action `markItemsSeenAction` de `item-view-actions.ts` depuis l'ADR 0038), confiance dans les expéditeurs (`components/received-trust.ts`), chargement en URL `blob:` (`components/media-loader.ts`), composants `ReceivedCalendarsList`, `ReceivedMonthView` ; aperçu de l'expéditeur `OwnerPreview` |
| `features/notifications/application/`    | Application    | Notifications du jour de révélation (7b-1) : passage du planificateur (`dispatch.ts`, lots de 25 réservations, 8 au plus et 4 minutes au plus par passage, envois l'un après l'autre, compteurs seulement) ; préférences (`settings.ts` : session, étape MFA, Zod, compteur `notification_settings` par IP avant l'écriture) et leur schéma Zod partagé avec le formulaire (`notificationSettingsSchema` de `@lueur/core`) ; ports `NotificationClaimer` et `NotificationSettingsStore` ; doublures de test (`test-doubles.ts`) ; web push (7b-2) : passage push (`dispatchPushNotifications`, une notification vide par abonnement des comptes réservés, abonnement oublié sur 404 ou 410), abonnement de cet appareil (`push-settings.ts` : session, étape MFA, Zod, liste fermée, puis compteur `notification_settings`), ports `PushSubscriptionStore` et `PushEndpointDirectory`                                                                                                                                                                                                                                                                                                                                  |
| `features/notifications/infrastructure/` | Infrastructure | Adaptateurs Supabase (`supabase-notifications.ts`) : `claim_due_notifications` (`service_role`, réponse revalidée, adresses jamais journalisées) ; lecture de `profiles.notify_by_email` sous RLS, écriture par `set_notification_preferences` (`service_role`, 42501 traduit en `forbidden`) ; abonnements web push (7b-2) : `register_push_subscription`, `remove_push_subscription` (`service_role`, 22023 traduit en `invalid`, 42501 en `forbidden`), `push_endpoints_for` et `forget_push_endpoint` (planificateur), lignes revalidées                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `features/notifications/interface/`      | Interface      | Action serveur des préférences (`actions.ts`), racine de composition (`composition.ts` : transport SMTP partagé entre passages), formulaire client `NotificationSettingsForm` ; web push (7b-2) : actions `registerPushSubscriptionAction` et `removePushSubscriptionAction`, émetteur VAPID partagé (`vapidSigner`, `null` si le push est désactivé), abonnement dans le navigateur (`push-browser.ts`), bloc client « Sur cet appareil » (`PushDeviceForm`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `server/config/`                         | Infrastructure | Variables d'environnement du serveur, validées par Zod (`environment.ts`), dont le secret facultatif du planificateur (7b-1), les clés VAPID facultatives ensemble et l'origine du faux service de push des e2e (7b-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `server/security/`                       | Infrastructure | Compteurs de tentatives, journal de sécurité, Have I Been Pwned, IP du client, accès à `@lueur/crypto/server`, places d'envoi simultanées des fichiers chiffrés (`upload-slots.ts`, 5c-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `server/supabase/`                       | Infrastructure | Clients Supabase (utilisateur sous RLS, `service_role` pour les enveloppes RPC et l'API admin, client anonyme isolé des sessions de preuve en 3d), types générés                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `server/notifications/`                  | Infrastructure | Emails de sécurité du serveur web (`security-mailer.ts`, nodemailer, SMTP), textes fixes sans lien (3b-2), mis en forme par le gabarit commun `email-layout.ts` (HTML sans ressource distante, icône jointe en `cid:` + texte brut, ADR 0041), qui produit aussi les modèles de Supabase Auth (`auth-email-templates.ts` → `supabase/templates/`) ; depuis 7b-1, aussi l'email du jour de révélation (`item_opened_today`) ; depuis 7b-2, envoi d'une notification web push vide (`push-sender.ts` : liste fermée revérifiée, VAPID, `Content-Length: 0`, redirections refusées, 10 s au plus)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `server/observability/`                  | Infrastructure | Journal technique à codes fermés, seul point d'écriture vers la sortie du processus                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `security/`, `proxy.ts`                  | Interface      | CSP à nonce, en-têtes de sécurité, renouvellement de la session avant chaque page (sauf la route d'envoi `/api/item-media/`, exclue du proxy, 5c-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

- Depuis 8a, en plus du tableau : route interne de maintenance
  `POST /api/internal/maintenance` dans `app/` ; `features/maintenance/application/`
  (`maintenance.ts` : un passage, purges puis nettoyage des orphelins par lots de 500, 10 lots et
  4 minutes au plus, compteurs seulement ; ports `MaintenanceStore` et `OrphanMediaRemover` dans
  `ports.ts`) ; `features/maintenance/infrastructure/` (`supabase-maintenance.ts` :
  `run_maintenance_purges` et `list_orphan_media`, `service_role`, réponses revalidées, noms
  d'objets filtrés, suppression par l'API de stockage) ; `features/maintenance/interface/`
  (`composition.ts`, un seul client `service_role`) ; `server/http/` : contrôle d'origine des
  routes d'utilisateur (`same-origin.ts`, 5c-2) et contrôle partagé des routes internes
  (`internal-route.ts`, 8a) ; compteur par compte `media_upload` des dépôts dans
  `features/calendars/application/item-management.ts`.
- Depuis 8c-1 ([ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md)), en plus du
  tableau : `features/maintenance/application/security-alerts.ts` (seuils, dépassement fort,
  contrôle `runSecurityAlerts` ; ports `SecuritySignalStore` et `OpsAlertMailer` dans
  `ports.ts`) ; `features/maintenance/infrastructure/supabase-security-signals.ts`
  (`read_security_signals` et `claim_security_alerts`, `service_role`, réponses revalidées) ;
  `createSecurityAlertDependencies` dans `features/maintenance/interface/composition.ts` ;
  `server/notifications/ops-alert-mailer.ts` (email texte brut à l'adresse d'exploitation, même
  transport SMTP que `security-mailer.ts`).
- Depuis 8b-1 ([ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md)), en plus du
  tableau : **point d'envoi unique des alertes de sécurité**
  `features/auth/application/security-alerts.ts` (`sendSecurityAlert` : adresse lue dans
  Supabase Auth, puis compteur `security_email` par compte et par type, puis envoi), appelé par
  `mfa.ts`, `account-security.ts`, `features/devices/application/device-management.ts` et
  `features/keys/application/authorization.ts` (`notifyAccountHolder`) ; aucun autre module
  n'appelle le mailer pour une alerte (test d'architecture). Les emails d'invitation partent de
  `features/notifications/application/dispatch.ts` (`dispatchInvitationEmails`, port
  `NotificationClaimer.claimDueInvitationEmails`, adaptateur `claim_due_invitation_emails`) ;
  `features/contacts` n'envoie plus d'email et n'utilise plus `after()`. Le port
  `BackgroundTasks` (tâches après la réponse) est défini dans
  `features/calendars/application/item-ports.ts`, son seul utilisateur (purges des fichiers).
- Depuis la vue reçue unifiée ([ADR 0026](docs/adr/0026-vue-recue-unifiee.md)), en plus du
  tableau : page `app/(app)/recus/page.tsx` (`readReceivedOverview` de
  `features/calendars/application/received-calendars.ts`, au plus `MAX_OVERVIEW_CALENDARS` = 50
  calendriers) ; dans `features/calendars/interface/components/` : grille générique du mois
  `month-grid/` (`month-calendar.ts` et `swipe.ts`, fonctions pures ; `month-grid.tsx`,
  `use-device-today.ts`, `use-horizontal-swipe.ts`), vue unifiée `received-month/` (logique pure
  `received-days.ts` et `viewer-sequence.ts` ; `received-month-view.tsx`, `day-viewer.tsx`,
  `calendar-filter-chips.tsx`, `day-dots.tsx`, `calendar-label.tsx`), grille du propriétaire
  `owner-month/` (logique pure `owner-days.ts` ; envoi d'une photo `photo-sending.ts`, miniatures
  `use-owner-thumbnails.ts`, case `owner-day-cell.tsx`, édition d'un jour `day-editor.tsx` ;
  depuis l'ADR 0033, éditeur de photo `photo-editor.tsx` et vignette d'une photo pas encore
  envoyée `pending-photo-thumb.tsx`), photo en plein écran avec zoom `photo-zoom/` (calculs purs
  `zoom-math.ts` ; `photo-zoom.tsx`, ADR 0033), porte d'une case reçue `slot-door.tsx` (extraite
  de l'ancien `ReceivedCalendar`, supprimé) et affichage d'une date flottante
  `reveal-local-format.ts`. `CalendarItems` ne montre plus une
  liste mais la grille du propriétaire. Issue fermée `day_full` dans
  `features/calendars/application/item-ports.ts` (voir
  [Grille du propriétaire](#grille-du-propriétaire-et-édition-dun-jour-adr-0026-d4-et-d5)).
- Depuis l'[ADR 0046](docs/adr/0046-kit-de-secours.md), en plus du tableau, dans
  `features/keys` : reconnaissance du texte d'un QR de kit (`application/recovery-kit-scan.ts`,
  `phraseFromKitQr`, fonction pure : 12 mots en minuscules, 400 caractères au plus) ; remise du
  PDF à l'utilisateur (`interface/recovery-kit-save.ts`, `saveRecoveryKit` : partage du système
  sur un appareil tactile, téléchargement par une adresse `blob:` révoquée aussitôt ailleurs) ;
  lecteur « Scanner mon kit » (caméra arrière et `jsqr`). Voir
  [Kit de secours](#kit-de-secours-adr-0046).
- Depuis l'[ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md) (PR B), toujours dans
  `features/keys` : cas d'usage des transferts entre appareils (`application/device-transfers.ts`,
  doublures `application/device-transfer-doubles.ts`), magasin
  (`infrastructure/supabase-device-transfers.ts`), six actions serveur
  (`interface/device-transfer-actions.ts`), composition (`createDeviceTransferDependencies` dans
  `interface/composition.ts`) et trois composants : `device-transfer-target.tsx`,
  `device-transfer-source.tsx` et `qr-code-image.tsx` (QR code en SVG). Le lecteur de la caméra,
  d'abord écrit pour le kit, est devenu générique : `interface/components/qr-code-scanner.tsx`
  (ex-`recovery-kit-scanner.tsx`) exporte `QrCodeScanner`, paramétré par une fonction `decode`,
  partagé par « Scanner mon kit » (`RecoveryKitScanner`, désormais une fine enveloppe) et par
  l'ajout d'un appareil. Voir
  [Ajout d'un appareil par QR code](#ajout-dun-appareil-par-qr-code-adr-0047).
- Depuis 5a, les pages sont stylées par le design system (voir
  [Design system](#design-system-étape-5a)) ; leur structure et leurs classes n'ont pas changé.
- Depuis l'[ADR 0028](docs/adr/0028-interface-app-mobile.md), en plus du tableau : les pages
  connectées sont sous `app/(app)/` (groupe de routes, adresses inchangées, `layout.tsx` de la
  navigation), le manifeste dans `app/manifest.ts`, et les composants d'interface partagés
  (navigation, icônes, logo, en-tête de page) dans `ui/`, qui ne dépend d'aucune fonctionnalité
  (voir [Interface « application mobile »](#interface--application-mobile--adr-0028)).
- Depuis l'[ADR 0036](docs/adr/0036-reactions-sur-les-photos.md), les réactions forment leur
  propre fonctionnalité `features/reactions` : `application/` (cas d'usage `reactions.ts` :
  session, étape MFA, Zod, compteur `calendar_change` avant chaque écriture ; ports `ports.ts` ;
  doublures `test-doubles.ts`), `infrastructure/` (`supabase-reactions.ts` : lecture sous RLS de
  `item_reactions`, lignes revalidées ; `set_item_reaction` et `delete_item_reaction` en
  `service_role`, SQLSTATE traduits en liste fermée) et `interface/` (actions serveur,
  composition, scellement, tombe, ouverture et mémoire des révisions dans `reaction-copies.ts`,
  ouverture en lot côté expéditeur dans `owner-reactions.ts`, fonctions pures ; composants
  `ReactionBar`, `ReactionList` et hook `useOwnerReactions`). Elle dépend de `features/auth`
  (session, contexte de requête) et de `features/calendars` (`requireCalendarSession`,
  `consumeCalendarAttempt`, `owner-keys.ts`, mémoire des révisions de `title-copies.ts`,
  conversion des `bytea`) ; `features/calendars` n'en importe que des composants et des types
  d'interface (`DayViewer`, `DayEditor`, `CalendarItems`, `CalendarEditor`). Schémas Zod dans
  `packages/core/src/reactions/schemas.ts`.
- Les cas d'usage ne dépendent que des ports (`features/auth/application/ports.ts`,
  `features/keys/application/ports.ts`, `features/devices/application/ports.ts`,
  `features/contacts/application/ports.ts`, `features/calendars/application/ports.ts`,
  `features/calendars/application/item-ports.ts`,
  `features/calendars/application/received-ports.ts`,
  `features/notifications/application/ports.ts`, `features/maintenance/application/ports.ts`,
  `features/reactions/application/ports.ts`) :
  ils se testent en unitaire avec des doublures,
  l'infrastructure en e2e contre la pile locale.
- Les modules qui lisent la configuration du serveur, manipulent un secret ou créent un client
  Supabase importent `server-only` : le build échoue s'ils sont importés côté client.
- Les fonctions cryptographiques propres au serveur (pseudonymisation, cookie d'appareil, requête
  Have I Been Pwned, codes de secours MFA, anti-rejeu des codes TOTP) sont dans
  `@lueur/crypto/server`, point d'entrée séparé, jamais importé par le navigateur ni par le
  mobile. Elles utilisent cinq clés dérivées du secret du serveur, une par usage :
  `attempt-subject`, `audit-ip`, `device-cookie`, `mfa-recovery-code` et `totp-replay`
  (`packages/crypto/src/server/server-keys.ts`). La comparaison du secret des routes internes
  (`matchesBearerSecret`, 7b-1 : BLAKE2b-256 des deux valeurs puis `timingSafeEqual`) n'utilise
  aucune de ces clés, pas plus que la signature VAPID du web push (7b-2, clé P-256 propre, lue
  dans la configuration). Les schémas Zod des formulaires sont dans
  `@lueur/core` (`packages/core/src/auth/schemas.ts`), partagés avec le client.
- Les emails d'alerte viennent de deux sources : Supabase Auth pour ses alertes natives (mot de
  passe, adresse, facteur MFA ajouté ou retiré ; gabarits dans `supabase/templates/`) et
  `server/notifications/security-mailer.ts` pour le reste (code de secours utilisé, facteur
  inconnu retiré, déconnexion de tous les appareils ; depuis 3c-2, nouvel appareil, création des
  clés recommencée, tentative de création d'autres clés ; depuis 3d, appareil déconnecté ;
  depuis 4b, email de synthèse « nouvelle invitation », sans pseudo ni nombre, au plus un par
  invité et par 24 h, envoyé depuis 8b-1 par le planificateur ; depuis 7b-1, email du jour de
  révélation « une case s'est ouverte », au plus un par destinataire et par jour local ; depuis
  l'ADR 0032, passkey ajoutée ou retirée). Depuis
  8b-1, les alertes de sécurité passent toutes par `sendSecurityAlert`
  (`features/auth/application/security-alerts.ts`) : 5 par 24 h par compte et par type, sauf
  `key_backup_delivered` ; plafond atteint signalé `security_mail_capped` ; échec ouvert si le
  compteur est en panne. Depuis l'[ADR 0041](docs/adr/0041-emails-mis-en-forme.md), tous ces
  emails, ainsi que les quatre emails à lien de Supabase Auth (confirmation, lien de connexion,
  réinitialisation, changement d'adresse), sortent du même gabarit
  (`server/notifications/email-layout.ts`) ; les fichiers de `supabase/templates/` sont générés
  depuis `server/notifications/auth-email-templates.ts` et vérifiés octet pour octet par son test.
  Décisions : [ADR 0010](docs/adr/0010-mfa-codes-de-secours-et-alertes.md),
  [ADR 0011](docs/adr/0011-cles-web-coffre-local-et-defi-signe.md),
  [ADR 0012](docs/adr/0012-gestion-des-appareils-et-reauthentification.md),
  [ADR 0013](docs/adr/0013-contacts-et-invitations.md),
  [ADR 0020](docs/adr/0020-notifications-email.md) et
  [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md).

### Flux d'une connexion par mot de passe

Formulaire (validation Zod côté client) → action serveur `signInAction` → `signIn` : validation
Zod, réservation atomique d'une tentative par IP puis par identifiant
(`public.consume_auth_attempt`, `service_role`) → Supabase Auth (cookies de session httpOnly) →
journal (`public.record_auth_event`) → profil et appareil de la session (client utilisateur, RLS)
→ cookie d'appareil connu. Tout refus attend au moins 1 s. Décisions :
[ADR 0009](docs/adr/0009-authentification-web-serveur.md).

Étape MFA (3b-2) : à toute connexion, les facteurs vérifiés inconnus du site sont supprimés par
l'API admin (journal, email). Si le compte a ensuite un facteur TOTP connu, la session `aal1` est
renvoyée vers `/connexion/verification`. Le code saisi est compté (`mfa_verify`, par IP puis par compte),
réclamé contre le rejeu (`public.claim_totp_code`), puis vérifié par Supabase Auth, qui fait
passer la session en `aal2`. Un code de secours suit le même comptage, est consommé en base
(`public.consume_mfa_recovery_code`) et retire le TOTP. Décisions :
[ADR 0010](docs/adr/0010-mfa-codes-de-secours-et-alertes.md).

### Parcours d'inscription complet (étapes 3b-1 et 3c-1, ADR 0045 et 0046)

1. **Inscription** (`/inscription`) : email et mot de passe, puis lien de confirmation reçu par
   email (`/auth/callback`), qui ouvre la session ; la fenêtre d'amorçage des clés court une
   heure à partir de cette confirmation.
2. **Pseudo** (`/bienvenue`) : choix par `set_pseudo` (action serveur), puis renvoi vers
   `/espace`, dont la garde redirige vers `/bienvenue/cles` tant que l'appareil n'est pas vérifié.
3. **Clés** (`/bienvenue/cles`, composant client `KeySetup`) :
   - **génération** : un **Web Worker** (`features/keys/interface/key-generation.worker.ts`)
     génère avec `@lueur/crypto` les paires de clés, la phrase de 12 mots, la sauvegarde
     chiffrée (Argon2id) et les 3 positions à ressaisir, puis transfère le résultat à la page ;
   - **passkey proposée** ([ADR 0045](docs/adr/0045-passkey-par-defaut.md)) si l'appareil la gère
     probablement : « Activer la passkey » crée la passkey dans le geste de l'utilisateur,
     chiffre aussitôt les clés privées avec sa sortie PRF (effacée juste après) et garde
     l'**enveloppe chiffrée en mémoire**, sans rien envoyer ; annulation : on reste sur l'écran ;
     pas de PRF, sortie PRF non lue (`prf_unread`), doublon ou erreur, ou « Continuer sans
     passkey » : on passe au kit sans passkey (voir
     [Nouvel appareil par passkey](#nouvel-appareil-par-passkey-adr-0032)) ;
   - **kit de secours obligatoire** ([ADR 0046](docs/adr/0046-kit-de-secours.md)) : « Enregistrer
     mon kit de secours » crée le PDF dans le navigateur (`buildRecoveryKitPdf` de `@lueur/core`)
     et le remet par le partage du système ou le téléchargement (`saveRecoveryKit`) ; « C'est
     fait, continuer » n'apparaît qu'une fois le kit remis (une annulation du partage ne compte
     pas). Alternative : « Je préfère noter les 12 mots à la main » affiche la phrase
     (`RecoveryPhraseWords`, `recovery-phrase-view.tsx`) puis fait ressaisir 3 mots
     (`checkedWordsMatch`, `application/recovery-phrase-check.ts`) ; on peut revenir au kit
     depuis la ressaisie. Il n'y a plus de « Plus tard » : la phrase n'est **jamais écrite sur
     l'appareil** (voir [Kit de secours](#kit-de-secours-adr-0046)) ;
   - **publication** : les clés privées vont dans l'emplacement **en attente** du coffre local
     (`@lueur/crypto/web`, IndexedDB), puis l'action `publishKeysAction` écrit les clés publiques
     et la sauvegarde chiffrée sous RLS d'amorçage ; en cas de succès, les clés publiées par cet
     onglet deviennent actives et l'emplacement « phrase à noter » est seulement vidé d'une
     éventuelle phrase périmée (tentative abandonnée avant l'ADR 0046) ;
   - **vérification** : action `requestChallengeAction` (défi de 32 octets lié au compte et à la
     session, `issue_device_challenge`), signé par la page (`signDeviceChallenge`), puis action
     `verifyDeviceAction` (consommation du défi, vérification Ed25519 par la clé publique active,
     `@lueur/crypto/server`, `mark_device_verified`) ;
   - **enregistrement de l'enveloppe** de la passkey, s'il y en a une
     (`registerPasskeyBackupAction`) : seulement maintenant, car le serveur n'accepte une passkey
     que d'un appareil vérifié ; un échec n'empêche pas d'entrer (le kit est déjà remis, et
     l'espace propose à nouveau la passkey).
4. **Espace** (`/espace`) : accessible avec un jeu de clés publié et un appareil vérifié. La
   déconnexion propose d'effacer le coffre (« appareil partagé »).

```mermaid
sequenceDiagram
  participant W as Web Worker
  participant P as Page /bienvenue/cles
  participant A as Authentificateur (trousseau)
  participant V as Coffre local (IndexedDB)
  participant S as Actions serveur
  participant D as Postgres (RLS)
  P->>W: userId
  W-->>P: clés, phrase, sauvegarde chiffrée (tampons transférés)
  opt passkey acceptée (ADR 0045)
    P->>A: navigator.credentials.create (PRF)
    A-->>P: identifiant, sortie PRF
    P->>P: enveloppe chiffrée gardée en mémoire, effacement PRF
  end
  alt kit de secours (ADR 0046)
    P->>P: PDF créé dans le navigateur, partage ou téléchargement
  else phrase notée à la main
    P->>P: ressaisie de 3 mots
  end
  P->>V: clés privées (emplacement en attente)
  P->>S: clés publiques + sauvegarde chiffrée
  S->>D: user_keys, user_key_backups (amorçage)
  P->>V: promotion en clés actives
  P->>S: demande de défi
  S->>D: issue_device_challenge
  S-->>P: défi (compte, session)
  P->>S: signature Ed25519
  S->>D: consume_device_challenge, puis mark_device_verified
  opt passkey acceptée
    P->>S: registerPasskeyBackupAction (enveloppe chiffrée)
  end
```

Une nouvelle connexion dans le même navigateur repasse par `/bienvenue/cles`, qui vérifie la
nouvelle session avec les clés du coffre, sans redemander la phrase. Chaque action des clés
revérifie l'étape MFA et réserve une tentative avant d'agir : `device_verification` (IP, puis
compte) pour la publication, le défi, la réponse et la reprise ; `key_backup_delivery` (IP) pour
la remise de la sauvegarde ; `magic_link` (IP, puis email) pour le lien de reprise. Décisions :
[ADR 0011](docs/adr/0011-cles-web-coffre-local-et-defi-signe.md).

Si un **autre** jeu de clés est déjà publié (`key_set_exists`, premier jeu peut-être usurpé), rien
n'est écrit : la page alerte le titulaire, qui reçoit aussi l'email « tentative de création de
clés », et l'événement technique `key_set_conflict` est émis (3c-2).

### Kit de secours (ADR 0046)

Décisions : [ADR 0046](docs/adr/0046-kit-de-secours.md). Tout se passe sur l'appareil ; aucune
action serveur ni table n'est ajoutée, ni la phrase ni le PDF ne passent par Lueur.

- **Création du PDF** (`packages/core/src/recovery-kit/`, exporté par `@lueur/core`) :
  `buildRecoveryKitPdf` écrit à la main une page A4 (titre, pseudo, date du jour mise en forme
  par l'appelant, les 12 mots numérotés sur trois colonnes, QR code, conseils), en Helvetica
  standard et `WinAnsiEncoding` (`cp1252.ts`, aucune police embarquée), non compressé. Le QR
  (`recoveryKitQrMatrix`, encodé par `uqr`, correction d'erreur M) ne contient que les 12 mots
  séparés par une espace, en NFC (`recoveryKitQrText`) : ni adresse, ni identifiant de compte,
  ni email. Aucune API de plateforme : le mobile réutilisera le module. Pourquoi sans
  bibliothèque PDF : une page fixe tient en quelques centaines d'octets de structure, testés
  octet par octet (table `xref`, longueur du flux).
- **Remise** (`features/keys/interface/recovery-kit-save.ts`, `saveRecoveryKit`) : sur un
  appareil tactile (`pointer: coarse`), feuille de partage du système (Web Share API avec
  fichier ; une application installée sur iPhone ne sait pas télécharger un fichier créé dans
  la page) ; ailleurs, ou si le partage échoue, téléchargement par une adresse `blob:` révoquée
  aussitôt. Issue `shared`, `downloaded` ou `cancelled` (seule l'annulation du partage ne vaut
  pas remise). La copie du PDF en mémoire est mise à zéro après la remise.
- **Inscription** : étape obligatoire de `KeySetup` (voir
  [Parcours d'inscription complet](#parcours-dinscription-complet-étapes-3b-1-et-3c-1-adr-0045-et-0046)).
- **Comptes créés avant** : la page `/espace/phrase` propose aussi le kit (voir
  [Phrase gardée par les comptes créés avant l'ADR 0046](#phrase-gardée-par-les-comptes-créés-avant-ladr-0046-adr-0027)).
- **« Scanner mon kit »** (écran de restauration de `/bienvenue/cles`, proposé si
  `getUserMedia` existe en contexte sécurisé) : `RecoveryKitScanner`, enveloppe du lecteur
  générique `QrCodeScanner` (`features/keys/interface/components/qr-code-scanner.tsx`, partagé
  avec l'ajout d'un appareil par QR code depuis l'ADR 0047), ouvre la caméra arrière, lit
  toutes les 250 ms une image réduite (640 px au plus) avec `jsqr`, chargé à la demande après
  l'accord de la caméra, et efface chaque image lue. `phraseFromKitQr`
  (`features/keys/application/recovery-kit-scan.ts`) ne retient qu'un texte de 12 mots en
  minuscules (400 caractères au plus) : un autre QR est ignoré sans être affiché. La caméra est
  coupée dès la phrase lue ou à la fermeture ; la phrase suit ensuite le chemin d'une phrase
  saisie (voir [Nouvel appareil par la phrase](#nouvel-appareil-par-la-phrase-de-récupération-étape-3c-2)).

```mermaid
sequenceDiagram
  participant P as Page /bienvenue/cles
  participant C as Caméra
  participant W as Web Worker
  participant S as Actions serveur
  P->>C: getUserMedia (caméra arrière)
  C-->>P: images (jamais envoyées)
  P->>P: jsqr puis phraseFromKitQr ; image effacée
  P->>C: arrêt de la caméra (phrase lue)
  P->>S: deliverBackupAction
  S-->>P: sauvegarde chiffrée
  P->>W: phrase + sauvegarde chiffrée (Argon2id)
  W-->>P: clés, puis coffre et défi signé
```

### Phrase gardée par les comptes créés avant l'ADR 0046 (ADR 0027)

Décisions : [ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md), dont le « Plus tard »
est remplacé par l'[ADR 0046](docs/adr/0046-kit-de-secours.md) (D4). Aucun parcours n'écrit plus
de phrase dans le coffre ; ce qui suit ne sert qu'aux appareils de l'alpha dont la phrase,
mise de côté « plus tard », attend encore. Tout se passe dans le navigateur ; aucune action
serveur ni table n'est ajoutée, la phrase n'est jamais envoyée.

- **Coffre local** : troisième emplacement par compte, `recovery-phrase` (clé de stockage
  `<userId>#recovery-phrase`, données associées `…|<userId>|recovery-phrase`), à côté de `active`
  et `pending`. Format v1 de 57 octets : version, clé publique de signature du jeu sauvegardé,
  puis 12 index de mots sur 2 octets (`recoveryWordIndex` / `wordAtIndex`, `src/recovery.ts`).
  API : `savePendingRecoveryPhrase` (plus appelée par le web depuis l'ADR 0046),
  `loadPendingRecoveryPhrase` (distingue phrase lisible, absente, périmée — autre jeu que les
  clés actives — et sans clés actives à comparer), `hasPendingRecoveryPhrase` (existence seule,
  sans déchiffrement), `clearPendingRecoveryPhrase` ; `remove` (« appareil partagé ») l'efface
  aussi.
- **Bandeau** `RecoveryPhraseReminder` (`features/keys/interface/components/`), affiché sur
  `/espace`, `/calendriers`, `/calendriers/[calendarId]`, `/recus` et `/contacts` tant que
  l'emplacement existe ; il mène à `/espace/phrase`. Coffre indisponible : pas de bandeau.
- **Page `/espace/phrase`** (`app/(app)/espace/phrase/page.tsx`, mêmes gardes que l'espace :
  session et étape MFA, pseudo, jeu publié, appareil vérifié) : le composant client
  `RecoveryPhraseNotes` relit la phrase et propose d'abord le **kit de secours** (même PDF qu'à
  l'inscription, avec le pseudo ; « C'est fait » après la remise), ou bien l'affiche avec la
  même explication (`RecoveryPhraseWords`) et fait ressaisir 3 mots tirés par libsodium
  (`pickRecoveryPhraseCheck`, `checkedWordsMatch`) ; dans les deux cas, l'emplacement est
  ensuite effacé. Phrase périmée (autre jeu) : l'emplacement est vidé et la page indique qu'il
  n'y a rien à noter. Phrase illisible ou sans clés actives à comparer : rien n'est effacé, la
  page invite à réessayer plus tard.
- **Garde de `PasskeyManager`** (ADR 0045, maintenue) : la dernière passkey du jeu actif ne se
  retire pas tant qu'une telle phrase attend dans le coffre de ce navigateur.

```mermaid
sequenceDiagram
  participant B as Bandeau (pages de l'espace)
  participant P as Page /espace/phrase
  participant V as Coffre local (IndexedDB)
  B->>V: hasPendingRecoveryPhrase (existence seule)
  V-->>B: oui : lien vers /espace/phrase
  P->>V: loadPendingRecoveryPhrase (comparée au jeu actif)
  V-->>P: 12 mots, ou absente (périmée : emplacement vidé)
  alt kit de secours (ADR 0046)
    P->>P: PDF créé dans le navigateur, remis, « C'est fait »
  else phrase notée
    P->>P: ressaisie de 3 mots
  end
  P->>V: clearPendingRecoveryPhrase
```

### Nouvel appareil par la phrase de récupération (étape 3c-2)

Dans un autre navigateur (ou après l'effacement des données du site), `/bienvenue/cles` ne trouve
pas de clés utilisables dans le coffre et demande la phrase, saisie ou lue dans le QR code du kit
de secours (« Scanner mon kit », voir [Kit de secours](#kit-de-secours-adr-0046)) :

1. action `deliverBackupAction` (`features/keys/application/key-recovery.ts`) : session et étape
   MFA, compteur `key_backup_delivery` par IP (20 par 24 h), état des clés, email « nouvel
   appareil » au titulaire **avant** la remise (jamais bloquant), puis `public.deliver_key_backup`
   (`service_role` ; 5 remises par 24 h et par compte, journal `key_backup_delivered`).
   L'adaptateur revalide l'enveloppe (169 octets) et les paramètres Argon2id (`kdfParamsSchema`) ;
2. la page garde la sauvegarde **chiffrée** en mémoire et l'envoie, avec la phrase saisie, au Web
   Worker (demande `restore`, `restoreKeyBackup`) : la phrase ne part jamais au serveur, et une
   phrase fausse se corrige sans nouvelle remise ;
3. les clés restaurées vont dans le coffre local, puis le défi signé vérifie l'appareil, comme à
   l'inscription.

```mermaid
sequenceDiagram
  participant W as Web Worker
  participant P as Page /bienvenue/cles
  participant V as Coffre local (IndexedDB)
  participant S as Actions serveur
  participant D as Postgres
  P->>S: deliverBackupAction
  S->>D: deliver_key_backup (service_role)
  S->>S: email « nouvel appareil » (remise acceptée)
  S-->>P: sauvegarde chiffrée + paramètres Argon2id
  P->>W: phrase + sauvegarde chiffrée
  W-->>P: clés (tampons transférés)
  P->>V: clés actives
  P->>S: défi, puis signature Ed25519
  S->>D: consume_device_challenge, puis mark_device_verified
```

### Nouvel appareil par passkey (ADR 0032)

Décisions : [ADR 0032](docs/adr/0032-sauvegarde-des-cles-par-passkey.md). Seconde sauvegarde des
clés, chiffrée par la sortie PRF (WebAuthn) d'une passkey ; la phrase reste toujours proposée.

- **Code** : chiffrement dans `packages/crypto` (`passkey-backup.ts`) ; WebAuthn dans
  `features/keys/interface/passkey-webauthn.ts` (RP ID = nom d'hôte de la page, passkey
  découvrable) ; cas d'usage dans `features/keys/application/passkey-backups.ts` ; RPC
  `service_role` dans `features/keys/infrastructure/supabase-passkeys.ts` ; fonctions et table
  décrites dans [DATA_MODEL.md](docs/DATA_MODEL.md#sauvegardes-par-passkey-adr-0032).
- **Ajout et retrait** : Réglages → Sécurité (`PasskeyManager`), depuis un appareil vérifié ; email
  d'alerte sans contenu à chaque ajout et à chaque retrait effectif. Sur `/espace`,
  `PasskeySuggestionLoader` (serveur, dans un `<Suspense>`) affiche la carte « Ajoutez une
  passkey » tant que le compte n'en a aucune.
- **Inscription, passkey par défaut** ([ADR 0045](docs/adr/0045-passkey-par-defaut.md), D1) :
  si l'appareil gère les passkeys, `KeySetup` affiche « Protégez vos clés avec une passkey »
  avant le kit de secours. Au clic : création de la passkey, chiffrement des clés avec la sortie
  PRF, enveloppe gardée en mémoire, puis **kit de secours obligatoire**
  ([ADR 0046](docs/adr/0046-kit-de-secours.md)), publication, vérification de l'appareil et
  enfin enregistrement de l'enveloppe (voir
  [Parcours d'inscription complet](#parcours-dinscription-complet-étapes-3b-1-et-3c-1-adr-0045-et-0046)).
  Annulation : on reste sur l'écran ; pas de PRF, sortie PRF non lue (`prf_unread`), doublon ou
  erreur : kit de secours sans passkey. La règle de synchronisation de l'ADR 0045 (D2 à D4) est
  retirée par l'ADR 0046 (D5) : la phrase ne dépend plus de la synchronisation de la passkey.
  `PasskeyManager` refuse le retrait de la dernière passkey du jeu actif tant qu'une phrase
  « plus tard » d'un compte créé avant l'ADR 0046 attend d'être notée dans le coffre de ce
  navigateur.
- **Restauration** (`/bienvenue/cles`, bouton « Retrouver mes clés avec ma passkey ») :

```mermaid
sequenceDiagram
  participant A as Authentificateur (trousseau)
  participant P as Page /bienvenue/cles
  participant V as Coffre local (IndexedDB)
  participant S as Actions serveur
  participant D as Postgres
  P->>A: navigator.credentials.get (PRF, rpId)
  A-->>P: identifiant, userHandle, sortie PRF
  P->>P: userHandle = compte de la session, sinon arrêt
  P->>S: deliverPasskeyBackupAction (identifiant seul)
  S->>D: deliver_passkey_backup (compteur key_backup_delivery commun)
  S->>S: email « nouvel appareil »
  S-->>P: enveloppe + clés publiques du jeu actif
  P->>P: déchiffrement, comparaison des clés publiques, effacement PRF
  P->>V: clés actives
  P->>S: défi, puis signature Ed25519
```

### Ajout d'un appareil par QR code (ADR 0047)

Décisions : [ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md). Troisième façon d'obtenir
les clés sur un nouvel appareil, sans phrase ni passkey, quand un appareil déjà vérifié du compte
est à portée de main. La **PR A** a livré la cryptographie et la base, la **PR B** l'interface
web, les actions serveur et le test e2e. **Web seulement** : le mobile attend que
`react-native-libsodium` expose `crypto_kx` (ADR 0047, D5).

- **Code** : `packages/crypto/src/device-transfer.ts` (voir
  [Paquet `@lueur/crypto`](#paquet-lueurcrypto-étape-2)) ; `packages/core/src/devices/device-transfer.ts`
  (texte `LUEUR-T1:<transfert>:<clé publique base64url>`, données publiques seulement ; matrice
  par `uqr`, correction d'erreur M ; parseur qui ignore tout autre QR code ; schémas Zod des six
  actions) ; table `public.device_transfers` et fonctions décrites dans
  [DATA_MODEL.md](docs/DATA_MODEL.md#transferts-entre-appareils-par-qr-code-adr-0047).
- **Web** (`apps/web/src/features/keys`, couches habituelles) :
  - `application/device-transfers.ts` : six cas d'usage ; chacun vérifie la session (et l'étape
    MFA), réserve son compteur par IP, appelle la base et traduit sa réponse en issue fermée ;
  - `infrastructure/supabase-device-transfers.ts` : appels RPC `service_role`, SQLSTATE traduits,
    formes renvoyées revalidées (tailles des clés et de l'enveloppe) ;
  - `interface/device-transfer-actions.ts` : six actions serveur (`start`, `join`, `poll`,
    `seal`, `deliver` et `cancelDeviceTransferAction`), entrées revalidées par Zod, résultats
    fermés, rien de journalisé ; `interface/composition.ts` : `createDeviceTransferDependencies` ;
  - `interface/components/device-transfer-target.tsx` (nouvel appareil, écran « Retrouver vos
    clés » de `KeySetup`, bouton « Utiliser un appareil déjà connecté ») : paire éphémère, QR code
    SVG (`qr-code-image.tsx`), interrogation toutes les 2 s, code à 6 chiffres ; la relève n'a
    lieu **qu'après** « Les codes sont identiques » sur cet appareil (condition B1 de la relecture
    de la PR A), « Les codes sont différents » annule sans rien relever ; contrôle de cohérence
    des clés publiques reçues avec le jeu actif ; secrets effacés en fin de parcours, à
    l'annulation et au démontage ;
  - `interface/components/device-transfer-source.tsx` (appareil vérifié, Réglages, Appareils
    connectés, « Ajouter un appareil ») : scan par `QrCodeScanner` (`qr-code-scanner.tsx`),
    jonction, avertissement contre l'hameçonnage avec le nom et la date de connexion de
    l'appareil, comparaison du code, chiffrement des clés du coffre et dépôt.
- **Compteurs par IP** (actions serveur) : `device_transfer` (30 par heure) pour l'ouverture et
  la jonction ; `device_transfer_poll` (600 par heure, migration `20261219090000`) pour
  l'interrogation, le dépôt et l'annulation ; `key_backup_delivery` (20 par 24 h) pour la relève.
- **Alerte** : après chaque relève réussie, email `device_transfer_delivered` (texte fixe, non
  plafonné par `security_email`, comme `key_backup_delivered`), par `sendSecurityAlert`.
- **Maintenance** : `PURGE_COUNTERS` (`features/maintenance/infrastructure/supabase-maintenance.ts`)
  inclut `device_transfers`, rapporté par la purge horaire.
- **Test e2e** : `apps/web/e2e/device-transfer.spec.ts`, deux navigateurs du même compte, caméra
  simulée (vidéo Y4M du QR code) : même code sur les deux écrans, aucune remise (aucun email)
  avant la confirmation sur la cible, clés reçues après, « différents » annule.
- **Fonctions SQL** (`SECURITY DEFINER`, `service_role` seulement, compte et session tirés du JWT
  vérifié par l'action serveur) :
  - `public.start_device_transfer` : la cible (appareil non vérifié) ouvre le transfert avec sa
    clé publique éphémère ; validité de 5 minutes, transferts précédents de l'appareil supprimés ;
  - `public.join_device_transfer` : la source (appareil vérifié) rejoint avec la clé de la cible
    lue dans le QR code (égalité exigée) et sa propre clé éphémère ; une seule jonction ;
  - `public.poll_device_transfer` : lecture de l'état (clé de la source, déposé, relevé), jamais
    l'enveloppe ;
  - `public.seal_device_transfer` : la source dépose l'enveloppe (169 octets) pour le jeu de clés
    actif ; un seul dépôt ;
  - `public.deliver_device_transfer` : la cible relève l'enveloppe, comptée dans le budget commun
    `key_backup_delivery` (5 par 24 h et par compte), journalisée (`device_transfer_delivered`),
    puis effacée de la ligne ;
  - `public.cancel_device_transfer` : la cible ou la source supprime le transfert ;
  - `private.purge_device_transfers`, appelée par `public.run_maintenance_purges` : purge horaire
    des transferts expirés ou relevés.
- **Compteur** `device_transfer` : ouvertures et jonctions, 10 par heure et par compte tenu en
  base ; 30 par heure et par IP, à compter par l'action serveur (PR B).

```mermaid
sequenceDiagram
  participant C as Cible (nouvel appareil)
  participant S as Serveur (actions + Postgres)
  participant O as Source (appareil vérifié)
  C->>C: crypto_kx_keypair (paire éphémère)
  C->>S: start_device_transfer (clé publique cible)
  S-->>C: transfer_id, expires_at (5 min)
  C->>C: QR code (transfer_id + clé publique cible)
  O->>C: scan du QR code (hors serveur)
  O->>O: paire éphémère, clés de session, clé + code à 6 chiffres
  O->>S: join_device_transfer (clé cible du QR, clé publique source)
  S-->>O: nom, plateforme et date d'ajout de la cible
  C->>S: poll_device_transfer
  S-->>C: clé publique source
  C->>C: clés de session, clé + code à 6 chiffres
  Note over C,O: l'utilisateur compare les deux codes
  O->>O: XChaCha20-Poly1305 (clés privées, transcription)
  O->>S: seal_device_transfer (enveloppe, jeu de clés actif)
  C->>S: poll_device_transfer (déposé ?)
  Note over C: relève seulement après « Les codes sont identiques » sur la cible (B1)
  C->>S: deliver_device_transfer (budget commun, audit)
  S->>S: email device_transfer_delivered
  S-->>C: enveloppe (effacée de la base) + clés publiques du jeu actif
  C->>C: déchiffrement, contrôle des clés publiques, coffre local
  C->>S: défi, puis signature Ed25519 (mark_device_verified)
```

### Reprise d'une inscription abandonnée (étapes 3c-2 et 8b-2)

Passé l'heure d'amorçage sans appareil vérifié, la publication est refusée (`bootstrap_closed`) ;
le bouton « Je n'ai jamais créé de phrase » de l'écran de restauration (clés publiées par un
tiers) mène au même lien :

1. la page propose « Recevoir le lien » : action `requestResumeLinkAction`, lien magique envoyé à
   l'adresse **du compte** (lue dans Supabase Auth, jamais dans la requête), vers
   `/auth/callback?next=/bienvenue/reprise` (destination ajoutée à la liste fermée
   `ALLOWED_NEXT_PAGES` de `features/auth/application/session.ts`) ;
2. la session ouverte par le lien (étape MFA comprise) arrive sur `/bienvenue/reprise`
   (composant client `ResumeSignup`). Rien n'est effacé à l'ouverture de la page ;
3. le bouton « Recommencer » appelle `restartSignupAction` → `public.reset_abandoned_signup`, qui
   vérifie tout en base (preuve `magiclink` ou `otp` de moins de 10 minutes sur cette session,
   lue par `private.session_has_recent_email_proof`, et aucun appareil jamais vérifié), efface
   les clés jamais prouvées, révoque les autres appareils en conservant celui de la session de
   preuve (migration `20261129214500`) et rouvre la fenêtre pour cette session ;
4. email « création de vos clés recommencée », coffre local du navigateur vidé, retour sur
   `/bienvenue/cles` pour créer de nouvelles clés.

Depuis l'étape 8b-2 (migration `20261206090000`,
[ADR 0024](docs/adr/0024-recuperation-preuve-email.md)) :

- **la reprise est permise aussi pendant l'heure d'amorçage** (D1) : le titulaire alerté efface
  tout de suite un jeu publié par un tiers qui a le mot de passe, sans attendre la fin de l'heure ;
- **une connexion prouvée par email échappe à la limite des nouveaux appareils** (D2) : le
  trigger des appareils (`private.devices_apply_rules`) appelle la même fonction
  `private.session_has_recent_email_proof` ; pour une telle session, pas de limite des 10
  nouveaux appareils par 24 h, et plafond d'appareils actifs à 25 au lieu de 20. Un tiers qui se
  connecte en boucle par mot de passe ne bloque donc plus la connexion du titulaire par lien.

Aucune signature publique ne change, ni côté base ni côté web : seuls des commentaires du web ont
été mis à jour. Limites assumées : [SECURITY.md](SECURITY.md) (« Le titulaire peut se bloquer
lui-même », « Plafond de 25 appareils pour une session prouvée »).

### Gestion des appareils et réauthentification (étape 3d)

`/reglages/appareils` (lien depuis « Sécurité du compte ») liste les appareils actifs du compte
(non révoqués, liés à une session) : nom, état vérifié, dernière activité et date d'ajout,
formatées côté serveur dans le fuseau du profil. L'appareil courant est signalé ; aucun
identifiant de session ni jeton push ne part vers le navigateur. Gardes : session et étape MFA,
puis clés publiées et appareil vérifié (la RLS ne montre les autres appareils qu'à un appareil
vérifié). Décisions : [ADR 0012](docs/adr/0012-gestion-des-appareils-et-reauthentification.md).

**Déconnecter un autre appareil** : action `revokeDeviceAction` → `revokeOtherDevice`
(`features/devices/application/device-management.ts`) → mise à jour de `public.devices` **sous
le JWT de l'utilisateur**, filtrée pour exclure l'appareil courant. La décision appartient à la
base (trigger `private.devices_apply_rules`, [ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md)) :
appareil courant vérifié, premier facteur de moins de 10 minutes et `aal2` si le compte a la
MFA. Le trigger supprime la session visée (et ses refresh tokens) et journalise `device_revoked`.
Ensuite seulement, l'email `device_revoked` part au titulaire (texte fixe, sans nom d'appareil).

**Réauthentification sans nouvelle session** : si la base refuse (42501), le composant
`DeviceList` demande le mot de passe (plus le code TOTP si MFA) et appelle
`reauthenticateAction` → `reauthenticateWithPassword` :

1. session, étape MFA, Zod ; retrait des facteurs vérifiés inconnus (journal, email) ;
2. compteurs de **connexion** (`sign_in`, IP puis email du compte lu dans Supabase Auth) et, si
   MFA, de l'étape MFA (`mfa_verify`), puis réclamation du code (`claim_totp_code`), tout cela
   AVANT d'appeler Supabase Auth ;
3. un client Supabase anonyme **isolé** (`createEphemeralSupabaseClient`, sans cookie, neuf à
   chaque appel) ouvre une **session de preuve** (mot de passe, puis TOTP si demandé). Ses
   jetons ne quittent pas le serveur ; seul son `session_id` en sort ;
4. `public.record_session_reauthentication(user, session courante, session de preuve)`
   (`service_role`) vérifie **en base** la session de preuve (même compte, distincte de la
   courante, sans appareil, créée depuis moins de 2 minutes, `password` de moins de 10 minutes
   dans `auth.mfa_amr_claims`, et `totp` si le compte a un facteur vérifié), la **supprime**
   (même en cas de refus) et attache une preuve datée par le serveur à la session courante
   (`private.session_reauthentications`). Elle renvoie un booléen ; en cas de panne, le serveur
   ferme lui-même la session de preuve ;
5. compteurs effacés, journal `sign_in_succeeded` (`sign_in_failed` en cas d'échec) ;
6. pendant 10 minutes, `private.request_is_recently_authenticated()` accepte cette preuve comme
   premier facteur récent **pour la session du JWT** ; `aal2` reste exigé si MFA. Le composant
   retente alors la déconnexion une fois.

```mermaid
sequenceDiagram
  participant P as Page /reglages/appareils
  participant S as Actions serveur
  participant E as Client isolé (sans cookie)
  participant A as Supabase Auth
  participant D as Postgres
  P->>S: revokeDeviceAction (deviceId)
  S->>D: UPDATE devices (JWT de l'utilisateur, RLS)
  D-->>S: 42501 (premier facteur trop ancien)
  S-->>P: reauthentication_required
  P->>S: reauthenticateAction (mot de passe, code ?)
  S->>D: compteurs sign_in, mfa_verify, claim_totp_code
  S->>E: session de preuve
  E->>A: signInWithPassword, puis challengeAndVerify (TOTP)
  A-->>E: jetons (gardés sur le serveur)
  E-->>S: session_id de la preuve
  S->>D: record_session_reauthentication (service_role)
  D->>D: vérifie et supprime la session de preuve
  D-->>S: true (preuve valable 10 min)
  S-->>P: ok
  P->>S: revokeDeviceAction (second essai)
  S->>D: UPDATE devices (RLS) : session visée supprimée
  S->>S: email « appareil déconnecté »
  S-->>P: ok
```

**Session supprimée à distance** : le JWT de l'appareil déconnecté reste valide en signature
jusqu'à son expiration, mais il ne voit plus rien sous RLS. À la page réservée suivante, la
lecture de l'état MFA échoue ; la garde (`features/auth/interface/page-guards.ts`) demande alors
à Supabase Auth si la session existe encore (`sessionWasRevoked`, appel `/user`) et, si elle a
disparu, renvoie vers `/connexion` au lieu d'afficher une erreur. Toute autre panne reste un
refus fermé.

### Contacts et invitations (étapes 4b et 4c)

`/contacts` (onglet « Contacts » de la navigation, ADR 0028) affiche les invitations reçues en
attente, les contacts du compte, puis le formulaire d'invitation. Gardes : session et étape MFA, pseudo choisi (sinon
`/bienvenue`), clés publiées et appareil vérifié (sinon `/bienvenue/cles`). Le navigateur ne
reçoit que des pseudos et les identifiants nécessaires aux actions (invitation reçue, compte d'un
contact), jamais les invitations envoyées ni le fuseau ou l'email d'un autre compte. Décisions :
[ADR 0013](docs/adr/0013-contacts-et-invitations.md).

**Inviter** : un seul champ « email ou pseudo » (un « @ » décide de la voie), validé par Zod dans
le navigateur puis revalidé par le serveur. Action `inviteContactAction` → `inviteContact`
(`features/contacts/application/contact-management.ts`) :

1. session et étape MFA, Zod ;
2. compteur `contact_invitation` par IP (50 par 24 h, `consume_auth_attempt`) **avant** la base ;
3. `public.send_contact_invitation` (`service_role`), qui décide seule (appareil vérifié, pseudo,
   éligibilité, délais, 20 invitations par 24 h par invitant) et renvoie toujours NULL depuis
   8b-1 (de 4b à 8a : le compte à prévenir) ;
4. aucun email pendant la requête (depuis 8b-1, [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md),
   D2) : l'invité est prévenu plus tard par la route du planificateur des notifications (voir
   [Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1)) ;
5. réponse identique (`ok`) que le compte visé existe ou non, d'une **durée constante d'1 s au
   moins** (`CONTACT_INVITATION_RESPONSE_MS`), refus et exception compris.

Ni le contenu ni la durée de la réponse ne dépendent donc du compte visé (règle 12).

**Email d'invitation différé et regroupé** (8b-1) : à chaque passage (toutes les 10 minutes), la
route du planificateur appelle `public.claim_due_invitation_emails`, qui réserve en base, avant
l'envoi, les invités à prévenir (invitation en attente et visible plus récente que celles du
dernier email, aucun email depuis 24 h, invité invitable, adresse lue dans `auth.users`) ; la
route leur envoie l'email à texte fixe `contact_invitation_received`, sans pseudo ni nombre. Les
invitations d'une fenêtre de 10 minutes donnent un seul email ; celles des 24 h suivantes, un
email au bout des 24 h. Une panne SMTP fait perdre l'email, jamais en envoyer deux (limite
assumée, [SECURITY.md](SECURITY.md#limites-assumées)).

**Accepter, refuser, retirer** : `acceptInvitationAction`, `declineInvitationAction`,
`removeContactAction` → session et étape MFA, Zod (UUID), compteur `contact_change` par IP
(200 par 24 h, verrou d'1 h doublé, plafond 24 h ; migration `20261130110000`) **avant** la base,
puis `accept_contact_invitation`, `decline_contact_invitation` ou `remove_contact`
(`service_role`). Une invitation qui n'est pas une invitation en attente adressée au compte donne
`not_found`, quelle qu'en soit la raison. Aucun email à l'acceptation, au refus ni au retrait.

**Lecture** : client Supabase sous le JWT de l'utilisateur (RLS) : `contacts`,
`contact_invitations` (reçues, en attente) et vue `contact_profiles` (`user_id` et pseudo),
colonnes toujours nommées, lectures bornées. Depuis 4c, aussi la vérification enregistrée de
chaque contact (`verified_key_id`, `verification_signature`) et les jeux de clés **actifs** de
`user_keys` (politique `user_keys_select_contacts`), transmis en base64url au navigateur.

**Vérifier un contact** (4c) : la décision « vérifié » est prise **dans le navigateur**, jamais
par le serveur.

1. Affichage : `useContactVerification` lit les clés du **coffre local** (`@lueur/crypto/web`),
   ne garde que les clés publiques, puis `evaluateVerification`
   (`features/contacts/interface/verification-status.ts`) revérifie chaque signature reçue avec
   `verifyContactVerification`, sur les clés **actuelles** du contact. Résultat : `verified`,
   `unverified`, `changed` (alerte « clé changée » en tête de liste) ou `unavailable` ; toute
   donnée inattendue donne `changed` ou `unavailable`, jamais `verified`.
2. Comparaison : « Vérifier » calcule le numéro de sécurité (`computeSafetyNumber`) sur les clés
   **figées** à l'ouverture ; si les clés changent entre-temps, la comparaison est masquée.
3. Confirmation : la clé privée de signature est relue dans le coffre, la signature
   `lueur/contact-verification/v1` est produite (`signContactVerification`), puis la clé est
   effacée de la mémoire. Seule la signature part au serveur.
4. Action `verifyContactAction` → `verifyContact` : session et étape MFA, Zod (UUID, signature de
   64 octets), compteur `contact_change` par IP, puis `public.set_contact_verification`
   (`service_role`), qui exige un appareil vérifié et le jeu **actif** du contact, journalise
   `contact_verified` et ne vérifie pas la signature (elle n'est pas juge). `not_found` si la
   relation ou le jeu actif a changé.

Limite à lever avant toute rotation des clés : retour à un ancien jeu de clés (voir
[SECURITY.md](SECURITY.md#contacts-et-invitations) et l'ADR 0013).

**Épinglage des clés** (5c-1, `features/contacts/interface/key-pins.ts`) : après
`evaluateVerification`, `useContactVerification` confronte l'état à l'épingle du contact dans le
`localStorage` (une entrée par compte et par contact : identifiants et clés publiques). Une
vérification valide épingle les clés « vérifiées » ; un contact jamais vu sans vérification est
épinglé « non vérifié » ; une vérification disparue pour un contact épinglé « vérifié », ou des
clés différentes de l'épingle, donnent `changed`. Cet état sert à `/contacts` comme aux
calendriers ([ADR 0016](docs/adr/0016-ecrans-calendriers-web.md), D4).

### Calendriers et destinataires (étape 5c-1)

`/calendriers` (onglet « Mes calendriers » de la navigation, ADR 0028) liste les calendriers du
compte et propose la création derrière un « + » ; `/calendriers/[calendarId]` permet de renommer, d'ajouter ou de retirer des
destinataires parmi les contacts, et de supprimer avec confirmation. Gardes : session et étape
MFA, pseudo choisi (sinon `/bienvenue`), clés publiées et appareil vérifié (sinon
`/bienvenue/cles`). Un identifiant mal formé et un calendrier absent, supprimé ou d'un autre
compte donnent la même page 404. Les calendriers reçus s'affichent aussi sur `/calendriers`
depuis 7a (voir [Vue destinataire](#vue-destinataire-et-ouverture-des-photos-étape-7a)).
Décisions : [ADR 0016](docs/adr/0016-ecrans-calendriers-web.md).

**Lecture** (pages serveur, `features/calendars/application/calendar-management.ts`) : client
Supabase sous le JWT de l'utilisateur (RLS) : `calendars` (copie scellée du titre du
propriétaire, signature, révision) et `calendar_recipients` (identifiants des destinataires),
ainsi que les contacts du compte avec leur jeu de clés actif et leur vérification enregistrée
(même lecture que `/contacts`). Le navigateur ne reçoit que des copies scellées en base64url.

**Dans le navigateur** (composants client `CalendarsOverview` et `CalendarEditor`) :

1. les clés du propriétaire sont relues dans le coffre local pour chaque opération, puis effacées
   (`withOwnerKeys`) ;
2. ouverture : `openOwnerTitle` (`openCalendarTitle` : copie bien la sienne, signature, révision
   au moins égale au plancher local, puis scellé) ; une copie refusée s'affiche « Titre
   illisible » ; le plancher (`localStorage`, par compte et par calendrier) ne monte qu'après une
   ouverture ou une écriture réussie ;
3. création : `calendarTitleSchema`, puis `generateUuidV7` avec l'aléa de `randomBytes`, puis
   `sealTitleCopies` pour le seul propriétaire (révision 1) ;
4. renommage : `calendarTitleSchema`, puis copies pour le propriétaire et **chaque** destinataire
   actuel, à la révision suivante ; bloqué si un destinataire est à l'état `changed` ou a des
   clés illisibles ;
5. ajout d'un destinataire : le titre est rouvert depuis la copie du propriétaire, puis scellé
   pour ce seul contact à la révision actuelle, si son état le permet (`canSealFor`) ;
6. le titre affiché est isolé (`CalendarTitleText`, `<bdi>`).

**Écritures** : actions `createCalendarAction`, `renameCalendarAction`, `deleteCalendarAction`,
`addCalendarRecipientAction`, `removeCalendarRecipientAction` → session et étape MFA, Zod
(`@lueur/core`, forme des copies seulement), compteur `calendar_change` par IP (1 000 par 24 h,
verrou d'1 h doublé, plafond 24 h) **avant** la base, puis la fonction `service_role` de 5b
(`create_calendar`, `set_calendar_title`, `delete_calendar`, `add_calendar_recipient`,
`remove_calendar_recipient`), qui décide seule (appareil vérifié, propriété, plafonds, révision,
ensemble exact des destinataires). Les codes SQLSTATE deviennent une liste fermée (`invalid_input`,
`forbidden`, `not_found`, `stale`, `limit_reached`, plus `throttled`, `unavailable`,
`not_signed_in`, `mfa_required`) ; toute autre erreur est signalée par le seul événement
technique `calendar_store_unavailable`.

**Déconnexion « appareil partagé »** : le formulaire de `features/keys` efface, avec le coffre,
les épingles et les planchers de révision du compte (`clearAccountTraces`), titres et, depuis
5c-2, items ; depuis 7a, aussi les cases découvertes (`lueur:item-seen:v1`), qui ne sont plus
écrites depuis l'ADR 0038 (état « vu » en base, `public.item_views`) mais restent effacées pour
les navigateurs utilisés avant.

### Photos d'un calendrier (étape 5c-2)

Section « Photos » de `/calendriers/[calendarId]` (composant client `CalendarItems`) : ajouter une
photo avec sa date d'ouverture, la remplacer ou la retirer tant que sa case n'est ouverte pour
aucun destinataire. Décisions : [ADR 0017](docs/adr/0017-envoi-des-photos-web.md). Depuis
l'ADR 0026, la section est une grille du mois et chaque jour s'édite dans une fenêtre (voir
[Grille du propriétaire](#grille-du-propriétaire-et-édition-dun-jour-adr-0026-d4-et-d5)) ; le
parcours d'envoi d'une photo, ci-dessous, est inchangé (`owner-month/photo-sending.ts`).

```mermaid
sequenceDiagram
  participant N as Navigateur
  participant A as Actions serveur
  participant R as Route PUT /api/item-media
  participant DB as Postgres (service_role)
  participant S as Bucket item-media
  N->>N: preparePhoto : format réel, retouches, 2 048 px, JPEG sans EXIF, miniature
  N->>N: sealPhoto (sealItem) : chiffrement, accès de chaque membre, signatures
  N->>A: createItemAction / replaceItemAction (empreintes, tailles, accès)
  A->>DB: create_item / replace_item_media → item pending
  N->>R: PUT …/photo puis …/thumbnail (corps chiffré opaque)
  R->>DB: lecture sous RLS : item du compte, pending, cette révision, taille annoncée
  R->>S: upload, upsert false (409 si déjà présent)
  N->>A: confirmItemUploadAction
  A->>DB: mark_item_uploaded → item ready
  A-->>S: après la réponse : purge des révisions strictement plus anciennes
```

1. **Préparation** (`components/image-processing.ts`) : 25 Mio au plus, format réel reconnu aux
   premiers octets (`detectImageFormat`), décodage par le navigateur, retouches de l'éditeur
   revalidées par `photoEditsSchema` puis appliquées (`renderEdited`, depuis l'ADR 0033), redessin
   dans un canevas (2 048 px, miniature de 480 px tirée de la photo retouchée), ré-encodage en
   JPEG, retouches ou non : aucune métadonnée de l'original ne subsiste.
2. **Scellement** (`item-sealing.ts`, `sealPhoto`) : clés du coffre le temps de l'opération
   (`withOwnerKeys`), identifiant UUID v7 tiré avec `randomBytes` à la création, accès du
   propriétaire et de **tous** les destinataires actuels (`sealRecipients` : refus si l'un est à
   l'état `changed` ou a des clés illisibles) ; photo préparée effacée même en cas d'échec.
3. **Création** (`createItemAction`, ou `replaceItemAction` à la révision suivante) : item
   `pending` avec empreintes, tailles et accès.
4. **Dépôt** : `PUT /api/item-media/{item}/{révision}/{photo|thumbnail}`, un fichier après l'autre.
   La route contrôle l'origine (`server/http/same-origin.ts`) et le type
   `application/octet-stream`, puis `uploadItemMedia` (`item-management.ts`) : session et étape
   MFA, Zod, compteur `calendar_change` par IP puis, depuis 8a, compteur `media_upload` par compte
   (800 par 24 h, refus compris), item lu sous RLS (du compte, calendrier non supprimé,
   `pending`, cette révision), place d'envoi (`server/security/upload-slots.ts` : 2 envois et
   64 Mio par compte, budget de 160 Mio de corps par processus depuis les vidéos, ADR 0037),
   corps lu dans un seul tampon jusqu'à la taille annoncée, en 20 s plus 1 s par 256 Kio au plus,
   et refusé s'il ne l'a pas exactement, écriture `service_role` avec `upsert: false`. Réponses
   vides : 204, 400, 401, 403, 409, 429, 503. Le navigateur traite 409 comme « déjà en place ».
5. **Confirmation** (`confirmItemUploadAction`) : `mark_item_uploaded` vérifie présence et taille
   des deux fichiers, l'item passe `ready` ; la révision est retenue comme plancher local.
6. **Purge** (après la réponse, `after()`) : si l'item est encore à la révision confirmée, les
   fichiers des révisions strictement plus anciennes, lues dans le bucket ; après un retrait
   (`deleteItemAction`), tous les fichiers de l'item, et le plancher local de l'item est posé au
   maximum. Un échec est signalé par `media_purge_failed`, rattrapé par le nettoyage horaire des
   fichiers orphelins (voir [Hygiène des données](#hygiène-des-données-étape-8a)).

Une coupure réseau, un refus ou un onglet fermé avant la confirmation laissent l'item `pending` :
il apparaît « envoi inachevé » et peut être retiré.

**Pourquoi la route est exclue du proxy** (`proxy.ts`, `matcher`) : le proxy ne garde en mémoire
que les 10 premiers Mo d'un corps (`proxyClientMaxBodySize`) et tronquerait une photo chiffrée
(jusqu'à 25 Mio + 41 octets) ou une vidéo chiffrée (jusqu'à 50 Mio + 41 octets) ; relever cette limite pour tout le site exposerait chaque page à des
corps démesurés. La route lit elle-même la session et ne renvoie aucun contenu à protéger par la
CSP.

**Destinataire ajouté après coup** (`CalendarEditor`, `extendGrants` d'`item-sealing.ts`) :
aussitôt après l'ajout, pour chaque item **prêt**, `extendItemGrant` vérifie la propre signature
du propriétaire sur l'item et sur son accès (lu sous RLS), l'item attendu et le plancher de
révision local, puis enveloppe la clé de contenu pour le nouveau destinataire et signe ; les accès
sont déposés par `addItemKeysAction` (`add_item_keys`). Un item refusé n'est pas partagé ; un
partage échoué se reprend par « Partager les photos avec … ».

L'édition d'un jour montre la date d'ouverture de chaque photo (affichée telle quelle, sans
conversion de fuseau) et son état. Depuis 7a, une photo prête porte un bouton « Aperçu », qui la
télécharge par l'Edge Function de révélation (étape 6, ci-dessous) et l'ouvre avec l'accès de
l'expéditeur (voir
[Aperçu de l'expéditeur](#vue-destinataire-et-ouverture-des-photos-étape-7a)).

### Grille du propriétaire et édition d'un jour (ADR 0026, D4 et D5)

La section « Photos » de `/calendriers/[calendarId]` (`CalendarItems`) est la grille générique du
mois (`month-grid/month-grid.tsx`, `MonthGrid`), partagée avec la vue reçue. Décisions :
[ADR 0026](docs/adr/0026-vue-recue-unifiee.md), D4 et D5.

- **Cases** (`owner-month/owner-day-cell.tsx`) : un jour sans photo montre un « + » discret ; une
  photo, sa miniature ; plusieurs, 2 ou 3 cartes empilées et un badge « ×N » ; une photo figée
  porte un cadenas, un envoi inachevé une carte en pointillés. Le nom accessible de la case dit la
  date et le contenu (`dayCellLabel`, `owner-month/owner-days.ts`).
- **Miniatures** (`owner-month/use-owner-thumbnails.ts`) : même parcours que l'aperçu de
  l'expéditeur (route de révélation, sa propre signature, `ownerGrant`) ; l'Edge Function ne pose
  aucun gel pour l'expéditeur. Au plus 25 chargées d'office par affichage (`useThumbnailBudget`) ;
  les autres à l'ouverture du jour. Une miniature est indexée par item **et** révision : un
  remplacement en demande une nouvelle, l'ancienne URL `blob:` est révoquée.
- **Mois initial** (`pickInitialMonth`) : celui de la prochaine photo à venir, aujourd'hui compris,
  sinon le mois courant ; un champ « Aller au mois » mène à un mois lointain. Le jour de
  l'appareil ne sert qu'à l'affichage (`use-device-today.ts`), jamais à une ouverture.
- **Édition d'un jour** (`owner-month/day-editor.tsx`, `DayEditor`) : `<dialog>` modal, en feuille
  du bas sur téléphone, en panneau centré sur tablette et, depuis l'ADR 0028 (D4), en panneau
  latéral à droite sur PC (≥ 1024 px), où la page montre aussi la grille et les destinataires en
  deux colonnes. Photos du jour (miniature, heure, état « prête », « envoi inachevé » ou
  « figée ») ; « Aperçu » pour une photo prête ; « Remplacer » (photo prête) et « Retirer » (en
  deux temps) pour une photo non figée. « Ajouter des photos » accepte une sélection multiple
  limitée à 5 − photos présentes (`checkSelection`) : au-delà, toute la sélection est refusée sans
  rien envoyer. Une seule heure d'ouverture (minuit par défaut) vaut pour toute la sélection (`revealLocalOf`,
  revalidée par `revealLocalSchema`). Les photos sont envoyées **l'une après l'autre**
  (`sendInOrder`, chacune par `sendPhoto` de `owner-month/photo-sending.ts`, parcours de 5c-2
  inchangé) : la route de dépôt n'accorde que 2 places par compte. La première erreur arrête
  l'envoi et le bilan (`describeInterruption`) dit lesquelles sont passées ; la fenêtre ne se
  ferme pas pendant un envoi.
- **Avant l'envoi et éditeur de photo** ([ADR 0033](docs/adr/0033-photo-plein-ecran-et-editeur.md),
  D2) : une sélection (ajout ou remplacement) est d'abord listée avec ses vignettes
  (`pending-photo-thumb.tsx`), et rien ne part avant « Envoyer ». « Retoucher » ouvre
  `PhotoEditor` (`photo-editor.tsx`), une seconde `<dialog>` imbriquée : recadrage (libre, carré,
  3:4, 4:3), quarts de tour, six filtres. L'éditeur rend une description `PhotoEdits`
  (`@lueur/core`) ; le fichier d'origine n'est jamais modifié, et `preparePhoto` applique les
  retouches au moment de l'envoi, par le même code que l'aperçu.
- **Gel** : `frozen` vient de `public.calendar_item_slots` (`is_open`, déjà lisible par le
  propriétaire depuis 5b ; jamais `first_delivered_at`). C'est un confort d'affichage : la base
  refuse seule un remplacement ou un retrait d'une photo figée (55000), même depuis une vue
  périmée.
- **Plafond de 5 photos par jour, en base** (migration `20261208090000_items_per_day.sql`,
  `private.max_items_per_day()`) : `public.create_item` compte, sous le verrou du calendrier
  (`FOR NO KEY UPDATE`), les items du même jour de `reveal_local` (plage
  `[début du jour, lendemain)`, servie par l'index `(calendar_id, reveal_local)`), envois en
  attente compris, et refuse la 6e par 23514 avec le HINT stable `lueur_day_full`. L'adaptateur
  (`toWriteFailure`, `supabase-items.ts`) traduit ce seul cas en issue fermée `day_full`, distincte
  de `limit_reached` (200 items par calendrier, compteur `item_upload`) ; un HINT absent ou
  différent retombe sur `limit_reached`. Ni le message ni le HINT de la base ne partent vers le
  navigateur (règle 5). Le plafond côté client (`MAX_PHOTOS_PER_DAY`) évite seulement de préparer
  une sélection qui serait refusée. Détail : [DATA_MODEL.md](docs/DATA_MODEL.md).

### Révélation des fichiers chiffrés (étape 6)

Un fichier chiffré n'est livré qu'après sa date `reveal_local`, évaluée dans le fuseau effectif du
destinataire avec l'heure du serveur, par l'Edge Function `reveal-item` et une URL signée de 60 s
(règle 3). Décisions : [ADR 0018](docs/adr/0018-revelation-et-urls-signees.md).

```mermaid
sequenceDiagram
  participant N as Navigateur
  participant R as Route GET /api/item-reveal
  participant F as Edge Function reveal-item
  participant A as Supabase Auth
  participant DB as Postgres
  participant S as Stockage (item-media)
  N->>R: GET /api/item-reveal/{item}/{photo|thumbnail} (cookies)
  R->>R: Sec-Fetch-Site, session et étape MFA, Zod, compteur item_download par IP
  R->>F: POST { itemId, part }, Bearer jeton de la session
  F->>A: GET /auth/v1/user (jeton revérifié)
  F->>DB: authorize_item_delivery (service_role)
  DB->>DB: appareil vérifié, aal2 si MFA, compteur par compte, can_access_item, gel
  DB-->>F: chemin de l'objet, ou NULL (404)
  F->>S: signature de l'URL (60 s)
  F-->>R: { path relatif, expiresIn }
  R->>S: GET adresse de la configuration + chemin signé
  S-->>R: fichier chiffré
  R-->>N: application/octet-stream, no-store
```

1. **Route de notre origine** (`app/api/item-reveal/[itemId]/[part]/route.ts`) : le navigateur ne
   détient pas son jeton et ne parle pas à Supabase. La route refuse un `Sec-Fetch-Site` absent ou autre
   que `same-origin`, puis `revealItemMedia` (`features/calendars/application/item-reveal.ts`) exige la
   session et l'étape MFA, revalide `{ itemId, part }` par Zod et consomme le compteur
   `item_download` par IP (`download-limit.ts`).
2. **Edge Function** (`edge-revealer.ts` côté web) : `POST {SUPABASE_URL}/functions/v1/reveal-item`
   avec le jeton de la session, lu dans les cookies côté serveur. La passerelle vérifie le jeton
   (`verify_jwt`), la fonction le revérifie auprès de Supabase Auth et lit l'identifiant de
   session dans le jeton.
3. **Décision en base** : `public.authorize_item_delivery` (`service_role`) exige un appareil actif
   et vérifié et l'étape MFA (`aal2` si le compte a un facteur vérifié), consomme le compteur
   `item_download` par compte, refuse un compte qui a déjà atteint son quota de volume (1 Gio
   sur 24 h glissantes, ADR 0051), puis applique `private.can_access_item`. Tout refus d'accès
   renvoie NULL (404), sans distinction et compté. Une fois l'accès accordé, la taille vérifiée du
   fichier demandé est ajoutée au volume du compte (`private.consume_download_volume`), refus
   429 si elle ferait dépasser le quota. Pour un destinataire, la première livraison pose
   `items.first_delivered_at` : le gel de la photo devient définitif.
4. **URL signée** : la fonction signe l'objet pour 60 s et ne renvoie que le chemin **relatif**
   (`/storage/v1/object/sign/item-media/…?token=…`).
5. **Téléchargement par le serveur web** : le chemin, revérifié, est préfixé par l'adresse de
   Supabase de la configuration (jamais un hôte reçu), redirections refusées, taille annoncée
   bornée selon le rôle (`maxPartEnvelopeBytes` : 25 Mio + 41 octets pour la miniature, 50 Mio +
   41 pour le fichier principal, qui peut être une vidéo depuis l'ADR 0037 ; le navigateur
   applique ensuite la borne du type signé) ; le fichier est relayé tel quel. L'URL signée ne quitte jamais le
   serveur.

Fonction réservée au serveur du site (relecture du lot C, N1 ; ADR 0052) : le serveur Next.js
envoie l'en-tête `X-Lueur-Reveal-Secret` (variable `LUEUR_REVEAL_CALLER_SECRET`, côté serveur
seulement) ; la fonction le compare en temps constant **avant** de vérifier le jeton ou d'appeler
la base (`matchesSharedSecret`, `@lueur/crypto/shared-secret`, vendorisé dans
`supabase/functions/_shared/vendor/shared-secret.js`) et répond 403 sans corps sinon. Un compte
qui appelle la fonction avec son propre jeton ne reçoit donc plus de chemin signé réutilisable.
**Déployé en production le 2026-12-22** (ordre de déploiement : ADR 0052, D3).

Le navigateur vérifie signature, révision et empreinte avant de déchiffrer (`openItemMedia`,
depuis l'étape 7a : voir
[Vue destinataire et ouverture des photos](#vue-destinataire-et-ouverture-des-photos-étape-7a)).

**Paquet des Edge Functions** (`supabase/functions/`, ADR 0018, D5) :

| Fichier                                   | Rôle                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `reveal-item/index.ts`                    | Point d'entrée Deno, un seul appel à `serveRevealItem`                                         |
| `reveal-item/deno.json`                   | Seule table d'imports : `zod` et `@lueur/crypto/shared-secret`, vers `../_shared/vendor/`      |
| `_shared/src/reveal-item.ts`              | Traitement de la requête (`handleRevealRequest`), à dépendances injectées, testé par Vitest    |
| `_shared/src/main.ts`                     | Dépendances réelles : trois appels `fetch` (Auth, RPC PostgREST, signature), puis `Deno.serve` |
| `_shared/src/vendor-bundle.ts`            | Construction des copies de `vendor/` par Rolldown, en ASCII seulement                          |
| `_shared/scripts/vendor-zod.ts`           | Script `vendor:zod` qui régénère `vendor/zod.js`                                               |
| `_shared/scripts/vendor-shared-secret.ts` | Script `vendor:shared-secret` qui régénère `vendor/shared-secret.js`                           |
| `_shared/vendor/shared-secret.js`         | Copie produite de `packages/crypto/src/shared-secret.ts` (ADR 0052), jamais modifiée à la main |
| `_shared/vendor/zod.js`                   | Copie produite de `zod`, versionnée, jamais modifiée à la main                                 |
| `_shared/deno-globals.d.ts`               | Déclarations minimales de `Deno.env` et `Deno.serve` pour le typecheck sans Deno               |

Le préfixe `_` empêche Supabase de servir `_shared` comme une fonction. Ce paquet de l'espace de
travail (`@lueur/edge-functions`) est linté, typé et testé avec le monorepo ; Deno n'est pas
installé dans la CI, la fonction réelle est exercée par les tests e2e, que la pile locale sert
(`edge-runtime`). **Aucun paquet distant** : edge-runtime résout les spécificateurs `npm:` hors
du lockfile pnpm et ignore `deno.lock` ; d'où `fetch` sans `@supabase/supabase-js`, et `zod` en
copie locale construite depuis la version installée par pnpm. Un test reconstruit cette copie et
exige qu'elle soit identique au fichier versionné ; un autre interdit tout import distant.

### Vue destinataire et ouverture des photos (étape 7a)

`/calendriers` montre, sous « Mes calendriers », la section « Calendriers reçus » (composant client
`ReceivedCalendarsList`) ; chaque calendrier reçu mène à la vue unifiée filtrée sur lui,
`/recus?calendrier={id}`. `/espace` mène à `/recus` (tous les calendriers). Gardes : celles de
`/calendriers`. Aucune migration. Décisions : [ADR 0019](docs/adr/0019-vue-destinataire-web.md),
puis [ADR 0026](docs/adr/0026-vue-recue-unifiee.md) pour la vue unifiée (voir
[Vue unifiée](#vue-unifiée-des-calendriers-reçus-adr-0026-d1-à-d3)).

Depuis l'ADR 0026, l'ancienne page d'un calendrier reçu, `/recus/[calendarId]`, ne s'affiche plus :
elle lit le calendrier (`readReceivedCalendar`) puis redirige vers `/recus?calendrier={id}`, avec
l'identifiant relu en base. Un identifiant mal formé, un calendrier absent, supprimé, ou dont le
compte n'est pas destinataire donnent toujours la même page 404, sans distinction.

Le parcours ci-dessous vaut pour chaque calendrier de la vue unifiée.

```mermaid
sequenceDiagram
  participant P as Page serveur /recus
  participant DB as Postgres (JWT, RLS)
  participant N as Navigateur
  participant V as Coffre local et localStorage
  participant R as Route GET /api/item-reveal
  participant A as Action markItemsSeenAction
  P->>DB: calendar_recipients (sa ligne), calendar_item_slots, items et item_keys (cases ouvertes)
  P->>DB: item_views (ses cases vues, ADR 0038)
  P->>DB: contacts du compte (jeu de clés actif, vérification enregistrée)
  P-->>N: copie scellée du titre, cases (état ouvert et vu), items ouverts, contact propriétaire (base64url)
  N->>V: clés publiques du coffre, épingles du propriétaire
  N->>N: useTrustedSenders : vérification recalculée, clé retenue ou bloquée (canOpenFrom)
  N->>V: clé privée (le temps de l'opération)
  N->>N: openRecipientTitle
  Note over N: visionneuse du jour, clic sur « Ouvrir » (case ouverte)<br/>ou, case déjà vue, 300 ms sur son étape (ADR 0042)
  N->>R: fetchEnvelope : GET …/photo, lu en flux et borné
  R-->>N: fichier chiffré
  N->>N: openMedia → openItemMedia : accès, signature, item et calendrier de la case, révision, empreinte, déchiffrement
  N->>V: plancher de révision monté
  N->>N: URL blob:, image décodée, porte qui pivote, Polaroid, pastille éteinte
  N->>A: identifiant de l'item affiché (sans attendre la réponse)
  A->>DB: compteur item_view, puis mark_items_seen (service_role)
```

**Page serveur** (`readReceivedOverview`, qui appelle pour chaque calendrier reçu la même lecture
`readReceived` que `readReceivedCalendar`, `features/calendars/application/received-calendars.ts`,
adaptateur `infrastructure/supabase-received.ts`), sous le JWT de l'utilisateur, sans
`service_role` :

- la ligne `calendar_recipients` du compte (politique « sa ligne »), jointe à `calendars` pour la
  révision du titre : sa propre copie scellée du titre et la signature du propriétaire ;
- `public.calendar_item_slots` : chaque case avec sa seule date flottante et son état `is_open`,
  décidé par la base (`can_access_item`, heure du serveur, fuseau effectif) ;
- `items` et la ligne `item_keys` du compte, que la RLS ne montre que pour une case **déjà
  ouverte** pour lui : la page ne peut pas transmettre l'item d'une case fermée, même par erreur.
  L'adaptateur écarte en plus tout item que `calendar_item_slots` ne déclare pas ouvert, et tout
  item dont l'accès n'est pas à la révision actuelle ;
- depuis l'ADR 0038, les lignes `item_views` du compte pour ce calendrier (RLS : ses seules
  lignes), qui donnent `isSeen` à chaque case ; une case fermée n'est jamais « vue » ;
- le contact propriétaire (même lecture que `/contacts`), forcément un contact du destinataire
  (clé étrangère composite de 5b).

La liste « Calendriers reçus » (`listReceivedCalendars`) ne lit que les lignes
`calendar_recipients` du compte (200 au plus, du plus récent au plus ancien), ses contacts et,
depuis l'ADR 0038, `public.received_unseen_calendars()` (calendriers qui ont une case à voir) :
aucune case ni aucun item.

**Dans le navigateur** :

1. **Clé de l'expéditeur** (`components/received-trust.ts`, `useTrustedSenders`) :
   `useContactVerification` recalcule l'état du propriétaire, épinglage compris (ADR 0016, D4) ;
   sa clé publique de signature n'est retenue que si `canOpenFrom` l'accepte (`verified` ou
   `unverified`). Une clé `changed` ou illisible, ou un propriétaire qui n'est plus un contact,
   bloque **tout** (titre et photos), avec un renvoi vers `/contacts`.
2. **Titre** : `openRecipientTitle` (`title-copies.ts`, `openCalendarTitle`) avec la clé privée
   du coffre et la clé retenue ; le plancher de révision du titre ne monte qu'après une ouverture
   réussie.
3. **Téléchargement** (`envelope-fetch.ts`, `fetchEnvelope`) : `GET /api/item-reveal/{item}/{part}`
   de notre origine (étape 6), `cache: 'no-store'`, redirections refusées, corps lu en flux et
   refusé au-delà de `MAX_MEDIA_ENVELOPE_BYTES` (l'en-tête `Content-Length` n'est pas une borne).
   Jamais pour une case fermée ; pour une case ouverte pas encore vue, seulement au clic ; pour
   une case déjà vue, dans la visionneuse, seule après 300 ms sur son étape (ADR 0042, D5).
4. **Ouverture** (`media-opening.ts`, `openMedia`) : délègue à `openItemMedia` (`@lueur/crypto`)
   avec, comme contexte attendu, l'item **de la case affichée**, le calendrier de la page et le
   propriétaire comme expéditeur (jamais l'expéditeur annoncé par le serveur), le plancher de
   révision local (`lueur:item-revision:v1`) et la clé retenue. Tout refus donne « photo
   illisible », sans détail.
5. **Affichage** (`components/media-loader.ts`, `loadMedia`) : après une ouverture réussie, le
   plancher de révision monte ; l'image est copiée dans une `Blob`, les copies de travail sont
   effacées, et une URL `blob:` est créée. Elle est révoquée à la fermeture, au remplacement, au
   démontage, ou aussitôt si elle arrive après le départ de la page. Dans la visionneuse
   (ADR 0042, D6), la photo est d'abord décodée (`media-decode.ts`, dimensions posées sur
   l'`<img>`), puis gardée dans une mémoire bornée à 8 médias (`received-month/media-cache.ts`) :
   révoquée à l'éviction, au remplacement, et toutes à la fermeture de la visionneuse.
6. **Case vue** (ADR 0038 ; avant lui, `lueur:item-seen:v1` sur l'appareil seulement, ADR 0019) :
   une case vue selon la base (`isSeen`), ou affichée pendant cette visite (mémoire `SeenItems`
   de `seen-items.ts`), affiche sa miniature quand la visionneuse la montre, au plus 25 par
   affichage de la page (`MAX_AUTO_THUMBNAILS`, `useThumbnailBudget` de
   `components/slot-door.tsx`, partagé par toute la page) ; au-delà, son numéro, et la photo au
   clic. Depuis l'ADR 0042 (D5), la visionneuse ne charge plus cette miniature : la porte d'une
   case déjà vue s'ouvre seule (`autoOpen`, règle `slot-auto-open.ts`). Voir
   [Cases vues et pastilles](#cases-vues-et-pastilles--à-voir--adr-0038).
7. **Animation** (`globals.css`, classes `advent-*` et `polaroid`) : CSS seulement ; la porte
   (`SlotDoor`, `components/slot-door.tsx`) « respire » pendant le téléchargement, pivote en
   420 ms (`--duration-slow`, même jeton que `DOOR_OPENING_MS`, ADR 0042), puis la photo apparaît
   en Polaroid ; `prefers-reduced-motion` réduit le tout à un fondu. Chaque case ouvrable est un bouton au nom
   explicite ; une case fermée affiche son jour, un cadenas et sa date, lue telle quelle (aucune
   heure de l'appareil).

#### Vue unifiée des calendriers reçus (ADR 0026, D1 à D3)

`/recus` (`app/(app)/recus/page.tsx`, composant client `ReceivedMonthView` de
`components/received-month/`) réunit tous les calendriers reçus dans une seule grille du mois.

- **Lecture** (`readReceivedOverview`) : la liste des calendriers reçus, triée du plus récent au
  plus ancien puis par identifiant (ordre stable), bornée à `MAX_OVERVIEW_CALENDARS` (50) ; pour
  chacun, la lecture de 7a ci-dessus, en parallèle. La panne d'une seule lecture rend toute la page
  indisponible (une grille partielle ferait croire à un jour sans photo) ; un calendrier retiré
  entre-temps (`not_found`) est ignoré. Aucune donnée de plus qu'en 7a n'est transmise.
- **Filtres** (`calendar-filter-chips.tsx`) : « Tous », puis une puce par calendrier
  (« {titre} · {pseudo} », `calendar-label.tsx`), dans l'ordre de la lecture. Le filtre est porté
  par l'adresse (`/recus?calendrier={id}`) et mis à jour par `history.replaceState`, sans
  requête ; la page serveur ne retient qu'un identifiant de la liste (`resolveCalendarFilter`),
  toute autre valeur donne « Tous ».
- **Grille** (`month-grid/month-grid.tsx`, `MonthGrid`) : semaines du lundi au dimanche, flèches,
  « Aujourd'hui » et balayage horizontal au doigt (`use-horizontal-swipe.ts`, `swipe.ts` :
  48 px au moins, geste nettement horizontal). Chaque case montre **un point par calendrier**
  ayant une photo ce jour-là (`day-dots.tsx`, couleur stable par identifiant) : plein si au moins
  une photo est ouverte, cadenas sinon. Les cases sont rangées par la partie date de
  `reveal_local`, sans conversion de fuseau (`received-days.ts`, `groupSlotsByDay`) ; l'état vient
  de `is_open`, décidé par la base, et, depuis l'ADR 0038, de l'état « vu » (pastille « à voir »,
  voir plus bas). La grille ne télécharge rien.
- **Visionneuse** (`day-viewer.tsx`, `DayViewer`, `<dialog>` modal plein écran) : pour chaque
  calendrier du jour, une carte **intercalaire** « {titre} · {pseudo} — N photos » avec « Ouvrir »
  et « Passer », puis ses photos une à une (`viewer-sequence.ts`). Depuis l'ADR 0028 (D5),
  l'intercalaire n'apparaît que si plusieurs calendriers ont des photos ce jour-là ; sinon les
  photos s'ouvrent directement, et l'alerte « clé changée » est portée par la photo. Fond brun
  très sombre, croix pour fermer, progression en points. Balayage, boutons « Précédent »
  et « Suivant », flèches du clavier ; « Fermer » et Échap rendent le focus à la case. Chaque
  photo passe par `SlotDoor`, avec l'item attendu (calendrier de la case, propriétaire comme
  expéditeur) et la clé retenue de ce propriétaire : le parcours de 7a est inchangé. Une photo
  fermée affiche « s'ouvre le … » et n'est jamais demandée au serveur.
- **Transitions de la visionneuse** ([ADR 0042](docs/adr/0042-transitions-visionneuse.md)) :
  natives, sans dépendance. La visionneuse grandit depuis la case touchée (`@starting-style`) et
  se ferme en fondu ; d'une étape à l'autre, l'étape glisse dans le sens de la navigation
  (`<ViewTransition>` de React, types et classes dans `viewer-motion.ts`) et suit le doigt pendant
  un balayage (`onDrag` de `use-horizontal-swipe.ts`) ; à l'ouverture, le cadre de la porte
  devient le Polaroid, une fois l'image décodée (`media-decode.ts`). Une case déjà vue s'ouvre
  seule après 300 ms sur son étape (`slot-auto-open.ts`) ; les médias déchiffrés pendant
  l'ouverture restent dans une mémoire bornée (`media-cache.ts`, 8 au plus, tout révoqué à la
  fermeture). Durées et courbes : jetons `motion` de `@lueur/design-tokens` ; CSS dans la section
  « Transitions de la visionneuse » de `globals.css`, avec sa variante `prefers-reduced-motion`.
- **Plein écran avec zoom** (`photo-zoom/photo-zoom.tsx`, `PhotoZoom`,
  [ADR 0033](docs/adr/0033-photo-plein-ecran-et-editeur.md), D1) : toucher la photo l'affiche
  seule, dans la `<dialog>` de la visionneuse ; pincer, double-toucher, molette, boutons et
  clavier. Les calculs sont purs (`zoom-math.ts`) et la transformation est posée en CSSOM (la CSP
  refuse les styles en ligne). L'image est l'URL `blob:` déjà déchiffrée : rien n'est retéléchargé.
  Échap quitte d'abord le plein écran, puis la visionneuse.
- **Clé changée** : un avertissement par propriétaire bloqué, avec un renvoi vers `/contacts` ;
  son intercalaire le rappelle et rien de ses calendriers ne s'ouvre.
- **Jour de l'appareil** (`use-device-today.ts`) : lu seulement après l'hydratation, pour le mois
  affiché et la case « aujourd'hui » ; jamais pour décider d'une ouverture.

**Aperçu de l'expéditeur** (`components/owner-preview.tsx`, bouton « Aperçu » de chaque photo
prête dans l'édition d'un jour, `owner-month/day-editor.tsx`) : même route et même `loadMedia`, avec l'accès de l'expéditeur
(`ownerGrant`) et sa propre clé de signature lue dans le coffre (`'self'`). L'Edge Function ne
pose aucun gel pour l'expéditeur (ADR 0018, D1) : l'aperçu ne fige rien.

#### Cases vues et pastilles « à voir » (ADR 0038)

Décisions : [ADR 0038](docs/adr/0038-cases-vues-et-pastilles.md) (PR 1 : D1 et D2 ; PR 2 : D3,
pastille de l'onglet « Reçus » et actualisation en arrière-plan) ; table et fonctions :
[DATA_MODEL.md](docs/DATA_MODEL.md#publicitem_views) ; sécurité :
[SECURITY.md](SECURITY.md#vue-destinataire-et-ouverture-des-photos-étape-7a).

- **État en base, seule source** : `public.item_views` (une ligne par item et destinataire, sans
  date), lisible du seul destinataire. Le `localStorage` de l'ADR 0019 n'est plus lu ni écrit :
  un cache local réécrirait des vues que la base efface volontairement (média remplacé,
  destinataire retiré).
- **Lecture** (sous le JWT, sans `service_role`) : `readReceived` (`supabase-received.ts`) lit
  les lignes `item_views` du calendrier et remplit `CalendarSlot.isSeen` ; `listReceivedCalendars`
  appelle `public.received_unseen_calendars()` et remplit `ReceivedCalendarEntry.hasUnseen` pour
  la liste de `/calendriers`.
- **Écriture** : quand `SlotDoor` a affiché une photo ou une vidéo, `ReceivedMonthView` l'ajoute
  à la mémoire de la visite (la pastille s'éteint aussitôt, `withLocalSeen`) et appelle, sans
  attendre, l'action `markItemsSeenAction` (`interface/item-view-actions.ts`) → `markItemsSeen`
  (`application/item-views.ts` : session et étape MFA, Zod `seenItemIdsSchema`, compteur
  `item_view` par compte) → `createSupabaseItemViewWriter` (`infrastructure/supabase-item-views.ts`,
  client `service_role` créé pour cette seule action, `public.mark_items_seen`). Un échec n'est
  pas affiché : la case redevient « à voir » au prochain affichage de la page.
- **Pastilles** (`globals.css` : `.new-badge`, `.day-badge`, `.day-dot--unseen`) : un point sans
  chiffre, toujours décoratif, dit en toutes lettres dans le nom accessible. Case du mois
  (`day-dots.tsx` : pastille dans le coin, point du calendrier cerclé ; `describeDay` dit
  « N photos à voir ») ; puce de filtre (`calendar-filter-chips.tsx`, `hasUnseenSlot`) ; liste des
  calendriers reçus (`received-calendars-list.tsx`, d'après `hasUnseen`).
- **Pastille de l'onglet « Reçus »** (D3, `.tab-badge`) : la mise en page `app/(app)/layout.tsx`
  passe à `AppNav` (prop `badges`, par adresse de rubrique) le composant serveur
  `ReceivedTabStatus`, rendu sous un `Suspense` (la page n'attend pas). Il lit l'état par
  `readReceivedStatus` (`application/received-status.ts` : session et étape MFA) →
  `readStatus` (`supabase-received.ts`, sous le JWT, `public.received_status()`, réponse
  revalidée par `parseReceivedStatus`, toute forme inattendue = panne), puis le transforme en
  instantané (`toReceivedStatusSnapshot`, `interface/received-status-snapshot.ts` : `hasUnseen`,
  signature, `nextRevealInSeconds`) pour le composant client `ReceivedTabBadge`. Point sans
  chiffre, nom accessible « Reçus (photos à voir) ».
- **Actualisation en arrière-plan** (`received-tab-badge.tsx`), app visible seulement :
  l'action serveur `readReceivedStatusAction` (`interface/received-status-actions.ts`, sans
  entrée, réponse `ok` ou `error`) est rappelée toutes les 60 s, au retour dans l'app
  (`visibilitychange`), 1,5 s après la prochaine ouverture annoncée par le serveur (délai
  relatif, jamais l'heure de l'appareil, `nextCheckDelayMs`) et 1,5 s après l'événement
  `lueur:received-changed` qu'émet `ReceivedMonthView` quand un marquage « vu » réussit (retour
  dans l'app et case vue : jamais à moins de 5 s de la vérification précédente). La page n'est
  rechargée (`router.refresh`) que si la signature change (`shouldRefresh`) ; la pastille de
  l'icône (ADR 0030) est retirée quand il ne reste rien à voir. App cachée : aucune vérification.

### Réactions sur une photo reçue (ADR 0036)

Décisions : [ADR 0036](docs/adr/0036-reactions-sur-les-photos.md) ; table et fonctions :
[DATA_MODEL.md](docs/DATA_MODEL.md#publicitem_reactions) ; sécurité :
[SECURITY.md](SECURITY.md#réactions-sur-une-photo-reçue-adr-0036).

1. **Réagir** (destinataire, `ReactionBar` sous une photo déchiffrée de `DayViewer`, seulement si
   la clé de l'expéditeur est crue) : validation Zod du contenu (`reactionContentSchema`),
   scellement pour l'expéditeur et pour l'auteur et signature dans le navigateur
   (`sealReaction`), avec la révision de la photo affichée ; puis `reactToItemAction` → session,
   Zod, compteur `calendar_change` → `public.set_item_reaction` (appareil vérifié,
   `can_access_item`, révision suivante exacte). Un retrait signe une tombe
   (`signReactionRemoval` → `removeItemReactionAction` → `public.delete_item_reaction`).
2. **Relire la sienne** : `readMyReactionAction` (RLS) puis `openReaction` avec la copie de
   l'auteur et sa propre clé de signature ; une ligne illisible peut encore être retirée.
3. **Lire les réactions reçues** (expéditeur, `useOwnerReactions` dans `CalendarItems`) :
   `listCalendarReactionsAction` (RLS, 6 000 lignes au plus) puis `openOwnerReactions` : auteur
   connu et cru (`canOpenFrom`), photo prête à la révision attendue, signature, plancher de
   révision, scellé ; toute réaction refusée est écartée sans détail. Pastille sur la case
   (`OwnerDayCell`), liste dans l'édition du jour (`ReactionList`).

Anti-rejeu : plus haute révision vue (réaction ou tombe) dans `localStorage`, préfixe
`lueur:item-reaction-revision:v1`, clé `item@itemRevision/author` par compte. La base supprime
physiquement les réactions et les tombes au remplacement de la photo et au retrait du
destinataire. Pas de notification en V1.

### Vidéos courtes (ADR 0037)

Décisions : [ADR 0037](docs/adr/0037-videos-courtes.md) ; base :
[DATA_MODEL.md](docs/DATA_MODEL.md) (migrations `20261213090000` à `20261213092000`) ; sécurité :
[SECURITY.md](SECURITY.md#vidéos-courtes-adr-0037). Livré en deux parties : format, base et
route d'envoi, puis interface web (choix d'une vidéo, miniature, lecture ; ADR 0037, D4).

1. **Préparation sur l'appareil** (`@lueur/core`, `media/video-format.ts`, fonctions pures
   partagées avec le futur mobile) : `prepareVideo` reconnaît MP4 ou MOV à leur signature
   (`detectVideoFormat`), refuse au-delà de 50 Mio ou de 30 s, puis neutralise les métadonnées
   par liste blanche de boîtes, sans réencodage ni changement de taille. Sur le web,
   `features/calendars/interface/components/video-processing.ts` (`prepareVideoFile`) contrôle
   la taille et la signature avant toute lecture, puis exécute `prepareVideo` dans un **Web
   Worker** (`features/calendars/interface/video-preparation.worker.ts`) : octets transférés
   sans copie, demande validée par Zod, source effacée, Worker arrêté après sa réponse ou au
   bout de 30 s. La **miniature** est tirée de la vidéo nettoyée : `<video>` hors du document,
   recherche vers 0,5 s, image dessinée dans un canevas réduit à 480 px et ré-encodée en JPEG
   (`encodeJpeg` de `image-processing.ts`), chaque étape de lecture bornée à 15 s.
   `owner-month/photo-sending.ts` choisit photo ou vidéo d'après la signature
   (`isVideoFile`) et passe le `mediaType` à `sealPhoto`.
2. **Scellement** (`sealPhoto` avec `mediaType: 'video'`, puis `sealItem` de `@lueur/crypto`) :
   enveloppe v1 en un bloc, rôle `video`, type signé.
3. **Envoi** : même parcours que les photos ; la route d'envoi borne le fichier principal selon
   le type de l'item (`maxMainEnvelopeBytes` : 52 428 841 octets pour une vidéo, 26 214 441 pour
   une photo ; miniature toujours 26 214 441), réserve sa taille dans le budget du processus
   (`upload-slots.ts` : 160 Mio, 64 Mio et 2 envois par compte) et borne la durée de lecture
   (20 s plus 1 s par 256 Kio). Caddy limite les corps à 55 Mo
   (`infra/alpha/Caddyfile.lueur`).
4. **Base** : enum `media_type` avec `video`, borne par type
   (`private.item_media_sizes_are_valid`, contrainte `items_media_sizes_check`), type changeable
   par un remplacement (`replace_item_media`, `p_media_type`), type masqué (NULL) pour une case
   fermée dans `calendar_item_slots`.
5. **Ouverture** : la route de révélation et `envelope-fetch.ts` bornent le fichier principal au
   plafond vidéo (`maxPartEnvelopeBytes`), `openItemMedia` applique ensuite la borne du type
   signé et déchiffre avec le rôle qui en découle.
6. **Interface** : `media-loader.ts` annonce la vidéo déchiffrée en `video/mp4`
   (`VIDEO_BLOB_TYPE`, que Chrome et Firefox exigent aussi pour les MOV des téléphones) et la
   miniature en `image/jpeg`, d'après le type signé. `SlotDoor` transmet ce type avec l'URL
   (`onShow(url, mediaType, size)`, `size` étant `null` pour une vidéo, ADR 0042) ; la visionneuse du jour (`received-month/day-viewer.tsx`) et
   l'aperçu du propriétaire (`owner-preview.tsx`) affichent alors le **lecteur**
   `video-player.tsx` : `<video>` natif avec contrôles, `muted`, `playsInline`,
   `controlsList="nodownload"`, message « format non lu » (HEVC) sans détail du fichier ; pas
   de `PhotoZoom` pour une vidéo. Côté propriétaire, le sélecteur accepte MP4 et MOV
   (`ACCEPTED_TYPES`), une vidéo choisie n'a pas de retouche (pictogramme `VideoIcon` à la place
   de la vignette dans « Avant l'envoi »), et la grille et la liste du jour la signalent
   (pictogramme sur la miniature, mention « vidéo »). Les refus avant envoi ont leurs messages
   dans `messages.ts` (`VIDEO_REJECTION_MESSAGES`).

### Notifications du jour de révélation (étape 7b-1)

Le jour où une case s'ouvre pour lui, un destinataire reçoit au plus **un** email par jour local,
à texte fixe et sans lien, quel que soit le nombre de cases ou de calendriers. Le web push
(7b-2) réutilise la même réservation sur le canal `push` (voir
[Notifications web push](#notifications-web-push-étape-7b-2)). Décisions :
[ADR 0020](docs/adr/0020-notifications-email.md). Depuis
l'[ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md) (D2), cet email est un **secours** :
`claim_due_notifications('email', …)` ne réserve plus un compte qui a au moins un abonnement web
push. Comme l'email est traité avant le push à chaque passage, un compte dont le dernier
abonnement vient d'être oublié (404 ou 410) reçoit l'email au passage suivant, le jour même.

```mermaid
sequenceDiagram
  participant C as Planificateur (cron Scaleway, étape 9)
  participant R as Route POST /api/internal/notifications/dispatch
  participant DB as Postgres (service_role)
  participant M as security-mailer (SMTP)
  C->>R: POST, Authorization: Bearer secret (toutes les 10 min)
  R->>R: variable présente ? secret comparé à temps constant (matchesBearerSecret)
  Note over R: sinon : 404 vide identique, code internal_route_refused
  R->>DB: claim_due_notifications('email', 25), par lots (8 au plus)
  DB->>DB: verrou consultatif par canal, purge des réservations de plus de 7 jours
  DB->>DB: case déjà ouverte aujourd'hui (can_access_item, fuseau effectif), option active, adresse confirmée, aucun abonnement push (ADR 0030), pas encore notifié
  DB->>DB: insertion dans private.notification_claims (même transaction)
  DB-->>R: (recipient_id, email) réservés
  loop un email après l'autre
    R->>M: send(email, 'item_opened_today')
  end
  Note over R,DB: puis emails d'invitation différés (8b-1, ADR 0023, D2)
  R->>DB: claim_due_invitation_emails(25), par lots
  DB->>DB: invitation en attente et visible plus récente que le dernier email, aucun email depuis 24 h, invité invitable
  DB->>DB: insertion ou mise à jour de private.contact_invitation_email_state (même transaction)
  DB-->>R: (recipient_id, email) réservés
  loop un email après l'autre
    R->>M: send(email, 'contact_invitation_received')
  end
  Note over R: puis push (7b-2) ; un seul budget de durée pour les trois envois
  R-->>C: 200 { sent, failed } cumulés (503 si la base ne répond pas pour l'un des envois)
```

1. **Déclenchement** (D1) : un planificateur **externe** appelle la route interne toutes les
   10 minutes, avec `Authorization: Bearer <LUEUR_NOTIFICATION_DISPATCH_SECRET>`. Sans la
   variable, la route est désactivée. Tout refus (variable absente, en-tête absent ou mal formé,
   secret faux, autre méthode que POST) donne le même 404 vide. Ni pg_cron ni pg_net : la base
   n'appelle jamais le site, et le secret n'est pas stocké en base. Depuis 8a, ce contrôle est
   dans `server/http/internal-route.ts`, partagé avec la route de maintenance (même secret).
2. **Décision en base** (D2) : `public.claim_due_notifications` (`service_role`) choisit seule qui
   notifier et **réserve** l'envoi dans la même transaction, avant tout email (« au plus une
   fois » : une panne SMTP fait perdre une notification, jamais en envoyer deux). Le jour local est
   calculé par compte (fuseau effectif) ; un second appel simultané sur le même canal ne renvoie
   rien.
3. **Envoi** (`features/notifications/application/dispatch.ts`) : lots de 25 réservations, 8 lots
   (200 notifications) et 4 minutes au plus par passage, emails envoyés l'un après l'autre par le même transport SMTP que les emails de
   sécurité. La route ne renvoie que des compteurs, jamais une adresse ; un passage avec des
   échecs est signalé une fois par `notification_email_failed`. Depuis 8b-1, chaque passage fait
   **trois envois**, dans cet ordre : emails du jour, emails d'invitation différés
   (`dispatchInvitationEmails`, voir [Contacts et invitations](#contacts-et-invitations-étapes-4b-et-4c)),
   puis push (7b-2). Réservations indépendantes, mais **un seul budget de 4 minutes** pour le
   passage entier (`passStartedAt`, relecture 8b-1, N4) : un envoi qui commence budget épuisé ne
   réserve rien, pour ne jamais chevaucher le passage suivant.
4. **Préférence** (D4) : `/reglages/notifications` (gardes : session et étape MFA, pseudo,
   appareil vérifié) lit `profiles.notify_by_email` sous RLS ; l'action serveur
   `updateNotificationSettingsAction` revalide l'entrée par Zod, consomme le compteur
   `notification_settings` par IP, puis appelle `public.set_notification_preferences`
   (`service_role`), qui exige une session liée à un appareil vérifié. Vrai par défaut. Depuis
   l'ADR 0030, la page présente d'abord le bloc push « Sur cet appareil », puis cette option,
   décrite comme un secours.

Délai : au plus 10 minutes après l'ouverture. Une case qui s'ouvre dans les 10 dernières minutes
d'un jour local peut ne pas être notifiée (limite assumée, voir [SECURITY.md](SECURITY.md)).

### Notifications web push (étape 7b-2)

Chaque appareil qui l'a demandé reçoit, le jour où une case s'ouvre, une notification **vide**
(aucun corps) ; le service worker du site affiche un texte fixe et, depuis l'ADR 0030, pose une
pastille sans chiffre sur l'icône. Depuis l'ADR 0030, le push est le canal principal : un compte
abonné ne reçoit plus l'email du jour. Décisions :
[ADR 0021](docs/adr/0021-notifications-web-push.md) et
[ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md) ; sécurité :
[SECURITY.md](SECURITY.md#notifications-web-push-étape-7b-2).

```mermaid
sequenceDiagram
  participant N as Navigateur (push-browser.ts)
  participant SW as Service worker /sw.js
  participant S as Action serveur
  participant DB as Postgres (service_role)
  participant R as Route du planificateur
  participant P as Service de push (FCM, Mozilla, Apple, Microsoft)
  N->>N: clic « Activer sur cet appareil », permission
  N->>SW: register('/sw.js', scope '/')
  N->>P: pushManager.subscribe(userVisibleOnly, clé publique VAPID)
  P-->>N: endpoint (adresse de l'abonnement)
  N->>N: isAllowedPushEndpoint (liste fermée)
  N->>S: registerPushSubscriptionAction({ endpoint })
  S->>S: session, MFA, Zod, liste fermée, compteur notification_settings
  S->>DB: register_push_subscription (appareil vérifié, domaine push_endpoint)
  Note over R: plus tard, passage du planificateur (après les emails)
  R->>DB: claim_due_notifications('push', 25), puis push_endpoints_for
  R->>R: isAllowedPushEndpoint, jeton VAPID ES256 (aud = origine du service)
  R->>P: POST endpoint, Content-Length 0, TTL, Urgency, Authorization vapid
  P-->>R: 201, ou 404 / 410 (forget_push_endpoint)
  P->>SW: push (sans données)
  SW->>SW: showNotification(texte fixe), setAppBadge() sans chiffre (ADR 0030)
  Note over SW: clic sur la notification
  SW->>SW: clearAppBadge(), ouverture de /recus
```

1. **Abonnement** (D4, `features/notifications`) : rien n'est demandé au navigateur sans un clic
   sur « Activer sur cet appareil » (`PushDeviceForm`). `push-browser.ts` demande la permission,
   enregistre `/sw.js` (portée `/`), abonne le navigateur avec la clé publique VAPID et ne remet au
   serveur que l'adresse (`endpoint`) ; les clés `p256dh` et `auth` restent dans le navigateur.
   L'action serveur (`push-settings.ts`) vérifie session et étape MFA, l'entrée par Zod
   (`pushEndpointInputSchema`), la liste fermée, puis consomme le compteur `notification_settings`
   par IP et appelle `public.register_push_subscription` (`service_role`, appareil vérifié). La
   base garde au plus 10 abonnements par compte, et une adresse n'appartient qu'à un compte
   (transfert sur un navigateur partagé, voir [DATA_MODEL.md](docs/DATA_MODEL.md)).
   « Désactiver » supprime l'adresse côté serveur (`remove_push_subscription`), puis désabonne
   le navigateur.
2. **Liste fermée des services de push** (D3, `packages/core/src/notifications/schemas.ts`) :
   `https` sur `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`,
   `*.push.apple.com` ou `*.notify.windows.com`, lue par expression régulière (sans `URL`, pour le
   futur mobile). Vérifiée dans le navigateur, à l'enregistrement et à chaque envoi ; le domaine
   SQL `private.push_endpoint` la répète. Seule exception : `LUEUR_PUSH_TEST_ORIGIN`
   (`http://127.0.0.1[:port]`, e2e seulement).
3. **Envoi par le planificateur** (`dispatchPushNotifications`) : la route interne, après les
   emails, réserve le canal `push` par lots (au plus une notification par jour local et par
   compte ; un compte avec au moins un abonnement est dû, sans condition sur l'option email), lit
   les adresses des comptes réservés et envoie une notification par abonnement, l'une après
   l'autre. Un 404 ou un 410 fait oublier l'abonnement. La réponse cumule les compteurs des deux
   canaux ; un passage avec des échecs émet `notification_push_failed`.
4. **Requête vers le service de push** (`server/notifications/push-sender.ts`) : `POST` sans corps
   (`Content-Length: 0`), `TTL` de 24 h, `Urgency: normal`, en-tête
   `Authorization: vapid t=<jeton>, k=<clé publique>` ; redirections refusées, délai de 10 s,
   corps de la réponse ignoré. Aucune adresse n'est journalisée.
5. **Jeton VAPID** (`@lueur/crypto/server`, `vapid.ts`) : JWT ES256 (audience = origine du service
   de push, expiration à 12 h, sujet `LUEUR_VAPID_SUBJECT`) signé par `node:crypto`, exception à
   la règle 2 validée par Thibaut (ADR 0021, D1). L'émetteur est créé une fois
   (`vapidSigner` de `interface/composition.ts`) ; des clés invalides ou non appariées désactivent
   le push seul.
6. **Service worker** (`apps/web/public/sw.js`) : fichier statique de notre origine, sans
   dépendance ni cache. Il ne lit jamais `event.data`, affiche « Une case
   de l'un de vos calendriers s'est ouverte aujourd'hui. » (étiquette commune : une notification
   remplace la précédente), pose une pastille sans chiffre sur l'icône (ADR 0030) et, au clic,
   retire la pastille et ouvre les calendriers reçus (`/recus`, ADR 0030 ; `/calendriers`
   auparavant) en réutilisant une fenêtre du site.
   Depuis l'ADR 0029, il est déjà enregistré au chargement de chaque page (l'appel de
   `push-browser.ts` le retrouve) et son écouteur `fetch`, limité aux navigations, sert la page
   hors ligne (voir [Interface « application mobile »](#interface--application-mobile--adr-0028)).

Configuration : `LUEUR_VAPID_PUBLIC_KEY`, `LUEUR_VAPID_PRIVATE_KEY`, `LUEUR_VAPID_SUBJECT`
(ensemble ou aucune ; absentes, le push est désactivé et la page n'affiche pas le bloc), et
`LUEUR_PUSH_TEST_ORIGIN` (e2e seulement). Tests e2e : faux service de push local
(`apps/web/e2e/support/push-stub.mjs`) et clés VAPID tirées à l'exécution (voir le
[README](README.md#notifications-web-push-étape-7b-2)).

### Hygiène des données (étape 8a)

Une fois par heure, le planificateur appelle une seconde route interne qui purge les lignes échues
et supprime les fichiers chiffrés devenus orphelins. Décisions :
[ADR 0022](docs/adr/0022-hygiene-des-donnees.md) ; fonctions :
[DATA_MODEL.md](docs/DATA_MODEL.md#hygiène-des-données-étape-8a) ; sécurité et durées :
[SECURITY.md](SECURITY.md#hygiène-des-données-et-maintenance-planifiée-étape-8a).

Routes internes du planificateur (aucune session ; même contrôle, `server/http/internal-route.ts`,
et même secret `LUEUR_NOTIFICATION_DISPATCH_SECRET`). La route des notifications envoie les
emails et push du jour de révélation (7b-1, 7b-2) et, depuis 8b-1, les emails d'invitation
différés, sous un seul budget de durée :

| Route                                       | Fréquence  | Rôle                                                        | Réponse                                       |
| ------------------------------------------- | ---------- | ----------------------------------------------------------- | --------------------------------------------- |
| `POST /api/internal/notifications/dispatch` | 10 minutes | Emails et push du jour, emails d'invitation                 | `{ sent, failed }`, 404 ou 503                |
| `POST /api/internal/maintenance`            | 1 heure    | Purges de lignes et fichiers orphelins (8a), alertes (8c-1) | `{ rows, files, failed, alerts }`, 404 ou 503 |

```mermaid
sequenceDiagram
  participant C as Planificateur (cron Scaleway, étape 9)
  participant R as Route POST /api/internal/maintenance
  participant DB as Postgres (service_role)
  participant S as API de stockage (bucket item-media)
  C->>R: POST, Authorization: Bearer secret (toutes les heures)
  R->>R: isAuthorizedInternalRequest (temps constant)
  Note over R: sinon : 404 vide identique, code internal_route_refused
  R->>DB: run_maintenance_purges()
  DB->>DB: verrou consultatif ; purges existantes ; calendriers supprimés depuis 24 h (50) ; items pending depuis 24 h (1 000) ; signaux, transferts ; sessions échues (1 000, isolée, ADR 0050) ; tranches de volume livré hors fenêtre (ADR 0051)
  DB-->>R: compteurs (aucune ligne si le verrou est tenu)
  loop au plus 10 lots, 4 minutes
    R->>DB: list_orphan_media(500)
    DB-->>R: noms sans révision actuelle d'un item existant, créés depuis plus d'1 h
    R->>R: noms revalidés (forme, pas de ..)
    R->>S: remove(noms)
    S-->>R: objets supprimés
  end
  R->>DB: read_security_signals() (8c-1)
  DB-->>R: une ligne de nombres (dernière heure ; volume livré sur 24 h, ADR 0051)
  opt catégorie déclenchée et LUEUR_OPS_ALERT_EMAIL configurée
    R->>DB: claim_security_alerts(catégories)
    DB-->>R: catégories sans email depuis 6 h
    R->>R: + catégories en dépassement fort (5 fois le seuil, ou seuil fixé pour egress)
    R->>R: un email texte brut à l'adresse d'exploitation (SMTP)
  end
  R-->>C: 200 { rows, files, failed, alerts } (503 si la base ne répond pas aux purges)
```

1. **Déclenchement** (D1) : même contrôle que la route des notifications ; une seule variable de
   secret pour les deux routes (même appelant, même niveau de confiance).
2. **Purges de lignes** (D2, `features/maintenance/application/maintenance.ts`, `runPurges`) : la
   base exécute, sous un verrou consultatif, les purges déjà écrites (journal, compteurs, pseudos
   gelés, invitations), puis supprime les calendriers supprimés logiquement depuis plus de 24 h
   et les items restés `pending` depuis plus de 24 h (`updated_at`), avec leurs cascades, les
   tranches de signaux de plus de 7 jours (8c-1), les transferts entre appareils expirés ou
   relevés (ADR 0047), les sessions Supabase Auth échues (30 jours d'inactivité
   ou 90 jours, marge de 2 heures, ADR 0050, voir
   [Durée des sessions](SECURITY.md#durée-des-sessions-adr-0050)) et, en dernier, les tranches de
   volume livré sorties de la fenêtre de 24 h du quota (ADR 0051). La purge des sessions est
   isolée : son échec ne défait pas les autres, mais son compteur revient NULL et le passage est
   signalé comme une panne.
3. **Fichiers orphelins** (D3, `removeOrphans`) : la base désigne, l'API de stockage supprime.
   Un orphelin est un objet de `item-media` créé depuis plus d'une heure qui n'est pas un fichier
   de la révision actuelle d'un item existant. Le passage s'arrête au premier lot incomplet (les
   mêmes fichiers seraient désignés de nouveau) et le signale une fois par `media_cleanup_failed`.
   Le nettoyage est tenté même si les purges ont échoué.
4. **Alertes** (8c-1, voir ci-dessous) : contrôlées après les purges et le nettoyage, même si
   ceux-ci ont échoué ; une panne de ce contrôle ne change pas la réponse.
5. **Réponse** : compteurs seulement, jamais un nom de fichier ni un identifiant. Une base
   injoignable pour les purges donne `maintenance_store_unavailable` et 503.

Conséquence : un calendrier supprimé disparaît de la base sous 25 heures et ses fichiers dans
l'heure suivante ; aucune restauration n'existe.

#### Alertes sur comportements anormaux (étape 8c-1)

Décisions : [ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md) ; fonctions et tables :
[DATA_MODEL.md](docs/DATA_MODEL.md#signaux-de-sécurité-et-alertes-étape-8c-1) ; seuils et
limites : [SECURITY.md](SECURITY.md#supervision-et-alertes-étape-8c-1).

- **Signaux** (D1) : `public.read_security_signals()` (`service_role`) renvoie une ligne
  d'entiers sur la dernière heure : échecs et blocages de connexion (journal de sécurité),
  compteurs de connexion ou de téléchargement verrouillés, comptes à 1 000 téléchargements ou
  plus sur 24 h, refus de livraison ; depuis l'ADR 0051, deux volumes en octets sur 24 h
  glissantes (total livré, plus gros volume d'un seul compte), lus dans
  `private.download_volume_buckets`. Jamais un compte, une adresse ou une empreinte.
- **Refus de livraison comptés anonymement** (D2) : `public.authorize_item_delivery` incrémente,
  à chaque refus, le compteur de la tranche de 5 minutes en cours
  (`private.security_signal_counts`), sans compte, sans item, sans IP ; tranches purgées après
  7 jours par la maintenance.
- **Seuils dans le code** (D3, `features/maintenance/application/security-alerts.ts`) : la base
  ne fournit que des nombres, la décision « alerter ou non » est testée unitairement. Quatre
  catégories : `sign_in`, `downloads`, `access_refused` et, depuis l'ADR 0051, `egress` (1 Gio
  livré au total ou 512 Mio à un compte sur 24 h ; seuils forts fixés à 2 Gio et 1 Gio).
- **Envoi** (D4) : chaque catégorie déclenchée est écrite au journal technique, puis réservée en
  base (`public.claim_security_alerts`, au plus une fois toutes les 6 h) ; les catégories
  réservées, plus celles en dépassement fort (5 fois le seuil), partent en **un** email texte
  brut à `LUEUR_OPS_ALERT_EMAIL` (`server/notifications/ops-alert-mailer.ts`). Variable absente :
  journal technique seulement. `alerts` dans la réponse vaut 0 ou 1.

## Base de données

- Schémas `public` (exposé, sous RLS), `private` (fonctions internes), `audit` (journal).
- Aucun droit par défaut ; `GRANT` explicites et RLS sur chaque table.
- Clés primaires UUID v7, dates `timestamptz` sauf `reveal_local`.
- Comptes (étape 3a, [ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md)) : `profiles`,
  `devices`, `user_keys` (clés publiques), `user_key_backups` (sauvegarde chiffrée),
  `audit.audit_log`, et dans `private` les compteurs de tentatives et les pseudos gelés ; depuis
  3c-1, `private.device_challenges` (défis de vérification des appareils, atteints par les
  enveloppes `issue_device_challenge` et `consume_device_challenge`, réservées à `service_role`,
  [ADR 0011](docs/adr/0011-cles-web-coffre-local-et-defi-signe.md)) ; depuis 3d,
  `private.session_reauthentications` (preuve de réauthentification, une par session, écrite
  seulement par `public.record_session_reauthentication`, réservée à `service_role`,
  [ADR 0012](docs/adr/0012-gestion-des-appareils-et-reauthentification.md)).
- Contacts (étape 4a, [ADR 0013](docs/adr/0013-contacts-et-invitations.md)) :
  `contact_invitations` (invitations orientées, lisibles par l'invité seul), `contacts` (une ligne
  par sens, symétrie imposée par une clé étrangère réflexive), vue `contact_profiles` (`user_id`
  et pseudo des contacts et des invitants, jamais le fuseau), politique
  `user_keys_select_contacts` (clés publiques des contacts, lecture de `user_keys` par colonne),
  et dans `private` les délais de réinvitation après un refus ou un retrait. Écritures par quatre
  fonctions `public` réservées à `service_role` (envoi, acceptation, refus, retrait), appelées par
  les actions serveur de `/contacts` depuis 4b, et depuis 4c par `set_contact_verification`
  (colonnes `verified_key_id`, `verification_signature`, `verified_at` de `contacts`, toutes nulles
  ou toutes renseignées). Compteurs par IP `contact_invitation` (envoi) et, depuis 4b,
  `contact_change` (acceptation, refus, retrait, vérification).
- Une session n'accède aux données sensibles que si elle est liée à un appareil actif et vérifié
  et n'a pas dépassé sa durée de vie (`private.current_session_is_active_device()`, exigée par
  la RLS ; durée de vie depuis l'ADR 0050).
- Durée des sessions ([ADR 0050](docs/adr/0050-duree-des-sessions.md), migration
  `20261221100000`) : critère unique `private.session_expires_at` (30 jours sans renouvellement,
  90 jours au plus), lu par `current_session_is_active_device` et
  `session_has_verified_device` ; purge `private.purge_expired_sessions` dans
  `public.run_maintenance_purges` (nouvelle colonne `expired_sessions`, isolée). Aucune nouvelle
  table.
- Les écritures sensibles qui combinent plusieurs règles (pseudo, vérification d'un appareil,
  remise de la sauvegarde, inscription abandonnée, preuve de réauthentification) passent par des
  fonctions `public` réservées à `service_role`, appelées par les actions serveur Next.js (pseudo
  depuis 3b-1, vérification depuis 3c-1, remise de la sauvegarde et inscription abandonnée depuis
  3c-2, preuve de réauthentification depuis 3d), jamais par le client. La déconnexion d'un
  appareil, elle, reste une écriture sous RLS au nom de l'utilisateur.
- Les compteurs de tentatives et le journal de sécurité, dans `private` et `audit`, sont atteints
  par cinq enveloppes `public` réservées à `service_role`, à listes fermées (étape 3b-1,
  [ADR 0009](docs/adr/0009-authentification-web-serveur.md)).
- Calendriers et items (étape 5b, [ADR 0015](docs/adr/0015-calendriers-items-stockage.md)) :
  `calendars` (titre scellé pour le propriétaire, révision du titre, suppression logique),
  `calendar_recipients` (destinataire forcément contact, avec sa copie du titre),
  `items` (date `reveal_local`, empreintes et tailles des fichiers, révision, état `pending` ou
  `ready`), `item_keys` (clé enveloppée et signature par destinataire et pour l'expéditeur), et le
  bucket privé `item-media`, sans aucune politique pour les rôles de l'API. Lecture sous RLS
  depuis un appareil vérifié, cases fermées par `public.calendar_item_slots` ; écritures par dix
  fonctions `public` réservées à `service_role` (créer, renommer, supprimer un calendrier ; ajouter
  ou retirer un destinataire ; créer un item, confirmer son envoi, remplacer sa photo, le retirer,
  ajouter les clés d'un nouveau destinataire), appelées par les actions serveur de 5c (calendriers
  et destinataires depuis 5c-1, items depuis 5c-2). Le bucket est écrit par la route d'envoi de
  5c-2 avec le client `service_role` (`upsert: false`). Compteurs
  `item_upload` (par compte, en base) et `calendar_change` (par IP, actions serveur).
- L'accès au contenu d'un item passe uniquement par `private.can_access_item` (en place depuis
  5b) : la RLS l'utilise pour le compte de la requête, et depuis l'étape 6 l'Edge Function de
  révélation l'atteint par `public.authorize_item_delivery` (`service_role`), qui compte chaque
  appel (`item_download`, par compte) et pose `items.first_delivered_at` à la première livraison
  à un destinataire. Le gel d'une photo ouverte passe par `private.item_is_open_for_any_recipient`,
  vraie pour de bon dès cette première livraison (gel définitif, ADR 0018, D1).
- Réactions ([ADR 0036](docs/adr/0036-reactions-sur-les-photos.md)) : `item_reactions`, une
  ligne par (item, auteur), deux scellés de 2 096 octets (expéditeur, auteur) ou une tombe signée,
  révision + 1 exactement par trigger ; lecture sous RLS (l'auteur, l'expéditeur, jamais un autre
  destinataire) ; écritures par `set_item_reaction` (dont `can_access_item`) et
  `delete_item_reaction`, réservées à `service_role` ; suppression physique au remplacement de la
  photo (trigger `remove_reactions_on_replace`) et au retrait du destinataire (trigger
  `remove_item_keys`).
- Notifications (étape 7b-1, [ADR 0020](docs/adr/0020-notifications-email.md)) : colonne
  `profiles.notify_by_email` (vrai par défaut, lisible par son titulaire, écrite seulement par
  `public.set_notification_preferences`, `service_role`), type `public.notification_channel`
  (`email`, `push`), table `private.notification_claims` (envois réservés : compte, jour local,
  canal ; clé primaire sur les trois, aucun droit pour les rôles de l'API, purgée après 7 jours),
  fonction `public.claim_due_notifications` (`service_role`, seule à lire et écrire cette table,
  par `can_access_item`) et index partiel `items_reveal_local_ready_idx`. Compteur
  `notification_settings` par IP (action serveur des réglages, 50 par 24 h).
- Abonnements web push (étape 7b-2, [ADR 0021](docs/adr/0021-notifications-web-push.md)) : table
  `private.push_subscriptions` (compte, adresse unique, dates ; ni `p256dh` ni `auth`), domaine
  `private.push_endpoint` (liste fermée des services de push en défense en profondeur), écrite et
  lue par `register_push_subscription`, `remove_push_subscription`, `forget_push_endpoint`,
  `push_endpoints_for` et `claim_due_notifications` (canal `push`), toutes réservées à
  `service_role`. Même compteur `notification_settings` par IP.
- Hygiène des données (étape 8a, [ADR 0022](docs/adr/0022-hygiene-des-donnees.md)) :
  `public.run_maintenance_purges` (purges existantes, calendriers supprimés et items `pending`
  depuis plus de 24 h, par lots, sous verrou consultatif) et `public.list_orphan_media` (lecture
  seule de `storage.objects`, fichiers sans révision actuelle d'un item existant), toutes deux
  réservées à `service_role` et appelées par la route de maintenance ; nouvelle opération de
  compteur `media_upload` (par compte, 800 par 24 h), consommée par la route d'envoi. Aucune
  nouvelle table.
- Signaux de sécurité et alertes (étape 8c-1,
  [ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md)) : tables
  `private.security_signal_counts` (refus de livraison comptés anonymement par tranche de
  5 minutes) et `private.security_alert_state` (dernier email par catégorie) ;
  `public.read_security_signals` et `public.claim_security_alerts`, réservées à `service_role` ;
  `authorize_item_delivery` et la purge horaire modifiées.
- Quota de volume livré ([ADR 0051](docs/adr/0051-quota-de-volume.md), migration
  `20261221203045`) : table `private.download_volume_buckets` (octets autorisés par compte et par
  tranche d'une heure, RLS sans politique, aucun droit pour les rôles de l'API, cascade avec le
  compte), constante `private.download_volume_quota()` (1 Gio par 24 h glissantes),
  `authorize_item_delivery` qui contrôle et ajoute le volume, deux colonnes de volume dans
  `read_security_signals`, purge dans `run_maintenance_purges` (nouvelle colonne
  `download_volume_buckets`) et catégorie d'alerte `egress`.
- Délais d'exécution des rôles d'API ([ADR 0039](docs/adr/0039-anti-automatisation-lectures.md),
  D2) : `statement_timeout` de 3 s pour `anon` et de 8 s pour `authenticated`, fixés par la
  migration `20261216090000` (valeurs de l'image Supabase, désormais écrites dans le dépôt pour
  l'auto-hébergement) ; une requête qui s'emballe est annulée au lieu d'occuper une connexion.
- Transferts entre appareils par QR code
  ([ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md), PR A) : table
  `public.device_transfers` (RLS activée, aucune politique ni aucun droit pour les rôles de
  l'API), clé candidate `devices (user_id, id)` pour ses clés étrangères composites, six fonctions
  `public` réservées à `service_role` (`start`, `join`, `poll`, `seal`, `deliver` et
  `cancel_device_transfer`), purge dans `public.run_maintenance_purges` (nouvelle colonne
  `device_transfers`), opération de compteur `device_transfer` et événement d'audit
  `device_transfer_delivered`. Voir
  [Ajout d'un appareil par QR code](#ajout-dun-appareil-par-qr-code-adr-0047). Depuis la PR B :
  opération de compteur `device_transfer_poll` (migration `20261219090000`, par IP seulement).
- Garde-fous automatiques et retours arrière vérifiés : voir [DATA_MODEL.md](docs/DATA_MODEL.md).

## Flux principaux (prévus)

La cryptographie de ces flux est en place (étape 2, `sealItem` et `openItemMedia` ; étape 5b,
`sealCalendarTitle` et `openCalendarTitle` ; étape 5c-2, `extendItemGrant`), ainsi que leur côté
base de données (étape 5b) ; les actions serveur et les écrans des calendriers sont en place
depuis 5c-1, ceux des photos depuis 5c-2 ; la livraison des fichiers depuis l'étape 6 ; la vue
destinataire et le déchiffrement dans le navigateur depuis l'étape 7a ; les notifications par
email depuis l'étape 7b-1 (voir
[Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1)) et le web
push sans contenu depuis l'étape 7b-2 (voir
[Notifications web push](#notifications-web-push-étape-7b-2)).

**Création d'un calendrier** (5b en base, 5c-1 à l'écran, en place ; détail dans
[Calendriers et destinataires](#calendriers-et-destinataires-étape-5c-1)) : l'appareil génère
l'identifiant (UUID v7) → `sealCalendarTitle` (titre rempli à 256 octets, scellé et signé pour
chaque membre) → action serveur → `public.create_calendar` (`service_role`). Un renommage
rescelle pour **tous** les membres à la révision suivante (`set_calendar_title`) ; un nouveau
destinataire reçoit sa copie à la révision actuelle (`add_calendar_recipient`), puis, depuis
5c-2, ses clés pour les items prêts (`extendItemGrant`, puis `add_item_keys`).

**Envoi d'une photo, en deux temps** (5b en base, 5c-2 à l'écran, en place ; détail dans
[Photos d'un calendrier](#photos-dun-calendrier-étape-5c-2)) : suppression des EXIF et
redimensionnement sur l'appareil → `sealItem` : clé aléatoire par révision → chiffrement
XChaCha20-Poly1305 de la photo et de la miniature → clé enveloppée pour chaque destinataire et
pour l'expéditeur → signature Ed25519 **par destinataire**. Puis :

1. action serveur → `public.create_item` (`service_role`) : item en `pending` avec ses empreintes,
   ses tailles et toutes ses clés, en une transaction ;
2. le navigateur dépose les deux fichiers chiffrés par la route de notre origine
   (`PUT /api/item-media/…`), qui les écrit dans le bucket `item-media` vers
   `{calendar_id}/{item_id}/{revision}/photo` et `/thumbnail`, sans jamais remplacer un fichier
   ([ADR 0017](docs/adr/0017-envoi-des-photos-web.md), D3 : remplace les URL d'envoi signées
   prévues par l'ADR 0015) ;
3. action serveur → `public.mark_item_uploaded` : vérifie dans `storage.objects` que les deux
   fichiers existent avec les tailles annoncées, puis passe l'item en `ready`. Avant, l'item n'est
   visible que de son expéditeur.

Le remplacement (`replace_item_media`) suit le même chemin à la révision suivante, puis le serveur
purge, après la réponse, les fichiers des révisions strictement plus anciennes ; il est refusé,
comme le retrait, dès que la case est ouverte pour un destinataire (gel).

**Révélation** (livraison en place à l'étape 6, déchiffrement à l'étape 7a ; détail dans
[Révélation des fichiers chiffrés](#révélation-des-fichiers-chiffrés-étape-6) et
[Vue destinataire](#vue-destinataire-et-ouverture-des-photos-étape-7a)) : le client
appelle l'Edge Function (le web par sa route `GET /api/item-reveal/…`) → authentification,
appareil vérifié, étape MFA, destinataire, `now()` du serveur ≥ l'instant `reveal_local` lu dans
le fuseau effectif du destinataire, via `authorize_item_delivery` et `can_access_item` → URL
signée de 60 s → téléchargement → `openItemMedia` : accès, signature, révision, empreinte du
fichier, puis seulement déchiffrement sur l'appareil.

## Environnements et hébergement

| Environnement | Base et services                    | Site web                           |
| ------------- | ----------------------------------- | ---------------------------------- |
| Local         | Supabase local (Docker), `pnpm dev` | `next dev` (http://127.0.0.1:3000) |
| Alpha         | Supabase Cloud, région UE           | Instance Scaleway existante        |
| Bêta          | Supabase Cloud (Pro), région UE     | Instance Scaleway dédiée           |
| Après la bêta | Supabase auto-hébergé sur Scaleway  | Instance dédiée, à réévaluer       |

Aucune fonctionnalité propre au cloud Supabase. Alpha ([ADR 0025](docs/adr/0025-hebergement-alpha.md),
pas-à-pas [docs/deploiement/alpha.md](docs/deploiement/alpha.md)) : image du site
`apps/web/Dockerfile` (sortie autonome de Next.js, utilisateur non privilégié, aucun secret dans
l'image), installée par `infra/alpha/deploy.sh` sur l'instance Scaleway existante, derrière son
Caddy (HTTPS, routes internes non publiées), avec deux minuteries systemd pour les tâches
planifiées ; Supabase Cloud mis en place par la CLI (`db push`, `functions deploy`,
`config push`) et la console.

Bêta ([ADR 0054](docs/adr/0054-hebergement-beta.md)) : décrite dans `infra/beta/`, **pas encore
créée**. OpenTofu décrit l'instance, le pare-feu, les droits, les secrets (sans leurs valeurs) et
les buckets ; sur l'instance, Caddy (HTTPS) → HAProxy (limite de débit par IP) → le site. Chaque
nuit, un conteneur séparé (`infra/beta/backup/`) exporte la base, la chiffre avec une clé publique
age et l'envoie avec les nouveaux fichiers dans un bucket verrouillé
([ADR 0055](docs/adr/0055-sauvegardes-chiffrees-beta.md)). La même image copie le journal de
sécurité toutes les 15 minutes ([ADR 0056](docs/adr/0056-copie-verrouillee-du-journal.md)). Chaque minute, un script
envoie à Cockpit les journaux et l'état de l'instance ; Cockpit alerte par email
([ADR 0057](docs/adr/0057-surveillance-cockpit.md)).

**Limite de débit** : le navigateur n'atteint jamais Supabase directement, toutes les lectures
passent par le site. Pas de limite de débit par IP en alpha ; celle de la bêta est posée par HAProxy,
devant le site (ADR 0054, D2), et doit être vérifiée sur l'instance avant la mise en ligne
([ADR 0039](docs/adr/0039-anti-automatisation-lectures.md), D3, décision de Thibaut du
2026-12-06).

**Configuration du serveur web** : variables d'environnement validées par Zod dans
`apps/web/src/server/config/environment.ts` (liste et rôle de chacune dans ce fichier) :
`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `LUEUR_SERVER_SECRET`,
`LUEUR_SITE_URL`, `LUEUR_TRUST_PROXY` (obligatoire en production), `LUEUR_TRUSTED_PROXY_HOPS`,
`LUEUR_HIBP_API_URL` (https en production) et, pour les emails de sécurité (3b-2),
`LUEUR_SMTP_HOST`, `LUEUR_SMTP_PORT`, `LUEUR_SMTP_TLS` (`implicit`, `starttls` ou `none` ; TLS
exigé en production sauf adresse de bouclage), `LUEUR_SMTP_USER`, `LUEUR_SMTP_PASSWORD`
(facultatives) et `LUEUR_MAIL_FROM` ; depuis 7b-1, `LUEUR_NOTIFICATION_DISPATCH_SECRET`
(facultative : absente, les routes internes du planificateur sont désactivées, celle des
notifications et, depuis 8a, celle de la maintenance ; base64url de 43 à
512 caractères, refusée au démarrage sinon) ; depuis 7b-2, `LUEUR_VAPID_PUBLIC_KEY`,
`LUEUR_VAPID_PRIVATE_KEY` et `LUEUR_VAPID_SUBJECT` (facultatives ensemble : absentes, le push est
désactivé) et `LUEUR_PUSH_TEST_ORIGIN` (tests e2e seulement, `http://127.0.0.1[:port]`, jamais
posée sur l'hébergeur) ; depuis 8c-1, `LUEUR_OPS_ALERT_EMAIL` (facultative : adresse
d'exploitation qui reçoit les alertes sur comportements anormaux, jamais celle d'un
utilisateur ; absente, aucune alerte par email). Aucun fichier de secrets :

- en local, `pnpm dev` lance `apps/web/scripts/local-supabase-config.mjs`, qui lit
  `supabase status` (URL et clés de développement de la pile locale), fournit un secret de
  serveur de développement fixe et public, et dirige les emails du serveur web vers Mailpit
  (SMTP `127.0.0.1:54325`, sans TLS ; interface web sur le port 54324) ;
- les tests e2e utilisent le même script, contre la pile locale (`pnpm db:start` requis), avec un
  bouchon de Have I Been Pwned et, depuis 7b-1, un secret de test du planificateur assemblé à
  l'exécution (`apps/web/e2e/support/local-stack.ts`, passé par `playwright.config.ts`) ; `pnpm
dev` ne fournit pas ce secret : la route interne y reste désactivée sauf variable exportée ;
  depuis 7b-2, des clés VAPID tirées à l'exécution et un faux service de push local
  (`apps/web/e2e/support/push-service.ts` et `push-stub.mjs`), désignés par
  `LUEUR_PUSH_TEST_ORIGIN` ; `pnpm dev` ne fournit ni l'un ni l'autre (push désactivé) ;
  depuis 8c-1, une adresse d'exploitation factice (`LUEUR_OPS_ALERT_EMAIL`, lue dans Mailpit) ;
- en bêta et en production, l'hébergeur fournit les variables.

## Qualité et CI

| Workflow       | Contrôles                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`       | Format, lint, typecheck, tests unitaires, `pnpm audit`, e2e Playwright (contre la pile Supabase locale, `edge-runtime` compris depuis l'étape 6), conformité crypto dans Chromium, base (lint, pgTAP, retours arrière), scan dynamique OWASP ZAP (job `zap`, ADR 0043 : image épinglée par empreinte, contre la même copie que les e2e avec une session de test réelle ; bloquant sur toute alerte de risque élevé ou moyen ; rapport en artefact) |
| `security.yml` | gitleaks, Semgrep, actionlint, zizmor, revue des dépendances                                                                                                                                                                                                                                                                                                                                                                                       |
| `codeql.yml`   | CodeQL `security-extended` (TypeScript et workflows)                                                                                                                                                                                                                                                                                                                                                                                               |

Workflow **`Charge`** (`load.yml`, étape 8d-2, [ADR 0044](docs/adr/0044-tests-de-charge.md)) :
tests de charge k6 contre la même copie que les e2e (build de production, pile Supabase locale),
jamais contre la production. Un harnais Playwright (`apps/web/e2e/load/load-test.load.ts`,
configuration `playwright.load.config.ts`) crée par le vrai parcours une expéditrice, un
destinataire modèle et 4 calendriers, recopie en base les autres destinataires
(`load-data.ts`, 100 au total, environ 25 par calendrier), puis lance k6 (image Docker épinglée
par empreinte) sur `apps/web/load/scenarios.ts` : 3 passages par destinataire sur la case du jour,
rafale de 10 connexions refusées par seconde pendant 30 s, et deux envois de photos par
l'expéditrice pendant le pic. Bloquant pour lui-même (réponse 5xx, vérification manquée, case de
demain livrée ou gelée, gel multiple, envoi en échec) mais **séparé et non requis** pour
fusionner : il tourne à la demande (`workflow_dispatch`), chaque lundi (comparaison des passes)
et sur les PR qui touchent les tests de charge eux-mêmes. Les durées, relevées sans seuil, sont
dans l'artefact `load-report` ; leur lecture et les quotas de Supabase Cloud sont dans
[docs/securite/capacite.md](docs/securite/capacite.md).

En local, les hooks Claude Code formatent, lintent et typent chaque fichier modifié et lancent les
tests concernés avant la fin d'une tâche ([.claude/README.md](.claude/README.md)).
