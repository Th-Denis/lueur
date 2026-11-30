# 0008. Schéma des comptes, des clés et des appareils

- Statut : accepté (décisions validées par Thibaut le 2026-11-29)
- Date : 2026-11-29 (proposé le 2026-11-28, révisé après la relecture de sécurité)

## Contexte

L'étape 3 (authentification web, clés, phrase de récupération, appareils) a besoin de ses tables.
Décisions déjà validées par Thibaut : authentification par des actions serveur Next.js qui
appellent Supabase Auth ; verrouillage progressif et limitation de débit implémentés par Lueur
(aucune option payante de Supabase Cloud) ; ajout d'appareil par la phrase de récupération ;
MFA TOTP de Supabase. Le format de la sauvegarde des clés est figé par l'ADR 0007 (169 octets,
Argon2id 3 à 10 passes, 64 à 256 Mio, sel de 16 octets).

La section 6 des specs décrit une table `user_keys` unique, qui contiendrait à la fois les clés
publiques (à lire par les contacts dès l'étape 4) et la sauvegarde chiffrée (propriétaire seul).
Or la RLS filtre des lignes, pas des colonnes, et un `GRANT` par colonne vaut pour toutes les
lignes.

La relecture de sécurité de la première version a demandé, entre autres, qu'une session seule ne
suffise pas pour lire les données sensibles, que le pseudo ne soit plus écrit par le client, et
que la révocation d'un autre appareil exige une authentification récente. Ces décisions, validées
par Thibaut, sont intégrées ci-dessous. Les repères B1, N1 à N7 et Q1 à Q3 renvoient aux constats
de cette relecture ; ils sont repris dans les commentaires de la migration.

Migration : `supabase/migrations/20261128214349_accounts_keys_devices_audit.sql` ; dictionnaire :
[DATA_MODEL.md](../DATA_MODEL.md).

## Décision

### Décisions datées de Thibaut (2026-11-29)

| Décision                                                                                        | Détail ci-dessous          |
| ----------------------------------------------------------------------------------------------- | -------------------------- |
| Un appareil n'est « vérifié » qu'après avoir signé un défi serveur avec la clé du compte        | Session liée à un appareil |
| Amorçage des clés borné à 1 h, fenêtre ancrée sur la confirmation de l'email du **compte**      | Amorçage à l'inscription   |
| Inscription abandonnée réparable seulement après une preuve par email                           | Inscription abandonnée     |
| Voie A : la sauvegarde est remise au nouvel appareil par l'action serveur, la RLS reste stricte | Ajout d'un appareil        |
| Révoquer un autre appareil : premier facteur < 10 min (liste fermée), et `aal2` si MFA          | Appareils et révocation    |
| Changer un pseudo déjà choisi exige un appareil vérifié                                         | Pseudo                     |
| Limite de 10 nouveaux appareils par 24 h maintenue, risque assumé                               | Appareils, Conséquences    |
| `double_confirm_changes` activé et téléphone désactivé dans Supabase Auth, à ne pas changer     | Inscription abandonnée     |

Décisions prises en autonomie (Claude, 2026-11-29), dans le prolongement de celles de Thibaut :
pseudo d'un compte supprimé gelé 30 jours ; aucun rattachement d'une session à un appareil
détaché ; appareils détachés hors du plafond de 20 ; lien magique plafonné à 1 h par
identifiant ; fenêtre d'amorçage ancrée sur le compte, réinitialisation avec preuve par email
et session réservée (application de la décision « amorçage borné à 1 h »).

### Clés : deux tables

- `public.user_keys` : clés publiques seulement. Une ligne par jeu de clés (`id` UUID v7), un seul
  jeu actif par compte (index unique partiel sur `superseded_at IS NULL`). Les jeux remplacés sont
  conservés : les signatures déjà émises doivent rester vérifiables après une rotation.
- `public.user_key_backups` : sauvegarde chiffrée et `kdf_params`, 1-1 avec un jeu de clés,
  lisible par son seul propriétaire.
- **Immuabilité** : aucune modification des clés publiques, même par le propriétaire de la base
  (trigger) ; seule la mise à la retraite (`superseded_at`, une fois) est permise. Les clés
  publiques sont `UNIQUE` : un compte ne peut pas recopier celles d'un autre. La rotation sera une
  fonction dédiée et journalisée, plus tard ; elle n'est ouverte à aucun client en 3a.
- **Sauvegarde non modifiable par le client** : une session volée ne peut pas l'écraser pour priver
  le compte de sa récupération. Le changement de phrase passera par une fonction journalisée.
- `kdf_params` : domaine `jsonb` qui refuse ce que `@lueur/crypto` refuserait ; sel en
  hexadécimal minuscule (une seule écriture possible, contrairement aux variantes de base64).
- `user_keys.published_by_device_id` : appareil publieur, imposé par trigger à partir de la session
  de la requête, immuable. Il sert l'amorçage (voir plus bas).

### Session liée à un appareil actif et vérifié (B1, N7)

- `private.current_session_is_active_device()` est vraie si la session du JWT existe dans
  `auth.sessions`, appartient à `auth.uid()`, n'a pas dépassé `not_after` et est liée à un appareil
  non révoqué **et vérifié** (`devices.verified_at`) du compte. Elle est exigée par la RLS de
  `user_key_backups` (lecture, écriture), de `devices` (lecture, modification), de l'écriture de
  `user_keys` et de la modification de `profiles` (N3) ; les tables de photos l'exigeront aussi.
- Pourquoi : un appareil révoqué perd l'accès tout de suite, sans attendre l'expiration de son JWT
  (15 min), et un mot de passe volé ne suffit plus : sans la clé de signature du compte, l'appareil
  enregistré par le voleur reste non vérifié et ne lit rien.
- **Appareil vérifié = appareil prouvé** (Thibaut, 2026-11-29) : `verified_at` n'est posé que par
  `public.mark_device_verified(p_user_id, p_session_id)`, réservée à `service_role`, journalisée
  (`device_verified`) et idempotente. L'appareil est résolu en base à partir de la session (N3) ;
  session inconnue, d'un autre compte, appareil révoqué ou détaché : même erreur (P0002).
- L'action serveur de 3c l'appelle après avoir vérifié, avec `packages/crypto`, la signature
  Ed25519 d'un défi serveur par la clé de signature active du compte ; la base ne vérifie aucune
  signature (CLAUDE.md, règle 2).
- `verified_at` n'est jamais écrit par le client (aucun droit), ni modifié ni remis à NULL, même
  par le propriétaire de la base : le trigger n'admet que la mise à jour annoncée par
  `mark_device_verified` (paramètre de transaction `lueur.verifying_device_id`). Cette branche du
  trigger refuse toute autre colonne modifiée que `verified_at` et les horodatages techniques (N1),
  au cas où le paramètre serait posé par un autre chemin.
- **Fin de vie des sessions** (N4) : `not_after` ne reflète que les sessions SSO en GoTrue v2.198 ;
  la durée maximale et l'inactivité des sessions, que GoTrue évalue au renouvellement, ne sont pas
  reproduites en base. L'accès est de toute façon coupé à l'expiration du JWT (15 min), faute de
  renouvellement. À revoir si Lueur active ces réglages.
- **Session immuable** : un appareil naît lié à la session de la requête (obligatoire, existante,
  du même compte) et ne change jamais de session ; seules l'action `ON DELETE SET NULL` de GoTrue
  (reconnue par le trigger à ce que la session n'existe plus) et la révocation la remettent à NULL.
  Aucun client n'a de droit `UPDATE` sur `session_id`. Une reconnexion enregistre donc un nouvel
  appareil (et produit `device_registered`, donc une notification en 3b) ; aucune session volée ne
  peut se glisser en silence dans un ancien appareil détaché.
- L'insertion d'un appareil n'exige que la session de la requête ; la ligne de l'appareil de la
  session reste lisible (pour le `RETURNING` de l'insertion et pour sa propre révocation).

### Amorçage à l'inscription

- À l'inscription, la clé de signature du compte n'existe pas encore : aucun appareil ne peut se
  vérifier. Le premier jeu de clés et sa sauvegarde sont donc acceptés depuis un appareil
  enregistré **non vérifié**, uniquement si le compte n'a encore aucun jeu de clés (puis, pour la
  sauvegarde, que ce seul jeu), aucune sauvegarde et aucun appareil vérifié, même révoqué depuis
  (`private.current_session_may_bootstrap_keys`).
- **Amorçage borné** (Thibaut, 2026-11-29) :
  - seulement dans l'heure qui suit l'ouverture de la fenêtre du **compte**
    (`profiles.key_bootstrap_opened_at`, aucun droit client), ancrée par trigger sur la
    confirmation de l'email du compte, `coalesce(email_confirmed_at, created_at)` de `auth.users`,
    et non sur la création du profil ;
  - et dans l'heure qui suit l'enregistrement de l'appareil de la session ;
  - seul l'appareil qui a publié le premier jeu (`published_by_device_id`) peut en déposer la
    sauvegarde : une autre session non vérifiée ne peut pas la « squatter ».
- Pourquoi la fenêtre du compte : une borne par appareil ou par profil ne fermait rien, un appareil
  ou un profil neuf rouvrant la fenêtre d'un compte ancien resté sans clés. Un profil créé plus
  d'une heure après la confirmation trouve une fenêtre échue et passe par la réinitialisation.
- Course entre deux sessions non vérifiées : l'index unique du jeu actif fait échouer la seconde
  publication (23505).
- **Verrou commun** (N2) : la publication du premier jeu, `mark_device_verified` et
  `reset_abandoned_signup` prennent `FOR NO KEY UPDATE` sur le profil du compte avant tout autre
  contrôle ; la publication revérifie l'amorçage sous ce verrou (la politique RLS l'évalue avec
  l'instantané du début de l'instruction).

### Inscription abandonnée

- Au-delà de l'heure, `public.reset_abandoned_signup(p_user_id, p_session_id)` (`service_role`,
  journalisée `signup_reset`) exige, vérifiés en base :
  - une **preuve par email avant d'agir** : la session a été authentifiée par `otp` ou `magiclink`
    il y a moins de 10 minutes, d'après `auth.mfa_amr_claims` ;
  - une fenêtre d'amorçage échue ;
  - aucun appareil jamais vérifié (même révoqué).
