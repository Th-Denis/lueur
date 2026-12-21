-- =============================================================================
-- Tests de la durée de vie des sessions (migration 20261221100000, ADR 0050,
-- ASVS 7.1.1, 7.3.1, 7.3.2 ; pgTAP) :
--   1. structure et droits : constantes (2 160 h, 720 h, 2 h), volatilités,
--      SECURITY DEFINER de la purge, aucun EXECUTE pour les rôles de l'API
--      sur les nouvelles fonctions, droits de current_session_is_active_device
--      inchangés, colonne expired_sessions en dernier dans
--      run_maintenance_purges, droit DELETE de postgres sur les tables de
--      GoTrue (hypothèse Supabase Cloud) ;
--   2. private.session_expires_at : plus proche des deux échéances, replis
--      refreshed_at → updated_at → created_at, created_at NULL (repli), aucune
--      date (infinity : sessions des fixtures), refreshed_at lu comme de
--      l'UTC et durées exactes quel que soit TimeZone ;
--   3. contrôle d'accès (private.current_session_is_active_device, RLS, et
--      private.session_has_verified_device) : 89 j / 90 j / 91 j, inactivité
--      29 j / 30 j / 31 j par chaque repli, frontières à la microseconde,
--      autre compte intact ;
--   4. purge (private.purge_expired_sessions par run_maintenance_purges) :
--      marge de 2 heures (purgée à 90 j - 2 h alors que la RLS l'accepte
--      encore), seules les sessions expirées partent, cascades refresh_tokens
--      et mfa_amr_claims, appareil détaché sans erreur, session sans aucune
--      date (fixture) conservée, aucun journal, idempotence, lots de 1 000,
--      échec isolé dans run_maintenance_purges
--      (autres purges faites, expired_sessions NULL, sans détail d'erreur) ;
--   5. appel direct de la purge refusé à anon, authenticated et service_role.
--
-- Comptes fictifs : A (55aa…), sessions a1 (appareil da1, vérifié) et
-- sessions sans appareil pour la purge ; B (55bb…), session b1 (appareil
-- db1, vérifié). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(52);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

-- Sessions déjà expirables dans la base locale (données d'e2e anciennes) :
-- purgées d'abord, pour que les comptes renvoyés ne portent que sur ce
-- fichier (annulé à la fin).
do $$
begin
  while private.purge_expired_sessions() > 0 loop
  end loop;
end;
$$;

insert into auth.users (id, email) values
  ('55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a55@example.test'),
  ('55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b55@example.test');
insert into public.profiles (user_id, timezone) values
  ('55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris');
insert into auth.sessions (id, user_id) values
  ('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', '55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

select set_config('request.jwt.claims', '{"session_id":"55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('55d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select set_config('request.jwt.claims', '{"session_id":"55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('55dbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', '55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
select set_config('request.jwt.claims', '', true);
select public.mark_device_verified(user_id, session_id)
from public.devices
where id in ('55d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', '55dbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb');

-- Donnée sensible de A, lisible seulement depuis une session valide (RLS).
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('055aaaaa-0000-7000-8000-000000000001', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('055aaaaa-0000-7000-8000-000000000001', decode('01' || repeat('aa', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');

-- Refresh tokens et claims amr de GoTrue (user_id en texte, comme dans le
-- schéma auth).
insert into auth.refresh_tokens (token, user_id, session_id, revoked) values
  ('rt55-a1-1', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', false),
  ('rt55-a1-2', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', true),
  ('rt55-b1-1', '55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', false);
insert into auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) values
  ('055aaaaa-0000-7000-8000-00000000a001', '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', now(), now(), 'password'),
  ('055aaaaa-0000-7000-8000-00000000b001', '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', now(), now(), 'password');

-- Donne à une session les âges voulus : ouverture il y a p_created_ago,
-- dernière modification il y a p_updated_ago, dernier renouvellement il y a
-- p_refreshed_ago (NULL : colonne à NULL). refreshed_at est écrit comme
-- GoTrue : heure UTC sans fuseau.
create function pg_temp.age_session(
  p_session_id uuid,
  p_created_ago interval,
  p_updated_ago interval,
  p_refreshed_ago interval
)
returns void
language sql
as $$
  update auth.sessions
  set created_at = now() - p_created_ago,
      updated_at = now() - p_updated_ago,
      refreshed_at = (now() - p_refreshed_ago) at time zone 'UTC'
  where id = p_session_id;
$$;

-- Résultat de private.current_session_is_active_device() pour le JWT de A
-- sur la session a1 (la fonction ne dépend que des claims, pas du rôle).
create function pg_temp.a1_is_valid()
returns boolean
language plpgsql
as $$
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated',
                      'session_id', '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1')::text,
    true);
  return private.current_session_is_active_device();
end;
$$;
grant execute on function pg_temp.a1_is_valid() to authenticated;

create function pg_temp.b1_is_valid()
returns boolean
language plpgsql
as $$
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', '55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'role', 'authenticated',
                      'session_id', '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1')::text,
    true);
  return private.current_session_is_active_device();
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select private.session_max_lifetime(), private.session_inactivity_timeout(), private.session_purge_margin() $$,
  $$ values (interval '2160 hours', interval '720 hours', interval '2 hours') $$,
  'constantes : 90 jours (2 160 h), 30 jours (720 h), marge de 2 heures');
select ok(
  (select bool_and(not p.prosecdef and p.proconfig @> array['search_path=""']
                   and p.provolatile = case when p.oid = 'private.session_expires_at(timestamptz, timestamptz, timestamp)'::regprocedure
                                            then 's' else 'i' end)
   from pg_proc as p
   where p.oid in ('private.session_max_lifetime()'::regprocedure,
                   'private.session_inactivity_timeout()'::regprocedure,
                   'private.session_purge_margin()'::regprocedure,
                   'private.session_expires_at(timestamptz, timestamptz, timestamp)'::regprocedure)),
  'constantes IMMUTABLE, session_expires_at STABLE ; SECURITY INVOKER, search_path vide');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p where p.oid = 'private.purge_expired_sessions()'::regprocedure),
  'purge_expired_sessions : SECURITY DEFINER, search_path vide, VOLATILE');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'private.current_session_is_active_device()'::regprocedure),
  'current_session_is_active_device reste SECURITY DEFINER, STABLE, search_path vide');
select ok(
  (select not p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'private.session_has_verified_device(uuid, uuid)'::regprocedure),
  'session_has_verified_device reste SECURITY INVOKER, STABLE, search_path vide');
select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['private.session_max_lifetime()', 'private.session_inactivity_timeout()',
                     'private.session_purge_margin()',
                     'private.session_expires_at(timestamptz, timestamptz, timestamp)',
                     'private.purge_expired_sessions()',
                     'private.session_has_verified_device(uuid, uuid)']) as f),
  'nouvelles fonctions et session_has_verified_device : aucun EXECUTE pour les rôles de l''API');
