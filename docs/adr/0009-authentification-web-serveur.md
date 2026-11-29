# 0009. Authentification web côté serveur et cryptographie du serveur

- Statut : accepté (décisions validées par Thibaut le 2026-11-29)
- Date : 2026-11-29 (complété le même jour après la relecture de sécurité de 3b-1)

## Contexte

L'étape 3 des specs demande l'authentification web (email et mot de passe, lien magique, MFA TOTP
proposée), le verrouillage progressif des échecs, la vérification des mots de passe contre les
fuites connues (Have I Been Pwned, k-anonymité) et l'absence d'énumération de comptes (règle 12).
L'ADR 0008 a créé le schéma : compteurs `private.auth_attempts`, journal `audit.audit_log`,
fonctions réservées à `service_role` (`set_pseudo`, etc.) et liste des points « À faire en 3b ».

Contraintes :

- aucune option payante ni propre au cloud Supabase (auto-hébergement prévu) ;
- jetons d'accès jamais lisibles par le JavaScript de la page (décision de l'étape 3) ;
- toute la cryptographie dans `packages/crypto`, uniquement avec libsodium (règle 2) ;
- PostgREST n'expose que le schéma `public`.

La relecture de sécurité de la première version de 3b-1 a bloqué sur deux points : **B1**, la
durée des réponses trahissait l'existence d'un compte ; **B2**, la lecture du verrou puis le
comptage, en deux appels, laissaient passer des requêtes parallèles. Les corrections sont
intégrées ci-dessous. Les repères N1 à N10 et Q1, Q2 renvoient aux autres constats de cette
relecture, repris dans les commentaires du code.

Découpage : **3b-1** (ce document) couvre l'inscription, la connexion, le lien magique, la
réinitialisation du mot de passe, le pseudo et la déconnexion. **3b-2** couvre la MFA et ses
codes de secours, le changement de mot de passe depuis les réglages, les emails de notification
et l'étude du filtrage des routes de GoTrue : voir l'[ADR 0010](0010-mfa-codes-de-secours-et-alertes.md).

## Décision

### Authentification par le serveur (étape 3, décision 2)

- Toute l'authentification passe par des **actions serveur Next.js** et une route
  `/auth/callback`. Le navigateur n'a aucun client Supabase.