- Elle supprime clés et sauvegarde, révoque tous les appareils sauf celui de la session de preuve
  (migration `20261129214500`, 3c-2 : le révoquer supprimait la session), supprime les autres
  sessions sans appareil et rouvre la fenêtre, **réservée à la session qui a fourni la preuve**
  (`profiles.key_bootstrap_session_id`, sans droit client, NULL à la création) : une autre session
  du même compte, ouverte avec un mot de passe volé, ne peut pas publier pendant la fenêtre
  rouverte.
- Pourquoi l'email : un tiers qui n'a que le mot de passe ne doit pas pouvoir effacer
  l'inscription puis la rouvrir pour y publier ses propres clés.
- **Hypothèses de cette preuve** (réglages validés par Thibaut le 2026-11-29) : le changement
  d'email exige la double confirmation, ancienne et nouvelle adresse (`double_confirm_changes`), et
  l'authentification par téléphone est désactivée (`sms.enabled = false`). Sinon, un tiers pourrait
  obtenir une entrée `otp` sans contrôler l'email du titulaire (GoTrue nomme `otp` aussi bien le
  code email que le code SMS). Ces réglages sont figés et commentés dans `supabase/config.jsonc`
  pour le local, et sont à reprendre à l'identique sur Supabase Cloud (étape 9).

