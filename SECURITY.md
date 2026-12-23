# Sécurité de Lueur

Ce document décrit ce que Lueur protège, contre qui, comment, et les limites assumées. Les règles
de développement correspondantes sont dans [CLAUDE.md](CLAUDE.md) et dans la section 7 bis des
[spécifications](docs/SPECS.md), qui fait foi.

> **Statut** : projet en construction (étape 3, authentification et appareils : schéma de la base
> en place, étape 3a ; authentification web en place, étape 3b-1 ; MFA, codes de secours et
> emails d'alerte en place, étape 3b-2 ; clés générées dans le navigateur, coffre local et défi
> signé en place, étape 3c-1 ; nouvel appareil par la phrase, reprise d'une inscription abandonnée
> et alerte du premier jeu usurpé en place, étape 3c-2 ; gestion des appareils et
> réauthentification sans nouvelle session en place, étape 3d ; étapes 1 et 2 terminées ;
> contacts, invitations et vérification signée des clés en place, étape 4 ; design system, étape
> 5a ; schéma des calendriers, des items, des clés d'items et du stockage chiffré en place, étape
> 5b ; écrans web des calendriers et des destinataires en place, étape 5c-1 ; envoi des photos
> chiffrées depuis le web en place, étape 5c-2 ; étape 5 terminée ; livraison des fichiers
> chiffrés par l'Edge Function de révélation, URL signée de 60 s et gel définitif en place,
> étape 6 ; vue destinataire, ouverture et déchiffrement des photos dans le navigateur et aperçu
> de l'expéditeur en place, étape 7a ; notifications du jour de révélation par email en place,
> étape 7b-1 ; notifications web push sans contenu en place, étape 7b-2 ; hygiène des données et
> maintenance planifiée en place, étape 8a ; plafond commun des alertes de sécurité et email
> d'invitation différé en place, étape 8b-1 ; reprise pendant l'heure d'amorçage et connexion
> prouvée par email hors limite des nouveaux appareils en place, étape 8b-2 ; phrase de
> récupération notable « plus tard », ADR 0027, remplacée par le kit de secours obligatoire,
> ADR 0046 ; service worker de navigation et page hors ligne,
> ADR 0029 ; pastille sans chiffre et email du jour de révélation en secours du push, ADR 0030).
> Une alpha tourne depuis le 2026-12-01 sur lueur.photo avec deux personnes (ADR 0025) : des
> données réelles y sont traitées. Les alertes sur comportements anormaux sont en place (8c-1,
> ADR 0040) et la procédure d'incident est écrite (8c-2, `docs/securite/incident.md`) ; le scan
> dynamique OWASP ZAP tourne en CI (8d-1, ADR 0043), les tests de charge k6 aussi (8d-2,
> ADR 0044, capacité dans `docs/securite/capacite.md`) ; restent à mettre en place avant la bêta :
> revue de sécurité (8d-3 : lots A à C traités, ADR 0049 à 0051 ; lots D et E à faire),
> capacité au-delà des quotas du plan gratuit de Supabase Cloud, déploiement en production de
> l'Edge Function de révélation réservée au serveur du site (N1, ADR 0052 : implémentée, pas
> encore déployée),
> limite de débit par IP (ADR 0054, D2 : configurée, pas encore déployée), sauvegardes quotidiennes
> chiffrées (ADR 0055 : écrites, restauration essayée en local, pas encore déployées ; voir « Conditions de mise en ligne de la bêta » dans les
> limites assumées). Ce modèle de menace décrit la cible ; chaque
> protection est marquée comme **en place** ou **prévue** avec l'étape du plan de développement
> qui la livre.

## Signaler une vulnérabilité

- Utilisez le **signalement privé de GitHub** :
  [Security → Report a vulnerability](https://github.com/Th-Denis/lueur/security/advisories/new).
  N'ouvrez pas d'issue publique.
- Indiquez la version ou le commit concerné, les étapes de reproduction et l'impact estimé.
- Nous accusons réception sous 7 jours et vous tenons informé jusqu'à la correction. Merci de ne
  pas divulguer la faille avant la publication du correctif, ou 90 jours au plus.
- Ne testez que sur votre propre compte, sans accéder aux données d'autrui ni dégrader le service.

Le fichier [`security.txt`](apps/web/public/.well-known/security.txt) (RFC 9116) reprend ces
informations ; un test de la CI échoue 30 jours avant son expiration pour rappeler de le renouveler.

## Ce qui est protégé

| Bien                                 | Objectif                                                             |
| ------------------------------------ | -------------------------------------------------------------------- |
| Photos, miniatures, légendes, titres | Confidentialité : seuls l'expéditeur et les destinataires les voient |
| Clés privées des utilisateurs        | Ne quittent jamais l'appareil en clair                               |
| Date de révélation                   | Aucune photo n'est livrée avant sa date, même au destinataire        |
| Authenticité d'une photo             | Le destinataire sait qui l'a envoyée et qu'elle n'a pas été modifiée |
| Comptes                              | Pas de prise de contrôle, pas d'énumération des comptes              |

## Contre qui

| Adversaire                           | Capacité supposée                                          |
| ------------------------------------ | ---------------------------------------------------------- |
| Le serveur et l'équipe technique     | Lisent toute la base et tout le stockage                   |
| Un attaquant réseau                  | Intercepte ou modifie le trafic                            |
| Un autre utilisateur                 | Possède un compte valide et appelle l'API directement      |
| Un destinataire impatient            | Veut voir une photo avant sa date                          |
| Un voleur d'appareil                 | Dispose de l'appareil déverrouillé ou non                  |
| Une dépendance ou un outil compromis | Code malveillant dans la chaîne d'approvisionnement        |
| Du code vulnérable généré par IA     | Faille introduite sans intention, non repérée en relecture |

## Comment

**Chiffrement de bout en bout** — bibliothèque en place (étape 2), branchée sur l'application aux
étapes 3 à 5 et, pour l'ouverture des photos, en 7a. libsodium uniquement, dans `packages/crypto`
([ADR 0007](docs/adr/0007-format-cryptographique-v1.md)) :

- clés X25519 (chiffrement) et Ed25519 (signature) générées sur l'appareil (dans un Web Worker
  du navigateur depuis 3c-1) ;
- chaque item chiffré avec une clé aléatoire unique par révision (XChaCha20-Poly1305, un bloc
  par fichier, nonce aléatoire de 192 bits), lié à son identifiant, à sa révision et à son rôle
  (photo ou miniature) : un serveur ne peut pas échanger les fichiers de deux cases ;
- clé de l'item enveloppée pour chaque destinataire et pour l'expéditeur (`sealed box`) ;
- signature Ed25519 de l'expéditeur **pour chaque destinataire**, sur l'item, sa révision, sa
  date de révélation, les empreintes de ses fichiers chiffrés et la clé enveloppée de ce
  destinataire : personne ne voit la liste des autres destinataires, et le serveur ne peut
  substituer ni fichier ni clé ;
