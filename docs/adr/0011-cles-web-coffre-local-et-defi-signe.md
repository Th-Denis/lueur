# 0011. Clés sur le web : coffre local, phrase de récupération et défi signé

- Statut : accepté (décisions validées par Thibaut le 2026-11-28 et le 2026-11-29 ; 3c-2
  complétée le 2026-11-29)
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

- **3c-1, l'inscription** ;
- **3c-2** (section « Nouvel appareil, inscription abandonnée, premier jeu usurpé ») :
  - un nouvel appareil par la phrase de récupération (`deliver_key_backup`, email) ;
  - la reprise d'une inscription abandonnée ;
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
  et un message alerte le titulaire. Ce peut être un premier jeu usurpé : voir 3c-2 pour l'email
  d'alerte.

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
- **Autre navigateur.** Sans coffre local, l'écran demande la phrase de récupération (3c-2).
- **Appareil partagé** (décision de Thibaut du 2026-11-29, N4). Le bouton « Se déconnecter » de
  l'espace propose « Appareil partagé : effacer mes clés de ce navigateur ». Cochée, l'option vide
  le coffre avant la déconnexion. Par défaut, les clés restent : sur un appareil personnel, une
  nouvelle connexion n'exige pas la phrase.
- **Notification** (décision de Thibaut). La vérification automatique d'une nouvelle session par
  le coffre (même navigateur) est seulement journalisée (`device_verified`). L'email « nouvel
  appareil » part à la remise de la sauvegarde par la phrase (3c-2), qui est le vrai ajout d'un
  appareil.

### Nouvel appareil, inscription abandonnée, premier jeu usurpé (3c-2)

Choix de conception tranchés (Thibaut, 2026-11-29 : « options recommandées ») :

- **A. Pas de premier facteur récent exigé pour la remise.** La sauvegarde n'est déchiffrable
  qu'avec la phrase (132 bits, Argon2id) ; la session vient d'être ouverte ; la remise est bornée
  et journalisée. Exiger en plus un mot de passe saisi il y a moins de 10 minutes n'ajouterait
  qu'une friction.
- **B. Email avant que la sauvegarde parte, jamais bloquant.** Le titulaire est prévenu dès que
  la base accepte la remise, avant que la sauvegarde soit rendue au navigateur. Précision de la
  relecture de sécurité 3c-2 (N1) : l'email suit la base, et non l'inverse, pour que la limite de
  5 remises par 24 h et par compte borne aussi les emails (sinon, un tiers qui a le mot de passe
  inonderait le titulaire depuis de nombreuses IP) et que l'email ne décrive jamais une remise
  refusée. Une panne SMTP, ou une adresse illisible, n'empêche pas la remise ; elle est signalée
  au journal technique (`security_mail_unavailable`, sans adresse).

**Nouvel appareil** (compte qui a des clés, coffre local vide) :

1. la page `/bienvenue/cles` demande la phrase de récupération ;
2. l'action serveur vérifie la session et l'étape MFA, réserve le compteur `key_backup_delivery`
   par IP (20 / 24 h), lit l'état des clés, appelle `public.deliver_key_backup` (compte et
   session tirés du JWT ; 5 remises / 24 h / compte, journal `key_backup_delivered`), puis envoie
   l'email « nouvel appareil ». L'enveloppe et les paramètres Argon2id sont revalidés (taille,
   `kdfParamsSchema`) avant de partir ;
3. le navigateur déchiffre la sauvegarde dans le Web Worker (`restoreKeyBackup`). La phrase n'est
   jamais envoyée au serveur. La sauvegarde reçue reste en mémoire de la page : une phrase mal
   saisie se corrige sans nouvelle remise (une phrase fausse échoue dans le Worker, hors ligne) ;
4. les clés vont dans le coffre local, puis le défi signé vérifie l'appareil (3c-1).

Les clés restaurées ne sont pas comparées aux clés publiques actives côté client : le défi signé,
vérifié par le serveur avec la clé publique **active**, en est la preuve.

