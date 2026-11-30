-- =============================================================================
-- Migration 20261202090000_notifications
--
-- But (étape 7b-1, ADR 0020, D2 et D4) : DÉCISION EN BASE des notifications du
-- jour de révélation, une fois par destinataire et par jour local, et
-- préférence par compte.
--   1. Limites : opération notification_settings de
--      private.auth_attempt_action (par IP, comptée par l'action serveur des
--      réglages : 50 par 24 h), avec ses règles et le couple
--      ('notification_settings', 'ip') dans la liste fermée des enveloppes ;
--   2. colonne public.profiles.notify_by_email (vrai par défaut), lisible par
--      son titulaire (droit SELECT existant), jamais écrite directement ;
--   3. type public.notification_channel (email, push : push sert à 7b-2) ;
--   4. table private.notification_claims : les envois RÉSERVÉS (compte, jour
--      local, canal), effacés après 7 jours ; aucun droit pour les rôles de
--      l'API ;
--   5. index partiel public.items_reveal_local_ready_idx : les items prêts
--      autour de la date du jour (seul accès de la planification aux items) ;
--   6. public.claim_due_notifications (service_role) : qui notifier
--      maintenant, avec réservation dans la même transaction ;
--   7. public.set_notification_preferences (service_role) : écriture de la
--      préférence depuis une session liée à un appareil vérifié.
--
-- Pourquoi la décision est en base (et non dans la route web) : elle repose
-- sur private.can_access_item (LA règle d'ouverture, heure du serveur, fuseau
-- effectif) et sur une réservation qui doit être atomique avec elle ; la route
-- POST /api/internal/notifications/dispatch (ADR 0020, D1) ne fait qu'envoyer
-- les emails des comptes renvoyés.
--
-- Pourquoi réserver avant d'envoyer (« au plus une fois », ADR 0020, D2) : une
-- panne SMTP fait perdre une notification, un envoi répété serait du
-- harcèlement.
--
-- Nouvelle valeur d'enum : Postgres ne sait pas la retirer ; le retour arrière
-- reconstruit private.auth_attempt_action à l'identique et REFUSE de
-- s'exécuter s'il existe un compteur notification_settings (un verrouillage
-- peut-être actif ne doit pas être levé en silence) ou s'il reste une
-- réservation d'envoi (elle empêche un second email le même jour ; la
-- supprimer en silence pourrait en faire envoyer un). La valeur ajoutée n'est
-- utilisée que dans private.auth_attempt_policy, créée sans analyse du corps
-- (comme en 5b et 6).
--
-- Retour arrière : supabase/rollbacks/20261202090000_notifications.sql
-- Tests : supabase/tests/037_notifications.test.sql (pgTAP), et complément
-- dans 022 (listes fermées).
-- ADR : docs/adr/0020-notifications-email.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Limites de débit
-- -----------------------------------------------------------------------------

alter type private.auth_attempt_action add value 'notification_settings';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web), réglages des notifications '
  '(notification_settings, par IP, compté par l''action serveur).';