select ok(
  has_function_privilege('authenticated', 'private.current_session_is_active_device()', 'execute')
    and not has_function_privilege('anon', 'private.current_session_is_active_device()', 'execute'),
  'current_session_is_active_device : droits inchangés (authenticated pour la RLS, pas anon)');
select is(
  pg_get_function_result('public.run_maintenance_purges()'::regprocedure),
  'TABLE(audit_events bigint, auth_attempts bigint, released_pseudos bigint, contact_invitations bigint, '
  'contact_invitation_cooldowns bigint, calendars bigint, pending_items bigint, security_signal_counts bigint, '
  'device_transfers bigint, expired_sessions bigint, download_volume_buckets bigint)',
  'run_maintenance_purges : colonne expired_sessions ajoutée après device_transfers (download_volume_buckets, '
  'ADR 0051, en dernier depuis la migration 20261221203045)');
select ok(
  has_table_privilege('postgres', 'auth.sessions', 'delete')
    and has_table_privilege('postgres', 'auth.refresh_tokens', 'delete')
    and has_table_privilege('postgres', 'auth.mfa_amr_claims', 'delete'),
  'postgres (propriétaire de la purge) a DELETE sur auth.sessions et les tables en cascade (hypothèse Cloud)');

-- -----------------------------------------------------------------------------
-- 2. private.session_expires_at
-- -----------------------------------------------------------------------------

select is(
  private.session_expires_at(timestamptz '2026-01-01 00:00+00', timestamptz '2026-02-01 00:00+00',
                             timestamp '2026-02-10 00:00'),
  timestamptz '2026-03-12 00:00+00',
  'inactivité plus proche : dernier renouvellement + 720 h');
select is(
  private.session_expires_at(timestamptz '2026-01-01 00:00+00', timestamptz '2026-03-25 00:00+00',
                             timestamp '2026-03-25 00:00'),
  timestamptz '2026-04-01 00:00+00',
  'durée maximale plus proche : ouverture + 2 160 h, même renouvelée la veille');
