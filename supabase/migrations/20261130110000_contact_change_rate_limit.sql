-- =============================================================================
-- Migration 20261130110000_contact_change_rate_limit
--
-- But (étape 4b, relecture de sécurité 4b, N1 ; CLAUDE.md règle 13) : limiter
-- le débit de l'acceptation, du refus et du retrait d'un contact
-- (public.accept_contact_invitation, decline_contact_invitation,
-- remove_contact), jusqu'ici sans limite.
--   1. valeur 'contact_change' de private.auth_attempt_action ;
--   2. sa règle dans private.auth_attempt_policy : par IP, 200 opérations par
--      24 h, puis verrou d'1 h doublé à chaque récidive, plafonné à 24 h ;
--   3. le couple ('contact_change', 'ip') dans la liste fermée
--      private.server_auth_attempt_is_allowed (lecture et comptage, jamais
--      effacement) : l'action serveur appelle
--      public.consume_auth_attempt('contact_change', 'ip', …) avant chacune des
--      trois fonctions.
--
-- Pourquoi par IP seulement : ces trois opérations portent sur les propres
-- invitations et contacts du compte, déjà bornés (une invitation en attente
-- par couple orienté, 20 envois par 24 h par invitant, délais de 30 jours) ;
-- la limite vise le martèlement de l'API (sondes, scripts), pas l'usage. Un
-- compteur par compte n'apporterait rien de plus qu'un plafond sur ses
-- propres données, et gênerait un utilisateur qui range ses contacts.
--
-- Pourquoi 200 par 24 h : un utilisateur réel accepte, refuse ou retire au
-- plus quelques dizaines de contacts par jour, même en triant toute sa liste ;
-- 200 laisse de la marge à plusieurs personnes derrière une même IP (foyer,
-- entreprise). Pourquoi 1 h doublé, plafond 24 h (comme magic_link par IP) :
-- un verrou court ne prive pas longtemps une IP partagée ; le doublement à
-- chaque récidive empêche de reprendre aussitôt 200 opérations par heure
-- (la fenêtre repart au verrouillage) : au plus 200 + quelques centaines par
-- jour pour un script obstiné, puis 24 h.
--
-- Règle 'identifier' : aucune enveloppe ne l'atteint (hors liste fermée).
-- Elle est déclarée, aux mêmes valeurs, parce que
-- private.record_auth_attempt lit la règle en `into strict` : un couple
-- (opération, sujet) sans règle ferait échouer tout appel futur au lieu de le
-- limiter, et le test 007 vérifie que chaque couple en a une (même choix que
-- contact_invitation_email par IP).
--
-- Valeur d'enum : comme les précédentes (20261129193216, 20261130100000),
-- Postgres ne sait pas la retirer ; le retour arrière reconstruit le type à
-- l'identique (10 valeurs) et REFUSE de s'exécuter s'il existe un compteur
-- contact_change. La valeur n'est utilisée que dans le corps de
-- private.auth_attempt_policy, créé sans analyse du corps.
--
-- Retour arrière : supabase/rollbacks/20261130110000_contact_change_rate_limit.sql
-- Tests : supabase/tests/030_contact_change_rate_limit.test.sql (pgTAP) ;
-- listes fermées : supabase/tests/022_auth_server_wrappers.test.sql ;
-- politique complète : supabase/tests/007_auth_attempts.test.sql.
-- =============================================================================

alter type private.auth_attempt_action add value 'contact_change';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact (contact_change, par IP).';

-- Règle de contact_change (les autres lignes sont inchangées) : voir l'en-tête.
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
      ('contact_change', 'ip', 200, interval '24 hours', interval '1 hour', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('contact_change', 'ip') en lecture et
-- comptage, jamais en effacement (un succès ne rouvre pas une limite par IP).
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
  '(p_for_clear = false ; contact_invitation et contact_change par IP seulement) ou pour l''effacement '
  '(p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';