### Ajout d'un appareil et ordre réel (3c)

- Inscription : profil, appareil (lié à la session, non vérifié), premier jeu de clés et
  sauvegarde (amorçage), défi signé avec la nouvelle clé, `mark_device_verified`.
- Ajout d'un appareil : enregistrement (non vérifié), remise de la sauvegarde par l'action
  serveur, restauration par la phrase de récupération, signature du défi, `mark_device_verified`.
- **Voie A** (Thibaut, 2026-11-29) : la RLS reste stricte (sauvegarde lisible par un appareil
  vérifié seulement) et l'action serveur appelle
  `public.deliver_key_backup(p_user_id, p_session_id)` (`service_role`) :
  - appareil résolu en base à partir de la session (existante, du compte, appareil non révoqué) ;
  - même erreur (P0002) pour une session inconnue, d'un autre compte, ou un appareil révoqué ou
    détaché ;
  - 5 remises par 24 h et par compte (`key_backup_delivery`) ; journal `key_backup_delivered`.
- Pourquoi c'est acceptable : la sauvegarde ne sert à rien sans la phrase (132 bits).

### Profils

- Clé primaire `user_id` (et non `id`) : elle vient de Supabase Auth (UUID v4), pas de
  `private.uuid_generate_v7()`.
- **Aucun trigger sur `auth.users`** : le profil est créé par l'utilisateur, sous RLS, à la fin de
  l'inscription (premier fuseau). Un trigger `SECURITY DEFINER` dans la transaction de Supabase
  Auth ferait échouer l'inscription sur des métadonnées invalides, avec une erreur opaque, et
  lirait des métadonnées fournies par le client.
- **Fuseau** : premier fuseau appliqué tout de suite (aucune case ne peut encore viser le compte) ;
  ensuite, l'utilisateur ne peut écrire que `timezone_pending`, et un trigger fixe l'échéance à
  `now() + 24 h` et journalise la demande. **Au plus une nouvelle demande par heure** (N4) ;
  annuler, revenir au fuseau en vigueur ou redemander la même valeur restent libres. La date de la
  dernière demande (`timezone_requested_at`) survit à l'annulation, sinon annuler puis redemander
  contournerait la limite : dénormalisation assumée, cohérence imposée par `CHECK`. Le fuseau
  effectif est calculé par une seule fonction, `private.effective_timezone`, que `can_access_item`
  réutilisera. Validation contre `pg_timezone_names` par un domaine.
- **Avatar chiffré reporté** : ni format (contexte de domaine), ni destinataires (contacts), ni
  stockage ne sont définis ; colonne additive plus tard.
- Lecture du profil et des clés publiques par les autres comptes : **reportée à l'étape 4**
  (contacts), par des politiques additives. En 3a, propriétaire seul : aucun compte ne peut lister
  les autres. Fait en 4a : voir l’[ADR 0013](0013-contacts-et-invitations.md) (vue
  `contact_profiles`, politique `user_keys_select_contacts`).

### Pseudo

- **Par action serveur seulement** : domaine `public.pseudo` (ASCII minuscule, chiffres, `_` et
  `-`, 3 à 30 caractères, contre les sosies Unicode), écrit uniquement par
  `public.set_pseudo(p_user_id, p_pseudo, p_session_id)`, exécutable par `service_role` seul.
