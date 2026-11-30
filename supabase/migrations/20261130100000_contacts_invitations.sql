-- =============================================================================
-- Migration 20261130100000_contacts_invitations
--
-- But (étape 4a) : SCHÉMA SEUL des contacts et des invitations (l'interface et
-- les actions serveur viennent en 4b, la vérification des empreintes en 4c).
--   1. Journal et limites : quatre événements de audit.audit_action
--      (contact_invitation_sent, contact_invitation_accepted,
--      contact_invitation_declined, contact_removed) et deux opérations de
--      private.auth_attempt_action (contact_invitation : par compte invitant
--      et par IP ; contact_invitation_email : un email de synthèse par
--      compte invité et par 24 h), avec leurs règles et la liste fermée des
--      enveloppes ;
--   2. `public.contact_invitations` : invitations orientées (invitant →
--      invité), au plus une en attente par couple orienté, valables 30 jours
--      (fixé par la base), réponse unique ;
--   3. `public.contacts` : relation acceptée, une ligne par sens, les deux
--      lignes créées et supprimées ensemble (symétrie imposée par une clé
--      étrangère de la table sur elle-même) ;
--   3 bis. `private.contact_invitation_cooldowns` : délais de réinvitation
--      orientés, une seule règle pour deux causes : après un REFUS (l'invitant
--      refusé ne peut pas réinviter l'invité) et après un RETRAIT (le compte
--      retiré ne peut pas réinviter celui qui l'a retiré), 30 jours ;
--   4. écritures UNIQUEMENT par quatre fonctions `public` SECURITY DEFINER
--      réservées à service_role (appelées par les actions serveur de 4b) :
--      send_contact_invitation, accept_contact_invitation,
--      decline_contact_invitation, remove_contact ; plus les purges
--      private.purge_contact_invitations et
--      private.purge_contact_invitation_cooldowns (service_role, non
--      planifiées : étape 8, comme les autres purges) ;
--   5. lecture sous RLS, depuis un appareil vérifié : invitations reçues en
--      attente et non expirées (l'invitant ne voit PAS ses invitations
--      envoyées : anti-énumération), lignes de contacts du compte, vue
--      `public.contact_profiles` (user_id et pseudo seulement des contacts et
--      des invitants d'une invitation reçue), clés publiques des contacts
--      (politique additive sur user_keys, jeux remplacés compris) ;
--      user_keys.published_by_device_id retirée de la lecture par les clients.
--
-- Anti-énumération (specs 7 bis, CLAUDE.md règle 12) : send_contact_invitation
-- renvoie l'identifiant du compte à prévenir par email, ou NULL. NULL dans tous
-- les cas « silencieux » : compte inexistant ou sans profil, soi-même, déjà
-- contact, invitation déjà en attente, délai de réinvitation en cours (refus
-- de l'invité ou retrait par l'invité, il y a moins de 30 jours), invitation
-- réciproque (devenue acceptation sur la voie pseudo ; laissée en attente sur
-- la voie email), email de synthèse déjà attribué à l'invité dans les 24 h.
-- La valeur renvoyée est réservée au serveur : le client
-- reçoit toujours la même réponse (4b, avec un plancher de durée). Le compteur
-- de l'invitant est consommé à CHAQUE appel valide, quel qu'en soit le
-- résultat : son verrouillage ne dit rien des comptes visés.
--
-- Concurrence : toute écriture sur un couple (envoi, acceptation, refus,
-- retrait) prend d'abord un verrou consultatif de transaction sur la paire NON
-- orientée (private.lock_contact_pair) : invitations croisées simultanées,
-- double acceptation et retrait concurrent sont traités l'un après l'autre, et
-- chacun relit l'état validé par le précédent (READ COMMITTED). La même
-- fonction verrouille ensuite les deux profils FOR KEY SHARE, dans l'ordre des
-- user_id, avant toute écriture : pas d'interblocage avec une suppression de
-- compte concurrente.
--
-- Nouvelles valeurs d'enum : comme mfa_recovery_code_used (20261129163213) et
-- device_verification (20261129193216), Postgres ne sait pas les retirer ; le
-- retour arrière reconstruit les deux types à l'identique et REFUSE de
-- s'exécuter si le journal contient un événement contact_* ou s'il existe un
-- compteur contact_invitation*. Les valeurs ajoutées ici ne sont utilisées
-- que dans des corps de fonctions résolus à l'exécution (et la politique SQL
-- private.auth_attempt_policy est créée sans analyse du corps, comme en
-- 20261129193216).
--
-- Décisions (étape 4a, autonomie, options recommandées) : voir
-- docs/DATA_MODEL.md, section « Contacts et invitations (étape 4a) ».
-- Retour arrière : supabase/rollbacks/20261130100000_contacts_invitations.sql
-- Tests : supabase/tests/028_contacts_invitations.test.sql et
-- 029_contacts_security.test.sql (pgTAP), et compléments dans 000, 008, 009
-- et 022.
-- ADR : docs/adr/0013-contacts-et-invitations.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Journal et limites de débit
-- -----------------------------------------------------------------------------

-- Ajoutées en fin d'enum : l'ordre ne sert qu'à la lecture.
alter type audit.audit_action add value 'contact_invitation_sent';
alter type audit.audit_action add value 'contact_invitation_accepted';
alter type audit.audit_action add value 'contact_invitation_declined';
alter type audit.audit_action add value 'contact_removed';

comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event. '
  'contact_invitation_sent : invitation créée (public.send_contact_invitation, cible : l''invitation). '
  'contact_invitation_accepted : invitation acceptée par l''invité, ou par une invitation réciproque par pseudo (cible : '
  'l''invitation). contact_invitation_declined : invitation refusée (cible : l''invitation). contact_removed : '
  'contact retiré par l''un des deux comptes (cible : l''autre compte). Les événements contact_* sont écrits par '
  'la base seulement, sans pseudo ni email.';

alter type private.auth_attempt_action add value 'contact_invitation';
alter type private.auth_attempt_action add value 'contact_invitation_email';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations et les '
  'emails d''invitation reçus) ou ip.';

-- Règles des nouvelles opérations (les autres lignes sont inchangées) :
--   - contact_invitation, par compte invitant : 20 envois par 24 h, puis
--     verrou de 24 h. Pourquoi 20 : une personne qui invite sa famille en
--     bêta en envoie une dizaine ; au-delà, l'usage ressemble à une collecte
--     ou à du harcèlement. Comptée en base par public.send_contact_invitation
--     à chaque appel valide (silencieux compris), comme pseudo_change : une
--     action serveur ne peut ni l'effacer ni la gonfler ;
--   - contact_invitation, par IP : 50 par 24 h, verrou de 24 h, compté par
--     l'action serveur (public.consume_auth_attempt). Plus large que par
--     compte : plusieurs membres d'un foyer partagent une IP ;
--   - contact_invitation_email, par compte invité : UN email de synthèse par
--     24 h (texte fixe « vous avez de nouvelles invitations », sans pseudo,
--     envoyé par 4b) : la 1re tentative est permise et verrouille 24 h ; les
--     invitations suivantes de la fenêtre sont créées (visibles dans
--     l'application) sans email. Pourquoi (relecture de sécurité 4a, N2) :
--     plusieurs comptes ne doivent pas pouvoir inonder une adresse, et un
--     email par invitation dirait combien de personnes invitent. Comptée en
--     base seulement ;
--   - contact_invitation_email, par IP : aucune enveloppe ne l'atteint (hors
--     de toute liste fermée). La règle est gardée, aux mêmes valeurs, parce
--     que private.record_auth_attempt lit la règle en `into strict` : un
--     couple (opération, sujet) sans règle ferait échouer tout appel futur au
--     lieu de le limiter, et le test 007 vérifie que chaque couple en a une.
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
      ('contact_invitation_email', 'ip', 1, interval '24 hours', interval '24 hours', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : seul le compteur par IP de contact_invitation
-- est confié à l'action serveur (lecture et comptage, jamais effacement). Le
-- compteur par compte invitant et celui des emails par invité sont tenus en
-- base par public.send_contact_invitation : une action serveur ne peut ni les
-- effacer ni les gonfler. `create or replace` garde l'OID et l'absence
-- d'EXECUTE ; le retour arrière restaure la version précédente.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery ni contact_invitation*.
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
  '(p_for_clear = false ; contact_invitation par IP seulement) ou pour l''effacement (p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- Contrôle et comptage atomiques d'une tentative PAR COMPTE tenue en base
-- (même schéma que public.consume_auth_attempt, relecture de sécurité B2) :
-- insertion au besoin, verrou de la ligne du sujet, refus sans comptage si le
-- sujet est verrouillé, sinon comptage par private.record_auth_attempt (sur la
-- ligne déjà tenue). Deux appels simultanés pour un même compte attendent
-- l'un l'autre : aucun ne passe le contrôle sans être compté (ce que
-- auth_attempt_retry_after puis record_auth_attempt, en deux instructions, ne
-- garantit pas).
-- Sujet : SHA-256 de l'identifiant du compte, comme pseudo_change et
-- key_backup_delivery (un UUID de compte n'est pas une donnée à protéger d'une
-- recherche exhaustive).
-- SECURITY INVOKER, aucun EXECUTE : appelée seulement par des fonctions
-- SECURITY DEFINER (elle s'exécute alors avec les droits de leur propriétaire).
create function private.consume_account_attempt(
  p_action private.auth_attempt_action,
  p_user_id uuid
)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
  v_locked_until timestamptz;
begin
  if p_action is null or p_user_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  insert into private.auth_attempts as a (action, subject_kind, subject_hash)
  values (p_action, 'identifier', v_subject_hash)
  on conflict on constraint auth_attempts_pkey do nothing;

  select a.locked_until
  into v_locked_until
  from private.auth_attempts as a
  where a.action = p_action
    and a.subject_kind = 'identifier'
    and a.subject_hash = v_subject_hash
  for update;

  if v_locked_until > now() then
    return false;
  end if;

  perform private.record_auth_attempt(p_action, 'identifier', v_subject_hash);
  return true;
end;
$$;

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation '
  '(aucun EXECUTE).';

revoke all on function private.consume_account_attempt(private.auth_attempt_action, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Types et règles à un seul endroit
-- -----------------------------------------------------------------------------

-- cancelled : déclaré dès maintenant (une valeur d'enum ajoutée plus tard ne
-- pourrait pas être retirée par un retour arrière, ADR 0008), mais écrit par
-- aucune fonction en 4a. Il est réservé à l'annulation d'une invitation par
-- son invitant, qui n'est pas ouverte : l'invitant ne voit pas ses invitations
-- envoyées (anti-énumération). La suppression d'un compte, elle, supprime ses
-- invitations en cascade (aucun statut nécessaire).
create type public.contact_invitation_status as enum ('pending', 'accepted', 'declined', 'cancelled');

comment on type public.contact_invitation_status is
  'Statut d''une invitation de contact : pending (en attente, jusqu''à expires_at), accepted (contacts '
  'créés), declined (refusée ; le délai de réinvitation est dans private.contact_invitation_cooldowns), cancelled '
  '(annulée par l''invitant ; réservé, écrit par aucune fonction en 4a). Une invitation expirée reste '
  'pending en base mais est traitée comme absente.';

-- Pourquoi 720 heures et non « 30 days » : ajouter des jours à un timestamptz
-- dépend du fuseau de la session (changement d'heure), ajouter des heures non.
-- La contrainte contact_invitations_expires_at_check est réévaluée à chaque
-- modification de la ligne, éventuellement dans une session d'un autre fuseau :
-- elle doit donner exactement le même résultat.
create function private.contact_invitation_lifetime()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '720 hours';
$$;

comment on function private.contact_invitation_lifetime() is
  'Durée de validité d''une invitation de contact (30 jours, exprimés en 720 heures pour ne pas dépendre '
  'du fuseau de la session). Utilisée par la contrainte contact_invitations_expires_at_check et par le '
  'trigger des invitations. Interne (aucun EXECUTE).';

revoke all on function private.contact_invitation_lifetime() from public, anon, authenticated;

-- Délai de réinvitation (private.contact_invitation_cooldowns), le même pour
-- ses deux causes : après un refus et après un retrait.
create function private.contact_invitation_cooldown()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '720 hours';
$$;

comment on function private.contact_invitation_cooldown() is
  'Durée (30 jours, en 720 heures) d''un délai de réinvitation (private.contact_invitation_cooldowns), '
  'ouvert par un refus ou par un retrait. Interne (aucun EXECUTE).';

revoke all on function private.contact_invitation_cooldown() from public, anon, authenticated;

-- Compte invitable (relecture de sécurité 4a, N3) : la MÊME règle pour les
-- deux voies (email et pseudo), sinon la voie pseudo dirait si un compte à
-- l'email non confirmé, supprimé, anonyme, SSO ou banni existe sous ce
-- pseudo. Email confirmé, non supprimé (deleted_at), non anonyme, hors SSO,
-- non banni (banned_until NULL ou passé, heure du serveur). Contrat GoTrue
-- vérifié par 000_schema_guards. Appliquée aussi à l'INVITANT (relecture 4a,
-- N1) : un compte banni ou supprimé en douceur devient inerte côté contacts
-- (il n'envoie plus, ses invitations en attente deviennent invisibles et non
-- acceptables), et le redevient dès que le ban expire.
-- SECURITY INVOKER, aucun EXECUTE : appelée par des fonctions SECURITY
-- DEFINER (send_contact_invitation, accept_contact_invitation,
-- visible_contact_profiles, received_invitation_inviter_is_invitable).
create function private.account_is_invitable(p_user_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from auth.users as u
    where u.id = p_user_id
      and u.is_sso_user = false
      and u.email_confirmed_at is not null
      and u.deleted_at is null
      and u.is_anonymous is not true
      and (u.banned_until is null or u.banned_until <= now())
  );
$$;

comment on function private.account_is_invitable(uuid) is
  'Vrai si le compte peut recevoir une invitation de contact : email confirmé, non supprimé, non anonyme, hors '
  'SSO, non banni (banned_until NULL ou passé). Même règle pour la voie email et la voie pseudo. Interne '
  '(aucun EXECUTE).';

revoke all on function private.account_is_invitable(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Invitations
-- -----------------------------------------------------------------------------

-- Pas d'updated_at : la seule modification possible est la réponse (statut,
-- de pending à un statut final, une fois), datée par responded_at, qui en
-- tient lieu (trigger apply_rules ; même choix que
-- private.device_challenges.consumed_at).
-- Dénormalisation assumée : expires_at se déduit de created_at (+ 30 jours) ;
-- elle est gardée pour que la condition « non expirée » (RLS, fonctions,
-- purge) se lise et s'indexe directement ; la contrainte CHECK l'empêche de
-- diverger (colonne générée impossible : timestamptz + interval n'est pas
-- IMMUTABLE).
create table public.contact_invitations (
  id uuid not null default private.uuid_generate_v7(),
  inviter_id uuid not null,
  invitee_id uuid not null,
  status public.contact_invitation_status not null default 'pending',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  responded_at timestamptz,
  constraint contact_invitations_pkey primary key (id),
  -- Suppression d'un compte : ses invitations envoyées et reçues disparaissent.
  constraint contact_invitations_inviter_id_fkey foreign key (inviter_id)
    references public.profiles (user_id) on delete cascade,
  constraint contact_invitations_invitee_id_fkey foreign key (invitee_id)
    references public.profiles (user_id) on delete cascade,
  constraint contact_invitations_inviter_id_invitee_id_check check (inviter_id <> invitee_id),
  constraint contact_invitations_expires_at_check
    check (expires_at = created_at + private.contact_invitation_lifetime()),
  -- Une invitation en attente n'a pas de réponse ; une invitation close en a
  -- une, postérieure à sa création.
  constraint contact_invitations_status_responded_at_check check (
    (status = 'pending') = (responded_at is null)
  ),
  constraint contact_invitations_responded_at_check check (responded_at is null or responded_at >= created_at)
);

comment on table public.contact_invitations is
  'Invitations de contact orientées (invitant → invité), étape 4a. Au plus une en attente par couple '
  'orienté ; valables 30 jours (expires_at, fixé par la base) ; une invitation expirée est traitée comme '
  'absente (invisible, ni acceptable ni refusable) puis purgée. Écrites uniquement par les fonctions '
  'public.send_contact_invitation, accept_contact_invitation et decline_contact_invitation (service_role). '
  'Lisibles par l''invité seulement (en attente, non expirées, depuis un appareil vérifié) ; l''invitant ne '
  'voit pas ses invitations envoyées (anti-énumération). Pas d''updated_at : seule la réponse change, une '
  'fois (responded_at).';
comment on column public.contact_invitations.id is 'Identifiant UUID v7 de l''invitation.';
comment on column public.contact_invitations.inviter_id is
  'Compte invitant (public.profiles.user_id), ON DELETE CASCADE. Il avait un pseudo et un appareil vérifié '
  'à l''envoi.';
comment on column public.contact_invitations.invitee_id is
  'Compte invité (public.profiles.user_id), ON DELETE CASCADE, désigné par son email confirmé ou son pseudo.';
comment on column public.contact_invitations.status is
  'Statut (public.contact_invitation_status) ; pending à la création, puis une seule réponse (trigger).';
comment on column public.contact_invitations.created_at is
  'Date d''envoi (UTC, heure du serveur, imposée par trigger).';
comment on column public.contact_invitations.expires_at is
  'Fin de validité (UTC) : created_at + private.contact_invitation_lifetime() (30 jours), imposée par trigger '
  'et contrainte. Dénormalisation assumée de created_at (condition « non expirée » lisible et indexable).';
comment on column public.contact_invitations.responded_at is
  'Date de la réponse (UTC, heure du serveur, imposée par trigger) ; NULL si et seulement si pending. Le '
  'délai de réinvitation après un refus est porté par private.contact_invitation_cooldowns, pas par cette '
  'colonne.';
comment on constraint contact_invitations_expires_at_check on public.contact_invitations is
  'expires_at vaut exactement created_at + private.contact_invitation_lifetime() (720 heures).';

-- Requêtes servies : « invitation en attente de A vers B ? » et « de B vers
-- A ? » (public.send_contact_invitation, sous le verrou de la paire), et
-- l'invariant « au plus une invitation en attente par couple orienté ».
create unique index contact_invitations_inviter_id_invitee_id_pending_key
  on public.contact_invitations (inviter_id, invitee_id)
  where status = 'pending';

comment on index public.contact_invitations_inviter_id_invitee_id_pending_key is
  'Au plus une invitation en attente par couple orienté (expirée comprise, jusqu''à sa suppression) ; sert '
  'la recherche d''une invitation en attente ou réciproque.';

-- Requêtes servies : la clé étrangère inviter_id (suppression en cascade du
-- compte invitant) et la recherche des invitations d'un couple orienté, closes
-- comprises (`where inviter_id = A and invitee_id = B`), dont la suppression
-- des invitations expirées du couple à l'envoi. L'index partiel ci-dessus ne
-- couvre pas les invitations closes. Le délai après un refus ne lit plus les
-- invitations : il est dans private.contact_invitation_cooldowns.
create index contact_invitations_inviter_id_invitee_id_idx
  on public.contact_invitations (inviter_id, invitee_id);

comment on index public.contact_invitations_inviter_id_invitee_id_idx is
  'Clé étrangère inviter_id (suppression en cascade) et recherche des invitations d''un couple orienté, '
  'closes comprises (suppression des invitations expirées du couple à l''envoi).';

-- Requêtes servies : la liste des invitations reçues (RLS
-- contact_invitations_select_received, `where invitee_id = auth.uid()`) et la
-- clé étrangère invitee_id (suppression en cascade du compte invité).
create index contact_invitations_invitee_id_idx on public.contact_invitations (invitee_id);

comment on index public.contact_invitations_invitee_id_idx is
  'Clé étrangère invitee_id (suppression en cascade) et liste des invitations reçues.';

-- Requêtes servies : la purge private.purge_contact_invitations, en deux
-- conditions (invitations en attente expirées ; invitations closes, quel que
-- soit leur âge), chacune servie par son index partiel.
create index contact_invitations_expires_at_pending_idx
  on public.contact_invitations (expires_at)
  where status = 'pending';

comment on index public.contact_invitations_expires_at_pending_idx is
  'Purge des invitations en attente expirées (private.purge_contact_invitations).';

create index contact_invitations_responded_at_idx
  on public.contact_invitations (responded_at)
  where status <> 'pending';

comment on index public.contact_invitations_responded_at_idx is
  'Purge des invitations closes (private.purge_contact_invitations), index partiel sur status <> pending.';

-- Règles imposées à tous les rôles, propriétaire de la base compris (défense
-- en profondeur : seules des fonctions SECURITY DEFINER écrivent la table) :
--   - insertion : statut pending, sans réponse, dates du serveur (created_at
--     = now(), expires_at = now() + 30 jours) quelle que soit la valeur fournie ;
--   - modification : uniquement la réponse à une invitation en attente (statut
--     final, une seule fois), datée par le serveur ; aucune autre colonne ne
--     change. Une invitation close est définitive.
-- Pas de SECURITY DEFINER : le trigger n'écrit que la ligne en cours.
create function private.contact_invitations_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.created_at := now();
    new.expires_at := now() + private.contact_invitation_lifetime();
    new.responded_at := null;
    return new;
  end if;

  if old.status <> 'pending'
    or new.status = 'pending'
    or new.id is distinct from old.id
    or new.inviter_id is distinct from old.inviter_id
    or new.invitee_id is distinct from old.invitee_id
    or new.created_at is distinct from old.created_at
    or new.expires_at is distinct from old.expires_at then
    raise exception 'une invitation ne change que par sa réponse, une seule fois'
      using errcode = 'insufficient_privilege';
  end if;

  new.responded_at := now();
  return new;
end;
$$;

comment on function private.contact_invitations_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.contact_invitations : à l''insertion, statut pending, sans '
  'réponse, created_at = now() et expires_at = now() + 30 jours ; ensuite, seule la réponse (passage de '
  'pending à un statut final, une fois, responded_at = now()) est permise, pour tous les rôles.';

revoke all on function private.contact_invitations_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.contact_invitations
  for each row execute function private.contact_invitations_apply_rules();

alter table public.contact_invitations enable row level security;

-- Lecture seule pour les clients ; aucune écriture (fonctions service_role).
grant select on table public.contact_invitations to authenticated;

-- La politique ci-dessous s'évalue en authenticated, qui n'a aucun droit sur
-- auth.users : l'éligibilité de l'invitant passe par cette fonction SECURITY
-- DEFINER, MINIMALE pour ne rien révéler de plus que la politique : vraie
-- seulement si p_inviter_id a une invitation en attente vers le compte de la
-- requête (auth.uid()) ET est invitable. Appelée pour un autre compte
-- quelconque, elle renvoie false (pas d'oracle « ce compte est-il banni ? »).
-- STABLE ; EXECUTE pour authenticated seulement (RLS).
create function private.received_invitation_inviter_is_invitable(p_inviter_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.contact_invitations as i
    where i.inviter_id = p_inviter_id
      and i.invitee_id = (select auth.uid())
      and i.status = 'pending'
  )
  and private.account_is_invitable(p_inviter_id);
$$;

comment on function private.received_invitation_inviter_is_invitable(uuid) is
  'Vrai si p_inviter_id a une invitation en attente vers le compte de la requête (auth.uid()) et est invitable '
  '(private.account_is_invitable) ; faux sinon, pour tout autre compte. SECURITY DEFINER minimale : la '
  'politique contact_invitations_select_received s''évalue en authenticated, sans droit sur auth.users (N1).';

revoke all on function private.received_invitation_inviter_is_invitable(uuid) from public, anon;
grant execute on function private.received_invitation_inviter_is_invitable(uuid) to authenticated;

-- L'invité voit ses invitations reçues, en attente et non expirées, depuis un
-- appareil vérifié (donnée sensible : qui veut entrer en contact avec lui),
-- d'un invitant encore invitable (N1 : celle d'un compte banni ou supprimé en
-- douceur est invisible, et réapparaît si le ban expire avant expires_at).
-- L'invitant n'a AUCUNE politique : il ne voit pas ses invitations envoyées,
-- sinon leur présence ou leur absence dirait si le compte visé existe.
create policy contact_invitations_select_received on public.contact_invitations
  for select to authenticated
  using (
    invitee_id = (select auth.uid())
    and status = 'pending'
    and expires_at > now()
    and (select private.current_session_is_active_device())
    and private.received_invitation_inviter_is_invitable(inviter_id)
  );

comment on policy contact_invitations_select_received on public.contact_invitations is
  'L''invité lit ses invitations reçues, en attente et non expirées, d''un invitant invitable (non banni, non '
  'supprimé), depuis un appareil vérifié. Aucune '
  'politique pour l''invitant (anti-énumération) ni pour l''écriture (fonctions service_role).';

-- -----------------------------------------------------------------------------
-- 4. Contacts
-- -----------------------------------------------------------------------------

-- Relation symétrique stockée en une ligne PAR SENS (dénormalisation assumée,
-- documentée dans docs/DATA_MODEL.md) : (A, B) et (B, A) disent la même
-- relation. Pourquoi :
--   - l'étape 4c ajoutera par migration additive l'état de vérification de
--     l'empreinte, propre à chaque sens (A a vérifié la clé de B, sans que B
--     ait vérifié celle de A) : une colonne par ligne, sans colonnes « côté
--     petit identifiant / côté grand identifiant » ;
--   - la RLS et les jointures se lisent simplement (`owner_id = auth.uid()`).
-- Symétrie imposée EN BASE par la clé étrangère contacts_contact_id_owner_id_fkey
-- de la table sur elle-même : la ligne (A, B) exige la ligne (B, A) ; les deux
-- sont donc créées dans la même instruction, et supprimer l'une supprime
-- l'autre (ON DELETE CASCADE).
-- Pas d'updated_at : aucune ligne n'est modifiée en 4a (4c l'ajoutera avec
-- les colonnes de vérification, si elles changent).
-- Écarts avec les specs (section 6, « owner_id, contact_id, status,
-- verified_fingerprint ») : pas de status (seules les relations acceptées
-- existent ; l'attente est portée par contact_invitations) ; pas encore de
-- colonne de vérification (4c ; le stockage d'une référence au jeu de clés
-- vérifié plutôt que d'une empreinte en texte y sera justifié).
create table public.contacts (
  owner_id uuid not null,
  contact_id uuid not null,
  created_at timestamptz not null default now(),
  constraint contacts_pkey primary key (owner_id, contact_id),
  constraint contacts_owner_id_fkey foreign key (owner_id)
    references public.profiles (user_id) on delete cascade,
  constraint contacts_contact_id_fkey foreign key (contact_id)
    references public.profiles (user_id) on delete cascade,
  constraint contacts_contact_id_owner_id_fkey foreign key (contact_id, owner_id)
    references public.contacts (owner_id, contact_id) on delete cascade,
  constraint contacts_owner_id_contact_id_check check (owner_id <> contact_id)
);

comment on table public.contacts is
  'Relations de contact acceptées (étape 4a), une ligne par sens : (A, B) et (B, A), créées ensemble à '
  'l''acceptation et supprimées ensemble (clé étrangère de la table sur elle-même). Écrites uniquement par '
  'public.send_contact_invitation (invitation réciproque), accept_contact_invitation et remove_contact '
  '(service_role). Chaque compte lit ses propres lignes, depuis un appareil vérifié. L''étape 4c ajoutera '
  'l''état de vérification de la clé du contact, propre à chaque sens.';
comment on column public.contacts.owner_id is
  'Compte qui voit ce contact (public.profiles.user_id), ON DELETE CASCADE.';
comment on column public.contacts.contact_id is
  'Compte en contact avec owner_id (public.profiles.user_id), ON DELETE CASCADE.';
comment on column public.contacts.created_at is
  'Date de création de la relation (UTC, heure du serveur : acceptation de l''invitation).';
comment on constraint contacts_contact_id_owner_id_fkey on public.contacts is
  'Symétrie : la ligne (A, B) exige la ligne (B, A) ; supprimer l''une supprime l''autre (ON DELETE CASCADE). '
  'Sert aussi de garde contre une relation à sens unique, quel que soit l''auteur de l''écriture.';

-- Requêtes servies par la clé primaire (owner_id, contact_id) : la liste des
-- contacts du compte (RLS contacts_select_own), « A et B sont-ils en contact ? »
-- (fonctions, politique user_keys_select_contacts), la clé étrangère owner_id
-- et la clé étrangère réflexive (la ligne inverse (B, A) se cherche par
-- owner_id = B, contact_id = A). Index ci-dessous, requête servie : la clé
-- étrangère contact_id (suppression en cascade d'un compte, `where
-- contact_id = …`).
create index contacts_contact_id_idx on public.contacts (contact_id);

comment on index public.contacts_contact_id_idx is
  'Clé étrangère contact_id : suppression en cascade à la suppression du compte.';

alter table public.contacts enable row level security;

grant select on table public.contacts to authenticated;

create policy contacts_select_own on public.contacts
  for select to authenticated
  using (owner_id = (select auth.uid()) and (select private.current_session_is_active_device()));

comment on policy contacts_select_own on public.contacts is
  'Un compte lit ses propres lignes de contacts, depuis un appareil vérifié. Aucune écriture par les '
  'clients (fonctions service_role).';

-- -----------------------------------------------------------------------------
-- 4 bis. Délais de réinvitation (refus et retrait)
-- -----------------------------------------------------------------------------

-- Une seule règle pour deux causes : « inviter_id ne peut pas inviter
-- invitee_id avant started_at + 30 jours ». Elle est ouverte :
--   - par un REFUS : invitant refusé → invité (l'invité, lui, peut inviter
--     l'invitant à tout moment : il a changé d'avis) ;
--   - par un RETRAIT : si A retire B, B → A (B ne peut pas réinviter A ;
--     A, qui a choisi, peut réinviter B tout de suite).
-- Pendant le délai, l'envoi est silencieux (NULL), identique aux autres cas et
-- compté comme eux. L'invitation réciproque reste examinée AVANT le délai : si
-- le compte protégé invite lui-même, l'invitation en retour par pseudo vaut
-- acceptation (par email, elle est silencieuse : relecture 4a, B1).
-- Les délais du couple sont effacés à la création d'une relation (les deux
-- comptes ont consenti), et purgés une fois échus.
-- Pourquoi une table plutôt que relire les invitations refusées : un retrait
-- n'a pas d'invitation à relire ; une seule source de vérité pour les deux
-- causes (3NF), et les invitations closes n'ont plus à être conservées.
-- Pourquoi sans colonne de cause : aucune règle n'en dépend (minimisation) ;
-- le journal (contact_invitation_declined, contact_removed) garde la trace.
-- Pourquoi dans private sans aucun droit : aucun client ne doit savoir qui l'a
-- refusé ou retiré au-delà de ce qu'il voit déjà (anti-énumération).
create table private.contact_invitation_cooldowns (
  inviter_id uuid not null,
  invitee_id uuid not null,
  started_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint contact_invitation_cooldowns_pkey primary key (inviter_id, invitee_id),
  constraint contact_invitation_cooldowns_inviter_id_fkey foreign key (inviter_id)
    references public.profiles (user_id) on delete cascade,
  constraint contact_invitation_cooldowns_invitee_id_fkey foreign key (invitee_id)
    references public.profiles (user_id) on delete cascade,
  constraint contact_invitation_cooldowns_inviter_id_invitee_id_check check (inviter_id <> invitee_id)
);

comment on table private.contact_invitation_cooldowns is
  'Délais de réinvitation orientés (étape 4a) : inviter_id ne peut pas inviter invitee_id pendant '
  'private.contact_invitation_cooldown() (30 jours) à compter de started_at. Ouverts par un refus '
  '(invitant refusé → invité) ou par un retrait (compte retiré → compte qui l''a retiré) ; effacés à la '
  'création d''une relation entre les deux comptes ; purgés une fois échus. Jamais exposé : aucun droit '
  'pour anon, authenticated ni service_role ; écrit par les fonctions des contacts seulement.';
comment on column private.contact_invitation_cooldowns.inviter_id is
  'Compte retenu (public.profiles.user_id), ON DELETE CASCADE : il ne peut pas inviter invitee_id pendant le délai.';
comment on column private.contact_invitation_cooldowns.invitee_id is
  'Compte protégé (public.profiles.user_id), ON DELETE CASCADE : celui qui a refusé ou retiré.';
comment on column private.contact_invitation_cooldowns.started_at is
  'Début du délai (UTC, heure du serveur) : refus ou retrait le plus récent ; remis à now() à chaque nouvelle cause.';
comment on column private.contact_invitation_cooldowns.created_at is 'Date de création de la ligne (UTC).';
comment on column private.contact_invitation_cooldowns.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger.';

-- Requêtes servies par la clé primaire (inviter_id, invitee_id) : « A est-il
-- retenu envers B ? » (public.send_contact_invitation), l'ouverture du délai
-- (`on conflict`), l'effacement des délais d'un couple et la clé étrangère
-- inviter_id. Index ci-dessous : la clé étrangère invitee_id (cascade) et la
-- purge par ancienneté.
create index contact_invitation_cooldowns_invitee_id_idx
  on private.contact_invitation_cooldowns (invitee_id);

comment on index private.contact_invitation_cooldowns_invitee_id_idx is
  'Clé étrangère invitee_id : suppression en cascade à la suppression du compte.';

create index contact_invitation_cooldowns_started_at_idx
  on private.contact_invitation_cooldowns (started_at);

comment on index private.contact_invitation_cooldowns_started_at_idx is
  'Purge des délais échus (private.purge_contact_invitation_cooldowns).';

create trigger set_updated_at
  before update on private.contact_invitation_cooldowns
  for each row execute function private.set_updated_at();

alter table private.contact_invitation_cooldowns enable row level security;
revoke all on table private.contact_invitation_cooldowns from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Lecture des profils et des clés des autres comptes
-- -----------------------------------------------------------------------------

-- Profils des autres comptes : user_id et pseudo SEULEMENT, jamais le fuseau
-- (timezone, timezone_pending : ils diraient où vit la personne et quand ses
-- cases s'ouvrent), ni les colonnes techniques. La RLS filtre des lignes et
-- non des colonnes, et un GRANT par colonne vaut pour toutes les lignes (le
-- propriétaire doit, lui, lire son fuseau). Mécanisme retenu :
--   - une fonction SECURITY DEFINER STABLE dans private, qui renvoie
--     (user_id, pseudo) des comptes visibles par auth.uid() : ses contacts et
--     les invitants de ses invitations reçues en attente et non expirées ;
--     rien sans appareil vérifié (comme les autres données sensibles) ;
--   - exposée par une vue public.contact_profiles en security_invoker : la
--     vue ne contourne rien (le linter de Supabase signale les vues SECURITY
--     DEFINER), et la fonction privilégiée reste dans private (règle du
--     projet), avec EXECUTE pour authenticated seulement.
-- Alternatives écartées : une politique SELECT sur profiles pour les contacts
-- (exposerait toutes les colonnes) ; une table de profils publics (pseudo
-- recopié : deux sources de vérité) ; une vue SECURITY DEFINER (contourne la
-- RLS, signalée par le linter) ; une fonction RPC SECURITY DEFINER dans public
-- exécutable par authenticated (contraire à la règle « SECURITY DEFINER dans
-- private », et moins pratique à filtrer qu'une vue).
-- L'invité ne voit PAS le profil de l'invitant d'une invitation expirée ou
-- close, et l'invitant ne voit jamais le profil d'un compte qu'il a invité
-- tant qu'il n'est pas accepté (anti-énumération).
create function private.visible_contact_profiles()
returns table (user_id uuid, pseudo text)
language sql
stable
security definer
set search_path = ''
as $$
  with viewer as (
    select (select auth.uid()) as user_id
    where (select private.current_session_is_active_device())
  ),
  visible as (
    select c.contact_id as user_id
    from public.contacts as c
    join viewer as v on c.owner_id = v.user_id
    union
    select i.inviter_id
    from public.contact_invitations as i
    join viewer as v on i.invitee_id = v.user_id
    where i.status = 'pending'
      and i.expires_at > now()
      and private.account_is_invitable(i.inviter_id)
  )
  select p.user_id, p.pseudo::text
  from visible as x
  join public.profiles as p on p.user_id = x.user_id;
$$;

comment on function private.visible_contact_profiles() is
  'Profils (user_id et pseudo seulement) visibles par le compte de la requête (auth.uid()) : ses contacts '
  'et les invitants invitables (non bannis, non supprimés) de ses invitations reçues en attente et non '
  'expirées ; aucun sans appareil vérifié '
  '(private.current_session_is_active_device). SECURITY DEFINER pour lire public.profiles au-delà de la '
  'RLS, mais seulement ces deux colonnes. Exposée par la vue public.contact_profiles.';

-- EXECUTE nécessaire à authenticated : la vue security_invoker l'appelle avec
-- les droits de l'utilisateur. Ne révèle que ce que l'appelant a le droit de
-- voir (ses propres relations).
revoke all on function private.visible_contact_profiles() from public, anon;
grant execute on function private.visible_contact_profiles() to authenticated;

create view public.contact_profiles
  with (security_invoker = true)
as
  select v.user_id, v.pseudo
  from private.visible_contact_profiles() as v;

comment on view public.contact_profiles is
  'Profils des autres comptes visibles par l''utilisateur : ses contacts et les invitants de ses '
  'invitations reçues en attente (user_id et pseudo seulement, jamais le fuseau), depuis un appareil '
  'vérifié. Vue security_invoker sur private.visible_contact_profiles().';
comment on column public.contact_profiles.user_id is 'Identifiant du compte visible (public.profiles.user_id).';
comment on column public.contact_profiles.pseudo is 'Pseudo du compte visible (public.profiles.pseudo).';

grant select on table public.contact_profiles to authenticated;

-- Clés publiques des contacts (politique additive annoncée par
-- user_keys_select_own, étape 3a). Jeux actifs ET remplacés : un jeu remplacé
-- reste nécessaire pour vérifier les signatures émises avant une rotation
-- (ADR 0008 : les jeux remplacés sont conservés pour cela) et, en 4c, pour
-- afficher l'empreinte précédemment vérifiée à côté de la nouvelle quand une
-- alerte de changement de clé s'affiche. Coût : un contact voit les dates de
-- rotation (created_at, superseded_at), métadonnée jugée acceptable.
-- Appareil vérifié exigé (lecture d'une donnée d'un autre compte), comme les
-- autres données sensibles ; la lecture de ses propres clés reste sans
-- condition d'appareil (user_keys_select_own, inchangée).
-- Jamais user_key_backups (aucune politique ajoutée).
create policy user_keys_select_contacts on public.user_keys
  for select to authenticated
  using (
    (select private.current_session_is_active_device())
    and exists (
      select 1 from public.contacts as c
      where c.owner_id = (select auth.uid())
        and c.contact_id = user_keys.user_id
    )
  );

comment on policy user_keys_select_contacts on public.user_keys is
  'Un compte lit les jeux de clés publiques (actif et remplacés) de ses contacts acceptés, depuis un '
  'appareil vérifié (étape 4a). La sauvegarde chiffrée (user_key_backups) reste lisible par son seul '
  'propriétaire.';

comment on policy user_keys_select_own on public.user_keys is
  'Un utilisateur lit ses propres jeux de clés (sans condition d''appareil : clés non secrètes). La lecture '
  'par les contacts est la politique user_keys_select_contacts (étape 4a).';

-- published_by_device_id n'est plus lisible par les clients : une fois les
-- clés lues par les contacts, elle révélerait l'identifiant d'un appareil d'un
-- autre compte, sans usage côté client (seules les fonctions de l'amorçage la
-- lisent, avec les droits de leur propriétaire). Droit par colonne pour les
-- six autres colonnes ; l'application ne sélectionne que des colonnes nommées.
revoke select on table public.user_keys from authenticated;
grant select (id, user_id, enc_public_key, sign_public_key, created_at, superseded_at)
  on table public.user_keys to authenticated;

-- -----------------------------------------------------------------------------
-- 6. Règles internes partagées par les fonctions
-- -----------------------------------------------------------------------------

-- Session de l'action serveur liée à un appareil actif ET vérifié du compte
-- (N3 : l'appareil est résolu en base à partir de la session, tirée par
-- l'action serveur du JWT vérifié, jamais d'un identifiant fourni). Même
-- jointure que public.set_pseudo, plus la fin de vie de la session comme
-- private.current_session_is_active_device.
-- SECURITY INVOKER, aucun EXECUTE : appelée seulement par des fonctions
-- SECURITY DEFINER.
create function private.session_has_verified_device(p_user_id uuid, p_session_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.devices as d
    join auth.sessions as s on s.id = d.session_id
    where d.session_id = p_session_id
      and d.user_id = p_user_id
      and s.user_id = p_user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
  );
$$;

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts '
  '(aucun EXECUTE).';

revoke all on function private.session_has_verified_device(uuid, uuid) from public, anon, authenticated;

-- Verrou consultatif de transaction sur la paire NON orientée {A, B} : toute
-- écriture qui concerne le couple (envoi, acceptation, refus, retrait) le
-- prend avant ses contrôles. Pourquoi une paire non orientée : l'invitation
-- de A vers B et celle de B vers A doivent se voir l'une l'autre (invitation
-- réciproque = acceptation), et une acceptation doit voir un retrait. Un seul
-- verrou par transaction : aucun interblocage entre deux couples.
-- Pourquoi le préfixe « contact_pair: » : distinguer ces clés de celles des
-- pseudos (private.lock_pseudos), qui partagent l'espace des verrous
-- consultatifs à une clé ; une collision de hachage ne ferait qu'attendre.
-- Puis les DEUX profils du couple, FOR KEY SHARE, dans l'ordre des user_id
-- (relecture 4a) : chaque fonction insère ensuite des lignes qui les
-- référencent (contacts, délais, invitations) ; sans ce verrou pris d'avance
-- et dans un ordre fixe, une suppression de compte concurrente pourrait
-- s'interbloquer avec les vérifications de clés étrangères, ou faire échouer
-- l'écriture en 23503. FOR KEY SHARE ne bloque que la suppression du profil
-- ou la modification de sa clé, pas les autres écritures du profil.
-- SECURITY INVOKER, aucun EXECUTE.
create function private.lock_contact_pair(p_user_a uuid, p_user_b uuid)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'contact_pair:' || least(p_user_a, p_user_b)::text || ':' || greatest(p_user_a, p_user_b)::text,
      0
    )
  );

  perform 1
  from public.profiles as p
  where p.user_id in (p_user_a, p_user_b)
  order by p.user_id
  for key share;
end;
$$;

comment on function private.lock_contact_pair(uuid, uuid) is
  'Prend le verrou consultatif de transaction de la paire non orientée {p_user_a, p_user_b} '
  '(pg_advisory_xact_lock(hashtextextended(''contact_pair:'' || min || '':'' || max, 0))) : sérialise '
  'envoi, acceptation, refus et retrait pour un même couple ; puis verrouille les deux profils FOR KEY SHARE '
  'dans l''ordre des user_id (contre une suppression de compte concurrente). Interne (aucun EXECUTE).';

revoke all on function private.lock_contact_pair(uuid, uuid) from public, anon, authenticated;

-- Ouvre (ou relance) le délai de réinvitation de p_inviter_id envers
-- p_invitee_id. Appelée sous le verrou de la paire. SECURITY INVOKER, aucun
-- EXECUTE.
create function private.start_contact_invitation_cooldown(p_inviter_id uuid, p_invitee_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  insert into private.contact_invitation_cooldowns (inviter_id, invitee_id, started_at)
  values (p_inviter_id, p_invitee_id, now())
  on conflict on constraint contact_invitation_cooldowns_pkey do update
    set started_at = excluded.started_at;
$$;

comment on function private.start_contact_invitation_cooldown(uuid, uuid) is
  'Ouvre ou relance (started_at = now()) le délai de 30 jours pendant lequel p_inviter_id ne peut pas inviter '
  'p_invitee_id (après un refus ou un retrait). Interne (aucun EXECUTE).';

revoke all on function private.start_contact_invitation_cooldown(uuid, uuid) from public, anon, authenticated;

-- Crée la relation entre deux comptes : les deux lignes de contacts dans la
-- même instruction (clé étrangère réflexive), et efface les délais de
-- réinvitation du couple dans les deux sens (les deux comptes viennent de
-- consentir ; un retrait ultérieur en rouvrira un). Appelée sous le verrou de
-- la paire, par l'acceptation et par l'invitation réciproque. `on conflict`
-- : défense en profondeur (aucune invitation en attente n'existe entre deux
-- contacts). SECURITY INVOKER, aucun EXECUTE.
create function private.create_contact_pair(p_user_a uuid, p_user_b uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  insert into public.contacts (owner_id, contact_id)
  values (p_user_a, p_user_b), (p_user_b, p_user_a)
  on conflict on constraint contacts_pkey do nothing;

  delete from private.contact_invitation_cooldowns as k
  where (k.inviter_id = p_user_a and k.invitee_id = p_user_b)
     or (k.inviter_id = p_user_b and k.invitee_id = p_user_a);
$$;

comment on function private.create_contact_pair(uuid, uuid) is
  'Crée les deux lignes de contacts de {p_user_a, p_user_b} et efface leurs délais de réinvitation dans les '
  'deux sens. Interne : appelée sous le verrou de la paire par l''acceptation et l''invitation réciproque '
  '(aucun EXECUTE).';

revoke all on function private.create_contact_pair(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7. Écritures, par les actions serveur seulement
-- -----------------------------------------------------------------------------

-- Envoi d'une invitation (action serveur de 4b, service_role seulement).
-- L'action serveur tire p_inviter_id et p_session_id du JWT vérifié (jamais du
-- corps de la requête), valide l'entrée par Zod, compte l'IP
-- (public.consume_auth_attempt('contact_invitation', 'ip', …)), appelle cette
-- fonction, envoie l'email sans contenu si un compte est renvoyé (elle lit
-- elle-même son adresse), et répond au client de façon identique dans tous
-- les cas, avec un plancher de durée.
--
-- Cible : exactement un de p_invitee_email (email normalisé en minuscules ;
-- GoTrue stocke les emails en minuscules) ou p_invitee_pseudo (pseudo exact,
-- public.profiles.pseudo). Par les deux voies, la cible doit avoir un profil
-- et être invitable (private.account_is_invitable : email confirmé, non
-- supprimé, non anonyme, hors SSO, non banni).
--
-- Déroulé :
--   1. arguments (22023, message neutre, sans écho) ;
--   2. invitant : pseudo choisi, session liée à un appareil vérifié et compte
--      invitable (private.account_is_invitable, N1) ; 42501 générique sinon ; profil verrouillé en partage (FOR KEY SHARE) contre
--      une suppression concurrente ;
--   3. compteur de l'invitant (20 par 24 h), consommé à CHAQUE appel valide,
--      silencieux compris (23514 au-delà) : le verrouillage ne dépend que du
--      nombre d'appels, jamais des comptes visés ;
--   4. résolution de la cible ; inconnue ou soi-même : NULL ;
--   5. verrou de la paire, puis, dans l'ordre :
--      - suppression des invitations expirées du couple (deux sens) : elles
--        sont traitées comme absentes, et libèrent l'index unique partiel ;
--      - déjà contacts, ou invitation déjà en attente dans ce sens : NULL ;
--      - invitation réciproque en attente (la cible avait invité l'invitant),
--        examinée avant le délai de réinvitation (la cible qui avait refusé ou
--        retiré puis a invité a changé d'avis) :
--          . voie PSEUDO : elle est acceptée, les contacts sont créés, journal
--            contact_invitation_accepted ; NULL (aucun email : une
--            acceptation ne notifie pas, comme accept_contact_invitation) ;
--          . voie EMAIL : cas silencieux, NULL, rien n'est créé ni accepté,
--            l'invitation de la cible reste en attente (voir ci-dessous) ;
--      - délai de réinvitation en cours pour ce couple orienté (refus ou
--        retrait par la cible il y a moins de 30 jours) : NULL ;
--      - sinon : invitation créée, journal contact_invitation_sent, puis
--        email de synthèse de l'invité (un par 24 h) : son identifiant si
--        aucun email ne lui a été attribué dans les 24 h, NULL sinon.
--
-- Pourquoi l'acceptation réciproque est réservée à la voie pseudo
-- (relecture de sécurité 4a, B1) : l'invitant voit déjà l'invitation reçue et
-- le pseudo de son auteur ; l'inviter en retour par ce pseudo ne lui apprend
-- rien. Par email, l'acceptation ferait apparaître un contact dès que
-- l'adresse essayée est celle de l'auteur : en essayant des adresses
-- candidates, l'invitant apprendrait l'email d'un compte (oracle email →
-- compte). La voie email reste donc silencieuse ; l'invitant accepte
-- l'invitation reçue, ou invite par pseudo.
-- Aucune erreur ne dépend de la cible après l'étape 2 : la clé étrangère est
-- protégée par le verrou des deux profils, l'index unique par le verrou de la
-- paire.
create function public.send_contact_invitation(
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

  if private.consume_account_attempt('contact_invitation_email', v_invitee_id) then
    return v_invitee_id;
  end if;
  return null;
end;
$$;

comment on function public.send_contact_invitation(uuid, uuid, text, text) is
  'Envoie une invitation de contact (action serveur, service_role seulement, RPC PostgREST) du compte '
  'p_inviter_id, depuis la session p_session_id (appareil vérifié, pseudo choisi et invitant invitable '
  'exigés : 42501 générique), au compte désigné par exactement un de p_invitee_email (email normalisé, confirmé) ou '
  'p_invitee_pseudo. Renvoie l''identifiant du compte à prévenir par email, ou NULL dans tous les cas '
  'silencieux (compte inconnu, sans profil ou non invitable, soi-même, déjà contact, invitation en attente, '
  'délai de réinvitation de 30 jours après un refus ou un retrait par la cible, invitation réciproque : '
  'acceptée par la voie pseudo, laissée en attente par la voie email ; email de synthèse déjà attribué à '
  'l''invité dans les 24 h). Valeur réservée au serveur : la réponse au client est identique dans tous les cas. '
  '20 appels par 24 h et par invitant (23514, chaque appel valide compté) ; 22023 « paramètres invalides » '
  'pour un argument manquant ou mal formé. Journalise contact_invitation_sent ou contact_invitation_accepted.';

revoke all on function public.send_contact_invitation(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.send_contact_invitation(uuid, uuid, text, text) to service_role;

-- Acceptation par l'invité (action serveur, service_role seulement) : session
-- liée à un appareil vérifié et pseudo choisi exigés (42501 générique ; un
-- pseudo est nécessaire pour être visible de ses contacts). Invitation
-- inconnue, adressée à un autre compte, close, expirée, ou dont l'invitant
-- n'est plus invitable (banni, supprimé en douceur, N1) : même erreur P0002
-- « invitation introuvable » (IDOR : un autre compte ne peut ni l'accepter ni
-- savoir qu'elle existe). Sous le verrou de la paire (et des deux profils,
-- private.lock_contact_pair) : une double
-- acceptation (ou une acceptation concurrente d'un refus) ne crée rien de
-- plus, la seconde trouve l'invitation close (P0002). Renvoie l'identifiant
-- de l'invitant, désormais contact. Aucun email (pas de notification
-- d'acceptation en 4a).
create function public.accept_contact_invitation(
  p_user_id uuid,
  p_session_id uuid,
  p_invitation_id uuid
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_pseudo text;
  v_inviter_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_invitation_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  select p.pseudo into v_pseudo
  from public.profiles as p
  where p.user_id = p_user_id
  for key share;

  if v_pseudo is null or not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Couple de l'invitation, lu avant le verrou (seul l'invitant sert au
  -- verrou) ; tout est revérifié après.
  -- N1 : l'invitation d'un invitant non invitable est introuvable (même
  -- erreur qu'une invitation inconnue).
  select i.inviter_id into v_inviter_id
  from public.contact_invitations as i
  where i.id = p_invitation_id and i.invitee_id = p_user_id
    and private.account_is_invitable(i.inviter_id);

  if v_inviter_id is null then
    raise exception 'invitation introuvable' using errcode = 'no_data_found';
  end if;

  perform private.lock_contact_pair(p_user_id, v_inviter_id);

  -- Revérifié sous verrou (un ban posé entre-temps est pris en compte).
  update public.contact_invitations as i
  set status = 'accepted'
  where i.id = p_invitation_id
    and i.invitee_id = p_user_id
    and i.status = 'pending'
    and i.expires_at > now()
    and private.account_is_invitable(i.inviter_id);

  if not found then
    raise exception 'invitation introuvable' using errcode = 'no_data_found';
  end if;

  perform private.create_contact_pair(p_user_id, v_inviter_id);

  perform private.record_audit_event('contact_invitation_accepted', p_user_id, p_invitation_id);
  return v_inviter_id;
end;
$$;

comment on function public.accept_contact_invitation(uuid, uuid, uuid) is
  'Accepte l''invitation p_invitation_id reçue par p_user_id (action serveur, service_role seulement, RPC '
  'PostgREST), depuis la session p_session_id (appareil vérifié et pseudo choisi exigés : 42501 générique) : '
  'crée les deux lignes de contacts (et efface les délais de réinvitation du couple) et renvoie l''identifiant '
  'de l''invitant. Invitation d''un invitant non invitable (banni, supprimé), inconnue, d''un autre '
  'invité, close ou expirée : P0002 « invitation introuvable » (même message). 22023 « paramètres '
  'invalides » pour un argument NULL. Journalise contact_invitation_accepted.';

revoke all on function public.accept_contact_invitation(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.accept_contact_invitation(uuid, uuid, uuid) to service_role;

-- Refus par l'invité (action serveur, service_role seulement) : appareil
-- vérifié exigé (42501 générique) ; pseudo non exigé (on peut refuser sans en
-- avoir). Mêmes cas P0002 que l'acceptation. Le refus ouvre le délai de 30
-- jours pendant lequel le même invitant ne peut pas réinviter (envoi
-- silencieux, private.contact_invitation_cooldowns) ; l'invitant n'en est
-- pas informé.
create function public.decline_contact_invitation(
  p_user_id uuid,
  p_session_id uuid,
  p_invitation_id uuid
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_inviter_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_invitation_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select i.inviter_id into v_inviter_id
  from public.contact_invitations as i
  where i.id = p_invitation_id and i.invitee_id = p_user_id;

  if v_inviter_id is null then
    raise exception 'invitation introuvable' using errcode = 'no_data_found';
  end if;

  perform private.lock_contact_pair(p_user_id, v_inviter_id);

  update public.contact_invitations as i
  set status = 'declined'
  where i.id = p_invitation_id
    and i.invitee_id = p_user_id
    and i.status = 'pending'
    and i.expires_at > now();

  if not found then
    raise exception 'invitation introuvable' using errcode = 'no_data_found';
  end if;

  perform private.start_contact_invitation_cooldown(v_inviter_id, p_user_id);
  perform private.record_audit_event('contact_invitation_declined', p_user_id, p_invitation_id);
end;
$$;

comment on function public.decline_contact_invitation(uuid, uuid, uuid) is
  'Refuse l''invitation p_invitation_id reçue par p_user_id (action serveur, service_role seulement, RPC '
  'PostgREST), depuis la session p_session_id (appareil vérifié exigé : 42501 générique). Invitation '
  'inconnue, d''un autre invité, close ou expirée : P0002 « invitation introuvable ». 22023 « paramètres '
  'invalides » pour un argument NULL. Le même invitant ne peut pas réinviter pendant 30 jours. Journalise '
  'contact_invitation_declined.';

revoke all on function public.decline_contact_invitation(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.decline_contact_invitation(uuid, uuid, uuid) to service_role;

-- Retrait d'un contact par l'un ou l'autre des deux comptes (action serveur,
-- service_role seulement) : appareil vérifié exigé (42501 générique). Supprime
-- la ligne (p_user_id, p_contact_id) ; la ligne inverse disparaît par la clé
-- étrangère réflexive (ON DELETE CASCADE). Sous le verrou de la paire (et des
-- deux profils, private.lock_contact_pair) : un
-- retrait concurrent d'une acceptation ou d'un autre retrait voit l'état
-- validé. Renvoie true si un contact a été retiré, false s'il n'y en avait
-- pas (idempotente, sans journal). Les clés et le profil de l'ancien contact
-- cessent aussitôt d'être lisibles. Aucune notification.
-- Délai orienté (décision du 2026-11-30) : si A retire B, B ne peut pas
-- réinviter A pendant 30 jours (envoi silencieux) ; A, qui a choisi, peut
-- réinviter B tout de suite.
create function public.remove_contact(
  p_user_id uuid,
  p_session_id uuid,
  p_contact_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_removed integer;
begin
  if p_user_id is null or p_session_id is null or p_contact_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform private.lock_contact_pair(p_user_id, p_contact_id);

  delete from public.contacts as c
  where c.owner_id = p_user_id and c.contact_id = p_contact_id;

  get diagnostics v_removed = row_count;
  if v_removed = 0 then
    return false;
  end if;

  perform private.start_contact_invitation_cooldown(p_contact_id, p_user_id);
  perform private.record_audit_event('contact_removed', p_user_id, p_contact_id);
  return true;
end;
$$;

comment on function public.remove_contact(uuid, uuid, uuid) is
  'Retire le contact p_contact_id du compte p_user_id, dans les deux sens (action serveur, service_role '
  'seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié exigé : 42501 générique). '
  'Renvoie true si la relation existait, false sinon (idempotente). Le contact retiré ne peut pas réinviter '
  'p_user_id pendant 30 jours (l''inverse reste libre). 22023 « paramètres invalides » pour un argument NULL. '
  'Journalise contact_removed (cible : l''autre compte).';

revoke all on function public.remove_contact(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_contact(uuid, uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 8. Purge (planifiée à l'étape 8, comme les autres purges)
-- -----------------------------------------------------------------------------

-- Invitations en attente expirées (déjà traitées comme absentes) et
-- invitations closes, quel que soit leur âge : plus aucune règle ne les lit
-- (le délai après un refus est dans private.contact_invitation_cooldowns). Le
-- journal garde la trace des événements.
create function private.purge_contact_invitations()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from public.contact_invitations as i
    where (i.status = 'pending' and i.expires_at <= now())
       or i.status <> 'pending'
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_contact_invitations() is
  'Supprime les invitations en attente expirées et les invitations closes (acceptées, refusées, annulées), '
  'et renvoie leur nombre (minimisation des données). Idempotente ; destinée à une tâche planifiée '
  '(service_role, étape 8).';

revoke all on function private.purge_contact_invitations() from public, anon, authenticated;
grant execute on function private.purge_contact_invitations() to service_role;

create function private.purge_contact_invitation_cooldowns()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from private.contact_invitation_cooldowns as k
    where k.started_at <= now() - private.contact_invitation_cooldown()
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_contact_invitation_cooldowns() is
  'Supprime les délais de réinvitation échus (30 jours après started_at) et renvoie leur nombre. '
  'Idempotente ; destinée à une tâche planifiée (service_role, étape 8).';

revoke all on function private.purge_contact_invitation_cooldowns() from public, anon, authenticated;
grant execute on function private.purge_contact_invitation_cooldowns() to service_role;
