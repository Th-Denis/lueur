-- =============================================================================
-- Tests des enveloppes des actions serveur (pgTAP), migration
-- 20261129135755_auth_server_wrappers :
--   - droits : EXECUTE pour service_role seulement (droits déclarés et appel
--     réel refusé à anon et authenticated, 42501) ;
--   - listes fermées, vérifiées sur TOUTES les valeurs des enums : couples
--     (opération, sujet) acceptés pour la lecture, le comptage et
--     l'effacement ; événements du journal acceptés ; tout le reste 22023 ;
--   - arguments NULL, valeur inconnue (message neutre, sans écho de la
--     valeur), empreinte qui n'a pas 32 octets : 22023 ;
--   - effet réel : compteur créé, verrouillage lu, compteur effacé dans
--     private.auth_attempts ; ligne de audit.audit_log datée par le serveur ;
--   - les compteurs par compte de pseudo_change, key_backup_delivery et
--     contact_invitation (et contact_invitation_email, étape 4a ; et
--     contact_change, étape 4b, et calendar_change, étape 5b, dont la règle
--     par compte n'est jamais atteinte ; et item_upload, étape 5b, tenu en
--     base par compte et sans règle par IP atteinte ; et item_download,
--     étape 6, tenu en base par compte, compté par IP par la route web ; et
--     notification_settings, étape 7b-1, par IP seulement ; et media_upload, étape
--     8a, par compte seulement, compté par la route de dépôt, jamais effacé ;
--     et security_email, étape 8b-1, par compte et par type d'alerte
--     seulement, compté par le serveur, jamais effacé ; et
--     passkey_backup_change, ADR 0032, tenu en base par compte, compté par
--     l'action serveur par IP seulement ; et item_view, ADR 0038, par compte
--     seulement, compté par l'action serveur, jamais effacé ; et
--     device_transfer, ADR 0047, tenu en base par compte, compté par l'action
--     serveur par IP seulement ; et device_transfer_poll, ADR 0047, PR B,
--     interrogations et annulations, par IP seulement, compté par l'action
--     serveur, jamais effacé), et les compteurs par
--     IP, ne peuvent être ni effacés ni gonflés par une enveloppe ;
--   - consume_auth_attempt (B2) : séquence de 5 essais sign_in/identifier (le
--     5e permis et verrouillant), 6e refusé sans comptage, verrou de ligne
--     pris même en cas de refus (pgrowlocks), verrou échu puis doublé, oubli
--     après 24 h, aucun effet sur les autres sujets.
--
-- Concurrence : pgTAP s'exécute dans une seule session, sans seconde
-- connexion (dblink exigerait des identifiants dans le test et des données
-- validées hors de la transaction annulée). L'atomicité repose sur
-- `select … for update` dans consume_auth_attempt : le test vérifie que ce
-- verrou de ligne est bien pris par la session, y compris quand la tentative
-- est refusée (seul chemin sans écriture, donc seul chemin où le verrou ne
-- viendrait pas d'un UPDATE).
--
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(91);

-- Lecture des verrous de ligne de la session (test d'atomicité de
-- consume_auth_attempt) ; extension annulée avec la transaction.
create extension if not exists pgrowlocks with schema extensions;

-- Empreinte fictive n° p_n : p_len octets identiques (32 par défaut).
create function pg_temp.h(p_n integer, p_len integer default 32)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), p_len), 'hex');
$$;
grant execute on function pg_temp.h(integer, integer) to service_role;

-- Appelle l'enveloppe de tentatives p_function pour un couple et renvoie
-- 'ok' ou le SQLSTATE de l'erreur. Sert à parcourir toutes les valeurs des
-- enums sans écrire un test par couple.
create function pg_temp.attempt_outcome(p_function text, p_action text, p_kind text, p_hash bytea)
returns text
language plpgsql
as $$
begin
  execute format('select public.%I($1, $2, $3)', p_function) using p_action, p_kind, p_hash;
  return 'ok';
exception
  when others then
    return sqlstate;
end;
$$;
grant execute on function pg_temp.attempt_outcome(text, text, text, bytea) to service_role;

-- Même principe pour le journal.
create function pg_temp.event_outcome(p_action text)
returns text
language plpgsql
as $$
begin
  perform public.record_auth_event(p_action, null, null, null);
  return 'ok';
exception
  when others then
    return sqlstate;