- Elle valide, refuse un pseudo pris ou gelé (exactement la même erreur : 23505, « pseudo
  indisponible », sans DETAIL ; l'erreur d'unicité est interceptée et relevée à l'identique, N2),
  limite à 5 changements par 24 h et par compte (`private.auth_attempts`, opération
  `pseudo_change`), gèle l'ancien pseudo 30 jours au profit de son ancien titulaire
  (`private.released_pseudos`, purgeable) et journalise `pseudo_changed` sans le pseudo (le
  journal n'a aucun texte libre).
- **Changer un pseudo déjà choisi exige un appareil vérifié** (Thibaut, 2026-11-29) : la fonction
  résout en base l'appareil de `p_session_id` (session existante du compte, appareil non révoqué
  et vérifié ; 42501 générique sinon). Le premier choix reste permis sans appareil vérifié
  (l'inscription n'en a pas encore) ; `p_session_id` est alors facultatif.
- **Pseudo NULL jusqu'au choix** : plutôt qu'une création de profil par une fonction
  `service_role`, le profil reste créé par l'utilisateur sous RLS, sans pseudo, puis le pseudo est
  choisi par `set_pseudo`. Pourquoi : un seul chemin d'écriture du pseudo (mêmes règles pour le
  premier choix et les changements), et la création du profil reste une simple insertion contrôlée
  par la RLS. Prix : un profil peut exister sans pseudo ; il n'est alors pas invitable (étape 4),
  et l'interface doit demander le pseudo avant d'aller plus loin.
- **Gel du pseudo d'un compte supprimé** (décision en autonomie, 2026-11-29) : même gel de 30 jours (trigger
  `AFTER DELETE` sur `profiles`), pour qu'aucun tiers ne reprenne aussitôt le pseudo connu des
  proches d'un compte disparu.
- **Course sur un même pseudo** (N1) : `set_pseudo` et la suppression de profil prennent, avant
  tout contrôle, un verrou consultatif de transaction
  (`pg_advisory_xact_lock(hashtextextended(pseudo, 0))`) sur l'ancien et le nouveau pseudo, dans
  l'ordre trié (`private.lock_pseudos`). Sans lui, un tiers qui vérifie le gel pendant que le
  titulaire quitte le pseudo dans une transaction encore ouverte l'obtiendrait au COMMIT.

### Appareils et révocation

- `public.devices` est lié à `auth.sessions` (clé étrangère `ON DELETE SET NULL`) : une
  déconnexion détache l'appareil. Table de GoTrue, identique en auto-hébergement.
- **Révocation par une simple mise à jour sous RLS** (`revoked_at`) : un trigger
  `SECURITY DEFINER` supprime la session (et ses refresh tokens, en cascade) et journalise. Pas
  besoin de `service_role` ni d'une fonction exposée. La révocation est définitive ; la ligne reste
  pour l'historique.
- **Révoquer son propre appareil** (vérifié ou non) reste toujours libre.
- **Révoquer un autre appareil** exige, sinon refus 42501 sans détail :
  - un appareil courant vérifié ;
  - une authentification de **premier facteur** de moins de 10 minutes : plus récent `timestamp`
    du claim `amr` parmi une liste fermée de méthodes, `password`, `otp`, `magiclink`, `oauth`,
    `sso/saml` (Thibaut, 2026-11-29) ;
  - en plus, `aal2` si le compte a un facteur MFA vérifié
    (`auth.mfa_factors.status = 'verified'`). `aal2` seul ne suffit pas (Thibaut, 2026-11-29) :
    une session aal2 ancienne et volée ne doit pas révoquer les autres appareils.
  - Note du 2026-11-30 : depuis 3d, le premier facteur récent peut aussi être une preuve de
    réauthentification de moins de 10 minutes attachée à la session du JWT, vérifiée en base
    (mot de passe, et TOTP si MFA) ; la condition `aal2` reste inchangée
    ([ADR 0012](0012-gestion-des-appareils-et-reauthentification.md)).
- Pourquoi : une session volée ne doit pas pouvoir déconnecter les appareils légitimes de la
  victime. Pourquoi une liste fermée : une session volée peut enrôler son propre TOTP en aal1
  (`POST /factors`) et obtenir une entrée `amr` « totp » toute fraîche, puis passer en aal2.
  Méthodes relevées dans le binaire GoTrue v2.198 et exclues : `totp`, `mfa/phone`,
  `mfa/webauthn`, `recovery`, `invite`, `email/signup`, `email_change`, `token_refresh`,
  `anonymous`, `web3`, `oauth_provider/authorization_code`, et toute méthode inconnue.
- Structure des claims vérifiée sur le GoTrue local (v2.198.0). Hypothèse confirmée par les tests
  e2e de 3b-1 : GoTrue recalcule `amr` à chaque renouvellement depuis `auth.mfa_amr_claims`, si
  bien qu'un jeton renouvelé ne rajeunit pas l'authentification.