select is(
  private.session_expires_at(timestamptz '2026-01-01 00:00+00', timestamptz '2026-01-20 00:00+00', null),
  timestamptz '2026-02-19 00:00+00',
  'refreshed_at NULL : repli sur updated_at');
select is(
  private.session_expires_at(timestamptz '2026-01-01 00:00+00', null, null),
  timestamptz '2026-01-31 00:00+00',
  'refreshed_at et updated_at NULL : repli sur created_at');
select results_eq(
  $$ select private.session_expires_at(null, timestamptz '2026-01-20 00:00+00', timestamp '2026-01-20 00:00'),
            private.session_expires_at(null, null, null) $$,
  $$ values (timestamptz '2026-02-19 00:00+00', 'infinity'::timestamptz) $$,
  'created_at NULL : ouverture repliée sur updated_at ; aucune date : infinity (jamais écrit par GoTrue)');

-- refreshed_at lu comme de l'UTC, et durées en heures exactes, quel que soit
-- le fuseau de la connexion (ici Paris, à travers le changement d'heure du
-- 29 mars 2026).
set local timezone = 'Europe/Paris';
select results_eq(
  $$ select private.session_expires_at(timestamptz '2026-03-01 00:00+00', null, timestamp '2026-03-10 12:00'),
            private.session_expires_at(timestamptz '2026-01-15 00:00+00', null, timestamp '2026-04-10 00:00') $$,
  $$ values (timestamptz '2026-04-09 12:00+00', timestamptz '2026-04-15 00:00+00') $$,
  'TimeZone Europe/Paris : refreshed_at interprété en UTC, 720 h et 2 160 h exactes malgré le changement d''heure');
set local timezone = 'UTC';

-- -----------------------------------------------------------------------------
-- 3. Contrôle d'accès
-- -----------------------------------------------------------------------------

select is(pg_temp.a1_is_valid(), true, 'session neuve liée à un appareil vérifié : valide');

-- Durée maximale (renouvelée il y a une heure : active).
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '89 days', '1 hour', '1 hour');
select is(pg_temp.a1_is_valid(), true, 'ouverte il y a 89 jours, active : valide');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '2160 hours', '1 hour', '1 hour');
select is(pg_temp.a1_is_valid(), false, 'ouverte il y a 90 jours exactement : refusée (frontière)');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', interval '2160 hours' - interval '1 microsecond',
                           '1 hour', '1 hour');
select is(pg_temp.a1_is_valid(), true, 'ouverte il y a 90 jours moins 1 µs : encore valide (frontière)');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '91 days', '1 hour', '1 hour');
select is(pg_temp.a1_is_valid(), false, 'ouverte il y a 91 jours, pourtant active : refusée');

-- Inactivité par refreshed_at.
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '29 days', '29 days');
select is(pg_temp.a1_is_valid(), true, 'renouvelée il y a 29 jours : valide');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '720 hours', '720 hours');
select is(pg_temp.a1_is_valid(), false, 'renouvelée il y a 30 jours exactement : refusée (frontière)');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '31 days', '31 days');
select is(pg_temp.a1_is_valid(), false, 'renouvelée il y a 31 jours : refusée');

-- Repli sur updated_at (jamais renouvelée).
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '29 days', null);
select is(pg_temp.a1_is_valid(), true, 'refreshed_at NULL, modifiée il y a 29 jours : valide');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '31 days', null);
select is(pg_temp.a1_is_valid(), false, 'refreshed_at NULL, modifiée il y a 31 jours : refusée');

-- Repli sur created_at.
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '29 days', null, null);
select is(pg_temp.a1_is_valid(), true, 'refreshed_at et updated_at NULL, ouverte il y a 29 jours : valide');
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '31 days', null, null);
select is(pg_temp.a1_is_valid(), false, 'refreshed_at et updated_at NULL, ouverte il y a 31 jours : refusée');

-- refreshed_at prime sur updated_at (repli seulement s'il est NULL).
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '1 day', '31 days');
select is(pg_temp.a1_is_valid(), false,
  'renouvelée il y a 31 jours, modifiée hier : refusée (refreshed_at prime)');

