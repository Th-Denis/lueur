-- =============================================================================
-- Migration 20261205090000_email_hardening
--
-- But (étape 8b-1, ADR 0023, D1 et D2) : DURCISSEMENT DES EMAILS.
--   1. D1 : opération security_email de private.auth_attempt_action, le
--      plafond commun des alertes de sécurité envoyées par le serveur web,
--      PAR COMPTE ET PAR TYPE D'ALERTE (sujet : empreinte à clé de
--      « {compte}:{type} », calculée par le serveur) : 5 par 24 h, verrou de
--      24 h. Couple ('security_email', 'identifier') dans la liste fermée des
--      enveloppes, en comptage seulement (jamais effacé, jamais par IP) ;
--   2. D2 : l'email d'invitation n'est plus attribué à l'envoi de
--      l'invitation, il est DIFFÉRÉ ET REGROUPÉ par le planificateur des
--      notifications (toutes les 10 minutes) :
--      - public.send_contact_invitation ne consomme plus
--        contact_invitation_email et ne désigne plus aucun compte (signature
--        et type de retour inchangés : la valeur renvoyée est toujours NULL) ;
--      - table private.contact_invitation_email_state : un état par invité
--        (dernier email d'invitation, invitations qu'il couvre), sans aucun
--        droit pour les rôles de l'API ;
--      - public.claim_due_invitation_emails (service_role) : qui prévenir
--        maintenant, avec réservation dans la même transaction, AVANT
--        l'envoi (au plus une fois, comme public.claim_due_notifications) ;
--      - contact_invitation_email : valeur d'enum et règles laissées en base,
--        signalées comme retirées (plus aucune fonction ne la consomme).
--
-- Pourquoi la décision est en base : la visibilité d'une invitation
-- (invitant invitable, non expirée) et l'adresse confirmée de l'invité
-- (auth.users) ne sont lisibles qu'en base, et la réservation doit être
-- atomique avec la décision. La route du planificateur ne fait qu'envoyer.
--
-- Passage de l'ancien régime au nouveau : les compteurs contact_invitation_email
-- encore présents (emails attribués il y a moins de 24 h environ, avant la
-- purge horaire) sont repris comme états (section 3), pour qu'un invité qui
-- vient d'être prévenu ne le soit pas une seconde fois au premier passage du
-- planificateur. Un invité dont le compteur a déjà été purgé et qui a encore
-- une invitation en attente reçoit un email au premier passage (une fois,
-- au plus un par 24 h ensuite) : c'est l'effet voulu pour les invitations
-- restées sans email sous l'ancien régime, et un email de plus pour celles
-- qui en avaient eu un (bêta : quelques comptes).
--
-- Nouvelle valeur d'enum : Postgres ne sait pas la retirer ; le retour arrière
-- reconstruit private.auth_attempt_action à l'identique (16 valeurs) et
-- REFUSE de s'exécuter s'il existe un compteur security_email (un
-- verrouillage peut-être actif ne doit pas être levé en silence). La valeur
-- ajoutée n'est utilisée que dans private.auth_attempt_policy, créée sans
-- analyse du corps (comme en 5b, 6, 7b-1 et 8a).
--
-- Retour arrière : supabase/rollbacks/20261205090000_email_hardening.sql
-- Tests : supabase/tests/040_email_hardening.test.sql (pgTAP), et compléments
-- dans 022 (listes fermées), 028 et 029 (envoi sans compte désigné).
-- ADR : docs/adr/0023-emails-plafond-et-invitations-differees.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Limites de débit : security_email (D1)
-- -----------------------------------------------------------------------------

alter type private.auth_attempt_action add value 'security_email';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP), contact_invitation_email '
  '(RETIRÉE depuis 8b-1, ADR 0023 : plus consommée, l''email d''invitation est réservé par '
  'public.claim_due_invitation_emails ; valeur et règles gardées, une valeur d''enum ne se retire pas), '
  'acceptation, refus et retrait d''un contact, et enregistrement de la vérification de ses clés '
  '(contact_change, par IP), items créés ou remplacés (item_upload, par compte, tenu en base), écritures des '
  'calendriers et des items (calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, '
  'par compte, tenu en base par public.authorize_item_delivery, et par IP, compté par la route web), réglages '
  'des notifications, enregistrement et suppression d''un abonnement web push compris (notification_settings, '
  'par IP, compté par l''action serveur), fichiers chiffrés déposés (media_upload, par compte, compté par la '
  'route de dépôt avant l''écriture), alertes de sécurité envoyées par email (security_email, par compte et '
  'par type d''alerte, compté par le serveur avant l''envoi).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements et les fichiers déposés, ou couple compte et type '
  'd''alerte pour les alertes de sécurité) ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées ;