- **Limites** (N4) : au plus 20 appareils actifs (non révoqués et liés à une session) et 10
  nouveaux par 24 h glissantes (révoqués et détachés compris, sinon révoquer et recréer en boucle
  contournerait le plafond), comptés sous verrou du profil (`FOR NO KEY UPDATE`) contre deux
  insertions concurrentes.
- **Appareils détachés hors du plafond** (décision en autonomie, 2026-11-29) : un appareil détaché ne peut plus
  servir, et le compter bloquerait l'utilisateur après 20 déconnexions (sans appareil actif, la RLS
  l'empêcherait aussi de révoquer les anciens).
- **Limite de 10 nouveaux appareils par 24 h maintenue** (Thibaut, 2026-11-29), avec son risque
  assumé (voir les conséquences).
- **Aucun rattachement d'une session à un appareil détaché** (décision en autonomie, 2026-11-29) : « la session
  d'un appareil ne change jamais » inclut le passage de NULL à une session ; une reconnexion crée
  un nouvel appareil.
- Heure du serveur pour `created_at`, `last_seen_at`, `verified_at` et `revoked_at`, quelle que
  soit la valeur envoyée.

### Journal de sécurité

- `audit.audit_log` : aucun droit pour les rôles de l'API, écriture par
  `private.record_audit_event` (`service_role`) et par des triggers ou fonctions en base.
- **Ajout seul** imposé par trigger, même au propriétaire de la table, sauf purge des lignes de
  plus d'un an (`private.audit_retention()`).
- **Date imposée** (`created_at = now()` par trigger `BEFORE INSERT`, même pour le propriétaire) :
  une ligne antidatée pourrait sinon être purgée aussitôt, une ligne postdatée échapper à la purge.
- `actor_id` et `target_id` sans clé étrangère : le journal survit à la suppression d'un compte et
  reste conservé 1 an après chaque événement (intérêt légitime : enquête après un incident).
  `target_id` est un UUID, pas un texte libre. `ip_hash` : empreinte à clé secrète.
- Toutes les actions de l'étape 3 sont créées d'emblée dans l'enum : une valeur ajoutée plus tard
  ne pourrait pas être retirée par un retour arrière.

### Tentatives d'authentification

- `private.auth_attempts` : un compteur par (opération, identifiant ou IP, empreinte), avec fenêtre
  de comptage et verrouillage progressif (durée doublée à chaque récidive, plafonnée). Une ligne
  par sujet : la table reste bornée, contrairement à un journal d'événements.
- **Oubli** : un compteur n'est remis à zéro (et purgé) que lorsque
  `greatest(last_attempt_at, locked_until) <= now() - 24 h`. Avec la seule dernière tentative, un
  verrou de 24 h (plafond de l'inscription) se terminait au moment de l'oubli, et la récidive
  repartait d'1 h : le plafond était neutralisé.
- **Réinitialisation du mot de passe plafonnée à 1 h** (N2), par identifiant et par IP.
- **Lien magique plafonné à 1 h par identifiant** (décision en autonomie, 2026-11-29), pour la même raison : un
  tiers qui connaît l'email retarde la connexion par lien d'au plus 1 h. Par IP, le plafond de
  24 h ne pénalise que l'IP fautive.
- Règles en base (`private.auth_attempt_policy`), testées en pgTAP.
- Accès uniquement par des fonctions `SECURITY DEFINER` exécutables par `service_role`.
- Les sujets sont hachés par le serveur applicatif avec une clé secrète (BLAKE2b-256 à clé de
  libsodium, via `packages/crypto`), jamais en base, et comptés qu'un compte existe ou non. Seule
  exception : `pseudo_change` et `key_backup_delivery` par compte, hachés en base (SHA-256 de
  l'identifiant du compte, qui n'est pas une donnée à protéger d'une recherche exhaustive).

## Alternatives écartées

- **Une seule table `user_keys`** avec une vue des clés publiques : une vue `SECURITY DEFINER`
  contourne la RLS (signalée par le linter de Supabase) ; une fonction dans `private` n'est pas
  exposée par l'API.
- **`kdf_params` en colonnes typées** : plus strict, mais la forme JSON est celle du paquet crypto
  et des specs ; le domaine apporte la même garantie.
- **Trigger de création de profil** : voir « Profils ».
- **Création du profil par une fonction `service_role`** (pseudo obligatoire dès la création) :
  deux chemins d'écriture du pseudo à garder cohérents, et une création de profil qui ne passe plus
  par la RLS.
- **Sauvegarde lisible sous RLS par un appareil non vérifié** (pour l'ajout d'un appareil) :
  écartée au profit de la voie A, pour qu'aucune session non vérifiée ne lise la sauvegarde par
  l'API sans les contrôles de l'action serveur (débit, notification).
- **Fenêtre d'amorçage par appareil ou par profil** : un appareil ou un profil neuf la rouvrait.
- **Fonction `revoke_device` appelée par `service_role`** : inutile, la mise à jour sous RLS suffit.
- **`aal2` seul pour révoquer un autre appareil** : une session aal2 ancienne et volée suffirait.
- **Rattacher une nouvelle session à un appareil détaché** : une session volée s'installerait dans
  un appareil connu sans produire d'événement « nouvel appareil ».
- **Journal d'événements pour les tentatives** (une ligne par essai) : volume non borné, requêtes
  de comptage plus coûteuses.
- **Limites de débit de Supabase Auth seules** : insuffisantes pour un verrouillage par
  identifiant, et en partie propres au cloud.
- **Date de la dernière demande de fuseau lue dans le journal** : évite la colonne dénormalisée,
  mais fait dépendre une règle métier d'un journal de sécurité.

## Conséquences

- Les actions serveur atteignent les fonctions `private` (tentatives, journal) par des
  **enveloppes `public` réservées à `service_role`** (voie choisie en 3b-1 par Thibaut le
  2026-11-29, [ADR 0009](0009-authentification-web-serveur.md), migration 20261129135755) :
  PostgREST n'expose que `public` (`set_pseudo`, `mark_device_verified`, `deliver_key_backup` et
  `reset_abandoned_signup`, elles, y sont déjà).
- Le jeton d'accès d'une session révoquée reste valable jusqu'à son expiration, mais ne donne plus
  accès aux données sensibles (B1).
- Le verrouillage par identifiant permet à un tiers de bloquer temporairement un compte : la
  connexion, **la réinitialisation du mot de passe** (N2) et **la connexion par lien magique**,
  chacune au plus 1 h ; c'est le prix de l'absence d'énumération. L'exemption par cookie
  d'appareil (un appareil déjà connu échappe au verrou par identifiant) est en place depuis 3b-1
  pour la connexion par mot de passe (ADR 0009).
- `set_pseudo` ne compte que les changements réussis (une erreur annule la transaction, compteur
  compris).
- Une reconnexion crée un nouvel appareil ; les lignes détachées s'accumulent (au plus 10 par
  24 h) comme historique, révocables (avec authentification récente) ; une purge pourra venir plus
  tard.