- `@supabase/ssr` pose la session dans des cookies **`__Host-lueur-session`** (et leurs morceaux
  `.0`, `.1`…, ainsi que le vérificateur PKCE), **httpOnly, Secure, SameSite=Lax, Path=/**, sans
  attribut `Domain`.
  - Le préfixe `__Host-` oblige le navigateur à refuser un cookie de ce nom qui ne serait pas
    `Secure`, aurait un `Domain` ou un autre chemin : un sous-domaine voisin ne peut pas en
    déposer un pour forcer une connexion sur le compte d'un attaquant (« cookie tossing », N6).
  - SameSite=Lax est nécessaire, car un lien reçu par email ouvre une navigation de premier
    niveau. Les actions serveur restent protégées du CSRF par le contrôle d'origine de Next.js.
- Les liens reçus par email utilisent le flux **PKCE** : le lien ne s'ouvre que dans le
  navigateur qui l'a demandé (le vérificateur est dans un cookie de ce navigateur). La
  destination finale (`next`) est prise dans une liste fermée, ce qui empêche toute redirection
  ouverte.
- L'identité vient toujours de `auth.getClaims()`, qui vérifie la signature et l'expiration du
  JWT. Elle ne vient jamais d'un champ de formulaire (ADR 0008, N3).
- Le proxy renouvelle la session avant chaque page. Chaque page et chaque action vérifie
  elle-même l'accès.
- Les modules qui lisent la configuration du serveur, manipulent un secret ou créent un client
  Supabase importent **`server-only`** (N5) : le build échoue si l'un d'eux est importé par un composant
  client. Aucune variable du serveur n'a le préfixe `NEXT_PUBLIC_`.

### Accès aux fonctions `private` (Thibaut, 2026-11-29)

- Cinq enveloppes `public` `SECURITY DEFINER`, exécutables par `service_role` seul, sont
  appelées en RPC avec la clé service_role, côté serveur uniquement (migration 20261129135755) :
  `consume_auth_attempt`, `auth_attempt_retry_after`, `record_auth_attempt`,
  `clear_auth_attempts` et `record_auth_event`.
- Ces enveloppes reçoivent des arguments `text` comparés à des listes fermées. Les compteurs par
  compte de `pseudo_change` et `key_backup_delivery`, les compteurs par IP et celui de `sign_up`
  ne peuvent pas être effacés. Seuls dix événements d'authentification peuvent être journalisés.

### Réservation atomique des tentatives (relecture 3b, B2)

- Avant toute opération limitée, l'action serveur appelle **`public.consume_auth_attempt`**, qui,
  dans une seule transaction et sous le verrou de la ligne du sujet (`SELECT … FOR UPDATE`) :
  - refuse sans rien compter si le sujet est verrouillé ;
  - sinon compte la tentative et la permet, en renvoyant la fin du verrouillage qu'elle déclenche
    éventuellement.
- Les requêtes simultanées pour un même sujet sont donc sérialisées : chacune voit le compteur
  laissé par la précédente, et aucune rafale parallèle ne dépasse le seuil pendant le calcul
  bcrypt de GoTrue.
- La réservation a lieu **avant** l'appel à GoTrue : une tentative est comptée même si elle
  réussit, puis le compteur de l'identifiant est effacé après un succès de connexion.
- `sign_in_throttled` n'est journalisé qu'**au déclenchement** du verrou (tentative permise qui
  pose une échéance), et non à chaque requête refusée : sinon un attaquant pourrait inonder le
  journal, conservé un an (N3).
- `auth_attempt_retry_after` et `record_auth_attempt` restent dans la base, mais le port
  `AttemptLimiter` ne les expose plus. Leur enchaînement avant une opération est précisément le
  défaut B2. Ils sont conservés, bornés par la même liste fermée et réservés à `service_role`,
  pour deux raisons :
  - `consume_auth_attempt` réutilise `record_auth_attempt` (une seule logique de comptage) ;
  - la lecture d'un verrou sans compter servira aux outils d'exploitation et au support (étape 8).

  Décision de Claude, 2026-11-29, relecture de sécurité 3b (2e passe), N4.

### Cryptographie du serveur (`@lueur/crypto/server`)

- Un secret de serveur de 32 octets (variable d'environnement `LUEUR_SERVER_SECRET`, base64
  strict) sert à dériver une clé par usage, par BLAKE2b à clé sur l'étiquette
  `lueur/server-key/v1/<usage>` (même principe que `crypto_kdf`). Les usages sont les suivants :
  - sujets des compteurs ;
  - IP du journal ;
  - cookie d'appareil ;
  - codes de secours MFA (3b-2) ;
  - anti-rejeu des codes TOTP (3b-2, clé `totp-replay` ajoutée par
    l'[ADR 0010](0010-mfa-codes-de-secours-et-alertes.md)).
- Le journal et les compteurs utilisent des clés et des domaines distincts. Une même IP y donne
  donc deux empreintes sans lien entre elles.
- **Comparaison du MAC du cookie d'appareil par `timingSafeEqual` de `node:crypto`** : la
  comparaison doit prendre un temps indépendant des octets comparés, et l'interface commune
  libsodium du web et du mobile (`SodiumBackend`) n'expose pas `sodium_memcmp`. Ce n'est pas une
  primitive cryptographique, seulement une comparaison à temps constant, dans un module réservé au
  serveur Node.

### Adresse IP du client

- Une IPv6 est comptée par préfixe **/64** : un attaquant dispose en général d'un /64 entier, et
  compter chaque adresse séparément lui laisserait 2^64 essais. Une IPv4 encapsulée
  (`::ffff:a.b.c.d`) est comptée comme l'IPv4 elle-même.
- `X-Forwarded-For` n'est lu que derrière un proxy de confiance (`LUEUR_TRUST_PROXY=true`). Le
  client est la **N-ième valeur en partant de la fin**, N étant le nombre de proxys de confiance
  qui complètent l'en-tête (`LUEUR_TRUSTED_PROXY_HOPS`, 1 par défaut, 5 au plus) ; les valeurs plus
  à gauche viennent du client et sont ignorées.
- **`LUEUR_TRUST_PROXY` est obligatoire en production** (N4) : son oubli regrouperait tous les
  clients sous le seul sujet `unknown`, ce qui rendrait le verrou par IP global et offrirait un
  déni de service trivial. Sans proxy de confiance (développement), tous les clients partagent ce
  sujet, ce qui est plus strict, donc sûr.

### Cookie d'appareil connu (exemption du verrou par identifiant)

- Après une connexion réussie, le serveur pose un cookie `__Host-lueur-device` (httpOnly, Secure,
  SameSite=Strict, Path=/, 90 jours). Ce cookie est authentifié par BLAKE2b à clé et lié à
  l'empreinte de l'email du compte.