**Inscription abandonnée** (fenêtre d'une heure échue, aucun appareil jamais vérifié) :

1. la publication est refusée (`bootstrap_closed`) ; la page propose « Recevoir le lien » ;
2. l'action serveur envoie un lien magique à l'adresse **du compte** (lue dans Supabase Auth,
   jamais dans la requête), vers `/bienvenue/reprise` (compteur `magic_link`, par IP puis par
   email) ;
3. la session ouverte par le lien (étape MFA comprise) arrive sur `/bienvenue/reprise` ; un
   bouton (action serveur POST, jamais un effet de l'ouverture de la page) réserve le compteur
   `device_verification` (IP puis compte) et appelle `public.reset_abandoned_signup`, qui vérifie tout en base : preuve `magiclink` ou `otp` de
   moins de 10 minutes sur **cette** session, fenêtre échue, aucun appareil jamais vérifié ;
4. clés jamais prouvées effacées, autres appareils révoqués, fenêtre rouverte pour cette session ;
   email « création de vos clés recommencée » ; le coffre local de ce navigateur est vidé ; la
   page `/bienvenue/cles` crée de nouvelles clés.

Migration `20261129214500_signup_reset_keeps_proof_device` : la fonction conserve désormais
l'appareil de la session de preuve. Toute connexion enregistre son appareil (3b), y compris par
lien magique ; le révoquer supprimait la session, donc déconnectait la personne qui venait de
prouver l'email. Alternative écartée : réinitialiser dans `GET /auth/callback`, avant
l'enregistrement de l'appareil (effet destructeur sur une requête GET, avant l'étape MFA).

**Clés non reconnues** (relecture 3c-2, N2) : l'écran de restauration propose aussi « Je n'ai
jamais créé de phrase ». Cas visé : un tiers qui a le mot de passe a publié son jeu avant que le
titulaire ouvre la page ; le titulaire, sans phrase, ne publierait jamais, et l'alerte ne
partirait pas. Le bouton envoie l'email « tentative de création de clés » (compteur
`device_verification`), signale `key_set_conflict`, puis propose le lien de reprise ; rien n'est
effacé sans la preuve par email, et la base refuse la reprise si un appareil a été vérifié ou si
la fenêtre d'une heure est encore ouverte (voir Conséquences).

**Premier jeu usurpé** : quand un appareil du compte tente de publier un **autre** jeu que le jeu
actif (`key_set_exists`), rien n'est écrit ; le titulaire reçoit l'email « tentative de création
de clés » et l'événement est signalé au journal technique (`key_set_conflict`, sans donnée).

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
- **Phrase perdue.** Sur un nouveau navigateur, sans la phrase, les clés sont irrécupérables
  (chiffrement de bout en bout) : seul un appareil déjà vérifié pourra en ajouter un autre (étape
  3d). La reprise par lien n'est possible que si aucun appareil n'a jamais été vérifié.
- **Fenêtre d'amorçage dépassée.** Passé une heure après la confirmation de l'email, la publication
  est refusée (`bootstrap_closed`) ; la reprise par lien magique (3c-2) permet de recommencer.
- **Reprise refusée pendant la fenêtre d'une heure.** `reset_abandoned_signup` (3a) refuse la
  reprise tant que la fenêtre d'amorçage est ouverte. Si un tiers publie son jeu dans l'heure, le
  titulaire alerté ne peut donc pas l'effacer avant la fin de l'heure, pendant laquelle le tiers
  peut vérifier son appareil (ce qui ferme la reprise). À réexaminer à l'étape 8 (durcissement) :
  autoriser la reprise avec preuve par email même fenêtre ouverte.
- **Déni de service du parcours de récupération** (relecture 3c-2, N3). Un tiers qui a le mot de
  passe peut épuiser la limite de 10 nouveaux appareils par 24 h, ce qui fait échouer la
  connexion du titulaire par lien (`device_limit_reached`), ou fermer la session de preuve après
  une reprise (nouvelle reprise refusée pendant une heure). Pas de fuite de données ; le
  changement de mot de passe ferme les autres sessions. À réexaminer à l'étape 8 (ne pas compter
  les appareils jamais vérifiés et sans session).
- **Emails de sécurité sans plafond commun.** `key_set_conflict` est borné par le compteur
  `device_verification` (10 par 15 min et par compte), la remise par la base (5 par 24 h). Un
  plafond commun par compte et par type d'email (relecture 3c-2, N1) est prévu à l'étape 8, pour
  toutes les alertes (3b et 3c).
- **Premier jeu usurpé et vérifié.** Si un tiers (mot de passe volé, dans l'heure suivant la
  confirmation) publie ET vérifie son propre jeu, la reprise est refusée (un appareil a été
  vérifié) : le titulaire, alerté, doit passer par le support jusqu'à la suppression de compte
  (étape ultérieure). La fenêtre d'une heure et l'email d'alerte bornent ce risque.
- **Emails sans contenu** (règle 10) : « nouvel appareil », « création de vos clés recommencée »,
  « tentative de création de clés », textes fixes sans lien.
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