- **Risque assumé** (limite de 10 nouveaux appareils par 24 h) : un utilisateur qui se reconnecte
  plus de 10 fois en 24 h, ou un tiers qui connaît son mot de passe et épuise cette limite, le
  prive d'accès aux données sensibles jusqu'à 24 h.
- **Session volée et routes de GoTrue** (Q1, risque) : une session volée peut, par GoTrue
  directement, supprimer les autres sessions du compte (déconnexion `scope=others` ou `global`,
  changement de mot de passe sans le mot de passe actuel) et pousser ainsi la victime à se
  reconnecter jusqu'à épuiser la limite de 10 nouveaux appareils par 24 h. La base ne voit pas ces
  appels. Atténué en 3b-1 par `require_current_password` (mot de passe actuel exigé, sauf session
  ouverte par lien magique ou réinitialisation). L'étape 3b-2 a étudié le reste : risque accepté
  pour la bêta, filtrage par le proxy de l'auto-hébergement
  ([ADR 0010](0010-mfa-codes-de-secours-et-alertes.md)).
- **Révoquer un autre appareil, parcours réel** (N4) : depuis un appareil vérifié, il faut une
  authentification de premier facteur de moins de 10 minutes. Un utilisateur dont la session est
  ancienne se reconnecte donc : la reconnexion crée une nouvelle session, donc un nouvel appareil
  (consommant une place sur les 10 par 24 h), qui doit être vérifié par la phrase de récupération
  (remise de la sauvegarde, restauration, défi signé) avant de pouvoir révoquer, dans les 10
  minutes qui suivent la connexion. À améliorer en 3d. Note du 2026-11-30 : amélioré en 3d, une
  réauthentification par mot de passe (et TOTP si MFA) sur la session courante suffit désormais,
  sans nouvelle session ([ADR 0012](0012-gestion-des-appareils-et-reauthentification.md)).