- Un appareil qui présente ce cookie échappe au verrou par identifiant de ce compte, mais il a
  **son propre compteur**. Un cookie volé n'ouvre donc pas d'essais illimités. Le verrou par IP
  s'applique toujours.

### Have I Been Pwned (Thibaut, 2026-11-29)

- **Exception étroite à la règle 2** : SHA-1, imposé par l'API et absent de libsodium, est
  calculé par `createHash('sha1')` de Node, encapsulé dans `packages/crypto/src/server/hibp.ts`.
- SHA-1 n'y sert que de clé de recherche. Il ne protège, ne signe et n'authentifie rien.
- Seuls 5 caractères hexadécimaux quittent le serveur, avec l'en-tête `Add-Padding`.
- **https obligatoire en production** pour `LUEUR_HIBP_API_URL`, sauf adresse de bouclage (bouchon
  des tests e2e).
- **Refus ouvert** : si le service ne répond pas en 2 s ou répond en erreur, le mot de passe est
  accepté. Un événement technique anonyme est émis, et le minimum de 12 caractères reste imposé.

### Énumération de comptes (règle 12)

- La même réponse est donnée pour :
  - un email inconnu ;
  - un mauvais mot de passe ;
  - un email non confirmé.
- La limite de fréquence par email de GoTrue (HTTP 429) ne frappe que les comptes existants. Elle
  est donc traitée comme un succès apparent.