end;
$$;
grant execute on function pg_temp.event_outcome(text) to service_role;

-- -----------------------------------------------------------------------------
-- Droits déclarés
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'auth_attempt_retry_after', array['text', 'text', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur auth_attempt_retry_after');
select function_privs_are('public', 'auth_attempt_retry_after', array['text', 'text', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur auth_attempt_retry_after');
select function_privs_are('public', 'auth_attempt_retry_after', array['text', 'text', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur auth_attempt_retry_after');

select function_privs_are('public', 'record_auth_attempt', array['text', 'text', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur record_auth_attempt');
select function_privs_are('public', 'record_auth_attempt', array['text', 'text', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur record_auth_attempt');
select function_privs_are('public', 'record_auth_attempt', array['text', 'text', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur record_auth_attempt');

select function_privs_are('public', 'consume_auth_attempt', array['text', 'text', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur consume_auth_attempt');
select function_privs_are('public', 'consume_auth_attempt', array['text', 'text', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur consume_auth_attempt');
select function_privs_are('public', 'consume_auth_attempt', array['text', 'text', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur consume_auth_attempt');

select function_privs_are('public', 'clear_auth_attempts', array['text', 'text', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur clear_auth_attempts');
select function_privs_are('public', 'clear_auth_attempts', array['text', 'text', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur clear_auth_attempts');
select function_privs_are('public', 'clear_auth_attempts', array['text', 'text', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur clear_auth_attempts');

select function_privs_are('public', 'record_auth_event', array['text', 'uuid', 'uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur record_auth_event');
select function_privs_are('public', 'record_auth_event', array['text', 'uuid', 'uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur record_auth_event');
select function_privs_are('public', 'record_auth_event', array['text', 'uuid', 'uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur record_auth_event');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
   from pg_proc as p
   where p.oid in (
     'public.auth_attempt_retry_after(text, text, bytea)'::regprocedure,
     'public.record_auth_attempt(text, text, bytea)'::regprocedure,
     'public.consume_auth_attempt(text, text, bytea)'::regprocedure,
     'public.clear_auth_attempts(text, text, bytea)'::regprocedure,
     'public.record_auth_event(text, uuid, uuid, bytea)'::regprocedure
   )),
  'les cinq enveloppes sont SECURITY DEFINER avec search_path vide'
);

-- VOLATILE : PostgREST exécute alors l'appel dans une transaction en
-- écriture (une fonction STABLE y serait en lecture seule et ne pourrait pas
-- compter).
select is(
  (select p.provolatile from pg_proc as p
   where p.oid = 'public.consume_auth_attempt(text, text, bytea)'::regprocedure),
  'v'::"char",
  'consume_auth_attempt est VOLATILE'
);

select ok(
  not has_function_privilege('service_role', 'private.server_auth_attempt_is_allowed(text, text, boolean)', 'execute')
    and not has_function_privilege('authenticated', 'private.server_auth_attempt_is_allowed(text, text, boolean)', 'execute')
    and not has_function_privilege('service_role', 'private.server_audit_action_is_allowed(text)', 'execute')
    and not has_function_privilege('authenticated', 'private.server_audit_action_is_allowed(text)', 'execute'),
  'les listes fermées sont internes (aucun EXECUTE pour les rôles de l''API)'
);

-- -----------------------------------------------------------------------------
-- Appel réel refusé à anon et authenticated
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select public.auth_attempt_retry_after('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'anon ne peut pas appeler auth_attempt_retry_after');
select throws_ok($$ select public.record_auth_attempt('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'anon ne peut pas appeler record_auth_attempt');
select throws_ok($$ select * from public.consume_auth_attempt('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'anon ne peut pas appeler consume_auth_attempt');
select throws_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', '\x00'::bytea) $$,
  '42501', null, 'anon ne peut pas appeler clear_auth_attempts');
select throws_ok($$ select public.record_auth_event('sign_in_failed', null, null) $$,
  '42501', null, 'anon ne peut pas appeler record_auth_event');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok($$ select public.auth_attempt_retry_after('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'authenticated ne peut pas appeler auth_attempt_retry_after');
select throws_ok($$ select public.record_auth_attempt('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'authenticated ne peut pas appeler record_auth_attempt');
select throws_ok($$ select * from public.consume_auth_attempt('sign_in', 'ip', '\x00'::bytea) $$,
  '42501', null, 'authenticated ne peut pas appeler consume_auth_attempt');
select throws_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', '\x00'::bytea) $$,
  '42501', null, 'authenticated ne peut pas appeler clear_auth_attempts');
select throws_ok($$ select public.record_auth_event('sign_in_failed', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null) $$,
  '42501', null, 'authenticated ne peut pas appeler record_auth_event');
reset role;
select set_config('request.jwt.claims', '', true);

select is(
  (select count(*) from private.auth_attempts) + (select count(*) from audit.audit_log),
  0::bigint,
  'les appels refusés n''ont rien écrit'
);

-- -----------------------------------------------------------------------------
-- Listes fermées, sur toutes les valeurs des enums (service_role)
-- -----------------------------------------------------------------------------

set local role service_role;

-- Chaque couple reçoit sa propre empreinte : aucun verrouillage ne fausse le
-- résultat d'un couple voisin.
create temporary table attempt_pairs as
  select a.action::text as action, k.kind::text as kind,
         pg_temp.h(row_number() over (order by a.action, k.kind)::integer) as subject_hash
  from unnest(enum_range(null::private.auth_attempt_action)) as a (action)
  cross join unnest(enum_range(null::private.auth_attempt_subject)) as k (kind);

select set_eq(
  $$ select action, kind from attempt_pairs
     where pg_temp.attempt_outcome('auth_attempt_retry_after', action, kind, subject_hash) = 'ok' $$,
  $$ values ('sign_in', 'identifier'), ('sign_in', 'ip'), ('sign_up', 'identifier'), ('sign_up', 'ip'),
            ('password_reset', 'identifier'), ('password_reset', 'ip'),
            ('magic_link', 'identifier'), ('magic_link', 'ip'),
            ('mfa_verify', 'identifier'), ('mfa_verify', 'ip'),
            ('device_verification', 'identifier'), ('device_verification', 'ip'),
            ('pseudo_change', 'ip'), ('key_backup_delivery', 'ip'), ('contact_invitation', 'ip'),
            ('contact_change', 'ip'), ('calendar_change', 'ip'), ('item_download', 'ip'),
            ('notification_settings', 'ip'), ('media_upload', 'identifier'),
            ('security_email', 'identifier'), ('passkey_backup_change', 'ip'),
            ('item_view', 'identifier'), ('device_transfer', 'ip'),
            ('device_transfer_poll', 'ip') $$,
  'auth_attempt_retry_after accepte exactement les couples prévus (pseudo_change, key_backup_delivery et contact_invitation, contact_change, calendar_change, item_download et notification_settings : IP seulement ; media_upload, security_email et item_view : compte seulement ; device_transfer et device_transfer_poll : IP seulement ; contact_invitation_email et item_upload : aucun)'
);
select is(
  (select array_agg(distinct pg_temp.attempt_outcome('auth_attempt_retry_after', action, kind, subject_hash))
   from attempt_pairs
   where (action, kind) in (('pseudo_change', 'identifier'), ('key_backup_delivery', 'identifier'),
                            ('contact_invitation', 'identifier'), ('contact_change', 'identifier'),
                            ('calendar_change', 'identifier'), ('item_download', 'identifier'),
                            ('notification_settings', 'identifier'), ('media_upload', 'ip'),
                            ('security_email', 'ip'), ('passkey_backup_change', 'identifier'),
                            ('item_view', 'ip'), ('device_transfer', 'identifier'),
                            ('device_transfer_poll', 'identifier'))
         or action in ('contact_invitation_email', 'item_upload')),
  array['22023'],
  'auth_attempt_retry_after refuse en 22023 les compteurs par compte tenus en base (pseudo_change, key_backup_delivery, contact_invitation, contact_invitation_email, item_upload, item_download ; contact_change, calendar_change et notification_settings par compte, media_upload, security_email et item_view par IP, device_transfer et device_transfer_poll par compte : règle jamais atteinte)'
);

select set_eq(
  $$ select action, kind from attempt_pairs
     where pg_temp.attempt_outcome('record_auth_attempt', action, kind, subject_hash) = 'ok' $$,
  $$ values ('sign_in', 'identifier'), ('sign_in', 'ip'), ('sign_up', 'identifier'), ('sign_up', 'ip'),
            ('password_reset', 'identifier'), ('password_reset', 'ip'),
            ('magic_link', 'identifier'), ('magic_link', 'ip'),
            ('mfa_verify', 'identifier'), ('mfa_verify', 'ip'),
            ('device_verification', 'identifier'), ('device_verification', 'ip'),
            ('pseudo_change', 'ip'), ('key_backup_delivery', 'ip'), ('contact_invitation', 'ip'),
            ('contact_change', 'ip'), ('calendar_change', 'ip'), ('item_download', 'ip'),
            ('notification_settings', 'ip'), ('media_upload', 'identifier'),
            ('security_email', 'identifier'), ('passkey_backup_change', 'ip'),
            ('item_view', 'identifier'), ('device_transfer', 'ip'),
            ('device_transfer_poll', 'ip') $$,
  'record_auth_attempt accepte exactement les couples prévus (pseudo_change, key_backup_delivery et contact_invitation, contact_change, calendar_change, item_download et notification_settings : IP seulement ; media_upload, security_email et item_view : compte seulement ; device_transfer et device_transfer_poll : IP seulement ; contact_invitation_email et item_upload : aucun)'
);
select is(
  (select array_agg(distinct pg_temp.attempt_outcome('record_auth_attempt', action, kind, subject_hash))
   from attempt_pairs
   where (action, kind) in (('pseudo_change', 'identifier'), ('key_backup_delivery', 'identifier'),
                            ('contact_invitation', 'identifier'), ('contact_change', 'identifier'),
                            ('calendar_change', 'identifier'), ('item_download', 'identifier'),
                            ('notification_settings', 'identifier'), ('media_upload', 'ip'),
                            ('security_email', 'ip'), ('passkey_backup_change', 'identifier'),
                            ('item_view', 'ip'), ('device_transfer', 'identifier'),
                            ('device_transfer_poll', 'identifier'))
         or action in ('contact_invitation_email', 'item_upload')),
  array['22023'],
  'record_auth_attempt refuse en 22023 les compteurs par compte tenus en base (pseudo_change, key_backup_delivery, contact_invitation, contact_invitation_email, item_upload, item_download ; contact_change, calendar_change et notification_settings par compte, media_upload, security_email et item_view par IP, device_transfer et device_transfer_poll par compte : règle jamais atteinte)'
);

select set_eq(
  $$ select action, kind from attempt_pairs
     where pg_temp.attempt_outcome('consume_auth_attempt', action, kind, subject_hash) = 'ok' $$,
  $$ values ('sign_in', 'identifier'), ('sign_in', 'ip'), ('sign_up', 'identifier'), ('sign_up', 'ip'),
            ('password_reset', 'identifier'), ('password_reset', 'ip'),
            ('magic_link', 'identifier'), ('magic_link', 'ip'),
            ('mfa_verify', 'identifier'), ('mfa_verify', 'ip'),
            ('device_verification', 'identifier'), ('device_verification', 'ip'),
            ('pseudo_change', 'ip'), ('key_backup_delivery', 'ip'), ('contact_invitation', 'ip'),
            ('contact_change', 'ip'), ('calendar_change', 'ip'), ('item_download', 'ip'),
            ('notification_settings', 'ip'), ('media_upload', 'identifier'),
            ('security_email', 'identifier'), ('passkey_backup_change', 'ip'),
            ('item_view', 'identifier'), ('device_transfer', 'ip'),
            ('device_transfer_poll', 'ip') $$,
  'consume_auth_attempt accepte exactement les couples de record_auth_attempt'
);
select is(
  (select array_agg(distinct pg_temp.attempt_outcome('consume_auth_attempt', action, kind, subject_hash))
   from attempt_pairs
   where (action, kind) in (('pseudo_change', 'identifier'), ('key_backup_delivery', 'identifier'),
                            ('contact_invitation', 'identifier'), ('contact_change', 'identifier'),
                            ('calendar_change', 'identifier'), ('item_download', 'identifier'),
                            ('notification_settings', 'identifier'), ('media_upload', 'ip'),
                            ('security_email', 'ip'), ('passkey_backup_change', 'identifier'),
                            ('item_view', 'ip'), ('device_transfer', 'identifier'),
                            ('device_transfer_poll', 'identifier'))
         or action in ('contact_invitation_email', 'item_upload')),
  array['22023'],
  'consume_auth_attempt refuse en 22023 les compteurs par compte tenus en base (pseudo_change, key_backup_delivery, contact_invitation, contact_invitation_email, item_upload, item_download ; contact_change, calendar_change et notification_settings par compte, media_upload, security_email et item_view par IP, device_transfer et device_transfer_poll par compte : règle jamais atteinte)'
);

select set_eq(
  $$ select action, kind from attempt_pairs
     where pg_temp.attempt_outcome('clear_auth_attempts', action, kind, subject_hash) = 'ok' $$,
  $$ values ('sign_in', 'identifier'), ('mfa_verify', 'identifier'),
            ('password_reset', 'identifier'), ('magic_link', 'identifier'),
            ('device_verification', 'identifier') $$,
  'clear_auth_attempts accepte exactement sign_in, mfa_verify, password_reset, magic_link et device_verification par identifiant'
);
select is(
  (select array_agg(distinct pg_temp.attempt_outcome('clear_auth_attempts', action, kind, subject_hash))
   from attempt_pairs
   where kind = 'ip' or action in ('sign_up', 'pseudo_change', 'key_backup_delivery',
                                   'contact_invitation', 'contact_invitation_email', 'contact_change',
                                   'item_upload', 'calendar_change', 'item_download',
                                   'notification_settings', 'media_upload',
                                   'security_email', 'passkey_backup_change', 'item_view',
                                   'device_transfer', 'device_transfer_poll')),
  array['22023'],
  'clear_auth_attempts refuse en 22023 toute IP, sign_up, pseudo_change, key_backup_delivery, contact_invitation*, contact_change, item_upload, calendar_change, item_download, notification_settings, media_upload, security_email, passkey_backup_change, item_view, device_transfer et device_transfer_poll'
);

select set_eq(
  $$ select v::text from unnest(enum_range(null::audit.audit_action)) as v
     where pg_temp.event_outcome(v::text) = 'ok' $$,
  $$ values ('sign_up'), ('sign_in_succeeded'), ('sign_in_failed'), ('sign_in_throttled'), ('sign_out'),
            ('password_changed'), ('password_reset_requested'), ('email_change_requested'),
            ('mfa_factor_removed') $$,
  'record_auth_event accepte exactement les neuf événements d''authentification non écrits par la base'
);
select is(
  (select array_agg(distinct pg_temp.event_outcome(v::text))
   from unnest(enum_range(null::audit.audit_action)) as v
   where v::text !~ '^(sign_|password_|email_change_|mfa_factor_removed$)'),
  array['22023'],
  'record_auth_event refuse en 22023 les événements écrits par la base (device_*, key_*, timezone_*, pseudo_changed, mfa_factor_enrolled, mfa_recovery_code_used, contact_*…)'
);

-- -----------------------------------------------------------------------------
-- Valeurs inconnues, NULL, taille d'empreinte
-- -----------------------------------------------------------------------------

-- Message exact : neutre, sans écho de la valeur reçue.
select throws_ok($$ select public.record_auth_attempt('valeur_inconnue', 'ip', pg_temp.h(200)) $$,
  '22023', 'paramètres invalides', 'record_auth_attempt : opération inconnue, message neutre sans la valeur');
select throws_ok($$ select public.auth_attempt_retry_after('sign_in', 'email', pg_temp.h(200)) $$,
  '22023', 'paramètres invalides', 'auth_attempt_retry_after : nature de sujet inconnue, message neutre');
select throws_ok($$ select public.clear_auth_attempts('SIGN_IN', 'identifier', pg_temp.h(200)) $$,
  '22023', 'paramètres invalides', 'clear_auth_attempts : la casse compte, aucune normalisation');
select throws_ok($$ select * from public.consume_auth_attempt('valeur_inconnue', 'ip', pg_temp.h(200)) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt : opération inconnue, message neutre sans la valeur');
select throws_ok($$ select * from public.consume_auth_attempt('sign_in', null, pg_temp.h(200)) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt : nature de sujet NULL refusée, message neutre');
select throws_ok($$ select * from public.consume_auth_attempt('sign_in', 'identifier', null) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt : empreinte NULL refusée');
select throws_ok($$ select * from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(200, 31)) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt : empreinte de 31 octets refusée');
select throws_ok($$ select public.record_auth_event('valeur_inconnue', null, null) $$,
  '22023', 'paramètres invalides', 'record_auth_event : événement inconnu, message neutre sans la valeur');

select throws_ok($$ select public.auth_attempt_retry_after(null, 'ip', pg_temp.h(200)) $$,
  '22023', null, 'auth_attempt_retry_after : opération NULL refusée');
select throws_ok($$ select public.record_auth_attempt('sign_in', null, pg_temp.h(200)) $$,
  '22023', null, 'record_auth_attempt : nature de sujet NULL refusée');
select throws_ok($$ select public.record_auth_attempt('sign_in', 'ip', null) $$,
  '22023', null, 'record_auth_attempt : empreinte NULL refusée');
select throws_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', null) $$,
  '22023', null, 'clear_auth_attempts : empreinte NULL refusée');
select throws_ok($$ select public.record_auth_event(null, null, null) $$,
  '22023', null, 'record_auth_event : événement NULL refusé');

select throws_ok($$ select public.auth_attempt_retry_after('sign_in', 'ip', pg_temp.h(200, 31)) $$,
  '22023', null, 'auth_attempt_retry_after : empreinte de 31 octets refusée');
select throws_ok($$ select public.record_auth_attempt('sign_in', 'ip', pg_temp.h(200, 33)) $$,
  '22023', null, 'record_auth_attempt : empreinte de 33 octets refusée');
select throws_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', ''::bytea) $$,
  '22023', null, 'clear_auth_attempts : empreinte vide refusée');
select throws_ok($$ select public.record_auth_event('sign_in_failed', null, null, pg_temp.h(200, 31)) $$,
  '22023', null, 'record_auth_event : empreinte d''IP de 31 octets refusée (22023, pas 23514)');

reset role;

-- Nettoyage des compteurs créés par le parcours des enums : les tests
-- d'effet partent d'une table vide.
delete from private.auth_attempts;
-- Les neuf événements acceptés pendant le parcours ont bien été journalisés.
select is(
  (select count(*) from audit.audit_log),
  9::bigint,
  'seuls les neuf événements acceptés ont été journalisés pendant le parcours'
);

-- -----------------------------------------------------------------------------
-- Effet réel : compteurs
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.record_auth_attempt('sign_in', 'identifier', pg_temp.h(1)), null::timestamptz,
  'une première tentative ne verrouille pas');
reset role;

select is(
  (select attempt_count from private.auth_attempts
   where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(1)),
  1,
  'record_auth_attempt crée le compteur dans private.auth_attempts (1 tentative)'
);

set local role service_role;
select is(public.auth_attempt_retry_after('sign_in', 'identifier', pg_temp.h(1)), null::timestamptz,
  'auth_attempt_retry_after : NULL tant que le sujet n''est pas verrouillé');
select ok(
  (select bool_and(public.record_auth_attempt('sign_in', 'identifier', pg_temp.h(1)) is null)
   from generate_series(1, 3)),
  'les tentatives 2 à 4 ne verrouillent pas'
);
select is(public.record_auth_attempt('sign_in', 'identifier', pg_temp.h(1)), now() + interval '1 minute',
  'la 5e tentative verrouille 1 minute (règle de private.auth_attempt_policy)');
select is(public.auth_attempt_retry_after('sign_in', 'identifier', pg_temp.h(1)), now() + interval '1 minute',
  'auth_attempt_retry_after renvoie la fin du verrouillage en cours');

select lives_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', pg_temp.h(1)) $$,
  'clear_auth_attempts efface le compteur d''un identifiant après un succès');
select lives_ok($$ select public.clear_auth_attempts('sign_in', 'identifier', pg_temp.h(1)) $$,
  'clear_auth_attempts est idempotente');
select is(public.auth_attempt_retry_after('sign_in', 'identifier', pg_temp.h(1)), null::timestamptz,
  'après effacement, le sujet n''est plus verrouillé');
reset role;

select is(
  (select count(*) from private.auth_attempts where subject_hash = pg_temp.h(1)),
  0::bigint,
  'le compteur a disparu de private.auth_attempts'
);

-- -----------------------------------------------------------------------------
-- consume_auth_attempt : contrôle et comptage atomiques (B2)
-- -----------------------------------------------------------------------------

-- Sujet témoin h(11), compté une fois avant la séquence : il ne doit pas
-- bouger quand h(10) est verrouillé.
set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(11)) $$,
  $$ values (true, null::timestamptz) $$,
  'consume_auth_attempt : une première tentative est permise et ne verrouille pas'
);

-- Règle sign_in/identifier : 5 tentatives par 15 min, verrou d'1 min doublé
-- à chaque récidive (private.auth_attempt_policy).
-- Pourquoi `10 + 0 * g.n` : sans référence à la ligne de la série, le
-- planificateur n'exécute la fonction qu'une fois et réutilise son résultat ;
-- la référence latérale force un appel (donc une tentative) par ligne.
select ok(
  (select bool_and(c.allowed and c.locked_until is null)
   from generate_series(1, 4) as g (n)
   cross join lateral public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10 + 0 * g.n)) as c),
  'consume_auth_attempt : les tentatives 1 à 4 sont permises sans verrou'
);
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10)) $$,
  $$ values (true, now() + interval '1 minute') $$,
  'consume_auth_attempt : la 5e tentative est permise et renvoie le verrou d''1 minute qu''elle déclenche'
);
reset role;

select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10) $$,
  $$ values (0, 1, now() + interval '1 minute') $$,
  'après la 5e tentative : compteur remis à zéro, 1 verrouillage, échéance dans 1 minute'
);

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10)) $$,
  $$ values (false, now() + interval '1 minute') $$,
  'consume_auth_attempt : le 6e essai, pendant le verrou, est refusé avec l''échéance en cours'
);
reset role;

select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10) $$,
  $$ values (0, 1, now() + interval '1 minute') $$,
  'le refus ne compte rien : attempt_count, lockout_count et échéance inchangés'
);

-- Verrou de ligne (atomicité) : sujet h(12) inséré directement, déjà
-- verrouillé. Pourquoi un sujet neuf : une version de ligne écrite par un
-- UPDATE de la transaction peut hériter du verrou FOR UPDATE pris avant lui
-- (héritage interne au moteur), ce qui fausserait le constat « avant ». Une
-- ligne fraîchement insérée n'en porte aucun ; le refus est le seul chemin
-- sans écriture, donc le seul où le verrou ne peut venir que du
-- `select … for update` de consume_auth_attempt.
insert into private.auth_attempts (action, subject_kind, subject_hash, lockout_count, locked_until)
values ('sign_in', 'identifier', pg_temp.h(12), 1, now() + interval '1 hour');

select ok(
  not exists (
    select 1
    from extensions.pgrowlocks('private.auth_attempts') as l
    join private.auth_attempts as a on a.ctid = l.locked_row
    where a.subject_hash = pg_temp.h(12) and 'For Update' = any (l.modes)
  ),
  'avant l''appel, la ligne du sujet verrouillé n''est pas sous FOR UPDATE'
);

-- Appel direct, hors de results_eq : pgTAP y lit le résultat dans un bloc
-- d'exception, donc une sous-transaction dont l'identifiant n'est pas relié au
-- processus par pgrowlocks (colonne pids).
set local role service_role;
create temporary table locked_subject_outcome as
  select c.allowed, c.locked_until
  from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(12)) as c;
reset role;
select results_eq(
  $$ select allowed, locked_until from locked_subject_outcome $$,
  $$ values (false, now() + interval '1 hour') $$,
  'consume_auth_attempt refuse le sujet h(12), verrouillé'
);

select ok(
  exists (
    select 1
    from extensions.pgrowlocks('private.auth_attempts') as l
    join private.auth_attempts as a on a.ctid = l.locked_row
    where a.subject_hash = pg_temp.h(12)
      and 'For Update' = any (l.modes)
      and pg_backend_pid() = any (l.pids)
  ),
  'consume_auth_attempt prend le verrou de ligne FOR UPDATE même quand il refuse (atomicité)'
);

-- Aucun effet sur les autres sujets.
set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(11)) $$,
  $$ values (true, null::timestamptz) $$,
  'un autre identifiant reste permis pendant le verrou de h(10)'
);
reset role;
select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(11) $$,
  $$ values (2, 0, null::timestamptz) $$,
  'le sujet témoin h(11) n''a compté que ses propres tentatives'
);
select is(
  (select count(*) from private.auth_attempts
   where subject_hash = pg_temp.h(10) and (action, subject_kind) <> ('sign_in', 'identifier')),
  0::bigint,
  'la séquence n''a créé aucun compteur pour une autre opération ni pour l''IP de la même empreinte'
);

-- Verrou échu mais historique retenu (moins de 24 h) : la récidive double.
update private.auth_attempts
set locked_until = now() - interval '1 second'
where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10);

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10)) $$,
  $$ values (true, null::timestamptz) $$,
  'verrou échu : la tentative suivante est permise et comptée'
);
reset role;
select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10) $$,
  $$ values (1, 1, null::timestamptz) $$,
  'verrou échu : 1 tentative comptée, le verrouillage passé est retenu'
);
set local role service_role;
select is(
  (select array_agg(c.locked_until order by g.n)
   from generate_series(1, 4) as g (n)
   cross join lateral public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10 + 0 * g.n)) as c),
  array[null, null, null, now() + interval '2 minutes']::timestamptz[],
  'récidive : la 5e tentative de la fenêtre déclenche un verrou doublé (2 minutes)'
);
reset role;

-- Oubli : dernière tentative et fin du verrou datent de plus de 24 h
-- (dates modifiées en tant que propriétaire de la table).
update private.auth_attempts
set last_attempt_at = now() - interval '25 hours',
    window_started_at = now() - interval '25 hours',
    locked_until = now() - interval '24 hours 1 second'
where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10);

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('sign_in', 'identifier', pg_temp.h(10)) $$,
  $$ values (true, null::timestamptz) $$,
  'après 24 h sans tentative ni verrou, la tentative est permise'
);
reset role;
select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action = 'sign_in' and subject_kind = 'identifier' and subject_hash = pg_temp.h(10) $$,
  $$ values (1, 0, null::timestamptz) $$,
  'après 24 h, l''historique est oublié : 1 tentative, aucun verrouillage retenu'
);

-- -----------------------------------------------------------------------------
-- Compteurs protégés : par compte (pseudo_change, key_backup_delivery) et par IP
-- -----------------------------------------------------------------------------

-- Compteurs écrits comme le ferait la base (set_pseudo, deliver_key_backup)
-- et une action serveur (IP).
select private.record_auth_attempt('pseudo_change', 'identifier', pg_temp.h(2));
select private.record_auth_attempt('key_backup_delivery', 'identifier', pg_temp.h(3));
select private.record_auth_attempt('sign_in', 'ip', pg_temp.h(4));

set local role service_role;
select throws_ok($$ select public.clear_auth_attempts('pseudo_change', 'identifier', pg_temp.h(2)) $$,
  '22023', 'paramètres invalides', 'l''enveloppe ne peut pas effacer le compteur pseudo_change par compte');
select throws_ok($$ select public.record_auth_attempt('pseudo_change', 'identifier', pg_temp.h(2)) $$,
  '22023', 'paramètres invalides', 'l''enveloppe ne peut pas gonfler le compteur pseudo_change par compte');
select throws_ok($$ select * from public.consume_auth_attempt('key_backup_delivery', 'identifier', pg_temp.h(3)) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt ne peut pas gonfler le compteur key_backup_delivery par compte');
select throws_ok($$ select public.clear_auth_attempts('key_backup_delivery', 'identifier', pg_temp.h(3)) $$,
  '22023', 'paramètres invalides', 'l''enveloppe ne peut pas effacer le compteur key_backup_delivery par compte');
select throws_ok($$ select public.clear_auth_attempts('sign_in', 'ip', pg_temp.h(4)) $$,
  '22023', 'paramètres invalides', 'l''enveloppe ne peut pas effacer un compteur par IP');
reset role;

select results_eq(
  $$ select action::text, subject_kind::text, attempt_count from private.auth_attempts
     where subject_hash in (pg_temp.h(2), pg_temp.h(3), pg_temp.h(4))
     order by 1, 2 $$,
  $$ values ('key_backup_delivery', 'identifier', 1), ('pseudo_change', 'identifier', 1), ('sign_in', 'ip', 1) $$,
  'les compteurs protégés sont intacts (ni effacés ni incrémentés)'
);

-- -----------------------------------------------------------------------------
-- Effet réel : journal
-- -----------------------------------------------------------------------------

set local role service_role;
create temporary table recorded_event as
  select public.record_auth_event(
    'sign_in_failed', null, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.h(5)
  ) as id;
reset role;

select results_eq(
  $$ select l.actor_id, l.action::text, l.target_id, l.ip_hash, l.created_at
     from audit.audit_log as l join recorded_event as r on r.id = l.id $$,
  $$ values (null::uuid, 'sign_in_failed', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid, pg_temp.h(5), now()) $$,
  'record_auth_event écrit la ligne demandée, datée par le serveur (now()), et renvoie son identifiant'
);

select * from finish();
rollback;
