# Modèle de données

Dictionnaire de données de la base Postgres (Supabase). Il est tenu à jour dans la même PR que
chaque migration (CLAUDE.md, section « Données »). Les commentaires `COMMENT ON` en base font foi ;
ce document les rassemble et explique les conventions.

> État actuel : **comptes, clés et appareils** (étape 3a,
> [ADR 0008](adr/0008-schema-comptes-cles-appareils.md)), enveloppes des actions serveur (3b-1) et
> **MFA TOTP avec codes de secours** (3b-2), **défis de vérification des appareils** (3c-1),
> reprise d'une inscription abandonnée qui conserve l'appareil de la session de preuve (3c-2),
> réauthentification sans nouvelle session (3d), **contacts et invitations** (4a, schéma ; 4b,
> actions serveur), **vérification signée des clés d'un contact** (4c), **calendriers, items, clés
> d'items et bucket des fichiers chiffrés** (5b, schéma et fonctions ;
> [ADR 0015](adr/0015-calendriers-items-stockage.md)). Les écrans et actions serveur des
> calendriers et de leurs destinataires sont en place depuis 5c-1, sans changement de schéma
> ([ADR 0016](adr/0016-ecrans-calendriers-web.md)) ; ceux des photos depuis 5c-2, sans
> changement de schéma ([ADR 0017](adr/0017-envoi-des-photos-web.md)) ; la révélation (Edge
> Function, URL signée de 60 s) à l'étape 6 ; les **notifications du jour de révélation** (7b-1,
> planification et préférence email ; [ADR 0020](adr/0020-notifications-email.md)) et leurs
> **abonnements web push** (7b-2, [ADR 0021](adr/0021-notifications-web-push.md)). Depuis
> l'[ADR 0032](adr/0032-sauvegarde-des-cles-par-passkey.md), les clés privées ont aussi une
> **sauvegarde par passkey** (WebAuthn PRF, `public.user_key_passkey_backups`). Depuis
> l'ADR 0047, un nouvel appareil peut aussi recevoir les clés d'un appareil déjà vérifié **par QR
> code** (`public.device_transfers`, relais chiffré de bout en bout). Depuis l'ADR 0051, le
> **volume** livré à un compte est borné à 1 Gio par 24 h glissantes
> (`private.download_volume_buckets`). Le modèle cible
> est décrit dans [SPECS.md](SPECS.md), section 6.

## Schémas

| Schéma    | Rôle                                                                | Exposé par l'API | Accès                                                                    |
| --------- | ------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------ |
| `public`  | Tables lues et écrites par les clients, toujours sous RLS           | Oui (PostgREST)  | GRANT explicite par table ; aucun droit par défaut                       |
| `private` | Fonctions et données internes                                       | Non              | `USAGE` pour `authenticated` et `service_role`, `EXECUTE` au cas par cas |
| `audit`   | Journal de sécurité, en ajout seul, écrit par des fonctions serveur | Non              | `USAGE` pour `service_role` uniquement                                   |

## Écarts avec la section 6 des specs

Décidés à l'étape 3a ([ADR 0008](adr/0008-schema-comptes-cles-appareils.md)) :

| Specs                              | Schéma réel                                                           | Raison                                                                                                                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `profiles.id`                      | `profiles.user_id`                                                    | Identifiant attribué par Supabase Auth (UUID v4), pas par `uuid_generate_v7()`                                                                                                             |
| `profiles.pseudo` (obligatoire)    | `profiles.pseudo` NULL jusqu'au choix                                 | Écrit uniquement par `public.set_pseudo` (action serveur), après la création du profil                                                                                                     |
| (aucun champ prévu)                | `profiles.timezone_requested_at`                                      | Limite d'une demande de fuseau par heure, qui doit survivre à une annulation                                                                                                               |
| `profiles.avatar_chiffré`          | Reporté                                                               | Aucun format chiffré ni destinataire défini pour un avatar ; ajout additif plus tard                                                                                                       |
| `user_keys` (une table)            | `user_keys` (clés publiques) + `user_key_backups`                     | Lecteurs différents : contacts pour les clés publiques, propriétaire seul pour la sauvegarde                                                                                               |
| `user_keys` : une ligne par compte | `user_keys.id`, un seul jeu actif par compte                          | Historique des jeux remplacés : les signatures déjà émises restent vérifiables                                                                                                             |
| `audit_log.target`                 | `audit_log.target_id` (UUID)                                          | Un texte libre pourrait recevoir une donnée sensible                                                                                                                                       |
| (aucune table prévue)              | `private.auth_attempts`                                               | Verrouillage progressif et limitation de débit implémentés par Lueur (7 bis)                                                                                                               |
| (aucune table prévue)              | `private.released_pseudos`                                            | Gel de 30 jours d'un pseudo libéré, contre l'usurpation d'un pseudo connu des proches (invitations)                                                                                        |
| (aucune table prévue)              | `private.mfa_enrollments`                                             | Facteurs TOTP enrôlés par le parcours de Lueur ; tout autre facteur vérifié est inconnu (3b-2)                                                                                             |
| (aucune table prévue)              | `private.mfa_recovery_codes`                                          | Codes de secours MFA (10 par enrôlement), empreintes à clé seulement (3b-2)                                                                                                                |
| `contacts.status`                  | `public.contact_invitations` (statut, expiration)                     | Seules les relations acceptées sont des contacts ; l'attente est une invitation orientée (4a)                                                                                              |
| `contacts.verified_fingerprint`    | `contacts.verified_key_id` + `verification_signature` + `verified_at` | 4c : signature Ed25519 du propriétaire, revérifiée par son client (état « vérifié » infalsifiable par le serveur) ; référence au jeu plutôt qu'une copie des clés (3NF, rotation détectée) |
| (aucune vue prévue)                | `public.contact_profiles` (user_id, pseudo)                           | Les autres comptes ne voient que le pseudo, jamais le fuseau : la RLS filtre des lignes (4a)                                                                                               |
| `calendars.titre_chiffré`          | `calendars.owner_sealed_title` + `calendar_recipients.sealed_title`   | 5b : titre scellé **par membre** (304 octets, `crypto_box_seal` d'un titre rempli à 256 octets) et signé par le propriétaire ; chaque copie dépend du seul couple (calendrier, membre)     |
| `calendar_recipients` (2 colonnes) | + `owner_id`, `sealed_title`, `title_signature`                       | 5b : `owner_id` dupliqué porte les clés étrangères composites (destinataire = contact du propriétaire, en cascade) ; copie du titre du destinataire                                        |
| `items.storage_path`               | Aucun (chemin déduit, `private.item_media_object_name`)               | 5b : `{calendar_id}/{item_id}/{revision}/photo` et `/thumbnail` ; une colonne serait redondante (3NF) et pourrait recevoir une donnée lisible                                              |
| `items` (un fichier)               | `photo_hash`, `thumbnail_hash`, `photo_size`, `thumbnail_size`        | 5b : photo et miniature chiffrées à part (ADR 0007) ; tailles vérifiées dans le stockage à la confirmation de l'envoi                                                                      |
| (aucun champ prévu)                | `items.status` (`pending`, `ready`)                                   | 5b : envoi en deux temps ; un item en attente n'est visible que de son expéditeur                                                                                                          |
| `item_keys` (4 colonnes)           | + `item_revision`                                                     | 5b : clé étrangère composite `(item_id, item_revision)` → `items (id, revision)` en `ON UPDATE RESTRICT` : aucune clé d'une révision remplacée ne survit                                   |
| Identifiants générés par la base   | `calendars.id`, `items.id` fournis par le client (UUID v7 vérifié)    | 5b : le client signe le titre avec l'identifiant du calendrier et lie le chiffré et la signature d'un item à son identifiant avant le premier appel                                        |
| (aucune table prévue)              | `public.user_key_passkey_backups`                                     | ADR 0032 : seconde sauvegarde des mêmes clés privées, chiffrée par la sortie PRF d'une passkey (au plus 5 par compte), à côté de la sauvegarde par phrase                                  |
| (aucune table prévue)              | `public.device_transfers`                                             | ADR 0047 : relais éphémère (5 minutes) des clés privées d'un appareil vérifié vers un nouvel appareil par QR code, chiffrées de bout en bout (crypto_kx), effacées dès leur relève         |

## Session liée à un appareil actif et vérifié (B1, N7)

Une session Supabase Auth ne suffit pas pour accéder aux données sensibles : la session de la
requête doit être liée à un appareil actif **et vérifié**. La règle est écrite à un seul endroit,
`private.current_session_is_active_device()`, vraie si la session du JWT (claim `session_id`) :

1. existe dans `auth.sessions` et appartient à `auth.uid()` ;
2. n'a pas dépassé sa fin de vie : `auth.sessions.not_after` (posé par GoTrue) et la durée de vie
   de Lueur, `private.session_expires_at` (90 jours au plus depuis l'ouverture, 30 jours au plus
   sans renouvellement ; [ADR 0050](adr/0050-duree-des-sessions.md), voir ci-dessous) ;
3. est liée à une ligne de `public.devices` non révoquée du même compte ;
4. dont `verified_at` est renseigné : l'appareil a prouvé détenir la clé de signature active du
   compte (signature Ed25519 d'un défi serveur, vérifiée par l'action serveur avec
   `packages/crypto`, puis `public.mark_device_verified`).

Conséquences : un appareil révoqué perd l'accès **immédiatement**, même si son jeton d'accès n'a
pas expiré (sa session est supprimée) ; une session ouverte mais non enregistrée comme appareil
(par exemple un mot de passe volé utilisé depuis un script) ne lit rien tant qu'elle n'a pas créé
d'appareil, ce qui est journalisé et limité à 10 par 24 h.

Elle est exigée par la RLS de `user_key_backups` (lecture, écriture), de `devices` (lecture,
modification), de l'écriture de `user_keys` et de la modification de `profiles` (N3), et depuis 4a
par la lecture de `contact_invitations`, de `contacts`, de la vue `contact_profiles` et des clés des
contacts (`user_keys_select_contacts`), et depuis 5b par la lecture de `calendars`,
`calendar_recipients`, `items` et `item_keys` (à côté de `can_access_item`) et par
`public.calendar_item_slots`.

**Amorçage à l'inscription** (`private.current_session_may_bootstrap_keys(p_max_key_sets)`) :
depuis un appareil enregistré mais non vérifié, seuls le premier jeu de clés (le compte n'en a
aucun) et sa sauvegarde sont acceptés, tant que le compte n'a aucun appareil vérifié (même révoqué
depuis) ni aucune sauvegarde. L'amorçage est borné :

- dans le temps : pendant l'heure qui suit l'ouverture de la fenêtre du **compte**
  (`profiles.key_bootstrap_opened_at`), ancrée par trigger sur la confirmation de l'email,
  `coalesce(email_confirmed_at, created_at)` de `auth.users`, et non sur la création du profil ;
  et pendant l'heure qui suit l'enregistrement de l'appareil de la session. Un appareil neuf ou un
  profil tardif sur un compte ancien ne rouvre rien ;
- à une session après une réinitialisation : seule la session désignée par
  `profiles.key_bootstrap_session_id` peut amorcer (NULL à la création : toute session du compte) ;
- à un appareil pour la sauvegarde : seul l'appareil qui a publié le premier jeu
  (`user_keys.published_by_device_id`) peut la déposer.

Deux sessions non vérifiées qui publient chacune un « premier » jeu : l'index unique du jeu actif
fait échouer la seconde (23505). La publication prend le verrou du compte (`FOR NO KEY UPDATE` sur
le profil) et revérifie l'amorçage sous verrou, comme `mark_device_verified` et
`reset_abandoned_signup` prennent ce même verrou avant tout contrôle.

**Inscription abandonnée** : `public.reset_abandoned_signup(p_user_id, p_session_id)` exige, en
base, une preuve par email récente sur la session (`private.session_has_recent_email_proof` :
`auth.mfa_amr_claims`, méthode `otp` ou `magiclink`, moins de 10 minutes) et aucun appareil jamais
vérifié, **que la fenêtre d'amorçage soit encore ouverte ou échue** (depuis la migration
`20261206090000`, [ADR 0024](adr/0024-recuperation-preuve-email.md), D1 : le titulaire alerté
efface tout de suite un jeu publié par un tiers dans l'heure, et recommence une reprise dont la
session de preuve a été fermée).
Elle supprime clés et sauvegarde, révoque tous les appareils **sauf celui de la session de
preuve**, supprime les autres sessions sans appareil et rouvre la fenêtre
(`key_bootstrap_opened_at = now()`), réservée à la session qui a prouvé l'email
(`key_bootstrap_session_id`) : une autre session du compte ne peut pas en profiter.

Pourquoi conserver l'appareil de la session de preuve (migration `20261129214500`, 3c-2) : toute
connexion enregistre son appareil, y compris par lien magique ; révoquer cet appareil supprimait
sa session (trigger `revoke_session`), donc déconnectait la personne qui venait de prouver l'email
et l'empêchait de publier ses nouvelles clés. Cet appareil n'est pas vérifié (aucun appareil du
compte ne l'a jamais été) ; il le devient par le défi signé après la publication du nouveau jeu.
Côté application, la reprise est une action serveur déclenchée par un bouton de
`/bienvenue/reprise`, jamais un effet de `GET /auth/callback`
([ADR 0011](adr/0011-cles-web-coffre-local-et-defi-signe.md)).

**Ordre réel** (3c) :

- inscription : profil (fuseau), appareil (lié à la session de la requête, non vérifié), premier
  jeu de clés et sauvegarde (amorçage), défi serveur signé avec la nouvelle clé de signature,
  `mark_device_verified` ;
- ajout d'un appareil (3c-2) : enregistrement (non vérifié), réservation du compteur
  `key_backup_delivery` par IP (`consume_auth_attempt`), email « nouvel appareil » au titulaire,
  remise de la sauvegarde par l'action serveur (`public.deliver_key_backup`, qui compte 5 remises
  par 24 h et par compte et journalise `key_backup_delivered` ; la RLS ne la donne qu'à un
  appareil vérifié), revalidation de l'enveloppe (169 octets) et des paramètres Argon2id côté
  serveur, déchiffrement par la phrase **dans le navigateur** (la phrase n'est jamais envoyée),
  signature du défi, `mark_device_verified` ;
- inscription abandonnée (3c-2) : connexion par lien magique envoyé à l'adresse du compte,
  `reset_abandoned_signup` depuis cette session, puis le parcours d'inscription ci-dessus.

L'insertion d'un appareil n'exige que la session de la requête (sinon le premier appareil ne
pourrait jamais être enregistré). Un appareil non vérifié ne voit que sa propre ligne et ne peut
que se révoquer lui-même (`private.request_device_id()` sert la politique de lecture pour cette
révocation).

### Durée de vie des sessions (ADR 0050, migration `20261221100000`)

La limite N4 (aucune durée maximale ni délai d'inactivité : un refresh token tournant ne mourait
jamais) est levée **en base**, pas dans GoTrue : le réglage `sessions` de GoTrue (timebox,
inactivity_timeout) est une option payante de Supabase Cloud, et CLAUDE.md interdit toute
fonctionnalité propre au cloud. Le bloc `sessions` de `supabase/config.jsonc` reste commenté.

- **Critère unique** : `private.session_expires_at(created_at, updated_at, refreshed_at)` renvoie
  la plus proche de :
  - ouverture + `private.session_max_lifetime()` (2 160 h, soit 90 jours de 24 h ; ASVS 7.3.2) ;
  - dernière activité + `private.session_inactivity_timeout()` (720 h, soit 30 jours ; ASVS 7.3.1).

  Ouverture : `created_at`, à défaut `updated_at`, à défaut `refreshed_at`. Dernière activité :
  `refreshed_at` (posé par GoTrue à chaque renouvellement), à défaut `updated_at`, à défaut
  `created_at`. Aucune date : `infinity` (jamais le cas d'une session écrite par GoTrue, qui
  renseigne toujours ces colonnes ; seulement des lignes écrites à la main, comme les fixtures
  pgTAP). Durées en heures et non en jours : `timestamptz + '90 days'` dépend du réglage TimeZone
  (jours de 23 ou 25 h au changement d'heure).

- **`refreshed_at` est un `timestamp` sans fuseau** (les autres dates de `auth.sessions` sont des
  `timestamptz`) : GoTrue y écrit l'heure UTC (constat sur GoTrue v2.199 local : même instant
  que `updated_at`). Lu par `refreshed_at at time zone 'UTC'`, indépendant du TimeZone de la
  connexion. Hypothèse : le processus GoTrue tourne en UTC (image officielle). Les types des
  trois colonnes sont vérifiés par `000_schema_guards`.
- **Contrôle d'accès** : `current_session_is_active_device()` (RLS) et
  `session_has_verified_device(uuid, uuid)` (actions serveur, Edge Function de révélation)
  refusent la session dès que `now()` atteint cette échéance (une session de 90 jours exactement
  est refusée).
- **Purge** : `private.purge_expired_sessions()` (tâche horaire, colonne `expired_sessions` de
  `run_maintenance_purges`) supprime de `auth.sessions` les sessions dont l'échéance tombe avant
  `now() + private.session_purge_margin()` (2 heures), 1 000 par appel au plus. Le contrôle seul
  ne suffit pas : GoTrue ignore la règle et renouvellerait les jetons (ce qui remettrait
  `refreshed_at` à maintenant) ; seule la suppression de la session l'en empêche (cascade GoTrue
  vers `refresh_tokens` et `mfa_amr_claims` : le prochain renouvellement échoue, l'utilisateur est
  déconnecté). La purge seule ne suffit pas non plus (une fois par heure, peut être en panne).
- **Pourquoi une marge, et de 2 heures** : le site ne renvoie vers la connexion que si GoTrue
  refuse la session (appel `/user`). Purger avant le seuil de la RLS garantit que GoTrue refuse la
  session avant que la RLS ne la refuse : renvoi propre vers la connexion au lieu d'une erreur, et
  aucune session inactive « ressuscitée » par un renouvellement avant sa purge. 2 heures et non
  l'intervalle nominal d'1 heure : deux passages peuvent être espacés de plus d'une heure
  (minuteur systemd `OnCalendar=*:17`, `AccuracySec` 1 min, durée des purges précédentes, arriéré
  de plus de 1 000 sessions). Une session perd ainsi au plus deux heures de vie.
- **Échec isolé** : dans `run_maintenance_purges`, la purge des sessions est dans un bloc
  `BEGIN … EXCEPTION WHEN OTHERS` (sous-transaction). Un échec (droit `DELETE` absent sur Supabase
  Cloud, interblocage avec un renouvellement GoTrue, délai de verrou) ne défait que ses propres
  suppressions : les autres purges sont conservées et `expired_sessions` vaut NULL, que la route de
  maintenance traite comme une panne. Aucun détail d'erreur n'est journalisé ni renvoyé (règle 5).