- **Premier jeu de clés usurpé** (risque résiduel de l'amorçage) : un tiers qui détient le mot de
  passe pendant l'inscription, avant la publication des clés du titulaire, pourrait publier son
  propre premier jeu et faire vérifier son appareil. Le titulaire le constate (échec de sa propre
  publication) ; l'interface de 3c doit alors arrêter le parcours et alerter.
- **Journal et RGPD** : le journal d'un compte supprimé est conservé jusqu'à 1 an ; à mentionner
  dans la politique de confidentialité et dans l'export des données. Son immuabilité ne résiste
  ni au propriétaire de la base (qui peut retirer les triggers) ni au retour arrière de la
  migration, qui le supprime.
- Les clés étrangères et lectures vers `auth.sessions`, `auth.refresh_tokens`, `auth.mfa_factors`,
  `auth.mfa_amr_claims` et `auth.users` lient le schéma à GoTrue : `000_schema_guards` vérifie leur
  structure attendue, à revérifier à chaque mise à jour de Supabase Auth.
- Un compte qui perd sa phrase et tous ses appareils ne peut pas encore republier de clés : la
  rotation viendra avec sa fonction dédiée.

## À faire en 3b

État au 2026-11-29 : 3b-1 (authentification web) livrée, décisions dans
l'[ADR 0009](0009-authentification-web-serveur.md) ; 3b-2 (MFA, codes de secours, alertes)
livrée, décisions dans l'[ADR 0010](0010-mfa-codes-de-secours-et-alertes.md). Seul le filtrage des
routes de GoTrue reste à faire, avec l'auto-hébergement.

Fait en 3b-1 :

- **Accès aux fonctions `private`** depuis les actions serveur : enveloppes `public` réservées à
  `service_role` (voir les conséquences et l'ADR 0009).
- **Pseudo, comptage par IP et validation** : l'action serveur valide le pseudo par Zod, puis
  réserve une tentative par IP (`public.consume_auth_attempt('pseudo_change', 'ip', …)`) dans sa
  propre transaction, avant l'appel à `set_pseudo`, contre l'exploration des pseudos (`23514`
  couvre à la fois un format invalide et la limite de changements atteinte).
- **Cookie d'appareil** : exemption du verrou par identifiant pour un appareil déjà connu, avec
  un compteur propre à chaque cookie.
- **Routes de GoTrue, première parade** (Q1) : `require_current_password` activé (le mot de passe
  actuel est exigé pour `PUT /user`, sauf session ouverte par lien magique ou réinitialisation).
- **Renouvellement et `amr`** : confirmé par les tests e2e de 3b-1, le claim `amr` d'un jeton
  renouvelé garde la date de la dernière authentification réelle ; un simple renouvellement ne
  « rajeunit » donc pas l'authentification exigée pour révoquer un autre appareil (voir « À faire
  en 3c »).

Fait en 3b-2 (détail et raisons : [ADR 0010](0010-mfa-codes-de-secours-et-alertes.md)) :

- **MFA** (Q2) : l'activation ET le retrait d'un TOTP exigent une authentification de premier
  facteur de moins de 10 minutes (le retrait exige en plus `aal2`) ; alerte native de GoTrue à
  chaque ajout ou retrait de facteur.
- **Codes de secours MFA** : 10 codes de 60 bits, empreintes BLAKE2b à la clé
  `mfa-recovery-code` du serveur (ADR 0009) ; un code utilisé retire le TOTP et prévient le
  titulaire.
- **Changement de mot de passe depuis les réglages**, avec le mot de passe actuel vérifié par
  GoTrue et compté comme une tentative de connexion.
- **Emails de notification** sans contenu ni lien (règle 10) : alertes natives de GoTrue (mot de
  passe, adresse, facteur ajouté ou retiré) et emails du serveur web (code de secours utilisé,
  facteur inconnu retiré, déconnexion de tous les appareils).
- **Routes de GoTrue détournables** (Q1) : étude faite. Sur Supabase Cloud, aucun filtrage n'est
  possible ; le risque est accepté et documenté pour la bêta (SECURITY.md, limites assumées).

Reste, avec l'auto-hébergement (avant l'application mobile, étape 10, et toute bêta publique) :

- **Filtrage des routes de GoTrue** par le proxy de l'auto-hébergement, pour les requêtes venues
  de l'extérieur : `/token`, `/factors*`, `/logout` avec une portée autre que `local`, et
  `PUT /user`. Seul le serveur web les appellera.

## À faire en 3c

État au 2026-11-29 : l'étape 3c est découpée en deux PR (décision de Thibaut). 3c-1
(inscription) et 3c-2 (nouvel appareil par la phrase, inscription abandonnée, premier jeu usurpé)
sont livrées ; décisions dans l'[ADR 0011](0011-cles-web-coffre-local-et-defi-signe.md).

Fait en 3c-1 (détail et raisons : [ADR 0011](0011-cles-web-coffre-local-et-defi-signe.md)) :

- **Identité de la requête** (N3), pour `set_pseudo` (depuis 3b-1) et `mark_device_verified` :
  l'action serveur tire `user_id` et `session_id` du JWT vérifié côté serveur, jamais du corps de
  la requête ; aucune fonction ne reçoit d'identifiant d'appareil. Le défi signé est vérifié avec
  ce même compte et cette même session.
- **Défi signé** : table `private.device_challenges` et enveloppes `service_role`
  (`issue_device_challenge`, `consume_device_challenge`, migration `20261129193216`). Défi de
  32 octets tiré par libsodium côté serveur, lié au compte **et à la session** (donc à l'appareil
  de la session), valable 5 minutes, à usage unique, consommé avant la vérification Ed25519 par la
  clé de signature active, puis `mark_device_verified`. Compteur `device_verification` par IP et
  par compte.
- **Premier jeu usurpé, partie interface** : si un **autre** jeu de clés est déjà publié, le
  parcours s'arrête (`key_set_exists`) et un message alerte le titulaire. L'email d'alerte reste
  pour 3c-2.