- Les compteurs existent, que le compte existe ou non. Le verrouillage peut être annoncé.
- Si le compteur de tentatives est indisponible, la demande est refusée (**refus fermé**).
- **Durées plancher** (Thibaut, 2026-11-29 ; relecture 3b, B1) : GoTrue ne fait pas le même
  travail selon que le compte existe ou non (bcrypt, envoi SMTP). Les réponses ne partent donc
  jamais avant :
  - **2,5 s** pour l'inscription, le lien magique et la réinitialisation du mot de passe, quel que
    soit le résultat ;
  - **1 s** pour tout refus de connexion (une connexion réussie n'attend pas).
- **Inscription** : réservation d'une tentative par IP puis par email, sans effacement après un
  succès. Le verrou par email peut atteindre 24 h (plafond de `sign_up`, ADR 0008).

### Réinitialisation et changement du mot de passe

- La page `/mot-de-passe/nouveau` n'accepte un nouveau mot de passe que si la session a été
  ouverte par un lien de réinitialisation (claim `amr`, méthode `recovery`) il y a moins de
  10 minutes.
- Toutes les autres sessions sont ensuite fermées (`signOut('others')`). Le résultat est remonté
  (N10) : si GoTrue ne confirme pas la fermeture, l'utilisateur en est averti plutôt que de croire
  un tiers exclu.
- **`require_current_password` activé** dans Supabase Auth (Thibaut, 2026-11-29), avec
  `secure_password_change` : un appel direct à `PUT /user` par une session volée doit fournir le
  mot de passe actuel. Exception de GoTrue : une session ouverte par lien magique, code ou lien de
  réinitialisation en est dispensée, l'accès à la boîte mail étant supposé.
- Le changement depuis les réglages, qui exige le mot de passe actuel, vient en 3b-2
  ([ADR 0010](0010-mfa-codes-de-secours-et-alertes.md)).

### Configuration du serveur

- Les variables sont validées par Zod au premier usage, dans
  `apps/web/src/server/config/environment.ts`. Une erreur cite le nom des variables fautives,
  jamais leur valeur :
  - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` ;
  - `LUEUR_SERVER_SECRET` (base64 strict, 32 octets) ;
  - `LUEUR_SITE_URL` (base des liens envoyés par email) ;
  - `LUEUR_TRUST_PROXY` (obligatoire en production) et `LUEUR_TRUSTED_PROXY_HOPS` ;
  - `LUEUR_HIBP_API_URL` (https en production).
- Les formulaires sont validés par des schémas Zod **stricts** (`.strict()`) partagés avec le
  client (`packages/core/src/auth/schemas.ts`) : un champ inattendu est refusé (N7).

### Interface (Thibaut, 2026-11-29)

Pages sobres et provisoires, sans design system.

### Tests (Thibaut, 2026-11-29)

- Le job CI `e2e-web` démarre la pile Supabase locale, réduite à Postgres, GoTrue, PostgREST,
  Kong et Mailpit.
- Have I Been Pwned y est remplacé par un bouchon local.
- `http://127.0.0.1:3100/auth/callback**` est autorisée comme URL de retour locale.

## Alternatives écartées

- **Client Supabase dans le navigateur** : le refresh token serait lisible par un script injecté.
- **Cas d'usage d'authentification dans `packages/core`** (décision de Claude, 2026-11-29) : ils
  dépendent des actions serveur, des cookies httpOnly, de l'IP vue par le proxy et du secret du
  serveur, propres au site web ; l'app mobile parlera directement à GoTrue avec un stockage natif
  sécurisé (étape 10). Ce qui est partageable l'est déjà : schémas Zod dans `@lueur/core`,
  cryptographie dans `@lueur/crypto`. Les ports (`application/ports.ts`) permettront de déplacer
  une règle commune dans `packages/` si le mobile en a besoin.
- **Connexion Postgres directe depuis Next.js** pour les fonctions `private` : un secret de base
  de plus et un pool de connexions à gérer.
- **Lecture du verrou puis comptage en deux RPC** (première version) : des requêtes parallèles
  passaient toutes le contrôle avant d'être comptées (B2).
- **Envoi de l'email après la réponse (`after()`)** plutôt qu'une durée plancher : le flux PKCE
  pose son cookie vérificateur pendant l'appel à GoTrue ; après la réponse, ce cookie ne pourrait
  plus être posé et le lien reçu ne s'ouvrirait jamais.
- **SHA-1 recodé ou d'une autre bibliothèque** : ce serait une primitive maison, ou une
  dépendance cryptographique de plus. `node:crypto` est la référence de la plateforme.
- **Comparaison du MAC par `===` ou boucle maison** : temps dépendant des octets comparés, ou
  primitive maison.
- **Refus fermé pour Have I Been Pwned** : une panne d'un service tiers bloquerait toute
  inscription.
- **Exemption par cookie sans compteur propre** : un cookie volé permettrait un nombre illimité
  d'essais de mot de passe.
- **Codes à usage unique dans le lien au lieu de PKCE** : il aurait fallu modifier les gabarits
  d'emails de GoTrue, et un lien intercepté resterait utilisable dans un autre navigateur.
- **Cookies de session sans préfixe `__Host-`** (nom par défaut de `@supabase/ssr`) : un
  sous-domaine voisin pourrait en déposer.

## Conséquences

- Un lien reçu par email ne s'ouvre que dans le navigateur qui l'a demandé. L'interface le dit.
- Le serveur web doit recevoir ses variables de l'hébergeur, dont `SUPABASE_SERVICE_ROLE_KEY`,
  `LUEUR_SERVER_SECRET` et `LUEUR_TRUST_PROXY`. En local, `apps/web/scripts/local-supabase-config.mjs`
  lit `supabase status` et fournit un secret de développement fixe et public. Aucun fichier de
  secrets n'est utilisé.
- Une rotation de `LUEUR_SERVER_SECRET` invalide les cookies d'appareil et réinitialise de fait
  les compteurs. Les empreintes du journal ne sont plus rapprochables des nouvelles.
- Toute réponse d'inscription ou de demande de lien prend au moins 2,5 s, tout refus de connexion
  au moins 1 s : c'est le prix de la résistance à l'énumération par le temps.

### Limites assumées (détaillées dans SECURITY.md)

- **Temps de réponse** : le temps bcrypt de GoTrue est masqué par le plancher de 1 s, et l'envoi
  SMTP par celui de 2,5 s. Un envoi SMTP plus lent que le plancher redevient mesurable.
- **Limites par IP de GoTrue** (N2) : GoTrue voit l'IP du serveur Next.js, pas celle du client.
  Ses limites par IP (`sign_in_sign_ups`, `token_verifications`, etc.) agissent donc comme des
  plafonds globaux pour tout le site, à relever ou adapter à l'étape 9. Un 429 de
  `sign_in_sign_ups` à l'inscription est muet (réponse « email envoyé ») ; à la connexion, il
  donne « service indisponible ».
- **Cookies d'appareil après un changement de mot de passe** (N9) : ils ne sont pas révoqués. Ils
  restent valables 90 jours, mais n'ouvrent qu'une exemption du verrou par identifiant, avec leur
  propre compteur, et jamais une session.
- **Topologie des proxys de Scaleway** (Q2) : à confirmer à l'étape 9 pour fixer
  `LUEUR_TRUSTED_PROXY_HOPS`. Une valeur trop faible compterait l'IP d'un proxy (verrou global),
  une valeur trop forte laisserait le client choisir son IP.
- **`require_current_password`** ne s'applique pas à une session ouverte par lien magique ou par
  réinitialisation.
- **PKCE** : un lien ouvert dans un autre navigateur (par exemple l'application de messagerie du
  téléphone) échoue ; il faut le redemander depuis ce navigateur.