- **Cascades de la purge** : `private.device_challenges` et `private.session_reauthentications`
  (supprimés), `public.devices.session_id` à NULL (appareil détaché comme après une déconnexion,
  admis par le trigger `devices_apply_rules` ; la ligne reste, non révoquée, hors plafond des
  actifs). Les abonnements web push (`private.push_subscriptions`) sont rattachés au **compte**,
  pas à l'appareil ni à la session : la purge n'y touche pas (voir l'ADR 0050).
- **Concurrence avec GoTrue** : la condition est répétée sur la ligne supprimée ; si GoTrue
  renouvelle la session au même instant, le `DELETE` attend son verrou puis réévalue la condition
  sur la nouvelle version (une session redevenue active n'est pas supprimée).
- **Journal** : aucun événement par session (une expiration n'est pas un événement de sécurité) ;
  seul le nombre est renvoyé.
- **Fonctions qui ne lisent que `not_after`** (limite assumée, ADR 0050) : les fonctions des
  transferts entre appareils (ADR 0047), `mark_device_verified`,
  `record_session_reauthentication` et l'amorçage des clés n'appellent pas
  `private.session_expires_at` ; une session échue n'y est arrêtée que par la purge et par la
  durée du JWT. Suite prévue : un prédicat unique de session vivante.
- **Hypothèses à vérifier en lecture seule sur Supabase Cloud avant le déploiement** : droit
  `DELETE` de `postgres` sur `auth.sessions`, aucune session sans `created_at`, `refreshed_at`
  écrit en UTC (voir [SECURITY.md](../SECURITY.md#limites-assumées)).
- **Droits** : la purge (`SECURITY DEFINER`, propriétaire `postgres`) exige `DELETE` sur
  `auth.sessions` (et, par les cascades, sur `refresh_tokens` et `mfa_amr_claims`) : accordé par
  l'image Supabase en local, vérifié par le test 055. Hypothèse pour Supabase Cloud : mêmes droits,
  déjà utilisés en production par la révocation d'un appareil
  (`private.devices_revoke_session`) ; à revérifier en lecture seule avant le déploiement
  (`select has_table_privilege('postgres', 'auth.sessions', 'delete')`).
- **Index** : aucun (l'expression porte sur trois colonnes de `auth.sessions`, schéma de GoTrue
  que ce dépôt ne modifie pas) ; parcours séquentiel horaire d'une table d'une ligne par session
  vivante.
- **Limites restantes** : les fonctions qui acceptent aussi un appareil **non vérifié**
  (`current_session_may_bootstrap_keys`, fonctions des transferts entre appareils,
  `record_session_reauthentication`, `mark_device_verified`) ne lisent que `not_after` ; une session
  expirée y reste couverte par la purge (avec marge) et par la durée du JWT (15 min).

## Tables

### `public.profiles`

Profil minimal, 1-1 avec `auth.users`, créé par l'utilisateur à la fin de son inscription (pas de
trigger sur `auth.users` : voir l'ADR 0008), sans pseudo.

| Colonne                    | Type                   | Contraintes                                                                       | Rôle                                                                                      |
| -------------------------- | ---------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `user_id`                  | `uuid`                 | PK ; FK `auth.users(id)` `ON DELETE CASCADE`                                      | Identifiant du compte                                                                     |
| `pseudo`                   | `public.pseudo`        | `UNIQUE` ; NULL tant qu'il n'est pas choisi                                       | Identifiant d'invitation (étape 4), écrit par `public.set_pseudo` seul                    |
| `timezone`                 | `public.iana_timezone` | `NOT NULL`                                                                        | Fuseau en vigueur ; jamais écrit directement après la création                            |
| `timezone_pending`         | `public.iana_timezone` | différent de `timezone`                                                           | Fuseau demandé, en attente                                                                |
| `timezone_effective_at`    | `timestamptz`          | NULL si et seulement si `timezone_pending` est NULL                               | Demande + 24 h (heure du serveur), calculé par trigger                                    |
| `timezone_requested_at`    | `timestamptz`          | pendant une demande : `timezone_effective_at` = cette date + 24 h                 | Dernière nouvelle demande, conservée après annulation (limite horaire)                    |
| `key_bootstrap_opened_at`  | `timestamptz`          | `NOT NULL` ; confirmation de l'email à la création (trigger) ; aucun droit client | Ouverture de la fenêtre d'amorçage des clés (1 h), rouverte par `reset_abandoned_signup`  |
| `key_bootstrap_session_id` | `uuid`                 | NULL à la création ; sans FK ; aucun droit client                                 | Session à laquelle l'amorçage est réservé après une réinitialisation                      |
| `account_type`             | `public.account_type`  | `NOT NULL DEFAULT 'personal'`                                                     | Type de compte (specs 8 ter), non modifiable par l'utilisateur                            |
| `notify_by_email`          | `boolean`              | `NOT NULL DEFAULT true` ; aucun droit d'écriture client                           | Email du jour de révélation (7b-1), écrit par `public.set_notification_preferences` seule |
| `created_at`               | `timestamptz`          | `NOT NULL DEFAULT now()`                                                          | Création                                                                                  |
| `updated_at`               | `timestamptz`          | `NOT NULL DEFAULT now()`, trigger `set_updated_at`                                | Dernière modification                                                                     |

- **Dénormalisation assumée** : `timezone_requested_at` répète, pendant une demande, une
  information déductible de `timezone_effective_at` (− 24 h). Elle est nécessaire parce que la date
  de la dernière demande doit survivre à une annulation (sinon annuler puis redemander contournerait
  la limite) ; la cohérence est imposée par la contrainte
  `profiles_timezone_effective_at_requested_at_check`.
- **Droits** (`authenticated`) : `SELECT` ; `INSERT (user_id, timezone)` ;
  `UPDATE (timezone_pending)`. Aucun droit sur `pseudo`. Pas de `DELETE` : la suppression du compte
  passe par Supabase Auth, en cascade. `notify_by_email` (7b-1) est couverte par le `SELECT` par
  table (lue par son seul titulaire, RLS ; les contacts ne voient que `user_id` et `pseudo` par
  `contact_profiles`) et n'est dans aucun droit d'écriture par colonne : seule
  `public.set_notification_preferences` (`service_role`) l'écrit.
- **RLS** : `profiles_select_own`, `profiles_insert_own` (propriétaire seul),
  `profiles_update_own` (propriétaire, **depuis un appareil vérifié**, N3).
- **Trigger** `apply_timezone_rules` : premier fuseau appliqué tout de suite ; ensuite, une
  nouvelle demande fixe l'échéance à `now() + 24 h`, au plus une par heure (23514 au-delà ;
  annuler, revenir au fuseau en vigueur ou redemander la même valeur restent libres), et est
  journalisée (`timezone_change_requested`, `timezone_change_cancelled`) ; un changement échu est
  intégré à `timezone` à la modification suivante. Le fuseau effectif se lit avec
  `private.effective_timezone(timezone, timezone_pending, timezone_effective_at)`.
- **Trigger** `release_pseudo` (`AFTER DELETE`) : le pseudo d'un compte supprimé est gelé 30 jours
  dans `private.released_pseudos`.

### `public.user_keys`

Jeux de clés publiques (X25519 et Ed25519). Un seul jeu actif par compte ; immuables.

| Colonne                  | Type          | Contraintes                                                            | Rôle                                                                                           |
| ------------------------ | ------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `id`                     | `uuid`        | PK, `uuid_generate_v7()`                                               | Identifiant du jeu de clés                                                                     |
| `user_id`                | `uuid`        | FK `profiles(user_id)` `ON DELETE CASCADE`                             | Propriétaire                                                                                   |
| `enc_public_key`         | `bytea`       | 32 octets ; `UNIQUE`                                                   | Clé publique X25519 (`crypto_box_seal`)                                                        |
| `sign_public_key`        | `bytea`       | 32 octets ; `UNIQUE`                                                   | Clé publique Ed25519                                                                           |
| `created_at`             | `timestamptz` | `NOT NULL DEFAULT now()`                                               | Publication (pas d'`updated_at` : immuable)                                                    |
| `superseded_at`          | `timestamptz` | ≥ `created_at` ; un seul jeu à NULL par compte (index unique)          | Mise à la retraite lors d'une rotation                                                         |
| `published_by_device_id` | `uuid`        | FK `devices(id)` `ON DELETE NO ACTION` ; imposé par trigger ; immuable | Appareil publieur (amorçage : seul lui dépose la sauvegarde) ; NULL hors requête d'utilisateur |

- **Droits** (`authenticated`) : `SELECT (id, user_id, enc_public_key, sign_public_key,
created_at, superseded_at)` (depuis 4a : `published_by_device_id` n'est plus lisible par les
  clients, voir ci-dessous) ; `INSERT (user_id, enc_public_key, sign_public_key)`. Ni `UPDATE` ni
  `DELETE`.
- **RLS** : `user_keys_select_own` (propriétaire, sans condition d'appareil : clés non secrètes),
  `user_keys_insert_own` (propriétaire, **depuis un appareil vérifié**, ou premier jeu par
  amorçage), `user_keys_select_contacts` (4a : jeux actifs **et remplacés** des contacts acceptés,
  depuis un appareil vérifié).
- **Pourquoi les jeux remplacés aussi** (4a) : ils restent nécessaires pour vérifier les
  signatures émises avant une rotation (raison de leur conservation, ADR 0008) et, en 4c, pour
  afficher l'empreinte vérifiée précédemment à côté de la nouvelle lors d'une alerte de changement
  de clé. Coût : un contact voit les dates de rotation (`created_at`, `superseded_at`).
- **`published_by_device_id` illisible par les clients** (4a) : lue par les contacts, elle
  révélerait l'identifiant d'un appareil d'un autre compte ; aucun client n'en a l'usage (seules
  les fonctions de l'amorçage la lisent, avec les droits de leur propriétaire). Conséquence : une
  requête `select *` sur `user_keys` est refusée (42501) ; l'application nomme ses colonnes.
- **`ON DELETE NO ACTION`** sur `published_by_device_id` : un appareil n'est supprimé que par la
  cascade de la suppression du compte, qui supprime aussi les clés ; NO ACTION n'est vérifié qu'en
  fin d'instruction (SET NULL serait refusé par l'immuabilité, RESTRICT dépendrait de l'ordre des
  cascades). Index `user_keys_published_by_device_id_idx`.
- **Triggers** : `set_publisher` (`BEFORE INSERT`, `SECURITY DEFINER`) impose
  `published_by_device_id` (appareil de la session) et `created_at = now()` ;
  `prevent_changes` refuse toute modification (même du propriétaire de la base),
  sauf `superseded_at` de NULL à une date ; `audit_insert` journalise `user_keys_published`.
- **Rotation** : non ouverte en 3a ; elle passera par une fonction dédiée et journalisée.

### `public.user_key_backups`

Sauvegarde chiffrée des clés privées d'un jeu de clés (format v1, ADR 0007).

| Colonne                        | Type                         | Contraintes                                        | Rôle                                       |
| ------------------------------ | ---------------------------- | -------------------------------------------------- | ------------------------------------------ |
| `user_key_id`                  | `uuid`                       | PK ; FK `user_keys(id)` `ON DELETE CASCADE`        | Jeu sauvegardé (propriétaire déduit : 3NF) |
| `encrypted_private_key_backup` | `bytea`                      | 169 octets, premier octet = 1 (version)            | Enveloppe v1                               |
| `kdf_params`                   | `public.argon2id_kdf_params` | `NOT NULL`                                         | Paramètres Argon2id et sel (hexadécimal)   |
| `created_at`                   | `timestamptz`                | `NOT NULL DEFAULT now()`                           | Création                                   |
| `updated_at`                   | `timestamptz`                | `NOT NULL DEFAULT now()`, trigger `set_updated_at` | Prépare le changement de phrase            |

- **Droits** (`authenticated`) : `SELECT` ;
  `INSERT (user_key_id, encrypted_private_key_backup, kdf_params)`. Ni `UPDATE` ni `DELETE` : une
  session volée ne peut pas écraser la sauvegarde.
- **RLS** : `user_key_backups_select_own` (jeux de clés du propriétaire),
  `user_key_backups_insert_own` (jeu de clés actif du propriétaire) ; les deux **depuis un appareil
  vérifié**, sauf la sauvegarde du premier jeu par amorçage.
- **Trigger** `audit_insert` : journalise `key_backup_stored`.
- **Sauvegarde déjà déposée ?** (3c-1, relecture de sécurité N2) : pendant l'amorçage, un second
  dépôt est refusé par `user_key_backups_insert_own` (42501) avant l'unicité, et la sauvegarde est
  invisible sous RLS depuis un appareil non vérifié. Après un 42501, l'action serveur appelle
  `public.active_key_backup_exists(p_user_id)` (`service_role`) pour distinguer « sauvegarde déjà
  déposée » (reprendre au défi signé) de « fenêtre d'amorçage close » (arrêter le parcours). La
  fonction ne renvoie qu'un booléen, jamais la sauvegarde.
- **Remise à un nouvel appareil** (3c-2) : un appareil non vérifié ne lit jamais la sauvegarde
  sous RLS ; l'action serveur la lui remet par `public.deliver_key_backup` (`service_role`, 5 par
  24 h et par compte, journal `key_backup_delivered`), après le compteur par IP et l'email au
  titulaire. Elle n'est déchiffrable qu'avec la phrase, dans le navigateur. Le budget de 5 remises
  est **commun** avec la remise par passkey (`public.deliver_passkey_backup`, ADR 0032) et la
  relève d'un transfert par QR code (`public.deliver_device_transfer`, ADR 0047).

### `public.user_key_passkey_backups`

Sauvegardes chiffrées des clés privées **par passkey** (migration `20261210090000`,
[ADR 0032](adr/0032-sauvegarde-des-cles-par-passkey.md), D3) : les mêmes clés privées que
`user_key_backups`, chiffrées avec une clé dérivée (BLAKE2b à clé) de la sortie PRF d'une passkey,
qui ne quitte jamais l'appareil. Une ligne par passkey et par compte, au plus 5 par compte.

| Colonne         | Type                             | Contraintes                                                                    | Rôle                                                                     |
| --------------- | -------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `id`            | `uuid`                           | PK, `private.uuid_generate_v7()`                                               | Identifiant (cible du journal)                                           |
| `user_id`       | `uuid`                           | `NOT NULL` ; FK composite `(user_id, user_key_id)` → `user_keys (user_id, id)` | Compte (dénormalisé, voir ci-dessous)                                    |
| `user_key_id`   | `uuid`                           | `NOT NULL` ; même FK composite, `ON DELETE CASCADE`                            | Jeu de clés dont l'enveloppe contient les clés privées                   |
| `credential_id` | `public.passkey_credential_id`   | `NOT NULL` ; `UNIQUE (user_id, credential_id)`                                 | Identifiant de la passkey (`rawId` en base64url), donnée associée        |
| `envelope`      | `public.passkey_backup_envelope` | `NOT NULL` ; 169 octets, version 1                                             | Enveloppe v1                                                             |
| `created_at`    | `timestamptz`                    | `NOT NULL DEFAULT now()`                                                       | Premier enregistrement de la passkey pour ce compte                      |
| `updated_at`    | `timestamptz`                    | `NOT NULL DEFAULT now()`, trigger `set_updated_at` (`envelope`, `user_key_id`) | Dernier remplacement de l'enveloppe (une remise ne la change pas)        |
| `last_used_at`  | `timestamptz`                    | ≥ `created_at`                                                                 | Dernière remise à un appareil (`deliver_passkey_backup`), NULL si aucune |

- **Dénormalisation assumée** de `user_id` (déductible de `user_key_id`) : l'unicité d'une passkey
  par compte et le plafond de 5 portent sur le **compte**, quel que soit le jeu de clés visé (une
  enveloppe périmée par une rotation reste comptée). La clé étrangère **composite** vers
  `user_keys (user_id, id)` (clé candidate `user_keys_user_id_id_key`, 4c) garantit que le jeu
  appartient au compte. Pas de clé étrangère directe vers `profiles` : la composite l'implique, et
  la suppression du compte passe par `user_keys` en cascade (comme `user_key_backups`).
- **Rotation** : les lignes d'un jeu remplacé restent, **périmées** (ADR 0032, D3) : listées comme
  telles (`for_active_key_set = false`), jamais remises, réenregistrables pour le jeu actif
  (remplacement de l'enveloppe).
- **Droits** : RLS activée **sans politique**, `REVOKE ALL` pour `anon`, `authenticated` et
  `service_role` : aucun accès direct. Tout passe par quatre fonctions `SECURITY DEFINER`
  réservées à `service_role` (voir « Sauvegardes par passkey »).
- **Index** : la contrainte unique `(user_id, credential_id)` sert la recherche d'une passkey
  (enregistrement, retrait, remise), le comptage et la liste du compte, et la vérification de la
  clé étrangère composite à la suppression d'un jeu de clés (5 lignes au plus par compte : aucun
  index de plus).
- **Journal** : `passkey_backup_registered`, `passkey_backup_removed` (cible : la ligne),
  `passkey_backup_delivered` (cible : l'appareil), sans identifiant de passkey ni enveloppe.

### `public.device_transfers`

Transferts des clés privées d'un appareil **vérifié** (« source ») vers un **nouvel** appareil
non vérifié du même compte (« cible ») par QR code (migration `20261218090000`, ADR 0047). Le
serveur relaie deux clés publiques éphémères X25519 puis une enveloppe chiffrée de bout en bout
avec la clé de session `crypto_kx` des deux appareils ; il ne voit jamais les clés privées. Une
ligne par appareil cible au plus, durée de vie de 5 minutes.

| Colonne             | Type          | Contraintes                                                                                            | Rôle                                                               |
| ------------------- | ------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `id`                | `uuid`        | PK, `private.uuid_generate_v7()`                                                                       | Identifiant, affiché dans le QR code                               |
| `user_id`           | `uuid`        | `NOT NULL` ; porte les trois FK composites                                                             | Compte (dénormalisé, voir ci-dessous)                              |
| `target_device_id`  | `uuid`        | `NOT NULL` ; `UNIQUE` ; FK `(user_id, target_device_id)` → `devices (user_id, id)` `ON DELETE CASCADE` | Appareil cible (non vérifié à l'ouverture)                         |
| `target_public_key` | `bytea`       | `NOT NULL` ; 32 octets                                                                                 | Clé publique éphémère de la cible, dans le QR code                 |
| `source_device_id`  | `uuid`        | FK `(user_id, source_device_id)` → `devices (user_id, id)` `ON DELETE CASCADE` ; ≠ cible               | Appareil source (vérifié), NULL avant la jonction                  |
| `source_public_key` | `bytea`       | 32 octets, ≠ clé cible                                                                                 | Clé publique éphémère de la source, NULL avant la jonction         |
| `joined_at`         | `timestamptz` | ≥ `created_at`                                                                                         | Jonction                                                           |
| `user_key_id`       | `uuid`        | FK `(user_id, user_key_id)` → `user_keys (user_id, id)` `ON DELETE CASCADE`                            | Jeu de clés de l'enveloppe, actif au dépôt                         |
| `envelope`          | `bytea`       | 169 octets, version 1 ; présente seulement entre dépôt et relève                                       | Enveloppe v1 (version, nonce 24, clés chiffrées 128, étiquette 16) |
| `sealed_at`         | `timestamptz` | ≥ `joined_at`                                                                                          | Dépôt de l'enveloppe                                               |
| `delivered_at`      | `timestamptz` | ≥ `sealed_at`                                                                                          | Relève (l'enveloppe est effacée au même moment)                    |
| `expires_at`        | `timestamptz` | `NOT NULL` ; `> created_at` et `<= created_at + 5 min`                                                 | Fin de validité : au-delà, ni lisible ni modifiable, puis purgé    |
| `created_at`        | `timestamptz` | `NOT NULL DEFAULT now()`                                                                               | Ouverture                                                          |
| `updated_at`        | `timestamptz` | `NOT NULL DEFAULT now()`, trigger `set_updated_at`                                                     | Dernier changement d'état                                          |

- **États** (CHECK) : ouvert → rejoint (`source_device_id`, `source_public_key`, `joined_at`
  ensemble) → déposé (`envelope`, `user_key_id`, `sealed_at`, seulement après la jonction) →
  relevé (`delivered_at`, `envelope` remise à NULL : `envelope` présente **exactement** entre le
  dépôt et la relève). Expiré : `expires_at <= now()`, quel que soit l'état. Annulé : ligne
  supprimée.
- **Dénormalisation assumée** de `user_id` (déductible de `target_device_id`) : les clés
  étrangères **composites** vers `devices (user_id, id)` (nouvelle clé candidate
  `devices_user_id_id_key`) et `user_keys (user_id, id)` imposent en base que la cible, la source
  et le jeu de clés appartiennent au même compte ; chaque fonction cherche le transfert par
  `(id, user_id)`. Pas de clé étrangère directe vers `profiles` : les composites l'impliquent.
- **Suppression** : cascade depuis `devices` et `user_keys` (donc avec le compte). La révocation
  d'un appareil (ligne conservée) rend la relève impossible (session supprimée) ; jonction et dépôt
  vérifient en plus que la cible n'est pas révoquée.
- **Droits** : RLS activée **sans politique**, `REVOKE ALL` pour `anon`, `authenticated` et
  `service_role` : tout passe par six fonctions `SECURITY DEFINER` réservées à `service_role`
  (voir « Transferts entre appareils par QR code »).
- **Index** : `device_transfers_pkey` (recherche par `id` de toutes les fonctions),
  `device_transfers_target_device_id_key` (unique : suppression des transferts précédents à
  l'ouverture, clé étrangère cible), `device_transfers_source_device_id_idx` et
  `device_transfers_user_id_user_key_id_idx` (partiels, `NOT NULL` : clés étrangères source et
  jeu de clés). Aucun index sur `expires_at` : table minuscule purgée toutes les heures.
- **Journal** : `device_transfer_delivered` (cible : l'appareil cible) à la relève seulement, sans
  clé publique ni enveloppe.

### `public.devices`

Appareils d'un compte, chacun lié à vie à la session Supabase Auth qui l'a enregistré.

| Colonne        | Type                     | Contraintes                                            | Rôle                                                          |
| -------------- | ------------------------ | ------------------------------------------------------ | ------------------------------------------------------------- |
| `id`           | `uuid`                   | PK, `uuid_generate_v7()`                               | Identifiant                                                   |
| `user_id`      | `uuid`                   | FK `profiles(user_id)` `ON DELETE CASCADE`             | Propriétaire                                                  |
| `name`         | `text`                   | 1 à 64 caractères, sans espace en bordure ni contrôle  | Nom lisible                                                   |
| `platform`     | `public.device_platform` | `NOT NULL`                                             | `web`, `ios`, `android`                                       |
| `session_id`   | `uuid`                   | `UNIQUE` ; FK `auth.sessions(id)` `ON DELETE SET NULL` | Session de l'appareil ; immuable ; NULL si déconnecté/révoqué |
| `push_token`   | `text`                   | 1 à 4 096 caractères ; NULL si révoqué                 | Jeton push (étape 10), non écrivable en 3a                    |
| `last_seen_at` | `timestamptz`            | `NOT NULL DEFAULT now()`                               | Dernière activité, toujours l'heure du serveur                |
| `verified_at`  | `timestamptz`            | ≥ `created_at` ; NULL à l'insertion ; immuable ensuite | Preuve de possession des clés (`mark_device_verified` seule)  |
| `revoked_at`   | `timestamptz`            | ≥ `created_at` ; si renseigné, `session_id` est NULL   | Révocation, définitive                                        |
| `created_at`   | `timestamptz`            | `NOT NULL DEFAULT now()`, imposé à l'insertion         | Ajout ; sert la limite de 10 nouveaux appareils par 24 h      |
| `updated_at`   | `timestamptz`            | `NOT NULL DEFAULT now()`, trigger `set_updated_at`     | Dernière modification                                         |

- **Droits** (`authenticated`) : `SELECT` ; `INSERT (user_id, name, platform, session_id)` ;
  `UPDATE (name, last_seen_at, revoked_at)`. Aucun droit `UPDATE` sur `session_id`. Pas de
  `DELETE` (historique).
- **RLS** : `devices_select_own` (appareils du propriétaire depuis un appareil vérifié, ou la
  ligne de l'appareil de la session, pour le `RETURNING` et la révocation de soi),
  `devices_insert_own` (propriétaire, session égale à celle du JWT), `devices_update_own`
  (appareils non révoqués du propriétaire, depuis un appareil vérifié, ou sa propre ligne).
- **Trigger** `apply_rules` (`SECURITY DEFINER`) :
  - insertion : session obligatoire, égale à celle du JWT, existante et appartenant au compte ;
    heure du serveur pour `created_at` et `last_seen_at` ; verrou du profil
    (`FOR NO KEY UPDATE`) puis au plus 20 appareils actifs (non révoqués et liés à une session)
    et 10 nouveaux par 24 h glissantes, révoqués et détachés compris (23514 au-delà) ;
    si la session de l'appareil est **prouvée par email** (`private.session_has_recent_email_proof` :
    `otp` ou `magiclink` de moins de 10 minutes, migration `20261206090000`,
    [ADR 0024](adr/0024-recuperation-preuve-email.md), D2), pas de limite des 24 h et plafond
    d'actifs à 25 (un tiers qui n'a que le mot de passe ne bloque plus la connexion du titulaire
    par lien ; les appareils de ces sessions comptent pour les sessions par mot de passe) ;
  - `verified_at` : NULL à l'insertion ; ne passe à `now()` que par `mark_device_verified`
    (paramètre de transaction `lueur.verifying_device_id`), puis immuable, pour tous les rôles ;
  - toute modification par un utilisateur exige un appareil vérifié, sauf la révocation de son
    propre appareil ;
  - modification : session immuable (seuls l'action `ON DELETE SET NULL` de GoTrue, reconnue à ce
    que la session n'existe plus, et la révocation la remettent à NULL) ; propriétaire immuable ;
    appareil révoqué immuable ; révocation **d'un autre appareil** que celui de la session
    courante : appareil courant vérifié, authentification de **premier facteur** de moins de 10
    minutes (claim `amr`, méthodes `password`, `otp`, `magiclink`, `oauth`, `sso/saml`
    seulement ; `totp` et toute autre méthode sont ignorés) et, si le compte a un facteur MFA
    vérifié (`auth.mfa_factors`), `aal2` en plus ; refus en 42501, message sans détail.
- **Trigger** `revoke_session` : à la révocation, suppression de la session dans `auth.sessions`
  (donc de ses refresh tokens, en cascade) et journal `device_revoked`. `audit_insert` :
  `device_registered`.
- **Index** `devices_user_id_created_at_idx` : clé étrangère, liste, plafond et limite sur 24 h.
- **Clé candidate** `devices_user_id_id_key` `UNIQUE (user_id, id)` (migration `20261218090000`,
  ADR 0047) : redondante avec la clé primaire, cible des clés étrangères composites de
  `device_transfers` (« cet appareil appartient à ce compte »).
- **Reconnexion** : une nouvelle session enregistre un nouvel appareil (la session d'un appareil ne
  change jamais). Un appareil détaché (déconnecté) ne peut plus servir et ne compte pas dans le
  plafond des 20 actifs : sinon, après 20 déconnexions, l'utilisateur ne pourrait plus enregistrer
  d'appareil, ni (faute d'appareil actif) révoquer les anciens. Une session expirée (90 jours, ou
  30 jours sans renouvellement) et purgée détache son appareil de la même façon (ADR 0050).
- **Limite** : le jeton d'accès déjà émis pour une session supprimée reste valable jusqu'à son
  expiration (`jwt_expiry`), mais ne donne plus accès aux données sensibles (B1).

### `public.contact_invitations`

Invitations de contact orientées (invitant → invité), étape 4a. Écrites uniquement par les
fonctions `service_role` (voir « Contacts et invitations (étape 4a) »).

| Colonne        | Type                               | Contraintes                                                  | Rôle                                           |
| -------------- | ---------------------------------- | ------------------------------------------------------------ | ---------------------------------------------- |
| `id`           | `uuid`                             | PK, `uuid_generate_v7()`                                     | Identifiant                                    |
| `inviter_id`   | `uuid`                             | FK `profiles(user_id)` `ON DELETE CASCADE` ; ≠ `invitee_id`  | Invitant (pseudo et appareil vérifié exigés)   |
| `invitee_id`   | `uuid`                             | FK `profiles(user_id)` `ON DELETE CASCADE`                   | Invité (désigné par email confirmé ou pseudo)  |
| `status`       | `public.contact_invitation_status` | `NOT NULL DEFAULT 'pending'`                                 | `pending`, `accepted`, `declined`, `cancelled` |
| `created_at`   | `timestamptz`                      | `NOT NULL`, imposé à `now()` par trigger                     | Envoi                                          |
| `expires_at`   | `timestamptz`                      | `= created_at + contact_invitation_lifetime()` (720 h)       | Fin de validité (30 jours)                     |
| `responded_at` | `timestamptz`                      | NULL si et seulement si `pending` ; ≥ `created_at` ; trigger | Réponse (unique)                               |

- **Pas d'`updated_at`** : la seule modification est la réponse, datée par `responded_at`.
- **Dénormalisation assumée** : `expires_at` se déduit de `created_at` ; gardée pour que la
  condition « non expirée » se lise et s'indexe directement, et figée par
  `contact_invitations_expires_at_check`. 720 heures et non 30 jours : ajouter des jours à un
  `timestamptz` dépend du fuseau de la session (changement d'heure), et la contrainte est
  réévaluée à chaque modification de la ligne.
- **Trigger** `apply_rules` (tous rôles, propriétaire compris) : insertion en `pending`, sans
  réponse, dates du serveur ; ensuite seule la réponse (passage de `pending` à un statut final,
  une fois) est permise ; une invitation close est définitive (42501).
- **Expirée = absente** : invisible sous RLS, ni acceptable ni refusable (P0002), supprimée à
  l'envoi suivant pour le même couple (elle occupe sinon l'index unique partiel) et par la purge.
- **Invitation close** (acceptée, refusée, annulée) : plus lue par aucune règle (le délai après un
  refus est dans `private.contact_invitation_cooldowns`) ; purgée quel que soit son âge.
- **`cancelled`** : déclaré dès 4a (une valeur d'enum ajoutée plus tard ne se retire pas par un
  retour arrière), écrit par aucune fonction. Réservé à une annulation par l'invitant, qui n'est
  pas ouverte (il ne voit pas ses invitations envoyées). La suppression d'un compte n'en a pas
  besoin : ses invitations disparaissent en cascade.
- **Droits** (`authenticated`) : `SELECT` seulement. Aucun droit pour `service_role`.
- **RLS** : `contact_invitations_select_received` (invité, `pending`, non expirée, appareil
  vérifié, invitant invitable). **Aucune politique pour l'invitant** : il ne voit pas ses
  invitations envoyées (anti-énumération).
- **Invitant invitable dans la RLS** (relecture 4a, N1) : la politique s'évalue en
  `authenticated`, sans droit sur `auth.users` ; elle appelle
  `private.received_invitation_inviter_is_invitable(inviter_id)`, `SECURITY DEFINER` minimale,
  vraie seulement si ce compte a une invitation en attente vers `auth.uid()` **et** est invitable
  (fausse pour tout autre compte : pas d'oracle « ce compte est-il banni ? »).
- **Index** :
  - `contact_invitations_inviter_id_invitee_id_pending_key` (unique partiel
    `WHERE status = 'pending'`) : au plus une invitation en attente par couple orienté ; recherche d'une
    invitation en attente ou réciproque ;
  - `contact_invitations_inviter_id_invitee_id_idx` : clé étrangère `inviter_id`,
    suppression des invitations expirées du couple ;
  - `contact_invitations_invitee_id_idx` : clé étrangère `invitee_id`, liste des invitations
    reçues ;
  - `contact_invitations_expires_at_pending_idx` et `contact_invitations_responded_at_idx`
    (partiels) : les deux conditions de la purge.

### `public.contacts`

Relations de contact acceptées, **une ligne par sens** : (A, B) et (B, A).

| Colonne                  | Type          | Contraintes                                                                                          | Rôle                                                                                                                                      |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `owner_id`               | `uuid`        | PK (1/2) ; FK `profiles(user_id)` `ON DELETE CASCADE`                                                | Compte qui voit ce contact                                                                                                                |
| `contact_id`             | `uuid`        | PK (2/2) ; FK `profiles(user_id)` `ON DELETE CASCADE` ; ≠ `owner_id`                                 | Compte en contact                                                                                                                         |
| `created_at`             | `timestamptz` | `NOT NULL DEFAULT now()`                                                                             | Acceptation                                                                                                                               |
| `verified_key_id`        | `uuid`        | NULL ; FK composite `(contact_id, verified_key_id)` → `user_keys(user_id, id)` `ON DELETE NO ACTION` | 4c : jeu de clés **du contact** vérifié par `owner_id`                                                                                    |
| `verification_signature` | `bytea`       | NULL ; 64 octets                                                                                     | 4c : signature Ed25519 de `owner_id` (domaine `lueur/contact-verification/v1`) sur (owner_id, contact_id, clé X25519, clé Ed25519 du jeu) |
| `verified_at`            | `timestamptz` | NULL ; imposé à `now()` par trigger                                                                  | 4c : date de la dernière vérification (tient lieu d'`updated_at`)                                                                         |

Contraintes 4c : `contacts_verification_signature_check` (64 octets),
`contacts_verification_check` (les trois colonnes NULL ensemble ou renseignées ensemble),
`contacts_contact_id_verified_key_id_fkey` (le jeu appartient au contact ; elle s'appuie sur la
clé candidate `user_keys_user_id_id_key`, `UNIQUE (user_id, id)`, redondante avec la clé primaire
mais exigée comme cible d'une clé étrangère).

- **Dénormalisation assumée** (une relation symétrique en deux lignes) : en 4c, l'état de
  vérification de l'empreinte est propre à chaque sens (A a vérifié la clé de B sans que B ait
  vérifié celle de A) ; la RLS se lit simplement (`owner_id = auth.uid()`).
- **Symétrie imposée en base** : clé étrangère réflexive `contacts_contact_id_owner_id_fkey`
  (`(contact_id, owner_id)` → `contacts(owner_id, contact_id)`, `ON DELETE CASCADE`). La ligne
  (A, B) exige la ligne (B, A) : les deux sont insérées dans la même instruction ; supprimer l'une
  supprime l'autre, quel que soit l'auteur.
- **Pas d'`updated_at`** : la seule modification possible d'une ligne est sa vérification (4c),
  datée par `verified_at`. Trigger `apply_rules` (`private.contacts_apply_rules`, tous les rôles) :
  `owner_id`, `contact_id` et `created_at` immuables (42501), `verified_at` toujours `now()` (ou
  NULL sans vérification), quelle que soit la valeur fournie.
- **Droits** (`authenticated`) : `SELECT` seulement (droit de table : couvre les colonnes de
  vérification). **RLS** : `contacts_select_own` (propriétaire, appareil vérifié) : chaque compte
  lit la vérification de **ses** lignes ; le contact ne sait pas s'il a été vérifié. Aucun droit
  d'écriture pour `authenticated` ni `service_role` : écriture par
  `public.set_contact_verification` seulement.
- **Index** : clé primaire (liste, existence d'une relation, clé étrangère `owner_id`, ligne
  inverse de la clé réflexive, mise à jour de la vérification) ; `contacts_contact_id_idx` (clé
  étrangère `contact_id`, cascade ; et vérification de la clé étrangère composite à la
  suppression d'un jeu, `where contact_id = … and verified_key_id = …`, quelques dizaines de
  lignes au plus par compte : pas d'index dédié).
- **Vérification signée (4c), écart nommé avec `verified_fingerprint` des specs** :
  - le propriétaire compare le numéro de sécurité en personne, puis **signe** sur son appareil
    (Ed25519, domaine `lueur/contact-verification/v1`, `packages/crypto`) le message (son
    `user_id`, `user_id` du contact, clé X25519 et clé Ed25519 du contact) ; le serveur stocke la
    signature **sans la vérifier** (aucune primitive crypto en base) ;
  - le client **revérifie toujours** la signature avec la clé publique de signature lue dans son
    **coffre local** (jamais une clé fournie par le serveur) avant d'afficher « vérifié » : le
    serveur peut effacer ou rejouer une ancienne vérification (visible : « non vérifié » ou
    « clé changée »), jamais fabriquer un état « vérifié » pour des clés que le propriétaire n'a
    pas signées. Seule exception, consignée dans l'ADR 0013 (relecture 4c, N1) : présenter comme
    actif un **ancien** jeu du contact avec son ancienne signature ; parade exigée avant toute
    rotation des clés ;
  - une référence au **jeu** plutôt qu'une empreinte en texte : l'empreinte se calcule à partir
    de `user_keys` (pas de seconde copie, 3NF) ; `verified_key_id` différent du jeu actif du
    contact signale une rotation, et l'ancien jeu reste lisible (`user_keys_select_contacts`)
    pour pouvoir afficher l'ancienne empreinte à côté de la nouvelle (le site de 4c ne lit que les
    jeux actifs et n'affiche que l'alerte « clé changée ») ;
  - **`ON DELETE NO ACTION`** : un jeu n'est supprimé que par la cascade de la suppression du
    compte du contact, qui supprime dans la même instruction les lignes qui le référencent ; NO
    ACTION n'est vérifié qu'en fin d'instruction (aucune erreur, quel que soit l'ordre des
    cascades, comme `user_keys_published_by_device_id_fkey`). `reset_abandoned_signup` ne
    s'applique qu'à un compte sans appareil jamais vérifié, donc sans contact. `CASCADE`
    supprimerait la relation avec le jeu ; `SET NULL` violerait le trio ; `RESTRICT` dépendrait de
    l'ordre des cascades.

### `private.contact_invitation_cooldowns`

Délais de réinvitation **orientés** (4a, décision du 2026-11-30) : `inviter_id` ne peut pas
inviter `invitee_id` pendant 30 jours (`private.contact_invitation_cooldown()`, 720 h) à compter
de `started_at`. Une seule règle pour deux causes. Jamais exposé : aucun droit pour les rôles de
l'API, `service_role` compris ; RLS activée sans politique.

| Colonne      | Type          | Contraintes                                                            | Rôle                                            |
| ------------ | ------------- | ---------------------------------------------------------------------- | ----------------------------------------------- |
| `inviter_id` | `uuid`        | PK (1/2) ; FK `profiles(user_id)` `ON DELETE CASCADE` ; ≠ `invitee_id` | Compte retenu                                   |
| `invitee_id` | `uuid`        | PK (2/2) ; FK `profiles(user_id)` `ON DELETE CASCADE`                  | Compte protégé (qui a refusé ou retiré)         |
| `started_at` | `timestamptz` | `NOT NULL DEFAULT now()`                                               | Début du délai, relancé à chaque nouvelle cause |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()`                                               | Création                                        |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()`, trigger `set_updated_at`                     | Dernière modification                           |

- **Causes** : un **refus** ouvre le délai de l'invitant refusé envers l'invité ; un **retrait**
  par A de B ouvre celui de B envers A (A, qui a choisi, peut réinviter B tout de suite).
- **Pendant le délai**, l'envoi est silencieux (NULL), identique aux autres cas et compté comme
  eux. L'invitation réciproque reste examinée **avant** le délai : si le compte protégé invite
  lui-même, l'invitation en retour par pseudo vaut acceptation (par email, elle est silencieuse
  et l'invitation du compte protégé reste en attente).
- **Effacé** dans les deux sens à la création d'une relation (`private.create_contact_pair`) ;
  **purgé** une fois échu (`private.purge_contact_invitation_cooldowns`).
- **Pourquoi une table** plutôt que relire les invitations refusées : un retrait n'a pas
  d'invitation à relire ; une seule source de vérité pour les deux causes (3NF), et les
  invitations closes n'ont plus à être conservées (purgées quel que soit leur âge). Pas de
  colonne de cause : aucune règle n'en dépend ; le journal garde la trace.
- **Index** : clé primaire (contrôle à l'envoi, `on conflict`, effacement du couple, clé
  étrangère `inviter_id`) ; `contact_invitation_cooldowns_invitee_id_idx` (cascade) ;
  `contact_invitation_cooldowns_started_at_idx` (purge).

### Vue `public.contact_profiles`

`user_id` et `pseudo` (seulement) des comptes visibles par l'utilisateur : ses contacts et les
invitants **invitables** (non bannis, non supprimés, N1) de ses invitations reçues en attente et
non expirées, depuis un appareil vérifié (aucune ligne sinon). Vue `security_invoker` sur `private.visible_contact_profiles()` (`SECURITY DEFINER`,
`STABLE`, `EXECUTE` pour `authenticated`). `SELECT` pour `authenticated`.

Pourquoi ce mécanisme : la RLS filtre des lignes et non des colonnes, et un `GRANT` par colonne
vaut pour toutes les lignes (le propriétaire doit, lui, lire son fuseau). Écartés : une politique
`SELECT` sur `profiles` pour les contacts (exposerait `timezone`, `timezone_pending`…), une table de
profils publics (pseudo recopié : deux sources de vérité), une vue `SECURITY DEFINER` (contourne la
RLS, signalée par le linter de Supabase), une fonction RPC `SECURITY DEFINER` de `public` exécutable
par `authenticated` (contraire à la règle « `SECURITY DEFINER` dans `private` »). L'invitant ne voit
jamais le profil d'un compte qu'il a invité tant que l'invitation n'est pas acceptée.

### `public.calendars`

Calendriers (étape 5b, [ADR 0015](adr/0015-calendriers-items-stockage.md)). Écrits uniquement par
les fonctions `service_role` (voir « Calendriers et items (étape 5b) »).

| Colonne                 | Type                           | Contraintes                                                             | Rôle                                               |
| ----------------------- | ------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------- |
| `id`                    | `uuid`                         | PK, défaut `uuid_generate_v7()` ; UUID v7 exigé (`calendars_id_check`)  | Fourni par le client (signé dans le titre)         |
| `owner_id`              | `uuid`                         | FK `profiles(user_id)` `ON DELETE CASCADE` ; `UNIQUE (id, owner_id)`    | Propriétaire, seul expéditeur en V1                |
| `owner_sealed_title`    | `public.sealed_calendar_title` | `NOT NULL` (304 octets)                                                 | Copie du titre scellée pour le propriétaire        |
| `owner_title_signature` | `public.ed25519_signature`     | `NOT NULL` (64 octets)                                                  | Signature du propriétaire sur sa copie             |
| `title_revision`        | `integer`                      | `NOT NULL DEFAULT 1`, ≥ 1 ; + 1 exactement à chaque renommage (trigger) | Révision commune à toutes les copies, signée       |
| `visibility`            | `public.calendar_visibility`   | `NOT NULL DEFAULT 'private'` ; immuable                                 | `private` en V1 (8 ter)                            |
| `created_at`            | `timestamptz`                  | `NOT NULL`, imposé à `now()` par trigger                                | Création                                           |
| `updated_at`            | `timestamptz`                  | `NOT NULL DEFAULT now()`, trigger `set_updated_at`                      | Dernière modification                              |
| `deleted_at`            | `timestamptz`                  | NULL si actif ; ≥ `created_at` ; imposé à `now()` par trigger           | Suppression logique ; ligne purgée 24 h après (8a) |

- **Trigger** `apply_rules` (`private.calendars_apply_rules`, tous rôles) : insertion en révision 1,
  non supprimé, dates du serveur ; `id`, `owner_id`, `visibility` immuables ; un calendrier
  supprimé ne change plus ; la suppression logique ne change rien d'autre ; un renommage change
  les deux colonnes du titre et la révision (+ 1 exactement) ensemble (42501 sinon).
- **Clé candidate** `calendars_id_owner_id_key` : cible des clés étrangères composites de
  `calendar_recipients` et `items`.
- **Droits** (`authenticated`) : `SELECT` seulement. Aucun droit pour `anon` ni `service_role`.
- **RLS** : `calendars_select_owner` (propriétaire, supprimés compris) ;
  `calendars_select_recipient` (destinataire d'un calendrier non supprimé, par
  `private.current_user_is_calendar_recipient`, `SECURITY DEFINER` pour éviter la récursion entre
  les politiques de `calendars` et `calendar_recipients`). Appareil vérifié exigé. Le destinataire
  voit `owner_sealed_title`, scellé pour la clé du propriétaire, illisible pour lui.
- **Index** : `calendars_owner_id_idx` (liste et plafond des calendriers d'un compte, clé
  étrangère) ; `calendars_deleted_at_idx` (8a, partiel `WHERE deleted_at IS NOT NULL`) : purge
  définitive des calendriers supprimés depuis plus de 24 h (`private.purge_deleted_calendars`).
- **Purge définitive** (8a, voir « Hygiène des données ») : 24 h après `deleted_at`, la ligne est
  supprimée avec ses destinataires, items (livrés compris) et clés, en cascade. Aucune
  restauration.

### `public.calendar_recipients`

Destinataires d'un calendrier, **forcément des contacts du propriétaire** (imposé en base).

| Colonne           | Type                           | Contraintes                                                                              | Rôle                                        |
| ----------------- | ------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| `calendar_id`     | `uuid`                         | PK (1/2) ; FK composite `(calendar_id, owner_id)` → `calendars (id, owner_id)` `CASCADE` | Calendrier                                  |
| `owner_id`        | `uuid`                         | FK composite `(owner_id, recipient_id)` → `contacts (owner_id, contact_id)` `CASCADE`    | Propriétaire (dupliqué, porte les deux FK)  |
| `recipient_id`    | `uuid`                         | PK (2/2) ; ≠ `owner_id`                                                                  | Destinataire, contact du propriétaire       |
| `sealed_title`    | `public.sealed_calendar_title` | `NOT NULL` (304 octets)                                                                  | Copie du titre scellée pour ce destinataire |
| `title_signature` | `public.ed25519_signature`     | `NOT NULL` (64 octets)                                                                   | Signature du propriétaire sur cette copie   |
| `created_at`      | `timestamptz`                  | `NOT NULL`, imposé à `now()` par trigger                                                 | Ajout                                       |
| `updated_at`      | `timestamptz`                  | `NOT NULL DEFAULT now()`, trigger `set_updated_at`                                       | Nouvelle copie du titre à chaque renommage  |

- **Dénormalisation assumée** : `owner_id` répète `calendars.owner_id` ; c'est lui qui permet les
  deux clés étrangères composites (même raisonnement que `contacts` en 4c). Retirer un contact
  (dans un sens ou dans l'autre) le retire des calendriers de l'autre, en cascade.
- **Trigger** `apply_rules` : dates du serveur ; `calendar_id`, `owner_id`, `recipient_id`
  immuables. **Trigger** `remove_item_keys` (`AFTER DELETE`) : les clés **et les réactions**
  (ADR 0036, migration `20261212090000`) du destinataire pour les items du calendrier
  disparaissent avec lui (retrait direct, retrait du contact, suppression du compte) ; celles de
  l'expéditeur et des autres destinataires restent.
- **Droits** : `SELECT` pour `authenticated`. **RLS** : `calendar_recipients_select_owner`
  (propriétaire, toutes les lignes) ; `calendar_recipients_select_self` (le destinataire, **sa
  seule ligne**, calendrier non supprimé) : les destinataires ne se voient pas entre eux.
  Appareil vérifié exigé.
- **Index** : clé primaire (liste et nombre des destinataires, « est-il destinataire ? », clé
  étrangère vers `calendars` par le préfixe) ; `calendar_recipients_recipient_id_owner_id_idx`
  (calendriers reçus, clé étrangère vers `contacts`).

### `public.items`

Une photo ou une vidéo programmée (vidéos : [ADR 0037](adr/0037-videos-courtes.md)). Le serveur ne
connaît que des identifiants, une date flottante, un type, des empreintes et des tailles. Le
fichier principal garde le nom de stockage `photo` (colonnes `photo_hash` et `photo_size`,
chemins) quel que soit le type.

| Colonne              | Type                            | Contraintes                                                                                  | Rôle                                                     |
| -------------------- | ------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `id`                 | `uuid`                          | PK, défaut `uuid_generate_v7()` ; UUID v7 exigé ; `UNIQUE (id, revision)`                    | Fourni par le client (lié au chiffré et signé)           |
| `calendar_id`        | `uuid`                          | FK composite `(calendar_id, sender_id)` → `calendars (id, owner_id)` `ON DELETE CASCADE`     | Calendrier                                               |
| `sender_id`          | `uuid`                          | idem : l'expéditeur est le propriétaire en V1                                                | Expéditeur                                               |
| `revision`           | `integer`                       | `NOT NULL DEFAULT 1`, ≥ 1 ; + 1 à chaque remplacement (trigger)                              | Révision signée et liée au chiffré                       |
| `reveal_local`       | `public.reveal_local_timestamp` | `NOT NULL` ; seconde entière, de 2020-01-01 inclus à 2101-01-01 exclu ; immuable             | Date de révélation flottante (seule date sans fuseau)    |
| `media_type`         | `public.media_type`             | `NOT NULL` ; changé seulement par un remplacement (révision + 1, trigger)                    | `photo` ou `video`, signé (ADR 0037)                     |
| `audience_type`      | `public.audience_type`          | `NOT NULL DEFAULT 'direct'` ; immuable                                                       | `direct` en V1 (8 ter)                                   |
| `status`             | `public.item_status`            | `NOT NULL DEFAULT 'pending'`                                                                 | Envoi en deux temps                                      |
| `photo_hash`         | `public.blake2b_256_digest`     | `NOT NULL` (32 octets)                                                                       | Empreinte du média chiffré (photo ou vidéo), signée      |
| `thumbnail_hash`     | `public.blake2b_256_digest`     | `NOT NULL` (32 octets)                                                                       | Empreinte de la miniature chiffrée, signée               |
| `photo_size`         | `public.media_envelope_size`    | `NOT NULL` (41 à 52 428 841) ; 26 214 441 au plus pour une photo (`items_media_sizes_check`) | Taille annoncée du média, vérifiée dans le stockage      |
| `thumbnail_size`     | `public.media_envelope_size`    | `NOT NULL` ; 41 à 26 214 441 quel que soit le type (`items_media_sizes_check`)               | Taille annoncée, vérifiée dans le stockage               |
| `created_at`         | `timestamptz`                   | `NOT NULL`, imposé à `now()` par trigger                                                     | Création                                                 |
| `updated_at`         | `timestamptz`                   | `NOT NULL DEFAULT now()`, trigger `set_updated_at` (sauf pose de `first_delivered_at`)       | Dernière modification                                    |
| `first_delivered_at` | `timestamptz`                   | NULL ; `>= created_at` ; non NULL seulement si `ready` ; posée une fois (trigger)            | Première livraison à un destinataire : gel définitif (6) |

- **Contrainte** `items_media_sizes_check` (ADR 0037) :
  `private.item_media_sizes_are_valid(media_type, photo_size, thumbnail_size)` : miniature
  26 214 441 octets au plus (25 Mio + 41) quel que soit le type ; fichier principal 26 214 441 au
  plus pour une photo, 52 428 841 (borne du domaine) pour une vidéo. `create_item` et
  `replace_item_media` appliquent la même fonction avant d'écrire (22023 neutre).
- **Trigger** `apply_rules` (`private.items_apply_rules`, `BEFORE INSERT OR UPDATE OR DELETE`,
  tous rôles) : insertion en révision 1, `pending`, `first_delivered_at` NULL, dates du serveur ;
  `id`, `calendar_id`, `sender_id`, `reveal_local`, `audience_type` immuables ; `media_type`
  immuable sauf avec un changement de révision, c'est-à-dire par le chemin du remplacement
  (révision + 1 en `pending`, hors gel ; ADR 0037, D3 : le type est signé à chaque révision) ;
  `first_delivered_at` **posée une seule fois** (NULL → valeur, item `ready`, aucun autre
  changement, datée par `clock_timestamp()`, `created_at` et `updated_at` conservés), jamais
  modifiée ni effacée (42501) ; à révision égale, seulement `pending` → `ready` ; remplacement par
  révision + 1 en `pending` ; **gel** : remplacement et suppression refusés (55000) si
  `private.item_is_open_for_any_recipient` (item livré compris) ; 42501 sinon. La suppression en
  cascade d'un calendrier ou d'un compte passe (le calendrier a déjà disparu, la case n'est plus
  « ouverte »).
- **Trigger** `set_updated_at` : `private.set_updated_at()` avec la condition
  `WHEN (old.first_delivered_at IS NOT DISTINCT FROM new.first_delivered_at)` (étape 6) : la pose
  du gel n'est pas une modification du contenu, et un `updated_at` changé dirait à un autre
  destinataire quand l'item a été reçu.
- **Trigger** `remove_reactions_on_replace` (`private.items_remove_reactions_on_replace`,
  `AFTER UPDATE OF revision`, `WHEN (new.revision <> old.revision)`, ADR 0036) : un remplacement de
  la photo supprime ses réactions, tombes comprises (une réaction commente la photo qu'elle a vue,
  et signe sa révision ; la nouvelle photo repart sans réaction). La confirmation d'un envoi et la pose de `first_delivered_at` (même
  révision) ne les touchent pas.
- **Contraintes** : `items_first_delivered_at_check` (`first_delivered_at >= created_at`),
  `items_first_delivered_at_status_check` (livré ⇒ `ready` : un item livré ne repasse jamais en
  `pending`).
- **Droits** : `SELECT` pour `authenticated` **par colonne**, toutes sauf `first_delivered_at`
  (étape 6) : la RLS filtre des lignes, pas des colonnes ; sans cette restriction, un destinataire
  apprendrait quand un autre a reçu l'item, et l'expéditeur aurait un accusé de lecture que les
  specs ne prévoient pas (l'état gelé reste lisible par `calendar_item_slots`, `is_open`). Aucune
  écriture pour `anon`, `authenticated` ni `service_role`. **RLS** : `items_select_sender`
  (l'expéditeur, en attente compris) ; `items_select_recipient`
  (`private.current_user_can_access_item(id)` : ligne complète **après l'ouverture seulement**).
  Appareil vérifié exigé. Les cases fermées se lisent par `public.calendar_item_slots` (sans leur
  type : `media_type` n'y est renvoyé qu'une fois la case ouverte, ADR 0037, N4).
- **Qui pose `first_delivered_at`** : seule `public.authorize_item_delivery` l'écrit. La base ne
  sait pas distinguer proprement l'auteur d'un `UPDATE` (toutes les fonctions `SECURITY DEFINER`
  s'exécutent sous le même propriétaire ; un drapeau de session serait positionnable par n'importe
  quelle session) : la garantie repose sur les droits (aucune écriture pour les rôles de l'API,
  aucune politique d'écriture), le trigger empêchant toute pose antidatée, répétée, annulée ou
  combinée à un autre changement, propriétaire compris.
- **Pas d'index** sur `first_delivered_at` : lue seulement sur la ligne d'un item trouvé par sa clé
  primaire.
- **Index** : `items_calendar_id_reveal_local_idx` (cases d'un calendrier par date, plafond
  d'items, plafond d'items par jour par une plage sur `reveal_local`, clés d'un destinataire
  retiré, clé étrangère composite par le préfixe) ;
  `items_reveal_local_ready_idx` (7b-1, partiel `WHERE status = 'ready'`) : items prêts dans une
  fenêtre de dates, **tous calendriers confondus**, pour `claim_due_notifications` (l'index
  précédent commence par `calendar_id` et ne sert qu'un calendrier à la fois) ;
  `items_pending_updated_at_idx` (8a, partiel `WHERE status = 'pending'`) : purge des envois
  abandonnés (`private.purge_abandoned_items`). Pas d'index sur `sender_id` seul : aucune requête
  ne liste les items d'un expéditeur hors d'un calendrier.
- **Purge des envois abandonnés** (8a) : un item resté `pending` plus de 24 h, comptées depuis
  `updated_at` (création ou dernier remplacement), est supprimé avec ses clés.

### `public.item_keys`

Clé de contenu enveloppée et signature de l'expéditeur, **une ligne par destinataire actuel et une
pour l'expéditeur**, pour la révision actuelle de l'item (ADR 0007).

| Colonne         | Type                       | Contraintes                                                                                                           | Rôle                                   |
| --------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `item_id`       | `uuid`                     | PK (1/2) ; FK composite `(item_id, item_revision)` → `items (id, revision)` `ON UPDATE RESTRICT`, `ON DELETE CASCADE` | Item                                   |
| `item_revision` | `integer`                  | `NOT NULL` ; = révision actuelle de l'item (clé étrangère)                                                            | Révision enveloppée et signée          |
| `recipient_id`  | `uuid`                     | PK (2/2) ; FK `profiles(user_id)` `ON DELETE CASCADE` ; expéditeur ou destinataire actuel (trigger)                   | Destinataire de la clé                 |
| `wrapped_key`   | `public.wrapped_item_key`  | `NOT NULL` (80 octets)                                                                                                | Clé de contenu enveloppée (sealed box) |
| `signature`     | `public.ed25519_signature` | `NOT NULL` (64 octets)                                                                                                | Signature de l'expéditeur pour lui     |
| `created_at`    | `timestamptz`              | `NOT NULL`, imposé à `now()` par trigger                                                                              | Dépôt                                  |

- **Dénormalisation assumée** : `item_revision` répète `items.revision`. Elle porte la clé
  étrangère en `ON UPDATE RESTRICT` : changer la révision d'un item exige d'avoir supprimé les clés
  de l'ancienne ; une clé d'une révision remplacée ne peut jamais être servie avec la nouvelle (la
  base l'impose, pas seulement la fonction).
- **Trigger** `apply_rules` : immuable (42501) ; le destinataire est l'expéditeur de l'item ou un
  destinataire actuel du calendrier ; `created_at = now()`.
- **Droits** : `SELECT` pour `authenticated`. **RLS** : `item_keys_select_own` (**sa** ligne,
  seulement si `can_access_item`, appareil vérifié) : jamais les clés des autres destinataires.
- **Index** : clé primaire (clé d'un destinataire pour un item, clés d'un item) ;
  `item_keys_recipient_id_idx` (clés d'un compte, clé étrangère, retrait d'un destinataire).

### `public.item_reactions`

Réaction d'un destinataire sur une photo reçue ([ADR 0036](adr/0036-reactions-sur-les-photos.md)) :
un emoji et un mot, **chiffrés deux fois** (pour l'expéditeur de l'item, pour l'auteur) et signés
par l'auteur. **Au plus une ligne par (item, auteur)** : une réaction, ou une **tombe** (scellés
NULL, signée par l'auteur) quand il l'a retirée. Aucun contenu en clair côté serveur.

| Colonne             | Type                          | Contraintes                                                 | Rôle                                                                                                                                     |
| ------------------- | ----------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `item_id`           | `uuid`                        | PK (1/2) ; FK `items(id)` `ON DELETE CASCADE`               | Item auquel l'auteur réagit                                                                                                              |
| `author_id`         | `uuid`                        | PK (2/2) ; FK `profiles(user_id)` `ON DELETE CASCADE`       | Auteur : destinataire actuel, jamais l'expéditeur                                                                                        |
| `revision`          | `integer`                     | `NOT NULL DEFAULT 1`, ≥ 1 ; 1 à l'insertion, + 1 exactement | Révision de la ligne (réaction ou tombe), signée, ne décroît jamais                                                                      |
| `sealed_for_sender` | `public.sealed_item_reaction` | 2 096 octets ; NULL pour une tombe (avec l'autre scellé)    | Scellé pour la clé X25519 de l'expéditeur de l'item                                                                                      |
| `sealed_for_author` | `public.sealed_item_reaction` | 2 096 octets ; NULL pour une tombe (avec l'autre scellé)    | Scellé pour l'auteur (relecture sur tous ses appareils)                                                                                  |
| `author_signature`  | `public.ed25519_signature`    | `NOT NULL` (64 octets)                                      | Signature de l'auteur, sur la réaction ou sur la tombe (domaines distincts) ; couvre aussi la révision de la photo vue (non stockée ici) |
| `created_at`        | `timestamptz`                 | `NOT NULL`, imposé à `now()` par trigger                    | Première réaction                                                                                                                        |
| `updated_at`        | `timestamptz`                 | `NOT NULL DEFAULT now()`, trigger `set_updated_at`          | Dernière modification                                                                                                                    |

- **3NF** : ni calendrier ni expéditeur recopiés (ils se déduisent de l'item). « L'auteur est un
  destinataire actuel » ne s'écrit pas en clé étrangère sans recopier `calendar_id` : la règle
  est imposée par `public.set_item_reaction` (`private.can_access_item`, sous verrou de la ligne
  du destinataire), et le retrait d'un destinataire supprime ses réactions (trigger
  `remove_item_keys` de `calendar_recipients`).
- **Clé primaire composite** (table d'association) : un fil de discussion futur ajoutera un
  identifiant propre par migration additive (ADR 0036, alternatives).
- **Contrainte** `item_reactions_sealed_check` :
  `(sealed_for_sender IS NULL) = (sealed_for_author IS NULL)` : une réaction (deux scellés) ou une
  tombe (aucun), jamais un seul.
- **Message signé** (ADR 0036, D2) : item, **révision de la photo** (`items.revision` de la photo
  vue, non recopiée dans cette table), expéditeur, auteur, révision de la réaction et, pour une
  réaction, empreintes BLAKE2b-256 des deux scellés. Le client retient la plus haute révision vue
  sous la clé `item@itemRevision/author` (`localStorage`) ; la base ne vérifie aucune signature.
- **Tombe** (relecture de sécurité ADR 0036, B1) : retirer une réaction ne supprime pas la ligne,
  elle devient une tombe à la révision suivante, signée par l'auteur (domaine de signature
  distinct dans `packages/crypto`). Pourquoi : les clients retiennent la plus haute révision vue
  (plancher anti-rejeu) ; avec un `DELETE`, une réaction recréée repartirait en révision 1 et
  serait rejetée par ce plancher, et le serveur pourrait resservir une ancienne réaction signée en
  révision 1. Avec la tombe, la révision ne fait que croître (réagir 1 → modifier 2 → retirer 3 →
  réagir 4). Les tombes se lisent comme les réactions (RLS inchangée) ; les clients vérifient
  leur signature et n'affichent rien.
- **Trigger** `apply_rules` (`private.item_reactions_apply_rules`, tous rôles) : insertion d'une
  réaction en révision 1 seulement (refusée sinon, pas corrigée : la révision est signée) et
  **jamais d'une tombe** (une tombe ne naît que d'un retrait, par modification), dates du
  serveur ; ensuite `item_id` et `author_id` immuables et révision + 1 exactement, pour une
  modification, une tombe ou une nouvelle réaction après une tombe (42501). `created_at` est
  conservé par `set_updated_at`.
- **Cycle de vie** : supprimée avec l'item (cascade, y compris la purge d'un calendrier), avec le
  compte de l'auteur (cascade), au **remplacement de la photo** (trigger
  `remove_reactions_on_replace` de `items`, tombes comprises : le cas se produit quand une case
  jamais livrée se referme pour tous, par exemple après un changement de fuseau, puis est
  remplacée ; la signature couvre déjà la révision de la photo, donc le client refuserait
  l'ancienne réaction, mais la ligne n'a plus d'objet), au retrait de l'auteur des destinataires
  (trigger `remove_item_keys` de `calendar_recipients`). Ces suppressions **physiques** remettent
  la révision à zéro pour ce couple (item, auteur) : l'histoire de la réaction n'a plus d'objet
  (photo remplacée, auteur qui n'a plus accès). Après un remplacement, la révision de la photo
  change, donc aussi la clé de la mémoire locale : la nouvelle réaction en révision 1 n'est pas
  refusée. Après un retrait puis une nouvelle invitation, la clé est la même : limite assumée
  (ADR 0036, Conséquences). Le retrait par l'auteur, lui, pose une tombe (`delete_item_reaction`).
- **Droits** : `SELECT` pour `authenticated` seulement ; aucune écriture pour `anon`,
  `authenticated` ni `service_role` (fonctions seulement). **RLS** :
  `item_reactions_select_author` (`author_id = auth.uid()` et
  `private.current_user_can_access_item(item_id)` : l'auteur relit **sa** réaction tant qu'il a
  accès à l'item) ; `item_reactions_select_sender` (l'expéditeur de l'item, par une sous-requête
  sur `items` : il lit toutes les réactions de ses items, calendrier supprimé compris, comme ses
  items). Appareil vérifié exigé. **Un destinataire ne lit jamais les réactions des autres.**
  L'expéditeur voit aussi `sealed_for_author` (la RLS filtre des lignes, pas des colonnes) : un
  scellé pour la clé de l'auteur, illisible pour lui.
- **Pas de journal** : une réaction ne change aucun droit ni aucune clé ; la journaliser laisserait
  dans `audit.audit_log` (en ajout seul) une trace comportementale que le retrait de la réaction ne
  pourrait pas effacer (minimisation).
- **Index** : clé primaire (réaction d'un auteur sur un item, réactions d'un ou plusieurs items lues
  par l'expéditeur, clé étrangère `item_id` par le préfixe) ; `item_reactions_author_id_idx`
  (réactions d'un auteur pour la RLS, clé étrangère `author_id`, retrait d'un destinataire). Pas
  d'index par calendrier (il faudrait recopier `calendar_id`) : la vue du mois part des items du
  calendrier (`items_calendar_id_reveal_local_idx`, 200 au plus) puis lit leurs réactions par la
  clé primaire.

### `public.item_views`

Cases **déjà vues** par un destinataire ([ADR 0038](adr/0038-cases-vues-et-pastilles.md), qui
remplace la décision D3 de l'ADR 0019 : « déjà découverte » mémorisé sur l'appareil seulement) :
une ligne par (item, spectateur) dès que la photo ou la vidéo a été affichée, pour des pastilles
« à voir » identiques sur tous ses appareils. **Aucun accusé de lecture** : ni l'expéditeur, ni
un autre destinataire, ni `anon` ne lisent jamais ces lignes ni n'en déduisent quoi que ce soit.

| Colonne     | Type   | Contraintes                                           | Rôle                                                       |
| ----------- | ------ | ----------------------------------------------------- | ---------------------------------------------------------- |
| `item_id`   | `uuid` | PK (1/2) ; FK `items(id)` `ON DELETE CASCADE`         | Item vu                                                    |
| `viewer_id` | `uuid` | PK (2/2) ; FK `profiles(user_id)` `ON DELETE CASCADE` | Spectateur : destinataire ayant accès, jamais l'expéditeur |

- **Aucune date** (minimisation, écart assumé avec la convention `created_at` / `updated_at`) : la
  pastille n'a besoin que de « vu / pas vu ». Une date serait une trace comportementale (heure de
  consultation), un accusé de lecture horodaté au moindre accès indu (sauvegarde, requête
  d'administration). La ligne est immuable (insertion, puis suppression), sans trigger.
- **Clé primaire composite** (table d'association, comme `item_reactions` et `item_keys`) plutôt
  qu'un UUID v7 : la paire est l'invariant (idempotence par `ON CONFLICT`), et un UUID v7 porte
  l'horodatage de sa création dans ses 48 premiers bits : il réintroduirait la date retirée.
- **3NF** : ni calendrier ni expéditeur recopiés. « Le spectateur est un destinataire actuel » est
  imposé par `public.mark_items_seen` (`private.can_access_item`, sous verrou de la ligne du
  destinataire) et par la suppression au retrait (trigger `remove_item_keys`).
- **Cycle de vie** : supprimée avec l'item (cascade, purge d'un calendrier comprise), avec le
  compte du spectateur (cascade), au **remplacement du média** (trigger `remove_views_on_replace`
  de `items` : le nouveau média est de nouveau « à voir » ; même cas rare que pour les réactions,
  une case jamais livrée refermée pour tous) et au retrait du spectateur des destinataires
  (trigger `remove_item_keys` de `calendar_recipients` : réajouté, il retrouve ses cases « à
  voir »).
- **Droits** : `SELECT` pour `authenticated` seulement ; aucune écriture pour `anon`,
  `authenticated` ni `service_role` (fonction seulement). **RLS** : une seule politique,
  `item_views_select_own` (`viewer_id = auth.uid()`, appareil vérifié). **Aucune politique
  pour l'expéditeur** (contrairement à `item_reactions`). Sans `can_access_item` par ligne : la
  ligne ne dit rien d'autre que « j'ai vu cet item », sur le seul appelant.
- **Sans effet observable par l'expéditeur** : le gel suit l'ouverture de la case et la première
  livraison (`first_delivered_at`), inchangés ; aucun journal, aucune notification, aucun
  compteur partagé.
- **Index** : clé primaire (idempotence, anti-jointure « pas encore vu » de
  `received_unseen_calendars`, vues de quelques items lues par le client, clé étrangère `item_id`
  par le préfixe) ; `item_views_viewer_id_idx` (vues d'un compte pour la RLS, clé étrangère
  `viewer_id`, retrait d'un destinataire).

### Bucket `item-media` (`storage.buckets`)

Créé par la migration `20261130130000` (insertion SQL : même résultat en local, sur Supabase
Cloud et en auto-hébergé). **Privé**, `file_size_limit` = 52 428 841 octets depuis la migration
`20261213091000` (enveloppe maximale, celle d'une vidéo, domaine `public.media_envelope_size` ; la
borne par type est vérifiée par la route d'envoi et par `mark_item_uploaded` via la taille
annoncée), `allowed_mime_types` = `application/octet-stream` seul.
**Aucune politique** sur `storage.objects` : `anon` et `authenticated` n'y lisent ni n'écrivent
rien ; seul le serveur y accède : écriture par la route d'envoi du site web avec le client
`service_role` et `upsert: false` (5c-2, un fichier existant n'est jamais remplacé ;
[ADR 0017](adr/0017-envoi-des-photos-web.md), D3), lecture par une URL signée de 60 s délivrée
par l'Edge Function de révélation (étape 6). Chemins : `{calendar_id}/{item_id}/{revision}/photo` et `.../thumbnail`
(`private.item_media_object_name`), sans nom ni métadonnée lisible ; la révision dans le chemin
fait qu'un remplacement n'écrase jamais l'ancien fichier. Les fichiers remplacés ou retirés sont
supprimés par l'API de stockage (Supabase interdit la suppression SQL), après la réponse : après
une confirmation, ceux des révisions strictement plus anciennes de l'item ; après un retrait,
tous ceux de l'item (5c-2). Les **orphelins** (révision remplacée, item retiré ou purgé,
calendrier purgé, chemin inconnu, créés depuis plus d'1 h) sont désignés par
`public.list_orphan_media` et supprimés par la route de maintenance, par l'API de stockage (8a,
voir « Hygiène des données »).

### `audit.audit_log`

Journal de sécurité en ajout seul. Aucun droit pour `anon`, `authenticated` ni `service_role` ;
RLS activée sans politique.

| Colonne      | Type                 | Contraintes                              | Rôle                                                        |
| ------------ | -------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| `id`         | `uuid`               | PK, `uuid_generate_v7()`                 | Identifiant de l'événement                                  |
| `actor_id`   | `uuid`               | sans FK                                  | Auteur (NULL : système ou visiteur non identifié)           |
| `action`     | `audit.audit_action` | `NOT NULL`                               | Nature de l'événement                                       |
| `target_id`  | `uuid`               | sans FK                                  | Objet concerné, selon `action`                              |
| `ip_hash`    | `bytea`              | 32 octets                                | Empreinte à clé secrète de l'IP ; NULL si écrit par trigger |
| `created_at` | `timestamptz`        | `NOT NULL`, imposé à `now()` par trigger | Date (pas d'`updated_at` : immuable)                        |

- **Sans clé étrangère** : le journal survit à la suppression du compte, et reste conservé jusqu'à
  sa purge, 1 an après chaque événement.
- **Aucun texte libre** : ni email, ni IP, ni pseudo ; `pseudo_changed` ne porte que le compte.
- **Immuabilité** : triggers refusant `UPDATE`, `TRUNCATE` et `DELETE`, y compris pour le
  propriétaire, sauf `DELETE` d'une ligne plus ancienne que `private.audit_retention()` (1 an).
- **Date imposée** : trigger `set_created_at` (`BEFORE INSERT`), `created_at = now()` quel que
  soit l'auteur, propriétaire compris (une ligne antidatée pourrait sinon être purgée aussitôt).
- **Index** `audit_log_created_at_idx` : purge par ancienneté.

### `private.auth_attempts`

Compteurs de tentatives d'authentification, pour le verrouillage progressif et la limitation de
débit. Jamais exposé ; aucun droit pour les rôles de l'API ; RLS activée sans politique.

| Colonne             | Type                           | Contraintes                       | Rôle                                                                                                                         |
| ------------------- | ------------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `action`            | `private.auth_attempt_action`  | PK (1/3)                          | Opération limitée                                                                                                            |
| `subject_kind`      | `private.auth_attempt_subject` | PK (2/3)                          | `identifier` ou `ip`                                                                                                         |
| `subject_hash`      | `bytea`                        | PK (3/3) ; 32 octets              | Empreinte à clé de l'email ou de l'IP ; SHA-256 du compte (`pseudo_change`, `key_backup_delivery`, `passkey_backup_change`…) |
| `attempt_count`     | `integer`                      | ≥ 0                               | Tentatives dans la fenêtre                                                                                                   |
| `window_started_at` | `timestamptz`                  | `NOT NULL`                        | Début de la fenêtre                                                                                                          |
| `lockout_count`     | `integer`                      | ≥ 0                               | Verrouillages subis (chacun double le suivant)                                                                               |
| `locked_until`      | `timestamptz`                  |                                   | Fin du verrouillage en cours                                                                                                 |
| `last_attempt_at`   | `timestamptz`                  | `NOT NULL`                        | Dernière tentative                                                                                                           |
| `created_at`        | `timestamptz`                  | `NOT NULL DEFAULT now()`          | Création                                                                                                                     |
| `updated_at`        | `timestamptz`                  | `NOT NULL DEFAULT now()`, trigger | Dernière modification                                                                                                        |

Règles (`private.auth_attempt_policy`, valeurs fixées à l'étape 3a, ajustables après la bêta) :

| Opération                  | Identifiant                                                                       | IP                                               |
| -------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------ |
| `sign_in`, `mfa_verify`    | 5 par 15 min ; 1 min, doublé, plafond 1 h                                         | 30 par 15 min ; 15 min, doublé, plafond 1 h      |
| `sign_up`                  | 3 par heure ; 1 h, doublé, plafond 24 h                                           | 10 par heure ; 1 h, doublé, plafond 24 h         |
| `magic_link`               | 3 par heure ; 1 h, plafond 1 h                                                    | 10 par heure ; 1 h, doublé, plafond 24 h         |
| `password_reset`           | 3 par heure ; 1 h, plafond 1 h                                                    | 10 par heure ; 1 h, plafond 1 h                  |
| `pseudo_change`            | 5 par 24 h (compte) ; verrou de 24 h                                              | 20 par 24 h ; verrou de 24 h                     |
| `key_backup_delivery`      | 5 par 24 h (compte, phrase, passkey et transfert confondus) ; verrou de 24 h      | 20 par 24 h ; verrou de 24 h                     |
| `device_verification`      | 10 par 15 min (compte) ; 15 min, doublé, plafond 1 h                              | 30 par 15 min ; 15 min, doublé, plafond 1 h      |
| `contact_invitation`       | 20 par 24 h (compte invitant) ; verrou de 24 h                                    | 50 par 24 h ; verrou de 24 h                     |
| `contact_invitation_email` | Retirée (8b-1) : plus consommée ; règle gardée (1 par 24 h)                       | (règle gardée pour l'invariant, non atteinte)    |
| `contact_change`           | (règle déclarée, non atteinte : invariant du test 007)                            | 200 par 24 h ; 1 h, doublé, plafond 24 h         |
| `item_upload`              | 300 par 24 h (compte, tenu en base) ; verrou de 24 h                              | (règle gardée pour l'invariant, non atteinte)    |
| `calendar_change`          | (règle déclarée, non atteinte : invariant du test 007)                            | 1000 par 24 h ; 1 h, doublé, plafond 24 h        |
| `item_download`            | 2000 par 24 h (compte, tenu en base) ; verrou de 24 h                             | 3000 par 24 h ; verrou de 24 h                   |
| `notification_settings`    | (règle déclarée, non atteinte : invariant du test 007)                            | 50 par 24 h ; 1 h, doublé, plafond 24 h          |
| `media_upload`             | 800 par 24 h (compte, compté par la route) ; verrou de 24 h                       | (règle gardée pour l'invariant, non atteinte)    |
| `security_email`           | 5 par 24 h (compte et type d'alerte, compté par le serveur) ; verrou de 24 h      | (règle gardée pour l'invariant, non atteinte)    |
| `passkey_backup_change`    | 10 par 24 h (compte, tenu en base) ; verrou de 24 h                               | 30 par 24 h ; 1 h, doublé, plafond 24 h          |
| `item_view`                | 600 par heure (compte, compté par l'action serveur) ; 15 min, doublé, plafond 1 h | (règle déclarée aux mêmes valeurs, non atteinte) |
| `device_transfer`          | 10 par heure (compte, tenu en base) ; 1 h, doublé, plafond 24 h                   | 30 par heure ; 1 h, doublé, plafond 24 h         |
| `device_transfer_poll`     | (règle déclarée aux mêmes valeurs, non atteinte : invariant du test 007)          | 600 par heure ; 15 min, doublé, plafond 1 h      |

Plafond de 1 h par identifiant pour `password_reset` et `magic_link` : un tiers qui connaît
l'email d'un compte peut retarder sa réinitialisation ou sa connexion par lien d'au plus 1 h.

`device_verification` (3c-1, décision de Thibaut du 2026-11-29) : l'action serveur compte chaque
publication du premier jeu de clés, chaque émission de défi et chaque réponse
(`consume_auth_attempt`), par compte et par IP, et efface le
compteur du compte après une vérification réussie. Le compteur par compte n'est alimenté que pour
le compte de la session authentifiée : il ne gêne que son titulaire, au plus 1 h. Valeur ajoutée
par la migration `20261129193216` (voir « Types et domaines »).

`contact_invitation` et `contact_invitation_email` (4a, migration `20261130100000`) :

- par compte invitant, 20 envois par 24 h : une personne qui invite sa famille en bêta en envoie
  une dizaine ; au-delà, l'usage ressemble à une collecte ou à du harcèlement. Compté **en base**
  par `public.send_contact_invitation` à **chaque appel valide**, silencieux compris : le
  verrouillage ne dépend que du nombre d'appels, jamais de l'existence des comptes visés ;
- par IP, 50 par 24 h (plusieurs membres d'un foyer partagent une IP), compté par l'action
  serveur (`consume_auth_attempt('contact_invitation', 'ip', …)`) ;
- par compte invité, **un seul email de synthèse par 24 h** (relecture de sécurité 4a, N2) :
  `contact_invitation_email`, **retirée depuis 8b-1** (migration `20261205090000`,
  [ADR 0023](adr/0023-emails-plafond-et-invitations-differees.md), D2). Elle n'est plus consommée :
  l'email d'invitation est réservé par `public.claim_due_invitation_emails` (voir
  `private.contact_invitation_email_state`), toujours au plus un par invité et par 24 h, mais
  différé et regroupé. La valeur d'enum et ses deux règles restent en base (une valeur d'enum ne
  se retire pas simplement ; `record_auth_attempt` lit la règle en `into strict`, invariant vérifié
  par le test 007) ; aucune enveloppe ne l'atteint.

`contact_change` (4b, migration `20261130110000`, relecture de sécurité 4b, N1) : l'action
serveur appelle `consume_auth_attempt('contact_change', 'ip', …)` avant chaque acceptation, refus
ou retrait d'un contact, et (4c) avant chaque enregistrement d'une vérification
(`set_contact_verification`, sans nouveau compteur). Par IP seulement : ces opérations portent sur les propres invitations et
contacts du compte, déjà bornés ; la limite vise le martèlement de l'API. 200 par 24 h laissent de
la marge à un foyer derrière une même IP ; verrou d'1 h (court pour une IP partagée), doublé à
chaque récidive jusqu'à 24 h pour qu'un script ne reprenne pas 200 opérations par heure. La règle
par identifiant n'est atteinte par aucune enveloppe ; elle existe pour l'invariant du test 007
(`record_auth_attempt` lit la règle en `into strict`).

`item_download` (étape 6, migration `20261201090000`,
[ADR 0018](adr/0018-revelation-et-urls-signees.md), D6) : par compte, compté **en base** par
`public.authorize_item_delivery` à chaque appel valide, livraison accordée ou refus d'accès (un
refus renvoie NULL sans exception : la transaction est validée et la tentative reste comptée ;
c'est la seule borne qui vaut pour tous les clients, l'Edge Function appelée par le serveur web ne
voyant pas l'IP de l'utilisateur) ; par IP, compté par la route web `GET /api/item-reveal/…`
(`consume_auth_attempt('item_download', 'ip', …)`, refus compris). Un calendrier compte au plus 200
photos et 200 miniatures : une consultation complète, répétée plusieurs fois par jour, reste loin
de 2000 ; au-delà, l'usage ressemble à une aspiration. 3000 par IP pour un foyer derrière une même
IP. Verrou de 24 h d'emblée (et non 1 h doublé) : avec 1 h doublé, un script reprendrait 2000
téléchargements après 1 h, 2 h, 4 h…, soit plusieurs fois le plafond dans la journée ; le verrou de
24 h fait respecter le budget journalier tel quel.
Ce compteur borne un **nombre** de fichiers ; le **volume** (vidéos jusqu'à 50 Mio) est borné à
part, 1 Gio par compte et par 24 h glissantes (`private.download_volume_buckets`, ADR 0051).

`notification_settings` (7b-1, migration `20261202090000`,
[ADR 0020](adr/0020-notifications-email.md), D4) : l'action serveur « Réglages > Notifications »
appelle `consume_auth_attempt('notification_settings', 'ip', …)` avant
`public.set_notification_preferences`, comme les autres réglages et écritures (`pseudo_change`,
`contact_change`, `calendar_change` : un compteur par IP propre à chaque domaine). Par IP
seulement : l'écriture ne touche que la propre ligne du compte, sans coût ni effet visible par un
autre compte ; la limite vise le martèlement de l'API. 50 par 24 h (un réglage se change quelques
fois ; marge pour un foyer derrière une IP) ; verrou d'1 h doublé jusqu'à 24 h (aucun budget
journalier à faire respecter, une IP partagée ne doit pas être bloquée une journée). La règle par
identifiant n'est atteinte par aucune enveloppe (invariant du test 007).

Le même compteur `notification_settings` par IP couvre, depuis 7b-2 (migration `20261203090000`,
[ADR 0021](adr/0021-notifications-web-push.md), D4), l'enregistrement et la suppression d'un
abonnement web push (`public.register_push_subscription`, `public.remove_push_subscription`) :
même domaine (réglages des notifications), même risque (martèlement de l'API). Aucune valeur
d'enum nouvelle, donc aucune reconstruction de type au retour arrière.

`media_upload` (8a, migration `20261204090000`, [ADR 0022](adr/0022-hygiene-des-donnees.md), D4 ;
relecture 5c-2, N2) : fichiers chiffrés déposés, **par compte**, comptés par la route de dépôt
`PUT /api/item-media/…` avant l'écriture, par
`consume_auth_attempt('media_upload', 'identifier', <empreinte à clé du compte>)` (la même
empreinte que `mfa_verify` par compte : `hashAttemptSubject('account', userId)`), refus compris
(un 409 « déjà en place » coûte un dépôt). 800 = 300 items créés ou remplacés par 24 h
(`item_upload`) × 2 fichiers, plus 200 de marge pour les reprises (place d'envoi refusée, 409,
rejet) : un usage légitime complet ne doit pas verrouiller le compte (relecture 8a, N3). Verrou de 24 h d'emblée,
comme `item_upload` et `item_download` (budget journalier). Pourquoi par la route et non en base :
le dépôt écrit directement dans le stockage (ADR 0017, D3), aucune fonction de la base ne le
fait ; le couple ('media_upload', 'identifier') est donc dans la liste fermée des enveloppes, en
comptage seulement (jamais effacé : un dépôt réussi ne rend pas de budget). Une action serveur
boguée pourrait gonfler ce compteur, pas l'effacer. L'IP de la route reste comptée par
`calendar_change` ; la règle par IP de `media_upload` n'est atteinte par aucune enveloppe
(invariant du test 007).

`security_email` (8b-1, migration `20261205090000`,
[ADR 0023](adr/0023-emails-plafond-et-invitations-differees.md), D1 ; relecture 3c-2, N1) :
plafond commun des alertes de sécurité envoyées par le serveur web, **par compte et par type
d'alerte** : le serveur appelle
`consume_auth_attempt('security_email', 'identifier', <empreinte à clé de « {compte}:{type} »>)`
(`hashAttemptSubject('account', …)` ; un identifiant de compte est un UUID, sans deux-points, donc
sans ambiguïté) avant chaque alerte, dans `sendSecurityAlert` (sauf `key_backup_delivered`, jamais
plafonnée : chaque remise est déjà bornée par `deliver_key_backup` ; relecture 8b-1, N1). 5 par
24 h et par type (au plus
5 remises de la sauvegarde par 24 h, quelques déconnexions d'appareils), verrou de 24 h d'emblée
(budget journalier d'emails). Par type : une rafale d'un type ne fait pas taire une alerte d'un
autre type. Plafond atteint : l'email ne part pas, l'action continue ; compteur en panne : l'email
part (échec ouvert, ADR 0023). Couple ('security_email', 'identifier') dans la liste fermée des
enveloppes, en **comptage seulement** (jamais effacé : un email envoyé ne rend pas de budget) ;
la règle par IP n'est atteinte par aucune enveloppe (invariant du test 007). Pourquoi par le
serveur et non en base : plusieurs alertes suivent des opérations qui ne passent par aucune
fonction de la base (déconnexion générale, facteur MFA retiré par Supabase Auth).

`passkey_backup_change` (migration `20261210090000`,
[ADR 0032](adr/0032-sauvegarde-des-cles-par-passkey.md), D3) : enregistrements (remplacements
compris) et retraits **effectifs** d'une sauvegarde par passkey, **par compte**, comptés en base par
`public.register_passkey_backup` et `public.remove_passkey_backup` (`consume_account_attempt`,
après les contrôles d'appareil et de jeu de clés : un refus n'est pas compté, un retrait sans effet
non plus) ; par IP, comptés par l'action serveur avant chaque appel
(`consume_auth_attempt('passkey_backup_change', 'ip', …)`, couple de la liste fermée, comptage
seulement). Pourquoi 10 : au plus 5 passkeys par compte, en ajouter 5 puis en retirer 5 tient dans
la journée ; au-delà, une session (volée ou boguée) martèle les sauvegardes et les emails
d'alerte. Verrou de 24 h d'emblée (budget journalier, comme `pseudo_change`). Par IP : 30, verrou
d'1 h doublé jusqu'à 24 h (IP partagée). La **remise** d'une enveloppe par passkey n'a pas de
compteur propre : elle consomme `key_backup_delivery` par compte, comme la phrase (5 remises par
24 h au total : alterner phrase et passkey ne double pas le budget).

`item_view` (migration `20261214090000`, [ADR 0038](adr/0038-cases-vues-et-pastilles.md),
relecture de sécurité N1, ASVS V11.1.4) : appels de `public.mark_items_seen`, **par compte**,
comptés par l'action serveur après la vérification de session et avant l'appel
(`consume_auth_attempt('item_view', 'identifier', empreinte à clé du compte)`, couple de la liste
fermée, comptage seulement, jamais effacé). 600 par fenêtre d'1 h (dix par minute : un parcours
légitime de tous ses calendriers reste loin en dessous), puis verrou de 15 min doublé à chaque
récidive, plafonné à 1 h : le marquage n'écrit qu'une ligne minuscule par item, un budget
journalier priverait seulement le destinataire de pastilles justes. La règle par IP est déclarée
aux mêmes valeurs (invariant du test 007) mais hors liste fermée, donc jamais atteinte.

`device_transfer` (migration `20261218090000`, ADR 0047) : ouvertures
(`public.start_device_transfer`) et jonctions (`public.join_device_transfer`) d'un transfert entre
appareils par QR code, **par compte**, comptées en base après les contrôles (un refus n'est pas
compté) ; par IP, comptées par l'action serveur avant chaque appel
(`consume_auth_attempt('device_transfer', 'ip', …)`, couple de la liste fermée, comptage
seulement). Pourquoi 10 par heure : un ajout réussi coûte 2 (ouverture et jonction), un QR code
expiré ou mal scanné 2 de plus ; cinq essais complets dans l'heure couvrent un usage maladroit.
Verrou d'1 h doublé jusqu'à 24 h : une personne qui s'y reprend n'est pas bloquée une journée,
une récidive l'est. L'interrogation, le dépôt et l'annulation ne sont pas comptés en base
(bornés par les ouvertures et jonctions, ou sans effet) ; la **relève** consomme
`key_backup_delivery` par compte, comme la phrase et la passkey (5 remises par 24 h au total).

`device_transfer_poll` (migration `20261219090000`, ADR 0047, PR B) : interrogations
(`public.poll_device_transfer`), dépôts (`public.seal_device_transfer`) et annulations
(`public.cancel_device_transfer`) d'un transfert, **par IP seulement**, comptés par l'action
serveur avant chaque appel
(`consume_auth_attempt('device_transfer_poll', 'ip', …)`, couple de la liste fermée, comptage
seulement, jamais effacé ; règle 13 du CLAUDE.md). Pourquoi un compteur dédié : le nouvel appareil
interroge toutes les 2 s pendant au plus 5 minutes, soit environ 150 appels par transfert, que
`device_transfer` (30 par heure et par IP) ne peut pas absorber sans affaiblir la limite des
ouvertures. 600 par fenêtre d'1 h : quatre transferts complets depuis la même IP (foyer derrière
une même box) ; verrou de 15 min doublé, plafonné à 1 h, comme `item_view` : interroger ne crée
rien et ne renvoie jamais l'enveloppe, un budget journalier ne priverait que l'utilisateur. La
règle par compte est déclarée aux mêmes valeurs (invariant du test 007) mais hors liste fermée et
consommée par aucune fonction de la base, donc jamais atteinte : le volume par compte est déjà
borné par `device_transfer`.

Le comptage par compte passe par `private.consume_account_attempt` : contrôle et comptage
atomiques sous verrou de ligne (même schéma que `consume_auth_attempt`, B2), contrairement à
`auth_attempt_retry_after` puis `record_auth_attempt` en deux instructions.

- **Oubli** : un compteur est remis à zéro (et purgeable) seulement quand
  `greatest(last_attempt_at, locked_until) <= now() - 24 h` (`private.auth_attempt_is_forgotten`).
  Avec la seule dernière tentative, un verrou de 24 h se terminerait au moment de l'oubli et la
  récidive repartirait d'1 h.
- **Index** `auth_attempts_forget_at_idx` (expression `greatest(last_attempt_at, locked_until)`) :
  purge.
- Un sujet est compté qu'un compte existe ou non (aucune énumération). Usage prévu par les actions
  serveur : avant l'opération, `public.consume_auth_attempt`, qui contrôle et compte la tentative
  atomiquement (IP et identifiant), puis `clear_auth_attempts` sur l'identifiant après un succès.
  Lire `auth_attempt_retry_after` puis compter par `record_auth_attempt` en deux RPC laisse passer
  des requêtes parallèles avant le premier comptage (relecture de sécurité B2). `pseudo_change`
  par compte est compté par `public.set_pseudo` elle-même (changements réussis seulement), et
  `key_backup_delivery` par compte par `public.deliver_key_backup` ; le comptage par IP de ces
  deux opérations revient à l'action serveur. Les actions serveur passent par les enveloppes
  `public.auth_attempt_retry_after`, `public.record_auth_attempt` et `public.clear_auth_attempts`
  (listes fermées, voir « Enveloppes des actions serveur »).

### `private.released_pseudos`

Pseudos libérés (changement de pseudo ou suppression du compte), réservés 30 jours à leur ancien
titulaire. Jamais exposé ; aucun droit pour les rôles de l'API ; RLS activée sans politique.

| Colonne       | Type            | Contraintes                                        | Rôle                                              |
| ------------- | --------------- | -------------------------------------------------- | ------------------------------------------------- |
| `pseudo`      | `public.pseudo` | PK                                                 | Pseudo libéré                                     |
| `released_by` | `uuid`          | `NOT NULL`, sans FK                                | Ancien titulaire, seul à pouvoir le reprendre     |
| `released_at` | `timestamptz`   | `NOT NULL DEFAULT now()`                           | Début du gel (`private.pseudo_freeze_duration()`) |
| `created_at`  | `timestamptz`   | `NOT NULL DEFAULT now()`                           | Création                                          |
| `updated_at`  | `timestamptz`   | `NOT NULL DEFAULT now()`, trigger `set_updated_at` | Dernière modification (nouvelle libération)       |

- **Sans clé étrangère** : le pseudo d'un compte supprimé reste gelé.
- **Index** `released_pseudos_released_at_idx` : purge des réservations échues.

### `private.mfa_enrollments`

Enrôlements TOTP **connus** : facteurs enrôlés par le parcours de Lueur (action serveur,
`public.register_mfa_enrollment`), au plus un par utilisateur. Jamais exposé ; aucun droit pour les
rôles de l'API, `service_role` compris ; RLS activée sans politique.

| Colonne      | Type          | Contraintes                                        | Rôle                                       |
| ------------ | ------------- | -------------------------------------------------- | ------------------------------------------ |
| `factor_id`  | `uuid`        | PK ; FK `auth.mfa_factors(id)` `ON DELETE CASCADE` | Facteur TOTP vérifié                       |
| `user_id`    | `uuid`        | `UNIQUE` ; FK `auth.users(id)` `ON DELETE CASCADE` | Titulaire ; un seul enrôlement par compte  |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()`                           | Enrôlement (pas d'`updated_at` : immuable) |

- **Dénormalisation assumée** : `user_id` se déduit de `auth.mfa_factors.user_id`. Il est
  nécessaire à la contrainte « au plus un enrôlement par utilisateur » (`mfa_enrollments_user_id_key`,
  qui sert aussi d'index à la clé étrangère et aux recherches par compte). Une clé étrangère
  composite vers `auth.mfa_factors (id, user_id)` exigerait une contrainte sur une table de GoTrue ;
  la cohérence est vérifiée par `register_mfa_enrollment`, seul point d'écriture, et un facteur ne
  change jamais de titulaire.
- **Facteur inconnu** : un facteur vérifié de `auth.mfa_factors` (tout type) absent de cette table a
  été enrôlé hors de notre parcours, par exemple par une session volée directement auprès de GoTrue
  (`POST /factors` en aal1). Le serveur le supprime à l'étape MFA de la connexion
  (`public.unknown_verified_mfa_factors`, décision de Thibaut du 2026-11-29).
- **Cascade** : retirer le facteur par n'importe quelle route (API d'administration,
  `DELETE /factors/{id}`, suppression du compte) retire l'enrôlement et ses codes.

### `private.mfa_recovery_codes`

Codes de secours MFA, **10 par enrôlement**, à usage unique. Le serveur Next.js génère les codes
(60 bits chacun, au moins 50 exigés) et les hache (BLAKE2b-256 à clé `mfa-recovery-code`,
[ADR 0009](adr/0009-authentification-web-serveur.md)) : la base ne reçoit que les empreintes. Jamais
exposé ; aucun droit pour les rôles de l'API, `service_role` compris ; RLS activée sans politique.

| Colonne      | Type          | Contraintes                                          | Rôle                                    |
| ------------ | ------------- | ---------------------------------------------------- | --------------------------------------- |
| `id`         | `uuid`        | PK, `uuid_generate_v7()`                             | Identifiant                             |
| `factor_id`  | `uuid`        | FK `mfa_enrollments(factor_id)` `ON DELETE CASCADE`  | Enrôlement                              |
| `code_hash`  | `bytea`       | 32 octets ; `UNIQUE (factor_id, code_hash)`          | Empreinte à clé du code, jamais le code |
| `used_at`    | `timestamptz` | NULL tant que le code n'a pas servi ; ≥ `created_at` | Usage (unique)                          |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()`                             | Création                                |

- **Pas d'`updated_at`** : la seule modification est `used_at`, de NULL à une date, qui en tient lieu.
- **Code utilisé conservé** (et non supprimé) : il reste inutilisable si le retrait du facteur par
  GoTrue échoue après la consommation, et le compte des codes restants reste exact.
- **Index** `mfa_recovery_codes_factor_id_code_hash_key` (contrainte `UNIQUE`) : recherche d'un code
  (`consume_mfa_recovery_code`), cascade depuis `mfa_enrollments` et compte des codes restants.

### `private.mfa_totp_codes_used`

Codes TOTP déjà présentés, par compte, pendant 3 minutes (`private.totp_code_reuse_window()`) :
OWASP ASVS V2.8.4. Un test e2e a montré que GoTrue v2.198 accepte deux fois le même code dans sa
fenêtre ; l'action serveur réserve donc chaque code par `public.claim_totp_code` **avant** de le
transmettre à GoTrue, même s'il est faux. Jamais exposé ; aucun droit pour les rôles de l'API,
`service_role` compris ; RLS activée sans politique.

| Colonne     | Type          | Contraintes                                        | Rôle                                                          |
| ----------- | ------------- | -------------------------------------------------- | ------------------------------------------------------------- |
| `user_id`   | `uuid`        | PK (1/2) ; FK `auth.users(id)` `ON DELETE CASCADE` | Compte                                                        |
| `code_hash` | `bytea`       | PK (2/2) ; 32 octets                               | Empreinte du code (clé serveur `totp-replay`), jamais le code |
| `used_at`   | `timestamptz` | `NOT NULL DEFAULT now()`                           | Présentation ; purgée après 3 minutes                         |

- **Pas de `created_at` ni d'`updated_at`** : `used_at` est la date de création, et une ligne n'est
  jamais modifiée.
- **3 minutes** : GoTrue tolère ±1 pas de 30 s, soit 90 s de validité au plus ; le reste est une
  marge pour le décalage d'horloge.
- **Purge** : à chaque appel, `claim_totp_code` supprime les lignes échues **du compte appelant**.
  La table reste bornée par compte actif, sans tâche planifiée ; les lignes d'un compte qui ne se
  reconnecte plus restent jusqu'à la suppression du compte (au plus quelques lignes).
- **Index** : clé primaire `(user_id, code_hash)`, qui sert l'insertion `ON CONFLICT`, la purge par
  compte et la cascade.

### `private.device_challenges`

Défis de vérification des appareils (N7, étape 3c-1, décision de Thibaut du 2026-11-29) : 32 octets
aléatoires générés par le serveur Next.js avec libsodium (`packages/crypto` ; la base ne génère
rien, CLAUDE.md règle 2), liés au compte **et** à la session, valables 5 minutes
(`private.device_challenge_lifetime()`), à usage unique. L'appareil signe le défi en Ed25519 ;
l'action serveur vérifie la signature avec la clé de signature active du compte, puis appelle
`public.mark_device_verified`. Jamais exposé ; aucun droit pour les rôles de l'API, `service_role`
compris ; RLS activée sans politique.

| Colonne       | Type          | Contraintes                                               | Rôle                                          |
| ------------- | ------------- | --------------------------------------------------------- | --------------------------------------------- |
| `id`          | `uuid`        | PK, `uuid_generate_v7()`                                  | Identifiant                                   |
| `user_id`     | `uuid`        | FK `auth.users(id)` `ON DELETE CASCADE`                   | Compte                                        |
| `session_id`  | `uuid`        | FK `auth.sessions(id)` `ON DELETE CASCADE`                | Session de l'appareil à vérifier              |
| `challenge`   | `bytea`       | 32 octets exactement ; `UNIQUE`                           | Valeur du défi (non secrète, usage unique)    |
| `created_at`  | `timestamptz` | `NOT NULL DEFAULT now()`                                  | Émission                                      |
| `expires_at`  | `timestamptz` | `NOT NULL` ; `= created_at + device_challenge_lifetime()` | Fin de validité (non consommable à l'instant) |
| `consumed_at` | `timestamptz` | NULL tant que le défi est ouvert ; ≥ `created_at`         | Consommation (unique)                         |

- **Dénormalisations assumées** : `user_id` se déduit de `auth.sessions.user_id` ; il sert la purge
  par compte et le contrôle du compte à la consommation sans lire la table de GoTrue. Une clé
  étrangère composite vers `auth.sessions (id, user_id)` exigerait une contrainte sur une table de
  GoTrue ; la cohérence est vérifiée par `issue_device_challenge`, seul point d'écriture, et une
  session ne change jamais de titulaire. `expires_at` se déduit de `created_at` ; la contrainte
  `device_challenges_expires_at_check` l'empêche de diverger (colonne générée impossible :
  `timestamptz + interval` n'est pas `IMMUTABLE`).
- **Pas d'`updated_at`** : la seule modification est `consumed_at`, de NULL à une date.
- **Cascade** : fermer la session (déconnexion, révocation de l'appareil, suppression du compte)
  rend le défi caduc.
- **Purge** : à chaque émission, `issue_device_challenge` supprime les défis expirés ou consommés
  **du compte appelant**, et le défi ouvert de la même session (remplacement).
- **Index** :
  - `device_challenges_challenge_key` (`UNIQUE`) : invariant, une valeur ne désigne qu'une ligne ;
  - `device_challenges_session_id_open_key` (unique partiel `WHERE consumed_at IS NULL`) : au plus
    un défi ouvert par session ; sert la consommation et le remplacement ;
  - `device_challenges_session_id_idx` : cascade depuis `auth.sessions` (défis consommés compris,
    que l'index partiel ne couvre pas) ;
  - `device_challenges_user_id_idx` : purge par compte et cascade depuis `auth.users`.

### `private.session_reauthentications`

Preuves de réauthentification sans nouvelle session (étape 3d, ADR 0008 « À faire en 3d ») : pour
révoquer un **autre** appareil, l'utilisateur ressaisit son mot de passe (et son code TOTP si MFA)
sur l'appareil courant ; l'action serveur ouvre avec eux une session GoTrue jetable (comptée sur
les compteurs `sign_in`), puis appelle `public.record_session_reauthentication`, qui vérifie cette
preuve **en base**, supprime la session jetable et enregistre la preuve pour la session
**courante**. Évite le coût d'une reconnexion (nouvel appareil, place consommée sur les 10 par
24 h, vérification par la phrase). Jamais exposée ; aucun droit pour les rôles de l'API,
`service_role` compris ; RLS activée sans politique.

| Colonne              | Type          | Contraintes                                     | Rôle                                           |
| -------------------- | ------------- | ----------------------------------------------- | ---------------------------------------------- |
| `session_id`         | `uuid`        | PK ; FK `auth.sessions(id)` `ON DELETE CASCADE` | Session réauthentifiée (une ligne par session) |
| `user_id`            | `uuid`        | FK `auth.users(id)` `ON DELETE CASCADE`         | Compte                                         |
| `reauthenticated_at` | `timestamptz` | `NOT NULL`                                      | Dernière preuve (heure du serveur)             |

- **Bornée** : une ligne par session (clé primaire `session_id`), réécrite à chaque preuve
  (upsert) ; supprimée avec la session (déconnexion, révocation, suppression du compte).
- **Liée à la session** : une preuve obtenue depuis un appareil ne sert pas à une autre session du
  même compte.
- **Dénormalisation assumée** : `user_id` se déduit de `auth.sessions.user_id` ; il permet la
  comparaison avec `auth.uid()` sans lire la table de GoTrue. Même choix que
  `private.device_challenges` (clé composite impossible sans contrainte sur une table de GoTrue) ;
  cohérence vérifiée par `record_session_reauthentication`, seul point d'écriture.
- **Ni `created_at` ni `updated_at`** : seule compte la date de la dernière preuve.
- **Clé primaire `session_id`** (et non `id` UUID v7) : la preuve n'a pas d'identité propre, elle
  est un attribut de la session (comme `profiles.user_id`).
- **Index** : clé primaire (lecture par `request_is_recently_authenticated`, upsert, cascade depuis
  `auth.sessions`) ; `session_reauthentications_user_id_idx` (cascade depuis `auth.users`).

### `private.notification_claims`

Notifications du jour de révélation **réservées** (étape 7b-1,
[ADR 0020](adr/0020-notifications-email.md), D2) : au plus une par compte, par jour local et par
canal, quel que soit le nombre de cases ou de calendriers. Réservée **avant** l'envoi (« au plus
une fois » : une panne SMTP fait perdre une notification, un envoi répété serait du harcèlement).
Jamais exposée ; aucun droit pour les rôles de l'API, `service_role` compris ; RLS activée sans
politique. Écrite et purgée par `public.claim_due_notifications` seule.

| Colonne        | Type                          | Contraintes                                           | Rôle                                                            |
| -------------- | ----------------------------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| `recipient_id` | `uuid`                        | PK (1/3) ; FK `profiles(user_id)` `ON DELETE CASCADE` | Compte notifié                                                  |
| `local_date`   | `date`                        | PK (2/3) ; de 2020-01-01 inclus à 2101-01-01 exclu    | Jour local du compte (date de `now()` dans son fuseau effectif) |
| `channel`      | `public.notification_channel` | PK (3/3)                                              | `email` (7b-1) ou `push` (7b-2), réservés indépendamment        |
| `created_at`   | `timestamptz`                 | `NOT NULL DEFAULT now()`                              | Date de la réservation ; purge après 7 jours                    |

- **Pourquoi dans `private`** (et non `public` sans droit) : aucun lecteur client prévu, ni en
  7b-1 ni en 7b-2 ; hors de `public`, la table n'est même pas décrite par PostgREST, et une
  erreur de `GRANT` future ne l'ouvrirait pas (précédents : `contact_invitation_cooldowns`,
  `mfa_totp_codes_used`).
- **Minimisation** : ni calendrier, ni item, ni nombre de cases ; la base n'apprend rien de plus
  que ce qu'elle sait déjà (une case s'est ouverte pour ce compte ce jour-là). Effacée après
  7 jours (à chaque appel de `claim_due_notifications`).
- **Pourquoi `local_date`** : « aujourd'hui » est le jour local du destinataire, qui ne se
  déduit pas de `created_at` sans le fuseau effectif **au moment** de la réservation (il peut
  changer ensuite). Au même instant, UTC+14 et UTC−12 sont à deux jours différents.
- **Pas d'`updated_at`** : une réservation n'est jamais modifiée (insérée, puis purgée).
- **Index** : clé primaire (« déjà réservé ? », `on conflict`, cascade par le préfixe
  `recipient_id`) ; `notification_claims_created_at_idx` (purge).

### `private.contact_invitation_email_state`

Emails d'invitation **réservés** (étape 8b-1,
[ADR 0023](adr/0023-emails-plafond-et-invitations-differees.md), D2) : au plus une ligne par
invité, celle de son **dernier** email d'invitation. Réservé **avant** l'envoi, comme
`notification_claims`. Jamais exposée ; aucun droit pour les rôles de l'API, `service_role`
compris ; RLS activée sans politique. Écrite et purgée par `public.claim_due_invitation_emails`
seule.

| Colonne            | Type          | Contraintes                                     | Rôle                                                                     |
| ------------------ | ------------- | ----------------------------------------------- | ------------------------------------------------------------------------ |
| `invitee_id`       | `uuid`        | PK ; FK `profiles(user_id)` `ON DELETE CASCADE` | Invité prévenu                                                           |
| `last_email_at`    | `timestamptz` | `NOT NULL DEFAULT now()` ; ≥ `created_at`       | Réservation du dernier email ; aucun autre avant 24 h                    |
| `notified_through` | `timestamptz` | `NOT NULL`                                      | `created_at` de la plus récente invitation couverte par ce dernier email |
| `created_at`       | `timestamptz` | `NOT NULL DEFAULT now()`                        | Premier email réservé pour cet invité                                    |

- **Pourquoi `notified_through`** (précision de l'ADR, qui ne parle que de la date du dernier
  email) : `contact_invitations.created_at` vaut `now()` de la transaction d'envoi, c'est-à-dire
  son **début**. Une invitation validée juste **après** une réservation qui ne l'a pas vue aurait
  un `created_at` antérieur à `last_email_at` et ne déclencherait jamais d'email. La comparaison
  porte donc sur la plus récente invitation **vue** ; une invitation invisible à ce moment-là est
  plus récente que toutes celles-ci (sauf validation croisée de deux invitations du même invité
  au même instant, couvertes alors par le même email au texte fixe).
- **Pourquoi dans `private`** : aucun lecteur client (comme `notification_claims`).
- **Minimisation** : ni invitant, ni invitation, ni nombre.
- **Pas d'`updated_at`** : la seule modification, la réservation d'un nouvel email, pose
  `last_email_at = now()` ; une colonne `updated_at` la répéterait (même choix que
  `contact_invitations.responded_at`).
- **Purge** (à chaque appel de `claim_due_invitation_emails`, sous son verrou) : états dont
  `notified_through` et `last_email_at` datent de plus de 30 jours
  (`private.contact_invitation_lifetime`). Sans effet sur les emails : une invitation couverte a
  expiré, et sans état seule une invitation plus récente déclenche un email. Pourquoi pas dans
  `run_maintenance_purges` : sa réponse a des colonnes fixes (il faudrait la supprimer et la
  recréer avec la route) ; la purge des `notification_claims` se fait déjà ainsi.
- **Reprise de l'ancien régime** (migration) : chaque compteur `contact_invitation_email` présent
  devient un état (dernier email et couverture à `last_attempt_at`).
- **Index** : clé primaire (jointure, `on conflict`, cascade) ;
  `contact_invitation_email_state_notified_through_idx` (purge).

### `private.push_subscriptions`

Abonnements **web push** (étape 7b-2, [ADR 0021](adr/0021-notifications-web-push.md), D2 à D4) :
une adresse de service de push par navigateur, rattachée à **un seul** compte (le dernier qui l'a
enregistrée), au plus 10 par compte. Jamais exposée ; aucun droit pour les rôles de l'API,
`service_role` compris ; RLS activée sans politique. Écrite et lue par
`register_push_subscription`, `remove_push_subscription`, `forget_push_endpoint`,
`push_endpoints_for` et `claim_due_notifications` seulement.

| Colonne        | Type                    | Contraintes                                                          | Rôle                                                                             |
| -------------- | ----------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `id`           | `uuid`                  | PK, `DEFAULT private.uuid_generate_v7()`                             | Identifiant de l'abonnement                                                      |
| `user_id`      | `uuid`                  | `NOT NULL` ; FK `profiles(user_id)` `ON DELETE CASCADE`              | Compte notifié par cette adresse                                                 |
| `endpoint`     | `private.push_endpoint` | `NOT NULL` ; `UNIQUE` (`push_subscriptions_endpoint_key`)            | Adresse fournie par le navigateur ; secret porteur, jamais renvoyé ni journalisé |
| `created_at`   | `timestamptz`           | `NOT NULL DEFAULT now()`                                             | Enregistrement pour ce compte (remis au transfert)                               |
| `last_used_at` | `timestamptz`           | nullable ; `>= created_at` (`push_subscriptions_last_used_at_check`) | Dernier envoi demandé (`push_endpoints_for`) ; NULL si aucun                     |

- **Pourquoi dans `private`** : aucun lecteur client (comme `notification_claims`) ; hors de
  `public`, PostgREST ne décrit pas la table et une erreur de `GRANT` future ne l'ouvrirait pas.
- **Minimisation** (ADR 0021, D2 et D3) : ni `p256dh` ni `auth` (push sans contenu, rien à
  chiffrer), ni appareil, ni agent utilisateur.
- **Adresse unique globalement** (et non par compte) : un navigateur ne produit qu'une adresse ;
  elle ne doit notifier que le compte qui l'utilise maintenant (navigateur partagé : transfert,
  voir « Abonnements web push »).
- **Pas d'`updated_at`** : la seule colonne modifiée en place est `last_used_at`, qui est
  elle-même la date de cette modification ; un `updated_at` en serait la copie exacte. Le
  transfert remet `created_at` (c'est l'enregistrement pour le nouveau compte) et efface
  `last_used_at`.
- **Index** : `push_subscriptions_endpoint_key` (recherche par adresse, `on conflict`, suppression
  et oubli) ; `push_subscriptions_user_id_idx` (clé étrangère et cascade, plafond de 10,
  `exists` du canal push et `not exists` du canal email (email de secours, ADR 0030) de
  `claim_due_notifications`, `user_id = any(...)` de `push_endpoints_for`).

### `private.security_signal_counts`

Compteurs **anonymes** des signaux de sécurité (étape 8c-1,
[ADR 0040](adr/0040-alertes-comportements-anormaux.md), D2) : un nombre par signal et par tranche
de 5 minutes. Jamais exposée ; aucun droit pour les rôles de l'API, `service_role` compris ; RLS
activée sans politique. Écrite par `private.count_security_signal` seule (appelée par
`public.authorize_item_delivery` à chaque refus d'accès), lue par `public.read_security_signals`,
purgée par `private.purge_security_signal_counts` (maintenance horaire).

| Colonne        | Type                      | Contraintes                                                    | Rôle                                        |
| -------------- | ------------------------- | -------------------------------------------------------------- | ------------------------------------------- |
| `signal`       | `private.security_signal` | PK (1/2)                                                       | Signal compté (`item_access_refused`)       |
| `bucket_start` | `timestamptz`             | PK (2/2) ; aligné sur 5 minutes UTC (`date_bin`, origine 2000) | Début de la tranche                         |
| `signal_count` | `integer`                 | `NOT NULL DEFAULT 0` ; ≥ 0                                     | Signaux comptés dans la tranche             |
| `created_at`   | `timestamptz`             | `NOT NULL DEFAULT now()`                                       | Premier signal de la tranche                |
| `updated_at`   | `timestamptz`             | `NOT NULL DEFAULT now()`, trigger                              | Dernier signal de la tranche (modification) |

- **Minimisation** : ni compte, ni item, ni IP, ni empreinte ; seulement un nombre par tranche.
  L'alerte n'a pas besoin de savoir qui ; l'enquête se fait dans le journal de sécurité.
- **Clé primaire naturelle** `(signal, bucket_start)` plutôt qu'un UUID v7 (écart assumé, comme
  `private.auth_attempts`) : la ligne **est** le compteur d'une tranche, sans identité propre ;
  la clé porte l'invariant (une ligne par tranche, ajout de 1 par `on conflict`).
- **Tranche alignée** (`security_signal_counts_bucket_start_check`) : une seule façon de nommer
  une tranche (`date_bin('5 minutes', …, '2000-01-01 00:00:00+00')`, fonction `IMMUTABLE`).
- **Contention** : les refus d'une même tranche mettent à jour la même ligne (verrou jusqu'à la
  fin de la RPC, courte) ; aucun interblocage (ordre unique « ligne de l'item, puis compteur »).
- **Purge** : tranches commencées il y a plus de 7 jours (`run_maintenance_purges`, colonne
  `security_signal_counts`).
- **Index** : clé primaire seule. Elle sert la lecture de la dernière heure (plage par signal) ;
  la purge (sans signal) parcourt au plus 2 016 lignes par signal (288 tranches par jour sur
  7 jours), moins coûteux qu'un index de plus écrit à chaque refus.

### `private.security_alert_state`

État des **alertes d'exploitation** envoyées (étape 8c-1,
[ADR 0040](adr/0040-alertes-comportements-anormaux.md), D4) : une ligne par catégorie, celle de
son dernier email **réservé**. Réservé **avant** l'envoi, comme `notification_claims` : une panne
d'envoi perd l'alerte jusqu'au créneau suivant, jamais de rafale. Jamais exposée ; aucun droit
pour les rôles de l'API, `service_role` compris ; RLS activée sans politique. Écrite par
`public.claim_security_alerts` seule.

| Colonne        | Type                              | Contraintes                               | Rôle                                               |
| -------------- | --------------------------------- | ----------------------------------------- | -------------------------------------------------- |
| `category`     | `private.security_alert_category` | PK                                        | Catégorie d'alerte                                 |
| `last_sent_at` | `timestamptz`                     | `NOT NULL DEFAULT now()` ; ≥ `created_at` | Dernière réservation ; aucun autre email avant 6 h |
| `created_at`   | `timestamptz`                     | `NOT NULL DEFAULT now()`                  | Premier email réservé pour cette catégorie         |
| `updated_at`   | `timestamptz`                     | `NOT NULL DEFAULT now()`, trigger         | Dernière modification                              |

- **Clé primaire naturelle** `category` (au plus quatre lignes) : la catégorie est l'identité de la
  ligne (comme `contact_invitation_email_state` par invité).
- **Aucune donnée personnelle** : ni adresse de destination, ni compte, ni nombre.
- **Pas de purge** : quatre lignes au plus (`egress` ajoutée par la migration `20261221203045`,
  ADR 0051).

### `private.download_volume_buckets`

**Volume** de fichiers chiffrés autorisés par compte et par tranche d'une heure (lot C ASVS 2.4.1
et 15.2.2, migration `20261221203045`, [ADR 0051](adr/0051-quota-de-volume.md)) : somme des tailles
vérifiées (`items.photo_size` ou `items.thumbnail_size` selon le rôle) des livraisons **accordées**
par `public.authorize_item_delivery`. Sert le quota de 1 Gio par compte et par 24 h glissantes et
les signaux de sortie. Jamais exposée ; aucun droit pour les rôles de l'API, `service_role`
compris ; RLS activée sans politique. Écrite par `private.consume_download_volume` seule, lue par
`private.download_volume_used` et `public.read_security_signals`, purgée par
`private.purge_download_volume_buckets` (maintenance horaire).

| Colonne        | Type          | Contraintes                                                                                       | Rôle                                       |
| -------------- | ------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `user_id`      | `uuid`        | PK (1/2) ; FK `auth.users(id)` `ON DELETE CASCADE` (`download_volume_buckets_user_id_fkey`)       | Compte livré (destinataire, ou expéditeur) |
| `bucket_start` | `timestamptz` | PK (2/2) ; aligné sur l'heure UTC (`private.download_volume_bucket_start`, `_bucket_start_check`) | Début de la tranche d'une heure            |
| `byte_count`   | `bigint`      | `NOT NULL` ; > 0 (`download_volume_buckets_byte_count_check`)                                     | Octets autorisés dans la tranche           |
| `created_at`   | `timestamptz` | `NOT NULL DEFAULT now()`                                                                          | Première livraison de la tranche           |
| `updated_at`   | `timestamptz` | `NOT NULL DEFAULT now()`, trigger                                                                 | Dernière livraison comptée (modification)  |

- **Quota** : `private.download_volume_quota()` = 1 073 741 824 octets (1 Gio), constante unique.
  Refus quand le volume de la fenêtre **plus** la taille du fichier demandé **dépasserait** le
  quota (l'atteindre pile est permis). Même réponse que le compteur de fichiers : `23514`
  « trop de téléchargements », sans détail.
- **Fenêtre glissante** : `private.download_volume_window_start()` = début de la tranche horaire
  en cours moins 24 h ; la fenêtre couvre la tranche en cours et les 24 précédentes (24 à 25 h
  d'historique) : aucune période de 24 h ne voit plus d'un quota livré au même compte. Critère
  unique du quota, des signaux et de la purge.
- **Ce qui est compté** : seulement les livraisons accordées (un refus ne crée aucune URL signée,
  donc ne fait sortir aucun octet), expéditeur compris (son aperçu sort les mêmes octets). Taille
  annoncée à la création et vérifiée contre le stockage par `mark_item_uploaded` avant `ready`.
- **Limite (relecture de sécurité du lot C, N1)** : une URL signée de 60 s n'est pas à usage
  unique ; le serveur web ne l'utilise qu'une fois, mais un appelant direct de l'Edge Function
  peut lancer autant de téléchargements parallèles qu'il veut pendant 60 s. Le quota borne les
  **autorisations** et **ne protège pas contre un client scripté** (ADR 0051, conséquences).
  Décision de Thibaut du 2026-12-21 : réserver l'Edge Function au serveur Next.js, dans une PR
  séparée, avant la bêta.
- **Clé primaire naturelle** `(user_id, bucket_start)` plutôt qu'un UUID v7 (écart assumé, comme
  `private.security_signal_counts`) : la ligne **est** le compteur d'une tranche ; la clé porte
  l'invariant (une ligne par compte et par heure, ajout par `on conflict`).
- **Identifiant du compte en clair** (et non une empreinte comme `private.auth_attempts`) : la clé
  étrangère efface les tranches avec le compte (ADR 0049). Ni item, ni calendrier, ni IP.
- **Concurrence** : `consume_download_volume` prend un verrou consultatif de transaction propre au
  compte (`hashtextextended('lueur.download_volume:' || compte, 0)`) avant de lire le volume : deux
  livraisons simultanées du même compte ne peuvent pas dépasser le quota, même à un changement
  d'heure. Ordre des verrous : compteur `item_download`, ligne de l'item, verrou de volume.
- **Purge** : tranches commencées avant le début de la fenêtre (`run_maintenance_purges`, colonne
  `download_volume_buckets`) : rien n'est gardé plus de 25 h.
- **Index** : clé primaire seule (`user_id` en tête) : somme par compte à chaque livraison (au plus
  25 lignes) et cascade. La purge et les signaux (une fois par heure) parcourent la table, au plus
  25 lignes par compte actif ; un index sur `bucket_start` coûterait à chaque nouvelle tranche.

## Types et domaines

| Type                               | Définition                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `public.account_type`              | Enum `personal`, `creator` (8 ter ; `creator` non utilisable en V1)                                                                                                                                                                                                                                                                                                                                                                                    |
| `public.contact_invitation_status` | Enum `pending`, `accepted`, `declined`, `cancelled` (`cancelled` réservé, écrit par aucune fonction en 4a)                                                                                                                                                                                                                                                                                                                                             |
| `public.device_platform`           | Enum `web`, `ios`, `android`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `public.iana_timezone`             | Domaine `text` : nom présent dans `pg_timezone_names`, casse exacte, hors `posix/`, `right/` et pseudo-fuseaux                                                                                                                                                                                                                                                                                                                                         |
| `public.pseudo`                    | Domaine `text` : `^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$` (ASCII minuscule, 3 à 30 caractères, sans sosie Unicode)                                                                                                                                                                                                                                                                                                                                         |
| `public.argon2id_kdf_params`       | Domaine `jsonb` : exactement `algorithm` (`argon2id13`), `opsLimit` (3 à 10), `memLimitBytes` (64 à 256 Mio), `salt` (32 hex min.)                                                                                                                                                                                                                                                                                                                     |
| `audit.audit_action`               | Enum des événements journalisés (liste ci-dessous)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `private.auth_attempt_action`      | Enum `sign_in`, `sign_up`, `password_reset`, `magic_link`, `mfa_verify`, `pseudo_change`, `key_backup_delivery`, `device_verification`, `contact_invitation`, `contact_invitation_email`, `contact_change`, `item_upload`, `calendar_change`, `item_download`, `notification_settings`, `media_upload`, `security_email`, `passkey_backup_change`, `item_view`, `device_transfer`, `device_transfer_poll` (`contact_invitation_email` retirée en 8b-1) |
| `public.passkey_credential_id`     | Domaine `text` (ADR 0032) : 22 à 1364 caractères (`char_length` : Postgres refuse une borne de répétition > 255) de `[A-Za-z0-9_-]` (base64url sans remplissage), comme `CREDENTIAL_ID_PATTERN` de `@lueur/crypto`                                                                                                                                                                                                                                     |
| `public.passkey_backup_envelope`   | Domaine `bytea` (ADR 0032) : 169 octets exactement, premier octet (version) = 1 ; NULL laissé passer (variable plpgsql), la colonne est `NOT NULL`                                                                                                                                                                                                                                                                                                     |
| `private.push_endpoint`            | Domaine `text` (7b-2) : 2048 caractères au plus ; `https://` sur `fcm.googleapis.com`, `updates.push.services.mozilla.com`, un sous-domaine de `push.apple.com` ou de `notify.windows.com` (minuscules, sans port ni identifiants), ou `http://127.0.0.1[:port]` (e2e) ; chemin facultatif en ASCII visible (0x21 à 0x7E)                                                                                                                              |
| `public.notification_channel`      | Enum `email`, `push` (7b-1 ; `push` utilisé à 7b-2, créé d'emblée pour ne pas reconstruire le type)                                                                                                                                                                                                                                                                                                                                                    |
| `public.media_type`                | Enum `photo`, `video` (5b ; `video` : ADR 0037, chiffrée en un bloc au format v1 comme une photo ; message vocal plus tard)                                                                                                                                                                                                                                                                                                                            |
| `public.audience_type`             | Enum `direct` (5b ; abonnés, acheteurs, public avec la monétisation, 8 ter)                                                                                                                                                                                                                                                                                                                                                                            |
| `public.calendar_visibility`       | Enum `private` (5b ; `public` réservé aux publications futures)                                                                                                                                                                                                                                                                                                                                                                                        |
| `public.item_status`               | Enum `pending`, `ready` (5b : envoi en deux temps)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `public.sealed_calendar_title`     | Domaine `bytea` : 304 octets exactement (titre rempli à 256 octets + 48 de scellé)                                                                                                                                                                                                                                                                                                                                                                     |
| `public.ed25519_signature`         | Domaine `bytea` : 64 octets exactement                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `public.blake2b_256_digest`        | Domaine `bytea` : 32 octets exactement                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `public.wrapped_item_key`          | Domaine `bytea` : 80 octets exactement (clé de 32 octets en sealed box)                                                                                                                                                                                                                                                                                                                                                                                |
| `public.media_envelope_size`       | Domaine `bigint` : 41 (contenu vide) à 52 428 841 (50 Mio + 41, une vidéo), comme `MAX_VIDEO_ENVELOPE_BYTES` de `@lueur/core` ; borne par type (26 214 441, `MAX_MEDIA_ENVELOPE_BYTES`, pour une photo et toute miniature) : `private.item_media_sizes_are_valid` et `items_media_sizes_check`                                                                                                                                                         |
| `public.sealed_item_reaction`      | Domaine `bytea` (ADR 0036) : 2 096 octets exactement (réaction remplie à 2 048 octets + 48 de scellé), comme `SEALED_ITEM_REACTION_BYTES` de `@lueur/crypto`                                                                                                                                                                                                                                                                                           |
| `public.reveal_local_timestamp`    | Domaine `timestamp without time zone` : seconde entière, de 2020-01-01 inclus à 2101-01-01 exclu                                                                                                                                                                                                                                                                                                                                                       |
| `private.auth_attempt_subject`     | Enum `identifier`, `ip`                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `private.security_signal`          | Enum `item_access_refused` (8c-1, ADR 0040 : refus de livraison compté anonymement ; d'autres signaux pourront s'ajouter)                                                                                                                                                                                                                                                                                                                              |
| `private.security_alert_category`  | Enum `sign_in`, `downloads`, `access_refused` (8c-1, ADR 0040 : catégories d'alerte d'exploitation), `egress` (ADR 0051, migration `20261221203045` : volume livré anormal sur 24 h)                                                                                                                                                                                                                                                                   |

Valeurs de `audit.audit_action` (cible `target_id` entre parenthèses quand elle est fixée) :

| Famille               | Valeurs                                                                                                                                                                                                        | Écrites par                                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentification      | `sign_up`, `sign_in_succeeded`, `sign_in_failed`, `sign_in_throttled`, `sign_out`, `password_changed`, `password_reset_requested`, `email_change_requested`, `mfa_factor_removed`                              | Actions serveur (`public.record_auth_event`), à partir de 3b                                                                                                          |
| MFA (base)            | `mfa_factor_enrolled` (facteur), `mfa_recovery_code_used` (facteur)                                                                                                                                            | `register_mfa_enrollment`, `consume_mfa_recovery_code` (refusés par `record_auth_event`)                                                                              |
| Appareils             | `device_registered` (appareil), `device_revoked` (appareil), `device_verified` (appareil)                                                                                                                      | Triggers de `devices`, `mark_device_verified`                                                                                                                         |
| Clés                  | `user_keys_published` (jeu de clés), `key_backup_stored` (jeu de clés), `key_backup_delivered` (appareil), `signup_reset` (compte)                                                                             | Triggers, `deliver_key_backup`, `reset_abandoned_signup`                                                                                                              |
| Profil                | `timezone_change_requested` (compte), `timezone_change_cancelled` (compte), `pseudo_changed` (compte, sans le pseudo)                                                                                          | Trigger de `profiles`, `set_pseudo`                                                                                                                                   |
| Contacts              | `contact_invitation_sent` (invitation), `contact_invitation_accepted` (invitation), `contact_invitation_declined` (invitation), `contact_removed` (l'autre compte), `contact_verified` (le contact, 4c)        | `send_contact_invitation`, `accept_contact_invitation`, `decline_contact_invitation`, `remove_contact`, `set_contact_verification`                                    |
| Calendriers (5b)      | `calendar_created`, `calendar_title_changed`, `calendar_deleted` (calendrier), `calendar_recipient_added`, `calendar_recipient_removed` (destinataire), `item_created`, `item_replaced`, `item_deleted` (item) | `create_calendar`, `set_calendar_title`, `delete_calendar`, `add_calendar_recipient`, `remove_calendar_recipient`, `create_item`, `replace_item_media`, `delete_item` |
| Livraison (6)         | `item_first_delivered` (item ; auteur : le destinataire), une fois par item, jamais pour l'expéditeur                                                                                                          | `authorize_item_delivery` (refusé par `record_auth_event`)                                                                                                            |
| Passkeys (ADR 0032)   | `passkey_backup_registered` (sauvegarde par passkey, remplacement compris), `passkey_backup_removed` (sauvegarde retirée), `passkey_backup_delivered` (appareil)                                               | `register_passkey_backup`, `remove_passkey_backup`, `deliver_passkey_backup` (refusés par `record_auth_event`)                                                        |
| Transferts (ADR 0047) | `device_transfer_delivered` (appareil cible ; auteur : le compte), à la relève d'un transfert par QR code                                                                                                      | `deliver_device_transfer` (refusé par `record_auth_event`)                                                                                                            |
| Compte (ADR 0049)     | `account_deleted` (le compte ; auteur : le compte), juste avant la suppression du compte, conservé après                                                                                                       | `delete_own_account` (refusé par `record_auth_event`)                                                                                                                 |

Les valeurs d'enum de l'étape 3a ont été créées d'emblée, car une valeur ajoutée par
`ALTER TYPE ... ADD VALUE` ne peut pas être retirée. Exception (3b-2) : `mfa_recovery_code_used`,
ajoutée par la migration `20261129163213`, parce que l'usage d'un code de secours (contournement de
la MFA) doit se distinguer du retrait d'un facteur par son titulaire. Son retour arrière
**reconstruit** `audit.audit_action` à l'identique (20 valeurs), convertit `audit_log.action` et
recrée `private.record_audit_event` ; il **refuse** de s'exécuter si le journal contient déjà un
événement `mfa_recovery_code_used` (journal en ajout seul : aucune trace n'est effacée pour revenir
en arrière).

Exception (3c-1) : `device_verification` de `private.auth_attempt_action`, ajoutée par la migration
`20261129193216` pour limiter l'émission et la réponse aux défis de vérification des appareils.
`ADD VALUE` étant dans la transaction de la migration, la nouvelle politique
`private.auth_attempt_policy` est créée avec `check_function_bodies = off` (comme pg_dump) : sinon
l'analyse du corps convertirait le littéral avant la validation (« unsafe use of new value »). Le
retour arrière **reconstruit** `private.auth_attempt_action` à l'identique (7 valeurs), convertit
`auth_attempts.action`, recrée les quatre fonctions dont la signature en dépend
(`auth_attempt_policy`, `auth_attempt_retry_after`, `record_auth_attempt`, `clear_auth_attempts`)
et restaure la liste fermée des enveloppes ; il **refuse** de s'exécuter s'il existe un compteur
`device_verification` (l'effacer lèverait en silence un verrouillage peut-être actif).

Exception (4a) : `contact_invitation_sent`, `contact_invitation_accepted`,
`contact_invitation_declined` et `contact_removed` de `audit.audit_action`, `contact_invitation` et
`contact_invitation_email` de `private.auth_attempt_action`, ajoutées par la migration
`20261130100000`. Même technique (`check_function_bodies = off` pour `auth_attempt_policy`). Le
retour arrière reconstruit les deux types à l'identique (21 et 8 valeurs), recrée
`record_audit_event` et les quatre fonctions des compteurs, et **refuse** de s'exécuter si le
journal contient un événement `contact_*` ou s'il existe un compteur `contact_invitation*`.

Exception (4b) : `contact_change` de `private.auth_attempt_action`, ajoutée par la migration
`20261130110000` (relecture de sécurité 4b, N1). Même technique. Le retour arrière reconstruit le
type à l'identique (10 valeurs), recrée les cinq fonctions dont la signature en dépend
(`auth_attempt_policy`, `consume_account_attempt`, `auth_attempt_retry_after`,
`record_auth_attempt`, `clear_auth_attempts`), restaure la liste fermée des enveloppes, et
**refuse** de s'exécuter s'il existe un compteur `contact_change`.

Exception (4c) : `contact_verified` de `audit.audit_action`, ajoutée par la migration
`20261130120000`, utilisée seulement dans le corps de `set_contact_verification` (résolu à
l'exécution). Le retour arrière reconstruit le type à l'identique (25 valeurs), recrée
`record_audit_event`, et **refuse** de s'exécuter si le journal contient un événement
`contact_verified`.

Exception (5b) : les huit événements des calendriers et des items de `audit.audit_action`,
`item_upload` et `calendar_change` de `private.auth_attempt_action`, ajoutés par la migration
`20261130130000`. Même technique (`check_function_bodies = off` pour `auth_attempt_policy` ;
valeurs utilisées seulement dans des corps plpgsql). Le retour arrière reconstruit les deux types
à l'identique (26 et 11 valeurs), recrée `record_audit_event` et les cinq fonctions des compteurs,
restaure la liste fermée des enveloppes, et **refuse** de s'exécuter si le journal contient un de
ces événements, s'il existe un compteur `item_upload` ou `calendar_change`, ou si le bucket
`item-media` contient un fichier.

Exception (6) : `item_first_delivered` de `audit.audit_action` et `item_download` de
`private.auth_attempt_action`, ajoutés par la migration `20261201090000`. Même technique
(`check_function_bodies = off` pour `auth_attempt_policy` ; valeurs utilisées seulement dans le
corps plpgsql de `authorize_item_delivery`). Le retour arrière reconstruit les deux types à
l'identique (34 et 13 valeurs), recrée `record_audit_event` et les cinq fonctions des compteurs,
restaure la liste fermée des enveloppes, les règles des items (trigger, gel, droits par table) et
**refuse** de s'exécuter si le journal contient un événement `item_first_delivered`, s'il existe un
compteur `item_download`, ou si un item porte une date de première livraison (supprimer la
colonne lèverait le gel d'une photo déjà vue).

Exception (7b-1) : `notification_settings` de `private.auth_attempt_action`, ajoutée par la
migration `20261202090000`. Même technique (`check_function_bodies = off` pour
`auth_attempt_policy`, seul objet qui utilise la valeur). Le retour arrière reconstruit le type à
l'identique (14 valeurs), recrée les cinq fonctions des compteurs, restaure la liste fermée des
enveloppes, et **refuse** de s'exécuter s'il existe un compteur `notification_settings` ou une
réservation dans `private.notification_claims` (l'effacer en silence pourrait faire envoyer un
second email le même jour). `profiles.notify_by_email` est supprimée sans garde (réglage de
confort, revenu à vrai si la migration est réappliquée). `public.notification_channel` est un
type neuf, créé complet : son retour arrière est un simple `DROP TYPE`.

Exception (8a) : `media_upload` de `private.auth_attempt_action`, ajoutée par la migration
`20261204090000`. Même technique (`check_function_bodies = off` pour `auth_attempt_policy`, seul
objet qui utilise la valeur). Le retour arrière reconstruit le type à l'identique (15 valeurs),
recrée les cinq fonctions des compteurs, restaure la liste fermée des enveloppes, et **refuse** de
s'exécuter s'il existe un compteur `media_upload`.

Exception (8b-1) : `security_email` de `private.auth_attempt_action`, ajoutée par la migration
`20261205090000`. Même technique (`check_function_bodies = off` pour `auth_attempt_policy`, seul
objet qui utilise la valeur). Le retour arrière reconstruit le type à l'identique (16 valeurs),
recrée les cinq fonctions des compteurs, restaure la liste fermée des enveloppes et
`send_contact_invitation` (version 4a), et **refuse** de s'exécuter s'il existe un compteur
`security_email`. Avant de supprimer `private.contact_invitation_email_state`, il consomme un
compteur `contact_invitation_email` pour chaque invité prévenu depuis moins de 24 h (l'ancien
régime ne lui renverra pas d'email avant 24 h).

Exception (ADR 0032) : `passkey_backup_registered`, `passkey_backup_removed` et
`passkey_backup_delivered` de `audit.audit_action`, `passkey_backup_change` de
`private.auth_attempt_action`, ajoutées par la migration `20261210090000`. Même technique
(`check_function_bodies = off` pour `auth_attempt_policy` ; valeurs utilisées seulement dans des
corps plpgsql). Le retour arrière reconstruit les deux types à l'identique (35 et 17 valeurs),
recrée `record_audit_event` et les cinq fonctions des compteurs, restaure la liste fermée des
enveloppes, et **refuse** de s'exécuter si le journal contient un événement `passkey_backup_*`,
s'il existe un compteur `passkey_backup_change` ou une sauvegarde par passkey (la supprimer
priverait en silence un compte d'un moyen de récupération).

Exception (ADR 0047) : `device_transfer_delivered` de `audit.audit_action` et `device_transfer` de
`private.auth_attempt_action`, ajoutées par la migration `20261218090000`. Même technique
(`check_function_bodies = off` pour `auth_attempt_policy` ; valeurs utilisées seulement dans des
corps plpgsql). Le retour arrière reconstruit les deux types à l'identique (38 et 19 valeurs),
recrée `record_audit_event` et les cinq fonctions des compteurs, restaure la liste fermée des
enveloppes, et **refuse** de s'exécuter si le journal contient un événement
`device_transfer_delivered` ou s'il existe un compteur `device_transfer`. Aucune garde sur les
transferts eux-mêmes (éphémères : les perdre n'interrompt qu'un ajout d'appareil en cours).

Exception (ADR 0047, PR B) : `device_transfer_poll` de `private.auth_attempt_action`, ajoutée par
la migration `20261219090000`. Même technique (`check_function_bodies = off` pour
`auth_attempt_policy` ; liste fermée en texte). Le retour arrière reconstruit le type à
l'identique (20 valeurs), recrée les cinq fonctions des compteurs, restaure la liste fermée des
enveloppes et les commentaires de `poll_device_transfer` et `cancel_device_transfer`, et
**refuse** de s'exécuter s'il existe un compteur `device_transfer_poll`.

Exception (ADR 0049) : `account_deleted` de `audit.audit_action`, ajoutée par la migration
`20261221090000`. Utilisée seulement dans le corps plpgsql de `public.delete_own_account` (résolu
à l'exécution) ; hors de la liste fermée de `record_auth_event`. Le retour arrière reconstruit le
type à l'identique (39 valeurs), recrée `record_audit_event`, et **refuse** de s'exécuter si le
journal contient un événement `account_deleted`.

## Fonctions

Toutes ont `search_path = ''`, des noms entièrement qualifiés et aucun `EXECUTE` pour `PUBLIC` ni
`anon`. Les fonctions de trigger n'ont besoin d'aucun `EXECUTE`.

| Fonction                                                                                                              | Rôle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `EXECUTE`                                 |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `private.uuid_generate_v7()`                                                                                          | UUID v7 (RFC 9562) : 48 bits d'horodatage en ms, 74 bits aléatoires. Défaut de chaque `id`.                                                                                                                                                                                                                                                                                                                                                                                                                                                | `authenticated`, `service_role`           |
| `private.set_updated_at()`                                                                                            | Trigger `BEFORE UPDATE` : `updated_at := now()`, `created_at` immuable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Aucun (trigger)                           |
| `private.is_iana_timezone(text)`                                                                                      | Validation du domaine `iana_timezone` (`STABLE`, `STRICT`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `authenticated`, `service_role`           |
| `private.effective_timezone(text, text, timestamptz)`                                                                 | Fuseau effectif à `now()` : la règle des 24 h, à un seul endroit                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `authenticated`, `service_role`           |
| `private.profiles_apply_timezone_rules()`                                                                             | Trigger de `profiles` (`SECURITY DEFINER` : écrit le journal) ; délai de 24 h, 1 demande/heure                                                                                                                                                                                                                                                                                                                                                                                                                                             | Aucun (trigger)                           |
| `private.request_session_id()`                                                                                        | Session du JWT (claim `session_id`), ou NULL si absente ou mal formée                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Aucun (interne)                           |
| `private.current_session_is_active_device()`                                                                          | B1 : session existante, du compte, non échue (`not_after` et `session_expires_at`, ADR 0050), liée à un appareil actif et vérifié (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                     | `authenticated` (RLS)                     |
| `private.request_device_id()`                                                                                         | Appareil de la session de la requête (vérifié ou non), pour la révocation de soi (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                      | `authenticated` (RLS)                     |
| `private.current_session_may_bootstrap_keys(integer)`                                                                 | Amorçage : premier jeu de clés et sa sauvegarde depuis un appareil non vérifié (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                        | `authenticated` (RLS)                     |
| `public.deliver_key_backup(uuid, uuid)`                                                                               | Remise de la sauvegarde à l'appareil de la session `p_session_id` (3c) ; 5 par 24 h, budget commun avec `deliver_passkey_backup` ; journalisée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                        | `service_role`                            |
| `public.register_passkey_backup(uuid, uuid, text, bytea, uuid)`                                                       | ADR 0032 : enregistre ou remplace l'enveloppe d'une passkey pour le jeu actif, appareil vérifié, plafond de 5, `passkey_backup_change` ; journalisée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                  | `service_role`                            |
| `public.remove_passkey_backup(uuid, uuid, text)`                                                                      | ADR 0032 : retire une sauvegarde par passkey, appareil vérifié, idempotente ; journalisée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                             | `service_role`                            |
| `public.list_passkey_backups(uuid, uuid)`                                                                             | ADR 0032 : passkeys du compte, dates et validité pour le jeu actif, jamais l'enveloppe (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `public.deliver_passkey_backup(uuid, uuid, text)`                                                                     | ADR 0032 : remise de l'enveloppe d'une passkey (jeu actif), mêmes conditions que `deliver_key_backup`, compteur commun ; journalisée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                  | `service_role`                            |
| `public.start_device_transfer(uuid, uuid, bytea)`                                                                     | ADR 0047 : ouverture d'un transfert par l'appareil **non vérifié** de la session (clé publique éphémère, 5 minutes), remplace le précédent ; `device_transfer` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                        | `service_role`                            |
| `public.join_device_transfer(uuid, uuid, uuid, bytea, bytea)`                                                         | ADR 0047 : jonction par un appareil **vérifié**, clé cible du QR code vérifiée, une seule fois ; `device_transfer` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                    | `service_role`                            |
| `public.poll_device_transfer(uuid, uuid, uuid)`                                                                       | ADR 0047 : état du transfert pour la cible ou la source (clé publique source, déposé, relevé), jamais l'enveloppe (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid)`                                                          | ADR 0047 : dépôt de l'enveloppe (169 octets) par la source qui a rejoint, pour le jeu actif, une seule fois (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `public.deliver_device_transfer(uuid, uuid, uuid)`                                                                    | ADR 0047 : relève par la cible, budget `key_backup_delivery` commun, enveloppe effacée (usage unique) ; journalisée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                   | `service_role`                            |
| `public.cancel_device_transfer(uuid, uuid, uuid)`                                                                     | ADR 0047 : annulation (suppression) par la cible ou la source ; vrai si supprimé (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `public.delete_own_account()`                                                                                         | ADR 0049 : suppression du compte du JWT (aucun paramètre), appareil vérifié et authentification récente exigés, sinon `42501` ou `reauthentication_required` ; journal `account_deleted`, lignes du compte effacées de `auth.audit_log_entries` et `auth.flow_state`, puis `DELETE` de `auth.users` (cascades) ; renvoie `deleted` (`SECURITY DEFINER`)                                                                                                                                                                                    | `authenticated`                           |
| `public.reset_abandoned_signup(uuid, uuid)`                                                                           | Inscription abandonnée, preuve par email sur la session, jamais vérifié, fenêtre ouverte ou échue (8b-2) ; conserve l'appareil de la session de preuve (3c-2) (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `private.user_keys_set_publisher()`                                                                                   | Trigger `BEFORE INSERT` de `user_keys` : appareil publieur et date imposés (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                            | Aucun (trigger)                           |
| `public.mark_device_verified(uuid, uuid)`                                                                             | Seul point d'écriture de `verified_at`, appareil résolu par `p_session_id` ; P0002 ; idempotente (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `private.request_is_recently_authenticated()`                                                                         | Premier facteur de moins de 10 min (claim `amr` : `password`, `otp`, `magiclink`, `oauth`, `sso/saml` ; ou preuve de la session, 3d), et `aal2` si MFA vérifiée                                                                                                                                                                                                                                                                                                                                                                            | Aucun (interne)                           |
| `public.record_session_reauthentication(uuid, uuid, uuid)`                                                            | Preuve de réauthentification de `p_session_id` à partir d'une session jetable de moins de 2 min vérifiée en base (password, et totp en aal2 si MFA), puis supprimée ; `false` pour tout refus (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `private.devices_apply_rules()`                                                                                       | Trigger de `devices` (`SECURITY DEFINER`) : session, limites, révocation, heure du serveur                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Aucun (trigger)                           |
| `private.session_has_recent_email_proof(uuid, uuid)`                                                                  | 8b-2 : session du compte authentifiée par `otp` ou `magiclink` il y a moins de 10 min (`auth.mfa_amr_claims`) ; reprise et limites des appareils (`STABLE`)                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `private.devices_revoke_session()`                                                                                    | Trigger de révocation (`SECURITY DEFINER` : supprime la session, écrit le journal)                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Aucun (trigger)                           |
| `private.user_keys_prevent_changes()`                                                                                 | Trigger d'immuabilité de `user_keys`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Aucun (trigger)                           |
| `private.audit_inserted_row()`                                                                                        | Trigger générique `AFTER INSERT` de journalisation (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Aucun (trigger)                           |
| `private.audit_log_prevent_changes()`                                                                                 | Trigger d'ajout seul de `audit.audit_log`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Aucun (trigger)                           |
| `private.audit_log_set_created_at()`                                                                                  | Trigger `BEFORE INSERT` de `audit.audit_log` : `created_at := now()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Aucun (trigger)                           |
| `private.audit_retention()`                                                                                           | Durée de conservation du journal (1 an)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Aucun (interne)                           |
| `private.record_audit_event(...)`                                                                                     | Seul point d'écriture du journal (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `private.purge_audit_log()`                                                                                           | Purge des événements échus ; renvoie leur nombre                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `private.auth_attempt_policy(...)`                                                                                    | Règles de limitation (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Aucun (interne)                           |
| `private.auth_attempt_is_forgotten(...)`                                                                              | Seuil d'oubli d'un compteur : `greatest(dernière tentative, fin du verrou) <= now() - 24 h`                                                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `private.auth_attempt_retry_after(...)`                                                                               | Fin du verrouillage en cours, ou NULL (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `service_role`                            |
| `private.record_auth_attempt(...)`                                                                                    | Compte une tentative ; renvoie la fin du verrouillage déclenché (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `service_role`                            |
| `private.clear_auth_attempts(...)`                                                                                    | Efface un compteur après un succès (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `service_role`                            |
| `private.purge_auth_attempts()`                                                                                       | Purge des compteurs oubliables (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `service_role`                            |
| `private.pseudo_freeze_duration()`                                                                                    | Durée du gel d'un pseudo libéré (30 jours)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Aucun (interne)                           |
| `private.lock_pseudos(text[])`                                                                                        | N1 : verrous consultatifs de transaction sur des pseudos, dans l'ordre trié                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `private.profiles_release_pseudo()`                                                                                   | Trigger `AFTER DELETE` de `profiles` : gel du pseudo d'un compte supprimé (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                             | Aucun (trigger)                           |
| `public.set_pseudo(uuid, text, uuid)`                                                                                 | Seul point d'écriture du pseudo : validation, gel, débit, journal ; changement : appareil vérifié (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                     | `service_role`                            |
| `private.purge_released_pseudos()`                                                                                    | Purge des réservations de pseudo échues (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `service_role`                            |
| `private.server_auth_attempt_is_allowed(text, text, boolean)`                                                         | Liste fermée des compteurs accessibles aux enveloppes (lecture et comptage, ou effacement) ; faux si NULL (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                    | Aucun (interne)                           |
| `private.server_audit_action_is_allowed(text)`                                                                        | Liste fermée des neuf événements d'authentification journalisables par les actions serveur (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                   | Aucun (interne)                           |
| `public.auth_attempt_retry_after(text, text, bytea)`                                                                  | Enveloppe RPC (3b) de `private.auth_attempt_retry_after`, liste fermée (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `public.record_auth_attempt(text, text, bytea)`                                                                       | Enveloppe RPC (3b) de `private.record_auth_attempt`, liste fermée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `service_role`                            |
| `public.consume_auth_attempt(text, text, bytea)`                                                                      | B2 : contrôle et comptage atomiques sous verrou de ligne ; renvoie `(allowed, locked_until)` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                          | `service_role`                            |
| `public.clear_auth_attempts(text, text, bytea)`                                                                       | Enveloppe RPC (3b) de `private.clear_auth_attempts`, identifiant seulement (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                            | `service_role`                            |
| `public.record_auth_event(text, uuid, uuid, bytea)`                                                                   | Enveloppe RPC (3b) de `private.record_audit_event`, événements d'authentification seulement (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `private.mfa_recovery_code_count()`                                                                                   | Nombre de codes de secours par enrôlement (10, `IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `public.register_mfa_enrollment(uuid, uuid, bytea[])`                                                                 | 3b-2 : enregistre un TOTP vérifié et ses 10 empreintes, remplace l'enrôlement précédent, journal (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `public.consume_mfa_recovery_code(uuid, bytea)`                                                                       | 3b-2 : usage unique atomique d'un code ; renvoie le facteur ou NULL ; journal (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `public.unknown_verified_mfa_factors(uuid)`                                                                           | 3b-2 : facteurs vérifiés (tout type) absents de `mfa_enrollments`, à supprimer (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                              | `service_role`                            |
| `public.remaining_mfa_recovery_codes(uuid)`                                                                           | 3b-2 : codes non utilisés de l'enrôlement, 0 sans enrôlement (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                | `service_role`                            |
| `private.totp_code_reuse_window()`                                                                                    | Durée de réservation d'un code TOTP présenté (3 minutes, `IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Aucun (interne)                           |
| `public.claim_totp_code(uuid, bytea)`                                                                                 | ASVS V2.8.4 : réserve un code TOTP avant GoTrue ; `true` si jamais présenté, `false` sinon ; purge le compte (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                          | `service_role`                            |
| `private.device_challenge_lifetime()`                                                                                 | Durée de validité d'un défi de vérification d'appareil (5 minutes, `IMMUTABLE`) ; utilisée aussi par une contrainte `CHECK`                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `public.issue_device_challenge(uuid, uuid, bytea)`                                                                    | 3c-1 : enregistre le défi (32 octets) de l'appareil de la session ; remplace le défi ouvert ; purge le compte (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `public.consume_device_challenge(uuid, uuid, bytea)`                                                                  | 3c-1 : usage unique atomique d'un défi ouvert, non expiré, du compte et de la session ; `true` ou `false` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                             | `service_role`                            |
| `public.active_key_backup_exists(uuid)`                                                                               | 3c-1 (N2) : la sauvegarde du jeu actif est-elle déposée ? `false` sans jeu ou compte inconnu ; 22023 si NULL (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                | `service_role`                            |
| `private.consume_account_attempt(auth_attempt_action, uuid)`                                                          | 4a : contrôle et comptage atomiques d'une tentative par compte (SHA-256 du compte) ; `false` si verrouillé                                                                                                                                                                                                                                                                                                                                                                                                                                 | Aucun (interne)                           |
| `private.contact_invitation_lifetime()`                                                                               | Validité d'une invitation (720 h, `IMMUTABLE`) ; utilisée par une contrainte `CHECK`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Aucun (interne)                           |
| `private.contact_invitation_cooldown()`                                                                               | Durée d'un délai de réinvitation après un refus ou un retrait (720 h, `IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Aucun (interne)                           |
| `private.start_contact_invitation_cooldown(uuid, uuid)`                                                               | 4a : ouvre ou relance le délai de réinvitation d'un couple orienté                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Aucun (interne)                           |
| `private.create_contact_pair(uuid, uuid)`                                                                             | 4a : deux lignes de contacts et effacement des délais du couple                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Aucun (interne)                           |
| `private.contact_invitations_apply_rules()`                                                                           | Trigger de `contact_invitations` : statut et dates imposés, réponse unique                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Aucun (trigger)                           |
| `private.visible_contact_profiles()`                                                                                  | 4a : `(user_id, pseudo)` des contacts et des invitants invitables d'invitations reçues en attente, appareil vérifié (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                         | `authenticated` (vue)                     |
| `private.received_invitation_inviter_is_invitable(uuid)`                                                              | 4a (N1) : pour la RLS des invitations reçues, vrai si ce compte a une invitation en attente vers `auth.uid()` et est invitable (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                              | `authenticated` (RLS)                     |
| `private.session_has_verified_device(uuid, uuid)`                                                                     | 4a : session du compte, non échue (`not_after` et `session_expires_at`, ADR 0050), liée à un appareil actif et vérifié                                                                                                                                                                                                                                                                                                                                                                                                                     | Aucun (interne)                           |
| `private.lock_contact_pair(uuid, uuid)`                                                                               | 4a : verrou consultatif de transaction de la paire non orientée, puis les deux profils `FOR KEY SHARE` dans l'ordre des `user_id`                                                                                                                                                                                                                                                                                                                                                                                                          | Aucun (interne)                           |
| `private.account_is_invitable(uuid)`                                                                                  | 4a (N3, N1) : email confirmé, non supprimé, non anonyme, hors SSO, non banni ; appliquée à l'invité (deux voies) et à l'invitant                                                                                                                                                                                                                                                                                                                                                                                                           | Aucun (interne)                           |
| `public.send_contact_invitation(uuid, uuid, text, text)`                                                              | 4a : invitation par email ou pseudo ; réciproque = acceptation par la voie pseudo seulement ; depuis 8b-1, renvoie toujours NULL et ne consomme aucun compteur d'email (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                | `service_role`                            |
| `public.accept_contact_invitation(uuid, uuid, uuid)`                                                                  | 4a : acceptation par l'invité (pseudo exigé), deux lignes de contacts ; renvoie l'invitant (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                            | `service_role`                            |
| `public.decline_contact_invitation(uuid, uuid, uuid)`                                                                 | 4a : refus par l'invité ; délai de 30 jours pour le même invitant (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `service_role`                            |
| `public.remove_contact(uuid, uuid, uuid)`                                                                             | 4a : retrait dans les deux sens par l'un ou l'autre ; délai de 30 jours du contact retiré envers celui qui retire ; `true` ou `false` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                 | `service_role`                            |
| `private.contacts_apply_rules()`                                                                                      | 4c : trigger de `contacts` : relation et date immuables, `verified_at` imposé (`now()` ou NULL)                                                                                                                                                                                                                                                                                                                                                                                                                                            | Aucun (trigger)                           |
| `public.set_contact_verification(uuid, uuid, uuid, uuid, bytea)`                                                      | 4c : enregistre ou remplace la vérification signée d'un contact, si le jeu est le jeu actif du contact ; `true` ou `false` sans distinction ; journal en cas de succès (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                | `service_role`                            |
| `private.purge_contact_invitations()`                                                                                 | 4a : purge des invitations expirées et de toutes les invitations closes (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                               | `service_role`                            |
| `private.purge_contact_invitation_cooldowns()`                                                                        | 4a : purge des délais de réinvitation échus (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `private.is_uuid_v7(uuid)`                                                                                            | 5b : UUID de version 7 et variante RFC 9562 (`IMMUTABLE`) ; contraintes `calendars_id_check`, `items_id_check`                                                                                                                                                                                                                                                                                                                                                                                                                             | Aucun (interne)                           |
| `private.max_active_calendars()`                                                                                      | 5b : 50 calendriers actifs par compte (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Aucun (interne)                           |
| `private.max_calendar_recipients()`                                                                                   | 5b : 30 destinataires par calendrier (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Aucun (interne)                           |
| `private.max_calendar_items()`                                                                                        | 5b : 200 items par calendrier, en attente compris (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Aucun (interne)                           |
| `private.max_items_per_day()`                                                                                         | ADR 0026 (D4) : 5 items par jour (`reveal_local::date`) et par calendrier, en attente compris (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `private.item_media_bucket()`                                                                                         | 5b : identifiant du bucket `item-media` (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Aucun (interne)                           |
| `private.item_media_sizes_are_valid(public.media_type, bigint, bigint)`                                               | ADR 0037 : borne de taille par type (miniature et photo 26 214 441, vidéo 52 428 841) ; seule définition, utilisée par `items_media_sizes_check`, `create_item` et `replace_item_media` (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                      | Aucun (interne)                           |
| `private.item_media_object_name(uuid, uuid, integer, text)`                                                           | 5b : chemin `{calendar_id}/{item_id}/{revision}/photo\|thumbnail`, NULL pour un autre rôle (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                   | Aucun (interne)                           |
| `private.calendars_apply_rules()`                                                                                     | 5b : trigger de `calendars` : révision 1, dates du serveur, immuabilités, suppression logique, renommage par révision + 1                                                                                                                                                                                                                                                                                                                                                                                                                  | Aucun (trigger)                           |
| `private.calendar_recipients_apply_rules()`                                                                           | 5b : trigger de `calendar_recipients` : dates du serveur, seule la copie du titre change                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Aucun (trigger)                           |
| `private.calendar_recipients_remove_item_keys()`                                                                      | 5b : trigger `AFTER DELETE` de `calendar_recipients` : clés du destinataire retiré supprimées                                                                                                                                                                                                                                                                                                                                                                                                                                              | Aucun (trigger)                           |
| `private.items_apply_rules()`                                                                                         | 5b, 6 : trigger de `items` : révision 1 et `pending` à l'insertion, colonnes signées immuables, `first_delivered_at` posée une seule fois, confirmation ou remplacement seulement, **gel** (55000, item livré compris)                                                                                                                                                                                                                                                                                                                     | Aucun (trigger)                           |
| `private.item_keys_apply_rules()`                                                                                     | 5b : trigger de `item_keys` : immuable, destinataire = expéditeur ou destinataire actuel                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Aucun (trigger)                           |
| `private.can_access_item(uuid, uuid)`                                                                                 | 5b : **seule règle d'accès** au contenu d'un item (prêt, calendrier actif, expéditeur ou destinataire avec sa clé et `now() >= (reveal_local AT TIME ZONE fuseau effectif)`, comparaison d'instants) (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                        | Aucun (6 : par `authorize_item_delivery`) |
| `private.current_user_can_access_item(uuid)`                                                                          | 5b : `can_access_item(auth.uid(), …)` pour la RLS de `items` et `item_keys` (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                 | `authenticated` (RLS)                     |
| `private.item_is_open_for_any_recipient(uuid)`                                                                        | 5b, 6 : **règle du gel** : item prêt, calendrier actif, et item déjà livré (`first_delivered_at` posée : gel **définitif**) ou `clock_timestamp() >= (reveal_local AT TIME ZONE fuseau effectif)` pour au moins un destinataire actuel (instants, N2) ; sans condition de clé (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                             | Aucun (interne)                           |
| `private.current_user_is_calendar_recipient(uuid)`                                                                    | 5b : le compte de la requête est-il destinataire du calendrier ? Politique `calendars_select_recipient`, sans récursion (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                                                                                                                                     | `authenticated` (RLS)                     |
| `private.calendar_item_slots(uuid)`                                                                                   | 5b : cases prêtes d'un calendrier actif pour son propriétaire ou un destinataire, appareil vérifié : `item_id`, `reveal_local`, `is_open`, et `media_type` **si `is_open` seulement** (NULL sinon, propriétaire compris : ADR 0037, N4) (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                                                                                                                     | `authenticated` (enveloppe)               |
| `public.calendar_item_slots(uuid)`                                                                                    | 5b : enveloppe RPC `SECURITY INVOKER` de `private.calendar_item_slots`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `authenticated`                           |
| `private.assert_item_key_arrays(uuid[], bytea[], bytea[], integer)`                                                   | 5b : tableaux parallèles des clés (une dimension, même longueur, aucun NULL, distincts, 80 et 64 octets) ; 22023 sinon                                                                                                                                                                                                                                                                                                                                                                                                                     | Aucun (interne)                           |
| `private.item_key_recipients_are_exact(uuid, uuid, uuid[])`                                                           | 5b : ensemble exact {expéditeur} ∪ destinataires actuels (`STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Aucun (interne)                           |
| `public.create_calendar(uuid, uuid, uuid, bytea, bytea)`                                                              | 5b : crée un calendrier (identifiant v7 du client, copie du propriétaire) ; plafond 50 actifs (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `public.set_calendar_title(uuid, uuid, uuid, integer, bytea, bytea, uuid[], bytea[], bytea[])`                        | 5b : renommage, révision + 1, copies de tous les membres (ensemble exact) en une transaction (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                          | `service_role`                            |
| `public.delete_calendar(uuid, uuid, uuid)`                                                                            | 5b : suppression logique ; `true` ou `false` (idempotente) (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `service_role`                            |
| `public.add_calendar_recipient(uuid, uuid, uuid, uuid, integer, bytea, bytea)`                                        | 5b : ajoute un contact avec sa copie du titre à la révision actuelle ; plafond 30 (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                     | `service_role`                            |
| `public.remove_calendar_recipient(uuid, uuid, uuid, uuid)`                                                            | 5b : retire un destinataire et ses clés ; `true` ou `false` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `private.lock_calendar_recipient_contacts(uuid, uuid)`                                                                | 5b (N4) : verrouille `FOR KEY SHARE` les liens de contact des destinataires actuels avant la lecture de l'ensemble exact des clés (`create_item`, `replace_item_media`) (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                               | Aucun (interne)                           |
| `public.create_item(uuid, uuid, uuid, uuid, timestamp, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])` | 5b : item `pending` avec empreintes, tailles et toutes ses clés (ensemble exact) ; plafond 200, 5 par jour (ADR 0026), compteur `item_upload` (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                         | `service_role`                            |
| `public.mark_item_uploaded(uuid, uuid, uuid, integer)`                                                                | 5b : vérifie les deux fichiers dans `storage.objects` (chemin, taille) et passe l'item en `ready` ; idempotente (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                       | `service_role`                            |
| `public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])`  | 5b, ADR 0037 : révision + 1 en `pending`, type de la nouvelle révision (`p_media_type`, photo ↔ vidéo permis), nouvelles clés (ensemble exact) ; tailles selon le type ; gel ; renvoie l'ancienne révision (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                            | `service_role`                            |
| `public.delete_item(uuid, uuid, uuid)`                                                                                | 5b : retire un item fermé et ses clés ; gel ; renvoie la révision retirée (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                             | `service_role`                            |
| `public.add_item_keys(uuid, uuid, uuid, uuid, uuid[], integer[], bytea[], bytea[])`                                   | 5b : clés d'un destinataire ajouté pour des items existants (révision actuelle) ; renvoie le nombre déposé (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                            | `service_role`                            |
| `private.session_satisfies_mfa(uuid, uuid)`                                                                           | 6 (N3) : étape MFA d'une session donnée : aucun facteur vérifié, ou session du compte en `aal2` (`STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                 | Aucun (interne)                           |
| `public.claim_due_notifications(public.notification_channel, integer)`                                                | 7b-1 : réserve et renvoie (`recipient_id`, `email`) les comptes dont une case s'est ouverte aujourd'hui dans leur fuseau effectif (`can_access_item`), une fois par jour local et par canal ; verrou consultatif par canal ; purge à 7 jours ; 7b-2 : `push` exige au moins un abonnement ; ADR 0030 : `email` exige qu'il n'y en ait aucun (secours) (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                     | `service_role`                            |
| `public.register_push_subscription(uuid, uuid, text)`                                                                 | 7b-2 : enregistre une adresse web push depuis une session liée à un appareil vérifié ; idempotente ; transfert depuis un autre compte ; au-delà de 10, remplace le moins récemment utilisé (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                | `service_role`                            |
| `public.remove_push_subscription(uuid, uuid, text)`                                                                   | 7b-2 : supprime l'abonnement du seul compte appelant (appareil vérifié), sans erreur s'il n'existe pas (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                    | `service_role`                            |
| `public.forget_push_endpoint(text)`                                                                                   | 7b-2 : supprime une adresse expirée (réponse 404 ou 410 du service de push), quel que soit le compte (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                      | `service_role`                            |
| `public.push_endpoints_for(uuid[])`                                                                                   | 7b-2 : renvoie (`user_id`, `endpoint`) des comptes réservés (500 au plus) et pose `last_used_at` (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                          | `service_role`                            |
| `public.set_notification_preferences(uuid, uuid, boolean)`                                                            | 7b-1 : écrit `profiles.notify_by_email` depuis une session liée à un appareil vérifié ; idempotente (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                       | `service_role`                            |
| `public.claim_due_invitation_emails(integer)`                                                                         | 8b-1 : réserve et renvoie (`recipient_id`, `email`) des invités à prévenir (invitation en attente et visible créée après le dernier email, aucun email depuis 24 h, adresse confirmée) ; purge les états de plus de 30 jours ; verrou consultatif (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                         | `service_role`                            |
| `public.authorize_item_delivery(uuid, uuid, uuid, text)`                                                              | 6 : décision de livraison d'un fichier (`photo` ou `thumbnail`) : appareil vérifié, étape MFA (`aal2` si facteur vérifié), compteur `item_download`, quota de volume (ADR 0051 : 23514 avant l'accès si 1 Gio déjà atteint sur 24 h, puis taille du fichier ajoutée une fois l'accès accordé, 23514 si elle dépasserait), `can_access_item` (NULL pour tout refus, compté), gel définitif et `item_first_delivered` à la première livraison à un destinataire ; renvoie le chemin de la révision actuelle (`SECURITY DEFINER`, `VOLATILE`) | `service_role`                            |
| `public.run_maintenance_purges()`                                                                                     | 8a : purges de lignes de la tâche horaire (cinq purges existantes, calendriers supprimés depuis plus de 24 h, items en attente depuis plus de 24 h ; 8c-1 : tranches de signaux de sécurité de plus de 7 jours ; ADR 0047 : transferts ; ADR 0050 : sessions expirées ; ADR 0051 : tranches de volume hors fenêtre) ; une ligne de comptes par catégorie ; verrou consultatif (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                             | `service_role`                            |
| `public.list_orphan_media(integer)`                                                                                   | 8a : noms des fichiers orphelins du bucket `item-media` (1 à 500) ; `SECURITY DEFINER`, `STABLE`                                                                                                                                                                                                                                                                                                                                                                                                                                           | `service_role`                            |
| `private.purge_deleted_calendars()`                                                                                   | 8a : suppression définitive de 50 calendriers au plus, supprimés depuis plus de 24 h, en cascade (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                      | Aucun (interne)                           |
| `private.purge_abandoned_items()`                                                                                     | 8a : suppression de 1 000 items au plus, en attente depuis plus de 24 h (`updated_at`), avec leurs clés (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                               | Aucun (interne)                           |
| `private.item_media_object_item_id(text)`                                                                             | 8a : identifiant de l'item d'un chemin de la forme exacte `{calendar_id}/{item_id}/{revision}/photo\|thumbnail`, NULL sinon (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                  | Aucun (interne)                           |
| `public.read_security_signals()`                                                                                      | 8c-1 : une ligne de six entiers sur la dernière heure (échecs et blocages de connexion, verrous de connexion, comptes proches du plafond de téléchargements, verrous de téléchargement, refus de livraison), puis deux `bigint` sur 24 h glissantes (ADR 0051 : volume total livré, plus gros volume d'un compte), sans identifiant (`SECURITY DEFINER`, `STABLE`)                                                                                                                                                                         | `service_role`                            |
| `public.claim_security_alerts(text[])`                                                                                | 8c-1 : réserve avant l'envoi les catégories d'alerte dues (jamais alertées ou depuis 6 h ou plus) et les renvoie triées (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                   | `service_role`                            |
| `private.count_security_signal(private.security_signal)`                                                              | 8c-1 : ajoute 1 au compteur anonyme d'un signal pour la tranche de 5 minutes en cours (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                                     | Aucun (par `authorize_item_delivery`)     |
| `private.purge_security_signal_counts()`                                                                              | 8c-1 : supprime les tranches de plus de 7 jours, renvoie leur nombre (`SECURITY DEFINER`, `VOLATILE`)                                                                                                                                                                                                                                                                                                                                                                                                                                      | Aucun (par `run_maintenance_purges`)      |
| `private.purge_device_transfers()`                                                                                    | ADR 0047 : supprime les transferts expirés ou relevés, renvoie leur nombre (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                                                                            | Aucun (par `run_maintenance_purges`)      |
| `private.session_max_lifetime()`                                                                                      | ADR 0050 : durée maximale d'une session, 2 160 h (90 jours) (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Aucun (interne)                           |
| `private.session_inactivity_timeout()`                                                                                | ADR 0050 : délai d'inactivité d'une session, 720 h (30 jours) (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Aucun (interne)                           |
| `private.session_purge_margin()`                                                                                      | ADR 0050 : avance de la purge sur l'échéance, 2 h (intervalle de la tâche + 1 h d'écarts) (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                    | Aucun (interne)                           |
| `private.session_expires_at(timestamptz, timestamptz, timestamp)`                                                     | ADR 0050 : échéance d'une session (plus proche de ouverture + 90 j et dernière activité + 30 j), critère unique du contrôle d'accès et de la purge (`STABLE`)                                                                                                                                                                                                                                                                                                                                                                              | Aucun (interne)                           |
| `private.purge_expired_sessions()`                                                                                    | ADR 0050 : supprime de `auth.sessions` 1 000 sessions au plus dont l'échéance tombe avant `now()` + 2 h, renvoie leur nombre (`SECURITY DEFINER`)                                                                                                                                                                                                                                                                                                                                                                                          | Aucun (par `run_maintenance_purges`)      |
| `private.download_volume_quota()`                                                                                     | ADR 0051 : quota de volume livré par compte, 1 073 741 824 octets (1 Gio) par 24 h glissantes, constante unique (`IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                              | Aucun (interne)                           |
| `private.download_volume_bucket_start(timestamptz)`                                                                   | ADR 0051 : début de la tranche d'une heure UTC contenant l'instant (`date_bin`, `IMMUTABLE`)                                                                                                                                                                                                                                                                                                                                                                                                                                               | Aucun (interne)                           |
| `private.download_volume_window_start()`                                                                              | ADR 0051 : début de la fenêtre glissante, tranche en cours moins 24 h ; critère unique du quota, des signaux et de la purge (`STABLE`)                                                                                                                                                                                                                                                                                                                                                                                                     | Aucun (interne)                           |
| `private.download_volume_used(uuid)`                                                                                  | ADR 0051 : octets autorisés au compte dans la fenêtre (`STABLE`, `SECURITY INVOKER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Aucun (par `authorize_item_delivery`)     |
| `private.consume_download_volume(uuid, bigint)`                                                                       | ADR 0051 : sous verrou consultatif du compte, false sans rien écrire si le quota serait dépassé, sinon ajoute les octets à la tranche en cours ; 22023 pour NULL ou taille <= 0 (`VOLATILE`, `SECURITY INVOKER`)                                                                                                                                                                                                                                                                                                                           | Aucun (par `authorize_item_delivery`)     |
| `private.purge_download_volume_buckets()`                                                                             | ADR 0051 : supprime les tranches sorties de la fenêtre, renvoie leur nombre (`VOLATILE`, `SECURITY INVOKER`)                                                                                                                                                                                                                                                                                                                                                                                                                               | Aucun (par `run_maintenance_purges`)      |

### Enveloppes des actions serveur (étape 3b)

PostgREST n'expose que `public` : les actions serveur Next.js atteignent les compteurs et le
journal par cinq enveloppes `SECURITY DEFINER` de `public`, exécutables par `service_role` seul
et appelées en RPC avec la clé `service_role`, côté serveur uniquement (décision de Thibaut du
2026-11-29, ADR 0008). Les arguments sont en `text` (PostgREST transmet du JSON) et comparés à une
liste fermée **avant** leur conversion vers l'enum (une conversion directe d'une valeur inconnue
lèverait `22P02` avec la valeur en écho). Toute valeur hors liste, tout argument NULL et toute
empreinte qui n'a pas 32 octets lèvent `22023` avec le même message neutre, `paramètres invalides`.

| Enveloppe                  | Couples (opération, sujet) ou événements acceptés                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth_attempt_retry_after` | `sign_in`, `sign_up`, `password_reset`, `magic_link`, `mfa_verify`, `device_verification` × (`identifier`, `ip`) ; `pseudo_change`, `key_backup_delivery`, `contact_invitation`, `contact_change`, `calendar_change`, `item_download` et `notification_settings` × `ip` seulement ; `media_upload` (8a) et `security_email` (8b-1) × `identifier` seulement ; `passkey_backup_change` (ADR 0032) × `ip` seulement ; `item_view` (ADR 0038) × `identifier` seulement ; `device_transfer` et `device_transfer_poll` (ADR 0047) × `ip` seulement ; jamais `contact_invitation_email` ni `item_upload` |
| `record_auth_attempt`      | Mêmes couples que `auth_attempt_retry_after`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `consume_auth_attempt`     | Mêmes couples que `auth_attempt_retry_after`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `clear_auth_attempts`      | `sign_in`, `mfa_verify`, `password_reset`, `magic_link`, `device_verification` × `identifier` seulement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `record_auth_event`        | `sign_up`, `sign_in_succeeded`, `sign_in_failed`, `sign_in_throttled`, `sign_out`, `password_changed`, `password_reset_requested`, `email_change_requested`, `mfa_factor_removed` ; `ip_hash` NULL ou 32 octets                                                                                                                                                                                                                                                                                                                                                                                    |

Pourquoi ces listes (défense en profondeur, même si la clé `service_role` reste côté serveur) :

- les compteurs **par compte** de `pseudo_change` et `key_backup_delivery` sont tenus en base par
  `set_pseudo` et `deliver_key_backup` (et `deliver_passkey_backup`), comme celui de
  `passkey_backup_change` (`register_passkey_backup`, `remove_passkey_backup`) et de
  `device_transfer` (`start_device_transfer`, `join_device_transfer`) ; une action serveur ne peut ni les effacer ni les gonfler
  (seul leur compteur par IP lui revient) ;
- un compteur **par IP** et celui de `sign_up` ne sont jamais effacés : un succès ne rouvre ni la
  limite par IP ni la limite d'inscriptions ;
- les événements écrits par la base (`device_*`, `key_*`, `signup_reset`, `user_keys_published`,
  `timezone_*`, `pseudo_changed`, et depuis 3b-2 `mfa_factor_enrolled` et `mfa_recovery_code_used`)
  ne peuvent pas être fabriqués par une action serveur ; aucun des neuf événements acceptés n'est
  écrit par la base.

La date d'un événement reste celle du serveur (trigger `set_created_at`) : aucun argument ne la
porte.

`public.consume_auth_attempt(p_action text, p_subject_kind text, p_subject_hash bytea) returns
table (allowed boolean, locked_until timestamptz)` (B2) est l'appel à faire **avant** chaque
opération limitée. Dans une seule transaction (`VOLATILE`, donc en écriture sous PostgREST), elle
crée la ligne du sujet au besoin (`insert … on conflict do nothing`), la verrouille
(`select … for update`), puis :

- sujet verrouillé (`locked_until > now()`) : `allowed = false` et l'échéance en cours, sans rien
  compter (le verrou ne s'allonge pas) ;
- sinon : compte la tentative par `private.record_auth_attempt` (même règle, même transaction,
  ligne déjà tenue) et renvoie `allowed = true` avec l'échéance que cette tentative déclenche, ou
  NULL. La N-ième tentative, celle qui verrouille, est donc permise.

Les requêtes simultanées pour un même sujet attendent le verrou de ligne et relisent le compteur
validé par la précédente : aucune ne passe le contrôle sans être comptée. PostgREST renvoie un
tableau d'une ligne, `[{ "allowed": …, "locked_until": … }]` (`.single()` côté supabase-js). Les
anciennes `auth_attempt_retry_after` et `record_auth_attempt` restent disponibles (lecture seule,
comptage d'un échec sans contrôle), mais ne doivent plus être enchaînées pour décider d'une
tentative.

Changer un pseudo déjà choisi exige `p_session_id`, session existante du compte liée à un appareil
non révoqué et vérifié (42501 générique sinon) ; le premier choix ne l'exige pas. Comme
`mark_device_verified` et `deliver_key_backup`, la fonction résout l'appareil en base à partir de
la session (N3) : l'action serveur tire `user_id` et `session_id` du JWT vérifié, jamais du corps
de la requête.

Erreurs de `public.set_pseudo` (aucune ne dit si un pseudo est pris ou gelé, ni par qui) :
`22023` argument NULL ; `23514` pseudo hors du domaine ou limite de 5 changements par 24 h ;
`23505` pseudo indisponible (pris ou gelé : même message « pseudo indisponible », sans DETAIL,
l'erreur d'unicité étant interceptée et relevée à l'identique) ; `P0002` compte sans profil ;
`42501` changement d'un pseudo déjà choisi sans appareil vérifié (message générique).
Le gel et la reprise d'un même pseudo sont sérialisés par `private.lock_pseudos` (N1), pris avant
tout contrôle sur l'ancien et le nouveau pseudo.

Erreurs des autres fonctions réservées à `service_role` (même principe : aucune ne dit pourquoi
un appareil ou une session est refusé) :

| Fonction                                          | `22023`       | `P0002`                                                                                 | Autres                                                                              |
| ------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `mark_device_verified(p_user_id, p_session_id)`   | argument NULL | appareil introuvable : session inconnue, d'un autre compte, appareil révoqué ou détaché | Idempotente (appareil déjà vérifié : aucun effet, aucun événement)                  |
| `deliver_key_backup(p_user_id, p_session_id)`     | argument NULL | appareil introuvable (mêmes cas), ou aucune sauvegarde du jeu actif                     | `23514` : 5 remises par 24 h et par compte atteintes (phrase et passkey confondues) |
| `reset_abandoned_signup(p_user_id, p_session_id)` | argument NULL | aucun profil                                                                            | `42501` générique : preuve par email absente ou trop ancienne, appareil vérifié     |

### MFA TOTP et codes de secours (étape 3b-2)

Parcours de l'action serveur (implémenté en 3b-2, ADR 0010) (décisions de Thibaut du 2026-11-29) :

1. **Enrôlement** : enrôlement et vérification du TOTP auprès de GoTrue, génération et hachage des
   10 codes, puis `register_mfa_enrollment(p_user_id, p_factor_id, p_code_hashes)`. La fonction
   journalise `mfa_factor_enrolled`, que `record_auth_event` refuse désormais (22023). En
   base, un enrôlement précédent serait remplacé (ses codes disparaîtraient) ; l'action serveur
   refuse toutefois d'enrôler quand un facteur connu existe déjà.
2. **Connexion, étape MFA** : `unknown_verified_mfa_factors(p_user_id)`, puis suppression de chaque
   facteur listé par l'API d'administration de GoTrue (et `mfa_factor_removed`). Ensuite, pour un
   code TOTP, réservation `consume_auth_attempt('mfa_verify', …)`, puis
   `claim_totp_code(p_user_id, p_code_hash)` : `false` vaut refus sans appeler GoTrue (code déjà
   présenté), `true` autorise la transmission du code à GoTrue.
3. **Code de secours** : réservation `consume_auth_attempt('mfa_verify', …)`, puis
   `consume_mfa_recovery_code(p_user_id, p_code_hash)`. Un facteur renvoyé est ensuite retiré par
   l'API d'administration (les codes restants disparaissent en cascade). NULL vaut refus, sans
   distinguer code inconnu, déjà utilisé, d'un autre compte ou absence d'enrôlement.
4. **Réglages** : `remaining_mfa_recovery_codes(p_user_id)`.

Points de conception :

- **Usage unique** : un seul `UPDATE … WHERE used_at IS NULL`. Une requête concurrente sur le même
  code attend le verrou de ligne, réévalue la condition (READ COMMITTED) et ne modifie rien.
- **Enrôlements simultanés** du même compte : sérialisés par un verrou consultatif de transaction
  (`hashtextextended('mfa_enrollment:' || user_id, 0)`) ; le second remplace le premier.
- **Égalité `bytea` en SQL** plutôt qu'une comparaison à temps constant : l'empreinte est à clé
  secrète. Un attaquant choisit le code, pas l'empreinte, et ne peut tirer parti d'aucune différence
  de temps. Les essais sont limités par `mfa_verify`.
- **Code TOTP présenté une seule fois** (ASVS V2.8.4) : `INSERT … ON CONFLICT DO NOTHING`. Deux
  requêtes simultanées avec le même code attendent l'une l'autre sur la clé primaire, et une seule
  obtient `true`.

Erreurs (messages neutres, sans écho des valeurs) :

| Fonction                       | `22023` `paramètres invalides`                                                                                   | `P0002` `facteur introuvable`                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `register_mfa_enrollment`      | argument NULL ; tableau qui n'a pas exactement 10 empreintes distinctes de 32 octets, à une dimension, sans NULL | facteur inconnu, d'un autre compte, non vérifié ou qui n'est pas un TOTP (même message) |
| `consume_mfa_recovery_code`    | argument NULL ; empreinte qui n'a pas 32 octets                                                                  | aucune : NULL si rien ne correspond                                                     |
| `unknown_verified_mfa_factors` | `p_user_id` NULL                                                                                                 |                                                                                         |
| `remaining_mfa_recovery_codes` | `p_user_id` NULL                                                                                                 |                                                                                         |
| `claim_totp_code`              | argument NULL ; empreinte qui n'a pas 32 octets                                                                  | aucune ; `23503` si le compte n'existe pas                                              |

La liste fermée de `record_auth_event` passe de dix à **neuf** événements (même migration) :
`mfa_factor_enrolled`, désormais écrit par `register_mfa_enrollment`, en est retiré, pour qu'une
action serveur ne puisse ni le dupliquer ni fabriquer un faux enrôlement. Elle garde
`mfa_factor_removed`, `sign_out` et `password_changed`, et ne contient pas `mfa_recovery_code_used`.
Le retour arrière restaure la version à dix événements.

### Défis de vérification des appareils (étape 3c-1)

Parcours de l'action serveur (décision de Thibaut du 2026-11-29 ; `user_id` et `session_id` tirés
du JWT vérifié côté serveur, jamais du client) :

1. Génération de 32 octets aléatoires avec libsodium (`packages/crypto`), puis
   `issue_device_challenge(p_user_id, p_session_id, p_challenge)` ; le défi est remis au client.
2. Le client signe le défi en Ed25519 avec la clé de signature de son coffre local (générée à
   l'inscription en 3c-1, restaurée par la phrase en 3c-2).
3. `consume_device_challenge(p_user_id, p_session_id, p_challenge)` : `false` vaut refus.
4. Vérification de la signature avec la clé de signature **active** du compte (`packages/crypto`).
5. `mark_device_verified(p_user_id, p_session_id)` (inchangée).

Points de conception :

- **Liaison à la session** : un défi émis pour l'appareil d'une session ne vérifie pas l'appareil
  d'une autre session du même compte ; il disparaît à la fermeture de la session.
- **Émission** : même jointure que `mark_device_verified` (appareil non révoqué lié à la session,
  session et appareil du compte). Verrous dans le même ordre (profil, puis ligne de l'appareil) :
  deux émissions simultanées pour une session sont sérialisées et la seconde remplace la première.
  Un appareil déjà vérifié peut recevoir un défi (revérification inoffensive, `mark_device_verified`
  idempotente).
- **Usage unique** : un seul `UPDATE … WHERE consumed_at IS NULL AND expires_at > now()`. Une
  requête concurrente attend le verrou de ligne, réévalue la condition (READ COMMITTED) et ne
  modifie rien.
- **Égalité `bytea` en SQL** : le défi n'est pas secret (il est remis au client) ; la preuve est
  la signature, vérifiée ensuite.

Erreurs (messages neutres, sans écho des valeurs) :

| Fonction                   | `22023` `paramètres invalides`             | `P0002` `appareil introuvable`                                                                  | Autres                                                |
| -------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `issue_device_challenge`   | argument NULL ; défi qui n'a pas 32 octets | session inconnue, d'un autre compte, sans appareil ; appareil révoqué ou détaché (même message) | `23505` si la valeur du défi existe déjà              |
| `consume_device_challenge` | argument NULL ; défi qui n'a pas 32 octets | aucune                                                                                          | `false` si rien ne correspond, sans distinguer le cas |

### Réauthentification sans nouvelle session (étape 3d)

Parcours de l'action serveur (`user_id` et `session_id` tirés du JWT vérifié de la session
courante, jamais du client ; option b retenue le 2026-11-30) :

1. Ouverture d'une session GoTrue **jetable** avec le mot de passe ressaisi (et, si le compte a une
   MFA vérifiée, challenge et vérification du code TOTP sur cette session, qui passe en `aal2`),
   comptée sur les compteurs `sign_in` existants.
2. `record_session_reauthentication(p_user_id, p_session_id, p_proof_session_id)` vérifie en base :
   - session courante : existe, du compte, `not_after` non dépassé ;
   - session de preuve : distincte de la session courante, du compte, liée à **aucun** appareil,
     créée il y a **moins de 2 minutes** (`auth.sessions.created_at`, pas dans le futur), avec dans `auth.mfa_amr_claims` une ligne `password` de moins de 10 min (`updated_at`, date de
     la dernière authentification par la méthode) ; si MFA vérifiée, aussi une ligne `totp` de moins
     de 10 min et `auth.sessions.aal = 'aal2'` ; date postdatée ignorée.

   La session de preuve est **supprimée** (refresh tokens et claims en cascade) dès qu'elle est
   reconnue comme session jetable du compte, preuve acceptée ou non. Elle n'est pas touchée si elle
   est d'un autre compte, liée à un appareil, égale à la session courante, ou créée il y a 2 minutes
   ou plus (ou dans le futur). Renvoie `true` si la
   preuve est enregistrée (upsert, heure du serveur), `false` pour tout refus ; `22023`
   « paramètres invalides » pour un argument NULL.

3. Pendant 10 minutes, `private.request_is_recently_authenticated()` considère le premier facteur
   de **cette** session comme récent : la révocation d'un autre appareil est acceptée par le
   trigger, qui exige toujours un appareil courant vérifié et, si le compte a une MFA vérifiée, un
   JWT `aal2`.

Points de conception :

- **Preuve vérifiée en base** : avec une simple déclaration du serveur, une session `aal2` volée
  plus le mot de passe suffisaient à révoquer sans TOTP. La base relit ce que GoTrue a enregistré
  pour la session jetable : la règle est aussi stricte qu'une reconnexion complète.
- **Booléen plutôt qu'une erreur** : une exception annulerait la transaction RPC, y compris la
  suppression de la session de preuve, qui ne doit jamais survivre. Un seul signal (`false`) pour
  tout refus, comme `consume_device_challenge`.
- **Usage unique** : la session de preuve est verrouillée (`FOR UPDATE`) puis supprimée ; deux
  appels concurrents avec la même preuve : le second renvoie `false`.
- **Session de preuve tout juste ouverte** (relecture de sécurité 3d, N3) : une session sans
  appareil plus ancienne que 2 minutes peut être une session légitime (connexion en cours avant
  l'enregistrement de son appareil, amorçage d'inscription) ; elle n'est ni acceptée ni supprimée.
- **Aucun appareil exigé pour la session courante** : le trigger des appareils l'exige à la
  révocation.
- **Preuve postdatée ignorée** (`reauthenticated_at` entre `now() - 10 min` et `now()`) : elle
  vaudrait sinon preuve permanente ; l'enveloppe date toujours avec `now()`.
- **Lecture dans le contexte du trigger** : la fonction reste `SECURITY INVOKER` ; appelée par le
  trigger `SECURITY DEFINER`, elle lit la table avec les droits de son propriétaire (RLS sans
  `FORCE`).
- **Journal** : aucun événement ajouté en base ; l'action serveur journalise la réauthentification
  (`sign_in_succeeded` si elle réussit, `sign_in_failed` si elle échoue), le trigger chaque
  révocation (`device_revoked`).
- **Contrat GoTrue** : `auth.sessions.aal` (type `auth.aal_level`, valeur `aal2`) est ajouté aux
  vérifications de `000_schema_guards`.

### Contacts et invitations (étapes 4a, 4b et 4c)

Schéma en 4a (migration `20261130100000`) ; page `/contacts` et actions serveur en 4b (avec le
compteur `contact_change`, migration `20261130110000`) ; vérification signée des clés en 4c
(migration `20261130120000`).
Décisions prises en autonomie (options recommandées, 2026-11-30).

Parcours des actions serveur (en place depuis 4b, `features/contacts` ; `user_id` et `session_id`
tirés du JWT vérifié, jamais du client) :

1. **Envoi** : validation Zod (email normalisé en minuscules, ou pseudo mis en minuscules),
   réservation `consume_auth_attempt('contact_invitation', 'ip', …)`, puis
   `send_contact_invitation(p_inviter_id, p_session_id, p_invitee_email, p_invitee_pseudo)`
   (exactement une cible). Depuis 8b-1 (ADR 0023, D2), la fonction renvoie **toujours NULL** et
   l'action serveur n'envoie plus rien : l'email à **texte fixe** « vous avez reçu une ou
   plusieurs invitations » (ni nom, ni pseudo, ni nombre, ni lien, règle 10) est réservé par
   `claim_due_invitation_emails` et envoyé par la route du planificateur des notifications, au
   plus un par invité et par 24 h (de 4b à 8a : identifiant renvoyé et envoi après la réponse,
   `after()`). La réponse au client est **identique** dans tous les cas, d'une **durée constante
   d'1 s au moins**, refus et exception compris (les cas silencieux sont plus rapides qu'une
   création).
   Le message d'erreur 23514 (plafond de l'invitant) ne dépend que du nombre d'appels.
2. **Acceptation / refus** : réservation `consume_auth_attempt('contact_change', 'ip', …)`, puis
   `accept_contact_invitation` ou `decline_contact_invitation` (`p_user_id`, `p_session_id`,
   `p_invitation_id`). La page `/contacts` renvoie vers `/bienvenue` un compte sans pseudo
   (l'acceptation l'exige).
3. **Retrait** : même réservation `contact_change`, puis
   `remove_contact(p_user_id, p_session_id, p_contact_id)`.
4. **Lecture** (client, sous RLS) : `contact_invitations` (reçues), `contacts`,
   `contact_profiles` (pseudos), colonnes nommées ; depuis 4c, les colonnes de vérification de
   `contacts` et les jeux **actifs** de `user_keys` (`superseded_at is null`, clés des contacts).
5. **Vérification (4c)** : après comparaison du numéro de sécurité en personne, le client signe
   le message de vérification ; l'action serveur valide par Zod, réserve
   `consume_auth_attempt('contact_change', 'ip', …)`, puis appelle
   `set_contact_verification(p_user_id, p_session_id, p_contact_id, p_key_id, p_signature)`
   (`p_signature` : 64 octets, transmis en texte `\x…` hexadécimal comme les autres `bytea` des
   RPC). Sous le verrou de la paire ; met à jour la ligne `(p_user_id, p_contact_id)` seulement si
   `p_key_id` est le jeu **actif** du contact ; une nouvelle vérification écrase la précédente.
   `false` sans distinction s'il n'y a pas de relation ou si le jeu n'est pas actif (aucun oracle
   sur les clés d'un compte qui n'est pas un contact). Rotation concurrente : la vérification
   désigne alors un jeu remplacé, état exact que le client affiche « clé changée ».

Cas de `send_contact_invitation` (tous renvoient NULL, création comprise depuis 8b-1) :

| Situation                                                                                                                       | Effet                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Compte inconnu ou sans profil, ou non invitable (email non confirmé, supprimé, anonyme, SSO, banni), par email comme par pseudo | Rien                                                                                                                  |
| Soi-même                                                                                                                        | Rien                                                                                                                  |
| Déjà contacts                                                                                                                   | Rien                                                                                                                  |
| Invitation déjà en attente dans ce sens                                                                                         | Rien                                                                                                                  |
| Invitation réciproque en attente (la cible avait invité l'invitant), voie **pseudo**                                            | Acceptée : contacts créés, `contact_invitation_accepted` ; pas d'email                                                |
| Invitation réciproque en attente, voie **email**                                                                                | Rien (B1) : l'invitation de la cible reste en attente                                                                 |
| Délai de réinvitation en cours : la cible a refusé l'invitant, ou l'a retiré de ses contacts, il y a moins de 30 jours          | Rien (examiné après l'invitation réciproque)                                                                          |
| Sinon                                                                                                                           | Invitation créée, `contact_invitation_sent` ; NULL (l'invité est prévenu plus tard par `claim_due_invitation_emails`) |

Points de conception :

- **Anti-énumération** : la valeur renvoyée est toujours NULL depuis 8b-1 (avant : réservée au
  serveur) ; le client ne voit ni ses
  invitations envoyées, ni le profil, ni les clés d'un compte invité tant qu'il n'a pas accepté.
  Le compteur de l'invitant est consommé à chaque appel valide.
- **Invitation réciproque, voie pseudo seulement** (relecture de sécurité 4a, B1) : par pseudo,
  l'invitant ne vise que l'auteur dont il voit déjà le pseudo ; par email, l'acceptation ferait
  apparaître un contact dès que l'adresse essayée est la bonne, et l'invitant apprendrait l'email
  d'un compte en essayant des adresses (oracle email → compte). La voie email est donc
  silencieuse ; l'invitant accepte l'invitation reçue ou invite par pseudo.
- **Délais de réinvitation orientés** (`private.contact_invitation_cooldowns`) : après un refus,
  seul l'invitant refusé est retenu 30 jours ; après un retrait de B par A, seul B est retenu
  envers A. Le compte protégé peut inviter à tout moment (il a changé d'avis), et l'invitation en
  retour par pseudo vaut alors acceptation.
- **Concurrence** : envoi, acceptation, refus et retrait prennent, avant leurs contrôles, le verrou
  consultatif de transaction de la paire **non orientée** (`private.lock_contact_pair`). Deux
  invitations croisées simultanées : la seconde voit la première et devient acceptation par pseudo
  (silencieuse par email). Double
  acceptation : la seconde trouve l'invitation close (P0002). Retrait concurrent d'une acceptation
  ou d'un autre retrait : chacun voit l'état validé. Un seul verrou de paire par transaction : pas
  d'interblocage entre couples. Dans les **quatre** fonctions, `private.lock_contact_pair`
  verrouille ensuite les **deux** profils du couple en partage (`FOR KEY SHARE`), dans l'ordre des
  `user_id`, avant toute écriture qui les référence (invitations, contacts, délais) : une
  suppression de compte concurrente attend, sans interblocage ni échec 23503.
- **Aucune erreur ne dépend de la cible** après le contrôle de l'invitant (22023, 42501, 23514) :
  la clé étrangère est protégée par le verrou des profils, l'index unique par le verrou de paire.
- **Comptes invitables** (relecture de sécurité 4a, N3) : même règle par les deux voies,
  `private.account_is_invitable` (email confirmé, `deleted_at` nul, non anonyme, hors SSO, non
  banni : `banned_until` nul ou passé). Sinon la voie pseudo dirait qu'un compte non invitable
  existe sous ce pseudo. Contrat vérifié par `000_schema_guards`.
- **Compte non invitable inerte côté contacts** (relecture 4a, N1) : la même règle s'applique à
  l'**invitant** : il ne peut plus envoyer (42501, comme une session sans appareil vérifié, avant
  tout comptage) ; ses invitations en attente sont invisibles (RLS et `contact_profiles`) et non
  acceptables (P0002, comme une invitation inconnue) ; l'inviter en retour par pseudo ne crée
  rien. Tout se rétablit dès que le ban expire (avant `expires_at`). Ses contacts existants ne
  sont pas touchés.
- **Recherche par email** : égalité exacte sur `auth.users.email` (GoTrue stocke les emails en
  minuscules, constaté sur le GoTrue local), servie par l'index `users_email_partial_key` (hors
  SSO).
- **Pas d'email à l'acceptation** en 4a (ni par `accept_contact_invitation`, ni par l'invitation
  réciproque) : seule l'invitation reçue est notifiée.
- **Suppression du compte** : invitations envoyées et reçues, et les deux sens de chaque contact,
  disparaissent en cascade ; le journal reste (1 an).

Erreurs (messages neutres, sans écho des valeurs) :

| Fonction                     | `22023` `paramètres invalides`                                               | `42501` `opération non autorisée`                            | Autres                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `send_contact_invitation`    | argument NULL, zéro ou deux cibles, email non normalisé, pseudo hors domaine | invitant sans pseudo, sans appareil vérifié ou non invitable | `23514` `trop d'invitations` (20 par 24 h) ; sinon NULL                                                |
| `accept_contact_invitation`  | argument NULL                                                                | invité sans pseudo ou sans appareil vérifié                  | `P0002` `invitation introuvable` (inconnue, d'un autre invité, close, expirée, invitant non invitable) |
| `decline_contact_invitation` | argument NULL                                                                | sans appareil vérifié                                        | `P0002` (mêmes cas)                                                                                    |
| `remove_contact`             | argument NULL                                                                | sans appareil vérifié                                        | `false` si aucune relation                                                                             |
| `set_contact_verification`   | argument NULL, signature d'une autre taille que 64 octets                    | sans appareil vérifié                                        | `false` si aucune relation ou jeu non actif (inconnu, d'un autre compte, remplacé)                     |

### Calendriers et items (étape 5b)

Schéma, accès et fonctions en 5b (migration `20261130130000`,
[ADR 0015](adr/0015-calendriers-items-stockage.md)) ; écrans, actions serveur, schémas Zod et
limitation par IP des calendriers et des destinataires en 5c-1
([ADR 0016](adr/0016-ecrans-calendriers-web.md), sans changement de schéma), ceux des items et
la route d'envoi des fichiers chiffrés en 5c-2 ([ADR 0017](adr/0017-envoi-des-photos-web.md),
sans changement de schéma). Décisions prises en autonomie (options recommandées, 2026-11-30).

**Accès centralisé.** `private.can_access_item(p_user_id, p_item_id)` est la **seule** règle
d'accès au contenu d'un item : vraie si l'item est `ready`, son calendrier non supprimé, et
`p_user_id` est l'expéditeur, ou un destinataire **actuel** qui possède sa ligne `item_keys` et
pour qui `now() >= (reveal_local AT TIME ZONE private.effective_timezone(...))` (horloge du
serveur, règle des 24 h du fuseau, jamais l'appareil). Aucun `EXECUTE` pour les clients (avec un compte
quelconque, elle dirait si un autre compte a ouvert une case, donc son fuseau) : la RLS passe par
`private.current_user_can_access_item` (compte de la requête seulement). Elle intégrera demain
abonnement ou achat ; l'Edge Function de révélation (étape 6) l'appelle par
`public.authorize_item_delivery` (`service_role`).

**Gel.** `private.item_is_open_for_any_recipient(p_item_id)` : item `ready`, calendrier actif, et
case ouverte pour **au moins un destinataire actuel** (fuseau effectif le plus en avance).
Différence assumée avec `can_access_item` : elle **ne demande pas la clé** du destinataire. Le
trigger de gel s'évalue au moment de la modification ; si la règle dépendait des clés, supprimer
d'abord les clés suffirait à le contourner. Conséquence prudente : un destinataire ajouté dont les
clés ne sont pas encore déposées compte déjà pour le gel. Un destinataire retiré ne compte plus.
Un item en attente n'est jamais gelé (il n'a été lisible par personne). Le gel est appliqué par
`replace_item_media` et `delete_item` (55000) **et** par le trigger des items (tous rôles).

Le gel s'évalue avec `clock_timestamp()` (heure réelle), et non `now()` (début de la transaction,
que garde `can_access_item`) (relecture de sécurité 5b, N2) : une écriture qui a attendu un
verrou pendant que la date passait voit la case ouverte et est refusée. Pour le gel, le sens prudent
est « gelé plus tôt » ; pour l'accès, `now()` ne peut se tromper que dans le sens du refus. La
fonction est donc `VOLATILE`.

**Changements d'heure : instants comparés.** Les deux règles comparent l'horloge du serveur à
**un instant**, `reveal_local AT TIME ZONE fuseau_effectif`, et non l'heure murale du
destinataire à `reveal_local`. Comparer des heures murales refermait pendant 30 minutes une case
datée dans l'heure répétée d'automne (ex. 2026-10-25 02:30 à Paris), avant de la rouvrir (test
035). Postgres retient la **seconde occurrence** d'une heure répétée et, pour une heure inexistante
(passage à l'heure d'été), le **décalage d'avant le changement** (02:30 devient 03:30 CEST).
L'ouverture est ainsi un instant unique et monotone ; seules les cases datées dans l'heure du
changement s'ouvrent jusqu'à une heure plus tard que l'heure murale (ADR 0015, « Changements
d'heure »).

**Gel définitif (étape 6, ADR 0018, D1 ; condition N1 de l'ADR 0015).** « Ouverte » s'évalue sur
les destinataires **actuels** et leur fuseau **effectif** : seule, cette règle laissait une case vue
redevenir modifiable si le seul destinataire pour qui elle était ouverte était retiré, ou passait à
un fuseau plus à l'ouest. Depuis la migration `20261201090000`, la première livraison d'un item à
un destinataire (URL signée accordée par `authorize_item_delivery`, pas téléchargement effectif :
un gel un peu tôt est sans risque, un gel manqué ne l'est pas) pose `items.first_delivered_at`, et
`item_is_open_for_any_recipient` est vraie dès lors, quels que soient les destinataires actuels et
leurs fuseaux. Un téléchargement par l'expéditeur ne gèle rien. Le calendrier entier reste
supprimable (la cascade passe, ADR 0015, N7).

**Livraison des fichiers (étape 6, ADR 0018, D2).** `public.authorize_item_delivery(p_user_id,
p_session_id, p_item_id, p_part)`, `service_role` seulement, appelée par l'Edge Function
`reveal-item` (compte et session tirés du JWT vérifié) avant de créer une URL signée de 60 s.
Ordre : paramètres (22023 ; `p_part` ∈ `photo`, `thumbnail`) ; session liée à un appareil actif et
vérifié (42501) ; **étape MFA** (relecture de sécurité 6, N3 : `private.session_satisfies_mfa`,
`auth.sessions.aal = 'aal2'` exigé si le compte a un facteur vérifié dans `auth.mfa_factors` ;
même 42501, avant le compteur : rien n'est compté). Pourquoi en base : la route web l'exige déjà
(`requireCalendarSession`), mais tout autre appelant de l'Edge Function (le futur client mobile,
dont l'accès sera décidé à l'étape mobile : ADR 0052) doit y être soumis aussi. Tout facteur
vérifié compte (comme `request_is_recently_authenticated`), un peu plus strict que le web qui ne
compte que les facteurs connus du registre et retire les autres à la connexion ; un facteur non
vérifié ne compte pas ; compteur `item_download` par compte (23514), **avant** le contrôle d'accès pour
qu'un compte verrouillé reçoive la même réponse quel que soit l'item ; `can_access_item` (`now()`,
une erreur ne peut aller que vers le refus), sinon **NULL**, sans exception ni distinction, pour
**tout** refus (l'Edge Function répond 404) ;
pour un destinataire, verrou de la ligne (`FOR NO KEY UPDATE`), second contrôle d'accès (un
remplacement ou un retrait validé entre-temps est vu), pose de `first_delivered_at` si elle est
vide et événement `item_first_delivered` à cette pose seulement ; enfin le chemin
`{calendar_id}/{item_id}/{revision}/{p_part}` de la révision lue. Deux livraisons simultanées se
sérialisent sur le verrou : un seul événement. Un remplacement ou un retrait concurrent (verrou
`FOR UPDATE` de l'item) attend et voit le gel (55000). Pourquoi NULL plutôt qu'une exception
P0002 : une exception annulerait la transaction, donc le comptage de la tentative refusée ; avec
NULL, chaque refus consomme le compteur par compte, seule borne de l'énumération qui vaille aussi
pour le mobile (l'Edge Function, appelée par le serveur web, ne voit pas l'IP de l'utilisateur).
Un refus n'écrit rien d'autre que ce compteur (aucun gel, aucun événement) et, depuis l'étape 8c-1
([ADR 0040](adr/0040-alertes-comportements-anormaux.md), D2), une unité de plus dans le compteur
**anonyme** `item_access_refused` de la tranche de 5 minutes en cours
(`private.count_security_signal`, juste avant chacun des deux `return null` : premier contrôle et
second contrôle sous verrou), sans compte ni item ; une livraison accordée et les exceptions ne
comptent rien.

**Cases verrouillées.** La RLS filtre des lignes, pas des colonnes : un destinataire ne lit une
ligne d'`items` qu'après l'ouverture. Les cases fermées se lisent par
`public.calendar_item_slots(p_calendar_id)` (enveloppe `SECURITY INVOKER` de
`private.calendar_item_slots`, `SECURITY DEFINER` : la règle « `SECURITY DEFINER` dans `private` »
vaut pour toute fonction exécutable par `authenticated`) : `item_id`, `reveal_local`, `is_open`
des items `ready`, et `media_type` pour une case **ouverte** seulement ; jamais empreintes, tailles
ni révision. `is_open` : pour un destinataire, `can_access_item` ; pour le propriétaire, le gel.
Aucune ligne pour un autre compte, sans session ou depuis un appareil non vérifié.

**Type d'une case fermée (ADR 0037, constat N4, migration `20261213092000`).** Depuis les vidéos,
le type n'est plus une constante : le renvoyer pour une case fermée apprendrait à un destinataire,
avant `reveal_local`, qu'une vidéo l'attend tel jour. `media_type` vaut donc NULL tant que
`is_open` est faux, pour **tout** appelant, propriétaire compris (il lit le type de ses items dans
`public.items` ; une règle indépendante de l'appelant est plus simple à vérifier). `is_open` est
calculé une seule fois (`LATERAL`), les deux colonnes ne peuvent pas diverger. Signature et type de
retour inchangés (`RETURNS TABLE` n'exprime pas la nullabilité : les types TypeScript générés
déclarent toujours `media_type` non nul ; le web ne lit pas cette colonne).

**Identifiants fournis par le client.** Le client signe le titre avec l'identifiant du calendrier,
et lie le chiffré et la signature d'un item à son identifiant (ADR 0007), avant tout appel : il
génère donc `calendars.id` et `items.id` (UUID v7, vérifiés par `private.is_uuid_v7` et par une
contrainte `CHECK`). Un identifiant déjà pris donne 22023 « paramètres invalides », comme tout
argument invalide.

**Envoi en deux temps** (actions serveur de 5c-2 ; `user_id` et `session_id` tirés du JWT vérifié ;
compteur par IP `consume_auth_attempt('calendar_change', 'ip', …)` avant chaque fonction) :

1. `create_item` écrit l'item en `pending` avec ses empreintes, ses tailles et **toutes** ses clés
   (l'expéditeur et chaque destinataire actuel, ensemble exact, sinon 40001) ;
2. le client dépose les deux fichiers chiffrés par la route d'envoi du site
   (`PUT /api/item-media/{item}/{révision}/{photo|thumbnail}`), qui vérifie sous RLS l'item
   (`pending`, cette révision, calendrier non supprimé) et la taille exacte annoncée, puis écrit
   `{calendar_id}/{item_id}/{revision}/photo` et `/thumbnail` avec le client `service_role` et
   `upsert: false` (ADR 0017, D3) ;
3. `mark_item_uploaded(…, p_revision)` vérifie dans `storage.objects` (bucket `item-media`) que
   les deux fichiers existent avec `metadata->>'size'` égal aux tailles annoncées, puis passe
   l'item en `ready` (55000 « envoi incomplet » sinon ; idempotente). Les empreintes ne sont pas
   recalculées : le destinataire les vérifie avant de déchiffrer.

**Remplacement** (`replace_item_media`) : refusé si la case est ouverte (gel) ; révision + 1 en
`pending`, type de la nouvelle révision (`p_media_type`, signé : une photo peut devenir une vidéo
et inversement, ADR 0037), nouvelles empreintes, tailles (bornes du nouveau type) et clés
(ensemble exact), anciennes clés supprimées
**avant** la modification de l'item (clé étrangère en `ON UPDATE RESTRICT`) ; renvoie l'ancienne
révision. Une fois la nouvelle confirmée, et si l'item est encore à cette révision, le serveur
supprime par l'API de stockage, après la réponse, les fichiers des révisions strictement plus
anciennes (lues dans le bucket). **Retrait** (`delete_item`) : refusé si la case est ouverte ; renvoie la révision.
**Nouveau destinataire** : `add_calendar_recipient` (sa copie du titre à la révision actuelle),
puis `add_item_keys` pour les items existants (révision actuelle exigée ; une clé déjà présente est
laissée telle quelle).

**Titre.** Scellé pour chaque membre (`crypto_box_seal` d'un titre rempli à 256 octets : 304
octets) et signé par le propriétaire (domaine `lueur/calendar-title/v1`, format dans
`packages/crypto`). Un renommage (`set_calendar_title`) reçoit la nouvelle révision (actuelle + 1)
et les copies de **tous** les membres, en une transaction.

**Concurrence.** Toute écriture d'un calendrier prend d'abord le verrou de sa ligne
(`FOR NO KEY UPDATE`, compatible avec les vérifications de clés étrangères) : ensemble exact des
destinataires, plafonds et révisions sont contrôlés sur un état stable. `create_calendar` prend le
verrou du compte (profil `FOR NO KEY UPDATE`) pour le plafond des calendriers actifs.
`add_calendar_recipient` verrouille la ligne de contact en partage (`FOR KEY SHARE`) : un retrait
concurrent du contact attend, puis retire le destinataire par la cascade.

Le retrait d'un contact, lui, supprime ses lignes de `calendar_recipients` par cascade **sans**
prendre le verrou du calendrier (relecture de sécurité 5b, N4). Pour qu'il ne laisse jamais une clé
à un ex-destinataire, `create_item` et `replace_item_media` appellent
`private.lock_calendar_recipient_contacts` après le verrou du calendrier et avant de lire
l'ensemble exact des clés : liens de contact de tous les destinataires actuels en `FOR KEY SHARE`.
`add_item_keys` verrouille de même le seul lien de contact du destinataire concerné. Un retrait
concurrent attend la fin de l'écriture, et son trigger voit alors les clés et les supprime ; passé
avant, il a déjà retiré le destinataire de l'ensemble relu. Ordre des verrous : calendrier, puis
contacts ; le retrait d'un contact ne prend pas celui du calendrier, d'où aucun interblocage.

**Plafonds et compteurs** (23514) : 50 calendriers actifs par compte, 30 destinataires par
calendrier, 200 items par calendrier (en attente compris), 5 items par jour et par calendrier
(ADR 0026, D4, migration `20261208090000`) ; `item_upload`, par compte, tenu en
base : 300 items créés ou remplacés par 24 h, puis 24 h de verrou (une écriture annulée n'est pas
comptée) ; `calendar_change`, par IP, compté par les actions serveur : 1000 écritures par 24 h,
verrou d'1 h doublé, plafond 24 h.

**Plafond par jour** (ADR 0026, D4). « Le jour » d'une photo est `reveal_local::date` : la date
flottante, la même pour tous les destinataires quel que soit leur fuseau. `create_item` compte les
items du calendrier dont `reveal_local` est dans `[début du jour, début du lendemain)` et refuse
la 6e (`23514` « trop de photos ce jour-là », distinct de « trop d'items », le plafond de 200).
Le comptage est une **plage** sur `reveal_local`, servie par `items_calendar_id_reveal_local_idx`
sur ses deux colonnes (un cast `reveal_local::date` ne le permettrait pas, test 042). Il est fait
sous le verrou `FOR NO KEY UPDATE` du calendrier déjà pris par `create_item` : deux envois
concurrents du même calendrier sont sérialisés et ne peuvent pas écrire une 6e photo. Tous les
items comptent, **en attente compris** : un envoi en cours occupe sa place ; un envoi abandonné
l'occupe jusqu'à sa purge par la maintenance (`private.purge_abandoned_items`, items `pending`
depuis plus de 24 h, passage horaire, soit au plus environ 25 h) ou son retrait par
`delete_item`, qui libère la place aussitôt. Un remplacement (`replace_item_media`) ne crée pas
d'item et `reveal_local` est immuable : il ne change pas le décompte. Les contrôles se font avant
le compteur `item_upload` (une création refusée n'est pas comptée).

**Suppression.** Logique pour un calendrier (`delete_calendar`) : invisible pour ses
destinataires, items inaccessibles (expéditeur compris par `can_access_item`), écritures refusées
(P0002) ; purge à l'étape 8. Suppression d'un compte : ses calendriers, items et clés partent en
cascade (le gel ne s'y oppose pas : le calendrier a déjà disparu) ; ses lignes de destinataire et
ses clés aussi. Retrait d'un contact : retiré des calendriers de l'autre, clés comprises.

Erreurs (messages neutres, sans écho des valeurs) :

| Fonction                    | `22023` `paramètres invalides`                                             | `42501`               | `P0002`                                                      | `40001` `données périmées`                        | Autres                                               |
| --------------------------- | -------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------- |
| `create_calendar`           | NULL, tailles, identifiant non v7 ou déjà pris                             | sans appareil vérifié | —                                                            | —                                                 | `23514` au-delà de 50 actifs                         |
| `set_calendar_title`        | NULL, révision < 2, tailles, tableaux mal formés, doublons                 | idem                  | calendrier inconnu, d'un autre compte ou supprimé            | révision ≠ actuelle + 1, ensemble inexact         | —                                                    |
| `delete_calendar`           | NULL                                                                       | idem                  | —                                                            | —                                                 | `false` sans distinction                             |
| `add_calendar_recipient`    | NULL, tailles                                                              | idem                  | calendrier ; « contact introuvable » (non-contact, soi-même) | révision du titre ≠ actuelle                      | `false` si déjà destinataire ; `23514` au-delà de 30 |
| `remove_calendar_recipient` | NULL                                                                       | idem                  | calendrier                                                   | —                                                 | `false` s'il ne l'était pas                          |
| `create_item`               | NULL, tailles (selon le type), date, type, identifiant, tableaux, doublons | idem                  | calendrier                                                   | ensemble des clés inexact                         | `23514` (200 items, 5 par jour, `item_upload`)       |
| `mark_item_uploaded`        | NULL                                                                       | idem                  | « item introuvable » (autre expéditeur, calendrier supprimé) | révision ≠ actuelle                               | `55000` « envoi incomplet » ; `false` si déjà prêt   |
| `replace_item_media`        | NULL, révision < 2, type, tailles (selon le type), tableaux, doublons      | idem                  | item                                                         | révision ≠ actuelle + 1, ensemble inexact         | `55000` « case déjà ouverte » ; `23514`              |
| `delete_item`               | NULL                                                                       | idem                  | item                                                         | —                                                 | `55000` « case déjà ouverte »                        |
| `add_item_keys`             | NULL, tableaux, doublons, tailles                                          | idem                  | calendrier ; « destinataire introuvable »                    | item d'un autre calendrier ou révision ≠ actuelle | —                                                    |
| `authorize_item_delivery`   | NULL, rôle de fichier inconnu                                              | idem                  | — (tout refus d'accès : `NULL`, compté)                      | —                                                 | `23514` « trop de téléchargements » (avant l'accès)  |

### Notifications du jour de révélation (étape 7b-1)

Migration `20261202090000`, [ADR 0020](adr/0020-notifications-email.md). La route interne
`POST /api/internal/notifications/dispatch` (secret, planificateur externe toutes les 10 minutes)
appelle `public.claim_due_notifications(p_channel, p_limit)` avec le client `service_role`, puis
envoie à chaque compte renvoyé un email à texte fixe, sans contenu ni lien.

**Qui est dû.** À `now()` (heure du serveur, comme `can_access_item`) : destinataire **actuel**
d'un calendrier non supprimé dont au moins un item prêt, avec sa clé, est **déjà ouvert** pour lui
(`private.can_access_item`, seule règle d'accès) **et** daté d'**aujourd'hui** dans son fuseau
effectif (`private.effective_timezone` : un changement en attente n'a pas encore d'effet) ; compte
ni supprimé ni banni (`auth.users`) ; pour `email`, `notify_by_email` vrai et adresse confirmée ;
aucune réservation ce jour local sur ce canal. L'expéditeur n'est jamais notifié de ses propres
cases (il n'est pas destinataire de son calendrier). Pour `push` (7b-2, migration
`20261203090000`), au moins un abonnement dans `private.push_subscriptions`, sans condition sur
l'option email ni sur la confirmation de l'adresse (ADR 0021, D4) ; la fonction a été remplacée
avec la même signature et le même type de retour.

**Email de secours (ADR 0030, migration `20261209090000`).** Pour `email`, il faut en plus
qu'**aucun** abonnement n'existe dans `private.push_subscriptions` pour ce compte (`not exists`,
index `push_subscriptions_user_id_idx`) : un compte abonné est notifié par push seulement, un
compte sans appareil abonné par email. La route traite l'email **avant** le push à chaque passage ;
un abonnement mort oublié par un 404/410 (`forget_push_endpoint`) rend donc le compte éligible à
l'email au passage suivant, le même jour local (réservation par jour **et par canal**,
inchangée). Une panne passagère du service de push garde l'abonnement : pas d'email ce jour-là.
Un compte qui s'abonne après l'email du jour reçoit aussi le push. Les emails transactionnels
(invitations, sécurité, authentification) ne passent pas par cette fonction et ne changent pas.

**Efficacité.** Seuls les items prêts datés dans la fenêtre « minuit UTC − 2 jours » (inclus) à
« maintenant UTC + 1 jour » (exclu) sont lus (index `items_reveal_local_ready_idx`). Elle
contient toutes les cases utiles : les décalages vont de UTC−12 à UTC+14, une case du jour local
est donc datée au plus tôt la veille UTC et au plus tard 15 h après l'heure UTC ; les marges
couvrent le reste. La décision exacte reste la date locale et `can_access_item`.

**Une fois.** Les réservations sont insérées dans la même transaction (`on conflict do nothing`
sur la clé primaire), puis renvoyées ; au plus `p_limit` (1 à 500) par `recipient_id` croissant,
les autres attendent l'appel suivant. Verrou consultatif de **transaction** par canal
(`pg_try_advisory_xact_lock`) : un appel simultané sur le même canal ne renvoie rien, sans
attendre. Les réservations de plus de 7 jours sont effacées au passage.

**Limite connue.** Une case qui s'ouvre dans les 10 dernières minutes d'un jour local peut ne pas
être notifiée (l'appel suivant tombe le lendemain, où elle est « ouverte hier ») : conséquence
assumée du « un message par jour local, au plus une fois » de l'ADR 0020.

**Préférence.** `public.set_notification_preferences(p_user_id, p_session_id, p_notify_by_email)`,
`service_role` seulement, appelée par l'action serveur des réglages (Zod, session, MFA, compteur
`notification_settings` par IP) : session liée à un appareil actif et vérifié (42501, même
contrôle que les écritures de 5b), sans compteur par compte ni journal ; n'écrit la ligne que si
la valeur change.

| Fonction                       | `22023` `paramètres invalides`  | `42501`               | Autres                                             |
| ------------------------------ | ------------------------------- | --------------------- | -------------------------------------------------- |
| `claim_due_notifications`      | NULL, `p_limit` hors de 1 à 500 | (rôle sans `EXECUTE`) | aucune ligne si un appel simultané tient le verrou |
| `set_notification_preferences` | NULL                            | sans appareil vérifié | aucune écriture si la valeur est déjà la bonne     |

### Emails d'invitation différés (étape 8b-1)

Migration `20261205090000`, [ADR 0023](adr/0023-emails-plafond-et-invitations-differees.md), D2.
La route `POST /api/internal/notifications/dispatch` (toutes les 10 minutes) appelle aussi
`public.claim_due_invitation_emails(p_limit)` (`service_role`), qui renvoie
`(recipient_id uuid, email text)`, puis envoie à chacun l'email à texte fixe
`contact_invitation_received`.

**Qui est dû.** À `now()` : au moins une invitation **en attente et visible** (même règle que la
lecture des invitations reçues : `status = 'pending'`, `expires_at > now()`, invitant invitable
selon `private.account_is_invitable`) créée après les invitations couvertes par son dernier email
(`created_at > notified_through`), ou aucun email encore ; aucun email d'invitation depuis 24 h ;
adresse lue dans `auth.users` ; invité lui-même invitable selon `private.account_is_invitable`
(email confirmé, non supprimé, non anonyme, hors SSO, non banni ; relecture 8b-1, N3).
`notify_by_email` ne s'applique pas (elle porte sur les cases ouvertes).

**Une fois.** L'état est inséré ou mis à jour (`last_email_at = now()`, `notified_through` = date
de la plus récente invitation couverte) dans la même transaction, avant l'envoi : une panne SMTP
fait perdre un email, jamais en envoyer deux. Au plus `p_limit` (1 à 500), la plus ancienne
invitation due d'abord puis `recipient_id` ; les autres attendent l'appel suivant. Verrou
consultatif de transaction (`hashtextextended('lueur.claim_due_invitation_emails', 0)`) : un appel
simultané ne renvoie rien. Les états de plus de 30 jours sont effacés au passage.

**Effet.** Les invitations d'une fenêtre de 10 minutes donnent un seul email ; celles des 24 h
suivantes, un email au bout des 24 h (au lieu d'aucun sous l'ancien régime). Une invitation
redevenue visible (ban de l'invitant échu) déclenche un email si elle est plus récente que les
invitations couvertes.

| Fonction                      | `22023` `paramètres invalides`  | `42501`               | Autres                                             |
| ----------------------------- | ------------------------------- | --------------------- | -------------------------------------------------- |
| `claim_due_invitation_emails` | NULL, `p_limit` hors de 1 à 500 | (rôle sans `EXECUTE`) | aucune ligne si un appel simultané tient le verrou |

### Abonnements web push (étape 7b-2)

Migration `20261203090000`, [ADR 0021](adr/0021-notifications-web-push.md). Le push est **vide**
(aucun corps) : la base ne stocke que l'adresse de l'abonnement. La liste fermée des services de
push est vérifiée par le serveur web à l'enregistrement et à l'envoi (`isKnownPushServiceUrl` de
`@lueur/core`) ; le domaine `private.push_endpoint` la répète en **défense en profondeur**
(expression ancrée : hôte suivi de la fin ou de `/`, ce qui ferme identifiants, suffixes et chemins
trompeurs) et accepte en plus `http://127.0.0.1[:port]`, le faux service des e2e, que le serveur
refuse hors e2e (la base ne connaît pas son environnement). Ajouter un service exige de modifier
les deux listes ensemble.

**Enregistrement.** `public.register_push_subscription(p_user_id, p_session_id, p_endpoint)`,
appelée par l'action serveur « Activer sur cet appareil » (Zod, session, MFA, compteur
`notification_settings` par IP) :

- adresse déjà à ce compte : rien n'est écrit (ni `created_at` ni `last_used_at`) ;
- adresse d'un **autre** compte : **transfert** (navigateur partagé qui change de compte). Garder
  l'ancien rattachement ferait voir à la nouvelle personne les notifications de l'ancien compte ;
  refuser la laisserait sans notification. L'adresse est un secret que seul le navigateur
  détient ;
- au-delà de **10** : l'abonnement le moins récemment utilisé
  (`coalesce(last_used_at, created_at)`) est **remplacé**, plutôt qu'un refus `23514` : aucun
  écran ne liste les abonnements des autres appareils (ADR 0021, D4), un refus serait une
  impasse, et les plus anciens sont presque toujours morts ;
- verrou consultatif de transaction par compte, puis profil `FOR KEY SHARE` : deux
  enregistrements simultanés ne dépassent pas 10 ; insertion en `on conflict` sur l'adresse.

**Suppression.** `public.remove_push_subscription` (« Désactiver sur cet appareil ») ne touche
que les lignes du compte appelant. `public.forget_push_endpoint` (route de planification, réponse
404 ou 410 du service de push) supprime l'adresse quel que soit son compte.

**Envoi.** La route appelle `claim_due_notifications('push', n)`, puis
`public.push_endpoints_for(<comptes réservés>)`, qui renvoie toutes leurs adresses et pose
`last_used_at = now()`. Un abonnement retiré entre les deux appels ne reçoit rien (« au plus une
fois », ADR 0020, D2).

| Fonction                     | `22023` `paramètres invalides`                | `42501`               | Autres                                                |
| ---------------------------- | --------------------------------------------- | --------------------- | ----------------------------------------------------- |
| `register_push_subscription` | NULL, adresse hors de `private.push_endpoint` | sans appareil vérifié | idempotente ; transfert ; remplacement au-delà de 10  |
| `remove_push_subscription`   | NULL                                          | sans appareil vérifié | sans erreur si l'adresse n'est pas à ce compte        |
| `forget_push_endpoint`       | NULL                                          | (rôle sans `EXECUTE`) | sans erreur si l'adresse est inconnue                 |
| `push_endpoints_for`         | NULL, plus de 500 comptes                     | (rôle sans `EXECUTE`) | éléments NULL ignorés ; par `user_id` puis `endpoint` |

### Hygiène des données (étape 8a)

Migration `20261204090000`, [ADR 0022](adr/0022-hygiene-des-donnees.md). La route interne
`POST /api/internal/maintenance` (une fois par heure, client `service_role`) appelle d'abord
`public.run_maintenance_purges()`, puis `public.list_orphan_media(500)`, et supprime les noms
renvoyés par l'API de stockage. Elle ne journalise ni nom ni identifiant : compteurs seulement.

**Purges de lignes** (`run_maintenance_purges`), dans l'ordre :

| Colonne renvoyée               | Purge                                        | Règle                                                                                                         |
| ------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `audit_events`                 | `private.purge_audit_log`                    | événements de plus d'un an                                                                                    |
| `auth_attempts`                | `private.purge_auth_attempts`                | compteurs oubliables (24 h sans tentative ni verrou)                                                          |
| `released_pseudos`             | `private.purge_released_pseudos`             | réservations de pseudo échues (30 jours)                                                                      |
| `contact_invitations`          | `private.purge_contact_invitations`          | invitations en attente expirées et invitations closes                                                         |
| `contact_invitation_cooldowns` | `private.purge_contact_invitation_cooldowns` | délais de réinvitation échus (30 jours)                                                                       |
| `calendars`                    | `private.purge_deleted_calendars`            | supprimés logiquement depuis plus de 24 h ; 50 par appel ; cascade                                            |
| `pending_items`                | `private.purge_abandoned_items`              | en attente depuis plus de 24 h (`updated_at`) ; 1 000 par appel ; cascade vers les clés                       |
| `security_signal_counts`       | `private.purge_security_signal_counts`       | tranches de compteurs de signaux de plus de 7 jours (8c-1, ADR 0040)                                          |
| `device_transfers`             | `private.purge_device_transfers`             | transferts entre appareils expirés ou relevés (ADR 0047)                                                      |
| `expired_sessions`             | `private.purge_expired_sessions`             | sessions à moins de 2 h de 90 jours ou de 30 jours sans renouvellement ; 1 000 par appel ; échec isolé (NULL) |
| `download_volume_buckets`      | `private.purge_download_volume_buckets`      | tranches de volume livré sorties de la fenêtre de 24 h du quota (ADR 0051)                                    |

- **Réponse** : une ligne de onze `bigint` (sept depuis 8a, `security_signal_counts` ajoutée en
  8c-1, `device_transfers` par la migration `20261218090000`, `expired_sessions` par la migration
  `20261221100000`, puis `download_volume_buckets` en dernier par la migration `20261221203045`,
  chaque fois par `DROP` puis `CREATE`) (lignes supprimées par
  catégorie, cascades non comptées), aucune ligne si un autre appel tient le verrou ; la route
  n'en garde que la somme.
  `expired_sessions` est NULL si la purge des sessions a échoué (seule purge isolée).
- **Gel définitif et cascade** : la suppression d'un calendrier entraîne celle de ses items, même
  livrés (`first_delivered_at`). Le trigger `items_apply_rules` ne bloque pas : la règle du gel
  exige un calendrier existant et non supprimé (ADR 0015, N7 ; ADR 0018, D1). Un item en attente
  n'est jamais gelé.
- **Pourquoi `updated_at` pour les envois abandonnés** (précision de l'ADR 0022, D2) : un
  remplacement repasse un item ancien en attente sans changer `created_at` ; `updated_at` est la
  date d'entrée dans l'état d'attente.
- **Lots** : seules les deux nouvelles purges sont bornées (cascades potentiellement lourdes :
  jusqu'à 200 items et 6 200 clés par calendrier) ; `for update skip locked` laisse au passage
  suivant une ligne tenue par une autre transaction. Les cinq purges existantes, sans cascade et
  servies par leurs index, ne le sont pas.
- **Concurrence** : verrou consultatif de transaction
  (`hashtextextended('lueur.run_maintenance_purges', 0)`) : un second appel simultané ne fait rien.

**Fichiers orphelins** (`list_orphan_media(p_limit)`, `p_limit` de 1 à 500, `22023` sinon) :
objets du bucket `item-media` créés depuis plus d'1 h dont le nom n'est ni la photo ni la
miniature de la **révision actuelle** d'un **item existant**. Seules `bucket_id`, `name` et
`created_at` de `storage.objects` sont lues (présentes dans toutes les versions de l'API de
stockage) ; un `created_at` NULL n'est jamais désigné. La jointure passe par
`private.item_media_object_item_id(name)` (identifiant de l'item extrait d'un nom de la forme exacte,
NULL sinon, sans erreur de conversion) puis compare le nom exact : anti-jointure linéaire (par
hachage, ou boucle imbriquée sur `items_pkey`), sans tri. Aucun index n'est créé dans le schéma
`storage` (il appartient au service de stockage). Les fichiers d'un calendrier supprimé mais pas
encore purgé ne sont pas désignés (l'item existe encore) ; ils le sont après la purge de la ligne.

| Fonction                 | `22023` `paramètres invalides` | `42501`               | Autres                                           |
| ------------------------ | ------------------------------ | --------------------- | ------------------------------------------------ |
| `run_maintenance_purges` | (aucun argument)               | (rôle sans `EXECUTE`) | aucune ligne si le verrou est tenu ; idempotente |
| `list_orphan_media`      | NULL, hors de 1 à 500          | (rôle sans `EXECUTE`) | ordre non garanti ; lecture seule (`STABLE`)     |

### Sauvegardes par passkey (ADR 0032)

Migrations `20261210090000` et `20261211090000` (résultat du retrait),
[ADR 0032](adr/0032-sauvegarde-des-cles-par-passkey.md), D3. Quatre
fonctions `SECURITY DEFINER` de `public`, `EXECUTE` pour `service_role` seulement, appelées en
RPC par les actions serveur avec `p_user_id` et `p_session_id` tirés du JWT vérifié (N3), comme
`deliver_key_backup`. La base ne vérifie aucune assertion WebAuthn (D2) : la passkey n'est qu'une
source de secret sur l'appareil ; une enveloppe forgée ne vaut que pour son propre compte.

- `register_passkey_backup(p_user_id, p_session_id, p_credential_id, p_envelope, p_user_key_id)`
  `returns void` : depuis un appareil **vérifié** (à l'inscription, après
  `mark_device_verified`), pour le jeu de clés **actif**. Passkey déjà enregistrée pour ce compte :
  l'enveloppe et le jeu sont **remplacés** (upsert sur `(user_id, credential_id)`, `created_at` et
  `last_used_at` conservés), chemin naturel après une rotation ; cela n'ouvre rien de plus qu'un
  retrait suivi d'un ajout, permis aux mêmes conditions. Verrou du profil (`FOR NO KEY UPDATE`)
  avant le comptage (plafond de 5 sous concurrence), jeu actif `FOR SHARE` (une rotation
  concurrente attend). L'action serveur envoie ensuite l'email d'alerte sans contenu (D3).
- `remove_passkey_backup(p_user_id, p_session_id, p_credential_id)` `returns boolean` (depuis la
  migration `20261211090000`, `void` auparavant) : **vrai si et seulement si une sauvegarde a été
  supprimée par cet appel** (`GET DIAGNOSTICS ROW_COUNT` du `DELETE`, même transaction), faux
  sinon. Idempotente : une passkey inconnue de ce compte (jamais enregistrée, déjà retirée, mal
  formée) ne fait rien (ni compteur, ni journal) et renvoie faux ; ne touche jamais un autre
  compte. L'action serveur envoie l'email d'alerte **si et seulement si** le résultat est vrai,
  sans lire la liste avant (relecture de sécurité N1, ADR 0032, D5) : la ligne est verrouillée
  `FOR UPDATE` avant le compteur et le `DELETE`, donc de deux retraits concurrents un seul renvoie
  vrai (un seul email, jamais de retrait sans email).
- `list_passkey_backups(p_user_id, p_session_id)` `returns table (credential_id text, created_at
timestamptz, last_used_at timestamptz, for_active_key_set boolean)`, `STABLE`, par `created_at`
  puis `credential_id` ; **jamais l'enveloppe**. `last_used_at` peut être NULL (le type généré ne
  le dit pas).
- `deliver_passkey_backup(p_user_id, p_session_id, p_credential_id)` `returns table (user_key_id
uuid, envelope bytea)` : **mêmes conditions que `deliver_key_backup`**, dans le même ordre
  (appareil du compte non révoqué, vérifié ou non ; compteur `key_backup_delivery` commun ;
  sauvegarde absente : même P0002, non comptée), pour l'enveloppe du jeu **actif** seulement ; pose
  `last_used_at`. Comptage atomique (`consume_account_attempt`) plutôt que
  `auth_attempt_retry_after` puis `record_auth_attempt` : même règle, sans fenêtre de course.

| Fonction                  | `22023` « paramètres invalides »                                                           | `42501` « opération non autorisée »                                           | `P0002`                                                                                                                                                                               | `23514`                                                                                                      | `40001` « jeu de clés périmé »                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `register_passkey_backup` | NULL ; identifiant hors `passkey_credential_id` ; enveloppe hors `passkey_backup_envelope` | session inconnue, d'un autre compte, expirée, appareil non vérifié ou révoqué | —                                                                                                                                                                                     | HINT `lueur_passkey_backup_limit` : 5 passkeys déjà (nouvelle passkey) ; sans HINT : 10 changements par 24 h | `p_user_key_id` n'est pas le jeu actif du compte (remplacé, d'un autre compte, inconnu) |
| `remove_passkey_backup`   | NULL                                                                                       | mêmes cas                                                                     | —                                                                                                                                                                                     | sans HINT : 10 changements par 24 h (retrait effectif seulement)                                             | —                                                                                       |
| `list_passkey_backups`    | NULL                                                                                       | mêmes cas                                                                     | —                                                                                                                                                                                     | —                                                                                                            | —                                                                                       |
| `deliver_passkey_backup`  | NULL                                                                                       | (rôle sans `EXECUTE`)                                                         | « appareil introuvable » (session inconnue, d'un autre compte, appareil révoqué ou détaché) ; « sauvegarde introuvable » (passkey inconnue, d'un autre compte, mal formée ou périmée) | « trop de remises de sauvegarde » : `key_backup_delivery` verrouillé (même pour une passkey inconnue)        | —                                                                                       |

### Transferts entre appareils par QR code (ADR 0047)

Migration `20261218090000`, ADR 0047. Six fonctions `SECURITY DEFINER` de `public`, `EXECUTE`
pour `service_role` seulement, appelées en RPC par les actions serveur avec `p_user_id` et
`p_session_id` tirés du JWT vérifié (N3). L'appareil est toujours **résolu à partir de la
session** (session existante du compte, non échue, appareil non révoqué), vérifié ou non selon le
rôle. La base ne fait rien de cryptographique : clés publiques et enveloppe sont opaques ; elle
impose qui (cible non vérifiée, source vérifiée, même compte), quoi (tailles exactes), combien
(compteurs) et quand (5 minutes, une jonction, un dépôt, une relève). La protection contre une
clé substituée en chemin (serveur compris) est le **code de confirmation à 6 chiffres** comparé
par l'utilisateur sur les deux écrans, calculé côté client.

1. `start_device_transfer(p_user_id, p_session_id, p_target_public_key)` `returns table
(transfer_id uuid, expires_at timestamptz)` : appareil **non vérifié** ; supprime les
   transferts précédents de cet appareil, puis compte `device_transfer`.
2. `join_device_transfer(p_user_id, p_session_id, p_transfer_id, p_target_public_key,
p_source_public_key)` `returns table (target_device_name text, target_device_platform
device_platform, target_device_created_at timestamptz, expires_at timestamptz)` : appareil
   **vérifié** ; la clé cible lue dans le QR code doit être celle enregistrée ; une seule
   jonction, même par la même source (la paire de clés éphémères est fixée à la première).
3. `poll_device_transfer(p_user_id, p_session_id, p_transfer_id)` `returns table
(source_public_key bytea, sealed boolean, delivered boolean, expires_at timestamptz)`,
   `STABLE` : cible ou source seulement ; jamais l'enveloppe. Pas de compteur en base (lecture
   seule) : le martèlement est borné par la limite par IP de l'action serveur.
4. `seal_device_transfer(p_user_id, p_session_id, p_transfer_id, p_envelope, p_user_key_id)`
   `returns void` : la source qui a rejoint ; `p_user_key_id` désigné par la source et vérifié
   **actif** (jeu actif `FOR SHARE` : une rotation concurrente attend) ; une seule fois.
5. `deliver_device_transfer(p_user_id, p_session_id, p_transfer_id)` `returns table (user_key_id
uuid, envelope bytea)` : la cible ; même ordre que `deliver_passkey_backup` (appareil, verrou
   `key_backup_delivery` avant toute recherche, transfert dont l'appareil **source** est toujours
   actif et vérifié (révoqué depuis le dépôt : « introuvable », non comptée ; relecture N4), jeu de
   clés toujours actif, comptage
   atomique) ; journal `device_transfer_delivered` ; l'enveloppe est **effacée** et
   `delivered_at` posé dans la même transaction (usage unique).
6. `cancel_device_transfer(p_user_id, p_session_id, p_transfer_id)` `returns boolean` : cible ou
   source ; **supprime** la ligne (rien à conserver : ni secret, ni trace ; l'autre appareil voit
   « introuvable », comme à l'expiration) ; vrai si une ligne a été supprimée, faux sinon (même
   réponse pour un transfert inconnu, d'un autre compte, expiré, relevé ou étranger).

Un transfert **expiré** n'est jamais lisible ni modifiable (`expires_at > now()` dans chaque
fonction), même avant la purge horaire (`private.purge_device_transfers`). Ordre des verrous,
identique partout : appareil appelant, transfert, compteur (pas d'interblocage ; une révocation
concurrente attend la fin de l'opération).

| Fonction                  | `22023` « paramètres invalides »             | `42501` « opération non autorisée »     | `P0002`                                                                                                                                                                                          | Autres                                                                                                                 |
| ------------------------- | -------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `start_device_transfer`   | NULL ; clé ≠ 32 octets                       | appareil déjà vérifié                   | « appareil introuvable »                                                                                                                                                                         | `23514` « trop de transferts d'appareil »                                                                              |
| `join_device_transfer`    | NULL ; clé ≠ 32 octets ; clés égales         | session sans appareil vérifié du compte | « transfert introuvable » : inconnu, autre compte, expiré, déjà rejoint, mauvaise clé cible, cible révoquée ou égale à l'appelant                                                                | `23514` « trop de transferts d'appareil »                                                                              |
| `poll_device_transfer`    | NULL                                         | (rôle sans `EXECUTE`)                   | « appareil introuvable » ; « transfert introuvable » (inconnu, autre compte, expiré, appelant ni cible ni source)                                                                                | —                                                                                                                      |
| `seal_device_transfer`    | NULL ; enveloppe ≠ 169 octets ou version ≠ 1 | session sans appareil vérifié du compte | « transfert introuvable » : inconnu, autre compte, expiré, pas rejoint par cet appareil, déjà déposé, cible révoquée                                                                             | `40001` « jeu de clés périmé »                                                                                         |
| `deliver_device_transfer` | NULL                                         | (rôle sans `EXECUTE`)                   | « appareil introuvable » ; « transfert introuvable » (inconnu, autre compte, expiré, appelant non cible, pas déposé, déjà relevé, source révoquée ou non vérifiée depuis le dépôt ; non comptée) | `23514` « trop de remises de sauvegarde » (avant toute recherche) ; `40001` jeu remplacé depuis le dépôt (non comptée) |
| `cancel_device_transfer`  | NULL                                         | (rôle sans `EXECUTE`)                   | « appareil introuvable »                                                                                                                                                                         | renvoie faux sans erreur pour tout transfert non annulable                                                             |

### Réactions sur les photos (ADR 0036)

Migration `20261212090000`, [ADR 0036](adr/0036-reactions-sur-les-photos.md), D3. Deux fonctions
`SECURITY DEFINER` de `public`, `VOLATILE`, `returns void`, `EXECUTE` pour `service_role`
seulement, appelées en RPC par les actions serveur avec `p_user_id` et `p_session_id` tirés du JWT
vérifié, après le compteur par IP `calendar_change` (une réaction est une écriture sur un item ;
aucun nouveau compteur). Sans journal (voir `public.item_reactions`).

- `set_item_reaction(p_user_id, p_session_id, p_item_id, p_revision, p_sealed_for_sender, p_sealed_for_author, p_author_signature)` :
  crée ou modifie la réaction de l'auteur. Ordre : paramètres, appareil vérifié, puis verrou
  **`FOR KEY SHARE`** de la ligne de l'auteur dans `calendar_recipients` et de l'item (un retrait
  concurrent du destinataire ou de son contact attend la fin de l'écriture, puis son trigger
  supprime la réaction : même raisonnement que N4 en 5b), puis
  `private.can_access_item(p_user_id, p_item_id)` et auteur ≠ expéditeur, puis verrou
  **`FOR UPDATE`** de la ligne existante et contrôle de la révision (1 sans ligne, sinon la
  révision actuelle plus 1, que la ligne soit une réaction ou une tombe ; comparée en `bigint`).
  Deux premières réactions simultanées : la seconde n'insère rien (`on conflict do nothing`) et
  reçoit `40001`.
- `delete_item_reaction(p_user_id, p_session_id, p_item_id, p_revision, p_author_signature)` :
  retire la réaction de l'auteur en posant une **tombe** (scellés NULL, révision `p_revision`,
  signature `p_author_signature`). Ordre : paramètres, appareil vérifié, verrou **`FOR UPDATE`** de
  la ligne de l'auteur ; aucune ligne ou déjà une tombe : rien, sans erreur (idempotente, aucun
  oracle : l'auteur n'interroge que sa propre ligne) ; sinon `p_revision` = actuelle + 1 exigée.
  Aucun contrôle d'accès à l'item, pour que l'auteur puisse retirer sa réaction même si la case
  s'est refermée ; ne touche jamais la ligne d'un autre compte ; aucune suppression physique.

| Fonction               | `22023` « paramètres invalides »                                              | `42501` « opération non autorisée »                                           | `P0002` « item introuvable »                                                                                                                                         | `40001` « données périmées »                                                                      |
| ---------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `set_item_reaction`    | NULL ; révision < 1 ; scellé de taille ≠ 2 096 octets ; signature ≠ 64 octets | session inconnue, d'un autre compte, expirée, appareil non vérifié ou révoqué | tout refus d'accès, sans distinction : item inconnu ou en attente, case encore fermée pour l'auteur, calendrier supprimé, auteur non destinataire, auteur expéditeur | révision qui n'est pas la suivante (rejouée, sautée, première réaction ≠ 1, écriture concurrente) |
| `delete_item_reaction` | NULL ; révision < 2 ; signature ≠ 64 octets                                   | mêmes cas                                                                     | —                                                                                                                                                                    | révision qui n'est pas la suivante d'une réaction (rejouée, sautée, écriture concurrente)         |

### Vues des cases (ADR 0038)

Migration `20261214090000`, [ADR 0038](adr/0038-cases-vues-et-pastilles.md). Sans journal (voir
`public.item_views`).

- `mark_items_seen(p_user_id uuid, p_session_id uuid, p_item_ids uuid[]) returns void` :
  `SECURITY DEFINER`, `VOLATILE`, `EXECUTE` pour `service_role` seulement (action serveur, RPC,
  `p_user_id` et `p_session_id` tirés du JWT vérifié ; limite de débit appliquée par l'action
  serveur : compteur `item_view` par compte, 600 par heure, voir `private.auth_attempts`). Ordre :
  paramètres, appareil vérifié, verrou **`FOR KEY SHARE`** des lignes du compte dans
  `calendar_recipients` des calendriers concernés (un retrait concurrent attend, puis
  son trigger supprime les vues), puis insertion (`ON CONFLICT DO NOTHING`) des seuls items pour
  lesquels `private.can_access_item(p_user_id, item)` est vrai et dont `p_user_id` n'est pas
  l'expéditeur. Les autres (inconnus, en attente, fermés, calendrier supprimé, non destinataire,
  expéditeur) sont **ignorés en silence** : même réponse quel que soit le nombre accepté (aucun
  oracle). Idempotente ; doublons du tableau absorbés.
- `received_unseen_calendars() returns table (calendar_id uuid)` : enveloppe `SECURITY INVOKER`,
  `STABLE`, `EXECUTE` pour `authenticated`, de `private.received_unseen_calendars()`
  (`SECURITY DEFINER`, `STABLE`, ajoutée à la liste blanche de
  `008`). Une ligne par calendrier non supprimé dont le compte de la requête est destinataire,
  appareil vérifié, ayant au moins un item prêt, ouvert pour lui (`private.can_access_item`) et
  sans ligne `item_views` pour lui ; expéditeur exclu ; aucune ligne sinon (ni pour un appareil
  non vérifié, ni pour une case fermée). Sert les pastilles par calendrier (PR 1 : liste de « Mes
  calendriers ») et, avec la PR 2 de l'ADR 0038, celle de l'onglet « Reçus » et l'actualisation
  en arrière-plan. **Performance** : préfiltre
  `reveal_local <= (now() at time zone 'UTC') + interval '1 day'` (condition nécessaire de
  l'ouverture : aucun décalage IANA n'atteint 24 h d'avance ; la décision reste
  `can_access_item`), plage sur `items_calendar_id_reveal_local_idx`, anti-jointure par la clé
  primaire de `item_views`, sous-requête `offset 0` pour évaluer `can_access_item` en dernier,
  `EXISTS` arrêté au premier item ouvert. Mesuré en local : 50 calendriers de 200 items
  (100 passés, 100 futurs) : environ 4 ms sans aucune vue, 6 ms quand 40 calendriers sur 50 sont
  entièrement vus.
- `received_status() returns table (unseen_calendar_ids uuid[], open_item_count integer,
ready_item_count integer, next_reveal_in_seconds integer)` (migration `20261215090000`,
  ADR 0038, D3) : enveloppe `SECURITY INVOKER`, `STABLE`, `EXECUTE` pour `authenticated` seulement, de
  `private.received_status()` (`SECURITY DEFINER`, `STABLE`, ajoutée à la liste blanche de `008`).
  État léger des calendriers **reçus**, lu toutes les 60 s par le client quand l'app est visible
  (pastille de l'onglet « Reçus », actualisation en arrière-plan). **Exactement une ligne** :
  `unseen_calendar_ids` = résultat de `private.received_unseen_calendars()` (appelée telle quelle),
  trié, `{}` et non NULL si aucun ; `open_item_count` = items reçus ouverts pour le compte ;
  `ready_item_count` = items prêts des calendriers reçus, ouverts ou non ;
  `next_reveal_in_seconds` = secondes (arrondi au supérieur, au moins 1) jusqu'à la prochaine
  ouverture d'un item reçu encore fermé (instant `reveal_local AT TIME ZONE` fuseau effectif,
  comparé à `now()`), NULL si aucune dans l'heure. Périmètre : calendriers non supprimés dont le
  compte est destinataire, items prêts dont il n'est pas l'expéditeur ; jamais ses propres
  calendriers. Hors garde (session sans appareil vérifié, sans session) : `('{}', 0, 0, NULL)`,
  sans erreur, indiscernable d'un compte sans calendrier reçu ; `anon` : refusé (`42501`). Ne
  lit ni les vues ni les réactions d'autrui ; n'apprend rien au destinataire qu'il ne voie déjà
  par `calendar_item_slots`. Les compteurs ne servent qu'à détecter un changement et le délai
  n'est qu'un **indice** de réveil : ils ne donnent accès à rien, l'accès et l'ouverture restent
  décidés par `private.can_access_item`. `open_item_count` appelle `private.can_access_item` pour
  chaque item reçu qui peut être ouvert (aucune copie de la règle, même pour un compteur) ; coût
  mesuré en local et accepté : environ 176 ms dans le pire cas alpha (50 calendriers reçus de
  200 items, 100 passés et 100 futurs, soit 5 050 appels), lecture faite en arrière-plan et sous
  Suspense. `next_reveal_in_seconds` n'est pas une décision d'accès (indice de réveil seulement) :
  calculé directement (instant dans le fuseau effectif), pour toute case prête, que la clé du
  destinataire existe ou non : filtrer sur sa clé lui dirait, avant l'ouverture, si l'expéditeur
  l'a déjà enveloppée pour lui (relecture de sécurité, N1).
  **Performance** : préfiltres `reveal_local <= now() UTC + 1 jour` (ouverture, dans un `CASE`,
  `can_access_item` jamais appelée pour une case future) et `reveal_local` entre
  `now() UTC - 1 jour` et `now() UTC + 1 jour + 1 heure` (réveil), conditions nécessaires
  (décalages IANA entre - 12 h et + 14 h). Forme
  PostgREST de `supabase.rpc('received_status')` : un tableau d'un objet
  `[{ unseen_calendar_ids, open_item_count, ready_item_count, next_reveal_in_seconds }]`
  (`next_reveal_in_seconds` peut valoir `null`, bien que le type généré dise `number`).

| Fonction          | `22023` « paramètres invalides »                                                                                  | `42501` « opération non autorisée »                                           | Autres                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------ |
| `mark_items_seen` | `p_user_id`, `p_session_id` ou tableau NULL ; tableau vide, de plus de 250 éléments, multidimensionnel, avec NULL | session inconnue, d'un autre compte, expirée, appareil non vérifié ou révoqué | aucun : items inaccessibles ignorés, sans erreur |

### Signaux de sécurité et alertes (étape 8c-1)

Migration `20261217090000`, [ADR 0040](adr/0040-alertes-comportements-anormaux.md). La route
interne `POST /api/internal/maintenance` (une fois par heure, client `service_role`) lit les
signaux après les purges, applique ses seuils (dans le code, pas en base) et réserve les
catégories à alerter avant d'envoyer un email sans contenu. La base ne fournit que des nombres.

- `read_security_signals() returns table (sign_in_failed_count integer, sign_in_throttled_count
integer, sign_in_locked_count integer, download_heavy_count integer, download_locked_count
integer, access_refused_count integer, delivered_bytes_24h bigint, max_account_delivered_bytes_24h
bigint)` : `SECURITY DEFINER`, `STABLE`, `EXECUTE` pour `service_role` seulement. **Exactement une
  ligne**. Les six premières colonnes portent sur la **dernière heure** (`now()`) ; les deux
  dernières (ADR 0051, migration `20261221203045`) sur les **24 h glissantes** du quota de volume
  (`private.download_volume_window_start()`, 24 à 25 h) :

| Colonne                           | Source                                                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign_in_failed_count`            | `audit.audit_log`, action `sign_in_failed`, `created_at > now() - 1 h`                                                                          |
| `sign_in_throttled_count`         | `audit.audit_log`, action `sign_in_throttled`, `created_at > now() - 1 h`                                                                       |
| `sign_in_locked_count`            | `private.auth_attempts`, action `sign_in` (identifiant ou IP), `locked_until > now()`                                                           |
| `download_heavy_count`            | `private.auth_attempts`, `item_download` par identifiant, `attempt_count >= 1000` (moitié du plafond de 2 000), `last_attempt_at > now() - 1 h` |
| `download_locked_count`           | `private.auth_attempts`, `item_download` (compte ou IP), `locked_until > now()`                                                                 |
| `access_refused_count`            | somme de `private.security_signal_counts`, `item_access_refused`, `bucket_start > now() - 1 h` (fenêtre réelle de 55 à 60 min)                  |
| `delivered_bytes_24h`             | **24 h glissantes** : somme de `private.download_volume_buckets.byte_count`, tous comptes, `bucket_start >= download_volume_window_start()`     |
| `max_account_delivered_bytes_24h` | **24 h glissantes** : plus grande somme par compte sur la même fenêtre (0 si aucune livraison) ; le compte n'est pas renvoyé                    |

Aucun identifiant ni empreinte ne sort. Un compte verrouillé a son `attempt_count` remis à 0 et
relève de `download_locked_count`. **Index** : le journal est lu par plage sur
`audit_log_created_at_idx` (une heure de journal), puis filtré sur l'action ; aucun index
`(action, created_at)` ajouté (il ne servirait que cette lecture horaire et coûterait à chaque
écriture du journal). `private.auth_attempts` est parcourue séquentiellement : elle ne garde que
les sujets actifs ou verrouillés depuis moins de 24 h (purge horaire), quelques millisecondes
pour une lecture par heure, moins qu'un index maintenu à chaque tentative.

- `claim_security_alerts(p_categories text[]) returns setof text` : `SECURITY DEFINER`,
  `VOLATILE`, `EXECUTE` pour `service_role` seulement. Pour chaque catégorie demandée (doublons
  absorbés) jamais réservée ou dont `last_sent_at <= now() - 6 h`, pose `last_sent_at = now()` et
  la renvoie ; les autres ne sont pas renvoyées. Résultat trié par nom (ordre du texte :
  `access_refused`, `downloads`, `egress`, `sign_in` ; `egress` depuis la migration
  `20261221203045`, ADR 0051). Atomique : `insert … on conflict do update … where …
returning` ; deux passages simultanés se sérialisent sur la ligne et le second ne renvoie rien.
  Forme PostgREST de `supabase.rpc('claim_security_alerts', { p_categories })` : un tableau de
  chaînes.

| Fonction                | `22023` « paramètres invalides »                                                                                    | `42501`               | Autres                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------- |
| `read_security_signals` | (aucun argument)                                                                                                    | (rôle sans `EXECUTE`) | toujours une ligne ; lecture seule           |
| `claim_security_alerts` | tableau NULL, vide, de plus de 4 éléments, multidimensionnel, avec un NULL ou une catégorie inconnue (casse exacte) | (rôle sans `EXECUTE`) | ensemble vide si rien n'est dû ; idempotente |

### Suppression du compte (ADR 0049)

Migration `20261221090000`, [ADR 0049](adr/0049-suppression-du-compte.md). Le site appelle
`supabase.rpc('delete_own_account')` avec le **client utilisateur** (jeton de l'utilisateur,
jamais `service_role`), après avoir fait ressaisir le mot de passe (et le code TOTP) et enregistré
une preuve de réauthentification pour la session (`record_session_reauthentication`).

- `delete_own_account() returns text` : `SECURITY DEFINER`, `VOLATILE`, `search_path = ''`,
  **aucun paramètre** (le compte et la session sont lus dans le JWT : aucune référence d'objet à
  falsifier), `EXECUTE` pour `authenticated` **seulement** (ni `anon`, ni `service_role`, ni
  `PUBLIC`). Première fonction `SECURITY DEFINER` de `public` exécutable par `authenticated`,
  tenue par la liste blanche du test `008`. Dans l'ordre :
  1. `auth.uid()` NULL : `42501` « opération non autorisée » ;
  2. verrou consultatif de transaction `hashtextextended('account_deletion:' || uid, 0)` :
     deux demandes simultanées du même compte se sérialisent ; la seconde refait les contrôles
     sur l'état validé (sa session n'existe plus : `42501`, aucun second événement). Pris avant
     les contrôles 3 et 4 pour cette raison (ADR 0049, D1) ;
  3. `private.current_session_is_active_device()` faux (session inconnue, échue, d'un autre
     compte, sans appareil, appareil non vérifié ou révoqué) : `42501`, même message ;
  4. `private.request_is_recently_authenticated()` faux (premier facteur de plus de 10 minutes
     par `amr` et sans preuve de réauthentification **de cette session**, ou `aal1` avec un
     facteur MFA vérifié) : renvoie `reauthentication_required`, **rien n'est changé** ;
  5. `record_audit_event('account_deleted', uid, uid)` ;
  6. effacement des lignes du compte dans les tables de GoTrue **sans clé étrangère** (adresse lue
     dans `auth.users`, ligne verrouillée, avant la suppression) :
     - `auth.audit_log_entries` (payload `json` : email dans `actor_username` et
       `traits.user_email`, IP dans `ip_address`) : `payload->>'actor_id'` ou
       `payload->'traits'->>'user_id'` égal au compte, ou `actor_username` ou
       `traits.user_email` égal à son adresse, sans casse. Pourquoi : ni la cascade ni l'API
       d'administration ne les effacent, et la politique de confidentialité promet qu'il ne reste
       que notre journal, sans email ;
     - `auth.flow_state` : `user_id` ou `linking_target_id` égal au compte ;
  7. `DELETE FROM auth.users` du compte ; nombre de lignes différent de 1 : `42501` et tout est
     annulé ; sinon renvoie `deleted`.

  `request_is_recently_authenticated` est `SECURITY INVOKER` sans `EXECUTE` pour les rôles de
  l'API : appelée depuis le corps `SECURITY DEFINER`, elle s'exécute avec les droits du
  propriétaire (`postgres`), comme depuis le trigger des appareils ; `auth.jwt()` lit toujours les
  claims de la requête.

  **Droits sur les tables de GoTrue** : en local (image Supabase, comme l'auto-hébergement),
  `postgres` a `SELECT` et `DELETE` sur `auth.users`, `auth.audit_log_entries` et
  `auth.flow_state` (droits de l'image, vérifiés par `054`, avec le contrat des colonnes utilisées).
  **Hypothèse** pour Supabase Cloud : mêmes droits ; à vérifier en lecture seule avant le
  déploiement (`has_table_privilege('postgres', …, 'delete')`). Un droit manquant ferait échouer
  la fonction en entier (`42501`, rien de supprimé), jamais en silence. Le parcours `DELETE` de
  `audit_log_entries` est séquentiel (aucun index sur le payload, table de GoTrue) : à surveiller
  si ce journal grossit (délai de 8 s de `authenticated`).

**Cascades** (une seule instruction, vérifiée par `054_account_deletion`) :

| Depuis            | Supprimé                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.users`      | `auth.sessions` (→ `mfa_amr_claims`, `refresh_tokens`, `private.device_challenges`, `private.session_reauthentications`), `auth.identities`, `auth.mfa_factors` (→ `private.mfa_enrollments` → `mfa_recovery_codes`), `private.mfa_totp_codes_used`, `public.profiles`                                                                                                                                                                                                    |
| `public.profiles` | `devices` (→ `device_transfers`), `user_keys` (→ `user_key_backups`, `user_key_passkey_backups`), `contacts` et `contact_invitations` **dans les deux sens**, `calendars` (→ `calendar_recipients`, `items` → `item_keys`, `item_reactions`, `item_views`), ses `item_keys`, `item_reactions` et `item_views` sur les items des autres, `private.push_subscriptions`, `notification_claims`, `contact_invitation_cooldowns` (deux sens), `contact_invitation_email_state` |
| `public.contacts` | ses lignes de destinataire dans les calendriers des autres (clé composite) ; le trigger `remove_item_keys` efface les clés, réactions et vues de **ce** destinataire seulement                                                                                                                                                                                                                                                                                            |

- **Gel des items** (`items.apply_rules`, `BEFORE DELETE`) : ne bloque pas, car
  `item_is_open_for_any_recipient` exige un calendrier non supprimé, et la cascade part de la
  suppression du calendrier (déjà visible) : les items livrés et gelés partent avec lui.
- **Appareils** (`devices.apply_rules`, `BEFORE UPDATE`) : l'action `ON DELETE SET NULL` de
  `devices_session_id_fkey` (sessions supprimées avant les appareils) est admise par la branche
  « session désignée qui n'existe plus » ; les appareils révoqués ont déjà `session_id` NULL.
- **Clés étrangères `NO ACTION`** (`user_keys_published_by_device_id_fkey`,
  `contacts_contact_id_verified_key_id_fkey`) : vérifiées en fin d'instruction, quand les lignes
  qui référencent sont elles-mêmes supprimées par la cascade.
- **Conservé** : `audit.audit_log` (notre journal, sans clé étrangère : `account_deleted` et les événements
  antérieurs, purgés à 1 an), `private.released_pseudos` (pseudo gelé 30 jours par le trigger
  `release_pseudo`), `private.auth_attempts` (empreintes à clé, purgées à 24 h). Les fichiers du
  bucket `item-media` des items disparus sont désignés par `list_orphan_media` et supprimés par la
  maintenance horaire (ADR 0049, D4).
- Données des **autres comptes** : intactes, hors leurs liens avec le compte supprimé (contacts,
  invitations et délais avec lui, sa ligne de destinataire et ses clés, réactions et vues dans
  leurs calendriers, et ce qu'ils avaient reçu de lui : clés, réactions et vues sur ses items).

| Résultat                    | Cas                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `deleted`                   | compte supprimé                                                                                                             |
| `reauthentication_required` | authentification trop ancienne, preuve d'une autre session, `aal1` avec MFA vérifiée ; aucun changement, aucun journal      |
| `42501`                     | pas de compte dans le JWT ; session sans appareil actif et vérifié du compte ; rôle sans `EXECUTE` (`anon`, `service_role`) |

## Conventions (vérifiées automatiquement)

Les règles ci-dessous sont contrôlées sur **toute** table ou fonction, présente ou future, des
schémas `public`, `private` et `audit` par `supabase/tests/000_schema_guards.test.sql`. Une
migration qui en oublie une fait échouer la CI.

| Règle                                                                                          | Source                 |
| ---------------------------------------------------------------------------------------------- | ---------------------- |
| RLS activée sur chaque table                                                                   | CLAUDE.md, règle 4     |
| `COMMENT ON` sur chaque table, vue et colonne                                                  | CLAUDE.md, « Données » |
| Clé primaire sur chaque table                                                                  | Specs, 8 bis           |
| Clé primaire `id` : `uuid` par défaut `private.uuid_generate_v7()`                             | CLAUDE.md, « Données » |
| Aucune colonne `timestamp without time zone`, sauf `reveal_local`                              | Specs, section 5       |
| Toute table ayant `updated_at` a le trigger `private.set_updated_at()`                         | Specs, 8 bis           |
| Toute fonction fixe son `search_path`                                                          | Durcissement Postgres  |
| Aucune fonction exécutable par `PUBLIC` ou `anon`                                              | Moindre privilège      |
| Aucun droit par défaut pour `anon`, `authenticated`, `service_role` sur les objets de `public` | Moindre privilège      |

Le même fichier vérifie aussi le **contrat avec GoTrue** (Supabase Auth), pour détecter une
évolution de ses tables à une mise à jour : colonnes `auth.sessions.id`, `user_id`, `not_after`, `aal` (type `auth.aal_level`, valeur `aal2`),
`auth.mfa_factors.id`, `user_id`, `created_at`, `factor_type` (type `auth.factor_type`, valeur
`totp`) et la valeur `verified` de son statut, la clé étrangère `mfa_enrollments.factor_id` en
`ON DELETE CASCADE`, `auth.mfa_amr_claims`
(`session_id`, `authentication_method`, `updated_at`, unique par session et méthode, supprimée avec
sa session), `auth.users.email_confirmed_at` et `created_at` (ancres de la fenêtre d'amorçage),
`auth.users.email` (`character varying(255)`), `is_sso_user`, `is_anonymous`, `deleted_at`, `banned_until` et
l'index unique `users_email_partial_key` (recherche d'un invité par email, 4a), clé étrangère `auth.refresh_tokens.session_id` en `ON DELETE CASCADE`, et `devices.session_id`
en `ON DELETE SET NULL`. `008_anon_access` tient la liste blanche des fonctions internes exécutables
par `authenticated`.

Autres conventions (relues par l'agent `data-architect`) :

- **Nommage** : tables au pluriel en `snake_case`, contraintes `<table>_<colonnes>_<type>`
  (`_pkey`, `_fkey`, `_key`, `_check`).
- **Dates** : `timestamptz` UTC, `created_at` et `updated_at` en `NOT NULL DEFAULT now()`.
- **Clés étrangères** : `ON DELETE` toujours explicite, index sur chaque clé étrangère.
- **Index** : chacun justifié en commentaire par la requête qu'il sert.
- **Statuts** : enums Postgres ; valeurs contraintes : domaines (`CHECK`).
- **Limites métier** (plafonds, fréquences) : erreur `23514` (`check_violation`).
- **Montants** (futur) : entiers en centimes avec code devise ISO 4217.

## Droits par défaut de Supabase (constat)

Même avec `auto_expose_new_tables = false`, l'image Supabase accorde sur les futures tables de
`public`, aux rôles `anon`, `authenticated` et `service_role`, les droits `REFERENCES`, `TRIGGER`,
`TRUNCATE` et `MAINTAIN`, ainsi que `UPDATE` sur les séquences. `TRUNCATE` n'est pas soumis à la
RLS : un utilisateur anonyme pourrait vider une table. La migration de base révoque ces droits.

## Délais d'exécution des rôles de l'API

Migration `20261216090000_api_role_timeouts`
([ADR 0039](adr/0039-anti-automatisation-lectures.md), D2, qui traite le constat N2 de la
relecture de la PR 2 de l'ADR 0038) : les délais des rôles incarnés par PostgREST sont fixés
dans le dépôt, et non plus seulement par l'image Supabase, pour que l'auto-hébergement
(Scaleway) ait les mêmes garde-fous.

| Rôle            | `statement_timeout`        | Source                                 |
| --------------- | -------------------------- | -------------------------------------- |
| `anon`          | `3s`                       | migration (valeur identique à l'image) |
| `authenticated` | `8s`                       | migration (valeur identique à l'image) |
| `authenticator` | `8s` (+ `lock_timeout` 8s) | image Supabase, non repris             |
| `service_role`  | aucun                      | image Supabase, non repris             |

- Une requête d'API qui dépasse le délai est annulée (`57014`). Requête légitime la plus lourde
  connue : `public.received_status()`, environ 180 ms (176 ms mesurées) dans le pire cas alpha.
- Pas d'`idle_in_transaction_session_timeout` : rôles `NOLOGIN`, transactions PostgREST ouvertes
  et fermées dans la même requête ; risque de couper un autre service qui incarne le rôle.
- Un délai borne le coût d'une requête, pas leur nombre : la limite de débit des lectures
  authentifiées reste une limite assumée (SECURITY.md), à lever au proxy (ADR 0039, D3).
- Retour arrière : réécrit les valeurs de l'image (un `RESET` laisserait les rôles sans délai).
  `pnpm db:check-rollbacks` ne compare pas les réglages de rôle (absents de l'export
  `pg_dump --schema-only`) ; les valeurs sont vérifiées par `051_api_role_timeouts`.

## Migrations et retours arrière

- Migrations : `supabase/migrations/<version>_<nom>.sql`, créées par `supabase migration new`.
- Retours arrière : `supabase/rollbacks/<même nom>.sql`, obligatoires.
- `pnpm db:check-rollbacks` vérifie que chaque retour arrière remet la base **exactement** dans
  l'état d'avant sa migration (comparaison `pg_dump --schema-only`).

| Version          | Nom                               | Contenu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261126131836` | `base_schemas`                    | Schémas `private` et `audit`, révocation des droits par défaut, UUID v7, trigger d'horodatage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `20261128214349` | `accounts_keys_devices_audit`     | `profiles`, `devices`, `user_keys`, `user_key_backups`, `audit.audit_log`, `private.auth_attempts`, `private.released_pseudos` (étape 3a)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `20261129135755` | `auth_server_wrappers`            | Enveloppes RPC `public` (service_role) des compteurs de tentatives et du journal, listes fermées (étape 3b)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `20261129163213` | `mfa_recovery_codes`              | `private.mfa_enrollments`, `private.mfa_recovery_codes`, `private.mfa_totp_codes_used`, cinq enveloppes MFA dont `claim_totp_code` (service_role), valeur `mfa_recovery_code_used`, `mfa_factor_enrolled` retiré de la liste fermée du journal (3b-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `20261129193216` | `device_challenges`               | `private.device_challenges`, `private.device_challenge_lifetime()`, enveloppes `issue_device_challenge` et `consume_device_challenge` (service_role), valeur `device_verification` de `private.auth_attempt_action` avec sa politique et ses couples dans la liste fermée des enveloppes, enveloppe `active_key_backup_exists` (service_role) (3c-1)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `20261129214500` | `signup_reset_keeps_proof_device` | `public.reset_abandoned_signup` redéfinie : l'appareil de la session qui a prouvé l'email n'est plus révoqué (sa session n'est plus supprimée) ; conditions, suppressions, journal et droits inchangés ; retour arrière à la définition d'origine (3c-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `20261130090000` | `session_reauthentication`        | `private.session_reauthentications`, enveloppe `record_session_reauthentication` (service_role, preuve vérifiée en base sur une session jetable, supprimée), `private.request_is_recently_authenticated` redéfinie (amr récent OU preuve de la session ; `aal2` si MFA inchangé) ; retour arrière à la définition d'origine (3d)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `20261130100000` | `contacts_invitations`            | `public.contact_invitations`, `public.contacts` (symétrie par clé étrangère réflexive), vue `public.contact_profiles`, politique `user_keys_select_contacts` et lecture de `user_keys` par colonne (sans `published_by_device_id`), `private.contact_invitation_cooldowns` (délais après refus et retrait), quatre fonctions `service_role` (envoi, acceptation, refus, retrait) et deux purges, valeurs `contact_*` des deux enums avec leurs règles ; retour arrière avec reconstruction des enums (4a)                                                                                                                                                                                                                                                                              |
| `20261130110000` | `contact_change_rate_limit`       | Valeur `contact_change` de `private.auth_attempt_action` (acceptation, refus, retrait d'un contact), règle par IP (200 par 24 h, 1 h doublé, plafond 24 h), couple `('contact_change', 'ip')` dans la liste fermée des enveloppes ; retour arrière avec reconstruction de l'enum, refusé s'il reste un compteur (4b)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `20261130120000` | `contact_verification`            | Colonnes `verified_key_id`, `verification_signature`, `verified_at` de `public.contacts` (trio, 64 octets, clé étrangère composite vers la nouvelle clé candidate `user_keys_user_id_id_key`, `ON DELETE NO ACTION`), trigger `apply_rules` des contacts, fonction `set_contact_verification` (service_role), valeur `contact_verified` ; compteur `contact_change` réutilisé ; retour arrière avec reconstruction de l'enum, refusé s'il reste un événement (4c)                                                                                                                                                                                                                                                                                                                      |
| `20261130130000` | `calendars_items`                 | `public.calendars`, `public.calendar_recipients` (destinataire = contact, clés étrangères composites), `public.items`, `public.item_keys` (révision par clé étrangère composite), enums et domaines du format v1, `can_access_item`, gel, RLS en lecture et `calendar_item_slots`, dix fonctions `service_role`, bucket privé `item-media`, huit événements du journal, compteurs `item_upload` (par compte) et `calendar_change` (par IP) ; retour arrière avec reconstruction des enums, refusé s'il reste un événement, un compteur ou un fichier (5b)                                                                                                                                                                                                                              |
| `20261201090000` | `item_delivery`                   | Étape MFA en base (`session_satisfies_mfa`), colonne `items.first_delivered_at` (gel définitif à la première livraison, posée une fois, illisible par les clients, sans effet sur `updated_at`), règle du gel étendue, trigger des items, fonction `authorize_item_delivery` (service_role), valeur `item_first_delivered`, compteur `item_download` (2000 par compte en base, 3000 par IP par la route web) ; retour arrière avec reconstruction des enums, refusé s'il reste un événement, un compteur ou une livraison (6)                                                                                                                                                                                                                                                          |
| `20261202090000` | `notifications`                   | Colonne `profiles.notify_by_email`, type `public.notification_channel`, table `private.notification_claims` (réservations par compte, jour local et canal, purgées après 7 jours), index `items_reveal_local_ready_idx`, fonctions `claim_due_notifications` et `set_notification_preferences` (service_role), compteur `notification_settings` (par IP) ; retour arrière avec reconstruction de l'enum, refusé s'il reste un compteur ou une réservation (7b-1)                                                                                                                                                                                                                                                                                                                       |
| `20261203090000` | `push_subscriptions`              | Domaine `private.push_endpoint` (liste fermée des services de push et bouclage des e2e), table `private.push_subscriptions` (au plus 10 par compte, adresse unique, cascade), fonctions `register_push_subscription`, `remove_push_subscription`, `forget_push_endpoint` et `push_endpoints_for` (service_role), `claim_due_notifications` remplacée (push exige un abonnement, signature inchangée), compteur `notification_settings` réutilisé ; retour arrière refusé s'il reste un abonnement (7b-2)                                                                                                                                                                                                                                                                               |
| `20261204090000` | `data_hygiene`                    | Valeur `media_upload` de `private.auth_attempt_action` (par compte, 800 par 24 h, verrou de 24 h) et couple ('media_upload', 'identifier') dans la liste fermée (comptage seulement), index partiels `calendars_deleted_at_idx` et `items_pending_updated_at_idx`, purges `private.purge_deleted_calendars` et `private.purge_abandoned_items`, `public.run_maintenance_purges` et `public.list_orphan_media` (service_role) ; retour arrière avec reconstruction de l'enum (8a)                                                                                                                                                                                                                                                                                                       |
| `20261205090000` | `email_hardening`                 | Valeur `security_email` de `private.auth_attempt_action` (par compte et type d'alerte, 5 par 24 h, verrou de 24 h) et couple ('security_email', 'identifier') dans la liste fermée (comptage seulement) ; `send_contact_invitation` sans compteur d'email (toujours NULL) ; table `private.contact_invitation_email_state` (reprise des compteurs `contact_invitation_email`) et `public.claim_due_invitation_emails` (service_role) ; `contact_invitation_email` retirée ; retour arrière avec reconstruction de l'enum (8b-1)                                                                                                                                                                                                                                                        |
| `20261206090000` | `recovery_email_proof`            | `private.session_has_recent_email_proof` (preuve `otp`/`magiclink` de moins de 10 min, interne) ; `reset_abandoned_signup` sans condition de fenêtre échue ; trigger `devices_apply_rules` : session prouvée par email sans limite des 24 h, plafond d'actifs à 25 ; commentaire de `devices` ; retour arrière aux définitions d'avant (8b-2, ADR 0024)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `20261208090000` | `items_per_day`                   | `private.max_items_per_day()` (5, interne) ; `create_item` refuse une 6e photo le même jour (`reveal_local::date`) du même calendrier, en attente compris, sous le verrou du calendrier (`23514` « trop de photos ce jour-là », plage indexée), signature inchangée ; commentaire de `items_calendar_id_reveal_local_idx` ; retour arrière aux définitions d'avant (ADR 0026, D4)                                                                                                                                                                                                                                                                                                                                                                                                      |
| `20261209090000` | `email_fallback_push`             | `claim_due_notifications` remplacée : l'email du jour de révélation n'est envoyé qu'aux comptes sans abonnement web push (secours), signature, droits et réservation par jour et par canal inchangés ; commentaire de `push_subscriptions_user_id_idx` ; retour arrière aux définitions d'avant (ADR 0030)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `20261210090000` | `passkey_backups`                 | Table `public.user_key_passkey_backups` (sauvegardes par passkey, au plus 5 par compte, clé étrangère composite vers `user_keys`, RLS sans politique ni droit), domaines `passkey_credential_id` et `passkey_backup_envelope`, fonctions `register_passkey_backup`, `remove_passkey_backup`, `list_passkey_backups` et `deliver_passkey_backup` (service_role), valeurs `passkey_backup_registered`, `passkey_backup_removed`, `passkey_backup_delivered` et `passkey_backup_change` (10 par 24 h par compte en base, 30 par IP) ; retour arrière avec reconstruction des enums, refusé s'il reste un événement, un compteur ou une sauvegarde (ADR 0032)                                                                                                                              |
| `20261211090000` | `passkey_remove_returns_found`    | `public.remove_passkey_backup` renvoie `boolean` (vrai si une sauvegarde a été supprimée par l'appel) au lieu de `void`, gardes, droits, comptage et journal inchangés (`DROP` puis `CREATE`) ; l'email d'alerte suit ce résultat (relecture de sécurité N1, ADR 0032, D5) ; retour arrière : version `void` à l'identique                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `20261212090000` | `item_reactions`                  | Domaine `public.sealed_item_reaction` (2 096 octets), table `public.item_reactions` (une ligne par item et par auteur, deux scellés ou une tombe signée au retrait, signature de l'auteur, révision + 1 par trigger, cascades vers `items` et `profiles`), RLS en lecture (auteur, expéditeur), fonctions `set_item_reaction` et `delete_item_reaction` (service_role), trigger `remove_item_keys` des destinataires étendu aux réactions, trigger `remove_reactions_on_replace` des items (réactions supprimées au remplacement de la photo) ; aucune valeur d'enum ; retour arrière refusé s'il reste une réaction ou une tombe (ADR 0036)                                                                                                                                           |
| `20261213090000` | `media_type_video`                | Valeur `video` de `public.media_type` et commentaire du type corrigé (chiffrement en un bloc, pas de `secretstream`) ; migration à part : une valeur ajoutée ne peut pas servir dans sa propre transaction ; retour arrière : type reconstruit (et `calendar_item_slots` recréées), refusé si un item est une vidéo (ADR 0037)                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `20261213091000` | `video_media_sizes`               | Domaine `media_envelope_size` jusqu'à 52 428 841, `private.item_media_sizes_are_valid` et contrainte `items_media_sizes_check` (photo et miniature 26 214 441), bucket `item-media` à 52 428 841, trigger `items_apply_rules` (type changeable au remplacement seulement), `create_item` (tailles selon le type), `replace_item_media` avec `p_media_type` (`DROP` puis `CREATE`) ; retour arrière refusé si un item est une vidéo (ADR 0037)                                                                                                                                                                                                                                                                                                                                          |
| `20261213092000` | `slots_media_type_when_open`      | `calendar_item_slots` (privée et publique) : `media_type` renvoyé seulement pour une case ouverte (`is_open`), NULL sinon, propriétaire compris (constat N4) ; commentaires de `items` et des deux fonctions ; `CREATE OR REPLACE`, signature inchangée ; retour arrière : corps et commentaires d'avant (ADR 0037)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `20261214090000` | `item_views`                      | Table `public.item_views` (une ligne par item et par spectateur, sans date, clé primaire composite, cascades vers `items` et `profiles`), RLS en lecture sur ses seules lignes (aucun accusé de lecture), fonction `mark_items_seen` (service_role, items inaccessibles ignorés en silence), `received_unseen_calendars` (privée et publique, authenticated), trigger `remove_item_keys` des destinataires étendu aux vues, trigger `remove_views_on_replace` des items, valeur `item_view` de `private.auth_attempt_action` (600 par heure par compte, compté par l'action serveur ; liste fermée) ; retour arrière avec reconstruction de l'enum, refusé s'il reste un compteur `item_view`, sans garde sur les vues (perdre une vue ne fait que réafficher une pastille) (ADR 0038) |
| `20261215090000` | `received_status`                 | `received_status` (privée `SECURITY DEFINER` et publique `SECURITY INVOKER`, `STABLE`, authenticated) : état des calendriers reçus en une ligne (calendriers à voir, items ouverts, items prêts, secondes avant la prochaine ouverture dans l'heure) pour la pastille de l'onglet « Reçus » et l'actualisation en arrière-plan ; retour arrière sans garde (deux fonctions de lecture) (ADR 0038, D3)                                                                                                                                                                                                                                                                                                                                                                                  |
| `20261216090000` | `api_role_timeouts`               | `statement_timeout` des rôles de l'API fixé dans le dépôt : `anon` 3s, `authenticated` 8s (valeurs identiques à l'image Supabase, parité auto-hébergement), `notify pgrst, 'reload config'` ; `authenticator` et `service_role` non touchés, pas d'`idle_in_transaction_session_timeout` ; retour arrière qui réécrit les valeurs de l'image (pas de `RESET`) (ADR 0038, N2)                                                                                                                                                                                                                                                                                                                                                                                                           |
| `20261217090000` | `security_signals`                | Enum `private.security_signal` et table `private.security_signal_counts` (compteurs anonymes par tranche de 5 minutes, clé naturelle, purgés après 7 jours), `private.count_security_signal` ; `authorize_item_delivery` compte chaque refus d'accès (corps de 20261201090000 inchangé par ailleurs) ; `private.purge_security_signal_counts` et colonne `security_signal_counts` de `run_maintenance_purges` (`DROP` puis `CREATE`) ; `read_security_signals` et `claim_security_alerts` (service_role), enum `private.security_alert_category` et table `private.security_alert_state` (au plus un email par catégorie toutes les 6 h) ; retour arrière sans garde (compteurs et état perdus) (8c-1, ADR 0040)                                                                       |
| `20261218090000` | `device_transfers`                | Table `public.device_transfers` (transferts des clés entre appareils par QR code, ADR 0047 : clés publiques éphémères, enveloppe effacée à la relève, 5 minutes, clés étrangères composites, RLS sans politique ni droit), clé candidate `devices_user_id_id_key`, six fonctions `service_role` (`start`, `join`, `poll`, `seal`, `deliver`, `cancel_device_transfer`), valeurs `device_transfer_delivered` de `audit.audit_action` et `device_transfer` de `private.auth_attempt_action` (10 par heure et par compte, 30 par heure et par IP), relève comptée sur `key_backup_delivery`, `private.purge_device_transfers` et colonne `device_transfers` de `run_maintenance_purges`                                                                                                   |
| `20261219090000` | `device_transfer_poll_counter`    | Valeur `device_transfer_poll` de `private.auth_attempt_action` (interrogations et annulations d'un transfert entre appareils : 600 par heure et par IP, verrou de 15 min doublé, plafond 1 h ; règle par compte déclarée, non atteinte), couple `('device_transfer_poll', 'ip')` de la liste fermée en comptage seulement, commentaires de `poll_device_transfer` et `cancel_device_transfer` ; retour arrière avec reconstruction de l'enum, refusé s'il reste un compteur `device_transfer_poll` (ADR 0047, PR B)                                                                                                                                                                                                                                                                    |
| `20261221090000` | `account_deletion`                | Valeur `account_deleted` de `audit.audit_action` ; fonction `public.delete_own_account()` (`SECURITY DEFINER`, `EXECUTE` pour `authenticated` seulement : appareil vérifié, authentification récente, verrou par compte, journal, effacement des lignes du compte dans `auth.audit_log_entries` et `auth.flow_state`, puis `DELETE` de `auth.users` et cascades), aucune table ni politique modifiée ; retour arrière avec reconstruction de l'enum, refusé s'il reste un événement `account_deleted` (ADR 0049)                                                                                                                                                                                                                                                                       |
| `20261221100000` | `session_lifetime`                | Lot B ASVS (7.1.1, 7.3.1, 7.3.2), ADR 0050 : constantes `session_max_lifetime` (2 160 h), `session_inactivity_timeout` (720 h), `session_purge_margin` (2 h), critère unique `session_expires_at` ; `current_session_is_active_device` et `session_has_verified_device` refusent une session de plus de 90 jours ou sans renouvellement depuis 30 jours (corps inchangé par ailleurs, droits inchangés : politique RLS concernée) ; `private.purge_expired_sessions` (1 000 par appel, marge de 2 h) et colonne `expired_sessions` de `run_maintenance_purges` (`DROP` puis `CREATE`, purge isolée : NULL en cas d'échec) ; retour arrière sans garde (sessions purgées perdues)                                                                                                       |

## Contraintes du format cryptographique

Décidées à l'étape 2 ([ADR 0007](adr/0007-format-cryptographique-v1.md)), intégrées à la création
des tables (étape 3a pour les sauvegardes, **étape 5b** pour les items, par des domaines). Elles
s'écartent du tableau de la section 6 des specs :

| Table              | Colonne                        | Rôle                                                                                                |
| ------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `items`            | `revision`                     | Entier ≥ 1, incrémenté à chaque remplacement ; signé et lié au chiffré                              |
| `items`            | `photo_hash`, `thumbnail_hash` | Empreintes BLAKE2b-256 (32 octets) des fichiers chiffrés, signées                                   |
| `item_keys`        | `wrapped_key`                  | Clé de contenu enveloppée pour ce destinataire (80 octets)                                          |
| `item_keys`        | `signature`                    | Signature Ed25519 de l'expéditeur **pour ce destinataire** (64 octets) ; remplace `items.signature` |
| `user_key_backups` | `kdf_params`                   | Paramètres Argon2id et sel de la sauvegarde (étape 3a, table séparée de `user_keys`)                |

La RLS de `item_keys` limite ainsi chaque destinataire à sa propre ligne (`item_keys_select_own`,
5b) : la vérification de la signature n'a besoin d'aucune autre ligne. Elle exige aussi
`private.current_session_is_active_device()` (B1).

Contraintes traduites en domaines (5b, voir « Types et domaines ») ou en `CHECK`, pour que la
base refuse ce que `@lueur/crypto` refuserait de toute façon :

| Colonne                                                                  | Contrainte imposée par le format v1                                                                                                                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items.revision` (fait, 5b)                                              | Entier de 1 à 4 294 967 295 (encodé sur 4 octets dans le message signé) ; en base `integer` ≥ 1 (jusqu'à 2 147 483 647, largement suffisant)                                                                            |
| `items.photo_hash`, `thumbnail_hash` (fait, 5b)                          | `bytea` de 32 octets exactement                                                                                                                                                                                         |
| `items.reveal_local` (fait, 5b)                                          | Signé sous la forme canonique `AAAA-MM-JJTHH:MM:SS` (seconde entière, sans fuseau ni fraction) : la colonne doit refuser les fractions de seconde, et le client doit reconstruire exactement cette chaîne pour vérifier |
| `item_keys.wrapped_key` (fait, 5b)                                       | `bytea` de 80 octets exactement                                                                                                                                                                                         |
| `item_keys.signature` (fait, 5b)                                         | `bytea` de 64 octets exactement                                                                                                                                                                                         |
| `user_key_backups.encrypted_private_key_backup` (fait, 3a)               | `bytea` de 169 octets exactement (version, nonce de 24 octets, 128 octets de clés, étiquette de 16 octets)                                                                                                              |
| `user_key_passkey_backups.envelope` (fait, ADR 0032)                     | `bytea` de 169 octets exactement, premier octet = 1 (`PASSKEY_BACKUP_ENVELOPE_BYTES`)                                                                                                                                   |
| `user_key_passkey_backups.credential_id` (fait, ADR 0032)                | Base64url de 22 à 1364 caractères (`CREDENTIAL_ID_PATTERN`), lié à l'enveloppe par les données associées                                                                                                                |
| `user_key_backups.kdf_params` (fait, 3a)                                 | Algorithme `argon2id13`, passes de 3 à 10, mémoire de 64 à 256 Mio, sel de 16 octets                                                                                                                                    |
| `item_reactions.sealed_for_sender`, `sealed_for_author` (fait, ADR 0036) | `bytea` de 2 096 octets exactement (`SEALED_ITEM_REACTION_BYTES`) : contenu rempli à 2 048 octets fixes, la longueur du mot ne fuit pas ; tous deux NULL pour une tombe                                                 |
| `item_reactions.revision` (fait, ADR 0036)                               | Entier de 1 à 4 294 967 295 signé sur 4 octets ; en base `integer` ≥ 1, + 1 exactement à chaque modification, tombe comprise                                                                                            |
| `items.media_type` (fait, 5b ; `video` : ADR 0037)                       | `photo` ou `video` (valeur signée) ; taille du contenu en clair : 25 Mio pour une photo et toute miniature, 50 Mio pour une vidéo (`items_media_sizes_check`)                                                           |

Les identifiants (`item_id`, `calendar_id`, `sender_id`, `recipient_id`, `user_id`) entrent dans
les données signées et authentifiées sous leur forme canonique (UUID en minuscules, avec tirets),
qui est celle que renvoie Postgres.

## Évolutions anticipées

Préparées dès la V1 (specs, section 8 ter), sans créer les tables futures :
`profiles.account_type` (3a), `items.audience_type` (enum `direct`), `items.media_type` (enum
`photo`), `calendars.visibility` (enum `private`), créés en 5b avec une seule valeur chacun : les
valeurs futures s'ajouteront par `ALTER TYPE ... ADD VALUE`, et ne pas les déclarer évite qu'une
ligne les utilise avant que leurs règles existent. L'accès centralisé par
`private.can_access_item` (5b), qui lit le fuseau effectif par `private.effective_timezone`,
intégrera abonnement actif ou achat. Des expéditeurs multiples (calendrier collectif) relâcheront
la clé étrangère composite `items_calendar_id_sender_id_fkey` par une migration additive. Aucun
montant n'est stocké en V1 (futur : entiers en centimes et code devise ISO 4217).