Fait en 3c-2 (détail : [ADR 0011](0011-cles-web-coffre-local-et-defi-signe.md), section 3c-2) :

- **Identité de la requête** (N3), pour `deliver_key_backup` et `reset_abandoned_signup` : même
  règle que ci-dessus.
- **Preuve par email** : les tests e2e de 3b-1 confirment que GoTrue écrit `magiclink` pour une
  connexion par lien magique et `recovery` pour un lien de réinitialisation du mot de passe ; ils
  confirment aussi que le claim `amr` ne rajeunit pas au renouvellement du jeton. Conséquences
  pour 3c :
  - `reset_abandoned_signup` accepte `otp` ou `magiclink`, pas `recovery` : l'action serveur de
    réinitialisation d'une inscription abandonnée doit faire passer le titulaire par une
    connexion par **lien magique** (ou par code) juste avant, et non par un lien de
    réinitialisation du mot de passe ;
  - « session ouverte par lien magique, renouvelée après 10 minutes : réinitialisation
    refusée » : couvert par pgTAP (021 : preuve de plus de 10 minutes refusée) et par les e2e de
    3b-1 (le renouvellement du jeton ne rajeunit pas `amr`) ; un e2e de bout en bout
    demanderait d'attendre 10 minutes réelles.
- **Remise de la sauvegarde** (`deliver_key_backup`) : email sans contenu au titulaire avant ou à
  chaque remise ; jamais de log, de Sentry ni de message d'erreur contenant la sauvegarde ou son
  contenu (CLAUDE.md, règle 5) ; comptage par IP dans l'action serveur
  (`consume_auth_attempt('key_backup_delivery', 'ip', …)`).
- **Inscription abandonnée** (`reset_abandoned_signup`) : email sans contenu au titulaire après la
  réinitialisation.
- **Premier jeu usurpé** : l'arrêt du parcours et le message (3c-1), l'email d'alerte et le
  signal technique `key_set_conflict` (3c-2). Reprendre un compte dont le jeu usurpé a été
  vérifié reste hors de portée de la reprise par lien (support, puis suppression de compte à une
  étape ultérieure).
- **Email « nouvel appareil »** (ADR 0011) : envoyé à la remise de la sauvegarde par la phrase ;
  la vérification automatique d'une nouvelle session par le coffre local du même navigateur
  n'est que journalisée (`device_verified`).

## À faire en 3d

État au 2026-11-30 : fait, décisions dans
l'[ADR 0012](0012-gestion-des-appareils-et-reauthentification.md).

- **Réauthentification sans nouvelle session** pour révoquer un autre appareil (mot de passe
  saisi à nouveau sur l'appareil courant, plus le code TOTP si MFA), pour éviter le coût décrit
  dans les conséquences (nouvel appareil, place consommée sur les 10 par 24 h, vérification par la
  phrase). Fait : session de preuve vérifiée et supprimée en base
  (`public.record_session_reauthentication`), preuve de 10 minutes attachée à la session courante
  et acceptée par `private.request_is_recently_authenticated()`.

## À faire à l'étape 8 (durcissement)

- Planifier les purges `private.purge_audit_log`, `private.purge_auth_attempts` et
  `private.purge_released_pseudos` (`service_role`).
- Mentionner la conservation du journal après la suppression du compte dans la politique de
  confidentialité et dans l'export des données.

## À faire à l'étape 9 (bêta)

- Reprendre sur Supabase Cloud les réglages dont dépend la preuve par email : double confirmation
  du changement d'email, authentification par téléphone désactivée (identiques à
  `supabase/config.jsonc`).
- Vérifier sur Supabase Cloud (N6) que le rôle `postgres`, propriétaire des fonctions
  `SECURITY DEFINER`, a `REFERENCES` et `DELETE` sur `auth.sessions` et `SELECT` sur
  `auth.mfa_factors` et `auth.mfa_amr_claims` (clé étrangère des appareils, révocation,
  authentification récente, preuve par email).
- Ajouts de 3b-1 ([ADR 0009](0009-authentification-web-serveur.md)) :
  - **limites par IP de GoTrue** : GoTrue voit l'IP du serveur Next.js ; ses limites par IP
    (`sign_in_sign_ups`, `token_verifications`…) agissent comme des plafonds globaux, à relever ou
    à adapter ;
  - **topologie des proxys de Scaleway** (Q2) : confirmer combien de proxys complètent
    `X-Forwarded-For` et fixer `LUEUR_TRUSTED_PROXY_HOPS` en conséquence ;
  - **`require_current_password`** (et `secure_password_change`) à reprendre à l'identique sur
    Supabase Cloud, comme les URL de retour autorisées de production ;
  - **variables d'environnement du serveur** à fournir par l'hébergeur, sans fichier de secrets :
    `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `LUEUR_SERVER_SECRET`,
    `LUEUR_SITE_URL`, `LUEUR_TRUST_PROXY`, `LUEUR_TRUSTED_PROXY_HOPS` et, au besoin,
    `LUEUR_HIBP_API_URL`.