-- contact_invitation_email reste déclarée, voir l'en-tête) :
--   - security_email, par compte et par type d'alerte : 5 emails par 24 h,
--     puis verrou de 24 h (ADR 0023, D1). Pourquoi 5 : au plus 5 remises de
--     la sauvegarde par 24 h (key_backup_delivery), quelques déconnexions
--     d'appareils ; au-delà, c'est une rafale déclenchée par un tiers qui a
--     le mot de passe. Pourquoi un verrou de 24 h d'emblée (et non 1 h
--     doublé) : le compteur fait respecter un BUDGET journalier d'emails ;
--     un verrou d'1 h laisserait reprendre 5 emails par heure. Le journal de
--     sécurité garde chaque événement, plafond atteint ou non ;
--   - security_email, par IP : règle déclarée aux mêmes valeurs (invariant du
--     test 007 : private.record_auth_attempt lit la règle en `into strict`),
--     jamais atteinte (hors liste fermée) : le plafond protège le titulaire
--     d'un compte, il ne dépend pas de l'IP de qui déclenche l'alerte.
-- Pourquoi compté par le serveur (public.consume_auth_attempt) et non en
-- base : les alertes partent de la couche application du serveur web
-- (sendSecurityAlert), après des opérations dont plusieurs ne passent par
-- aucune fonction de la base (déconnexion générale, facteur MFA retiré par
-- Supabase Auth). Le sujet est l'empreinte à clé calculée par le serveur,
-- jamais une donnée du client.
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
      -- Retirée (8b-1, ADR 0023, D2) : plus consommée, gardée pour
      -- l'invariant du test 007 et le retour arrière.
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
      ('notification_settings', 'ip', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('media_upload', 'identifier', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('media_upload', 'ip', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'ip', 5, interval '24 hours', interval '24 hours', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('security_email', 'identifier') en lecture et
-- comptage (serveur, avant chaque alerte), jamais en effacement : un email
-- envoyé ne rend pas de budget. Le couple par IP n'y figure pas (le plafond
-- ne dépend pas de l'IP). Une action serveur boguée pourrait gonfler ce
-- compteur (pas l'effacer) : elle ne ferait que taire les alertes d'un type
-- pour un compte pendant 24 h, ce que le journal de sécurité compense.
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
        -- Fichiers déposés (8a) : par compte seulement, compté par la route
        -- de dépôt (aucune fonction de la base ne fait le dépôt).
        ('media_upload', 'identifier', false),
        -- Alertes de sécurité (8b-1) : par compte et par type d'alerte
        -- seulement, compté par le serveur avant l'envoi.
        ('security_email', 'identifier', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload ni security_email.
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
  'notification_settings par IP seulement ; media_upload et security_email par compte seulement) ou pour '
  'l''effacement (p_for_clear = true ; device_verification par compte compris ; jamais media_upload ni '
  'security_email). Jamais contact_invitation_email (retirée) ni item_upload. Faux pour toute valeur inconnue '
  'ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. État des emails d'invitation : private.contact_invitation_email_state (D2)
-- -----------------------------------------------------------------------------

-- Une ligne = « cet invité a reçu (ou va recevoir) un email d'invitation à
-- last_email_at, qui couvre ses invitations créées jusqu'à notified_through ».
-- Une ligne par invité au plus (clé primaire invitee_id) : l'état ne garde
-- que le DERNIER email (ADR 0023, D2 : « la réservation par compte suffit »).
--
-- Pourquoi notified_through en plus de last_email_at (précision de l'ADR, qui
-- ne parle que de la date du dernier email) : comparer created_at des
-- invitations à last_email_at perdrait une invitation en cours d'écriture.
-- created_at vaut now() de la transaction d'envoi, c'est-à-dire son DÉBUT ;
-- si cette transaction est validée APRÈS la réservation (elle n'était pas
-- visible), son invitation a un created_at antérieur à last_email_at et ne
-- déclencherait jamais d'email. notified_through est la plus récente date de
-- création des invitations VUES par la réservation : une invitation invisible
-- à ce moment-là (non validée) est plus récente que toutes celles qui l'ont
-- été, sauf validation croisée de deux invitations du même invité au même
-- instant, où l'email réservé couvre de toute façon « de nouvelles
-- invitations » (texte fixe, sans nombre).
--
-- Pourquoi dans private (et non public sans droit) : aucun lecteur client ;
-- hors de public, la table n'est même pas décrite par l'API. Précédent :
-- private.notification_claims (même rôle pour les notifications du jour).
-- Minimisation : ni invitant, ni invitation, ni nombre ; la base sait déjà
-- qu'une invitation a été envoyée (contact_invitations, journal). Purgée
-- quand plus aucune invitation couverte ne peut être visible (section 4).
-- Pas d'updated_at : la seule modification est la réservation d'un nouvel
-- email, qui pose last_email_at = now() ; une colonne updated_at la
-- répéterait (même choix que contact_invitations.responded_at et
-- device_challenges.consumed_at). Aucune fonction n'écrit la ligne
-- autrement.
-- Clé étrangère vers public.profiles en cascade (comme les invitations) : la
-- suppression du compte efface son état.
create table private.contact_invitation_email_state (
  invitee_id uuid not null,
  last_email_at timestamptz not null default now(),
  notified_through timestamptz not null,
  created_at timestamptz not null default now(),
  constraint contact_invitation_email_state_pkey primary key (invitee_id),
  constraint contact_invitation_email_state_invitee_id_fkey foreign key (invitee_id)
    references public.profiles (user_id) on delete cascade,
  -- La ligne naît avec son premier email : created_at est la date du premier
  -- email, last_email_at celle du dernier.
  constraint contact_invitation_email_state_last_email_at_check check (last_email_at >= created_at)
);

comment on table private.contact_invitation_email_state is
  'Emails d''invitation réservés (étape 8b-1, ADR 0023, D2) : au plus une ligne par invité, celle de son DERNIER '
  'email d''invitation (date, et date de création de la plus récente invitation qu''il couvre). Écrite et purgée '
  'par public.claim_due_invitation_emails seulement ; aucune donnée sur l''invitant ni l''invitation. Jamais '
  'exposée : aucun droit pour anon, authenticated ni service_role.';
comment on column private.contact_invitation_email_state.invitee_id is
  'Compte invité prévenu (public.profiles.user_id), ON DELETE CASCADE.';
comment on column private.contact_invitation_email_state.last_email_at is
  'Date (UTC, heure du serveur) de la réservation du dernier email d''invitation : aucun autre email avant '
  'last_email_at + 24 h.';
comment on column private.contact_invitation_email_state.notified_through is
  'Date de création (contact_invitations.created_at) de la plus récente invitation vue et couverte par le '
  'dernier email : seule une invitation créée APRÈS cette date en déclenche un nouveau.';
comment on column private.contact_invitation_email_state.created_at is
  'Date (UTC) du premier email d''invitation réservé pour cet invité (création de la ligne).';
comment on constraint contact_invitation_email_state_pkey on private.contact_invitation_email_state is
  'Au plus un état par invité (y compris entre réservations concurrentes).';
comment on constraint contact_invitation_email_state_last_email_at_check on private.contact_invitation_email_state is
  'Le dernier email n''est pas antérieur au premier.';

-- Requêtes servies par la clé primaire (invitee_id) : la jointure « dernier
-- email de cet invité » et l'insertion (`on conflict`) de
-- public.claim_due_invitation_emails, et la clé étrangère invitee_id
-- (cascade). Index ci-dessous : la purge par ancienneté de
-- public.claim_due_invitation_emails (`where notified_through <= now() - 30
-- jours and last_email_at <= now() - 30 jours`, à chaque appel) ; sans lui,
-- chaque passage (toutes les 10 minutes) lirait toute la table.
create index contact_invitation_email_state_notified_through_idx
  on private.contact_invitation_email_state (notified_through);

comment on index private.contact_invitation_email_state_notified_through_idx is
  'Purge des états dont plus aucune invitation couverte ne peut être visible (public.claim_due_invitation_emails).';

alter table private.contact_invitation_email_state enable row level security;
revoke all on table private.contact_invitation_email_state from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Reprise de l'ancien régime (compteurs contact_invitation_email)
-- -----------------------------------------------------------------------------

-- Un compteur contact_invitation_email encore présent dit « un email a été
-- attribué à cet invité à last_attempt_at » (règle 1 par 24 h : chaque
-- attribution compte une tentative et verrouille ; un refus ne touche pas
-- last_attempt_at). Il devient un état : dernier email à last_attempt_at,
-- couvrant les invitations créées jusque-là. Les invitations créées ensuite
-- (restées sans email sous l'ancien régime) en déclencheront un, 24 h après
-- le précédent. Sujet : SHA-256 de l'identifiant du compte
-- (private.consume_account_attempt), retrouvé par le profil. Les compteurs
-- ne sont pas effacés : ils s'oublient et se purgent d'eux-mêmes, et le
-- retour arrière peut en avoir besoin.
insert into private.contact_invitation_email_state (invitee_id, last_email_at, notified_through, created_at)
select p.user_id, a.last_attempt_at, a.last_attempt_at, a.last_attempt_at
from private.auth_attempts as a
join public.profiles as p on a.subject_hash = pg_catalog.sha256(pg_catalog.uuid_send(p.user_id))
where a.action = 'contact_invitation_email'
  and a.subject_kind = 'identifier';

-- -----------------------------------------------------------------------------
-- 4. Envoi d'une invitation : public.send_contact_invitation (D2)
-- -----------------------------------------------------------------------------

-- Même fonction qu'en 4a (signature, type de retour, contrôles, cas
-- silencieux, compteur de l'invitant, verrou de la paire, journal), SAUF la
-- fin : l'invitation créée ne consomme plus contact_invitation_email et la
-- fonction renvoie NULL dans TOUS les cas. L'email est désormais réservé par
-- public.claim_due_invitation_emails (planificateur).
-- Pourquoi garder `returns uuid` (toujours NULL) plutôt que `returns void` :
-- changer le type de retour imposerait de supprimer puis recréer la fonction
-- (droits, commentaire) et casserait le client en place pendant le
-- déploiement ; un serveur web encore à l'ancienne version reçoit NULL et
-- n'envoie rien, ce qui est exactement le comportement voulu. La valeur
-- renvoyée ne distingue plus aucun cas (anti-énumération renforcée : même
-- le serveur ne sait plus si une invitation a été créée).
create or replace function public.send_contact_invitation(
  p_inviter_id uuid,
  p_session_id uuid,
  p_invitee_email text default null,
  p_invitee_pseudo text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_inviter_pseudo text;
  v_invitee_pseudo public.pseudo;
  v_invitee_id uuid;
  v_reciprocal_id uuid;
  v_invitation_id uuid;
begin
  if p_inviter_id is null
    or p_session_id is null
    or (p_invitee_email is null) = (p_invitee_pseudo is null) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Email déjà normalisé par l'action serveur : minuscules, sans espace ni
  -- caractère de contrôle, une seule arobase, 254 caractères au plus (RFC
  -- 5321). Aucune normalisation ici : une entrée non normalisée est refusée.
  if p_invitee_email is not null and not (
    pg_catalog.char_length(p_invitee_email) between 3 and 254
    and p_invitee_email = pg_catalog.lower(p_invitee_email)
    and p_invitee_email !~ '[[:space:][:cntrl:]]'
    and p_invitee_email ~ '^[^@]+@[^@]+$'
  ) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Pseudo : validé par le domaine (une seule règle), erreur relevée en 22023
  -- au message neutre plutôt qu'en 23514 avec le nom du domaine.
  if p_invitee_pseudo is not null then
    begin
      v_invitee_pseudo := p_invitee_pseudo::public.pseudo;
    exception
      when check_violation then
        raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
    end;
  end if;

  select p.pseudo into v_inviter_pseudo
  from public.profiles as p
  where p.user_id = p_inviter_id
  for key share;

  -- N1 : un invitant non invitable (banni, supprimé en douceur…) est refusé
  -- comme une session sans appareil vérifié : même erreur, avant tout
  -- comptage et toute résolution de la cible.
  if v_inviter_pseudo is null
    or not private.session_has_verified_device(p_inviter_id, p_session_id)
    or not private.account_is_invitable(p_inviter_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  if not private.consume_account_attempt('contact_invitation', p_inviter_id) then
    raise exception 'trop d''invitations' using errcode = 'check_violation';
  end if;

  if v_invitee_pseudo is not null then
    select p.user_id into v_invitee_id
    from public.profiles as p
    where p.pseudo = v_invitee_pseudo
      and private.account_is_invitable(p.user_id)
    for key share;
  else
    -- users_email_partial_key (GoTrue) : unique sur email hors SSO (le
    -- filtre is_sso_user permet l'usage de l'index ; la règle complète est
    -- private.account_is_invitable, commune aux deux voies).
    select p.user_id into v_invitee_id
    from auth.users as u
    join public.profiles as p on p.user_id = u.id
    where u.email = p_invitee_email
      and u.is_sso_user = false
      and private.account_is_invitable(u.id)
    for key share of p;
  end if;

  if v_invitee_id is null or v_invitee_id = p_inviter_id then
    return null;
  end if;

  perform private.lock_contact_pair(p_inviter_id, v_invitee_id);

  delete from public.contact_invitations as i
  where i.status = 'pending'
    and i.expires_at <= now()
    and ((i.inviter_id = p_inviter_id and i.invitee_id = v_invitee_id)
      or (i.inviter_id = v_invitee_id and i.invitee_id = p_inviter_id));

  -- Déjà contacts, ou invitation déjà en attente dans ce sens : rien.
  if exists (
    select 1 from public.contacts as c
    where c.owner_id = p_inviter_id and c.contact_id = v_invitee_id
  ) or exists (
    select 1 from public.contact_invitations as i
    where i.inviter_id = p_inviter_id
      and i.invitee_id = v_invitee_id
      and i.status = 'pending'
  ) then
    return null;
  end if;

  -- Invitation réciproque, examinée AVANT le délai de réinvitation : si la
  -- cible avait refusé (ou retiré) l'invitant puis l'a elle-même invité, elle
  -- a changé d'avis. Voie pseudo : acceptation. Voie email : silencieux (B1,
  -- pas d'oracle email → compte), l'invitation de la cible reste en attente.
  select i.id into v_reciprocal_id
  from public.contact_invitations as i
  where i.inviter_id = v_invitee_id
    and i.invitee_id = p_inviter_id
    and i.status = 'pending'
  for update;

  if v_reciprocal_id is not null then
    if v_invitee_pseudo is null then
      return null;
    end if;
    update public.contact_invitations as i set status = 'accepted' where i.id = v_reciprocal_id;
    perform private.create_contact_pair(p_inviter_id, v_invitee_id);
    perform private.record_audit_event('contact_invitation_accepted', p_inviter_id, v_reciprocal_id);
    return null;
  end if;

  -- Délai de réinvitation en cours (refus ou retrait par la cible) : rien.
  if exists (
    select 1 from private.contact_invitation_cooldowns as k
    where k.inviter_id = p_inviter_id
      and k.invitee_id = v_invitee_id
      and k.started_at > now() - private.contact_invitation_cooldown()
  ) then
    return null;
  end if;

  insert into public.contact_invitations (inviter_id, invitee_id)
  values (p_inviter_id, v_invitee_id)
  returning id into v_invitation_id;
  perform private.record_audit_event('contact_invitation_sent', p_inviter_id, v_invitation_id);

  -- ADR 0023, D2 : plus aucun email attribué ici ; l'invité est prévenu par
  -- le planificateur (public.claim_due_invitation_emails), regroupé, au plus
  -- un email par 24 h.
  return null;
end;
$$;

comment on function public.send_contact_invitation(uuid, uuid, text, text) is
  'Envoie une invitation de contact (action serveur, service_role seulement, RPC PostgREST) du compte '
  'p_inviter_id, depuis la session p_session_id (appareil vérifié, pseudo choisi et invitant invitable '
  'exigés : 42501 générique), au compte désigné par exactement un de p_invitee_email (email normalisé, confirmé) ou '
  'p_invitee_pseudo. Renvoie TOUJOURS NULL depuis 8b-1 (ADR 0023, D2 : type gardé pour la compatibilité) : '
  'invitation créée comme cas silencieux (compte inconnu, sans profil ou non invitable, soi-même, déjà contact, '
  'invitation en attente, délai de réinvitation de 30 jours après un refus ou un retrait par la cible, '
  'invitation réciproque : acceptée par la voie pseudo, laissée en attente par la voie email). Ne consomme '
  'aucun compteur d''email : l''invité est prévenu par public.claim_due_invitation_emails. '
  '20 appels par 24 h et par invitant (23514, chaque appel valide compté) ; 22023 « paramètres invalides » '
  'pour un argument manquant ou mal formé. Journalise contact_invitation_sent ou contact_invitation_accepted.';

-- Droits inchangés : `create or replace` garde l'OID et les droits
-- (EXECUTE pour service_role seulement).

-- -----------------------------------------------------------------------------
-- 5. Qui prévenir : public.claim_due_invitation_emails (D2)
-- -----------------------------------------------------------------------------

-- Appelée par la route interne POST /api/internal/notifications/dispatch
-- (ADR 0020, D1 ; ADR 0023, D2) avec le client service_role, toutes les
-- 10 minutes. Renvoie les invités à prévenir MAINTENANT et les réserve dans
-- la même transaction ; la route envoie alors à chacun l'email à texte fixe
-- contact_invitation_received (sans pseudo ni nombre, règle 10).
--
-- Un invité est dû si, à now() (heure du serveur) :
--   - il a au moins une invitation EN ATTENTE ET VISIBLE, avec la règle de
--     lecture des invitations (politique contact_invitations_select_received
--     et private.received_invitation_inviter_is_invitable) : status pending,
--     expires_at > now(), invitant invitable (private.account_is_invitable :
--     ni banni, ni supprimé…). La condition de session de la politique
--     (appareil vérifié) porte sur le LECTEUR, elle n'a pas de sens ici ;
--   - cette invitation est créée après les invitations couvertes par son
--     dernier email (created_at > notified_through), ou il n'a jamais reçu
--     d'email d'invitation ;
--   - aucun email d'invitation ne lui a été réservé depuis 24 h
--     (last_email_at <= now() - 24 h) ;
--   - son adresse est lue dans auth.users (jamais dans la saisie de
--     l'invitant), et il est lui-même invitable (private.account_is_invitable :
--     email confirmé, non supprimé, non anonyme, hors SSO, non banni ;
--     relecture 8b-1, N3), même règle que pour l'invitant.
-- La préférence notify_by_email ne s'applique pas (ADR 0023, D2 : elle porte
-- sur les cases ouvertes).
--
-- Réservation : insertion ou mise à jour de l'état (last_email_at = now(),
-- notified_through = date de création de la plus récente invitation
-- couverte), AVANT l'envoi : une panne SMTP fait perdre un email, jamais en
-- faire envoyer deux. L'invitation reste visible dans l'application.
--
-- Concurrence : verrou consultatif de TRANSACTION
-- (pg_try_advisory_xact_lock), comme public.claim_due_notifications : un
-- second appel simultané ne renvoie RIEN (il n'attend pas ; l'appel suivant,
-- 10 minutes plus tard, reprendra). La clé primaire et la condition de
-- l'`on conflict … do update … where` (24 h) gardent l'invariant même sans le
-- verrou. Clé : hashtextextended('lueur.claim_due_invitation_emails', 0),
-- dans l'espace des verrous consultatifs à une clé ; une collision ne ferait
-- que renvoyer une liste vide une fois.
--
-- Ordre : la plus ancienne invitation due d'abord (date de création), puis
-- invitee_id, au plus p_limit lignes (1 à 500, 22023 sinon) ; les invités non
-- servis le seront à l'appel suivant (ils ne sont pas réservés). Pourquoi par
-- ancienneté et non par identifiant seul : sous un arriéré, l'ordre par
-- identifiant servirait toujours les mêmes comptes en premier.
--
-- Purge, au passage (avant le calcul, sous le même verrou) : les états dont
-- notified_through ET last_email_at datent de plus de 30 jours
-- (private.contact_invitation_lifetime). Pourquoi c'est sans effet sur les
-- emails : une invitation couverte a été créée au plus tard à
-- notified_through, elle a donc expiré (30 jours) ; sans état, seule une
-- invitation encore visible, donc plus récente, déclenche un email, ce
-- qu'elle aurait fait de toute façon (et le dernier email date de plus de
-- 24 h). Pourquoi ici et non dans public.run_maintenance_purges : celle-ci
-- renvoie une ligne de comptes à colonnes fixes, qu'il faudrait supprimer et
-- recréer avec la route ; la purge des réservations des notifications se
-- fait déjà de cette façon (public.claim_due_notifications), sous le verrou
-- de la réservation.
--
-- Efficacité : les invitations en attente non expirées sont lues par l'index
-- partiel contact_invitations_expires_at_pending_idx (expires_at, status
-- pending), l'état par sa clé primaire. Volume borné : une invitation vit au
-- plus 30 jours et un invitant en envoie au plus 20 par 24 h.
--
-- SECURITY DEFINER : lit contact_invitations et auth.users au-delà de la RLS,
-- et écrit private.contact_invitation_email_state, sur lesquels service_role
-- n'a aucun droit. VOLATILE : écrit. Renvoie l'adresse email (seule donnée
-- nominative) au serveur seulement : la route ne la journalise jamais et ne
-- renvoie que des compteurs (ADR 0020, D1).
create function public.claim_due_invitation_emails(p_limit integer)
returns table (recipient_id uuid, email text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Second appel simultané : rien (sans attendre).
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.claim_due_invitation_emails', 0)
  ) then
    return;
  end if;

  -- Purge des états dont plus aucune invitation couverte n'est visible.
  delete from private.contact_invitation_email_state as s
  where s.notified_through <= now() - private.contact_invitation_lifetime()
    and s.last_email_at <= now() - private.contact_invitation_lifetime();

  return query
  with due as (
    select i.invitee_id,
           min(i.created_at) as first_created_at,
           max(i.created_at) as last_created_at
    from public.contact_invitations as i
    left join private.contact_invitation_email_state as s on s.invitee_id = i.invitee_id
    where i.status = 'pending'
      and i.expires_at > now()
      -- Créée après le dernier email, et dernier email vieux de 24 h, ou
      -- aucun email encore.
      and (s.invitee_id is null
        or (i.created_at > s.notified_through and s.last_email_at <= now() - interval '24 hours'))
      -- Visible pour l'invité : invitant invitable (même règle que la RLS).
      and private.account_is_invitable(i.inviter_id)
    group by i.invitee_id
  ),
  eligible as materialized (
    select d.invitee_id, d.first_created_at, d.last_created_at, u.email
    from due as d
    join auth.users as u on u.id = d.invitee_id
    -- Même règle que pour l'invitant et à la création de l'invitation
    -- (relecture 8b-1, N3) : confirmé, non supprimé, non anonyme, hors SSO,
    -- non banni. L'adresse doit en plus exister pour l'envoi.
    where u.email is not null
      and private.account_is_invitable(d.invitee_id)
    order by d.first_created_at, d.invitee_id
    limit p_limit
  ),
  claimed as (
    insert into private.contact_invitation_email_state as s (invitee_id, last_email_at, notified_through)
    select e.invitee_id, now(), e.last_created_at
    from eligible as e
    on conflict on constraint contact_invitation_email_state_pkey do update
      set last_email_at = excluded.last_email_at,
          notified_through = excluded.notified_through
      where s.last_email_at <= now() - interval '24 hours'
    returning s.invitee_id as claimed_id
  )
  select e.invitee_id, e.email::text
  from claimed as k
  join eligible as e on e.invitee_id = k.claimed_id
  order by e.first_created_at, e.invitee_id;
end;
$$;

comment on function public.claim_due_invitation_emails(integer) is
  'Réserve et renvoie les invités à prévenir maintenant par l''email d''invitation (route interne de '
  'planification, service_role seulement, RPC PostgREST ; ADR 0023, D2) : au moins une invitation en attente, '
  'non expirée, d''un invitant invitable (règle de lecture des invitations), créée après les invitations '
  'couvertes par leur dernier email ; aucun email d''invitation depuis 24 h ; adresse lue dans auth.users, '
  'invité invitable (private.account_is_invitable). Écrit l''état (private.contact_invitation_email_state) dans la même '
  'transaction, AVANT l''envoi, et renvoie (recipient_id, email), au plus p_limit lignes, plus ancienne '
  'invitation due d''abord puis recipient_id. Un appel simultané ne renvoie rien (verrou consultatif de '
  'transaction). Efface au passage les états de plus de 30 jours. 22023 pour p_limit NULL ou hors de 1 à 500.';

revoke all on function public.claim_due_invitation_emails(integer) from public, anon, authenticated;
grant execute on function public.claim_due_invitation_emails(integer) to service_role;

-- -----------------------------------------------------------------------------
-- 6. Commentaires mis à jour (objets existants)
-- -----------------------------------------------------------------------------

comment on function private.account_is_invitable(uuid) is
  'Vrai si le compte peut recevoir une invitation de contact : email confirmé, non supprimé, non anonyme, hors '
  'SSO, non banni (banned_until NULL ou passé). Même règle pour la voie email et la voie pseudo, et pour '
  'l''invitant (une invitation d''un invitant non invitable est invisible : RLS, et '
  'public.claim_due_invitation_emails). Interne (aucun EXECUTE).';