- ouverture par une fonction unique qui vérifie l'accès, la signature, que l'item signé est
  bien celui de la case affichée (item, calendrier, expéditeur), la révision (refus du rejeu
  d'une version remplacée, voir les limites) et l'empreinte du fichier **avant** tout
  déchiffrement ; appelée dans le navigateur du destinataire et pour l'aperçu de l'expéditeur
  depuis 7a (voir [Vue destinataire](#vue-destinataire-et-ouverture-des-photos-étape-7a)) ;
- titre d'un calendrier rempli à une taille fixe, scellé pour chaque membre et signé par le
  propriétaire (étape 5b, voir [Calendriers et photos programmées](#calendriers-et-photos-programmées)) ;
- phrase de récupération **générée** (12 mots, 132 bits), clé dérivée par Argon2id (3 passes,
  64 Mio), sauvegarde liée au compte ; paramètres trop faibles ou démesurés refusés ;
- empreintes de sécurité (≈ 99 bits) et numéro de sécurité identique sur les deux appareils ;
- erreurs typées (`CryptoError`) dont les messages ne contiennent jamais de clé, de donnée en
  clair ni d'aléa ; échec de déchiffrement volontairement indistinct (pas d'oracle) ;
- vecteurs officiels (RFC 8032, 7748, 7693, XChaCha20-Poly1305) et suite de conformité commune
  au web et au mobile, couverture des tests à 100 % ; l'écran de conformité mobile n'existe que
  dans les builds de développement.

**Verrouillage temporel côté serveur** (règle d'accès et bucket privé en place, étape 5b ;
livraison en place, étape 6) — bucket privé sans aucune politique pour les rôles de l'API ; accès
au contenu d'un item décidé par la seule fonction `can_access_item`, avec l'horloge du serveur
dans le fuseau effectif du destinataire ; fichier livré uniquement par l'Edge Function de
révélation, via une URL signée de 60 secondes jamais journalisée ni remise au navigateur.
Détail : [Révélation et livraison des fichiers](#révélation-et-livraison-des-fichiers-étape-6).

**Notifications sans contenu** (email en place, étape 7b-1 ; web push en place, étape 7b-2) —
texte fixe, sans titre, expéditeur ni nombre ; l'email n'a ni lien ni image, le push n'a aucun
corps ; la pastille de l'icône (ADR 0030) n'a pas de chiffre. Depuis l'ADR 0030, l'email du jour
n'est envoyé qu'aux comptes sans abonnement web push. Seule exception à « libsodium uniquement »
ajoutée pour cela : la signature VAPID du push par `node:crypto`, validée par Thibaut, qui ne
protège aucune donnée d'utilisateur. Détail :
[Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1) et
[Notifications web push](#notifications-web-push-étape-7b-2).

**Base de données** (en place) :

- RLS imposée sur toute table par un test automatique ;
- **aucun droit par défaut** pour les rôles de l'API, y compris `TRUNCATE`, que Supabase accorde
  par défaut et qui n'est pas soumis à la RLS ([ADR 0006](docs/adr/0006-droits-par-defaut-et-retours-arriere.md)) ;
- schémas `private` et `audit` non exposés par l'API ; fonctions à `search_path` figé, sans
  `EXECUTE` implicite ;
- comptes, appareils, clés publiques, sauvegarde chiffrée et journal de sécurité : voir la section
  suivante ([ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md)).

**Application web** (en place) — CSP stricte à nonce, sans `unsafe-inline` ni `unsafe-eval`
(seul `'wasm-unsafe-eval'` est admis depuis 3c-1, pour compiler le WebAssembly de libsodium :
voir [Clés et appareils sur le web](#clés-et-appareils-sur-le-web)), HSTS,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` restrictive, aucune
ressource tierce, pas de source map en production. Depuis le design system (étape 5a,
[ADR 0014](docs/adr/0014-design-system-piste-a.md)), la CSP est inchangée : les styles sont
compilés par Tailwind en une feuille statique servie par le site (aucun style en ligne ni
CSS-in-JS), et les polices sont auto-hébergées (paquets Fontsource, `font-src 'self'`) ; aucune
requête vers Google Fonts ou un autre tiers ne révèle l'adresse IP ou les visites des
utilisateurs. Un test des jetons refuse toute URL externe dans le thème.

**Authentification** (web en place, étapes 3b-1 et 3b-2 ; clés et vérification des appareils sur
le web en place, étape 3c-1 ; restauration sur un nouvel appareil en place, étape 3c-2 ; gestion
des appareils en place, étape 3d) — jetons
d'accès de 15 minutes avec rotation des refresh tokens, sessions bornées à 30 jours d'inactivité
et 90 jours au plus (ADR 0050, voir [Durée des sessions](#durée-des-sessions-adr-0050)), mots de
passe de 12 caractères minimum,
email confirmé, réponses identiques que le compte existe ou non, vérification Have I Been Pwned ;
MFA TOTP proposée, avec codes de secours et emails d'alerte sans contenu. Détail : sections
[Authentification web](#authentification-web),
[MFA, codes de secours et alertes](#mfa-codes-de-secours-et-alertes),
[Clés et appareils sur le web](#clés-et-appareils-sur-le-web) et
[Gestion des appareils connectés](#gestion-des-appareils-connectés) ci-dessous.

**Chaîne d'approvisionnement et CI** (en place) — versions figées, aucune version de moins de
7 jours, sources exotiques interdites, actions épinglées par SHA, CodeQL, Semgrep, gitleaks,
zizmor, `pnpm audit`, dependency-review ([ADR 0002](docs/adr/0002-versions-et-chaine-approvisionnement.md),
[ADR 0005](docs/adr/0005-outils-securite-ci.md)). Depuis l'étape 6, l'Edge Function de révélation
n'importe **aucun paquet distant** (voir
[Révélation et livraison des fichiers](#révélation-et-livraison-des-fichiers-étape-6)).

**Scan dynamique OWASP ZAP** (en place, étape 8d-1, [ADR 0043](docs/adr/0043-scan-zap.md)) — job
`zap` de la CI, bloquant :

- cible : la copie de l'application démarrée par la CI (build de production, pile Supabase
  locale), **jamais la production** ; image officielle de ZAP épinglée par empreinte, lancée en
  `-silent` ;
- plan versionné (`apps/web/zap/plan.yaml`) : exploration sans soumission de formulaire, scan
  passif puis actif ; pages connectées scannées avec la session d'un compte de test jetable
  (code 200 exigé, session vérifiée encore valide à la fin), pages publiques sans session ;
- **critère bloquant** : aucune alerte de risque **élevé ou moyen** ; les alertes faibles restent
  dans le rapport (artefact de 14 jours, sans le niveau informatif, le dépôt étant public) ;
- une alerte jugée fausse ou acceptée est déclassée **une par une** dans le job `alertFilter` du
  plan, avec sa justification en commentaire et, si besoin, une ligne ici ; jamais par une
  exclusion large. Seule alerte déclassée : 10202 « Absence of Anti-CSRF Tokens » sur les
  formulaires des actions serveur (voir « Protection CSRF des actions serveur » dans
  [Authentification web](#authentification-web)) ;
- non couverts par ZAP : les actions serveur (POST `Next-Action`), les appels directs à Supabase
  et les routes dynamiques d'un calendrier ou de médias (le compte de test n'a ni calendrier ni
  photo) ; ils restent couverts par les tests d'autorisation (e2e et pgTAP), un jeu de données de
  scan est prévu en 8d-3.

**Tests de charge k6** (en place, étape 8d-2, [ADR 0044](docs/adr/0044-tests-de-charge.md)) —
workflow `Charge`, séparé et non requis pour fusionner (à la demande, chaque lundi et sur les PR
qui touchent ces tests) :

- cible : la même copie que les e2e, **jamais la production** ; image officielle de k6 épinglée
  par empreinte, télémétrie coupée (`K6_NO_USAGE_REPORT`) ;
- données : comptes jetables de la pile locale ; les destinataires au-delà du modèle sont
  recopiés en base avec la clé `service_role` **de développement** de la pile locale, triggers
  applicatifs suspendus le temps de la seule transaction de copie (clés étrangères et
  contraintes maintenues), puis chacun est validé par une vraie révélation avant la charge ;
  les cookies ne passent à k6 que par un fichier monté, effacé après la passe, jamais par la
  ligne de commande ni les journaux ; le rapport ne contient que des durées et des compteurs ;
- **critères bloquants** : aucune réponse 5xx, toutes les vérifications réussies, case de demain
  jamais livrée ni gelée sous charge, un seul événement de première livraison par case ouverte
  malgré les accès simultanés, envois de l'expéditrice aboutis ;
- capacité mesurée, quotas de Supabase Cloud et limites de l'exercice :
  [docs/securite/capacite.md](docs/securite/capacite.md).

**Développement agentique** (en place) — hooks Claude Code qui refusent l'accès aux fichiers de
secrets et demandent une confirmation humaine avant toute commande destructrice ; sous-agent de
relecture de sécurité en lecture seule ([.claude/README.md](.claude/README.md)).

## Authentification web

En place à l'étape 3b-1 (inscription, connexion, lien magique, réinitialisation du mot de passe,
pseudo, déconnexion). Décisions et raisons :
[ADR 0009](docs/adr/0009-authentification-web-serveur.md).

**Tout passe par le serveur** : actions serveur Next.js et route `/auth/callback`, aucun client
Supabase dans le navigateur. L'identité vient toujours du JWT vérifié côté serveur (signature et
expiration), jamais d'un champ de formulaire. Les modules qui lisent la configuration du serveur,
manipulent un secret ou créent un client Supabase importent `server-only` : le build échoue si
l'un d'eux est importé par un composant client.

**Cookies** :

- session dans des cookies `__Host-lueur-session` **httpOnly, Secure, SameSite=Lax, Path=/**, sans
  `Domain` : illisibles par le JavaScript de la page (un script injecté ne peut pas exfiltrer le
  refresh token), et impossibles à déposer depuis un sous-domaine voisin grâce au préfixe
  `__Host-` ;
- SameSite=Lax parce qu'un lien reçu par email ouvre une navigation de premier niveau ; les
  actions serveur restent protégées du CSRF par le contrôle d'origine de Next.js (voir
  ci-dessous) ;
- **cookie d'appareil connu** `__Host-lueur-device` (httpOnly, Secure, SameSite=Strict, 90 jours),
  posé après une connexion réussie : authentifié par BLAKE2b à clé, lié à l'empreinte de l'email
  du compte, comparé à temps constant (`timingSafeEqual`). Il exempte cet appareil du verrou par
  identifiant de ce compte, ce qui empêche un tiers de bloquer le titulaire ; mais chaque cookie a
  **son propre compteur**, et le verrou par IP s'applique toujours : un cookie volé n'ouvre pas
  d'essais illimités.

**Liens reçus par email (PKCE)** : le lien ne s'ouvre que dans le navigateur qui l'a demandé, le
vérificateur étant dans un cookie de ce navigateur. Un lien intercepté (boîte mail compromise,
journal d'un proxy) ne s'ouvre pas ailleurs. La destination après le lien est prise dans une liste
fermée : aucune redirection ouverte.

**Protection CSRF des actions serveur** (en place ; prouvée depuis l'étape 8d-1,
[ADR 0043](docs/adr/0043-scan-zap.md), D4) : toute mutation passe par une action serveur de
Next.js, sans jeton anti-CSRF ; aucun formulaire POST n'est écrit à la main.

- Next.js refuse une action dont l'en-tête `Origin` désigne un autre hôte que celui de la requête,
  ou vaut `null` (iframe isolée, page `data:`, certaines redirections) ; aucune origine
  supplémentaire n'est autorisée (`serverActions.allowedOrigins` non défini) ;
- les cookies de session sont `SameSite=Lax` : un POST intersite ne les porte pas ;
- le test e2e `apps/web/e2e/server-actions-csrf.spec.ts` le prouve sur les deux chemins d'envoi,
  avec JavaScript (`fetch` et en-tête `Next-Action`) et sans JavaScript (formulaire multipart
  natif) : la requête capturée, rejouée avec la session depuis une autre origine ou avec
  `Origin: null`, est refusée sans rien modifier ; la même, rejouée depuis la bonne origine, est
  acceptée (témoin) ;
- constat du test : avec `Referrer-Policy: no-referrer`, Chromium envoie `Origin: null` même pour
  un formulaire natif du même site ; sans JavaScript, ces formulaires sont donc refusés pour tous.
  Plus strict, sans risque ; l'application exige déjà JavaScript (clés dans le navigateur) ;
- une requête **sans** `Origin` est acceptée par Next.js (avec un avertissement) : un navigateur
  envoie toujours `Origin` sur un POST d'une autre origine, et le cookie `SameSite=Lax`
  n'accompagnerait pas un POST intersite. Accepté ;
- c'est pourquoi l'alerte ZAP 10202 « Absence of Anti-CSRF Tokens » est déclassée, pour ces seuls
  formulaires (balise exacte `action="" encType="multipart/form-data" method="POST"`), dans
  `apps/web/zap/plan.yaml`. Le filtre ne regarde que la balise : un formulaire écrit à la main
  avec la même balise serait aussi déclassé, d'où la règle ci-dessus ;
- les routes HTTP (`/api/…`) n'ont pas cette protection native : elles ont leur propre contrôle
  d'origine (`server/http/same-origin.ts`, voir
  [Calendriers et photos programmées](#calendriers-et-photos-programmées)).

**Verrouillage progressif** :

- chaque tentative est **réservée de façon atomique avant** l'appel à Supabase Auth
  (`public.consume_auth_attempt`, sous verrou de ligne) : des requêtes parallèles ne peuvent pas
  passer toutes le contrôle pendant le calcul bcrypt ;
- verrou par IP puis par identifiant (email normalisé, ou cookie d'appareil), comptés que le
  compte existe ou non ; si le compteur est indisponible, la demande est refusée (refus fermé) ;
- **inscription** : comptée par IP et par email, sans effacement après un succès ; le verrou
  ciblé d'un email peut atteindre **24 h** ;
- le déclenchement d'un verrou est journalisé (`sign_in_throttled`), pas chaque refus, pour que le
  journal ne puisse pas être inondé.

**Adresse IP du client** : `X-Forwarded-For` n'est lu que derrière un proxy de confiance
(`LUEUR_TRUST_PROXY=true`, obligatoire en production), à la position fixée par
`LUEUR_TRUSTED_PROXY_HOPS` en partant de la fin ; les valeurs ajoutées par le client sont
ignorées. Une IPv6 est comptée par préfixe **/64**, qu'un attaquant détient en général en entier.
Les IP ne sont jamais envoyées en clair à la base : empreintes BLAKE2b à clé, avec des clés
distinctes pour les compteurs et pour le journal.

**Énumération de comptes** : mêmes messages pour un email inconnu, un mauvais mot de passe ou un
email non confirmé, et **durées plancher** contre la mesure du temps de réponse : au moins
**2,5 s** pour l'inscription, le lien magique et la réinitialisation, au moins **1 s** pour tout
refus de connexion. La limite d'envoi par email de Supabase Auth, qui ne frappe que les comptes
existants, est traitée comme un succès apparent.

**Have I Been Pwned** (k-anonymité) : seuls 5 caractères hexadécimaux du SHA-1 quittent le
serveur, avec `Add-Padding` ; rien n'est journalisé ; https obligatoire en production.

- **Refus ouvert** (décision de Thibaut) : si le service ne répond pas en 2 s, le mot de passe est
  accepté (minimum de 12 caractères toujours imposé) et un événement technique anonyme est émis.
- **Exception étroite à la règle 2** : SHA-1, imposé par l'API et absent de libsodium, est calculé
  par `node:crypto` dans `packages/crypto/src/server/hibp.ts`. Il n'y sert que de clé de
  recherche : il ne protège, ne signe et n'authentifie rien.

**Mot de passe** :

- nouveau mot de passe après réinitialisation seulement si la session a été ouverte par un lien de
  réinitialisation il y a moins de 10 minutes ; toutes les autres sessions sont ensuite fermées,
  et l'utilisateur est averti si Supabase Auth ne le confirme pas ;
- `require_current_password` et `secure_password_change` activés dans Supabase Auth : une session
  volée qui appelle directement `PUT /user` doit fournir le mot de passe actuel (sauf exception
  ci-dessous, dans les limites assumées) ;
- **changement depuis les réglages** (3b-2) : mot de passe actuel vérifié par Supabase Auth,
  chaque essai compté comme une tentative de connexion (IP et email du compte, l'email étant lu
  par l'API admin, jamais dans le formulaire), nouveau mot de passe vérifié par Have I Been
  Pwned, autres sessions fermées ensuite.

**Configuration** : les variables du serveur sont validées par Zod à leur première lecture ;
une erreur cite le nom de la variable, jamais sa valeur. La clé `service_role`, la clé anon et le
secret du serveur ne sont jamais exposés au navigateur (aucun préfixe `NEXT_PUBLIC_`). La clé anon
reste côté serveur bien qu'elle soit dite « publique » : c'est une condition du risque accepté
pour la bêta (voir les limites assumées).

## MFA, codes de secours et alertes

En place à l'étape 3b-2. Décisions et raisons :
[ADR 0010](docs/adr/0010-mfa-codes-de-secours-et-alertes.md).

**Activation et retrait du TOTP** (`/reglages/securite`, actions serveur) :

- les deux exigent une authentification de **premier facteur de moins de 10 minutes** (mot de
  passe, code ou lien email, OAuth, SSO) ; un code TOTP ne compte pas, pour qu'une session volée
  qui enrôle son propre TOTP ne « rajeunisse » pas son authentification. Le retrait exige en plus
  `aal2` ;
- l'activation retire d'abord les activations abandonnées et les facteurs inconnus, crée le
  facteur, affiche son QR code et son secret, puis attend un premier code juste ; le facteur
  saisi doit être un facteur non vérifié du compte de la session ;
- si les codes de secours ne peuvent pas être enregistrés, le facteur tout juste vérifié est
  retiré : la MFA n'est jamais active sans codes de secours.

**Étape MFA de la connexion** :

- une session `aal1` d'un compte qui a un facteur connu est renvoyée vers
  `/connexion/verification` par toutes les pages réservées ; une connexion par lien email ne
  contourne pas l'étape ;
- les actions serveur revérifient l'étape MFA elles-mêmes (`checkSecondFactor`) : une action
  s'appelle par POST sans que sa page soit affichée ;
- chaque code saisi, TOTP ou de secours, est compté **avant** sa vérification (`mfa_verify`,
  par IP puis par compte), sur un budget commun ;
- nouveau mot de passe après réinitialisation : `aal2` exigé si la MFA est active.

**Anti-rejeu des codes TOTP** : Supabase Auth (GoTrue v2.198) accepte deux fois le même code
pendant sa fenêtre, constaté par un test e2e. Le serveur web « réclame » donc chaque code
(`public.claim_totp_code`) avant de le transmettre : un code déjà présenté pour le compte, juste
ou faux, est refusé sans appel à Supabase Auth (ASVS 4.0.3, exigence 2.8.4). La base ne garde
qu'une empreinte BLAKE2b à la clé serveur `totp-replay`, propre à cet usage, pendant 3 minutes :
sans la clé, les 10⁶ valeurs possibles d'un code ne se retrouvent pas par recherche exhaustive.

**Codes de secours** :

- 10 codes de 60 bits (12 symboles base32 de Crockford), tirés par libsodium et affichés **une
  seule fois** ; ils ne sont ni stockés, ni journalisés, ni renvoyés ;
- la base ne garde que leur empreinte BLAKE2b à la clé serveur `mfa-recovery-code`, liée à
  l'identifiant du compte : une fuite de la base ne permet pas de retrouver un code ;
- usage unique, atomique en base ; un code utilisé **retire le TOTP** par l'API admin, est
  journalisé (`mfa_recovery_code_used`, `mfa_factor_removed`) et déclenche un email au titulaire ;
- utilisable après un premier facteur, ou un lien de réinitialisation, de moins de 10 minutes :
  sinon un titulaire qui aurait perdu à la fois son mot de passe et son application ne pourrait
  jamais revenir ;
- les codes natifs de Supabase Auth restent désactivés : une session volée ne peut pas en
  générer.

**Facteurs inconnus** : le site ne reconnaît que les facteurs enrôlés par son propre parcours
(`private.mfa_enrollments`). Un facteur vérifié inconnu (enrôlé directement auprès de Supabase Auth,
par exemple par une session volée) n'est jamais exigé par les gardes des pages ; à la connexion
suivante du titulaire (ou au début d'une activation de la MFA, ou avant une réauthentification
des réglages des appareils depuis 3d), il est supprimé par l'API admin, journalisé et signalé par
email. Sans cette règle, le titulaire serait bloqué à sa connexion, sans code de secours ; et,
depuis 3d, il ne pourrait plus déconnecter l'appareil volé (la base exige le TOTP sur la session
de preuve dès qu'un facteur vérifié existe). Si l'état de la MFA
ne peut pas être lu, la connexion est refusée (refus fermé). La suppression ramène en `aal1` les
sessions qui avaient obtenu `aal2` par ce facteur.

**Emails d'alerte** (règle 10) :

- **alertes natives de Supabase Auth** (`supabase/config.jsonc`, gabarits dans
  `supabase/templates/`) : mot de passe changé, adresse changée, facteur MFA ajouté, facteur MFA
  retiré. Elles partent aussi quand Supabase Auth est appelé directement ;
- **emails du serveur web** (`apps/web/src/server/notifications/security-mailer.ts`, nodemailer),
  pour ce que Supabase Auth ne signale pas : code de secours utilisé, facteur inconnu retiré,
  déconnexion de tous les appareils, et depuis 3c-2 nouvel appareil (remise de la sauvegarde),
  création des clés recommencée, tentative de création d'autres clés (voir
  [Clés et appareils sur le web](#clés-et-appareils-sur-le-web)), et depuis 3d appareil
  déconnecté (voir [Gestion des appareils connectés](#gestion-des-appareils-connectés)) ;
- textes fixes en liste fermée : aucune adresse, aucun appareil, aucune IP et **aucun lien**
  (un email de sécurité sans lien ne peut pas servir de modèle d'hameçonnage). L'adresse du
  destinataire vient de l'API admin ;
- **mise en forme** ([ADR 0041](docs/adr/0041-emails-mis-en-forme.md)) : tous les emails, ceux
  du serveur web comme ceux de Supabase Auth, sortent d'un gabarit commun
  (`apps/web/src/server/notifications/email-layout.ts`) **sans image distante, sans police
  distante ni pixel de suivi** : ouvrir un email ne contacte aucun serveur, aucun accusé de
  lecture n'est possible. Seule image : l'icône du site, jointe aux emails du serveur web
  (`cid:`, D2 révisée) ; les modèles de Supabase Auth n'en ont aucune. Les textes sont échappés ; le seul lien possible est le bouton des emails à lien de
  Supabase Auth, dont la cible a le type littéral `{{ .ConfirmationURL }}` (aucune URL calculée
  ni signée, règle 11). Les quatre emails à lien (confirmation, lien de connexion,
  réinitialisation, changement d'adresse) n'affichent plus aucune adresse (le modèle anglais par
  défaut le faisait). Un pied de page commun rappelle que Lueur ne demande jamais de mot de passe
  ni de phrase de récupération par email ;
- **limites assumées de la mise en forme** : les modèles de `supabase/templates/` sont vérifiés
  octet pour octet en CI, mais rien ne compare automatiquement ceux de Supabase Cloud au dépôt
  (copie manuelle, [procédure de mise en ligne](docs/deploiement/alpha.md), § 2) ;
  `{{ .ConfirmationURL }}` est inséré sans échappement par le gabarit, l'échappement relevant de
  Supabase Auth (à revérifier au passage à l'auto-hébergement, relecture 0041, N4 et N5) ;
- SMTP chiffré obligatoire en production (`implicit` ou `starttls` exigé, TLS 1.2 au moins,
  certificat vérifié), sauf adresse de bouclage ; nodemailer reste muet (aucun log) ;
- un échec d'envoi ne bloque pas l'action et n'émet qu'un code technique anonyme : refuser une
  action de sécurité quand le SMTP est en panne offrirait un déni de service ;
- **plafond commun** (étape 8b-1, [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md),
  D1 ; relecture 3c-2, N1) : toutes les alertes du serveur web passent par un point d'envoi
  unique, `sendSecurityAlert` (`apps/web/src/features/auth/application/security-alerts.ts`),
  qu'un test d'architecture impose. Il lit d'abord l'adresse dans Supabase Auth (une adresse
  illisible ne coûte aucune place), puis consomme le compteur `security_email`, **par compte et
  par type d'alerte** (empreinte à clé de `{compte}:{type}`) : **5 par 24 h**, verrou de 24 h
  au-delà. Par type, pour qu'une rafale de déconnexions d'appareils ne fasse pas taire une autre
  alerte. **Exception : `key_backup_delivered`** (nouvel appareil) n'est jamais plafonnée : c'est
  l'alerte la plus importante, et chaque remise est déjà bornée en base (`deliver_key_backup`,
  5 par 24 h) ; un second compteur aux fenêtres décalées pourrait laisser une remise réelle sans
  email (relecture 8b-1, N1). Mêmes exceptions, pour la même raison (chaque événement déjà borné
  en base) : `passkey_added` et `passkey_removed` (ADR 0032, 10 changements par 24 h ; la
  section 7 bis promet un email pour chacun) et `device_transfer_delivered` (ADR 0047, relève
  d'un transfert par QR code, dans le budget commun de 5 remises par 24 h). Plafond atteint : l'email ne part pas, l'action continue, code
  technique anonyme `security_mail_capped`. Compteur en panne : l'email part quand même
  (**échec ouvert**, `attempt_limiter_unavailable`) : perdre une alerte coûte plus qu'un email de
  trop, et le plafond protège d'un flot d'emails, ce n'est pas un contrôle d'accès. Les emails
  envoyés par Supabase Auth lui-même restent bornés par `sign_up`, `password_reset` et
  `magic_link`.

## Clés et appareils sur le web

En place à l'étape 3c-1 (inscription : génération des clés, phrase de récupération, coffre local,
publication, vérification de l'appareil) et à l'étape 3c-2 (nouvel appareil par la phrase,
reprise d'une inscription abandonnée, alerte du premier jeu usurpé). Décisions et raisons :
[ADR 0011](docs/adr/0011-cles-web-coffre-local-et-defi-signe.md) ; schéma :
[ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md).

**Génération dans le navigateur** (règle 1) :

- les paires X25519 et Ed25519, la phrase de 12 mots et la sauvegarde chiffrée (Argon2id,
  3 passes, 64 Mio) sont générées par `@lueur/crypto` (libsodium) dans un **Web Worker**, hors du
  fil principal ; le Worker ne parle qu'à la page qui l'a créé et lui **transfère** les clés
  privées (aucune copie ne reste dans le Worker) ;
- les actions serveur ne reçoivent que les clés publiques, la sauvegarde chiffrée, les paramètres
  Argon2id et la signature du défi ; jamais la phrase ni une clé privée ;
- **vérifié en e2e** (`apps/web/e2e/keys.spec.ts`) : aucune requête émise pendant le parcours
  (adresse et corps) ne contient un des 12 mots de la phrase ;
- la phrase est précédée de son explication (à quoi elle sert, et que Lueur ne peut pas la
  retrouver) puis confirmée par la ressaisie de **3 mots** tirés par libsodium, sans biais
  (`pickRecoveryPhraseCheck`) ; tant qu'ils ne correspondent pas, rien n'est publié ;
- **kit de secours obligatoire** ([ADR 0046](docs/adr/0046-kit-de-secours.md)) : à l'inscription,
  avec ou sans passkey, l'utilisateur enregistre un PDF créé **dans le navigateur**
  (`buildRecoveryKitPdf`, `packages/core`) qui porte le pseudo, la date, les 12 mots et un QR code
  des 12 mots ; il est remis par le partage du système (appareil tactile) ou un téléchargement
  (blob local, URL révoquée aussitôt), puis le tampon est effacé. Aucun identifiant de compte, email
  ou URL dans le kit. « Continuer » n'apparaît qu'une fois le kit remis ; l'alternative est la
  phrase notée et ressaisie. **Plus de « Plus tard »** : la phrase n'est jamais écrite sur
  l'appareil ; après la publication, l'emplacement « phrase à noter » est vidé d'une éventuelle
  phrase périmée. Vérifié en e2e (`apps/web/e2e/recovery-kit.spec.ts`) : aucun mot du kit ne part
  vers le serveur (tel quel, encodé, sans accents) ni n'est copié dans `localStorage` ou
  `sessionStorage`. Le kit est aussi sensible que la phrase (même risque que le papier) ;
- **« Scanner mon kit »** (ADR 0046, D3) : à la restauration, la caméra (`getUserMedia`, après
  accord) lit le QR code sur l'appareil ; le décodeur `jsqr` n'est chargé qu'après l'accord ; le
  texte lu est validé (12 mots en minuscules, longueur bornée) puis suit le chemin de la phrase
  saisie ; images effacées après lecture, caméra coupée dès la phrase lue ou à la fermeture ; aucune
  image ni aucun mot ne quitte l'appareil ;
- **phrase notée « plus tard »** des comptes créés avant l'ADR 0046
  ([ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md)) : sur les appareils qui en gardent
  une, chiffrée dans l'emplacement « phrase à noter » du coffre local (voir plus bas), un bandeau
  « Notez votre phrase de récupération » s'affiche dans l'espace et les rubriques ; il mène à
  `/espace/phrase` (mêmes gardes que l'espace : session à jour avec l'étape MFA, appareil vérifié),
  qui propose le kit ou la ressaisie de 3 mots, puis **efface** l'emplacement. La dernière passkey
  ne se retire pas tant qu'une telle phrase attend sur cet appareil (garde d'interface) ;
- **passkey par défaut** ([ADR 0045](docs/adr/0045-passkey-par-defaut.md)) : si l'appareil gère
  les passkeys, l'écran « Protégez vos clés avec une passkey » précède le kit. La passkey est créée
  dans le geste, les clés privées chiffrées aussitôt avec la sortie PRF (effacée juste après,
  jamais envoyée : vérifié en e2e, `apps/web/e2e/passkey-signup.spec.ts`), l'enveloppe gardée en
  mémoire, puis, après le kit, les clés publiées, l'appareil vérifié et l'enveloppe enregistrée par
  l'action habituelle (appareil vérifié, débit limité, audit, email d'alerte). Un échec de cet
  enregistrement n'empêche pas d'entrer (le kit est déjà remis). Une passkey créée dont la sortie
  PRF n'a pas pu être lue (`prf_unread`) mène au kit sans inviter à réessayer (pas de seconde
  passkey orpheline) ;
- les clés privées en mémoire de la page sont effacées (`wipe`) une fois la vérification de
  l'appareil terminée (voir la limite « Effacement de la mémoire »).

**Coffre local** (`@lueur/crypto/web`, IndexedDB, base `lueur`, magasin `key-vault`) :

- les clés privées sont chiffrées par **AES-GCM 256** avec une clé WebCrypto créée **non
  extractable** : IndexedDB ne conserve qu'une référence opaque (`CryptoKey`) dont le navigateur
  ne rend jamais les octets. Nonce de 12 octets tiré par libsodium, une clé neuve par
  enregistrement ;
- données associées `lueur/local-key-vault/v1|<userId>` : un enregistrement recopié sous un autre
  compte est refusé ;
- **emplacement en attente** : les clés tout juste générées sont enregistrées avant la
  publication sous `…|<userId>|pending`, et ne deviennent actives qu'après une publication
  réussie. Une publication refusée (second onglet, premier jeu usurpé) n'écrase jamais les clés
  actives de l'appareil ; des clés en attente ne vérifient l'appareil que si elles correspondent
  au jeu publié ;
- **emplacement « phrase à noter »** (`…|<userId>|recovery-phrase`, ADR 0027, D2) : la phrase
  notée « plus tard » y est chiffrée exactement comme les clés (clé AES-GCM non extractable neuve,
  nonce libsodium, données associées propres à l'emplacement). Elle est rangée sous forme de
  12 index de mots, et **liée à la clé publique de signature** du jeu dont elle chiffre la
  sauvegarde : le coffre ne la rend que si ce jeu est le jeu actif de l'appareil, si bien qu'une
  phrase restée d'une tentative abandonnée n'est jamais montrée (la page la vide). Pourquoi c'est
  acceptable : quiconque peut ouvrir ce coffre a déjà les clés privées, la phrase ne lui donne
  rien de plus. Le bandeau ne teste que l'existence de l'emplacement, sans rien déchiffrer.
  L'option « appareil partagé » de la déconnexion l'efface avec les clés : sur un appareil
  partagé, elle ouvrirait la sauvegarde publiée ;
- un enregistrement altéré ou illisible donne une erreur typée sans détail, jamais l'erreur brute
  du navigateur (règle 5) ;
- **exception étroite à la règle 2** : AES-GCM vient de WebCrypto, et non de libsodium, parce que
  seul WebCrypto sait créer une clé non extractable gardée par le navigateur. Le code reste dans
  `packages/crypto` (`src/web/key-vault.ts`) ; toute autre opération (aléa, effacement, clés,
  signature) passe par libsodium.

**Appareil partagé** : le bouton « Se déconnecter » de l'espace propose « Appareil partagé :
effacer mes clés de ce navigateur ». Cochée, l'option vide le coffre **avant** la déconnexion ; si
l'effacement échoue, la déconnexion n'a pas lieu et l'utilisateur est prévenu. Par défaut, les
clés restent : une nouvelle connexion dans le même navigateur vérifie la nouvelle session sans
redemander la phrase (voir les limites).

**Publication du premier jeu** (amorçage, ADR 0008) : l'action serveur écrit les clés publiques
puis la sauvegarde **au nom de l'utilisateur** (client utilisateur, RLS d'amorçage) : c'est la
base qui décide si la fenêtre d'une heure est ouverte. Un nouvel essai du même jeu est idempotent
(la présence de la sauvegarde est demandée à `public.active_key_backup_exists`, qui ne renvoie
qu'un booléen). Si un **autre** jeu existe déjà, rien n'est écrit, le parcours s'arrête et un
message alerte le titulaire (premier jeu peut-être usurpé) ; depuis 3c-2, le titulaire reçoit
aussi l'email « tentative de création de clés » et l'événement technique anonyme
`key_set_conflict` est émis. Le cas le plus probable (un tiers publie son jeu avant que le
titulaire ouvre la page) est couvert par le bouton « Je n'ai jamais créé de phrase » de l'écran
de restauration : même alerte, puis proposition du lien de reprise (relecture 3c-2, N2).

**Défi signé** (`private.device_challenges`, enveloppes `service_role`) :

- 32 octets tirés par libsodium sur le serveur, liés au compte **et** à la session, valables
  5 minutes, à usage unique, un seul défi ouvert par session ;
- message signé : étiquette `lueur/device-challenge/v1`, compte, session et défi, chacun préfixé
  de sa longueur. Une signature capturée ne vérifie aucune autre session et ne peut pas servir de
  signature d'item ;
- ordre côté serveur : **consommation** du défi d'abord (un essai faux le « brûle »), puis
  vérification Ed25519 avec la clé publique **active**, compte et session tirés du JWT vérifié
  (jamais du client), puis `public.mark_device_verified` ;
- chaque action (publication, demande de défi, réponse) revérifie l'étape MFA
  (`checkSecondFactor`) : une action serveur s'appelle sans que sa page soit affichée.

**Limite de débit `device_verification`** : une tentative est réservée **avant** chaque
publication, demande de défi, réponse ou reprise d'une inscription abandonnée (3c-2), par IP
(30 par 15 min) puis par compte (10 par 15 min), verrou de 15 min doublé à chaque récidive,
plafonné à 1 h. Refus fermé si le compteur est indisponible. Le compteur du compte est effacé
après une vérification réussie.

**Pages** : `/espace` exige un jeu de clés publié **et** un appareil vérifié, sinon il renvoie
vers `/bienvenue/cles` ; `/bienvenue/reprise` (3c-2) exige une session et l'étape MFA, et renvoie
vers `/espace` un appareil déjà vérifié ; refus fermé si l'état des clés ne peut pas être lu.

**CSP et WebAssembly** : `script-src` reçoit `'wasm-unsafe-eval'` (décision de Thibaut). Cette
source autorise **seulement** la compilation de WebAssembly (libsodium) ; elle n'autorise ni
`eval` ni `new Function` sur du JavaScript, qui restent bloqués en production. Sans elle,
libsodium retomberait sur asm.js et Argon2id prendrait des dizaines de secondes.

**Nouvel appareil par la phrase de récupération** (3c-2 ; autre navigateur, ou données du site
effacées) :

- la page `/bienvenue/cles` demande la phrase ; l'action serveur vérifie la session et l'étape
  MFA, réserve le compteur `key_backup_delivery` par IP (20 par 24 h, verrou de 24 h ; refus
  fermé si le compteur est indisponible), lit l'état des clés, puis envoie l'email « nouvel
  appareil » au titulaire **avant** la remise ;
- la sauvegarde **chiffrée** est remise par `public.deliver_key_backup` (`service_role`, compte et
  session tirés du JWT vérifié), limitée à 5 remises par 24 h et par compte en base et journalisée
  (`key_backup_delivered`). Le serveur revalide l'enveloppe (169 octets) et les paramètres
  Argon2id (`kdfParamsSchema`) avant de la renvoyer ;
- le navigateur la déchiffre dans le Web Worker (`restoreKeyBackup`) : la phrase n'est **jamais**
  envoyée au serveur. La sauvegarde reçue reste en mémoire de la page : une phrase mal saisie se
  corrige sans nouvelle remise (ni nouvel email, ni consommation de la limite), et une phrase
  fausse échoue dans le Worker, sans échange avec le serveur ;
- les clés restaurées vont dans le coffre local, puis le défi signé vérifie l'appareil. Elles ne
  sont pas comparées aux clés publiques côté client : le défi, vérifié par le serveur avec la clé
  publique **active**, en est la preuve ;
- choix A (Thibaut) : aucun premier facteur récent n'est exigé en plus pour la remise ; la phrase
  (132 bits, Argon2id) reste la vraie preuve, et la remise est bornée et journalisée.

**Ajout d'un appareil par QR code** ([ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md)) :
un appareil déjà vérifié du compte transmet les clés privées à un nouvel appareil, sans phrase ni
passkey. La PR A a posé la cryptographie (`packages/crypto/src/device-transfer.ts`) et la base
(table et fonctions) ; la PR B, l'interface web et les six actions serveur
(`apps/web/src/features/keys/interface/device-transfer-actions.ts` : validation Zod, compteurs par
IP, email « nouvel appareil »). Sur le nouvel appareil, l'écran « Retrouver vos clés » propose
« Utiliser un appareil déjà connecté » ; sur l'appareil vérifié, Réglages, Appareils connectés,
« Ajouter un appareil ». Web seulement (voir ci-dessous).

- **Protocole** (libsodium seulement, règle 2) : la **cible** (nouvel appareil connecté, non
  vérifié) tire une paire éphémère X25519 (`crypto_kx_keypair`) et affiche un QR code avec
  l'identifiant du transfert et sa clé publique ; la **source** (appareil vérifié) le scanne, ce
  qui lui donne la clé de la cible **sans passer par le serveur**, tire sa propre paire éphémère
  et publie sa clé publique. Chaque côté calcule les clés de session `crypto_kx`, puis, par
  BLAKE2b à clé (`crypto_generichash`) appliqué au secret de session et à la transcription
  (`lueur/device-transfer/v1`, compte, transfert, clé de la source, clé de la cible), une clé de
  chiffrement et un **code de confirmation à 6 chiffres** affiché sur les deux écrans. La source
  ne chiffre les clés privées (XChaCha20-Poly1305, transcription en données associées, enveloppe
  v1 de 169 octets) qu'après confirmation par l'utilisateur que les codes sont identiques.
  **La cible exige elle aussi cette confirmation avant de relever et d'ouvrir l'enveloppe** : c'est
  elle que le code protège (une enveloppe forgée par un serveur qui aurait substitué la clé de la
  source s'ouvrirait sinon sans erreur) ; en cas de désaccord, elle annule sans consommer de
  remise. La base ne peut pas le vérifier : l'interface l'impose (`device-transfer-target.tsx`
  ne relève qu'après « Les codes sont identiques » sur cet appareil ; « Les codes sont
  différents » annule sans rien relever), et l'e2e `apps/web/e2e/device-transfer.spec.ts` le
  prouve avec deux navigateurs : aucun email de remise tant que la cible n'a pas confirmé, même
  une fois l'enveloppe déposée.
- **Contre l'hameçonnage** (un tiers qui connaît le mot de passe envoie une capture de son QR code
  en demandant de « scanner pour vérifier ») : avant toute comparaison, l'écran de la source
  affiche « Vous allez donner à « nom de l'appareil », connecté le …, un accès complet à votre
  compte et à vos photos. Ne continuez que si c'est votre appareil et qu'il est devant vous. Si
  quelqu'un vous a envoyé ce QR code, arrêtez. » Le nom et la date de connexion viennent de la
  base (jonction), pas du QR code.
- **Contrôle de cohérence sur la cible** : après ouverture de l'enveloppe, les clés publiques
  reçues doivent être celles du jeu actif renvoyé par la relève ; sinon les clés privées ouvertes
  sont effacées et rien n'est enregistré. Ce contrôle n'arrête pas un serveur malveillant (il
  fournit aussi ces clés publiques : c'est le code qui le trahit) ; il attrape une enveloppe
  incohérente (bogue, ancien jeu).
- **Cohérence des clés reçues** (relecture de la PR B, N5 ; aussi N4 de la PR 3 de l'ADR 0032) :
  les trois restaurations (`restoreKeyBackup` par la phrase, `restorePasskeyKeyBackup`,
  `openDeviceTransfer`) vérifient, dans `packages/crypto` (`assertKeyPairsConsistent`), que
  chaque clé publique reçue est bien celle de sa clé privée : clé Ed25519 recalculée depuis sa
  graine (`crypto_sign_seed_keypair`), clé X25519 prouvée par un aller-retour `crypto_box_seal`
  puis `crypto_box_seal_open` (`crypto_scalarmult_base` manque à `react-native-libsodium`).
  Sinon `DECRYPTION_FAILED` et les clés privées sont effacées : une source boguée ou
  malveillante ne peut plus faire vérifier un appareil incapable de déchiffrer.
- **Web seulement** : `react-native-libsodium` 1.7.0 n'expose pas `crypto_kx` ; le backend mobile
  déclare `keyExchangeAvailable: false` et le module refuse le transfert (ADR 0047, D5).
- **Contenu du QR code** (`packages/core/src/devices/device-transfer.ts`) :
  `LUEUR-T1:<transfert>:<clé publique base64url>`, données publiques seulement, sans adresse ni
  URL (scanné par une autre application, il ne mène nulle part). Le lecteur de la source ignore
  tout autre QR code (longueur bornée, UUID et clé de 32 octets validés par Zod) ; les images de
  la caméra restent dans la page et sont effacées après chaque lecture.
- **Pourquoi le code est tiré du secret de session** : la clé de la source arrive à la cible par
  le serveur. Un serveur qui y substituerait la sienne ferait calculer à la cible un autre secret,
  donc un autre code ; ne connaissant pas le secret de la vraie session, il ne peut pas chercher
  une clé qui donne le même code. Une substitution n'aboutit qu'une fois sur un million, et chaque
  essai coûte un nouveau transfert visible. La clé de la cible, elle, ne peut pas être substituée
  sans altérer le QR code.
- **Ce que voit le serveur** : les deux clés publiques éphémères, l'enveloppe chiffrée, les dates
  et l'identité des deux appareils du compte ; **jamais** une clé privée, une clé de session, la
  clé dérivée ni le code (règle 1). Les clés privées éphémères et les secrets de session ne
  quittent pas la mémoire des appareils et sont effacés (`sodium.wipe`) dès que possible.
- **Table `public.device_transfers`** : RLS activée **sans aucune politique** et aucun droit pour
  `anon`, `authenticated` ni `service_role` ; lecture et écriture uniquement par six fonctions
  `SECURITY DEFINER` réservées à `service_role` (`start`, `join`, `poll`, `seal`, `deliver` et
  `cancel_device_transfer`), compte et session tirés du JWT vérifié par l'action serveur. La base
  impose les rôles (cible non vérifiée, source vérifiée du même compte, appareils non révoqués,
  par clés étrangères composites et à partir de la session), les tailles exactes, une durée de vie
  de **5 minutes** et l'**usage unique** (une jonction, un dépôt, une relève). La jonction exige la
  clé de la cible lue dans le QR code. Un transfert inconnu, d'un autre compte, expiré, déjà
  rejoint ou présenté avec une autre clé reçoit la même réponse (aucune énumération, règle 12).
  L'enveloppe est **effacée de la ligne à la relève** ; la purge horaire de maintenance supprime
  les transferts expirés ou relevés.
- **Budget commun des remises** : la relève (`deliver_device_transfer`) consomme le compteur
  `key_backup_delivery` du compte (**5 par 24 h**, partagé avec la phrase et la passkey) ;
  multiplier les moyens ne multiplie pas les remises. Elle n'aboutit que si le jeu de clés actif
  est toujours celui du dépôt.
- **Compteur `device_transfer`** : ouvertures et jonctions, **10 par heure et par compte**, tenu
  en base (verrou d'une heure doublé à chaque récidive, plafonné à 24 h), et **30 par heure et par
  IP**, compté par l'action serveur avant l'appel.
- **Compteur `device_transfer_poll`** (migration `20261219090000`) : interrogations (toutes les
  2 s par la cible), dépôts et annulations, **600 par heure et par IP**, comptés par l'action
  serveur (verrou de 15 minutes doublé, plafonné à 1 h, comme `item_view`). Compteur dédié : les
  quelque 150 interrogations d'un transfert épuiseraient `device_transfer`, et relever celui-ci
  affaiblirait la limite des ouvertures. Aucun compteur par compte en base : le volume est déjà
  borné par `device_transfer`.
- **Relève** : l'action serveur réserve aussi `key_backup_delivery` **par IP** (20 par 24 h),
  comme la phrase et la passkey, avant le budget commun tenu en base.
- **Journal et email** : la relève écrit `device_transfer_delivered` (cible : l'appareil qui
  reçoit les clés), sans clé publique ni enveloppe. Après chaque relève réussie, l'action serveur
  envoie l'email d'alerte `device_transfer_delivered` (« Lueur : appareil ajouté par QR code », texte fixe,
  sans nom d'appareil ni contenu), **non plafonné** par `security_email` : chaque remise est déjà
  bornée en base par le budget commun.

**Inscription abandonnée ou usurpée** (3c-2, assouplie en 8b-2 ; aucun appareil jamais vérifié) :

- la publication refusée (`bootstrap_closed`), ou le bouton « Je n'ai jamais créé de phrase »,
  propose « Recevoir le lien » : un lien magique part à l'adresse **du compte**, lue dans
  Supabase Auth (jamais dans la requête), compté comme toute demande de lien (`magic_link`, par
  IP puis par email) ;
- le lien mène à `/bienvenue/reprise` (ajoutée à la liste fermée des destinations). L'ouverture de
  la page n'efface rien : un bouton déclenche une action serveur (POST, protection CSRF native),
  après l'étape MFA ;
- `public.reset_abandoned_signup` vérifie tout en base : preuve `magiclink` ou `otp` de moins de
  10 minutes sur **cette** session (`private.session_has_recent_email_proof`) et aucun appareil
  jamais vérifié. Elle efface les clés jamais prouvées, révoque les autres appareils (pas celui
  de la session de preuve, sans quoi la personne serait déconnectée), et rouvre la fenêtre pour
  cette session seule ;
- **depuis 8b-2** ([ADR 0024](docs/adr/0024-recuperation-preuve-email.md), D1), la reprise est
  permise **aussi pendant l'heure d'amorçage** : le titulaire alerté efface tout de suite un jeu
  publié par un tiers, avant que celui-ci vérifie son appareil, et recommence une reprise dont
  la session de preuve a été fermée. La condition retirée n'était qu'une commodité : quiconque a
  la preuve par email contrôle déjà le compte (il peut changer le mot de passe), et un appareil
  vérifié ferme toujours la reprise ;
- le titulaire reçoit l'email « création de vos clés recommencée » ; le coffre local de ce
  navigateur est vidé, puis `/bienvenue/cles` crée de nouvelles clés.

**Connexion prouvée par email et limite des appareils** (8b-2,
[ADR 0024](docs/adr/0024-recuperation-preuve-email.md), D2) : toute connexion enregistre un
appareil, et la base refuse au-delà de 10 nouveaux appareils par 24 h et de 20 appareils actifs.
Un tiers qui n'a que le mot de passe pouvait épuiser ces limites en se connectant en boucle et
bloquer la connexion du titulaire par lien. Désormais :

- une session ouverte par lien magique ou code email (méthode `otp` ou `magiclink` de moins de
  10 minutes dans `auth.mfa_amr_claims`, même règle `private.session_has_recent_email_proof` que
  la reprise) **n'est pas soumise à la limite des 10 nouveaux appareils par 24 h**, et son
  plafond d'appareils actifs passe de 20 à **25** : un plafond reste garanti en base, avec une
  marge de 5 au-dessus de ce qu'un tiers peut remplir ;
- les sessions ouvertes par mot de passe gardent les limites inchangées ; les appareils créés par
  une session prouvée y comptent ensuite ;
- seules `otp` et `magiclink` valent preuve, en liste fermée figée par un test : un code TOTP
  récent n'en est pas une, et `recovery` (lien de réinitialisation) comme `email/signup`
  (confirmation d'inscription) sont volontairement exclues, bien qu'elles prouvent aussi l'accès
  à la boîte (relecture 8b-2, N2) ;
- pourquoi c'est borné : seule la personne qui a la boîte ouvre ces sessions. Sur le chemin du
  site, la demande consomme `magic_link` (3 par heure et par email, 10 par heure et par IP) ; dans
  tous les cas valent les limites de GoTrue (un email par minute et par compte, 30 vérifications
  par 5 minutes et par IP), car `/auth/v1/otp` et `/auth/v1/verify` restent joignables par qui
  connaîtrait la clé anon (relecture 8b-2, N1 ; filtrage prévu, voir la limite « Déconnexions
  globales par GoTrue ») ;
- une fois connecté par lien, le titulaire change son mot de passe, ce qui ferme les autres
  sessions (`secure_password_change`) et libère leurs places.

**Emails « nouvel appareil »** : ils ne partent qu'à la remise de la sauvegarde par la phrase ou
par une passkey (ADR 0032), ou à la relève d'un transfert par QR code (ADR 0047, alerte
`device_transfer_delivered`), qui sont le vrai ajout d'un appareil. La vérification d'une nouvelle
session par le coffre du même
navigateur n'est que journalisée (`device_verified`), sans email. Comme les autres emails du
serveur web, un échec SMTP ne bloque jamais l'opération (`security_mail_unavailable`, sans
adresse).

## Gestion des appareils connectés

En place à l'étape 3d (`/reglages/appareils`). Décisions et raisons :
[ADR 0012](docs/adr/0012-gestion-des-appareils-et-reauthentification.md) ; règles en base :
[ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md).

**Liste des appareils** : session et étape MFA, puis jeu de clés publié et appareil vérifié (la
RLS ne montre les autres appareils qu'à un appareil vérifié). Le navigateur ne reçoit que le nom,
l'état vérifié et des dates déjà formatées dans le fuseau du profil : ni identifiant de session,
ni jeton push (vérifié en e2e).

**Déconnecter un autre appareil** :

- action serveur sous le **JWT de l'utilisateur** : la mise à jour de `public.devices` passe par
  la RLS et le trigger `private.devices_apply_rules`, qui décide seul ; le serveur ne révoque
  jamais « à la place » de l'utilisateur. L'appareil courant est exclu par le filtre (on se
  déconnecte soi-même par « Se déconnecter ») ;
- un identifiant d'appareil d'un autre compte, déjà déconnecté ou inconnu donne le même refus
  neutre (`not_found`), sans effet ni email (IDOR vérifié en e2e) ;
- la base supprime la session visée et ses refresh tokens et journalise `device_revoked` ;
  l'appareil perd l'accès aux données sensibles dès sa requête suivante (RLS). À la page réservée
  suivante, la garde constate auprès de Supabase Auth que sa session a disparu
  (`sessionWasRevoked`) et le renvoie vers `/connexion` au lieu d'une page d'erreur ; toute autre
  panne reste un refus fermé ;
- l'email `device_revoked` (texte fixe, sans nom d'appareil, sans lieu, sans lien) part **après**
  l'acceptation de la base, jamais avant ; un échec SMTP ne l'empêche pas.

**Réauthentification sans nouvelle session** : si la base refuse faute de premier facteur récent,
la page demande le mot de passe, plus le code TOTP si le compte a la MFA. Sans ce mécanisme,
il fallait se reconnecter : nouvelle session, donc nouvel appareil (une place sur les 10 par
24 h) à revérifier par la phrase.

- **mêmes compteurs que la connexion** : chaque essai est compté **avant** tout appel à Supabase
  Auth, sur `sign_in` (IP, puis email du compte lu dans Supabase Auth, jamais dans la requête)
  et, si MFA, sur `mfa_verify` (IP, puis compte) ; le code est réclamé contre le rejeu
  (`claim_totp_code`). Un tiers qui tient une session ne gagne aucun essai en passant par les
  réglages. Les compteurs du compte sont effacés après une preuve enregistrée ;
- **facteurs inconnus retirés d'abord** (relecture 3d, N1), comme à la connexion : journal
  `mfa_factor_removed` et email ;
- une **session de preuve** est ouverte par un client Supabase anonyme isolé (sans cookie, neuf
  par appel) : mot de passe, puis TOTP. Ses jetons ne quittent jamais le serveur ; seul son
  identifiant en sort. La session de l'utilisateur n'est pas remplacée ;
- **la base vérifie elle-même** la session de preuve (`public.record_session_reauthentication`,
  `service_role`) : même compte, distincte de la session courante, sans appareil, créée depuis
  moins de 2 minutes (N3 : aucune session légitime en cours de connexion ne peut être supprimée
  par erreur), méthode `password` de moins de 10 minutes dans `auth.mfa_amr_claims`, et `totp`
  si le compte a un facteur vérifié. Elle la **supprime** dans tous les cas, puis attache à la
  session courante une preuve datée par le serveur (`private.session_reauthentications`, une
  ligne par session, supprimée avec elle). Le serveur applicatif n'est donc pas cru sur parole ;
- **MFA préservée** : la condition `aal2` si MFA reste exigée en plus de la preuve, et la preuve
  elle-même exige le TOTP. Une session `aal2` volée **plus** le mot de passe ne suffit pas sans
  le code : la règle de l'ADR 0008 reste aussi stricte qu'avec une nouvelle connexion ;
- la preuve vaut pour **la session du JWT seulement**, pendant 10 minutes : une autre session du
  même compte n'en profite pas ;
- **journal** (relecture 3d, N2) : preuve enregistrée → `sign_in_succeeded` ; mot de passe ou
  code faux, ou code rejoué → `sign_in_failed`. Aucun email pour une réauthentification seule :
  toute déconnexion effective produit déjà `device_revoked` ;
- réponses à codes fermés : mot de passe faux et code faux sont indistincts (`rejected`) ; aucun
  message de la base ni de Supabase Auth n'est relayé. Le mot de passe n'est jamais conservé ni
  renvoyé, et le composant l'efface dès la réponse.

## Suppression du compte (ADR 0049)

En place depuis la branche `feat/suppression-compte` (section « Supprimer mon compte » de
`/reglages/securite`). Décisions et raisons :
[ADR 0049](docs/adr/0049-suppression-du-compte.md) ; fonction et cascades :
[DATA_MODEL.md](docs/DATA_MODEL.md#suppression-du-compte-adr-0049) ; procédure manuelle :
[docs/securite/demandes-rgpd.md](docs/securite/demandes-rgpd.md). Exigence ASVS 5.0 14.2.4 et
promesse de la politique de confidentialité (« supprimer votre compte, directement dans
l'application »).

**Contrôles**, dans l'ordre :

- **entrée** validée par Zod côté client et serveur (règle 13) : `SUPPRIMER` tapé (casse exacte,
  espaces de bord retirés), mot de passe actuel, code TOTP borné ; objet strict ;
- **session et étape MFA** revérifiées par l'action serveur (identité tirée du JWT, jamais du
  corps de la requête) ;
- **appareil vérifié lu avant le mot de passe** (relecture N4) : l'appareil de la session est lu
  sous RLS ; un appareil sans clés reçoit `device_not_verified` sans tester le mot de passe ni
  consommer de tentative. Pourquoi l'appareil vérifié : un mot de passe volé ouvre une session sur
  un nouvel appareil, jamais vérifié faute de clés, qui ne doit pas pouvoir détruire le compte ;
- **réauthentification** par session de preuve (`reauthenticateWithPassword`, même mécanisme que
  la déconnexion d'un autre appareil, voir ci-dessus) : compteurs `sign_in` et `mfa_verify`,
  anti-rejeu TOTP, preuve vérifiée et attachée à la session par la base. Le mot de passe est
  redemandé même juste après une connexion : une action irréversible mérite une saisie explicite ;
- **la base décide** : `public.delete_own_account()`, appelée avec le **jeton de l'utilisateur**
  (client utilisateur, jamais `service_role`), sans aucun paramètre (compte et session lus dans le
  JWT : aucune référence d'objet à falsifier). Elle **revérifie l'appareil actif et vérifié**
  (`42501` sinon), exige une **authentification de moins de 10 minutes** (premier facteur par
  `amr` ou preuve de réauthentification de **cette** session) et **`aal2`** si le compte a un
  facteur MFA vérifié ; sinon elle renvoie `reauthentication_required` sans rien changer ;
- **verrou consultatif** de transaction par compte, pris avant ces contrôles : deux demandes
  simultanées se sérialisent, la seconde trouve sa session supprimée et reçoit `42501` sans écrire
  de second événement ;
- dans la même transaction : **journal `account_deleted`** (auteur et cible : le compte),
  **conservé** après la suppression (journal sans clé étrangère, sans email, pseudo ni contenu,
  purgé à 1 an) ; **effacement des entrées du compte dans les tables de GoTrue sans clé
  étrangère** (`auth.audit_log_entries`, qui porte l'email et l'IP, et `auth.flow_state`) ; puis
  `DELETE FROM auth.users` du seul compte de la requête (exactement une ligne, sinon `42501` et
  tout est annulé) ;
- **cascades** existantes : clés et sauvegardes, appareils et sessions, contacts et invitations
  dans les deux sens, calendriers et items (livrés et gelés compris), clés, réactions et vues,
  lignes de destinataire chez les autres, abonnements push, MFA ; le pseudo est gelé 30 jours.
  Les données des autres comptes restent intactes, hors leurs liens avec le compte supprimé
  (vérifié en pgTAP, test `054`) ;
- **fichiers chiffrés** : désignés par `list_orphan_media` et supprimés par la **maintenance
  horaire** (Supabase interdit leur suppression SQL), bien en deçà des 30 jours promis ;
- **cookies expirés sans `signOut`** : après `deleted`, l'action serveur expire les cookies de
  session (morceaux compris) et d'appareil avec les attributs de leur pose ; aucun appel de
  déconnexion à Supabase Auth, la session n'existant plus en base ;
- **effacement local** : ensuite seulement (rien n'est effacé avant la réponse de la base), le
  navigateur efface le coffre local des clés et les traces du compte (liste commune avec la
  déconnexion « appareil partagé », `local-account-wipe.ts`) et se désabonne du web push, puis
  quitte vers la page publique fixe `/compte-supprime` (aucune donnée du compte affichée) ;
- **email sans contenu** (règle 10) : alerte `account_deleted` à texte fixe, envoyée **après** la
  suppression à l'adresse lue **avant**, hors plafond des alertes (un seul envoi possible) ; ni
  pseudo, ni nombre de photos, ni lien. Une adresse illisible avant la suppression : refus fermé,
  rien n'est supprimé.

Réponses à codes fermés (`rejected` indistinct pour mot de passe ou code faux, `throttled`,
`device_not_verified`, `unavailable`) ; aucun message de la base ni de Supabase Auth n'est relayé.
Après une panne ou une réponse illisible, le formulaire n'affirme pas que le compte est intact
(relecture N5) : recharger la page tranche.

**Surface nouvelle** : `delete_own_account` est la **première fonction `SECURITY DEFINER` de
`public` exécutable par `authenticated`** (les autres sont réservées à `service_role`). Gardée
telle quelle (relecture N3) : aucun paramètre, `search_path` vide, `EXECUTE` à `authenticated`
seul (ni `anon`, ni `service_role`, ni `PUBLIC`), et la **liste blanche du test pgTAP `008`** la
désigne comme la seule fonction de ce genre : toute nouvelle fonction exposée de la même façon
fait échouer la CI.

**Hypothèse à vérifier avant le déploiement** : la fonction suppose que son propriétaire
(`postgres`) a `SELECT` et `DELETE` sur `auth.users`, `auth.audit_log_entries` et
`auth.flow_state`. C'est le cas en local (image Supabase, comme l'auto-hébergement ; vérifié par
le test `054`) ; sur Supabase Cloud, à contrôler en lecture seule sur le projet
(`has_table_privilege('postgres', …, 'delete')`). Un droit manquant rendrait la suppression
impossible (`42501`, tout annulé), jamais partielle ni muette.

**Procédure manuelle** (toutes les clés perdues, ou demande par email) : confirmation envoyée
**à notre initiative** à l'adresse lue dans Supabase Auth (l'expéditeur d'un email se falsifie),
**aucun appareil vérifié actif**, délai de **7 jours** pendant lequel la personne peut annuler,
puis un bloc SQL qui journalise `account_deleted` (acteur NULL) et s'annule s'il ne supprime pas
exactement un compte (relecture B1).

Limites : voir « Suppression du compte » dans les limites assumées.

## Contacts et invitations

Schéma en place à l'étape 4a, page `/contacts` en 4b, vérification signée des clés en 4c. Décisions
et raisons : [ADR 0013](docs/adr/0013-contacts-et-invitations.md).

- **Écritures par le serveur seulement** : envoi, acceptation, refus et retrait passent par des
  fonctions `service_role` qui reçoivent la session et exigent un appareil vérifié. Aucune
  politique d'écriture pour les rôles de l'API.
- **Aucune énumération de comptes** : tous les cas où rien n'est créé (compte inconnu, non
  éligible, soi-même, déjà contact, invitation en attente, délai en cours, invitation réciproque
  visée par email) donnent le même résultat et consomment le même compteur. L'invitant ne voit
  jamais ses invitations envoyées ; il voit le contact apparaître à l'acceptation. Une invitation
  réciproque ne vaut acceptation que par pseudo (relecture 4a, B1).
- **Limites** : 20 invitations par 24 h par compte (en base), 50 par IP (serveur), un seul email
  de synthèse par 24 h par invité, sans pseudo, ni nombre, ni contenu ; 200 acceptations, refus
  ou retraits par 24 h par IP (serveur, verrou d'1 h doublé, plafond 24 h).
- **Email d'invitation différé et regroupé** (étape 8b-1,
  [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md), D2) : l'envoi d'une
  invitation ne consomme plus aucun compteur d'email et ne désigne aucun compte à prévenir
  (`send_contact_invitation` renvoie toujours NULL). La route du planificateur des notifications
  (toutes les 10 minutes) appelle `public.claim_due_invitation_emails`, qui **réserve en base,
  avant l'envoi**, les invités à prévenir : au moins une invitation en attente et visible
  (invitant invitable, non expirée) plus récente que celles couvertes par le dernier email, aucun
  email d'invitation depuis 24 h, invité lui-même invitable (`private.account_is_invitable` :
  confirmé, non supprimé, non anonyme, hors SSO, non banni ; relecture 8b-1, N3) et adresse lue
  dans `auth.users`, jamais dans la saisie de l'invitant. Les invitations d'une fenêtre de
  10 minutes donnent un seul email ; celles des 24 h suivantes, un email au bout des 24 h. L'état
  par invité (`private.contact_invitation_email_state`) n'est accessible à aucun rôle de l'API.
  `notify_by_email` ne s'y applique pas (elle porte sur les cases ouvertes).
- **Ce que voit un contact** : pseudo et clés publiques (actives et remplacées), jamais le fuseau
  ni l'identifiant d'un appareil (vue `contact_profiles`, droit par colonne sur `user_keys`). La
  sauvegarde chiffrée reste au propriétaire seul.
- **Côté web (4b, 8b-1)** : réponse à l'envoi d'une durée constante (1 s au moins, refus et
  exception compris), sans aucun email pendant la requête (envoyé plus tard par le planificateur
  depuis 8b-1), pour que ni le contenu ni la durée ne dépendent du compte visé ;
  compteurs par IP sur l'envoi (`contact_invitation`) et sur accepter, refuser et retirer
  (`contact_change`) ; Zod côté client et côté serveur.
- **Refus et retrait silencieux** : l'autre compte n'est jamais prévenu ; il ne peut pas réinviter
  pendant 30 jours. Personne ne peut lire qui a refusé ou retiré qui.

**Vérification des clés d'un contact** (4c, en place) :

- **Numéro de sécurité** (`computeSafetyNumber`, 60 chiffres) identique sur les deux appareils, à
  comparer en personne ou en appel vidéo ; code QR reporté au mobile (étape 10).
- **Vérification signée** : après comparaison, l'appareil signe avec la clé Ed25519 du compte le
  message `lueur/contact-verification/v1`, propriétaire, contact, clé X25519 et clé Ed25519 du
  contact (champs préfixés de leur longueur, `packages/crypto/src/contact-verification.ts`). Le
  serveur ne stocke que la signature et la référence au jeu vérifié (`public.contacts`, écrites par
  `public.set_contact_verification`, `service_role`, appareil vérifié, jeu **actif** du contact
  seulement, journalisée `contact_verified`). Signer sa propre vérification est refusé.
- **L'appareil décide, pas le serveur** : à chaque affichage, le navigateur revérifie la signature
  avec la clé publique de signature de son **coffre local** (jamais une clé fournie par le
  serveur), sur les clés **actuelles** du contact. Le serveur ne vérifie pas la signature et ne dit
  jamais « vérifié » : il ne peut ni substituer une clé ni réécrire une vérification sans que le
  contact apparaisse « clé changée ». Toute donnée inattendue donne « non vérifié » ou « clé
  changée », jamais « vérifié » (échec fermé).
- **On ne signe jamais sans avoir comparé** : la confirmation n'est proposée que si le numéro est
  affiché, et la signature porte sur les clés figées à l'ouverture de la comparaison.
- **Alerte de changement de clé** : une vérification qui ne vaut plus pour les clés actuelles
  (rotation du contact, rotation de **ses propres** clés, ou donnée altérée) donne l'état « clé
  changée : à vérifier de nouveau » et une alerte en tête de la liste. Une rotation de ses propres
  clés rend donc **toutes** ses vérifications à refaire. La vérification n'est pas réciproque.
- **Débit** : la vérification consomme le compteur par IP `contact_change` ; Zod côté client et
  côté serveur (signature de 64 octets exactement).

Limites de la vérification (voir aussi [Limites assumées](#limites-assumées)) :

- **Retour à un ancien jeu de clés** (relecture 4c, N1) : le message signé ne dit pas quel jeu
  du contact est le plus récent. Un serveur malveillant pourrait présenter comme actif un jeu
  remplacé (par exemple celui d'un appareil volé) avec l'ancienne signature, et le contact
  apparaîtrait « vérifié ». Le cas n'existe pas tant qu'il n'y a pas de rotation des clés.
  **Condition bloquante de l'étape qui introduira la rotation** : une parade (déclaration de
  transition signée par l'ancienne clé, ou numéro de séquence signé avec un plafond mémorisé sur
  l'appareil).
- **Effacement par le serveur** (corrigé en 5c-1, relecture de sécurité 5c-1, B1) : un serveur
  peut supprimer une vérification. Jusqu'en 5c-1, le contact redevenait simplement « non
  vérifié », et le serveur pouvait ensuite substituer sa propre clé sans alerte. Depuis 5c-1,
  chaque navigateur **épingle** les clés de ses contacts (voir
  [Calendriers et photos programmées](#calendriers-et-photos-programmées)) : une vérification
  disparue pour un contact épinglé « vérifié », ou des clés changées pour un contact épinglé « non
  vérifié », donnent l'état « clé changée », avec l'alerte et le blocage de tout partage. Limite
  restante : l'épinglage est propre à chaque navigateur. Un autre navigateur, ou un navigateur
  dont les données du site ont été effacées, ne connaît pas la vérification disparue : il affiche
  « non vérifié » et épingle les clés présentées (première utilisation).

## Calendriers et photos programmées

Schéma, règles d'accès, stockage et format chiffré des titres en place à l'étape 5b ; écrans,
actions serveur, schémas Zod et limitation par IP des calendriers et des destinataires en place
en 5c-1, ceux des photos en 5c-2 ; livraison des fichiers (Edge Function, URL signée de 60 s) et
gel définitif en place à l'étape 6 ; vue destinataire et ouverture des photos dans le navigateur
à l'étape 7a. Décisions et raisons :
[ADR 0015](docs/adr/0015-calendriers-items-stockage.md) (base),
[ADR 0016](docs/adr/0016-ecrans-calendriers-web.md) (écrans web),
[ADR 0017](docs/adr/0017-envoi-des-photos-web.md) (envoi des photos),
[ADR 0018](docs/adr/0018-revelation-et-urls-signees.md) (révélation) et
[ADR 0019](docs/adr/0019-vue-destinataire-web.md) (vue destinataire) ; détail des tables :
[DATA_MODEL.md](docs/DATA_MODEL.md).

**Titres chiffrés** (`packages/crypto/src/calendar-title.ts`, règle 6) :

- le titre est scellé (`crypto_box_seal`) **séparément pour chaque membre**, propriétaire et
  destinataires ; le serveur stocke une copie par membre et n'en ouvre aucune ;
- **taille fixe** : le titre (1 à 80 caractères, 254 octets UTF-8 au plus) est rempli à 256 octets
  avant le scellement, et chaque scellé fait exactement 304 octets (`CHECK` en base). Le serveur
  n'apprend même pas la longueur du titre ;
- **signature** : une « sealed box » n'authentifie pas son auteur. Le propriétaire signe donc, pour
  chaque membre, le message `lueur/calendar-title/v1`, calendrier, propriétaire, révision du
  titre, membre et empreinte BLAKE2b-256 du scellé. Un serveur ne peut ni fabriquer un titre, ni
  servir le titre d'un autre calendrier, ni la copie d'un autre membre ;
- **ordre d'ouverture imposé** (`openCalendarTitle`) : la copie est bien la mienne, la signature
  est vérifiée avec la clé du propriétaire (coffre local, ou clé du contact vérifiée en 4c),
  puis la révision, et seulement ensuite le scellé est ouvert et son remplissage contrôlé
  strictement. Un scellé qui ne s'ouvre pas et un remplissage invalide donnent la même erreur
  (`DECRYPTION_FAILED`, aucun oracle) ;
- **anti-rejeu** : chaque renommage incrémente la révision du titre ; l'appareil retient la plus
  haute révision vue et refuse une révision plus ancienne (`STALE_REVISION`). Limite : voir
  [Limites assumées](#limites-assumées).

**Écrans web des calendriers et des destinataires** (5c-1, en place ; pages `/calendriers` et
`/calendriers/[identifiant]`, [ADR 0016](docs/adr/0016-ecrans-calendriers-web.md)) :

- **Titre scellé dans le navigateur** : création, renommage et ajout d'un destinataire scellent et
  signent le titre dans le navigateur, avec les clés du coffre local, relues pour le temps de
  l'opération puis effacées de la mémoire. Les pages et les actions serveur ne reçoivent que les
  copies scellées (304 octets) et leurs signatures, jamais le titre en clair. L'identifiant UUID v7
  du calendrier est tiré dans le navigateur avec l'aléa de libsodium (`randomBytes`, protégé par
  `guardRandom`) : il est signé avec le titre, donc connu avant l'appel ; la base vérifie sa forme
  et refuse un identifiant déjà pris. Ce n'est pas un secret.
- **Validation du titre** (relectures de sécurité 5b N10 et 5c-1 N3) : `calendarTitleSchema`
  (`@lueur/core`) retire les espaces aux extrémités, normalise en NFC, borne à 80 caractères et
  254 octets UTF-8, et refuse les caractères de contrôle, les marques et contrôles
  bidirectionnels (U+061C, U+200E, U+200F, U+202A à U+202E, U+2066 à U+2069), les caractères
  invisibles (U+200B, U+2060 à U+2064, U+FEFF, étiquettes U+E0000 à U+E007F), les séparateurs de
  ligne et de paragraphe (U+2028, U+2029) et les moitiés isolées de paires de substitution. Un
  titre « retourné » par U+202E ne peut donc pas être créé depuis Lueur. Ces caractères sont écrits
  en échappements dans le source, jamais en littéral (« Trojan Source »). Le liant sans chasse
  (U+200D) reste permis pour les émojis composés ; les drapeaux de subdivision, écrits avec des
  étiquettes, sont refusés. Le serveur, qui ne voit pas le titre, ne valide que la forme des
  copies (Zod : UUID v7, 304 et 64 octets, révision entière, 30 copies au plus, destinataires
  distincts). Un client modifié pouvant contourner la validation, le titre est toujours affiché
  **isolé** (`<bdi>`, `unicode-bidi: isolate`) et échappé par React.
- **Règle de scellement et épinglage local des clés** (relecture de sécurité 5c-1, B1) : avant de
  sceller pour un contact, le navigateur recalcule l'état de sa vérification avec la clé de son
  coffre local, puis le confronte aux **clés épinglées sur cet appareil**
  (`features/contacts/interface/key-pins.ts` ; `localStorage`, une entrée par compte et par
  contact, identifiants et clés publiques seulement) :
  - vérification valide : clés épinglées « vérifiées », scellement permis ;
  - contact jamais vu, sans vérification : clés épinglées « non vérifiées » (confiance à la
    première utilisation), scellement permis, contact signalé à côté de son pseudo avec un lien
    vers la vérification ;
  - vérification qui ne vaut plus pour les clés actuelles, vérification disparue pour un contact
    épinglé « vérifié », ou clés changées pour un contact épinglé « non vérifié » : état « clé
    changée », scellement **refusé** (ajout impossible, renommage bloqué) jusqu'à une nouvelle
    vérification en personne ;
  - clés illisibles : refus.

  Le même état s'affiche sur `/contacts`. Le serveur ne peut pas imposer cette règle : elle est
  appliquée par le navigateur et testée. Elle lève la limite « effacement par le serveur » de
  la vérification des contacts (voir [Contacts et invitations](#contacts-et-invitations)).

- **Plancher de révision local** (ADR 0016, D5) : la plus haute révision vue de chaque titre est
  retenue dans `localStorage`, par compte et par calendrier (des entiers, aucun secret), et une
  copie plus ancienne est refusée. Le plancher ne monte qu'après une ouverture réussie (signature
  vérifiée) ou un renommage réussi depuis cet appareil : une révision forgée par le serveur ne peut
  pas bloquer les titres. Toute copie refusée (révision ancienne, signature fausse, copie d'un
  autre calendrier) s'affiche « Titre illisible », sans détail. Si le stockage est interdit, le
  plancher n'est gardé qu'en mémoire, jusqu'au rechargement de la page. Le destinataire a le même
  plancher depuis l'étape 7a. Limites (plancher propre à chaque navigateur, remis à zéro avec les
  données du site) : voir
  [Limites assumées](#limites-assumées).
- **Traces locales** (relecture de sécurité 5c-1, N5) : épingles et révisions révèlent
  l'identifiant du compte et de ses contacts ; de 7a à l'ADR 0038, les cases découvertes
  (`lueur:item-seen:v1`, plus écrites depuis : l'état « vu » est en base) disaient en plus
  lesquelles avaient été vues. La déconnexion avec l'option « appareil partagé » les efface
  (anciennes entrées comprises) avec le coffre ; si l'effacement échoue, la déconnexion n'a pas
  lieu et un message le signale. Sans l'option, elles restent, comme le coffre : elles sont la
  mémoire qui protège l'appareil.
- **Actions serveur** : identité et session tirées du JWT vérifié (jamais du corps), étape MFA
  exigée, Zod, puis compteur **par IP** `calendar_change` (1 000 écritures par 24 h, verrou d'1 h
  doublé, plafond 24 h) consommé **avant** chaque appel d'une fonction d'écriture ; les plafonds
  par compte (50 calendriers, 30 destinataires) restent tenus par la base. Lectures sous le JWT
  de l'utilisateur et la RLS ; écritures par les fonctions `service_role` de 5b. Pages réservées
  à une session liée à un appareil vérifié ; un identifiant mal formé et un calendrier absent,
  supprimé ou d'un autre compte donnent la même page 404 (pas d'IDOR ni d'énumération).
- **Liste fermée des erreurs** : les codes de la base deviennent `invalid_input` (22023),
  `forbidden` (42501), `not_found` (P0002), `stale` (40001 : recharger la page) et
  `limit_reached` (23514) ; s'y ajoutent `throttled`, `unavailable` (toute autre erreur, compteur
  ou base injoignable), `not_signed_in` et `mfa_required`. Le navigateur affiche un message neutre
  par motif (`Object.hasOwn` : un motif inattendu donne le message générique). Aucun détail de la
  base n'atteint le client ni un journal : seul l'événement technique anonyme
  `calendar_store_unavailable` est signalé (règle 5).

**Envoi des photos depuis le web** (5c-2, en place ; section « Photos » de
`/calendriers/[identifiant]`, [ADR 0017](docs/adr/0017-envoi-des-photos-web.md)) :

- **Préparation sans EXIF, dans le navigateur, avant tout chiffrement**
  (`features/calendars/interface/components/image-processing.ts`) : 25 Mio au plus ; format
  **réel** reconnu aux premiers octets (`detectImageFormat`, `@lueur/core` : JPEG, PNG, HEIC ;
  l'extension et le type annoncé ne comptent pas, un AVIF est refusé) ; décodage par le navigateur,
  orientation appliquée ; redessin dans un canevas (2 048 px au plus, miniature de 480 px) puis
  ré-encodage en JPEG. Le canevas ne contient que des pixels : localisation, appareil et date de
  l'original ne partent jamais. Aucune donnée n'est envoyée avant le chiffrement.
- **Retouches avant chiffrement** ([ADR 0033](docs/adr/0033-photo-plein-ecran-et-editeur.md)) :
  recadrage, rotation et filtre se font sur l'appareil ; le serveur n'en voit que le résultat
  chiffré. Les retouches sont revalidées par `photoEditsSchema` dans `preparePhoto` (règle 13 :
  refus typé si hors bornes). Le ré-encodage JPEG sans métadonnées a lieu **toujours**, retouches
  ou non. L'aperçu de l'éditeur et les vignettes « Avant l'envoi » passent par les mêmes contrôles
  de taille et de format réel que l'envoi, avant tout décodage. Rien ne part avant « Envoyer »
  (vérifié en e2e : aucune requête autre que GET). Un échec de dessin est capté
  (`drawEditedInto`) et ne montre aucun détail technique (règle 5).
- **Plein écran du destinataire** (ADR 0033, D1) : il réutilise l'URL `blob:` déjà déchiffrée par
  la visionneuse, sans nouvelle requête ni nouvelle URL signée. La transformation du zoom est posée
  en CSSOM (`element.style`), et non par un attribut `style` du HTML : la CSP de production, qui
  interdit les styles en ligne, n'a pas été assouplie.
- **Limite connue, préexistante** : sur `/calendriers`, la sonde JIT de Zod 4 (`Function("")`
  dans un `try`) déclenche un rapport CSP `script-src` eval, sans effet (bloquée, avec repli).
  Piste : `z.config({ jitless: true })` (suivi de l'ADR 0033).
- **Scellement dans le navigateur** (`sealItem`, `features/calendars/interface/item-sealing.ts`) :
  clé de contenu enveloppée pour le propriétaire et **tous** les destinataires actuels (la base
  exige l'ensemble exact), signature de chaque accès ; refusé si un destinataire est à l'état
  « clé changée » ou a des clés illisibles (même règle que les titres). Clés privées relues du
  coffre pour l'opération puis effacées ; photo préparée effacée même si le chiffrement échoue
  (relecture 5c-2, N5). Identifiant UUID v7 tiré avec l'aléa de libsodium. Date d'ouverture saisie
  à la minute, signée sous la forme `AAAA-MM-JJTHH:MM:SS` (2020 à 2100), affichée sans conversion
  de fuseau.
- **Envoi en trois temps** : création de l'item `pending` (action serveur), dépôt des deux
  fichiers chiffrés par la route de notre origine, confirmation (action serveur, la base vérifie
  présence et taille). Une coupure réseau ou un refus laisse l'item « envoi inachevé » ; le
  propriétaire peut le retirer.
- **Route d'envoi** `PUT /api/item-media/{item}/{révision}/{photo|thumbnail}`
  (`app/api/item-media/[itemId]/[revision]/[part]/route.ts`), et non des URL d'envoi signées
  remises au navigateur : le navigateur ne parle jamais à Supabase (CSP `connect-src 'self'`) et
  une URL signée n'est jamais transmise (règle 11). Contrôles, dans l'ordre :
  - **origine** (`server/http/same-origin.ts`) : `Origin` obligatoire et égal à l'hôte de la
    requête, `Sec-Fetch-Site` à `same-origin` s'il est présent ; sinon 403. Une route n'a pas la
    protection CSRF native des actions serveur ;
  - corps `application/octet-stream` exigé (400 sinon) ;
  - session vérifiée et étape MFA (401), segments du chemin revalidés par Zod (400), compteur
    par IP `calendar_change` (429) ;
  - **compteur par compte** `media_upload` (étape 8a, ADR 0022, D4 ; relecture 5c-2, N2), réservé
    de façon atomique **après** celui de l'IP (une IP verrouillée ne consomme pas le budget du
    compte) et **avant** toute lecture du corps : 800 dépôts par 24 h, refus compris (300 photos
    et leurs miniatures, plus 200 de marge pour les reprises ; relecture 8a, N3), puis verrou de
    24 h (429). Le sujet est l'empreinte à clé du compte, jamais son identifiant en clair ; un
    compteur qui ne répond pas donne 503 (refus fermé) ;
  - item lu **sous RLS** : du compte, dans un calendrier non supprimé (relecture 5c-2, N6), en
    `pending`, à **cette** révision ; tout autre cas donne le même 400, sans distinction ;
  - **place d'envoi** (`server/security/upload-slots.ts`, relecture 5c-2, N2) prise **avant** de
    lire le corps : 2 envois simultanés par compte et un budget en octets (64 Mio par compte,
    160 Mio par processus, depuis les vidéos, ADR 0037), 429 sinon ; rendue à la fin, même en
    cas d'erreur ;
  - corps lu dans un seul tampon, jamais au-delà de la taille annoncée à la création, dans un
    délai borné (20 s plus 1 s par 256 Kio, 400 sinon), et refusé s'il n'a pas **exactement**
    cette taille ;
  - écriture avec le client `service_role` et **`upsert: false`** : un fichier existant n'est
    jamais remplacé (409 ; relecture 5b, N6, test e2e à l'appui). Le navigateur traite 409 comme
    « déjà en place » après une reprise : la confirmation revérifie la taille et le destinataire
    l'empreinte signée.

  Réponses sans corps ni détail, `Cache-Control: no-store` ; seuls les événements techniques
  anonymes `item_store_unavailable` et `media_upload_failed` sont signalés. La route est exclue
  du proxy (qui ne garde que les 10 premiers Mo d'un corps et tronquerait une photo ou une
  vidéo) ; elle lit elle-même la session.

- **Purge après confirmation** : après `mark_item_uploaded`, et seulement si l'item est encore à
  la révision confirmée, les fichiers des révisions **strictement plus anciennes** sont supprimés
  (révisions lues dans le bucket) ; une révision plus récente, confirmée depuis un autre onglet,
  n'est jamais touchée (relecture 5c-2, N1). Après un retrait, tous les fichiers de l'item. Purges
  exécutées après la réponse (`after()`), sans jamais lever ; un échec est signalé par
  `media_purge_failed` et rattrapé par le nettoyage horaire des fichiers orphelins (voir
  [Hygiène des données](#hygiène-des-données-et-maintenance-planifiée-étape-8a)).
- **Accès d'un destinataire ajouté** (`extendItemGrant`, `packages/crypto`, règle 6) : la clé de
  contenu existante est enveloppée pour lui, sans rechiffrer la photo. Avant d'ouvrir la clé, le
  propriétaire vérifie **sa propre signature** sur les champs de l'item et sur son propre accès,
  puis que l'item est celui attendu (item, calendrier, expéditeur) et que la révision n'est pas
  plus ancienne que le plancher de l'appareil : un serveur malveillant ne peut lui faire
  envelopper ni une clé substituée, ni signer des champs falsifiés (autre date, autres
  empreintes). Seuls les items prêts sont partagés ; un item refusé à la vérification n'est pas
  partagé et l'utilisateur en est averti. Le dépôt (`public.add_item_keys`) laisse en place une
  clé déjà déposée : « Partager les photos » reprend un partage échoué.
- **Plancher de révision des items** : comme pour les titres, la plus haute révision vue de
  chaque item est retenue dans `localStorage` (`lueur:item-revision:v1:<compte>:<item>`), relevée
  après un envoi confirmé ou un accès vérifié. **Item retiré** : le plancher est posé à la plus
  grande révision possible en base (2^31 − 1) ; un serveur qui resservirait l'item ne pourrait
  plus le faire repartager depuis cet appareil (relecture 5c-2, N3). Effacé avec l'option
  « appareil partagé ».
- **Erreurs** : la liste fermée des calendriers, plus `frozen` (case déjà ouverte : ni
  remplacement ni retrait) et `incomplete` (envoi inachevé). L'aperçu des photos envoyées existe
  depuis l'étape 7a (voir [Vue destinataire](#vue-destinataire-et-ouverture-des-photos-étape-7a)).

**Accès aux items par `can_access_item` seulement** :

- `private.can_access_item(compte, item)` est la **seule** règle d'accès au contenu d'un item
  (clés enveloppées, empreintes, révision) : item confirmé, calendrier non supprimé, et compte
  expéditeur, ou destinataire **actuel** qui possède sa clé et pour qui l'heure du serveur atteint
  l'instant `reveal_local` lu dans son fuseau **effectif** (règle des 24 h). Jamais l'heure de
  l'appareil. Des instants sont comparés, et non des heures murales : aux changements d'heure,
  une case s'ouvre une seule fois et ne se referme jamais (heure répétée : seconde occurrence ;
  heure inexistante : décalage d'avant le changement) ;
- elle n'est exécutable par aucun client (elle dirait si un autre compte a ouvert une case, donc
  son fuseau) : la RLS de `items` et `item_keys` passe par une variante limitée au compte de la
  requête, et l'Edge Function de révélation (étape 6) l'atteint par
  `public.authorize_item_delivery`, réservée à `service_role` ;
- toute lecture exige une session liée à un appareil **actif et vérifié** ; un destinataire ne lit
  que sa propre ligne de destinataire et ses propres clés (les destinataires ne se voient pas
  entre eux) ; avant l'ouverture, il ne voit d'une case que son identifiant, sa date et
  « fermée » (`calendar_item_slots`), jamais son type (photo ou vidéo, NULL tant que la case est
  fermée depuis l'ADR 0037), les empreintes, les tailles ni la révision ;
- un destinataire retiré, ou dont le lien de contact est retiré, perd **immédiatement** l'accès,
  y compris aux photos déjà ouvertes : ses clés sont supprimées, et la règle exige un destinataire
  actuel. Une écriture concurrente ne peut pas lui laisser une clé (verrou des liens de contact,
  relecture 5b, N4) ;
- un destinataire est forcément un **contact** du propriétaire (clé étrangère composite en base).

**Écritures par le serveur seulement** : aucun droit d'écriture pour les rôles de l'API sur les
calendriers, destinataires, items et clés ; dix fonctions `SECURITY DEFINER` réservées à
`service_role`, appelées par les actions serveur, reçoivent le compte et la session tirés du JWT
vérifié et exigent un appareil vérifié. Un objet d'un autre compte, inexistant ou supprimé donne la
même réponse (pas d'IDOR ni d'énumération). Plafonds : 50 calendriers actifs par compte, 30
destinataires par calendrier, 200 items par calendrier, 300 items créés ou remplacés par 24 h et
par compte ; journal des créations, renommages, suppressions, ajouts et retraits.

**Stockage** :

- bucket `item-media` **privé**, **sans aucune politique** sur `storage.objects` pour `anon` et
  `authenticated` : seul le serveur y accède (écriture par la route d'envoi avec le client
  `service_role` depuis 5c-2 ; lecture par une URL signée de 60 s délivrée par l'Edge Function de
  révélation depuis l'étape 6) ; taille maximale d'un fichier égale
  à l'enveloppe chiffrée maximale (25 Mio + 41 octets ; 50 Mio + 41 octets depuis les vidéos,
  ADR 0037, la base imposant 25 Mio + 41 à une photo et à toute miniature), type
  `application/octet-stream` seul ;
- chemins déterministes sans nom lisible (`{calendar_id}/{item_id}/{revision}/photo` et
  `/thumbnail`) ; une nouvelle révision n'écrase jamais l'ancien fichier, et un fichier déposé
  n'est jamais réécrit (`upsert: false`, 5c-2) ;
- **envoi en deux temps** : l'item est créé `pending` avec ses empreintes, ses tailles et toutes
  ses clés, invisible des destinataires ; il ne passe `ready` qu'après la vérification, en base,
  que les deux fichiers existent avec les tailles annoncées. Les empreintes sont vérifiées par le
  destinataire avant déchiffrement (ADR 0007), pas par le serveur.

**Gel des photos** : remplacer ou retirer une photo est refusé dès que sa case est ouverte pour au
moins un destinataire actuel, par la fonction d'écriture **et** par un trigger (défense en
profondeur, tous rôles). Le gel est évalué à l'heure réelle (`clock_timestamp()`) : une écriture
qui attendait un verrou pendant que la date passait est refusée (relecture 5b, N2). Il ne dépend
pas des clés, pour qu'on ne puisse pas le contourner en supprimant d'abord les clés. Depuis
l'étape 6, il est **définitif** dès la première livraison à un destinataire (voir ci-dessous).

### Révélation et livraison des fichiers (étape 6)

En place à l'étape 6 ; décisions : [ADR 0018](docs/adr/0018-revelation-et-urls-signees.md) ;
parcours : [ARCHITECTURE.md](ARCHITECTURE.md#révélation-des-fichiers-chiffrés-étape-6).

- **Règle 3, un seul guichet** : un fichier chiffré n'est livré que par l'Edge Function
  `reveal-item`, après décision en base (`public.authorize_item_delivery`, `service_role`
  seulement), qui applique `private.can_access_item` : item prêt, calendrier non supprimé,
  expéditeur ou destinataire actuel avec sa clé, et heure **du serveur** au moins égale à
  l'instant `reveal_local` lu dans son fuseau **effectif**. L'URL signée vaut **60 s** et ne vise
  que l'objet de la révision actuelle. Le web passe par sa route `GET /api/item-reveal/…` ;
  l'accès du futur client mobile sera décidé à l'étape mobile (ADR 0052, Conséquences).
- **Fonction réservée au serveur du site** (ADR 0052, relecture du lot C, N1) : chaque appel doit
  porter l'en-tête `X-Lueur-Reveal-Secret`, égal à `LUEUR_REVEAL_CALLER_SECRET` (au moins 32
  caractères, partagé entre le serveur Next.js et la fonction, jamais envoyé au navigateur). La
  fonction le compare **avant tout autre traitement**, en temps constant (`matchesSharedSecret`
  de `@lueur/crypto/shared-secret` : HMAC-SHA-256 à clé éphémère et `crypto.subtle.verify`,
  vendorisé dans la fonction comme zod) : sans le bon secret, réponse 403 sans corps, sans
  vérifier le jeton ni appeler la base (aucun compteur consommé), rien de journalisé. Variable
  absente ou trop courte : la fonction ne démarre pas (échec fermé). Un compte qui appelle la
  fonction avec son propre jeton n'obtient donc plus de chemin signé réutilisable. **Déployé en production le 2026-12-22** : la limite N1 est fermée.
- **Aucun oracle** : item inconnu, d'un autre calendrier, pas encore ouvert, destinataire retiré
  donnent tous la même réponse (NULL en base, 404 pour la fonction et la route). Réponses sans
  corps ni détail (règle 5), `Cache-Control: no-store`, aucun en-tête CORS sur la fonction.
- **Jeton revérifié et session liée à un appareil vérifié** : la passerelle vérifie le JWT
  (`verify_jwt`) ; la fonction le revérifie auprès de Supabase Auth (`GET /auth/v1/user` : une
  session fermée ou un compte supprimé sont refusés), puis la base exige une session liée à un
  appareil actif et vérifié (403 sinon).
- **MFA exigée en base** (relecture 6, N3) : `authorize_item_delivery` exige `aal2` pour un compte
  ayant un facteur vérifié, comme la route web ; tout futur client, quelle que soit sa porte
  d'entrée, est soumis à la même règle. Ce refus ne consomme pas le compteur.
- **Règle 11, l'URL signée ne sort pas du serveur** : la fonction ne renvoie qu'un chemin relatif
  au serveur web, qui télécharge le fichier lui-même et le relaie tel quel
  (`application/octet-stream`, `Content-Disposition: attachment`, `no-store`). Ni le navigateur ni
  aucun journal de Lueur ne voient l'URL signée ni le jeton ; seuls des codes techniques fixes
  sont signalés (`reveal_function_unavailable`, `reveal_caller_secret_missing`,
  `media_download_failed`, et côté fonction
  `auth_unavailable`, `delivery_failed`, `signing_failed`). Le serveur ne voit qu'un fichier
  chiffré (règle 1).
- **Gel définitif à la première livraison** (condition N1 de l'ADR 0015) : quand l'URL est
  accordée à un destinataire, la base pose `items.first_delivered_at` (une seule fois, jamais
  effacée, trigger) et journalise `item_first_delivered`. Dès lors, la photo ne peut plus être
  remplacée ni retirée, quels que soient les destinataires actuels et leurs fuseaux. Le gel est
  posé à l'octroi de l'URL et non au téléchargement effectif : un gel un peu tôt est sans risque,
  un gel manqué ne l'est pas. Un téléchargement par l'expéditeur ne gèle rien.
  `first_delivered_at` n'est lisible par aucun client (droits `SELECT` par colonne) : ni accusé de
  lecture pour l'expéditeur, ni date de réception d'un autre destinataire.
- **Compteurs `item_download`, refus comptés** (règle 13) : 2 000 par 24 h **par compte**, tenu en
  base dans `authorize_item_delivery`, et 3 000 par 24 h **par IP**, tenu par la route web ;
  verrou de 24 h. Un refus d'accès renvoie NULL plutôt qu'une exception, pour que la transaction
  soit validée et la tentative **comptée** : c'est la borne de l'énumération des items, et la
  seule qui vaille pour le mobile, puisque la fonction appelée par le serveur web ne voit pas l'IP
  de l'utilisateur. Le compteur par compte est consommé avant le contrôle d'accès : un compte
  verrouillé reçoit la même réponse quel que soit l'item. Depuis 8c-1 (ADR 0040, D2), chaque refus
  incrémente aussi un compteur **anonyme** par tranche de 5 minutes (ni compte, ni item, ni IP),
  lu par les alertes d'exploitation (voir « Supervision et alertes »).
- **Quota de volume par compte** (lot C de la revue 8d-3, ASVS 2.4.1 et 15.2.2 ;
  [ADR 0051](docs/adr/0051-quota-de-volume.md), en place depuis le 2026-12-21) : en plus du nombre
  de fichiers, `authorize_item_delivery` borne le **volume** livré à un compte à **1 Gio par
  24 heures glissantes** (`private.download_volume_quota()`, seule définition). Chaque livraison
  accordée ajoute la taille vérifiée du fichier demandé (`items.photo_size` ou
  `items.thumbnail_size`, contrôlée contre le stockage à la confirmation de l'envoi) au compte, par
  tranches d'une heure (`private.download_volume_buckets`, aucun droit pour les rôles de l'API,
  purgée après 25 h, effacée avec le compte) ; l'aperçu de l'expéditeur compte aussi. Un compte
  déjà au quota est refusé **avant** le contrôle d'accès, quel que soit l'item (aucun oracle) ;
  une livraison qui ferait dépasser le quota est refusée sans gel ni journal. Même refus que le
  quota de fichiers (23514, 429 vide, message existant « trop de téléchargements ») : ni le
  plafond atteint, ni le reste, ni le volume ne sont dits (règle 5). Les refus d'accès n'ajoutent
  aucun octet. Ajout sous verrou consultatif propre au compte : deux livraisons simultanées ne
  peuvent pas dépasser le quota ensemble. Limites : le quota borne les **autorisations**, pas les
  octets réellement servis (N1, voir [Limites assumées](#limites-assumées)) ; plusieurs comptes
  ensemble ne sont pas bloqués, seulement signalés par l'alerte `egress`.
- **Pas de SSRF** : le serveur web ne suit jamais un hôte reçu. Le chemin signé est vérifié par
  une expression exacte (préfixe `/storage/v1/object/sign/item-media/`, segments UUID, révision,
  rôle, jeton), puis préfixé par l'adresse de Supabase de **sa** configuration. Dans la fonction,
  le chemin d'objet renvoyé par la base est revérifié avant tout appel portant la clé
  service_role (un segment `..` viserait une autre route de l'API de stockage). Tous les appels
  refusent les redirections (`redirect: 'error'`) et ont un délai maximal.
- **Taille bornée** : le téléchargement exige une taille annoncée d'au plus 25 Mio + 41 octets
  (50 Mio + 41 pour le fichier principal depuis les vidéos, ADR 0037) et coupe le flux s'il la
  dépasse.
- **Contrôle d'origine de la route** : une simple lecture peut poser le gel, d'où
  `Sec-Fetch-Site: same-origin` exigé (en-tête absent ou adresse saisie, `none` : refus), en plus des
  cookies `SameSite=Lax`.
- **Dépendances de la fonction** (relecture 6, B1 ; règle 9) : edge-runtime résout les
  spécificateurs `npm:` au démarrage, hors du lockfile pnpm, et ignore `deno.lock`, alors que la
  fonction détient la clé service_role. Elle n'importe donc **aucun paquet distant** : pas de
  `@supabase/supabase-js` (trois appels `fetch` documentés à la place), et `zod` servi depuis
  `supabase/functions/_shared/vendor/zod.js`, un seul fichier construit par Rolldown à partir de
  la copie installée par pnpm (empreinte du lockfile), caractères non ASCII échappés (« Trojan
  Source »). Des tests imposent que ce fichier soit exactement la construction de la version
  installée, que `deno.json` ne déclare que lui et qu'aucun fichier servi n'importe autre chose
  qu'un chemin relatif ou `zod`.

### Vue destinataire et ouverture des photos (étape 7a)

En place depuis l'étape 7a ; décisions : [ADR 0019](docs/adr/0019-vue-destinataire-web.md) ; parcours :
[ARCHITECTURE.md](ARCHITECTURE.md#vue-destinataire-et-ouverture-des-photos-étape-7a). Pages
`/calendriers` (section « Calendriers reçus ») et, depuis
l'[ADR 0026](docs/adr/0026-vue-recue-unifiee.md), `/recus` (vue unifiée : grille du mois, filtres,
visionneuse du jour) ; `/recus/[identifiant]` lit le calendrier puis redirige vers
`/recus?calendrier={id}`, et garde la même page 404 sans distinction.

- **Vue unifiée, rien de nouveau pour la sécurité** (ADR 0026, D3) : `/recus` fait, pour chaque
  calendrier reçu (50 au plus), exactement les lectures sous RLS décrites ci-dessous ; aucune donnée
  de plus ne part vers le navigateur. La panne d'une lecture rend toute la page indisponible
  (refus fermé). Le filtre `?calendrier=` n'est retenu que s'il désigne un calendrier de la liste
  (entrée non fiable, règle 13). Chaque photo est vérifiée avec la clé retenue du **propriétaire**
  de son calendrier et l'item attendu de sa case, jamais l'expéditeur annoncé par le serveur ; une
  clé changée bloque tous les calendriers de ce propriétaire. La grille ne télécharge rien ; la
  visionneuse suit le parcours de 7a (`SlotDoor`), et le plafond de 25 miniatures d'office est
  partagé par toute la page. La date de l'appareil ne sert qu'à l'affichage (mois initial, case
  « aujourd'hui »).

- **Aucune migration, lectures sous RLS** : la page serveur lit, sous le JWT de l'utilisateur et
  sans `service_role`, la ligne `calendar_recipients` du compte (sa copie scellée du titre), les
  cases par `public.calendar_item_slots` (date et état seulement) et, pour les seules cases déjà
  ouvertes pour lui, l'item et sa propre clé enveloppée (`items_select_recipient`,
  `item_keys_select_own`, par `can_access_item`). La RLS rend ces lignes invisibles avant la date :
  le serveur ne peut pas en envoyer trop par erreur. L'adaptateur écarte en plus tout item que
  `calendar_item_slots` ne déclare pas ouvert. Un identifiant mal formé, un calendrier absent,
  supprimé ou dont le compte n'est pas destinataire donnent la même page 404 (pas d'IDOR ni
  d'énumération). Depuis l'ADR 0038 (migration `20261214090000`), la page lit aussi, toujours
  sous le JWT, les lignes `item_views` du compte (ses seules cases vues) ; une case fermée n'est
  jamais présentée comme vue, même si une ligne existait (défense en profondeur).
- **Vérifications avant tout déchiffrement** (specs, section 4, point 7 ; règle 2) : une photo
  n'est ouverte que par `openItemMedia` (`packages/crypto`), appelée par `openMedia`
  (`features/calendars/interface/media-opening.ts`), qui vérifie dans l'ordre l'accès (bien celui
  du compte), la signature de l'expéditeur, que l'item signé est celui **de la case affichée**
  (item, calendrier de la page, et propriétaire du calendrier comme expéditeur, jamais
  l'expéditeur annoncé par le serveur), la révision (au moins égale au plancher local
  `lueur:item-revision:v1`) et l'empreinte du fichier, puis seulement déchiffre. Le titre reçu est
  ouvert de même par `openRecipientTitle` (`openCalendarTitle`). Tout refus donne « photo
  illisible » ou « titre illisible », sans dire quelle vérification a échoué (règle 5). Le
  plancher ne monte qu'après une ouverture réussie : un fichier forgé ne peut pas bloquer les
  révisions suivantes.
- **Clé de l'expéditeur contrôlée sur l'appareil** (`components/received-trust.ts`) : le serveur
  ne dit jamais « vérifié ». Le navigateur recalcule l'état du propriétaire avec la clé de son
  coffre local et le confronte aux clés épinglées (ADR 0016, D4) ; la clé publique de signature
  n'est retenue que pour un contact `verified` ou `unverified` (`canOpenFrom`). Une clé
  **`changed`** ou illisible, ou un propriétaire qui n'est plus un contact, **bloque tout** :
  aucun titre, aucune photo, aucune miniature ne s'ouvre, et la page renvoie vers la vérification
  en personne. Une clé substituée par le serveur ne permet donc pas de faire accepter une photo
  forgée. Un contact jamais vérifié reste lisible (première clé épinglée, comme à l'envoi).
- **Correction de `useContactVerification`** (relecture de sécurité 7a, N1) : le résultat du calcul
  est désormais **étiqueté par la liste de contacts** et le compte pour lesquels il a été calculé.
  Quand le serveur transmet une nouvelle liste (rafraîchissement, navigation), l'état redevient
  `loading` jusqu'au nouveau calcul. Avant, une clé substituée reçue lors d'un rafraîchissement
  pouvait être jugée, le temps d'une lecture du coffre, avec l'état calculé pour l'ancienne liste.
  La correction couvre aussi `/contacts` et l'éditeur de calendrier (5c-1).
- **Aucun préchargement** (specs, section 5) : une case fermée n'est jamais demandée au serveur ;
  une case ouverte mais pas encore vue n'est téléchargée qu'au clic sur « Ouvrir ». Une case déjà
  vue (état en base depuis l'ADR 0038) affiche sa miniature, au plus **25 miniatures chargées
  d'office par affichage de la page** (relecture 7a, N4) : au-delà, la case montre son numéro et
  la photo se charge au clic. Ce plafond évite qu'une suite de rechargements épuise vite le compteur
  quotidien `item_download` (2 000 par compte). Juste après une ouverture, la miniature n'est pas
  redemandée. Aucune heure de l'appareil n'entre dans le calcul : la date affichée est la date
  flottante signée, et l'état ouvert ou fermé vient de la base.
- **Ouverture seule d'une case déjà vue dans la visionneuse** (ADR 0042, D5 ;
  `components/slot-auto-open.ts`) : une case que la **base** dit ouverte, déjà vue, avec son item
  et une clé d'expéditeur crue, s'ouvre seule après **300 ms de présence** sur son étape
  (`AUTO_OPEN_DELAY_MS`), par **le même parcours qu'un toucher** : route de révélation (heure du
  serveur, fuseau effectif, URL signée de 60 s), vérification de la signature du propriétaire,
  déchiffrement local ; sa miniature n'est alors pas chargée. Garde-fous de la relecture de
  sécurité : une seule tentative par porte, et seulement si personne n'a encore agi sur elle (N1 :
  pas de second téléchargement juste après une ouverture manuelle) ; le délai de 300 ms évite
  qu'un balayage rapide lance une révélation par case traversée (N2). Une case fermée ou jamais
  vue n'est jamais ouverte seule ; un état « vu » incohérent sur une case future ne déclenche
  aucun appel (testé en e2e). Aucune photo voisine n'est préchargée. Un transfert déjà lancé n'est
  pas interrompu si l'on quitte l'étape : sa réponse est jetée et son URL révoquée. Ces
  téléchargements restent sous le compteur quotidien `item_download`.
- **Téléchargement borné** (`envelope-fetch.ts`) : même origine seulement (`GET
/api/item-reveal/…`, CSP `connect-src 'self'`), `cache: 'no-store'`, redirections refusées
  (`redirect: 'error'`), identifiant revalidé par Zod avant d'entrer dans le chemin, corps lu en
  flux et refusé au-delà de `MAX_MEDIA_ENVELOPE_BYTES` : `Content-Length` peut être retiré par
  Next.js et ne sert jamais de borne. `failed` ne distingue pas « pas encore ouverte », « absente »
  et une panne.
- **Cases vues en base, sans accusé de lecture pour l'expéditeur** (ADR 0038, D1, qui remplace
  l'ADR 0019, D3, sur décision de Thibaut du 2026-12-05) : `public.item_views` garde la paire
  (item, destinataire) d'une case dont la photo ou la vidéo a été affichée, **sans date**. Lecture
  par RLS de **ses seules lignes** (`viewer_id = auth.uid()`, appareil vérifié) : ni l'expéditeur,
  ni un autre destinataire, ni `anon` ne les lisent ni n'en déduisent rien (aucune politique
  « expéditeur », aucun journal, aucun effet sur le gel ni sur `first_delivered_at`). Écriture
  seulement par `public.mark_items_seen` (`service_role`, compte et session tirés du JWT vérifié),
  qui ignore en silence tout item non ouvert pour le compte (`can_access_item`) ou dont il est
  l'expéditeur ; action serveur limitée par le compteur `item_view` (par compte). **Ce que
  l'opérateur sait désormais** : qui a affiché quel item (sans date) est lisible par quiconque
  accède à la base elle-même (administrateur Lueur, sauvegardes, restauration, fuite de la base),
  en plus de la livraison que `authorize_item_delivery` connaissait déjà. Lignes effacées avec le
  compte, avec l'item, au retrait du destinataire et au remplacement du média (la case redevient
  « à voir »). Les anciennes entrées `lueur:item-seen:v1` du `localStorage` ne sont plus lues ni
  écrites ; elles restent effacées par l'option « appareil partagé » de la déconnexion. Pourquoi
  aucun cache local : la base efface volontairement des vues (média remplacé, destinataire
  retiré) ; un cache qui les réécrirait marquerait « vu » un média jamais affiché (relecture de
  sécurité ADR 0038, N5). **Moindre privilège** (N3) : les pages lisent `item_views` et
  `public.received_unseen_calendars()` sous le JWT de l'utilisateur, sans `service_role` ; le
  client `service_role` n'est créé que par l'action `markItemsSeenAction`, qui n'appelle que
  `mark_items_seen`. Entrée revalidée par Zod (`seenItemIdsSchema` : 1 à 250 identifiants sans
  doublon), protection CSRF native des actions serveur, réponse fermée (`ok` ou `error`) qui ne
  dit jamais quels identifiants ont été retenus. Compteur `item_view` : 600 par heure et par
  compte (sujet : empreinte à clé du compte), verrou de 15 min doublé jusqu'à 1 h, refus fermé si
  le compteur ne répond pas ; distinct de `calendar_change` (par IP) pour ne pas épuiser les
  autres écritures d'un foyer.
- **État des calendriers reçus pour la pastille d'onglet** (ADR 0038, D3) :
  `public.received_status()` est lue sous le JWT de l'utilisateur (appareil vérifié, sinon une
  ligne vide indiscernable d'un compte sans calendrier reçu ; `anon` refusé) par la mise en page
  puis par l'action `readReceivedStatusAction` (sans entrée, protection CSRF native, réponse
  fermée `ok` ou `error`, rien de journalisé hormis un événement technique sans donnée par échec).
  **Rien de nouveau n'est appris** : ni par le serveur (une lecture de plus, rien d'écrit, aucune
  donnée du navigateur), ni par le destinataire (compteurs et délai se déduisent de
  `calendar_item_slots`), ni par l'expéditeur. Le délai avant la prochaine ouverture compte toute
  case prête, avec ou sans clé du destinataire, pour ne rien dire de la présence de sa clé
  (relecture N1) ; ce n'est qu'un indice pour choisir quand redemander, l'ouverture reste décidée
  par `can_access_item` et l'heure du serveur (règle 3). **Aucun compteur de tentatives** : lecture
  sans écriture, comme l'affichage d'une page, bornée côté client (une par minute app visible,
  plus le retour dans l'app, la prochaine ouverture et une case vue). Limite connue : voir
  « Limites assumées » (N2, ADR 0039).
- **URL `blob:` et mémoire** (`components/media-loader.ts`) : l'image déchiffrée n'est affichée
  que par une URL `blob:` (déjà permise par la CSP), jamais écrite ailleurs (ni disque, ni cache,
  ni serveur). La copie de travail est effacée après la création de la `Blob` (relecture 7a, N3).
  L'URL est **révoquée** à la fermeture, au remplacement par une autre image et au départ de la
  page ; une image arrivée après le départ de la page est révoquée aussitôt (relecture 7a, N2).
  **Dans la visionneuse du jour** (ADR 0042, D6 ; `received-month/media-cache.ts`), les photos et
  vidéos déchiffrées pendant une ouverture restent en mémoire pour revenir sur l'une d'elles sans
  la retélécharger : mémoire **bornée à 8 médias** (`MAX_CACHED_MEDIA`, ordre du dernier
  affichage), l'URL la plus ancienne étant révoquée à l'éviction, l'URL remplacée au remplacement,
  et **toutes** à la fermeture de la visionneuse (démontage). N'y entrent que des URL `blob:`
  locales de médias déjà révélés, vérifiés et déchiffrés ; jamais d'URL signée, rien n'est
  journalisé. Exposition comparable à l'affichage d'une seule photo (même origine, même session),
  mais plus longue : jusqu'à 8 photos déchiffrées restent lisibles par la page tant que la
  visionneuse est ouverte. Avant le Polaroid, l'image est décodée (`media-decode.ts`) par une
  image de travail qui lâche l'URL aussitôt après (relecture, N5).
- **Aperçu de l'expéditeur** (`components/owner-preview.tsx`) : même route, même fonction
  d'ouverture, avec l'accès de l'expéditeur (`ownerGrant`) et sa propre clé de signature lue dans
  son coffre. La photo n'est chargée qu'au clic. L'Edge Function ne pose aucun gel pour
  l'expéditeur (ADR 0018, D1) : l'aperçu ne fige rien.
- **Grille du propriétaire** (ADR 0026, D5 ; `owner-month/use-owner-thumbnails.ts`) : depuis la
  grille du mois, les **miniatures** de ses propres photos sont chargées d'office, au plus 25 par
  affichage (les autres à l'ouverture du jour), par le même parcours que l'aperçu (sa propre
  signature, `ownerGrant`, expéditeur attendu = compte de la session) ; elles ne figent rien. L'état
  « figée » affiché vient de `calendar_item_slots` (`is_open`), jamais de `first_delivered_at` :
  c'est un confort d'affichage, la base refuse seule un remplacement ou un retrait (55000).
- **5 photos par jour et par calendrier, imposé en base** (ADR 0026, D4 ; migration
  `20261208090000_items_per_day.sql`) : `create_item` compte les items du même jour de
  `reveal_local`, envois en attente compris, sous le verrou du calendrier (deux envois simultanés ne
  peuvent pas dépasser 5), et refuse la 6e par 23514 avec le HINT stable `lueur_day_full`. Le
  serveur web n'en tire que l'issue fermée `day_full` ; ni le message ni le HINT ne partent vers le
  navigateur ni dans les journaux (règle 5). Le contrôle du navigateur n'est qu'un confort.
- **Animation sans dépendance** : CSS seulement (aucune bibliothèque ajoutée), mouvement réduit à
  un fondu avec `prefers-reduced-motion`.

### Notifications du jour de révélation (étape 7b-1)

En cours à l'étape 7b-1 ; décisions : [ADR 0020](docs/adr/0020-notifications-email.md) ;
parcours :
[ARCHITECTURE.md](ARCHITECTURE.md#notifications-du-jour-de-révélation-étape-7b-1). La section
7 bis des specs exige d'assumer et de documenter les métadonnées : c'est l'objet de cette section
(relecture de sécurité 7b-1, N6).

**Route interne du planificateur** (`POST /api/internal/notifications/dispatch`, D1) :

- **Surface d'attaque** : la seule route de Lueur sans session ni cookie. Elle est publique (le
  déclencheur cron de l'hébergeur l'appelle depuis l'extérieur), sans limite de débit : son
  **seul contrôle est le secret** `LUEUR_NOTIFICATION_DISPATCH_SECRET`, présenté en
  `Authorization: Bearer`. Un appel autorisé ne peut que déclencher un passage d'envoi, que la
  base rend inoffensif s'il est répété (au plus un email par destinataire et par jour local ;
  depuis 8b-1, au plus un email d'invitation par invité et par 24 h, réservé en base) ; il
  ne lit aucune donnée et la réponse ne contient que des compteurs (`{ sent, failed }`), jamais
  une adresse ni un identifiant (règle 5). Depuis 8a, le **même secret** protège aussi la route
  de maintenance (`POST /api/internal/maintenance`, voir
  [Hygiène des données](#hygiène-des-données-et-maintenance-planifiée-étape-8a)) : le contrôle
  décrit ici est commun aux deux routes (`server/http/internal-route.ts`).
- **Forme imposée** (relecture 7b-1, N3) : base64url de 43 à 512 caractères, soit 256 bits au
  moins s'il est tiré au hasard (`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`). Toute
  autre valeur fait refuser la configuration au démarrage, sans que le message cite la valeur.
  La variable est facultative : absente, la route est **désactivée**.
- **Comparaison** : à temps constant, par `@lueur/crypto/server` (`matchesBearerSecret`, règle 2) :
  les deux valeurs sont réduites par BLAKE2b-256, puis comparées par `timingSafeEqual` ; ni la
  longueur du secret ni le nombre de caractères justes ne se mesurent. Le secret n'est jamais
  journalisé ni stocké en base (raison du rejet de pg_cron et pg_net).
- **Refus identiques et signalés** : variable absente, en-tête absent ou mal formé, autre schéma
  que `Bearer`, secret faux ou autre méthode que POST donnent le même 404 vide (statut, corps,
  en-têtes `no-store` et `nosniff`). Chaque refus d'un secret est signalé par le code technique
  anonyme `internal_route_refused` (relecture 7b-1, N5), sans l'en-tête, la valeur présentée ni
  l'adresse : une rafale de ces codes signale une force brute.
- **Limite assumée (relecture 7b-1, N4)** : ce 404 vide diffère du 404 HTML d'une adresse
  inconnue, et une route désactivée répond sans calculer d'empreinte. L'existence de la route se
  devine donc ; le secret, lui, ne fuit pas.
- **Rotation** : un seul secret est accepté à la fois, et la configuration n'est lue qu'au
  démarrage du serveur. Pour en changer (fuite supposée, départ d'une personne qui y avait accès ;
  au moins une fois par an, et aussitôt en cas de doute ou de départ d'une personne qui y avait accès) : générer une nouvelle valeur, la poser dans l'hébergeur puis redémarrer le
  site, et mettre à jour dans la foulée **les deux déclencheurs cron** (notifications toutes les
  10 minutes, maintenance toutes les heures, depuis 8a). Entre les deux, les appels sont
  refusés (codes `internal_route_refused` attendus) : au pire un passage est manqué (notification
  du jour perdue, purges reportées au passage suivant), jamais un email doublé. Un secret de test
  (e2e) n'est jamais réutilisé hors de la pile locale.
- **À confirmer avant l'étape 9** (ADR 0020, D1, question 1) : que le déclencheur cron de
  Scaleway sait envoyer l'en-tête `Authorization`. Sinon, revoir le mode de transmission du
  secret sans jamais affaiblir la comparaison.

**Décision en base et réservation** (D2) :

- `public.claim_due_notifications` (`service_role` seulement) décide seule qui notifier, avec
  `private.can_access_item` (heure du serveur, fuseau effectif du destinataire) : une case doit
  être **déjà ouverte** pour lui. Le planificateur ne peut donc rien annoncer avant la date, et un
  appel en avance n'enverrait rien. Compte supprimé ou banni, adresse non confirmée, option
  coupée : jamais notifié. L'expéditeur n'est jamais notifié de ses propres cases. Depuis
  l'[ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md) (D2), un compte qui a au moins un
  abonnement web push n'est pas réservé sur le canal email : l'email est un secours (voir les
  limites assumées).
- **Au plus une fois** : l'envoi est réservé dans la même transaction, avant l'email. Une panne
  SMTP fait perdre une notification, jamais en envoyer deux (un envoi répété serait du
  harcèlement). Deux appels simultanés ne notifient pas deux fois (clé primaire et verrou
  consultatif par canal).
- **`private.notification_claims`** : une ligne par compte, **jour local** et canal (plus la date
  de la réservation), sans calendrier, item, nombre de cases ni adresse. Hors du schéma exposé,
  aucun droit pour les rôles de l'API (pas même `service_role`), RLS activée ; écrite et purgée
  par la seule fonction. **Conservée 7 jours** (purge à chaque passage), effacée avec le compte
  (cascade). La base n'y apprend rien de plus que ce qu'elle sait déjà (une case s'est ouverte
  pour ce compte ce jour-là). Les sauvegardes de la base peuvent garder ces lignes plus
  longtemps, selon leur propre durée de conservation.
- L'adresse email, seule donnée nominative renvoyée, est lue par la base dans Supabase Auth et ne
  passe que par le serveur web, jamais journalisée.

**Contenu de l'email** (D3, règle 10) : sujet et texte fixes, choisis dans la liste fermée du
mailer (« Lueur : une case s'est ouverte » ; « Une case de l'un de vos calendriers vient de
s'ouvrir. »), sans titre, expéditeur, nombre de cases ni date. **Aucun lien ni aucune ressource
distante** (ni pixel de suivi) ; la seule image est l'icône du site, jointe au message (`cid:`,
ADR 0041, D2) : ouvrir l'email ne contacte aucun serveur, **aucun accusé de lecture n'est
possible**, ni pour Lueur ni pour l'expéditeur. Sans lien, il ne peut pas servir de modèle
d'hameçonnage crédible ; le pied de page rappelle que Lueur ne demande jamais de secret par email.

**Préférence** (D4) : `profiles.notify_by_email`, vrai par défaut, lisible par son seul
titulaire, écrite uniquement par `public.set_notification_preferences` (`service_role`), appelée
par l'action serveur de `/reglages/notifications` : session et étape MFA, Zod des deux côtés
(règle 13), compteur `notification_settings` par IP (50 par 24 h) **avant** l'écriture, puis
session liée à un appareil vérifié exigée par la base (42501 sinon). Le compte et la session
viennent du JWT vérifié, jamais du formulaire.

### Notifications web push (étape 7b-2)

En cours à l'étape 7b-2 ; décisions : [ADR 0021](docs/adr/0021-notifications-web-push.md) ;
parcours : [ARCHITECTURE.md](ARCHITECTURE.md#notifications-web-push-étape-7b-2) ; table et
fonctions : [DATA_MODEL.md](docs/DATA_MODEL.md). Même réservation « au plus une fois » que
l'email, sur le canal `push` (voir la section précédente).

**Exception à la règle 2 : signature VAPID par `node:crypto`** (D1, **validée par Thibaut le
2026-11-30**) :

- **Pourquoi** : le Web Push (RFC 8030) exige que le serveur s'authentifie auprès du service de
  push par VAPID (RFC 8292), un jeton JWT signé ECDSA P-256 (ES256). libsodium ne fournit pas
  P-256.
- **Portée exacte** : le seul fichier `packages/crypto/src/server/vapid.ts`, point d'entrée
  `@lueur/crypto/server` (serveur Node, jamais importé par le navigateur ni par le mobile) ; trois
  usages seulement : tirer une paire de clés (`generateVapidKeys`), vérifier au démarrage que la
  clé privée correspond à la clé publique, et signer le jeton d'un envoi (`createVapidSigner`).
  Implémentation standard de Node (OpenSSL) : aucune primitive maison, aucune dépendance ajoutée
  (la bibliothèque `web-push` a été écartée), et la cryptographie reste dans `packages/crypto`.
- **Hors de la portée** : aucun chiffrement de contenu (RFC 8291 : ECDH P-256, HKDF, AES-GCM n'est
  pas implémenté), aucune autre donnée signée. Toute extension exigerait un nouvel ADR.
- **Enjeu** : la clé VAPID ne protège aucune donnée d'utilisateur. Elle prouve seulement au
  service de push que l'envoi vient de Lueur. Volée, elle permettrait d'envoyer des notifications
  **vides** aux abonnés dont on connaît l'adresse (le texte affiché reste celui du service worker),
  sans rien lire.

**Aucun contenu** (D2, règle 10) : le serveur envoie un push **vide** (`Content-Length: 0`) ; il
n'y a donc rien à chiffrer et rien qui puisse fuiter vers le service de push. Le service worker
(`/sw.js`, script de notre origine, sans dépendance ni cache ; écouteur `fetch` limité aux
navigations depuis l'ADR 0029, voir ci-dessous) ne lit jamais
`event.data` et affiche un texte fixe : « Une case de l'un de vos calendriers s'est ouverte
aujourd'hui. », sans titre, expéditeur, nombre ni date ; un contenu reçu malgré tout ne serait pas
affiché (vérifié en e2e avec un contenu piège). Un clic ouvre les calendriers reçus (`/recus`
depuis l'ADR 0030, `/calendriers` auparavant), adresse construite sur notre origine, jamais lue
dans la notification. Les clés `p256dh` et `auth` de l'abonnement, inutiles sans contenu, ne
quittent pas le navigateur.

**Pastille de l'icône** ([ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md), D1) : à
chaque push, le service worker pose une pastille **sans chiffre** sur l'icône de l'application
installée (`setAppBadge()` sans argument) : le nombre de cases ouvertes serait une information sur
le contenu des calendriers (règle 10). Elle est retirée au clic sur la notification et à
l'ouverture de `/recus`. Elle ne dit rien de plus que la notification elle-même.

**Application installée** ([ADR 0028](docs/adr/0028-interface-app-mobile.md), D6) : le manifeste
(`/manifest.webmanifest`, public, sans aucune donnée de compte) ne sert qu'à l'installation sur
l'écran d'accueil. La CSP autorisait déjà `manifest-src 'self'` ; elle n'est pas modifiée.

**Service worker de navigation et page hors ligne**
([ADR 0029](docs/adr/0029-service-worker-installation-hors-ligne.md)) : `/sw.js` reste le seul
service worker, mais il est enregistré sur toutes les pages dès le chargement (sans aucune
permission : les notifications restent soumises au clic « Activer ») et a un écouteur `fetch`,
exigé par Chrome pour proposer l'installation en un geste.

- **Navigations seulement** : les requêtes `mode === 'navigate'` sont transmises telles quelles au
  réseau (préchargement de navigation) ; la réponse est rendue sans être lue, modifiée ni gardée.
  Toutes les autres requêtes (actions serveur, photos chiffrées, URL signées, scripts, API
  Supabase) ne passent pas par lui.
- **Aucun cache** : ni `caches`, ni IndexedDB, ni journal ; aucune page ni donnée déchiffrée n'est
  gardée sur l'appareil. Vérifié en e2e (`caches.keys()` vide) et par un test qui interdit
  `caches`, `importScripts` et toute adresse externe dans `sw.js`.
- **Page hors ligne** : en cas d'échec réseau (pas de réponse), page fixe écrite dans `sw.js`, sans
  donnée du compte ni script, en 503 avec ses propres en-têtes (CSP `default-src 'none'` sans
  `script-src`, `Cache-Control: no-store`, `nosniff`, `Referrer-Policy: no-referrer`). Une erreur
  du serveur (404, 500…) reste rendue telle quelle.
- **Limite assumée** : un service worker reste actif sur chaque appareil qui a visité le site ;
  toute modification de `sw.js` passe par la relecture de sécurité. Les e2e bloquent les service
  workers par défaut pour que l'interception de Playwright voie toutes les requêtes ; les tests
  des notifications et du hors ligne les autorisent explicitement.

**SSRF et liste fermée** (D3) : l'adresse d'un abonnement est une URL fournie par le navigateur, à
laquelle le serveur envoie une requête. Elle doit être en `https`, sans port ni identifiants, sur
un service de push connu : `fcm.googleapis.com`, `updates.push.services.mozilla.com`,
`web.push.apple.com` et `*.push.apple.com`, `*.notify.windows.com`
(`packages/core/src/notifications/schemas.ts`, expression ancrée : l'hôte doit être suivi de la
fin ou d'un `/`). Elle est vérifiée dans le navigateur, par l'action serveur avant tout compteur et
toute écriture, par le domaine SQL `private.push_endpoint` (défense en profondeur), puis **de
nouveau à chaque envoi** (`push-sender.ts`). L'envoi refuse les redirections (`redirect: 'error'`)
et s'arrête après 10 s ; la réponse n'est pas lue. Seule exception : `LUEUR_PUSH_TEST_ORIGIN`, qui
n'accepte que `http://127.0.0.1[:port]` et ne peut donc joindre que la machine elle-même. Les e2e
tournant sur un build de production, elle n'est pas liée à `NODE_ENV` : elle ne doit **jamais**
être posée sur l'hébergeur. Ajouter un service de push exige de modifier la liste de
`@lueur/core` et le domaine SQL ensemble.

**Abonnements** (D3, D4) : `private.push_subscriptions` ne garde que le compte, l'adresse et deux
dates, au plus 10 par compte ; aucun droit pour les rôles de l'API, lue et écrite par des fonctions
réservées à `service_role`. L'enregistrement et la suppression passent par une action serveur :
session et étape MFA, Zod, liste fermée, compteur `notification_settings` par IP (50 par 24 h),
puis session liée à un appareil vérifié exigée par la base. Le compte et la session viennent du
JWT vérifié. Rien n'est demandé au navigateur sans un clic sur « Activer sur cet appareil ».
L'adresse d'abonnement est un secret porteur et un identifiant d'appareil : jamais journalisée,
jamais renvoyée au navigateur par le serveur, jamais dans un message d'erreur.

**Configuration** (D5) : `LUEUR_VAPID_PUBLIC_KEY`, `LUEUR_VAPID_PRIVATE_KEY` et
`LUEUR_VAPID_SUBJECT`, ensemble ou aucune. La forme est vérifiée au démarrage, l'appariement à la
création de l'émetteur ; des clés invalides désactivent le push seul et émettent
`server_configuration_invalid`, sans aucune valeur. La clé privée n'est jamais journalisée ; la
clé publique n'est pas un secret (elle est donnée à chaque navigateur).

**Rotation des clés VAPID** : chaque abonnement est lié à la clé publique avec laquelle le
navigateur s'est abonné. Changer de paire **invalide tous les abonnements** : les services de push
refusent les envois signés par la nouvelle clé, et chaque personne doit réactiver les
notifications sur chacun de ses appareils. Pas de rotation périodique, donc ; rotation **seulement
en cas de compromission** supposée de la clé privée (fuite, départ d'une personne qui y avait
accès). Procédure : générer une nouvelle paire (voir le [README](README.md#notifications-web-push-étape-7b-2)),
remplacer les trois variables dans l'hébergeur et redémarrer le site. Les envois vers les anciens
abonnements échouent ensuite ; ceux pour lesquels le service répond 404 ou 410 sont oubliés, les
autres restent en base jusque-là. Une clé de test (e2e) est tirée à chaque lancement et n'est
jamais réutilisée.

### Réactions sur une photo reçue (ADR 0036)

Un destinataire peut laisser un emoji et un mot sur une photo déjà ouverte pour lui ; seul
l'expéditeur de la photo les lit.

- **Chiffrement** (`packages/crypto/src/item-reaction.ts`, règle 6) : contenu rempli à 2 048
  octets fixes (le serveur n'apprend pas la longueur du mot), scellé deux fois
  (`crypto_box_seal`) : pour l'expéditeur, et pour l'auteur, qui relit sa réaction sur ses autres
  appareils. Jamais avec la clé de l'item, partagée par tous les destinataires.
- **Signature de l'auteur** (Ed25519) sur l'item, la révision de la photo, l'expéditeur,
  l'auteur, la révision de la réaction et les empreintes des deux scellés : le serveur ne peut ni
  fabriquer une réaction, ni la déplacer sur une autre photo ou une photo remplacée. La clé de
  l'auteur vient des contacts vérifiés (contrôle local `canOpenFrom`), jamais du serveur.
- **Retrait signé** (« tombe », relecture B1) : la ligne garde sa révision et une signature de
  retrait (domaine distinct), sans scellé ; la révision ne redescend jamais. Chaque navigateur
  retient la plus haute révision vue dans `localStorage`, sous la clé `item@itemRevision/author` :
  une réaction plus ancienne, ou retirée depuis, est refusée. La révision de la photo fait partie
  de la clé : après un remplacement, les réactions de la nouvelle photo repartent à 1 sans être
  refusées par l'ancien plancher.
- **Base** : RLS en lecture seule (l'auteur lit les siennes, l'expéditeur celles de ses items,
  un destinataire jamais celles des autres) ; écritures par deux fonctions `service_role`
  (appareil vérifié, `can_access_item`, révision suivante exacte, tailles exactes, codes d'erreur
  sans distinction d'existence) ; débit limité par le compteur `calendar_change`. Les réactions
  et les tombes sont **supprimées physiquement** quand la photo est remplacée (trigger
  `remove_reactions_on_replace`) ou quand le destinataire est retiré du calendrier (trigger
  `remove_item_keys`), et disparaissent en cascade avec l'item ou le compte.
- **Pas de notification** en V1 ; une future notification sera sans contenu (règle 10).

### Vidéos courtes (ADR 0037)

- **Format** (règle 6) : même enveloppe XChaCha20-Poly1305 v1 en un bloc que les photos ; le
  fichier principal est lié au rôle `video` dans les données associées, et le type de média est
  signé : le serveur ne peut faire passer une vidéo pour une photo, ni l'inverse. Plafonds :
  50 Mio en clair pour une vidéo, 25 Mio pour une photo et toute miniature, vérifiés au
  chiffrement et, selon le type signé, au déchiffrement.
- **Métadonnées neutralisées sur l'appareil** (`packages/core/src/media/video-format.ts`), sans
  réencodage : MP4/MOV reconnus par leur signature, 30 s au plus ; liste blanche de boîtes (tout
  le reste renommé `free` à taille égale et mis à zéro), pistes vidéo et son seules (GPS, code
  temporel, texte neutralisés et leurs échantillons effacés de `mdat`), dates et nom des `hdlr`
  mis à zéro, références `dref` réduites au fichier même, vidéos fragmentées refusées.
- **Base** : enveloppes de 26 214 441 octets au plus pour une photo et toute miniature,
  52 428 841 pour une vidéo (CHECK `items_media_sizes_check`, domaine `media_envelope_size`,
  limite du compartiment `item-media`) ; type modifiable seulement par un remplacement signé
  (`replace_item_media`) ; `calendar_item_slots` renvoie un type NULL pour une case fermée, pour
  tout appelant (relecture vidéos, N4) : la nature du contenu ne fuit pas avant `reveal_local`.
- **Mémoire de la route d'envoi** : corps lu dans un seul tampon de la taille annoncée, budget de
  160 Mio de corps réservés par processus (64 Mio et 2 envois par compte), 429 au-delà ; lecture
  du corps bornée à 20 s plus 1 s par 256 Kio, soit 220 s pour 50 Mio (sinon 400, place rendue) ;
  travail de préparation borné par la taille du fichier, toutes pistes confondues. Limite de corps
  de Caddy : 55 Mo.
- **Interface** : préparation dans un Web Worker (rien ne quitte l'appareil avant le chiffrement,
  la page ne se fige pas) ; miniature tirée de la vidéo nettoyée et ré-encodée en JPEG ; lecture
  par `<video>` natif depuis une URL `blob:` révoquée (CSP `media-src 'self' blob:` ; la page ne
  peut pas relire cette URL par `fetch`, `connect-src 'self'`) ; lecteur ou image choisi d'après
  le type signé ; aucun lecteur tiers ; lecteur sans son au départ, `playsinline`, sans
  téléchargement proposé (`controlsList="nodownload"` : confort, pas une protection, le
  destinataire peut toujours enregistrer ce qu'il voit) ; type réel reconnu à la signature à
  l'envoi, le sélecteur ne proposant MP4 et MOV que par confort ; pas de retouche, donc aucun
  réencodage d'une vidéo. Préparation bornée à 30 s dans le Worker et 15 s par étape
  de lecture de la miniature ; la vidéo en clair est effacée après un échec. Limite assumée, comme
  pour les photos : une `Blob` (lecture, miniature) ne peut pas être effacée, seulement révoquée
  puis rendue au ramasse-miettes, jusqu'à 50 Mio pour une vidéo.
- **Limites assumées** : les métadonnées internes au flux vidéo (SEI H.264/HEVC) ne sont pas
  réécrites ; les descriptions d'échantillons (`stsd`) sont gardées telles quelles (indice faible
  sur le modèle d'appareil, ni lieu ni date) ; une vidéo se télécharge en entier avant de jouer ;
  une vidéo HEVC ne se lit que sur les navigateurs qui décodent ce format.

## Hygiène des données et maintenance planifiée (étape 8a)

Décisions : [ADR 0022](docs/adr/0022-hygiene-des-donnees.md) ; fonctions et purges :
[DATA_MODEL.md](docs/DATA_MODEL.md#hygiène-des-données-étape-8a) ; parcours :
[ARCHITECTURE.md](ARCHITECTURE.md#hygiène-des-données-étape-8a).

**Route interne de maintenance** (`POST /api/internal/maintenance`, D1) : appelée **une fois par
heure** par le déclencheur cron de l'hébergeur (OpenTofu, étape 9). Même contrôle que la route
des notifications (`server/http/internal-route.ts`) : `Authorization: Bearer` avec le secret
`LUEUR_NOTIFICATION_DISPATCH_SECRET`, comparé à temps constant ; variable absente, secret absent
ou faux, toute autre méthode que POST : le même 404 vide, chaque refus de secret signalé par
`internal_route_refused`. Aucune session, aucun compteur de débit : un appel autorisé ne peut que
lancer un passage, que la base rend inoffensif s'il est répété (verrou consultatif, purges
idempotentes). Réponse : des compteurs seulement (`{ rows, files, failed, alerts }`, `alerts`
depuis 8c-1), jamais un nom de fichier ni un identifiant (règle 5) ; 503 si la base ne répond pas.
Après les purges, la route contrôle aussi les signaux de sécurité (voir « Supervision et
alertes »).

**Purges de lignes** (D2, `public.run_maintenance_purges`, `service_role` seulement), dans
l'ordre : journal de sécurité de plus d'un an, compteurs de tentatives oubliables, pseudos gelés
échus, invitations de contact closes ou expirées et délais de réinvitation échus, puis :

- **calendriers supprimés depuis plus de 24 h** : la ligne disparaît (cascade : destinataires,
  items, clés), 50 par passage. La suppression logique fermait déjà tout accès ; les 24 h laissent
  une marge à une tâche en cours. **Aucune restauration** n'existe, ni avant ni après la purge ;
- **items en attente depuis plus de 24 h** (`updated_at`, pour qu'un remplacement en cours d'un
  item ancien ne soit pas supprimé) : envoi abandonné, la ligne disparaît (cascade : clés), 1 000
  par passage ;
- puis, depuis 8c-1 et l'ADR 0047, les tranches de compteurs de signaux de plus de 7 jours et les
  transferts entre appareils expirés ou relevés ;
- **sessions Supabase Auth échues** (ADR 0050), **isolées** : voir
  [Durée des sessions](#durée-des-sessions-adr-0050) ;
- **tranches de volume livré** sorties de la fenêtre de 24 h du quota (ADR 0051), en dernier :
  rien n'est gardé plus de 25 heures.

Un verrou consultatif empêche deux passages simultanés (le second ne fait rien).

**Nettoyage des fichiers orphelins** (D3) : **la base désigne, l'API de stockage supprime**.
`public.list_orphan_media` (`service_role`, lecture seule) désigne, par lots de 500 au plus, les
objets du bucket `item-media` créés depuis **plus d'une heure** (marge pour un dépôt en cours) dont
le nom n'est ni la photo ni la miniature de la **révision actuelle** d'un **item existant** : la
révision actuelle n'est donc jamais désignée. Le serveur revalide chaque nom (forme, aucun `..`,
jamais de chemin hors du bucket) puis le supprime par l'API de stockage (client `service_role`),
seule à effacer aussi le fichier sur le disque. Rien n'est supprimé sans avoir été désigné ; un
échec laisse le fichier au passage suivant. Au plus 10 lots (5 000 fichiers) et environ 4 minutes
par passage. Ce nettoyage rattrape les purges manquées (`media_purge_failed`), les fichiers des
items et calendriers purgés et ceux des révisions remplacées.

**Durées qui en découlent** (à citer dans la politique de confidentialité, étape 9) : un
calendrier supprimé disparaît de la base **sous 25 heures**, et ses fichiers chiffrés dans
**l'heure suivante** (plus longtemps en cas d'échec répété du stockage). Les **sauvegardes** de la
base peuvent en garder des copies (chiffrées de bout en bout pour les photos et les titres) au-delà :
**37 jours environ** pour celles de la bêta ([ADR 0055](docs/adr/0055-sauvegardes-chiffrees-beta.md)). Les destinataires perdent
définitivement les photos d'un calendrier supprimé, même déjà vues (voir « Suppression d'un
calendrier » dans les limites assumées).

**Codes techniques** (anonymes, sans nom ni identifiant) : `maintenance_store_unavailable` (les
purges ou la désignation des orphelins n'ont pas répondu) et `media_cleanup_failed` (le stockage
a refusé ou n'a pas supprimé tous les fichiers d'un lot ; un seul signalement par passage). Le
nombre de fichiers comptés supprimés est celui que renvoie le stockage, borné à celui demandé
(relecture 8a, N5).

## Supervision et alertes (étape 8c-1)

Décisions : [ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md) ; fonctions et tables :
[DATA_MODEL.md](docs/DATA_MODEL.md#signaux-de-sécurité-et-alertes-étape-8c-1) ; parcours :
[ARCHITECTURE.md](ARCHITECTURE.md#alertes-sur-comportements-anormaux-étape-8c-1).

**Ce qui est surveillé** (specs § 7 : pics de téléchargements, d'échecs de connexion, de refus
d'accès avant date). À chaque passage de la maintenance horaire, après les purges, le serveur lit
`public.read_security_signals()` (`service_role` seulement) : **une ligne de nombres**, sur la
dernière heure sauf le volume livré (24 h glissantes, ADR 0051), jamais un compte, une adresse ou
une empreinte (D1) :

- échecs et blocages de connexion (journal de sécurité, `sign_in_failed`, `sign_in_throttled`) et
  compteurs de connexion verrouillés ;
- comptes à 1 000 téléchargements ou plus dans leur fenêtre de 24 h (moitié du plafond), actifs
  dans l'heure, et compteurs de téléchargement verrouillés ;
- refus de livraison (`authorize_item_delivery` renvoie NULL : case pas encore ouverte, autre
  compte, item inconnu), comptés **anonymement** par tranche de 5 minutes, tranches purgées après
  7 jours (D2). Tous les refus sont comptés, pas seulement « avant la date » : les distinguer
  exigerait une seconde règle d'accès à côté de `can_access_item`, et l'interface ne demande
  jamais le fichier d'une case fermée ;
- depuis le lot C ([ADR 0051](docs/adr/0051-quota-de-volume.md), D2), sur les **24 dernières
  heures** (fenêtre du quota de volume, 24 à 25 h) : le volume total livré à tous les comptes
  (`delivered_bytes_24h`) et le plus gros volume livré à un seul compte
  (`max_account_delivered_bytes_24h`), en octets, sans jamais dire quel compte. C'est un
  indicateur d'anomalie, pas un compteur de facturation : il compte les autorisations, pas les
  réponses de l'API ni les URL signées réutilisées (N1).

**Seuils** (D3, dans le code : `features/maintenance/application/security-alerts.ts`, testés) :

| Catégorie        | Déclenchée si, sur la dernière heure (24 h pour `egress`)                             |
| ---------------- | ------------------------------------------------------------------------------------- |
| `sign_in`        | au moins 50 échecs, ou 20 blocages, ou 5 compteurs de connexion verrouillés           |
| `downloads`      | au moins 1 compte à 1 000 téléchargements, ou 1 compteur de téléchargement verrouillé |
| `access_refused` | au moins 20 refus de livraison                                                        |
| `egress`         | au moins 1 Gio livré au total, ou 512 Mio à un seul compte (moitié de son quota)      |

Pourquoi ces seuils `egress` : le plan gratuit de Supabase Cloud permet environ 170 Mio de sortie
par jour en moyenne (5 Go par mois) ; une journée à 1 Gio annonce un dépassement du mois.

**Email sans donnée** (D4, règles 5 et 10) : un email groupé part à l'adresse d'exploitation
`LUEUR_OPS_ALERT_EMAIL` (jamais celle d'un utilisateur), par le même transport SMTP que les emails
de sécurité (TLS exigé, certificat vérifié). Texte brut, sans HTML ni lien : la catégorie, les
nombres et la fenêtre, ni compte, ni email, ni IP, ni empreinte. L'enquête se fait ensuite dans le
journal de sécurité (procédure d'incident, 8c-2). Variable absente : aucun email, seul le journal
technique signale les catégories déclenchées.

**Plafond de 6 h et dépassement fort** : une catégorie déclenchée est **réservée en base**
(`public.claim_security_alerts`) avant l'envoi : au plus un email par catégorie toutes les 6 h,
même si deux passages se chevauchent. Une catégorie réservée dont l'email échoue attend 6 h
(trace `security_alert_mail_failed`) plutôt que de risquer un envoi par passage pendant une panne
SMTP. Exception (relecture 8c-1, N3) : une catégorie dont un signal atteint **5 fois son seuil**
part même dans le délai de 6 h, au plus une fois par heure, pour qu'un attaquant ne puisse pas
occuper le créneau avec quelques refus avant de lancer la vraie attaque. Pour `egress`, les seuils
forts sont fixés à la main (relecture de sécurité du lot C, N2 ;
`STRONG_OVERSHOOT_THRESHOLDS`) : **2 Gio** au total ou **1 Gio** pour un compte (un compte au
quota). « 5 fois le seuil » serait inatteignable pour un compte (borné à 1 Gio) et trop tardif au
total (5 Gio, toute la sortie du mois).

**Journal technique** (codes anonymes) : `security_alert_sign_in`, `security_alert_downloads`,
`security_alert_access_refused`, `security_alert_egress` pour chaque catégorie déclenchée, qu'un email parte ou non ;
`security_signals_unavailable` si la lecture ou la réservation échoue ; `security_alert_mail_failed`
si l'email échoue. Le contrôle des alertes ne lève jamais et ne change pas la réponse de la
maintenance ; il a lieu même si les purges ont échoué. La réponse de la route ne donne que le
nombre d'emails envoyés (`alerts`, 0 ou 1).

**Hors alertes** : les autres codes du journal technique (`media_cleanup_failed`,
`maintenance_store_unavailable`, etc.) ne sont lus que dans les logs de l'hébergeur. Pas de
Sentry ni d'autre service de supervision tiers pour l'instant (décision de Thibaut du
2026-12-07).

## Durée des sessions (ADR 0050)

En place depuis le 2026-12-21 (lot B de la revue 8d-3, ASVS 7.1.1, 7.3.1 et 7.3.2). Décisions et
raisons : [ADR 0050](docs/adr/0050-duree-des-sessions.md) ; fonctions :
[DATA_MODEL.md](docs/DATA_MODEL.md#durée-de-vie-des-sessions-adr-0050-migration-20261221100000).

**Deux durées** : une session Supabase Auth meurt après **30 jours sans renouvellement** du jeton
(inactivité) et, quoi qu'il arrive, **90 jours après son ouverture**. Avant, le refresh token
tournant la renouvelait indéfiniment : une session ouverte sur un appareil perdu, vendu ou
partagé restait valable tant que personne ne la révoquait. Écart assumé avec NIST 800-63B (AAL2 :
30 minutes et 12 heures) : les photos sont protégées par le chiffrement de bout en bout et
l'appareil vérifié, pas par la session seule, et les opérations sensibles exigent déjà une
authentification de moins de 10 minutes (ADR 0010, 0012, 0049).

**Imposées en base, pas dans GoTrue** : le réglage `sessions` de GoTrue est une option payante de
Supabase Cloud, et aucune fonctionnalité propre au cloud n'est admise (CLAUDE.md) ; la règle tient
de la même façon sur l'instance auto-hébergée. Un critère unique, `private.session_expires_at`
(durées écrites une seule fois, en heures pour ne pas dépendre du fuseau de la connexion), sert à
deux mécanismes complémentaires :

- **contrôle d'accès** : `private.current_session_is_active_device()` (RLS de toutes les données
  sensibles) et `private.session_has_verified_device()` (actions serveur, dont la livraison des
  fichiers par `authorize_item_delivery`) refusent une session échue, à la seconde près, même
  sans purge. Changement d'une fonction utilisée par la RLS : signalé dans la PR (règle 6) ;
- **purge horaire** : `private.purge_expired_sessions()`, appelée par la route de maintenance,
  supprime de `auth.sessions` les sessions échues (1 000 par passage). Elle seule empêche GoTrue
  de renouveler la session : sans elle, un renouvellement remettrait `refreshed_at` à l'heure
  courante et « ressusciterait » une session inactive. La cascade de GoTrue supprime ses refresh
  tokens ; l'appareil lié est détaché (comme après une déconnexion), et une reconnexion crée un
  nouvel appareil, revérifié par le coffre local.

**Marge de deux heures** : la purge supprime une session deux heures avant que le contrôle
d'accès ne la refuse, pour que GoTrue la refuse d'abord (renvoi propre vers `/connexion` au lieu
d'une erreur) et qu'un passage manqué ou retardé de la tâche ne laisse pas une session inactive
être ressuscitée. Durées effectives : entre 30 jours moins deux heures et 30 jours d'inactivité,
entre 90 jours moins deux heures et 90 jours au plus.

**Purge isolée** : un échec de la purge des sessions (droit manquant, interblocage avec un
renouvellement de GoTrue) ne défait que ses propres suppressions ; les autres purges de la tâche
sont conservées, le compteur `expired_sessions` revient NULL et la route de maintenance signale
la panne (`maintenance_store_unavailable`, 503). Aucun détail d'erreur n'est journalisé ni
renvoyé (règle 5), et aucun événement d'audit n'est écrit par session purgée : une expiration
n'est pas un événement de sécurité.

**Effet visible** : au premier chargement de page qui suit la purge, la garde constate que la
session a disparu et renvoie vers la connexion ; le journal technique note un avertissement
`auth_provider_error` (`session_not_found`), comme après une déconnexion à distance, qui
n'indique pas une panne de GoTrue. Sur un poste partagé, la déconnexion « appareil partagé »
reste le bon geste : un onglet resté ouvert garde la session vivante (voir les limites assumées).

**Tests** : pgTAP `055_session_lifetime` (critère, frontières, replis de dates, marge, purge,
isolement de son échec) et `056_session_lifetime_actions` (livraison et actions serveur refusées
pour une session échue, maintenance), e2e `session-lifetime.spec.ts` (purge par la route de
maintenance puis renvoi vers la connexion et revérification de l'appareil).

## Comptes, appareils et journal de sécurité

Règles imposées en base (RLS, droits par colonne, triggers, fonctions `SECURITY DEFINER`) et
testées en pgTAP ; schéma en place (étape 3a), parcours de l'application livrés aux étapes 3b à
3d. Décisions et raisons : [ADR 0008](docs/adr/0008-schema-comptes-cles-appareils.md) ; détail
des tables : [DATA_MODEL.md](docs/DATA_MODEL.md).

**Appareil actif = appareil vérifié** (en place) :

- l'accès aux données passe obligatoirement par une session Supabase Auth liée à un appareil
  (`public.devices`), enregistré par la session elle-même et lié à elle à vie ; une session sans
  appareil n'accède à rien ; une reconnexion crée un nouvel appareil, journalisé ;
- un appareil n'est **vérifié** qu'après avoir signé un défi du serveur avec la clé de signature
  active du compte (vérification par l'action serveur avec `packages/crypto`, puis
  `public.mark_device_verified`, réservée au serveur ; parcours web en place depuis 3c-1, voir
  [Clés et appareils sur le web](#clés-et-appareils-sur-le-web)) ; un client ne peut ni poser
  ni effacer cette vérification ;
- sans appareil actif **et** vérifié, une session ne lit ni n'écrit aucune donnée sensible
  (sauvegarde des clés, appareils, publication de clés, profil) : un mot de passe volé ne suffit
  pas, faute de la phrase de récupération ou d'un appareil déjà vérifié. Seule exception bornée :
  l'amorçage de l'inscription (premier jeu de clés dans l'heure qui suit la confirmation de
  l'email) ;
- **révocation immédiate** : révoquer un appareil supprime sa session et ses refresh tokens ; il
  perd l'accès aux données sensibles dès la requête suivante, même si son jeton d'accès (15 min)
  n'a pas expiré.

**Fraîcheur de l'authentification** (en place) : révoquer **un autre** appareil exige un
appareil courant vérifié et une authentification de **premier facteur** de moins de 10 minutes
(mot de passe, code ou lien email, OAuth, SSO ; un code TOTP ne compte pas), et en plus `aal2`
si le compte a la MFA. Une session volée, même ancienne et en `aal2`, ne peut donc pas déconnecter
les appareils légitimes. Révoquer son propre appareil reste toujours possible. Le refus ne dit
pas ce qui manque. Depuis 3d, le premier facteur récent peut aussi venir d'une **preuve de
réauthentification** de moins de 10 minutes attachée à la session du JWT (voir
[Gestion des appareils connectés](#gestion-des-appareils-connectés)) ; `aal2` reste exigé dans
les deux cas.

**Remise de la sauvegarde chiffrée** (en place en base depuis 3a ; action serveur et email au
titulaire en place depuis 3c-2) : un nouvel appareil, non vérifié, ne lit pas la sauvegarde par
l'API ; elle lui est remise **uniquement par l'action serveur** (`public.deliver_key_backup`,
réservée au serveur), limitée à 20 remises par 24 h et par IP (action serveur) et à 5 par 24 h et
par compte (base), journalisée, et annoncée par email au titulaire dès que la base l'accepte,
avant que la sauvegarde parte vers le navigateur. La sauvegarde
reste inutilisable sans la phrase de récupération (132 bits).

**Journal de sécurité** (`audit.audit_log`, en place) :

- **ajout seul** : modification, suppression et vidage refusés par trigger, y compris au
  propriétaire de la table, sauf la purge des lignes de plus d'un an ;
- **date imposée** : `created_at` est toujours l'heure du serveur, quel que soit l'auteur ; une
  ligne ne peut être ni antidatée (pour être purgée aussitôt) ni postdatée (pour échapper à la
  purge) ;
- aucun rôle de l'API ne le lit ni ne l'écrit directement ; aucune donnée sensible ni texte
  libre : identifiants, nature de l'événement et empreinte à clé de l'adresse IP ;
- **conservé 1 an, y compris après la suppression du compte** (intérêt légitime : enquête après
  un incident). À mentionner dans la politique de confidentialité et dans l'export des données
  (prévu) ;
- **limites de l'immuabilité** : elle protège contre l'API et les erreurs de code, pas contre le
  propriétaire de la base, qui peut retirer les triggers, ni contre le retour arrière de la
  migration, qui supprime le journal. **Prévu pour la bêta** (écrit et testé, pas encore déployé) :
  copie chiffrée toutes les 15 minutes, complète chaque jour, dans un bucket verrouillé 90 jours, et
  comparaison qui fait ressortir un événement effacé ou modifié après sa copie (limites :
  [ADR 0056](docs/adr/0056-copie-verrouillee-du-journal.md)). De même, journaux de l'instance envoyés
  chaque minute à Cockpit avec un jeton qui ne peut ni les lire ni les effacer, et alerte si
  l'instance se tait ([ADR 0057](docs/adr/0057-surveillance-cockpit.md)) ;
- purges planifiées du journal, des compteurs de tentatives et des pseudos gelés : exécutées
  chaque heure par la route de maintenance depuis l'étape 8a (voir
  [Hygiène des données](#hygiène-des-données-et-maintenance-planifiée-étape-8a)).

**Limites de débit** (en place en base, appelées par les actions serveur depuis 3b-1) :
verrouillage progressif par identifiant haché et par IP hachée, comptés que le compte existe ou
non (aucune énumération) ; au plus 20 appareils actifs et 10 nouveaux appareils par 24 h et par
compte (depuis 8b-2, une session prouvée par email échappe à la limite des 24 h et peut aller
jusqu'à 25 actifs, ADR 0024, D2) ; une demande de changement de fuseau par heure ; 5 changements de pseudo par 24 h, avec
gel de 30 jours de l'ancien pseudo (y compris pour un compte supprimé) ; publication des clés,
défis de vérification des appareils et reprise d'une inscription abandonnée comptés par
`device_verification` (3c-1, 3c-2) ; remises de la sauvegarde comptées par `key_backup_delivery`
(par IP dans l'action serveur, par compte en base, 3c-2 ; budget commun à la phrase, à la passkey
et, depuis l'ADR 0047, à la relève d'un transfert entre appareils) ; ouvertures et jonctions d'un
transfert entre appareils par QR code comptées par `device_transfer` (10 par heure et par compte
en base ; 30 par heure et par IP dans l'action serveur, ADR 0047) ; interrogations, dépôts et
annulations d'un transfert comptés par `device_transfer_poll` (600 par heure et par IP dans
l'action serveur, aucun compteur par compte, ADR 0047) ; réauthentifications des réglages des
appareils comptées sur `sign_in` et, si MFA, `mfa_verify`, comme une connexion (3d) ;
téléchargements des fichiers chiffrés comptés par `item_download`, refus compris (par compte en
base, par IP dans la route web, étape 6), et bornés en volume depuis l'ADR 0051 (1 Gio par compte
sur 24 h glissantes, livraisons accordées seulement, en base) ; changements des préférences de notification comptés
par `notification_settings` (par IP dans l'action serveur, 50 par 24 h, étape 7b-1), comme, depuis
7b-2, l'activation et la désactivation des notifications push d'un appareil ; dépôts de fichiers
chiffrés comptés par `media_upload` (par compte, 800 par 24 h, après le compteur par IP
`calendar_change`, étape 8a). Les deux routes internes du planificateur (notifications et
maintenance) n'ont pas de compteur : seule l'entropie de leur secret commun les protège (voir
[Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1)).

**Réglages de Supabase Auth à ne pas changer** (`supabase/config.jsonc`, commentés « Lueur ») :
`double_confirm_changes` reste activé et l'authentification par téléphone (`sms.enabled`) reste
désactivée. La réinitialisation d'une inscription abandonnée accepte une connexion par email
récente comme preuve : sans double confirmation, une session volée pourrait basculer le compte
vers sa propre boîte ; avec le téléphone, un code SMS (« otp » pour GoTrue, comme le code email)
vaudrait preuve par email. Depuis 3b-2 : seul le facteur MFA TOTP est activé (téléphone et
WebAuthn désactivés, l'étape MFA du site ne gérant que le TOTP), les codes de secours natifs
restent désactivés et les quatre alertes natives sont activées. **À reprendre à l'identique sur
Supabase Cloud** (étape 9).

## Limites assumées

- **Métadonnées visibles par le serveur** : qui envoie à qui, combien de photos, leurs dates de
  révélation, leur taille approximative et les horaires de connexion. Pour les calendriers
  (étape 5b) : le propriétaire et la liste des destinataires de chaque calendrier, le nombre de
  cases et leurs dates de révélation (`reveal_local`), le type de média, la taille exacte des deux
  fichiers chiffrés de chaque photo, l'état de l'envoi, le nombre de renommages (révision du
  titre) et de remplacements (révision de l'item), et les dates de création et de suppression.
  Le titre, lui, a une taille fixe : sa longueur n'est pas connue.
- **Fuseau d'un destinataire déductible par le propriétaire** (relecture 5b, N3) : le propriétaire
  voit quelles cases sont ouvertes, puisqu'il doit savoir lesquelles sont figées. Avec un seul
  destinataire, l'instant où une case passe « ouverte » trahit son décalage horaire. Le fuseau
  lui-même n'est jamais lu par un autre compte. Métadonnée assumée.
- **Rejeu d'un ancien titre de calendrier** (relecture de sécurité 5c-1, N6) : comme pour les
  items, il n'est refusé que si l'appareil a déjà vu une révision plus récente du titre. Depuis
  5c-1, ce plancher est retenu dans le `localStorage` du navigateur, par compte et par calendrier ;
  il est donc propre à chaque navigateur (un appareil neuf part de 1), remis à zéro quand les
  données du site sont effacées ou que l'option « appareil partagé » est cochée à la déconnexion,
  et gardé en mémoire seulement si le stockage est interdit. Dans ces cas, le serveur peut
  resservir un ancien titre, toujours correctement signé par le propriétaire. Depuis 7a, les
  destinataires ont le même mécanisme, avec les mêmes limites.
- **Métadonnées des réactions** (relecture de sécurité des réactions, N3) : le serveur ne lit ni
  l'emoji ni le mot, mais il voit qui a réagi, à quelle photo, quand, combien de fois la réaction
  a changé, et qu'elle a été retirée (tombe). Il peut aussi retenir la dernière version (ne rien
  montrer de récent) ; il ne peut pas en servir une plus ancienne à un navigateur qui a vu la
  suivante. Comme pour les titres, ce plancher est propre à chaque navigateur. Un destinataire
  retiré puis invité de nouveau repart en révision 1 sous la même clé de mémoire : un navigateur
  qui avait vu une révision plus haute refuse sa nouvelle réaction (échec fermé) jusqu'à ce
  qu'elle dépasse le plancher, et un navigateur qui n'avait pas vu la suite peut se voir resservir
  une réaction authentique antérieure au retrait (ADR 0036, Conséquences ; accepté pour la bêta).
- **Suppression d'un calendrier** (relecture 5b, N7, voulu) : le propriétaire peut toujours
  supprimer un calendrier entier, y compris les photos déjà vues par ses destinataires (droit à
  l'effacement, specs 8 bis). Le gel protège une photo contre sa **modification**, pas le
  calendrier contre sa suppression. Depuis 8a, la suppression est suivie d'une purge définitive
  (ligne sous 25 h, fichiers dans l'heure suivante), sans aucune restauration possible.
- **Gel non monotone avant la première livraison** (relecture 5b, N1, levée à l'étape 6 pour les
  photos livrées) : « ouverte » s'évalue sur les destinataires **actuels** et leur fuseau
  **effectif**. Depuis l'étape 6, une photo livrée au moins une fois reste figée pour de bon
  (`first_delivered_at`). Une photo dont la case s'est ouverte mais qui n'a été livrée à personne
  redevient modifiable si le seul destinataire pour qui elle était ouverte est retiré, ou s'il
  passe à un fuseau plus à l'ouest (après 24 h ; la case se referme alors aussi pour lui) : sans
  enjeu, puisque personne ne l'a reçue.
- **Accusé de lecture indirect** (relecture 6, N1 ; ADR 0018) : conséquence du gel définitif, si
  le seul destinataire d'une photo ouverte est retiré ou si son fuseau recule, la case reste
  figée s'il l'a reçue et redevient modifiable sinon. L'expéditeur peut donc déduire qu'une
  livraison a eu lieu. Accepté : indissociable de la règle « une photo vue ne change plus », le
  retrait est destructif (clés supprimées), et l'information se limite à « reçue au moins une
  fois ». `first_delivered_at` elle-même n'est lisible par aucun client.
- **Jeton de l'URL signée dans les journaux de la passerelle** (relecture 6, N2) : le
  téléchargement par le serveur web traverse la passerelle de Supabase, dont les journaux d'accès
  peuvent garder la requête complète (`?token=…`). Le code de Lueur ne journalise jamais l'URL
  (règle 11) ; le jeton vit 60 s et ne donne qu'un fichier chiffré, lisible de toute façon par
  l'opérateur du stockage. **À faire** à l'auto-hébergement (Scaleway, OpenTofu) : configurer la
  passerelle pour ne pas journaliser la requête des chemins `/storage/v1/object/sign/`.
- **Exceptions imprévues** (ASVS 16.3.4) : `instrumentation.ts` n'émet qu'un code fixe, mais Next.js
  écrit lui-même le message, la pile et les propriétés de l'erreur sur la sortie du serveur. Nos
  erreurs typées ne doivent donc jamais porter de donnée (règle 5).
- **Contexte des jetons** (ASVS 9.2.3) : le site et `reveal-item` exigent `iss`
  (`SUPABASE_URL` + `/auth/v1`), `aud` et `role`. Un domaine propre à Supabase changerait l'émetteur :
  `session_token_unexpected` signalerait alors que toutes les sessions sont refusées. PostgREST ne
  vérifie pas `aud` sans `jwt-aud` : à régler à l'auto-hébergement.
- **Items abandonnés et fichiers orphelins** (étape 8a, ADR 0022) : un item resté `pending` et un
  calendrier supprimé restent en base (chiffrés, inaccessibles) jusqu'à 25 h, puis leurs fichiers
  jusqu'à une heure de plus ; une purge après confirmation ou retrait qui échoue laisse ses
  fichiers jusqu'au passage horaire suivant. Les sauvegardes de la base peuvent les garder plus
  longtemps (durée fixée à l'étape 9).
- **Identifiant d'item réutilisé** (relecture 8a, N1) : l'identifiant d'un item est choisi par
  le navigateur et redevient libre après la purge d'un item abandonné ou d'un calendrier. S'il
  est réutilisé pendant qu'un passage supprime les anciens fichiers, le nouveau dépôt peut
  échouer (409) ou être effacé. Seul le propriétaire est concerné, sans gain pour un tiers ; le
  destinataire vérifie l'empreinte avant de déchiffrer. Refuser en base un UUID v7 ancien a été
  écarté : l'horloge des appareils n'est pas fiable.
- **Un seul secret pour les deux routes internes** (ADR 0022) :
  `LUEUR_NOTIFICATION_DISPATCH_SECRET` protège la route des notifications **et** celle de la
  maintenance (même appelant, même niveau de confiance). Sa fuite ouvre les deux ; sa rotation
  exige de mettre à jour les deux déclencheurs cron. Le nom, hérité de 7b-1, pourra changer avec
  la configuration OpenTofu de l'étape 9.
- **Échecs permanents du nettoyage** (ADR 0022) : plus de 500 fichiers impossibles à supprimer
  occuperaient chaque lot et bloqueraient le reste du nettoyage ; chaque passage le signale alors
  par `media_cleanup_failed`, signal à surveiller dans les logs de l'hébergeur (il ne déclenche
  pas d'alerte d'exploitation, voir « Supervision et alertes »).
- **Repartage d'un item retiré ou d'une ancienne révision depuis un autre appareil**
  (relecture 5c-2, N3) : le plancher de révision des items est propre à chaque navigateur. Un
  autre appareil, ou ce navigateur après effacement des données du site ou l'option « appareil
  partagé », ne sait pas qu'un item a été retiré ou remplacé : un serveur malveillant pourrait
  le lui resservir et le faire repartager à un destinataire ajouté. La signature vérifiée reste
  celle du propriétaire : seule une photo qu'il a lui-même envoyée peut être repartagée.
- **Date d'ouverture reprise au remplacement** (relecture 5c-2, N4) : au remplacement d'une photo,
  la date vient de la liste du serveur et est signée sans revérifier l'ancienne signature. Un
  serveur malveillant pourrait faire signer une autre date ; le verrouillage temporel repose de
  toute façon sur le serveur, et la date signée est celle affichée au propriétaire.
- **Destinataire ajouté pendant un envoi** : entre la création d'un item et sa confirmation, un
  destinataire ajouté n'a pas d'accès à cette photo ; « Partager les photos » le lui donne une
  fois l'item prêt.
- **HEIC hors Safari** : le HEIC n'est décodé que par les navigateurs qui le savent (Safari) ;
  ailleurs, l'utilisateur est invité à convertir la photo en JPEG. Aucune bibliothèque de décodage
  n'est ajoutée (poids, surface d'attaque).
- **Cases vues connues de l'opérateur** (ADR 0038, D1) : l'état « vu » est partagé entre les
  appareils du destinataire, donc en base. L'expéditeur n'en apprend rien, mais l'opérateur de
  Lueur (accès direct à la base, sauvegardes) peut reconstituer quel destinataire a affiché quel
  item, sans date. Assumé par Thibaut le 2026-12-05 en échange de pastilles identiques sur tous
  les appareils ; la livraison du fichier était déjà connue du serveur.
- **Photos déchiffrées gardées pendant la visionneuse** (ADR 0042, D6) : jusqu'à 8 URL `blob:`
  restent valides tant que la visionneuse du jour est ouverte, au lieu d'une seule. Même origine,
  même session, révoquées à l'éviction et à la fermeture ; accepté avec le plan validé par
  Thibaut le 2026-12-08, en échange de retours sans nouveau téléchargement.
- **Téléchargements d'une case déjà vue sans geste** (ADR 0042, D5) : s'arrêter 300 ms sur une
  case déjà vue la retélécharge, même si l'on ne voulait pas la revoir ; borné par le compteur
  quotidien `item_download`, et la miniature n'est plus chargée en plus.
- **Lectures authentifiées sans limite de débit propre** (ADR 0038, relecture de la PR 2, N2 ;
  ADR 0039) : les lectures (pages, `public.received_status()` interrogée en arrière-plan) n'ont
  pas de compteur ; la cadence de l'arrière-plan n'est bornée que par le client. Atténuations : la
  base n'est atteinte que par les routes du site (clé d'API jamais envoyée au navigateur, condition
  de l'ADR 0010 ; JWT illisible par le JavaScript de la page ; vrai tant que la clé anon n'est pas
  embarquée, ce que fera le client mobile),
  les délais d'exécution des rôles d'API sont fixés dans le dépôt (`anon` 3 s, `authenticated`
  8 s, migration `20261216090000`), et le coût d'une lecture est borné (environ 180 ms dans le
  pire cas alpha). Pas de limite de débit par IP en alpha, risque accepté par Thibaut le
  2026-12-06 (ADR 0039, D3) ; la limite par IP posée par HAProxy (ADR 0054, D2) est une condition
  de mise en ligne de la bêta (voir ci-dessous).
- **Photo lisible tant que la clé de l'expéditeur ne change pas** (7a) : après un changement de
  clé (`changed`), le destinataire ne peut plus rien ouvrir, y compris les photos déjà vues,
  jusqu'à une nouvelle vérification en personne. Voulu : une clé substituée ne doit faire
  accepter aucune photo.
- **Image déchiffrée en mémoire du navigateur** (7a) : tant qu'elle est affichée, l'image en
  clair vit dans une `Blob` du navigateur ; l'effacement des copies de travail ne garantit pas
  l'absence d'autres copies (voir « Effacement de la mémoire »). Lueur ne l'écrit nulle part
  ailleurs, et le fichier chiffré lui-même n'est pas gardé dans le cache HTTP (`no-store`).
- **Dépôts bornés par compte, refus compris** (relecture 5c-2, N2, levée à l'étape 8a ;
  relecture 8a, N3) : depuis 8a, les dépôts sont bornés par le compteur par IP, le compteur par
  compte `media_upload` (800 par 24 h), les places d'envoi simultanées (par processus) et les
  plafonds de la base (200 items par calendrier, 300 envois par 24 h, deux fichiers par item).
  Les dépôts refusés sont comptés (contre le sondage et la relance automatisée) : un navigateur
  qui reprend beaucoup d'envois échoués peut épuiser la marge de 200 et attendre 24 h.
- **Date de création des identifiants** : les UUID v7 révèlent leur date de création à la
  milliseconde. Ils ne servent jamais de secret ni de jeton
  ([ADR 0003](docs/adr/0003-uuid-v7-fonction-sql.md)).
- **Le verrouillage temporel repose sur le serveur**, pas sur la cryptographie : un attaquant
  disposant à la fois du stockage chiffré et de la clé privée d'un destinataire peut déchiffrer en
  avance.
- **Serveur malveillant et clés publiques** : sans comparaison des empreintes, un serveur
  malveillant pourrait substituer une clé publique. La vérification des empreintes est proposée,
  pas imposée (en place depuis 4c, signée et revérifiée par l'appareil ; voir
  [Contacts et invitations](#contacts-et-invitations), dont la limite « retour à un ancien jeu de
  clés », à lever avant toute rotation des clés). Depuis 5c-1, les clés des contacts sont
  épinglées sur chaque navigateur : une clé changée ou une vérification effacée bloque tout
  partage. Reste la première utilisation : un contact jamais vu sur ce navigateur, et non
  vérifié, est cru sur parole.
- **Perte de la phrase de récupération et de tous les appareils** : les photos sont définitivement
  perdues. C'est la contrepartie du chiffrement de bout en bout.
- **Appareil compromis** : un appareil déverrouillé ou infecté expose les photos déjà révélées.
- **Effacement de la mémoire** : les secrets sont effacés après usage (`sodium_memzero` sur le
  web, remplissage de zéros sur mobile), mais aucun moteur JavaScript ne garantit l'absence de
  copies en mémoire.
- **Binaires libsodium précompilés sur mobile** : `react-native-libsodium` livre libsodium déjà
  compilé ; la confiance repose sur ce paquet (version figée, empreinte du lockfile). À réévaluer
  avant la publication sur les stores.
- **Longueur des fichiers** : un fichier chiffré révèle la taille approximative de la photo.
- **Rejeu d'une version remplacée** : il n'est refusé que si l'appareil a déjà vu une révision
  plus récente de l'item (révision retenue localement). Un appareil neuf, ou dont les données
  locales ont été effacées, peut se voir servir une ancienne version correctement signée.
- **Phrase de récupération sans somme de contrôle** : une faute de frappe produisant un autre mot
  de la liste n'est détectée qu'à l'ouverture de la sauvegarde (échec de déchiffrement), après une
  dérivation Argon2id complète ([ADR 0007](docs/adr/0007-format-cryptographique-v1.md)).
- **Dénis de service ciblés par un tiers** (prix de l'absence d'énumération) : un tiers qui
  connaît l'email d'un compte peut en retarder la connexion, la réinitialisation du mot de passe
  et la connexion par lien magique, chacune d'au plus 1 h.
- **Limite de 10 nouveaux appareils par 24 h** : un utilisateur qui se reconnecte par mot de
  passe plus de 10 fois en 24 h, ou un tiers qui connaît son mot de passe et épuise cette limite,
  le prive des connexions par mot de passe jusqu'à 24 h. Depuis 8b-2 (ADR 0024, D2), la
  connexion par lien magique ou code email reste possible : elle échappe à cette limite (plafond
  de 25 appareils actifs). Voir aussi « Le titulaire peut se bloquer lui-même » et « Plafond de
  25 » plus bas.
- **Déconnexions globales par GoTrue** : une session volée peut, en appelant directement Supabase
  Auth, supprimer les autres sessions du compte (déconnexion globale, changement de mot de passe)
  et pousser la victime à se reconnecter jusqu'à épuiser la limite précédente ; la base ne voit
  pas ces appels et aucune alerte ne part. Le mot de passe actuel est exigé pour le changer
  depuis 3b-1 (voir l'exception ci-dessous). Sur Supabase Cloud, l'adresse de Supabase Auth est
  publique et ne peut pas être filtrée : le filtrage viendra avec le proxy de l'auto-hébergement
  (**avant l'application mobile, étape 10, et toute bêta publique**), qui bloquera depuis l'extérieur `/token`, `/factors*`, `/logout` avec une portée
  autre que `local` et `PUT /user` ; seul le serveur web les appellera. L'ADR 0024 (relecture
  8b-2, N1) ajoute à cette liste `/auth/v1/otp` (envoi d'un lien ou d'un code) et
  `/auth/v1/verify` (vérification du lien ou du code), avec le même calendrier : jusque-là,
  qui connaît la clé anon peut demander et vérifier des liens sans passer par le compteur
  `magic_link` du site ; seules s'appliquent les limites de GoTrue (un email par minute et par
  compte, 30 vérifications par 5 minutes et par IP).
- **Essais de codes directement auprès de Supabase Auth** (risque accepté pour la bêta,
  [ADR 0010](docs/adr/0010-mfa-codes-de-secours-et-alertes.md)) : nos compteurs (`sign_in`,
  `mfa_verify`) ne voient que les essais faits par le site. Qui connaît le mot de passe **et** la
  clé anon peut ouvrir une session `aal1` par `POST /auth/v1/token`, puis essayer des codes TOTP
  par `/factors/{id}/challenge` et `/verify` en changeant d'IP : seule la limite par IP de
  Supabase Auth s'applique, sans compteur par compte, ni journal, ni alerte. Un code tomberait en
  quelques jours ; la même faiblesse touche le verrou des mots de passe. Conditions de
  l'acceptation : la clé anon reste réservée au serveur web, et aucune bêta publique ni
  application mobile avant le proxy de l'auto-hébergement. La bêta privée de l'étape 9 (Supabase
  Cloud) reste couverte par cette acceptation.
- **Enrôlement d'un TOTP par une session volée** : elle peut enrôler et vérifier son propre TOTP
  auprès de Supabase Auth. L'alerte native part ; le facteur, inconnu du site, n'est jamais
  exigé et il est supprimé à la connexion suivante du titulaire, ce qui retire aussi le `aal2`
  obtenu grâce à lui. Une session volée ne peut retirer le TOTP du titulaire que si elle a obtenu
  `aal2` par son propre facteur ; l'alerte native part alors aussi.
- **Code de secours = retrait de la MFA** : un code de secours utilisé retire le TOTP du compte
  (le titulaire a perdu son application). Qui détient le mot de passe et un code de secours ouvre
  donc le compte sans MFA ; le titulaire en est averti par email et doit réactiver la MFA.
- **Code de secours perdu si l'API admin échoue** : le code est consommé avant le retrait du
  facteur ; si ce retrait échoue, le code est perdu et le titulaire réessaie avec un autre.
- **Limite par IP de Supabase Auth sur la MFA** : comme pour la connexion (voir plus bas), elle
  voit l'IP du serveur web et agit comme un **plafond global** : quelques comptes d'attaquant
  peuvent l'épuiser et rendre l'étape MFA « indisponible » pour tous. À régler à l'étape 9.
- **Emails du serveur web** : ils partent par SMTP, chiffré par TLS en production ; le contenu
  reste lisible par le fournisseur SMTP (textes fixes, sans donnée personnelle hormis l'adresse
  du destinataire). Ils ne contiennent **aucun lien** : le titulaire doit ouvrir Lueur lui-même.
  Un envoi échoué n'est pas rejoué. L'email « facteur inconnu retiré » part pendant la connexion :
  un SMTP lent peut la retarder d'environ 15 s au plus.
- **Seul le TOTP est géré** : téléphone et WebAuthn doivent rester désactivés tant que l'étape MFA
  n'est pas revue. Le journal ne distingue pas « mot de passe seul » de « connexion complète »
  (`sign_in_succeeded` est écrit dès le premier facteur), ni, depuis 3d, une connexion d'une
  réauthentification des réglages des appareils (même événement, sans nouvelle valeur d'enum).
- **Mailpit local exposé** : en développement, la CLI Supabase ouvre le port SMTP de Mailpit
  (54325) sur toutes les interfaces (`0.0.0.0`) ; sur un réseau partagé, un voisin pourrait y
  déposer des emails de test. Aucune donnée réelle n'y transite.
- **Mot de passe actuel non exigé après un lien email** : `require_current_password` ne
  s'applique pas à une session ouverte par lien magique ou par réinitialisation (règle de Supabase
  Auth) ; l'accès à la boîte mail est alors supposé suffire.
- **Liens email liés au navigateur (PKCE)** : un lien reçu par email ne s'ouvre que dans le
  navigateur qui l'a demandé ; ouvert ailleurs (autre navigateur, application de messagerie), il
  échoue et doit être redemandé.
- **Mesure du temps de réponse** : le temps de bcrypt est masqué par le plancher de 1 s, et l'envoi
  d'un email par celui de 2,5 s. Un envoi SMTP plus lent que le plancher redevient mesurable et
  peut alors trahir l'existence d'un compte.
- **Limites par IP de Supabase Auth** : Supabase Auth voit l'adresse du serveur web, pas celle du
  client. Ses limites par IP agissent donc comme des **plafonds globaux** pour tout le site (un
  afflux légitime ou une attaque peut les épuiser pour tous), à relever ou adapter à l'étape 9.
  Ce sont les verrous de Lueur, par IP réelle et par identifiant, qui protègent chaque compte. Un
  dépassement à l'inscription est muet (même réponse qu'un succès) ; à la connexion, il donne
  « service indisponible ».
- **Cookies d'appareil après un changement de mot de passe** : ils ne sont pas révoqués et restent
  valables jusqu'à 90 jours. Ils ne donnent qu'une exemption du verrou par identifiant, avec leur
  propre compteur, jamais une session ni un accès.
- **Topologie des proxys de l'hébergeur** : le nombre de proxys qui complètent `X-Forwarded-For`
  sur Scaleway reste à confirmer (étape 9). Mal réglé, le verrou par IP compterait l'adresse d'un
  proxy (verrou commun à tous) ou une adresse choisie par le client.
- **Have I Been Pwned en refus ouvert** : pendant une panne du service, un mot de passe connu des
  fuites peut être accepté.
- **Verrou ciblé de l'inscription** : un tiers qui connaît une adresse email peut en bloquer
  l'inscription jusqu'à 24 h.
- **Premier jeu de clés usurpé** : un tiers qui détient le mot de passe pendant l'inscription,
  avant la publication des clés du titulaire, pourrait publier les siennes ; le titulaire le
  constate (échec de sa propre publication) : depuis 3c-1, le parcours s'arrête et un message
  l'invite à changer de mot de passe ; depuis 3c-2, il reçoit aussi l'email « tentative de
  création de clés ». Tant que le jeu usurpé n'a pas vérifié d'appareil, la reprise par lien
  magique (preuve par email) efface ce jeu et rouvre l'inscription.
- **Premier jeu usurpé et vérifié** : si le tiers (mot de passe volé, dans l'heure qui suit la
  confirmation de l'email) publie **et** vérifie son propre jeu, la reprise par lien est refusée
  (un appareil a été vérifié). Le titulaire, alerté, doit passer par le support jusqu'à la
  suppression de compte (étape ultérieure). La fenêtre d'une heure et l'email d'alerte bornent ce
  risque ; depuis 8b-2 (ADR 0024, D1), le titulaire alerté n'attend plus la fin de l'heure pour
  effacer le jeu usurpé, ce qui réduit le temps laissé au tiers pour vérifier son appareil
  (limite inchangée sinon).
- **Coffre local et XSS actif** : le coffre protège les clés privées des copies du disque et de
  la base IndexedDB, pas d'un script qui s'exécuterait dans la page. Ce script pourrait demander
  au navigateur de déchiffrer le coffre (la clé AES-GCM est non extractable, mais utilisable par
  la page) et lire les clés en mémoire. La CSP stricte à nonce reste la défense principale ;
  `'wasm-unsafe-eval'` n'y ouvre pas l'exécution de JavaScript.
- **Ordinateur partagé, option « appareil partagé » non cochée** : les clés restent dans le
  navigateur après la déconnexion. Quiconque connaît ensuite le mot de passe (et le code TOTP si
  la MFA est active) obtient, dans ce navigateur, un appareil vérifié sans la phrase de
  récupération. C'est le prix de la commodité sur un appareil personnel ; l'option efface le
  coffre avant la déconnexion.
- **Phrase notée « plus tard » et navigateur perdu** (comptes créés avant l'ADR 0046 seulement ;
  [ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md)) : tant que la phrase n'a pas été
  notée ou enregistrée dans un kit, elle n'existe que dans le coffre de ce navigateur. Perdre ce
  navigateur avant fait perdre l'accès aux photos, sauf si un autre appareil est déjà vérifié ou
  qu'une passkey couvre le jeu de clés. Le bandeau le rappelle à chaque visite. Depuis
  l'[ADR 0046](docs/adr/0046-kit-de-secours.md), aucun nouveau compte n'est dans ce cas.
- **Kit de secours (ADR 0046) : un document aussi sensible que la phrase** : qui trouve le PDF (ou
  sa copie synchronisée par l'utilisateur dans iCloud Drive, Google Drive…) peut ouvrir la
  sauvegarde chiffrée, s'il a aussi accès au compte (mot de passe, et code TOTP si la MFA est
  active). Même risque que le papier de la phrase ; les conseils du kit et de l'écran le disent.
  Le kit ne porte ni email ni identifiant de compte. Le PDF existe un instant en mémoire de la page
  (tampon effacé après la remise) puis dans le fichier remis, hors du contrôle de Lueur.
- **Sauvegarde par passkey (ADR 0032) : la sécurité du fournisseur de synchronisation compte** :
  la passkey est synchronisée par le trousseau iCloud ou le gestionnaire de mots de passe Google.
  Quiconque prend le contrôle de ce compte iCloud ou Google (ou d'un appareil déverrouillé qui y
  est connecté) ET obtient l'accès au compte Lueur (mot de passe, lien email) peut retrouver les
  clés privées, là où la phrase exigeait un secret de 132 bits gardé hors ligne. Risque assumé :
  ces fournisseurs chiffrent les passkeys de bout en bout et protègent leurs comptes par une
  double authentification ; la passkey reste facultative et la phrase demeure. Les ajouts (et les
  retraits, PR 2) de passkey déclenchent un email d'alerte sans contenu ; un retrait n'en envoie
  qu'un, même rejoué (résultat booléen de `remove_passkey_backup`).
- **Restauration par passkey (ADR 0032, PR 3)** : la remise de l'enveloppe suit les règles de la
  phrase (même compteur par IP, même limite de 5 remises par 24 h et par compte, partagée, même
  email « nouvel appareil ») ; la passkey n'ouvre donc pas de second budget. Le navigateur refuse
  une passkey dont le `userHandle` n'est pas le compte de la session, avant toute remise. Limites
  en suivi : le RP ID est le nom d'hôte de la page (à fixer par configuration si le site devient
  joignable sous un autre nom). Les clés publiques comparées après déchiffrement sont celles de
  l'enveloppe, mais leur cohérence avec les clés privées est vérifiée (N4, corrigé : voir
  « Cohérence des clés reçues »).
- **Ajout d'un appareil par QR code (ADR 0047) : hameçonnage façon Signal** : un tiers qui
  connaît le mot de passe (et le code TOTP si la MFA est active) peut ouvrir une session, afficher
  son QR code et en envoyer une capture au titulaire en lui demandant de « scanner pour
  vérifier ». Si le titulaire scanne depuis un appareil vérifié et confirme, le tiers reçoit les
  clés privées. Atténuations en place dans l'interface : avant toute comparaison, l'écran de la
  source dit qu'il va donner à l'appareil nommé, avec sa date de connexion lue en base, « un accès
  complet à votre compte et à vos photos », et demande d'arrêter si quelqu'un a envoyé ce QR
  code ; il exige la comparaison des codes, que le tiers devrait aussi faire transmettre ; email
  `device_transfer_delivered` et liste des appareils pour constater et révoquer. Ces textes
  réduisent le risque sans l'annuler : un titulaire pressé peut confirmer sans lire. De même, qui
  contrôle un appareil vérifié déverrouillé peut lier un nouvel appareil, comme il peut déjà lire
  les photos.
- **Ajout d'un appareil par QR code : déni de service par épuisement du budget** : la relève
  partage le budget de 5 remises par 24 h et par compte avec la phrase et la passkey. Une session
  qui contrôle un appareil vérifié et une cible pourrait épuiser ce budget et bloquer pendant 24 h
  toute restauration du titulaire, quel que soit le moyen. Accepté : un budget séparé ouvrirait
  une voie de plus pour obtenir les clés, et l'attaquant doit déjà tenir un appareil vérifié ; les
  remises sont journalisées et annoncées par email (`device_transfer_delivered`, non plafonné).
- **Ajout d'un appareil par QR code : enveloppe non relevée** : une enveloppe déposée mais jamais
  relevée (transfert expiré ou abandonné) reste dans la base jusqu'à la purge horaire, au plus
  environ une heure après l'expiration. Aucune fonction ne la lit après l'expiration, et elle
  reste illisible pour le serveur : seule la clé privée éphémère de la cible, restée dans sa
  mémoire, permet de dériver la clé qui l'ouvre.
- **Nouvelle session dans le même navigateur sans email** : sa vérification automatique par le
  coffre n'est que journalisée (`device_verified`) ; l'email « nouvel appareil » ne part qu'à la
  restauration par la phrase (3c-2) ou par une passkey (ADR 0032), ou à la relève d'un transfert
  par QR code (ADR 0047).
- **Phrase perdue sur un nouveau navigateur** : sans la phrase (ni passkey enregistrée, ADR 0032),
  les clés sont irrécupérables (chiffrement de bout en bout), sauf depuis un appareil déjà
  vérifié, qui peut en ajouter un autre (jumelage par QR code, décision de Thibaut du
  2026-11-28, rappelée dans l'ADR 0012 ; en place sur le web depuis
  l'[ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md), PR A et PR B).
  La reprise par lien magique n'est possible que si aucun appareil n'a jamais été vérifié : elle
  ne sert pas à retrouver des clés perdues.
- **Email « nouvel appareil » jamais bloquant** (choix B, précisé par la relecture 3c-2, N1) : il
  part dès que la base accepte la remise, avant que la sauvegarde parte vers le navigateur ; la
  limite de 5 remises par 24 h et par compte borne donc aussi les emails (c'est pourquoi cette
  alerte échappe au plafond commun de 8b-1, ADR 0023, D1). Il peut annoncer un
  appareil qui ne sera jamais ajouté (phrase inconnue du demandeur). Une panne SMTP, ou une
  adresse illisible, n'empêche pas la remise : le titulaire n'est alors pas prévenu, seul un code
  technique anonyme (`security_mail_unavailable`) le signale.
- **Limites de récupération de l'ADR 0011, levées en 8b-2** : la reprise refusée pendant la
  fenêtre d'une heure et le déni de service de la récupération par la limite des appareils
  (ADR 0011, Conséquences ; relecture 3c-2, N3) sont levés par la preuve par email
  ([ADR 0024](docs/adr/0024-recuperation-preuve-email.md), D1 et D2 ; voir
  [Clés et appareils sur le web](#clés-et-appareils-sur-le-web)). La troisième limite de
  l'ADR 0011, les emails sans plafond commun, est levée par 8b-1 (voir
  [MFA, codes de secours et alertes](#mfa-codes-de-secours-et-alertes), « plafond commun », et
  les limites « Alerte perdue sous rafale » et « Alerte en double » ci-dessous). Restent les
  limites assumées de l'ADR 0024 : « Premier jeu usurpé et vérifié » (ci-dessus), et les deux
  suivantes.
- **Le titulaire peut se bloquer lui-même** (8b-2, ADR 0024 ; relecture 8b-2, N4) : les appareils
  créés par ses connexions par lien comptent dans la limite des 10 nouveaux appareils par 24 h
  des connexions par mot de passe. Plus de 10 connexions par lien en 24 h bloquent donc ses
  connexions par mot de passe jusqu'au lendemain ; la connexion par lien reste possible.
- **Plafond de 25 appareils pour une session prouvée** (8b-2, ADR 0024) : un titulaire dont un
  tiers a rempli les 20 places et qui ouvre plus de 5 sessions par lien sans changer son mot de
  passe est de nouveau bloqué. Le changement de mot de passe ferme les autres sessions et libère
  les places.
- **Preuve par email limitée à `otp` et `magiclink`** (8b-2, ADR 0024 ; relecture 8b-2, N2) : une
  session ouverte par un lien de réinitialisation du mot de passe (`recovery`) ou par la
  confirmation de l'inscription (`email/signup`) prouve aussi l'accès à la boîte, mais ne permet
  ni la reprise ni l'exemption de la limite des appareils ; le titulaire doit demander un lien de
  connexion. Liste fermée la plus courte, figée par un test.
- **Alerte perdue sous rafale** (8b-1, ADR 0023, D1) : un tiers qui a le mot de passe et
  déclenche 5 alertes d'un même type en 24 h fait taire les suivantes de ce type jusqu'à la fin du
  verrou (24 h) ; les 5 premières ont prévenu le titulaire, les autres types d'alerte et
  `key_backup_delivered` partent toujours, et le journal de sécurité garde chaque événement.
- **Alerte en double pendant une panne du compteur** (8b-1, ADR 0023, D1) : échec ouvert, le
  compteur `security_email` en panne laisse partir chaque alerte (signalé
  `attempt_limiter_unavailable`). Conforme à l'ASVS (V2.2.3 : prévenir le titulaire) : le plafond
  n'est pas un contrôle d'accès ; les bornes propres à chaque action restent en place.
- **Remise sans premier facteur récent** (choix A) : une session ouverte avec un mot de passe
  volé (et le code TOTP si la MFA est active) obtient la sauvegarde chiffrée, jusqu'à 5 fois par
  24 h. Elle ne peut l'ouvrir qu'en devinant la phrase (132 bits, Argon2id) ; le titulaire est
  prévenu par email et la remise est journalisée.
- **Jeton d'accès d'un appareil révoqué** : il reste valable jusqu'à son expiration (15 min), mais
  ne donne plus accès aux données sensibles.
- **Durée des sessions : ce qu'elle ne couvre pas** (ADR 0050, Conséquences ; relecture de
  sécurité, N1 à N4 et N7) :
  - **fonctions annexes** : les transferts entre appareils (ADR 0047), `mark_device_verified`,
    `record_session_reauthentication` et l'amorçage des clés ne lisent que `not_after` ; une
    session échue n'y est arrêtée que par la purge (avec sa marge) et par la durée du JWT
    (15 minutes). Aucune n'ouvre de donnée en clair sans la RLS ou les actions serveur, qui
    refusent la session ; le pire cas (purge en panne et refresh token volé d'une session de plus
    de 90 jours) est d'obtenir une sauvegarde de clés chiffrée, comme avant l'ADR 0050. Suite
    prévue : un prédicat unique de session vivante pour ces fonctions ;
  - **abonnements push rattachés au compte** : un navigateur dont la session est purgée continue
    de recevoir les notifications du compte, sans contenu (règle 10), comme après une révocation
    (voir « Révoquer un appareil ne coupe pas ses notifications push » ci-dessous) ; il ne
    révèle que l'activité du compte et ne se retire qu'en se reconnectant. Suite prévue :
    rattacher l'abonnement à l'appareil ;
  - **onglet ouvert = activité** : l'activité est le renouvellement du jeton, pas un geste de
    l'utilisateur. Un onglet resté ouvert qui interroge le serveur (pastille des calendriers
    reçus) garde la session vivante : un poste partagé laissé ouvert n'expire qu'au bout de
    90 jours. La déconnexion « appareil partagé » reste le bon geste ;
  - **arrêt de la tâche de maintenance non alerté** : si la tâche horaire s'arrête, la durée
    maximale reste imposée par le contrôle d'accès, mais plus l'inactivité (un renouvellement
    ressuscite la session), et les fonctions annexes ne sont plus bornées que par le JWT. Aucune
    alerte automatique ne signale cet arrêt (`journalctl -u 'lueur-internal@*'`,
    [docs/securite/incident.md](docs/securite/incident.md)), comme pour les autres purges de
    l'ADR 0022 ;
  - **hypothèses sur Supabase Cloud, à vérifier en lecture seule avant le déploiement** :
    `postgres` a le droit `DELETE` sur `auth.sessions`
    (`select has_table_privilege('postgres', 'auth.sessions', 'delete')` ; sans lui, la purge
    échoue et la tâche le signale, le contrôle d'accès refuse toujours les sessions échues) ;
    aucune session n'a `created_at` à NULL (ancre de la durée maximale ; à défaut, l'ouverture
    est repliée sur `updated_at` puis `refreshed_at`, et une session sans aucune date n'a pas
    d'échéance calculable : elle ne serait ni refusée ni purgée) ; GoTrue écrit `refreshed_at`, colonne sans
    fuseau, en **UTC** (sinon l'inactivité serait décalée du fuseau du processus GoTrue).
- **Compte sans MFA et déconnexion d'un autre appareil** (3d, accepté en autonomie le
  2026-11-30, ADR 0012) : une session vérifiée volée et le mot de passe suffisent à déconnecter
  un autre appareil. Ce n'est pas un pouvoir nouveau : depuis 3b-2, toute session (étape MFA
  passée) peut déjà « Déconnecter tous mes appareils » sans mot de passe. La règle de l'ADR 0008
  protège surtout les comptes avec MFA, et 3d la garde intacte.
- **Preuve de réauthentification non consommée** : pendant 10 minutes, la session peut
  déconnecter plusieurs appareils, comme avec un `amr` frais.
- **Session GoTrue jetable** : chaque réauthentification ouvre puis supprime une session (sans
  appareil, donc sans accès aux données). Si la base est en panne juste après l'ouverture, le
  serveur la ferme lui-même ; si cela échoue aussi, elle expire seule
  (`reauthentication_session_not_closed`, sans donnée).
- **Limite par IP de Supabase Auth et réauthentification** : comme pour la connexion, elle voit
  l'IP du serveur web ; un 429 est traité comme une panne (« service indisponible »), pas comme
  un mot de passe faux.
- **Session ouverte sans mot de passe** : une session ouverte par lien magique ou code email se
  réauthentifie par mot de passe ; un compte sans mot de passe utilisable devra se reconnecter
  (cas marginal : l'inscription exige un mot de passe).
- **Pas d'alerte sur les autres appareils** : sans push sur le web, seul l'email
  `device_revoked` prévient le titulaire, jusqu'à l'application mobile. Le nom d'un appareil
  n'est pas modifiable (reporté, ADR 0012).
- **Pas de blocage durable d'un compte** (4a, ADR 0013) : un compte refusé ou retiré peut
  réinviter tous les 30 jours. Accepté pour la bêta entre amis ; « bloquer ce compte » viendra
  avant toute ouverture publique.
- **Email d'invitation retardé** (4a, ADR 0013 ; levée partielle en 8b-1, ADR 0023, D2) : chaque
  invité reçoit au plus un email de synthèse par 24 h, quel que soit le nombre d'invitants. Il
  n'est plus émis à la première invitation : le planificateur le réserve et l'envoie au plus
  10 minutes après, en regroupant les invitations de la fenêtre. Un compte malveillant qui invite
  une cible ne consomme donc plus son email du jour : il ne fait que retarder le suivant, qui
  couvre au bout de 24 h les invitations arrivées entre-temps. L'invité est prévenu au plus
  10 minutes après une invitation, et non plus immédiatement.
- **Email d'invitation perdu** (8b-1, ADR 0023, D2 ; remplace la perte par `after()` de 4b) :
  l'invité est réservé en base **avant** l'envoi, comme les notifications : une panne SMTP, ou un
  lot réservé au-delà du budget de durée du passage, fait perdre l'email des invitations qu'il
  couvrait, jamais en envoyer deux. Aucun autre email ne part avant une nouvelle invitation ; les
  invitations restent visibles dans « Mes contacts ».
- **Métadonnées des notifications chez des tiers** (7b-1, ADR 0020 ; specs 7 bis) : l'email du
  jour de révélation passe par le fournisseur SMTP de Lueur (Scaleway TEM à l'étape 9) puis par
  le fournisseur de messagerie du destinataire. Même sans contenu, les deux apprennent que
  **cette adresse utilise Lueur** et **quand ses cases s'ouvrent** : l'heure d'envoi suit
  l'ouverture de moins de 10 minutes, une suite d'emails quotidiens trahit un calendrier de
  l'Avent, et une case qui s'ouvre à minuit chez le destinataire trahit son fuseau horaire.
  Accepté (relecture 7b-1, question 3) : la notification est la raison d'être d'un calendrier
  offert ; qui ne le veut pas coupe l'option dans « Réglages > Notifications ». Le fournisseur
  SMTP voit aussi le texte fixe, sans autre donnée que l'adresse.
- **Notification perdue autour de minuit local** (7b-1, ADR 0020) : une case qui s'ouvre dans les
  10 dernières minutes d'une journée locale peut ne jamais être notifiée, le passage suivant
  tombant le lendemain, où elle est « ouverte hier ». Une période de grâce rendrait possibles deux
  emails autour de minuit : la règle « au plus un par jour » prime. De même, une panne SMTP ou un
  passage manqué (rotation du secret) fait perdre la notification du jour, sans réessai.
- **Email du jour en secours seulement** (ADR 0030, D2) : un compte qui a au moins un abonnement
  web push n'est prévenu que par push. La base ne sait pas si l'appareil reçoit vraiment : un
  abonnement mort n'est oublié qu'au premier 404 ou 410 du service de push, et l'email part alors
  au passage suivant, le jour même. Une panne passagère du service de push (autre réponse) garde
  l'abonnement : ni push ni email ce jour-là. Si les clés VAPID du serveur sont absentes ou
  invalides, le canal push est sauté et les comptes abonnés ne sont prévenus par **aucun** canal :
  les clés VAPID sont donc une configuration obligatoire dès qu'un abonnement existe. Un compte
  qui s'abonne après avoir reçu l'email du jour reçoit aussi le push (réservations distinctes par
  canal), sans conséquence de sécurité.
- **Désinscription sans appareil vérifié** (7b-1, ADR 0020, D4, relecture question 2) : couper
  les emails exige un appareil vérifié. Une personne qui a perdu tous ses appareils et sa phrase
  de récupération ne peut plus les couper qu'en supprimant son compte. L'en-tête
  `List-Unsubscribe`, attendu des grands fournisseurs de messagerie pour les envois en volume,
  sera traité avec Scaleway TEM à l'étape 9, dans sa forme `mailto:`, compatible avec la règle
  « aucun lien ».
- **Existence des routes internes devinable** (7b-1, relecture N4 ; vaut aussi pour la route de
  maintenance depuis 8a) : voir
  [Notifications du jour de révélation](#notifications-du-jour-de-révélation-étape-7b-1).
- **Métadonnées des notifications push chez les services de push** (7b-2, ADR 0021 ; specs
  7 bis) : chaque push passe par le service de push du navigateur, exploité par son éditeur :
  Google (FCM, Chrome et la plupart des navigateurs Chromium), Mozilla (Firefox), Apple (Safari)
  ou Microsoft (Edge sous Windows). Même vide, il lui apprend que **cet appareil est abonné à
  Lueur** (le jeton VAPID nomme l'origine du service et le sujet `LUEUR_VAPID_SUBJECT`), **quand**
  une notification part (moins de 10 minutes après l'ouverture d'une case, au plus une par jour,
  donc le rythme d'un calendrier et, par l'heure, le fuseau du destinataire), et l'adresse IP de
  l'appareil qui la reçoit, qu'il connaît déjà par la connexion permanente du navigateur. Il voit
  aussi l'adresse IP du serveur de Lueur. Il n'apprend jamais pourquoi : ni titre, ni expéditeur, ni nombre de cases. Accepté comme pour
  l'email (relecture 7b-1, question 3) : la notification est attendue, l'activation est un choix
  explicite par appareil, et « Désactiver sur cet appareil » y met fin.
- **Révoquer un appareil ne coupe pas ses notifications push** (7b-2, ADR 0021) : un abonnement
  n'est rattaché qu'au compte, pas à un appareil vérifié. Un appareil révoqué (ou perdu) continue
  donc de recevoir les notifications du compte jusqu'à ce que son service de push réponde 404 ou
  410 (abonnement expiré, données du navigateur effacées) ; la désactivation ne se fait que depuis
  l'appareil lui-même. Limite assumée : la notification est vide, à texte fixe, et ne donne accès à
  rien (ouvrir `/recus` exige toujours une session sur un appareil vérifié). Elle révèle
  seulement à qui tient l'appareil qu'une case s'est ouverte ce jour-là. À reprendre si une liste
  des abonnements apparaît dans les réglages. Depuis l'ADR 0030, un tel abonnement empêche aussi
  l'email du jour : si c'est le seul abonnement du compte, le titulaire n'est prévenu que sur
  l'appareil révoqué ou perdu, jusqu'au premier 404 ou 410.
- **Navigateur partagé entre deux comptes** (7b-2, ADR 0021, choix de data-architect) : un
  navigateur n'a qu'une adresse d'abonnement. Si un second compte l'active sur le même navigateur,
  l'abonnement est **transféré** au nouveau compte : le premier ne reçoit plus de notification sur
  ce navigateur, sans en être averti, et le nouveau ne reçoit jamais celles de l'ancien. Garder
  l'ancien rattachement ferait voir à la nouvelle personne les notifications de l'autre compte ;
  refuser la laisserait sans notification. Au-delà de 10 abonnements par compte, le moins
  récemment utilisé est remplacé sans avertissement (aucun écran ne les liste).
- **Abonnements morts après une rotation des clés VAPID** (7b-2) : voir
  [Notifications web push](#notifications-web-push-étape-7b-2), rotation.
- **Métadonnées des alertes d'exploitation** (8c-1, ADR 0040) : le fournisseur SMTP de Lueur et
  celui de la boîte d'exploitation voient le rythme des alertes et leur contenu, c'est-à-dire des
  catégories et des **nombres seulement** (aucune donnée personnelle, aucun lien). Ils peuvent en
  déduire qu'une attaque est en cours, ou l'activité approximative du service. Accepté.
- **Alertes d'exploitation limitées** (8c-1, ADR 0040) : une alerte réservée dont l'email échoue
  n'est pas renvoyée avant 6 h (sauf dépassement fort) ; sans `LUEUR_OPS_ALERT_EMAIL`, aucune
  alerte ne part ; une attaque lente, sous les seuils horaires, ne déclenche rien ; aucun service
  de supervision tiers (pas de Sentry, décision de Thibaut du 2026-12-07) : les erreurs
  applicatives ne sont visibles que dans les logs de l'hébergeur. Sous une attaque concurrente
  menée depuis de nombreux comptes vérifiés, l'attente sur la ligne du compteur anonyme des refus
  pourrait dépasser un délai d'exécution et annuler la transaction du refus, avec sa consommation
  du compteur `item_download` (relecture 8c-1, N2) : ni fichier ni information obtenus.
- **URL signée réutilisable par un appelant direct de `reveal-item`** (relecture de sécurité du
  lot C, **N1, gravité élevée**, antérieure au lot C ; ADR 0051, Conséquences) : l'Edge Function
  de révélation répondait à tout compte qui l'appelait directement avec son jeton et lui renvoyait le
  chemin signé (**fermé en production le 2026-12-22**, voir la fin de ce point). Une URL signée de Supabase Storage vaut 60 s et n'est pas à usage unique (le
  jeton est vérifié au début de chaque téléchargement) : pendant ces 60 s, un client scripté peut
  lancer des **téléchargements parallèles illimités** du même fichier, pour une seule
  autorisation comptée. Une vidéo de 50 Mio (la sienne suffit : l'aperçu de l'expéditeur est
  autorisé) téléchargée cent fois représente toute la sortie d'un mois du plan gratuit. **Ni le
  quota de volume ni l'alerte `egress` ne le voient** : ils bornent les autorisations, pas les
  octets servis. Le site, lui, télécharge le fichier une seule fois et ne transmet jamais l'URL
  (règle 11). Décision de Thibaut du 2026-12-21 : **réserver l'Edge Function au serveur
  Next.js** (ADR 0052). **Déployé en production le 2026-12-22** : secret
  partagé `LUEUR_REVEAL_CALLER_SECRET`, contrôlé en premier, 403 sinon (vérifié sur la fonction de
  production). Le risque ne reviendrait que si ce secret fuyait (rotation : `incident.md`, § 4.4).
- **Quota de volume contourné à plusieurs comptes** (ADR 0051) : le quota est par compte ;
  plusieurs comptes ensemble ne sont pas bloqués, seulement signalés par l'alerte `egress` (seuil
  total de 1 Gio). Un quota global qui refuserait les livraisons a été écarté : une attaque
  bloquerait tous les destinataires. La limite par IP à la passerelle (lot D) complétera. Un
  compte proche de son quota peut aussi demander sans limite si un item lui est ouvert (refus
  23514 non compté, relecture du lot C, N3) : il n'apprend que ce qu'une livraison lui aurait
  donné, et les sondes sur des items fermés ou inconnus restent comptées.
- **Suppression du compte** (ADR 0049) :
  - **délai d'exécution** : la cascade s'exécute en une seule instruction, soumise au
    `statement_timeout` de 8 s du rôle `authenticated` ; un compte très fourni qui le dépasserait
    verrait sa suppression annulée sans dommage (tout ou rien), avec la procédure manuelle en
    repli. À mesurer sur un compte de l'alpha bien rempli ;
  - **autres appareils non effacés** : seul le navigateur où la suppression a lieu efface son
    coffre et ses traces ; sur les autres, le coffre local reste, inutilisable (le compte et les
    fichiers n'existent plus). La page `/compte-supprime` conseille d'y effacer les données du
    site ;
  - **journal de GoTrue non purgé** : `auth.audit_log_entries` garde, pour les comptes **actifs**,
    l'email et l'IP en clair sans durée de conservation, ce que la politique de confidentialité ne
    dit pas ; seules les entrées d'un compte supprimé sont effacées. Son parcours complet à chaque
    suppression s'allongera avec lui. Purge par la maintenance planifiée, durée alignée sur la
    politique : **PR à venir**. Le repérage par email peut effacer des entrées de ce journal d'un
    autre compte qui aurait porté la même adresse avant d'en changer (relecture N7, accepté) ;
  - **suppression immédiate, sans délai de grâce** : qui tient à la fois une session sur un
    appareil vérifié, le mot de passe et, si MFA, le code TOTP peut supprimer le compte sans
    retour possible. À reconsidérer pour l'ouverture publique ;
  - **proches non prévenus** : les destinataires perdent les calendriers du compte supprimé, même
    les cases déjà ouvertes, sans avis (il révélerait une information sur un tiers par email).
- **Conditions de mise en ligne de la bêta** (décisions de Thibaut des 2026-12-06 et 2026-12-07) :
  l'alpha tourne sans elles, la bêta ne s'ouvre pas avant qu'elles soient en place :
  - limite de débit par IP devant le site (ADR 0039, D3), par HAProxy sur l'instance dédiée
    (ADR 0054, D2) : écrite et testée dans `infra/beta/`, **à vérifier sur l'instance réelle** ;
  - **sauvegardes quotidiennes chiffrées** de la base et **restauration testée** (specs,
    « Infrastructure ») : reportées « avant la bêta » par Thibaut le 2026-12-07 ; l'alpha n'a
    donc ni sauvegarde organisée par Lueur ni restauration éprouvée ;
  - revue de sécurité (8d-3) : grille ASVS 5.0 niveau 2 faite le 2026-12-21
    ([docs/securite/asvs.md](docs/securite/asvs.md)) ; son lot A, la suppression du compte depuis
    l'application (exigence 14.2.4), est traité par l'ADR 0049 et son lot B, la durée des sessions,
    par l'ADR 0050 (2026-12-21) ; son lot C, le quota de sortie, est traité le 2026-12-21 par
    l'ADR 0051 pour la partie volume et alerte (quota de 1 Gio par compte sur 24 h, alerte
    `egress`), sa limite par IP à la passerelle étant reportée au lot D, avec la réserve N1
    (ci-dessous) ; ses lots D et E (hébergement de la bêta, durcissements courts) sont à
    corriger avant la bêta ; la procédure d'incident est écrite (8c-2) ;
    le scan ZAP tourne
    en CI depuis 8d-1 (ADR 0043) et les tests de charge depuis 8d-2 (ADR 0044), tous deux contre
    la copie de la CI et non contre la production ;
  - **capacité au-delà du plan gratuit de Supabase Cloud** (8d-2,
    [docs/securite/capacite.md](docs/securite/capacite.md)) : la puissance mesurée sous charge
    n'est pas le facteur limitant, mais la sortie de données du plan gratuit (5 Go par mois)
    borne le service à **une centaine de destinataires actifs en décembre** (bien moins avec des
    vidéos), et un quota atteint dégrade ou coupe le service au lieu de le facturer. Plan Pro ou
    hébergement Scaleway à choisir avant d'ouvrir la bêta à davantage de personnes ;
  - **protection contre l'épuisement du quota de sortie** (décision de Thibaut du 2026-12-09,
    relecture de sécurité de 8d-2) : un compte destinataire qui télécharge ses médias en boucle
    peut épuiser la sortie de données du mois et couper le service pour tous. Avant la bêta :
    limite de débit sur les téléchargements (règle 13), en plus des compteurs quotidiens
    `item_download` actuels (2 000 par compte, 3 000 par IP, trop larges pour ce risque), et
    alerte sur la consommation de sortie de données. **Traité en partie le 2026-12-21**
    (ADR 0051) : quota de volume par compte et alerte `egress` en place ; restent la limite par
    IP à la passerelle (lot D) et la condition suivante. Risque accepté pendant l'alpha (cercle
    restreint de personnes connues) ;
  - **Edge Function `reveal-item` réservée au serveur Next.js** (décision de Thibaut du
    2026-12-21, relecture de sécurité du lot C, N1 ; ADR 0052) : un compte qui l'appelait directement recevait un chemin signé réutilisable 60 s et contournait le
    quota de volume. **Condition remplie : déployé en production le 2026-12-22** ; l'accès du futur client mobile sera décidé avec
    lui.
- **Garde-fous des agents heuristiques** : l'analyse des commandes par les hooks évite les
  accidents mais ne résiste pas à un contournement volontaire.

## Réponse aux incidents

Procédure détaillée : `docs/securite/incident.md` (étape 8c-2), citée par l'email d'alerte
d'exploitation de 8c-1. Principes retenus :

1. Contenir : révoquer les jetons et clés concernés, couper l'accès en cause.
2. Évaluer l'impact, en s'appuyant sur `audit_log`.
3. Notifier la CNIL **sous 72 heures** en cas de violation de données personnelles, et les
   personnes concernées si le risque est élevé.
4. Corriger, publier un avis de sécurité et tirer les leçons (post-mortem sans recherche de
   coupable).
