-- =============================================================================
-- Migration 20261129135755_auth_server_wrappers
--
-- But : ouvrir aux actions serveur Next.js (étape 3b) les compteurs de
-- tentatives et le journal de sécurité, par cinq enveloppes de `public`
-- réservées à service_role :
--   1. `public.auth_attempt_retry_after(text, text, bytea)` : fin du
--      verrouillage en cours, ou NULL ;
--   2. `public.record_auth_attempt(text, text, bytea)` : compte une tentative ;
--   3. `public.consume_auth_attempt(text, text, bytea)` : contrôle ET compte
--      une tentative dans une seule transaction, sous verrou de ligne (à
--      préférer avant une opération : 1 puis 2 en deux RPC laissent passer des
--      requêtes parallèles, relecture de sécurité B2) ;
--   4. `public.clear_auth_attempts(text, text, bytea)` : efface le compteur
--      d'un identifiant après une authentification réussie ;
--   5. `public.record_auth_event(text, uuid, uuid, bytea)` : écrit un
--      événement d'authentification dans audit.audit_log.
--
-- Pourquoi des enveloppes dans `public` : PostgREST n'expose que `public`, et
-- les fonctions de `private` (étape 3a) ne doivent pas l'être (décision de
-- Thibaut, 2026-11-29). Les actions serveur les appellent en RPC avec la clé
-- service_role, côté serveur uniquement (CLAUDE.md, règle 4).
--
-- Pourquoi des arguments `text` : PostgREST transmet du JSON. Chaque valeur
-- est comparée à une liste fermée AVANT d'être convertie vers l'enum
-- `private` : une conversion directe d'une valeur inconnue lèverait 22P02 avec
-- la valeur en écho dans le message. Toute valeur hors liste, NULL ou une
-- empreinte qui n'a pas 32 octets lève 22023 (invalid_parameter_value), avec
-- un message neutre identique dans tous les cas.
--
-- Pourquoi des listes fermées plus étroites que les enums (défense en
-- profondeur) : la clé service_role n'est détenue que par le serveur, mais une
-- action serveur boguée ou détournée ne doit pas pouvoir
--   - effacer ou gonfler les compteurs par compte de `pseudo_change` et
--     `key_backup_delivery`, tenus en base par public.set_pseudo et
--     public.deliver_key_backup (seul leur compteur par IP lui revient) ;
--   - effacer un compteur par IP, ni celui de sign_up (un succès d'inscription
--     ne doit pas rouvrir la limite d'inscriptions) ;
--   - écrire dans le journal un événement réservé aux triggers et fonctions de
--     la base (appareils, clés, fuseau, pseudo, inscription abandonnée), ce qui
--     permettrait de fabriquer de fausses traces.
--
-- Pourquoi SECURITY DEFINER : service_role n'a aucun droit sur
-- private.auth_attempts ni sur audit.audit_log ; les fonctions privées
-- appelées sont elles-mêmes SECURITY DEFINER. `search_path = ''` et noms
-- entièrement qualifiés partout.
--
-- Aucune table, aucun type, aucune valeur d'enum créés : la migration est
-- purement additive (fonctions seulement).
--
-- Décisions : ADR 0008 (docs/adr/0008-schema-comptes-cles-appareils.md) et
-- ADR 0009 (docs/adr/0009-authentification-web-serveur.md).
-- Retour arrière : supabase/rollbacks/20261129135755_auth_server_wrappers.sql
-- Tests : supabase/tests/022_auth_server_wrappers.test.sql (pgTAP).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Listes fermées (une seule source de vérité pour les cinq enveloppes)
-- -----------------------------------------------------------------------------

-- Pourquoi `exists` sur une liste de valeurs : un argument NULL ne correspond à
-- aucune ligne et donne false (et non NULL, qu'un `if not …` laisserait passer).
create function private.server_auth_attempt_is_allowed(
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
        -- Compteur par compte tenu en base (set_pseudo, deliver_key_backup) :
        -- seule l'IP est confiée à l'action serveur.
        ('pseudo_change', 'ip', false),
        ('key_backup_delivery', 'ip', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change ni
        -- key_backup_delivery.
        ('sign_in', 'identifier', true),
        ('mfa_verify', 'identifier', true),
        ('password_reset', 'identifier', true),
        ('magic_link', 'identifier', true)
    ) as l (action, subject_kind, for_clear)
    where l.action = p_action
      and l.subject_kind = p_subject_kind
      and l.for_clear = p_for_clear
  );
$$;

comment on function private.server_auth_attempt_is_allowed(text, text, boolean) is
  'Liste fermée des compteurs accessibles aux enveloppes public.*auth_attempt* (actions serveur) : '
  'vrai si le couple (opération, nature du sujet) est permis pour la lecture et le comptage '
  '(p_for_clear = false) ou pour l''effacement (p_for_clear = true). Faux pour toute valeur inconnue '
  'ou NULL. Interne (aucun EXECUTE).';

revoke all on function private.server_auth_attempt_is_allowed(text, text, boolean) from public, anon, authenticated;

-- Seuls les événements d'authentification sont écrits par les actions
-- serveur ; aucun d'eux n'est écrit par un trigger ou une fonction de la base
-- (vérifié sur la migration 20261128214349). Les autres valeurs de
-- audit.audit_action restent réservées à la base.
create function private.server_audit_action_is_allowed(p_action text)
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
        ('sign_up'),
        ('sign_in_succeeded'),
        ('sign_in_failed'),
        ('sign_in_throttled'),
        ('sign_out'),
        ('password_changed'),
        ('password_reset_requested'),
        ('email_change_requested'),
        ('mfa_factor_enrolled'),
        ('mfa_factor_removed')
    ) as l (action)
    where l.action = p_action
  );