-- Jumelle des actions serveur : même règle.
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '91 days', '1 hour', '1 hour');
select results_eq(
  $$ select private.session_has_verified_device('55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'),
            private.session_has_verified_device('55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  $$ values (false, true) $$,
  'session_has_verified_device : session de 91 jours refusée, session neuve de B acceptée');

-- Effet sur la RLS : données sensibles invisibles depuis une session inactive.
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '31 days', '31 days');
set local role authenticated;
select pg_temp.a1_is_valid();
select is((select count(*) from public.user_key_backups), 0::bigint,
  'RLS : session inactive depuis 31 jours, la sauvegarde de A est invisible');
reset role;
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '60 days', '1 hour', '1 hour');
set local role authenticated;
select pg_temp.a1_is_valid();
select is((select count(*) from public.user_key_backups), 1::bigint,
  'RLS : la même session renouvelée il y a une heure relit la sauvegarde');
reset role;

-- Autre compte intact pendant que A est refusé.
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '91 days', '1 hour', '1 hour');
select results_eq(
  $$ select pg_temp.a1_is_valid(), pg_temp.b1_is_valid() $$,
  $$ values (false, true) $$,
  'session expirée de A refusée, session neuve de B toujours valide');

-- -----------------------------------------------------------------------------
-- 4. Purge
-- -----------------------------------------------------------------------------

-- a1 à 90 jours moins 2 heures : la RLS l'accepte encore, la purge la prend
-- (marge de 2 heures : GoTrue la refusera avant la RLS).
select pg_temp.age_session('55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', interval '2160 hours' - interval '2 hours',
                           '1 minute', '1 minute');
select is(pg_temp.a1_is_valid(), true,
  'ouverte il y a 90 jours moins 2 heures : la RLS l''accepte encore (la purge la prendra)');
select set_config('request.jwt.claims', '', true);