-- Règles de la nouvelle opération (les autres lignes sont inchangées) :
--   - notification_settings, par IP : 50 écritures par 24 h, verrou d'1 h
--     doublé à chaque récidive, plafond 24 h (comme contact_change et
--     calendar_change). Pourquoi 50 : un réglage se change quelques fois dans
--     une vie ; la marge couvre un foyer derrière une même IP et les essais
--     d'un utilisateur hésitant ; au-delà, c'est un martèlement de l'API.
--     Pourquoi 1 h doublé (et non 24 h d'emblée) : aucune ressource rare n'est
--     protégée (pas de budget journalier à faire respecter, contrairement à
--     item_download), et une IP partagée ne doit pas être bloquée une journée ;
--   - notification_settings, par compte : règle déclarée (invariant du test
--     007 : private.record_auth_attempt lit la règle en `into strict`),
--     jamais atteinte (hors liste fermée, aucun compteur par compte en base).
--     Pourquoi aucun compteur par compte : l'écriture ne touche que la propre
--     ligne du compte, ne coûte rien, et n'est visible de personne d'autre.
set local check_function_bodies = off;

create or replace function private.auth_attempt_policy(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  out max_attempts integer,
  out window_length interval,
  out base_lockout interval,
  out max_lockout interval
)
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
  from (
    values
      ('sign_in'::private.auth_attempt_action, 'identifier'::private.auth_attempt_subject,
        5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('sign_in', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('mfa_verify', 'identifier', 5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('mfa_verify', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('sign_up', 'identifier', 3, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('sign_up', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('password_reset', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('password_reset', 'ip', 10, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('pseudo_change', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('pseudo_change', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('device_verification', 'identifier', 10, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('device_verification', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('contact_invitation', 'identifier', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation', 'ip', 50, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation_email', 'identifier', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation_email', 'ip', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_change', 'identifier', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('contact_change', 'ip', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_upload', 'identifier', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_upload', 'ip', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('calendar_change', 'identifier', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_download', 'identifier', 2000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_download', 'ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('notification_settings', 'identifier', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('notification_settings', 'ip', 50, interval '24 hours', interval '1 hour', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('notification_settings', 'ip') en lecture et
-- comptage (action serveur des réglages), jamais en effacement ; le couple par
-- compte n'y figure pas (aucun compteur par compte pour cette opération).
create or replace function private.server_auth_attempt_is_allowed(
  p_action text,
  p_subject_kind text,
  p_for_clear boolean
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from (
      values
        -- Lecture et comptage (p_for_clear = false).
        ('sign_in', 'identifier', false),
        ('sign_in', 'ip', false),
        ('sign_up', 'identifier', false),
        ('sign_up', 'ip', false),
        ('password_reset', 'identifier', false),
        ('password_reset', 'ip', false),
        ('magic_link', 'identifier', false),
        ('magic_link', 'ip', false),
        ('mfa_verify', 'identifier', false),
        ('mfa_verify', 'ip', false),
        ('device_verification', 'identifier', false),
        ('device_verification', 'ip', false),
        -- Compteur par compte tenu en base (set_pseudo, deliver_key_backup,
        -- send_contact_invitation) : seule l'IP est confiée à l'action serveur.
        ('pseudo_change', 'ip', false),
        ('key_backup_delivery', 'ip', false),
        ('contact_invitation', 'ip', false),
        -- Acceptation, refus et retrait d'un contact (4b) : par IP seulement.
        ('contact_change', 'ip', false),
        -- Écritures des calendriers et des items (5b) : par IP seulement ;
        -- item_upload (par compte) est tenu en base.
        ('calendar_change', 'ip', false),
        -- Téléchargements (étape 6) : par IP seulement ; item_download par
        -- compte est tenu en base (public.authorize_item_delivery).
        ('item_download', 'ip', false),
        -- Réglages des notifications (7b-1) : par IP seulement.
        ('notification_settings', 'ip', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download ni notification_settings.
        ('sign_in', 'identifier', true),
        ('mfa_verify', 'identifier', true),
        ('password_reset', 'identifier', true),
        ('magic_link', 'identifier', true),
        ('device_verification', 'identifier', true)
    ) as l (action, subject_kind, for_clear)
    where l.action = p_action
      and l.subject_kind = p_subject_kind
      and l.for_clear = p_for_clear
  );
$$;

comment on function private.server_auth_attempt_is_allowed(text, text, boolean) is
  'Liste fermée des compteurs accessibles aux enveloppes public.*auth_attempt* (actions serveur) : '
  'vrai si le couple (opération, nature du sujet) est permis pour la lecture et le comptage '
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change, item_download et '
  'notification_settings par IP seulement) ou pour l''effacement (p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Préférence par compte : public.profiles.notify_by_email (ADR 0020, D4)
-- -----------------------------------------------------------------------------

-- Vrai par défaut : la notification est la raison d'être d'un calendrier
-- offert (ADR 0020, D4) ; elle se coupe dans « Réglages > Notifications ».
-- Dépend du compte seul (3NF) : une colonne du profil, pas une table de
-- préférences (une seule préférence en 7b-1 ; 7b-2 portera les abonnements
-- push, qui sont par appareil, dans leur propre table).
-- Ajout NOT NULL avec un défaut constant : aucune réécriture de la table
-- (valeur par défaut « rapide » depuis Postgres 11).
-- Droits : le SELECT par table de authenticated (migration 20261128214349)
-- couvre la nouvelle colonne, lue par son seul titulaire (RLS
-- profiles_select_own) ; les contacts ne lisent que user_id et pseudo
-- (private.visible_contact_profiles). Les droits d'écriture sont par colonne
-- (INSERT (user_id, timezone), UPDATE (timezone_pending)) : la colonne n'en
-- reçoit aucun, seule public.set_notification_preferences l'écrit.
alter table public.profiles
  add column notify_by_email boolean not null default true;

comment on column public.profiles.notify_by_email is
  'Email du jour de révélation activé (ADR 0020, D4) : vrai par défaut. Lisible par le seul titulaire du '
  'compte ; écrit uniquement par public.set_notification_preferences (service_role, session liée à un appareil '
  'vérifié), jamais par le client directement (aucun droit d''écriture sur la colonne). Lu par '
  'public.claim_due_notifications pour le canal email.';

-- -----------------------------------------------------------------------------
-- 3. Canal de notification
-- -----------------------------------------------------------------------------

-- push dès maintenant (7b-2, web push) : une valeur d'enum ne se retire pas,
-- et l'ajouter plus tard imposerait un ALTER TYPE ... ADD VALUE hors
-- transaction utilisable (« unsafe use of new value ») et un retour arrière
-- par reconstruction du type ; créé complet, le type reste simple.
create type public.notification_channel as enum ('email', 'push');

comment on type public.notification_channel is
  'Canal d''une notification du jour de révélation (ADR 0020) : email (7b-1, texte fixe sans lien) ou push '
  '(7b-2, web push, sans contenu ni aperçu). Chaque canal a sa propre réservation par jour local.';

-- -----------------------------------------------------------------------------
-- 4. Envois réservés : private.notification_claims
-- -----------------------------------------------------------------------------

-- Une ligne = « ce compte a été (ou va être) notifié ce jour local sur ce
-- canal ». Clé primaire (recipient_id, local_date, channel) : c'est elle qui
-- garantit au plus un envoi par jour et par canal, même avec deux appels
-- concurrents (le second attendrait la validation du premier, puis
-- `on conflict do nothing` ne renverrait rien).
-- Pourquoi dans private (et non public sans droit) : la table n'a aucun
-- lecteur client prévu, ni maintenant ni en 7b-2 ; hors de public, elle n'est
-- même pas décrite par l'API (PostgREST n'expose que public), et une erreur de
-- GRANT future ne l'ouvrirait pas. Précédents : private.contact_invitation_cooldowns,
-- private.mfa_totp_codes_used, private.auth_attempts.
-- Minimisation (ADR 0020, D2) : ni calendrier, ni item, ni nombre de cases, ni
-- heure d'envoi effective. La base n'apprend rien de plus que ce qu'elle sait
-- déjà (une case s'est ouverte pour ce compte ce jour-là) ; effacée après
-- 7 jours (public.claim_due_notifications).
-- Pourquoi local_date et pas seulement created_at : « aujourd'hui » est le jour
-- local du destinataire, qui ne se déduit pas de created_at sans le fuseau
-- effectif DE L'INSTANT de la réservation (le fuseau peut changer ensuite).
-- Pas d'updated_at : une réservation n'est jamais modifiée (insérée, puis
-- effacée par la purge) ; aucune fonction ne fait d'UPDATE.
-- Clé étrangère vers public.profiles (comme les autres tables du compte) :
-- la suppression du compte (auth.users → profiles en cascade) efface ses
-- réservations.
create table private.notification_claims (
  recipient_id uuid not null,
  local_date date not null,
  channel public.notification_channel not null,
  created_at timestamptz not null default now(),
  constraint notification_claims_pkey primary key (recipient_id, local_date, channel),
  constraint notification_claims_recipient_id_fkey foreign key (recipient_id)
    references public.profiles (user_id) on delete cascade,
  -- Même plage que public.reveal_local_timestamp (2020-01-01 inclus à
  -- 2101-01-01 exclu) : un jour local hors de cette plage ne peut porter
  -- aucune case, donc aucune notification.
  constraint notification_claims_local_date_check check (
    local_date >= date '2020-01-01' and local_date < date '2101-01-01'
  )
);

comment on table private.notification_claims is
  'Notifications du jour de révélation réservées (étape 7b-1, ADR 0020, D2) : au plus une par compte, par jour '
  'local (fuseau effectif du compte au moment de la réservation) et par canal, quel que soit le nombre de cases '
  'ou de calendriers. Écrite et purgée (après 7 jours) par public.claim_due_notifications seulement ; aucune '
  'donnée sur le calendrier ni l''item. Jamais exposée : aucun droit pour anon, authenticated ni service_role.';
comment on column private.notification_claims.recipient_id is
  'Compte notifié (public.profiles.user_id), ON DELETE CASCADE.';
comment on column private.notification_claims.local_date is
  'Jour local du compte (date de now() dans son fuseau effectif, private.effective_timezone) pour lequel la '
  'notification est réservée.';
comment on column private.notification_claims.channel is
  'Canal de la notification (public.notification_channel) ; chaque canal est réservé indépendamment.';
comment on column private.notification_claims.created_at is
  'Date de la réservation (UTC, heure du serveur) ; sert la purge après 7 jours.';
comment on constraint notification_claims_pkey on private.notification_claims is
  'Au plus une notification par compte, par jour local et par canal (y compris entre appels concurrents).';
comment on constraint notification_claims_local_date_check on private.notification_claims is
  'Jour local dans la plage des dates de révélation (2020-01-01 inclus à 2101-01-01 exclu).';

-- Requêtes servies par la clé primaire (recipient_id, local_date, channel) :
-- « déjà réservé ce jour sur ce canal ? » et l'insertion (`on conflict`) de
-- public.claim_due_notifications, et la clé étrangère recipient_id (cascade,
-- par le préfixe). Index ci-dessous : la purge par ancienneté
-- (`delete ... where created_at < now() - interval '7 days'`, à chaque appel).
create index notification_claims_created_at_idx on private.notification_claims (created_at);

comment on index private.notification_claims_created_at_idx is
  'Purge des réservations de plus de 7 jours (public.claim_due_notifications).';

alter table private.notification_claims enable row level security;
revoke all on table private.notification_claims from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Index des items prêts par date de révélation
-- -----------------------------------------------------------------------------

-- Requête servie : public.claim_due_notifications, `where i.status = 'ready'
-- and i.reveal_local >= $1 and i.reveal_local < $2` (fenêtre d'environ
-- 3 jours et demi autour de la date UTC, voir la fonction), toutes les
-- 10 minutes, sur TOUS les calendriers. L'index existant
-- items_calendar_id_reveal_local_idx commence par calendar_id : il ne sert
-- qu'une date d'UN calendrier, et parcourir tous les calendriers reviendrait à
-- lire toute la table. Partiel sur status = 'ready' : un item en attente n'est
-- jamais ouvert (can_access_item), il n'a rien à faire dans l'index.
create index items_reveal_local_ready_idx on public.items (reveal_local) where status = 'ready';

comment on index public.items_reveal_local_ready_idx is
  'Items prêts par date de révélation, tous calendriers confondus : planification des notifications du jour '
  '(public.claim_due_notifications).';

-- -----------------------------------------------------------------------------
-- 6. Qui notifier : public.claim_due_notifications (ADR 0020, D2)
-- -----------------------------------------------------------------------------

-- Appelée par la route interne POST /api/internal/notifications/dispatch
-- (ADR 0020, D1) avec le client service_role, toutes les 10 minutes. Renvoie
-- les comptes à notifier MAINTENANT sur p_channel et les réserve dans la même
-- transaction ; la route envoie alors un email à texte fixe à chacun.
--
-- Un compte est dû si, à now() (heure du serveur, début de la transaction,
-- comme can_access_item), il est destinataire ACTUEL d'un calendrier non
-- supprimé dont au moins un item prêt, avec sa clé, est DÉJÀ OUVERT pour lui
-- (private.can_access_item, LA règle d'accès) ET porte une date de révélation
-- dont le jour est AUJOURD'HUI dans son fuseau effectif
-- (private.effective_timezone : un changement de fuseau en attente n'a pas
-- encore d'effet). L'expéditeur n'est jamais notifié de ses propres cases (il
-- n'est pas destinataire de son calendrier : CHECK de calendar_recipients).
-- Plus, selon le canal :
--   - email : notify_by_email vrai, adresse confirmée (auth.users) ;
--   - push : aucune condition de plus en 7b-1 (7b-2 ajoutera l'abonnement et
--     sa préférence en remplaçant la fonction, signature inchangée).
-- Et pour les deux : compte ni supprimé (deleted_at) ni banni (banned_until
-- futur), et aucune réservation ce jour local sur ce canal.
--
-- Fuseaux extrêmes : au même instant, deux comptes peuvent être à deux jours
-- locaux différents (UTC+14 et UTC−12 : 26 h d'écart). Le jour local est donc
-- calculé PAR COMPTE, et la réservation porte ce jour local (et non la date
-- UTC).
--
-- Efficacité : seuls les items prêts dont la date de révélation tombe dans une
-- fenêtre bornée autour de la date UTC sont lus, par l'index
-- items_reveal_local_ready_idx. Fenêtre : [minuit UTC du jour − 2 jours,
-- maintenant UTC + 1 jour[. Pourquoi elle contient toutes les cases utiles :
-- les décalages en vigueur vont de UTC−12 à UTC+14 ; une case « ouverte
-- aujourd'hui » a une date locale égale au jour local, donc au plus 12 h avant
-- le jour UTC (≥ minuit UTC − 1 jour), et une heure murale au plus égale à
-- l'heure locale actuelle (≤ maintenant UTC + 14 h, + 1 h d'heure d'été). Les
-- marges (un jour de plus de chaque côté) couvrent tout décalage historique
-- ou futur raisonnable ; la fenêtre ne sert qu'à filtrer, la décision exacte
-- reste la date locale et can_access_item.
--
-- Concurrence : verrou consultatif de TRANSACTION par canal
-- (pg_try_advisory_xact_lock) : un second appel simultané sur le même canal ne
-- renvoie RIEN (il n'attend pas : l'appel suivant, 10 minutes plus tard,
-- reprendra). Pourquoi en plus de la clé primaire : sans le verrou, le second
-- appel attendrait sur les lignes non validées du premier, puis les
-- ignorerait (`on conflict do nothing`) ; le verrou évite cette attente et le
-- double calcul. Pourquoi par canal : email et push sont indépendants. Clé du
-- verrou : hashtextextended('lueur.claim_due_notifications:' || canal), dans
-- l'espace des verrous consultatifs à une clé (comme private.lock_pseudos et
-- private.lock_contact_pair) ; une collision ne ferait que renvoyer une liste
-- vide une fois.
--
-- Ordre : par recipient_id, au plus p_limit lignes (1 à 500, 22023 sinon) ;
-- les comptes non servis le seront à l'appel suivant (ils ne sont pas
-- réservés). Au passage, les réservations de plus de 7 jours sont effacées
-- (avant le calcul, dans la même transaction et sous le même verrou).
--
-- Limite connue : une case qui s'ouvre dans les 10 dernières minutes d'un jour
-- local peut ne jamais être notifiée (l'appel suivant tombe le lendemain, où
-- elle est « ouverte hier ») ; c'est le choix de l'ADR 0020 (un message par
-- jour local, au plus une fois).
--
-- SECURITY DEFINER : lit profiles, calendars, calendar_recipients, items et
-- auth.users au-delà de la RLS, et écrit private.notification_claims, sur
-- lesquels service_role n'a aucun droit d'écriture. VOLATILE : écrit.
-- Renvoie l'adresse email (seule donnée nominative) au serveur seulement : la
-- route ne la journalise jamais et ne renvoie que des compteurs (ADR 0020, D1).
create function public.claim_due_notifications(
  p_channel public.notification_channel,
  p_limit integer
)
returns table (recipient_id uuid, email text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_utc_now timestamp;
begin
  if p_channel is null or p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Second appel simultané sur ce canal : rien (sans attendre).
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.claim_due_notifications:' || p_channel::text, 0)
  ) then
    return;
  end if;

  -- Purge des réservations de plus de 7 jours (index created_at).
  delete from private.notification_claims as n
  where n.created_at < now() - interval '7 days';

  v_utc_now := now() at time zone 'UTC';

  return query
  with candidates as (
    select distinct r.recipient_id as candidate_id, d.local_date
    from public.items as i
    join public.calendars as c on c.id = i.calendar_id
    join public.calendar_recipients as r on r.calendar_id = i.calendar_id
    join public.profiles as p on p.user_id = r.recipient_id
    cross join lateral (
      select (now() at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))::date
        as local_date
    ) as d
    where i.status = 'ready'
      -- Fenêtre de l'index items_reveal_local_ready_idx (voir plus haut).
      and i.reveal_local >= pg_catalog.date_trunc('day', v_utc_now) - interval '2 days'
      and i.reveal_local < v_utc_now + interval '1 day'
      and c.deleted_at is null
      -- Case du jour local du destinataire.
      and i.reveal_local >= d.local_date
      and i.reveal_local < d.local_date + 1
      and (p_channel <> 'email' or p.notify_by_email)
      -- Déjà ouverte pour lui : LA règle d'accès (clé, destinataire actuel,
      -- item prêt, calendrier actif, instant atteint dans son fuseau effectif).
      and private.can_access_item(r.recipient_id, i.id)
  ),
  eligible as materialized (
    select x.candidate_id, x.local_date, u.email
    from candidates as x
    join auth.users as u on u.id = x.candidate_id
    where u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and (p_channel <> 'email' or (u.email is not null and u.email_confirmed_at is not null))
      and not exists (
        select 1 from private.notification_claims as n
        where n.recipient_id = x.candidate_id
          and n.local_date = x.local_date
          and n.channel = p_channel
      )
    order by x.candidate_id
    limit p_limit
  ),
  claimed as (
    insert into private.notification_claims as n (recipient_id, local_date, channel)
    select e.candidate_id, e.local_date, p_channel
    from eligible as e
    on conflict on constraint notification_claims_pkey do nothing
    returning n.recipient_id as claimed_id
  )
  select e.candidate_id,
         case when p_channel = 'email' then e.email::text end
  from claimed as k
  join eligible as e on e.candidate_id = k.claimed_id
  order by e.candidate_id;
end;
$$;

comment on function public.claim_due_notifications(public.notification_channel, integer) is
  'Réserve et renvoie les comptes à notifier maintenant sur p_channel (route interne de planification, '
  'service_role seulement, RPC PostgREST ; ADR 0020, D2) : destinataires actuels d''un calendrier non supprimé '
  'ayant au moins un item prêt, avec leur clé, déjà ouvert selon private.can_access_item (heure du serveur) et '
  'dont la date de révélation est AUJOURD''HUI dans leur fuseau effectif ; compte non supprimé ni banni ; pour '
  'email, notify_by_email vrai et adresse confirmée ; aucune réservation ce jour local sur ce canal. Insère les '
  'réservations (private.notification_claims) dans la même transaction et renvoie (recipient_id, email ; email '
  'NULL pour push), au plus p_limit lignes par recipient_id croissant. Un appel simultané sur le même canal ne '
  'renvoie rien (verrou consultatif de transaction). Efface au passage les réservations de plus de 7 jours. '
  '22023 pour un argument NULL ou p_limit hors de 1 à 500.';

revoke all on function public.claim_due_notifications(public.notification_channel, integer)
  from public, anon, authenticated;
grant execute on function public.claim_due_notifications(public.notification_channel, integer) to service_role;

comment on function private.can_access_item(uuid, uuid) is
  'Seule règle d''accès au contenu d''un item (specs 5 et 8 ter, ADR 0015) : vrai si l''item est ready, son '
  'calendrier non supprimé, et p_user_id est l''expéditeur, ou un destinataire actuel du calendrier qui possède '
  'sa clé et pour qui now() (heure du serveur) atteint l''instant reveal_local AT TIME ZONE son fuseau effectif '
  '(private.effective_timezone ; heure répétée : seconde occurrence). SECURITY DEFINER, STABLE. Aucun EXECUTE pour '
  'les clients (oracle sur le fuseau d''autrui) : la RLS passe par private.current_user_can_access_item, '
  'l''Edge Function de révélation par public.authorize_item_delivery (service_role, étape 6), la planification '
  'des notifications par public.claim_due_notifications (service_role, étape 7b-1).';

-- -----------------------------------------------------------------------------
-- 7. Préférence : public.set_notification_preferences (ADR 0020, D4)
-- -----------------------------------------------------------------------------

-- Appelée par l'action serveur « Réglages > Notifications » (Zod, session,
-- MFA, compteur notification_settings par IP, comme les autres réglages) avec
-- le client service_role. p_user_id et p_session_id viennent du JWT vérifié.
-- Contrôles en base, comme les écritures des calendriers (5b) : paramètres
-- (22023), puis session liée à un appareil actif et vérifié du compte
-- (private.session_has_verified_device, 42501). Pas de compteur par compte
-- (voir la règle notification_settings) ni d'événement de journal : la
-- préférence ne touche que la propre ligne du compte, sans effet de sécurité
-- (aucun contenu dans l'email, ADR 0020, D3).
-- Idempotente : la ligne n'est écrite que si la valeur change (updated_at ne
-- bouge pas pour un réglage identique). Le trigger apply_timezone_rules
-- s'exécute comme pour toute modification du profil (il intègre un
-- changement de fuseau échu, sans rien journaliser).
create function public.set_notification_preferences(
  p_user_id uuid,
  p_session_id uuid,
  p_notify_by_email boolean
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_session_id is null or p_notify_by_email is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  update public.profiles as p
  set notify_by_email = p_notify_by_email
  where p.user_id = p_user_id
    and p.notify_by_email is distinct from p_notify_by_email;
end;
$$;

comment on function public.set_notification_preferences(uuid, uuid, boolean) is
  'Active ou coupe l''email du jour de révélation (profiles.notify_by_email) du compte p_user_id (action serveur, '
  'service_role seulement, RPC PostgREST ; ADR 0020, D4), depuis la session p_session_id (appareil actif et '
  'vérifié exigé : 42501). Idempotente (aucune écriture si la valeur ne change pas). 22023 pour un argument NULL. '
  'Sans compteur par compte ni journal ; le compteur notification_settings par IP est tenu par l''action serveur.';

revoke all on function public.set_notification_preferences(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_notification_preferences(uuid, uuid, boolean) to service_role;

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts, '
  'des calendriers et des items, et par public.set_notification_preferences (aucun EXECUTE).';