$$;

comment on function private.server_audit_action_is_allowed(text) is
  'Liste fermée des événements que public.record_auth_event (actions serveur) peut journaliser : les '
  'dix événements d''authentification. Faux pour les événements écrits par la base (device_*, key_*, '
  'signup_reset, user_keys_published, timezone_*, pseudo_changed), pour toute valeur inconnue ou '
  'NULL. Interne (aucun EXECUTE).';

revoke all on function private.server_audit_action_is_allowed(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Enveloppes des compteurs de tentatives
-- -----------------------------------------------------------------------------

-- STABLE comme la fonction enveloppée : PostgREST l'exécute alors dans une
-- transaction en lecture seule.
create function public.auth_attempt_retry_after(
  p_action text,
  p_subject_kind text,
  p_subject_hash bytea
)
returns timestamptz
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.server_auth_attempt_is_allowed(p_action, p_subject_kind, false)
    or p_subject_hash is null
    or octet_length(p_subject_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return private.auth_attempt_retry_after(
    p_action::private.auth_attempt_action,
    p_subject_kind::private.auth_attempt_subject,
    p_subject_hash
  );
end;
$$;

comment on function public.auth_attempt_retry_after(text, text, bytea) is
  'Enveloppe de private.auth_attempt_retry_after pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : fin du verrouillage en cours pour ce sujet, ou NULL. Opérations sign_in, sign_up, '
  'password_reset, magic_link, mfa_verify (identifier ou ip), pseudo_change et key_backup_delivery '
  '(ip seulement) ; empreinte de 32 octets. 22023 (message neutre, sans la valeur) sinon. Avant une '
  'opération, préférer public.consume_auth_attempt : lire ici puis compter par un second RPC laisse '
  'passer des requêtes parallèles.';

revoke all on function public.auth_attempt_retry_after(text, text, bytea) from public, anon, authenticated;
grant execute on function public.auth_attempt_retry_after(text, text, bytea) to service_role;

create function public.record_auth_attempt(
  p_action text,
  p_subject_kind text,
  p_subject_hash bytea
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not private.server_auth_attempt_is_allowed(p_action, p_subject_kind, false)
    or p_subject_hash is null
    or octet_length(p_subject_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return private.record_auth_attempt(
    p_action::private.auth_attempt_action,
    p_subject_kind::private.auth_attempt_subject,
    p_subject_hash
  );
end;
$$;

comment on function public.record_auth_attempt(text, text, bytea) is
  'Enveloppe de private.record_auth_attempt pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : compte une tentative et renvoie la fin du verrouillage qu''elle déclenche, ou NULL. '
  'Mêmes opérations que public.auth_attempt_retry_after : le compteur par compte de pseudo_change et '
  'key_backup_delivery, tenu en base, ne peut pas être gonflé. 22023 (message neutre) sinon. Avant une '
  'opération, préférer public.consume_auth_attempt, qui contrôle et compte atomiquement.';

revoke all on function public.record_auth_attempt(text, text, bytea) from public, anon, authenticated;
grant execute on function public.record_auth_attempt(text, text, bytea) to service_role;

-- Pourquoi une fonction de plus (relecture de sécurité, B2) : avec
-- auth_attempt_retry_after (lecture) puis record_auth_attempt (comptage), deux
-- RPC séparés, N requêtes parallèles passent toutes le contrôle avant que la
-- première soit comptée, et contournent le verrouillage progressif.
-- consume_auth_attempt contrôle ET compte dans une seule transaction, sous le
-- verrou de la ligne du sujet : les requêtes simultanées pour un même sujet
-- sont sérialisées, et chacune voit le compteur laissé par la précédente.
--
-- Atomicité, pas à pas :
--   1. `insert … on conflict do nothing` crée la ligne si elle manque. Si une
--      autre transaction l'insère au même moment, celle-ci attend sa fin
--      (insertion spéculative), puis ne fait rien ;
--   2. `select … for update` prend le verrou de la ligne : toute autre
--      transaction qui la vise attend notre COMMIT, puis relit la version
--      validée (READ COMMITTED relit la dernière version après l'attente) ;
--   3. verrouillé (`locked_until > now()`) : refus, rien n'est compté ;
--   4. sinon, private.record_auth_attempt compte la tentative, dans la même
--      transaction : son propre `for update` porte sur une ligne que nous
--      tenons déjà (aucune attente, aucun interblocage), et la règle de
--      comptage reste à un seul endroit.
-- La N-ième tentative, celle qui déclenche le verrou, est permise
-- (allowed = true, locked_until = échéance) : même sémantique que
-- record_auth_attempt.
--
-- Pourquoi un `select` sans `strict` : si private.clear_auth_attempts
-- supprime la ligne entre l'insertion et le verrou, `for update` ne trouve
-- rien, v_locked_until reste NULL et record_auth_attempt recrée le compteur ;
-- la tentative est comptée, jamais perdue.
--
-- Pourquoi `returns table` : PostgREST renvoie un tableau d'une ligne,
-- explicite pour l'appelant ({ allowed, locked_until }). Les colonnes de
-- sortie sont des variables PL/pgSQL : toutes les colonnes de table sont donc
-- qualifiées par leur alias pour éviter toute ambiguïté.
create function public.consume_auth_attempt(
  p_action text,
  p_subject_kind text,
  p_subject_hash bytea
)
returns table (allowed boolean, locked_until timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_action private.auth_attempt_action;
  v_subject_kind private.auth_attempt_subject;
  v_locked_until timestamptz;
begin
  if not private.server_auth_attempt_is_allowed(p_action, p_subject_kind, false)
    or p_subject_hash is null
    or octet_length(p_subject_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Conversion sûre : la valeur appartient à la liste fermée, donc à l'enum.
  v_action := p_action::private.auth_attempt_action;
  v_subject_kind := p_subject_kind::private.auth_attempt_subject;

  insert into private.auth_attempts as a (action, subject_kind, subject_hash)
  values (v_action, v_subject_kind, p_subject_hash)
  on conflict on constraint auth_attempts_pkey do nothing;

  select a.locked_until
  into v_locked_until
  from private.auth_attempts as a
  where a.action = v_action
    and a.subject_kind = v_subject_kind
    and a.subject_hash = p_subject_hash
  for update;

  if v_locked_until > now() then
    -- Verrouillé : refus sans comptage (le verrou ne s'allonge pas).
    allowed := false;
    locked_until := v_locked_until;
  else
    allowed := true;
    locked_until := private.record_auth_attempt(v_action, v_subject_kind, p_subject_hash);
  end if;

  return next;
end;
$$;

comment on function public.consume_auth_attempt(text, text, bytea) is
  'Contrôle et comptage atomiques d''une tentative pour les actions serveur (service_role seulement, RPC '
  'PostgREST), à appeler AVANT l''opération : sous le verrou de la ligne du sujet (select … for update), '
  'renvoie allowed = false et la fin du verrouillage en cours, sans rien compter, si le sujet est '
  'verrouillé ; sinon compte la tentative (logique de private.record_auth_attempt) et renvoie allowed = '
  'true et la fin du verrouillage que cette tentative déclenche, ou NULL. Les requêtes simultanées pour '
  'un même sujet sont sérialisées (B2). Mêmes couples que public.record_auth_attempt ; empreinte de 32 '
  'octets. 22023 (message neutre) sinon. Une seule ligne renvoyée.';

revoke all on function public.consume_auth_attempt(text, text, bytea) from public, anon, authenticated;
grant execute on function public.consume_auth_attempt(text, text, bytea) to service_role;

create function public.clear_auth_attempts(
  p_action text,
  p_subject_kind text,
  p_subject_hash bytea
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not private.server_auth_attempt_is_allowed(p_action, p_subject_kind, true)
    or p_subject_hash is null
    or octet_length(p_subject_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  perform private.clear_auth_attempts(
    p_action::private.auth_attempt_action,
    p_subject_kind::private.auth_attempt_subject,
    p_subject_hash
  );
end;
$$;

comment on function public.clear_auth_attempts(text, text, bytea) is
  'Enveloppe de private.clear_auth_attempts pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : efface le compteur d''un identifiant après une authentification réussie (sign_in, '
  'mfa_verify, password_reset, magic_link). Jamais un compteur par IP, ni sign_up, pseudo_change ou '
  'key_backup_delivery ; empreinte de 32 octets. 22023 (message neutre) sinon. Idempotente.';

revoke all on function public.clear_auth_attempts(text, text, bytea) from public, anon, authenticated;
grant execute on function public.clear_auth_attempts(text, text, bytea) to service_role;

-- -----------------------------------------------------------------------------
-- 3. Enveloppe du journal de sécurité
-- -----------------------------------------------------------------------------

-- Pourquoi valider ip_hash ici alors que la table a son CHECK : la contrainte
-- lèverait 23514 avec son nom ; l'appelant reçoit plutôt la même erreur 22023
-- que pour tout autre argument invalide. La date reste celle du serveur
-- (trigger set_created_at de audit.audit_log) : aucun argument ne la porte.
create function public.record_auth_event(
  p_action text,
  p_actor_id uuid,
  p_target_id uuid,
  p_ip_hash bytea default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not private.server_audit_action_is_allowed(p_action)
    or (p_ip_hash is not null and octet_length(p_ip_hash) <> 32) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return private.record_audit_event(
    p_action::audit.audit_action,
    p_actor_id,
    p_target_id,
    p_ip_hash
  );
end;
$$;

comment on function public.record_auth_event(text, uuid, uuid, bytea) is
  'Enveloppe de private.record_audit_event pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : journalise un événement d''authentification (sign_up, sign_in_succeeded, '
  'sign_in_failed, sign_in_throttled, sign_out, password_changed, password_reset_requested, '
  'email_change_requested, mfa_factor_enrolled, mfa_factor_removed) et renvoie son identifiant. '
  'Les événements écrits par la base sont refusés ; ip_hash NULL ou 32 octets. 22023 (message '
  'neutre) sinon. Date toujours celle du serveur.';

revoke all on function public.record_auth_event(text, uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.record_auth_event(text, uuid, uuid, bytea) to service_role;
