# 0011. Clés sur le web : coffre local, phrase de récupération et défi signé

- Statut : accepté (décisions validées par Thibaut le 2026-11-28 et le 2026-11-29)
- Date : 2026-11-29

## Contexte

L'étape 3 des specs demande la génération des clés, la phrase de récupération et la gestion des
appareils. L'[ADR 0007](0007-format-cryptographique-v1.md) a figé le format cryptographique v1 :

- les paires X25519 et Ed25519 ;
- la phrase de 12 mots ;
- la sauvegarde chiffrée de 169 octets, protégée par Argon2id (3 passes, 64 Mio).

L'[ADR 0008](0008-schema-comptes-cles-appareils.md) a créé le schéma :

- `user_keys` et `user_key_backups` ;
- la fenêtre d'amorçage d'une heure après la confirmation de l'email ;
- l'appareil « vérifié » par un défi signé ;
- `public.mark_device_verified`.

L'étape 3c est découpée en deux PR (décision de Thibaut du 2026-11-29) :

- **3c-1, l'inscription** (ce document) ;
- **3c-2**, qui viendra ensuite :
  - un nouvel appareil par la phrase de récupération (`deliver_key_backup`, email) ;
  - la réinitialisation d'une inscription abandonnée ;
  - le premier jeu usurpé.

## Décision

### Génération dans le navigateur

- **Génération.** Les paires de clés, la phrase de 12 mots et la sauvegarde chiffrée sont générées
  dans un **Web Worker**, par `@lueur/crypto` (libsodium). Argon2id y prend quelques secondes sans
  figer la page.
- **Ce que reçoit le serveur.** Rien ne quitte le navigateur en clair, ni la phrase ni une clé
  privée (règle 1). Les actions serveur ne reçoivent que :
  - les clés publiques ;
  - la sauvegarde chiffrée ;
  - les paramètres Argon2id ;
  - la signature du défi.

  Un test e2e vérifie qu'aucune requête ne contient un mot de la phrase.

- **CSP** (décision de Thibaut) : `script-src` reçoit `'wasm-unsafe-eval'`. Cette source permet
  seulement de compiler du WebAssembly, jamais `eval` ou `new Function` sur du JavaScript. Sans
  elle, libsodium retomberait sur asm.js, et Argon2id prendrait des dizaines de secondes.

### Confirmation de la phrase (décision de Thibaut)

- Après l'affichage des 12 mots, l'utilisateur ressaisit **3 mots** tirés au hasard.
- Les positions sont tirées par libsodium, sans biais (`pickRecoveryPhraseCheck`).
- La comparaison ignore la casse, les accents et les espaces.
- Rien n'est publié tant que les 3 mots ne correspondent pas.

### Coffre local (décision 1 de l'étape 3, Thibaut, 2026-11-28)

- **Où.** Les clés privées sont gardées dans IndexedDB (base `lueur`, magasin `key-vault`), une
  entrée par compte (`@lueur/crypto/web`).
- **Chiffrement.** Les clés sont chiffrées par AES-GCM 256 avec une clé WebCrypto créée
  **non extractable**. IndexedDB conserve la clé sous forme de `CryptoKey` opaque, dont le
  navigateur ne rend jamais les octets.
- **Nonce et données associées.** Le nonce (12 octets) est tiré par libsodium. Les données
  associées sont `lueur/local-key-vault/v1|<userId>` : un enregistrement recopié sous un autre
  compte est refusé.
- **Effacement.** La sérialisation en clair (161 octets) est effacée dès qu'elle est chiffrée ou
  relue.
- **Exception étroite à la règle 2.** AES-GCM vient de WebCrypto parce que seul WebCrypto sait
  créer une clé non extractable. Le code reste dans `packages/crypto`.
- **Ordre et emplacement d'attente** (relecture de sécurité, N1). Les clés tout juste générées sont
  enregistrées **avant** la publication, dans un emplacement **en attente** du coffre (données
  associées `…|<userId>|pending`). Après une publication réussie, ce sont les clés publiées par l'onglet (celles qu'il a en mémoire) qui deviennent actives, et l'attente est vidée : un second onglet qui aurait remplacé l'attente entre-temps ne fait pas devenir actif un jeu non publié (N6).
  Une publication refusée (second onglet, premier jeu usurpé) n'écrase donc jamais les clés
  actives de l'appareil. Si la promotion est interrompue, la page suivante essaie les clés en
  attente : elles ne vérifient l'appareil que si elles correspondent au jeu publié.
- **Effacement en mémoire** (N3). Les clés privées sont transférées par le Worker (pas copiées),
  puis effacées (`wipe`) une fois la vérification terminée.

### Publication (amorçage, ADR 0008)

- **Écriture sous RLS.** L'action serveur écrit les clés publiques puis la sauvegarde **au nom de
  l'utilisateur** (client utilisateur, RLS d'amorçage). C'est la base qui décide si la fenêtre est
  ouverte.
- **Idempotence** (N2). Si le même jeu est déjà publié, seule la sauvegarde manquante est déposée.
  Avant la vérification de l'appareil, la RLS cache la sauvegarde, et la politique d'amorçage
  refuse un second dépôt (42501) comme une fenêtre close. Le serveur le demande donc à la base
  (`public.active_key_backup_exists`, service_role, un simple booléen) : sauvegarde présente,
  « publié » ; absente et refusée, « fenêtre close ».
- **Autre jeu déjà publié.** S'il existe un **autre** jeu, le parcours s'arrête (`key_set_exists`)
  et un message alerte le titulaire. Ce peut être un premier jeu usurpé, dont l'email d'alerte
  arrive en 3c-2.

### Défi signé (décision de Thibaut du 2026-11-29)