-- Sessions sans appareil de A, aux frontières de la purge.
insert into auth.sessions (id, user_id) values
  ('55c00001-0000-4000-8000-000000000001', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), -- max, gardée
  ('55c00002-0000-4000-8000-000000000002', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), -- inactive, purgée
  ('55c00003-0000-4000-8000-000000000003', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), -- inactive, gardée
  ('55c00004-0000-4000-8000-000000000004', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), -- updated_at ancien
  ('55c00005-0000-4000-8000-000000000005', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), -- created_at ancien
  ('55c00006-0000-4000-8000-000000000006', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'); -- created_at NULL, updated_at ancien
select pg_temp.age_session('55c00001-0000-4000-8000-000000000001',
                           interval '2160 hours' - interval '2 hours' - interval '1 microsecond', '1 minute', '1 minute');
select pg_temp.age_session('55c00002-0000-4000-8000-000000000002', '40 days',
                           interval '720 hours' - interval '2 hours', interval '720 hours' - interval '2 hours');
select pg_temp.age_session('55c00003-0000-4000-8000-000000000003', '40 days',
                           interval '720 hours' - interval '2 hours' - interval '1 microsecond',
                           interval '720 hours' - interval '2 hours' - interval '1 microsecond');
select pg_temp.age_session('55c00004-0000-4000-8000-000000000004', '40 days', '31 days', null);
select pg_temp.age_session('55c00005-0000-4000-8000-000000000005', '31 days', null, null);
select pg_temp.age_session('55c00006-0000-4000-8000-000000000006', null, '31 days', null);

create temporary table audit_before as select count(*) as n from audit.audit_log;

set local role service_role;
create temporary table purge_run as select * from public.run_maintenance_purges();
reset role;

select is((select expired_sessions from purge_run), 5::bigint,
  'run_maintenance_purges : expired_sessions compte les 5 sessions expirées ou à moins de 2 heures de l''être');
select set_eq(
  $$ select id from auth.sessions where user_id in ('55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '55bbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') $$,
  $$ values ('55c00001-0000-4000-8000-000000000001'::uuid), ('55c00003-0000-4000-8000-000000000003'::uuid),
            ('55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'::uuid) $$,
  'seules restent les sessions à plus de 2 heures de leur fin de vie (frontières à 1 µs) et celle de B');
select results_eq(
  $$ select (select count(*) from auth.refresh_tokens where session_id = '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'),
            (select count(*) from auth.refresh_tokens where session_id = '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  $$ values (0::bigint, 1::bigint) $$,
  'cascade GoTrue : refresh tokens de la session purgée supprimés, ceux de B conservés');
select results_eq(
  $$ select (select count(*) from auth.mfa_amr_claims where session_id = '55a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'),
            (select count(*) from auth.mfa_amr_claims where session_id = '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  $$ values (0::bigint, 1::bigint) $$,
  'cascade GoTrue : claims amr de la session purgée supprimés, ceux de B conservés');
select results_eq(
  $$ select session_id, revoked_at, verified_at is not null from public.devices
     where id = '55d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  $$ values (null::uuid, null::timestamptz, true) $$,
  'appareil de la session purgée : détaché (session_id NULL) sans erreur, ni révoqué ni supprimé');
select is(
  (select session_id from public.devices where id = '55dbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb'),
  '55b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'::uuid,
  'appareil de B toujours lié à sa session');
select is((select count(*) from audit.audit_log), (select n from audit_before),
  'aucun événement d''audit écrit par la purge des sessions');
select is(private.purge_expired_sessions(), 0::bigint, 'second passage : plus rien à purger (idempotente)');

-- Lots de 1 000.
insert into auth.sessions (id, user_id, created_at)
select gen_random_uuid(), '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', now() - interval '100 days'
from generate_series(1, 1001);
select is(private.purge_expired_sessions(), 1000::bigint, 'lots : au plus 1 000 sessions par appel');
select is(private.purge_expired_sessions(), 1::bigint, 'lots : le reste part à l''appel suivant');
select is(private.purge_expired_sessions(), 0::bigint, 'lots : puis plus rien');

-- Isolement dans run_maintenance_purges : la purge des sessions est
-- remplacée (dans cette transaction seulement) par une version qui supprime
-- une session expirée puis échoue en 42501, comme si le droit DELETE manquait
-- sur Supabase Cloud. Les autres purges doivent être faites et comptées, la
-- suppression de la purge échouée défaite, expired_sessions NULL.
insert into auth.sessions (id, user_id, created_at) values
  ('55c00007-0000-4000-8000-000000000007', '55aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', now() - interval '100 days');
insert into private.security_signal_counts (signal, bucket_start, signal_count) values
  ('item_access_refused',
   date_bin('5 minutes', now() - interval '8 days', timestamptz '2000-01-01 00:00:00+00'), 3);

create or replace function private.purge_expired_sessions()
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  delete from auth.sessions where id = '55c00007-0000-4000-8000-000000000007';
  raise exception 'permission refusée (simulée)' using errcode = 'insufficient_privilege';
end;
$$;

set local role service_role;
create temporary table isolated_run as select * from public.run_maintenance_purges();
reset role;

select results_eq(
  $$ select expired_sessions is null, security_signal_counts from isolated_run $$,
  $$ values (true, 1::bigint) $$,
  'isolement : purge des sessions en échec, expired_sessions NULL, les autres purges comptées');
select ok(
  (select audit_events is not null and auth_attempts is not null and released_pseudos is not null
          and contact_invitations is not null and contact_invitation_cooldowns is not null
          and calendars is not null and pending_items is not null and security_signal_counts is not null
          and device_transfers is not null
   from isolated_run),
  'isolement : les neuf autres compteurs sont des entiers (non NULL)');
select is(
  (select count(*) from private.security_signal_counts
   where bucket_start < now() - interval '7 days'),
  0::bigint,
  'isolement : la suppression des autres purges (tranche de plus de 7 jours) est conservée');
select is(
  (select count(*) from auth.sessions where id = '55c00007-0000-4000-8000-000000000007'),
  1::bigint,
  'isolement : les suppressions faites par la purge échouée sont défaites (sous-transaction)');
select ok(
  pg_get_functiondef('public.run_maintenance_purges()'::regprocedure)
    ~ 'exception\s+when others then\s+--[^\n]*\n\s+expired_sessions := null;'
  and pg_get_functiondef('public.run_maintenance_purges()'::regprocedure) !~* '(raise|sqlerrm|sqlstate)',
  'isolement : WHEN OTHERS pose expired_sessions à NULL sans journaliser ni renvoyer l''erreur (règle 5)');

-- -----------------------------------------------------------------------------
-- 5. Appel direct refusé aux rôles de l'API
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok('select private.purge_expired_sessions()', '42501', null,
  'anon ne peut pas appeler purge_expired_sessions');
reset role;
set local role authenticated;
select throws_ok('select private.purge_expired_sessions()', '42501', null,
  'authenticated ne peut pas appeler purge_expired_sessions');
reset role;
set local role service_role;
select throws_ok('select private.purge_expired_sessions()', '42501', null,
  'service_role ne peut pas appeler purge_expired_sessions (seulement par run_maintenance_purges)');
reset role;

select * from finish();

rollback;