- **Table et enveloppes.** Table `private.device_challenges`, avec des enveloppes `service_role`
  (`issue_device_challenge`, `consume_device_challenge`). Le défi :
  - fait 32 octets, tirés par libsodium côté serveur ;
  - est lié au compte **et** à la session ;
  - est valable 5 minutes et à usage unique ;
  - est seul ouvert pour sa session.
- **Message signé.** Étiquette `lueur/device-challenge/v1`, puis compte, session et défi, chacun
  préfixé de sa longueur. Une signature capturée ne vérifie aucune autre session, et ne peut pas
  servir de signature d'item.
- **Ordre côté serveur :**
  1. consommation du défi (un essai faux le « brûle ») ;
  2. vérification Ed25519 avec la clé publique **active**, compte et session tirés du JWT vérifié ;
  3. `mark_device_verified`.
- **Limite de débit.** Le compteur `device_verification` (par IP : 30 / 15 min ; par compte :
  10 / 15 min) est réservé avant chaque publication, demande de défi ou réponse.
- **Étape MFA.** Chaque action revérifie le second facteur (`checkSecondFactor`, ADR 0010).

### Pages

- **`/bienvenue/cles`.** Création des clés, phrase, confirmation, puis vérification automatique de
  l'appareil.
- **`/espace`.** Exige un jeu de clés publié **et** un appareil vérifié ; sinon, redirection vers
  `/bienvenue/cles`.
- **Nouvelle connexion dans le même navigateur.** La nouvelle session (donc le nouvel appareil)
  est vérifiée automatiquement par les clés du coffre, sans redemander la phrase.
- **Autre navigateur.** Sans coffre local, l'écran annonce la restauration par la phrase (3c-2).
- **Appareil partagé** (décision de Thibaut du 2026-11-29, N4). Le bouton « Se déconnecter » de
  l'espace propose « Appareil partagé : effacer mes clés de ce navigateur ». Cochée, l'option vide
  le coffre avant la déconnexion. Par défaut, les clés restent : sur un appareil personnel, une
  nouvelle connexion n'exige pas la phrase.
- **Notification** (décision de Thibaut). La vérification automatique d'une nouvelle session par
  le coffre (même navigateur) est seulement journalisée (`device_verified`). L'email « nouvel
  appareil » sera envoyé en 3c-2, à la remise de la sauvegarde par la phrase, qui est le vrai
  ajout d'un appareil.

## Alternatives écartées

- **Clés privées en clair dans IndexedDB ou `localStorage`.** Une copie du profil du navigateur
  (sauvegarde, disque volé, outil de récupération) livrerait les clés. Écarté au profit de la clé
  AES-GCM non extractable.
- **Coffre chiffré par une clé dérivée de la phrase, redemandée à chaque visite.** Plus sûr face à
  une copie, mais une phrase de 12 mots à chaque connexion pousserait à la stocker n'importe où.
  Écarté ; l'option « appareil partagé » couvre l'ordinateur partagé.
- **Génération dans le fil principal.** Argon2id (64 Mio) figerait la page plusieurs secondes.
  Écarté au profit du Web Worker.
- **asm.js au lieu de WebAssembly** (sans `'wasm-unsafe-eval'`). Argon2id prendrait des dizaines de
  secondes. Écarté par Thibaut.
- **Défi sans état** (jeton signé par le serveur, sans table). L'usage unique serait difficile à
  garantir dans la fenêtre de validité. Écarté par Thibaut au profit de `private.device_challenges`.
- **Simple case « J'ai noté ma phrase ».** Aucune vérification réelle. Écarté par Thibaut au profit
  de la ressaisie de 3 mots.
- **Promotion du contenu de l'emplacement en attente** après la publication. Un second onglet
  aurait pu le remplacer entre-temps (N6). Écarté : ce sont les clés publiées par l'onglet qui
  deviennent actives.

## Conséquences

- **Ordinateur partagé, option non cochée.** Quiconque connaît ensuite le mot de passe (et le code
  TOTP si la MFA est active) obtient, dans ce navigateur, un appareil vérifié sans la phrase. C'est
  le prix de la commodité sur un appareil personnel, documenté dans SECURITY.md.

- **XSS actif (limite documentée).** Le coffre ne protège pas d'un script qui s'exécuterait dans la
  page : ce script pourrait demander au navigateur de déchiffrer le coffre. Il protège des copies
  du disque et de la base IndexedDB. La CSP stricte reste la défense principale ;
  `'wasm-unsafe-eval'` n'y ouvre pas l'exécution de JavaScript.
- **Restauration impossible avant 3c-2.** Sur un autre navigateur, le compte ne peut rien ouvrir
  tant que la restauration n'est pas livrée (3c-2), ni si les données du navigateur sont effacées.
- **Fenêtre d'amorçage dépassée.** Passé une heure après la confirmation de l'email, la publication
  est refusée (`bootstrap_closed`). La réinitialisation d'une inscription abandonnée arrive en 3c-2.
- **`packages/crypto` modifié :**
  - `device-challenge.ts` (message canonique, signature, vérification, tirage) ;
  - `web/` (coffre local, stockage IndexedDB) ;
  - `pickRecoveryPhraseCheck`.

  Le stockage IndexedDB est testé dans Chromium (suite navigateur, en CI) et exclu de la
  couverture Node, comme `backend.native.ts`.

- **`packages/core`.** Il reçoit un encodage base64url et hexadécimal strict (aucune
  cryptographie) et les schémas Zod des échanges de clés.
- **Base.** La migration `20261129193216_device_challenges` ajoute la table, les deux enveloppes et
  la valeur `device_verification` de l'enum des compteurs. Son retour arrière reconstruit l'enum ;
  il refuse de s'exécuter si un compteur l'utilise.
