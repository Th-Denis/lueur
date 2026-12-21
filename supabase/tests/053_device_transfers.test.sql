-- =============================================================================
-- Tests des transferts de clés entre appareils par QR code (pgTAP), migration
-- 20261218090000_device_transfers (ADR 0047) :
--   1. structure : table public.device_transfers (colonnes, clés étrangères
--      composites en cascade, clé candidate devices_user_id_id_key, RLS sans
--      politique, aucun droit) ; fonctions SECURITY DEFINER, search_path vide,
--      volatilité, EXECUTE pour service_role seulement ; règles et liste
--      fermée de device_transfer et de device_transfer_poll (migration
--      20261219090000) ; événement refusé par record_auth_event ;
--      colonne device_transfers de run_maintenance_purges ;
--   2. aucun accès direct : anon et authenticated ne lisent ni n'écrivent la
--      table et n'appellent aucune fonction ;
--   3. ouverture : paramètres (22023), session inconnue, d'un autre compte,
--      appareil révoqué (P0002), appareil déjà vérifié (42501) ; création,
--      compteur, remplacement du transfert précédent du même appareil ;
--   4. jonction : paramètres, source non vérifiée ou d'un autre compte
--      (42501), mauvaise clé cible, transfert inconnu, remplacé ou d'un autre
--      compte (P0002 identiques) ; succès (appareil cible affiché) ; double
--      jonction refusée ;
--   5. interrogation : cible et source seulement, jamais l'enveloppe ;
--   6. dépôt : paramètres et format de l'enveloppe, cible ou autre appareil
--      vérifié (refus), jeu de clés non actif (40001), double dépôt ;
--   7. relève : paramètres, appareil étranger, succès (enveloppe EFFACÉE,
--      journal, compteur commun), double relève, relève avant dépôt ;
--   8. jeu de clés remplacé entre dépôt et relève : 40001, non comptée ;
--   9. expiration : ni lisible ni modifiable avant la purge ;
--  10. annulation : cible ou source seulement, suppression ;
--  11. budget commun de 5 remises (avec deliver_key_backup) ;
--  12. limite device_transfer (10 par heure, ouvertures et jonctions) ;
--  12 bis. relecture de sécurité (N3, N4) : session échue pour chacune des six
--      fonctions ; cible révoquée entre l'ouverture et la jonction, puis entre
--      la jonction et le dépôt ; dépôt après expiration ; source révoquée
--      entre le dépôt et la relève (refus, non comptée, enveloppe non remise) ;
--      source simplement déconnectée (session supprimée, appareil non révoqué)
--      entre le dépôt et la relève : relève réussie, comptée et journalisée ;
--  13. purge par run_maintenance_purges ;
--  14. contraintes et cascades.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (parcours complet), bob
-- (autre compte), carol (budget commun), dave (rotation des clés), erin
-- (expiration), grace (limite de débit, cascade), henry (sessions échues),
-- ivy (cible révoquée en cours de route), jack (dépôt après expiration), kate
-- (source révoquée entre le dépôt et la relève), liam (source simplement
-- déconnectée entre le dépôt et la relève). Sessions :
-- md5('session:' || code). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(136);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

create function pg_temp.u(p_name text)
returns uuid
language sql
immutable
as $$
  select md5('user:' || p_name)::uuid;
$$;
grant execute on function pg_temp.u(text) to anon, authenticated, service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to anon, authenticated, service_role;

-- Identifiant de jeu de clés fictif (UUID de forme v7).
create function pg_temp.k(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('key:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.k(text) to anon, authenticated, service_role;

-- Clé publique éphémère fictive : p_length octets p_byte (32 par défaut).
create function pg_temp.pk(p_byte integer, p_length integer default 32)
returns bytea
language sql
immutable
as $$
  select case when p_length = 0 then ''::bytea
    else decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex') end;
$$;
grant execute on function pg_temp.pk(integer, integer) to anon, authenticated, service_role;

-- Enveloppe v1 fictive : octet de version puis p_length - 1 octets p_byte.
create function pg_temp.env(p_byte integer, p_version integer default 1, p_length integer default 169)
returns bytea
language sql
immutable
as $$
  select decode(lpad(to_hex(p_version), 2, '0') || repeat(lpad(to_hex(p_byte), 2, '0'), p_length - 1), 'hex');
$$;
grant execute on function pg_temp.env(integer, integer, integer) to anon, authenticated, service_role;

-- Identifiant de transfert mémorisé sous p_name (variable de session de la
-- transaction), pour les appels suivants.
create function pg_temp.tid(p_name text)
returns uuid
language sql
stable
as $$
  select nullif(current_setting('lueur_test.' || p_name, true), '')::uuid;
$$;
grant execute on function pg_temp.tid(text) to anon, authenticated, service_role;

-- Ouvre un transfert pour (compte, session) et le mémorise sous p_name.
create function pg_temp.start(p_name text, p_user text, p_session text, p_key integer)
returns uuid
language plpgsql
as $$
declare
  v_id uuid;
begin
  select t.transfer_id into v_id
  from public.start_device_transfer(pg_temp.u(p_user), pg_temp.s(p_session), pg_temp.pk(p_key)) as t;
  perform set_config('lueur_test.' || p_name, v_id::text, true);
  return v_id;
end;
$$;
grant execute on function pg_temp.start(text, text, text, integer) to service_role;

-- Résultat d'une instruction : 'ok', ou SQLSTATE.
create function pg_temp.outcome(p_sql text)
returns text
language plpgsql
as $$
begin
  execute p_sql;
  return 'ok';
exception
  when others then
    return sqlstate;
end;
$$;
grant execute on function pg_temp.outcome(text) to anon, authenticated, service_role;

create function pg_temp.add_session(p_name text, p_code text, p_verified boolean)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil ' || p_code, 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  if p_verified then
    perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
  end if;
end;
$$;

create function pg_temp.add_keys(p_name text, p_code text)
returns void
language sql
as $$
  insert into public.user_keys (id, user_id, enc_public_key, sign_public_key)
  values (pg_temp.k(p_code), pg_temp.u(p_name),
          sha256(convert_to('enc:' || p_code, 'UTF8')), sha256(convert_to('sign:' || p_code, 'UTF8')));
$$;

-- Identifiant de l'appareil lié à une session.
create function pg_temp.dev(p_code text)
returns uuid
language sql
stable
as $$
  select d.id from public.devices as d where d.session_id = pg_temp.s(p_code);
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'grace', 'henry', 'ivy', 'jack', 'kate', 'liam']) as n;

insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'grace', 'henry', 'ivy', 'jack', 'kate', 'liam']) as n;

select pg_temp.add_keys(n, n || '1')
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'grace', 'henry', 'ivy', 'jack', 'kate', 'liam']) as n;

-- alice : a1 et a5 vérifiés (sources), a2 et a3 non vérifiés (cibles), a4
-- vérifié puis révoqué.
select pg_temp.add_session('alice', 'a1', true);
select pg_temp.add_session('alice', 'a2', false);
select pg_temp.add_session('alice', 'a3', false);
select pg_temp.add_session('alice', 'a4', false);
select pg_temp.add_session('alice', 'a5', true);
select pg_temp.add_session('bob', 'b1', true);
select pg_temp.add_session('bob', 'b2', false);
select pg_temp.add_session('carol', 'c1', true);
select pg_temp.add_session('carol', 'c2', false);
select pg_temp.add_session('dave', 'd1', true);
select pg_temp.add_session('dave', 'd2', false);
select pg_temp.add_session('erin', 'e1', true);
select pg_temp.add_session('erin', 'e2', false);
select pg_temp.add_session('grace', 'g1', true);
select pg_temp.add_session('grace', 'g2', false);
select pg_temp.add_session('henry', 'h1', true);
select pg_temp.add_session('henry', 'h2', false);
select pg_temp.add_session('henry', 'h3', false);
select pg_temp.add_session('ivy', 'i1', true);
select pg_temp.add_session('ivy', 'i2', false);
select pg_temp.add_session('ivy', 'i3', false);
select pg_temp.add_session('jack', 'j1', true);
select pg_temp.add_session('jack', 'j2', false);
select pg_temp.add_session('kate', 'q1', true);
select pg_temp.add_session('kate', 'q2', false);
select pg_temp.add_session('liam', 'l1', true);
select pg_temp.add_session('liam', 'l2', false);
select set_config('request.jwt.claims', '', true);

-- a4 : appareil révoqué (sa session est supprimée).
update public.devices set revoked_at = now() where session_id = pg_temp.s('a4');

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select columns_are('public', 'device_transfers',
  array['id', 'user_id', 'target_device_id', 'target_public_key', 'source_device_id', 'source_public_key',
        'joined_at', 'user_key_id', 'envelope', 'sealed_at', 'delivered_at', 'expires_at', 'created_at',
        'updated_at'],
  'device_transfers : compte, cible, source, jeu de clés, enveloppe, dates');
select ok(
  (select bool_and(a.attnotnull) from pg_attribute as a
   where a.attrelid = 'public.device_transfers'::regclass
     and a.attname in ('id', 'user_id', 'target_device_id', 'target_public_key', 'expires_at', 'created_at',
                       'updated_at'))
  and not (select bool_or(a.attnotnull) from pg_attribute as a
           where a.attrelid = 'public.device_transfers'::regclass
             and a.attname in ('source_device_id', 'source_public_key', 'joined_at', 'user_key_id', 'envelope',
                               'sealed_at', 'delivered_at')),
  'colonnes de l''ouverture NOT NULL ; colonnes de la jonction, du dépôt et de la relève NULL au départ');
select is(
  (select array_agg(pg_get_constraintdef(k.oid) order by k.conname)
   from pg_constraint as k
   where k.conrelid = 'public.device_transfers'::regclass and k.contype = 'f'),
  array[
    'FOREIGN KEY (user_id, source_device_id) REFERENCES devices(user_id, id) ON DELETE CASCADE',
    'FOREIGN KEY (user_id, target_device_id) REFERENCES devices(user_id, id) ON DELETE CASCADE',
    'FOREIGN KEY (user_id, user_key_id) REFERENCES user_keys(user_id, id) ON DELETE CASCADE'
  ],
  'trois clés étrangères composites (appareils source et cible, jeu de clés), toutes en cascade');
select is(
  (select pg_get_constraintdef(k.oid) from pg_constraint as k
   where k.conname = 'devices_user_id_id_key' and k.conrelid = 'public.devices'::regclass),
  'UNIQUE (user_id, id)',
  'clé candidate devices (user_id, id), cible des clés étrangères composites');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'public.device_transfers'::regclass)
  and not exists (select 1 from pg_policy as p where p.polrelid = 'public.device_transfers'::regclass),
  'RLS activée, sans aucune politique (tout accès direct refusé)');
select table_privs_are('public', 'device_transfers', 'anon', array[]::text[], 'anon n''a aucun droit sur la table');
select table_privs_are('public', 'device_transfers', 'authenticated', array[]::text[],
  'authenticated n''a aucun droit sur la table');
select table_privs_are('public', 'device_transfers', 'service_role', array[]::text[],
  'service_role n''a aucun droit sur la table (fonctions seulement)');

create temporary table transfer_functions (f regprocedure);
insert into transfer_functions values
  ('public.start_device_transfer(uuid, uuid, bytea)'),
  ('public.join_device_transfer(uuid, uuid, uuid, bytea, bytea)'),
  ('public.poll_device_transfer(uuid, uuid, uuid)'),
  ('public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid)'),
  ('public.deliver_device_transfer(uuid, uuid, uuid)'),
  ('public.cancel_device_transfer(uuid, uuid, uuid)');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
   from pg_proc as p join transfer_functions as t on t.f = p.oid),
  'les six fonctions sont SECURITY DEFINER avec search_path vide');
select is(
  (select string_agg(p.proname || '=' || p.provolatile::text, ',' order by p.proname)
   from pg_proc as p join transfer_functions as t on t.f = p.oid),
  'cancel_device_transfer=v,deliver_device_transfer=v,join_device_transfer=v,poll_device_transfer=s,'
    || 'seal_device_transfer=v,start_device_transfer=v',
  'interrogation STABLE, toutes les autres VOLATILE');
select ok(
  (select bool_and(has_function_privilege('service_role', t.f, 'execute')
                   and not has_function_privilege('authenticated', t.f, 'execute')
                   and not has_function_privilege('anon', t.f, 'execute'))
   from transfer_functions as t),
  'EXECUTE pour service_role seulement (ni anon ni authenticated) sur les six fonctions');
select ok(
  not has_function_privilege('service_role', 'private.purge_device_transfers()', 'execute')
    and not has_function_privilege('authenticated', 'private.purge_device_transfers()', 'execute')
    and not has_function_privilege('anon', 'private.purge_device_transfers()', 'execute'),
  'purge_device_transfers : aucun EXECUTE pour les rôles de l''API');
select ok(
  pg_get_function_result('public.poll_device_transfer(uuid, uuid, uuid)'::regprocedure) !~ 'envelope'
    and pg_get_function_result('public.join_device_transfer(uuid, uuid, uuid, bytea, bytea)'::regprocedure) !~ 'envelope',
  'ni l''interrogation ni la jonction ne renvoient l''enveloppe');
select is(
  pg_get_function_result('public.deliver_device_transfer(uuid, uuid, uuid)'::regprocedure),
  'TABLE(user_key_id uuid, envelope bytea)',
  'deliver_device_transfer renvoie (user_key_id, envelope)');
select is(
  pg_get_function_result('public.run_maintenance_purges()'::regprocedure),
  'TABLE(audit_events bigint, auth_attempts bigint, released_pseudos bigint, contact_invitations bigint, '
  'contact_invitation_cooldowns bigint, calendars bigint, pending_items bigint, security_signal_counts bigint, '
  'device_transfers bigint, expired_sessions bigint, download_volume_buckets bigint)',
  'run_maintenance_purges : colonne device_transfers ajoutée après security_signal_counts (expired_sessions, '
  'ADR 0050, migration 20261221100000, puis download_volume_buckets, ADR 0051, en dernier depuis la migration '
  '20261221203045)');

select results_eq(
  $$ select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) with ordinality as k (kind, n),
          private.auth_attempt_policy('device_transfer', k.kind) as p
     order by k.n $$,
  $$ values (10, interval '1 hour', interval '1 hour', interval '24 hours'),
            (30, interval '1 hour', interval '1 hour', interval '24 hours') $$,
  'device_transfer : 10 par heure et par compte, 30 par heure et par IP (verrou d''1 h doublé, plafond 24 h)');
select ok(
  private.server_auth_attempt_is_allowed('device_transfer', 'ip', false)
    and not private.server_auth_attempt_is_allowed('device_transfer', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('device_transfer', 'ip', true)
    and not private.server_auth_attempt_is_allowed('device_transfer', 'identifier', true),
  'liste fermée : device_transfer par IP en comptage seulement (le compteur par compte est tenu en base)');

-- Migration 20261219090000 (PR B) : compteur dédié aux interrogations et
-- annulations, par IP seulement (environ 150 interrogations par transfert).
select results_eq(
  $$ select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) with ordinality as k (kind, n),
          private.auth_attempt_policy('device_transfer_poll', k.kind) as p
     order by k.n $$,
  $$ values (600, interval '1 hour', interval '15 minutes', interval '1 hour'),
            (600, interval '1 hour', interval '15 minutes', interval '1 hour') $$,
  'device_transfer_poll : 600 par heure et par IP, verrou de 15 min doublé, plafond 1 h (règle par compte aux mêmes valeurs, non atteinte)');
select ok(
  private.server_auth_attempt_is_allowed('device_transfer_poll', 'ip', false)
    and not private.server_auth_attempt_is_allowed('device_transfer_poll', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('device_transfer_poll', 'ip', true)
    and not private.server_auth_attempt_is_allowed('device_transfer_poll', 'identifier', true),
  'liste fermée : device_transfer_poll par IP en comptage seulement, jamais effacé, jamais par compte');

set local role service_role;
select is(
  pg_temp.outcome($$ select public.record_auth_event('device_transfer_delivered', null, null) $$),
  '22023',
  'record_auth_event refuse device_transfer_delivered (écrit par la base seulement)');
reset role;

-- -----------------------------------------------------------------------------
-- 2. Aucun accès direct
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select * from public.device_transfers $$, '42501', null, 'anon ne lit pas la table');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1)) $$,
  '42501', null, 'anon ne peut pas appeler start_device_transfer');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('a1'))::text, true);
select throws_ok($$ select * from public.device_transfers $$, '42501', null,
  'authenticated (appareil vérifié) ne lit pas la table');
select throws_ok(
  $$ insert into public.device_transfers (user_id, target_device_id, target_public_key, expires_at)
     values (pg_temp.u('alice'), gen_random_uuid(), pg_temp.pk(1), now() + interval '1 minute') $$,
  '42501', null, 'authenticated n''insère pas directement');
select is(
  (select array_agg(distinct pg_temp.outcome(format('select * from %s', q)))
   from unnest(array[
     $$ public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1)) $$,
     $$ public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), gen_random_uuid(), pg_temp.pk(1), pg_temp.pk(2)) $$,
     $$ public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), gen_random_uuid()) $$,
     $$ public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), gen_random_uuid(), pg_temp.env(1), pg_temp.k('alice1')) $$,
     $$ public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), gen_random_uuid()) $$,
     $$ public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), gen_random_uuid()) $$
   ]) as q),
  array['42501'],
  'authenticated ne peut appeler aucune des six fonctions');
select set_config('request.jwt.claims', '', true);
reset role;

-- -----------------------------------------------------------------------------
-- 3. Ouverture
-- -----------------------------------------------------------------------------

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.start_device_transfer(null, pg_temp.s('a2'), pg_temp.pk(1)) $$,
     $$ select * from public.start_device_transfer(pg_temp.u('alice'), null, pg_temp.pk(1)) $$,
     $$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), null) $$,
     $$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1, 31)) $$,
     $$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1, 33)) $$,
     $$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1, 0)) $$
   ]) as q),
  array['22023'],
  'start : argument NULL ou clé qui n''a pas 32 octets, 22023');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('nope'), pg_temp.pk(1)) $$,
  'P0002', 'appareil introuvable', 'start : session inconnue');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('b2'), pg_temp.pk(1)) $$,
  'P0002', 'appareil introuvable', 'start : session d''un autre compte, même erreur');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a4'), pg_temp.pk(1)) $$,
  'P0002', 'appareil introuvable', 'start : appareil révoqué (session détachée), même erreur');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.pk(1)) $$,
  '42501', 'opération non autorisée', 'start : un appareil déjà vérifié ne peut pas ouvrir de transfert');
reset role;
select is((select count(*) from public.device_transfers), 0::bigint, 'start : rien n''est écrit sur refus');

set local role service_role;
select results_eq(
  $$ select t.expires_at from public.start_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.pk(1)) as t $$,
  $$ values (now() + interval '5 minutes') $$,
  'start : l''appareil non vérifié ouvre un transfert valable 5 minutes');
select lives_ok($$ select pg_temp.start('first', 'alice', 'a2', 2) $$,
  'start : une seconde ouverture depuis le même appareil est permise');
reset role;
select results_eq(
  $$ select id, user_id, target_device_id, target_public_key, source_device_id, sealed_at, delivered_at
     from public.device_transfers where target_device_id = pg_temp.dev('a2') $$,
  $$ values (pg_temp.tid('first'), pg_temp.u('alice'), pg_temp.dev('a2'), pg_temp.pk(2), null::uuid,
             null::timestamptz, null::timestamptz) $$,
  'start : un seul transfert par appareil cible, le dernier ouvert (le précédent est supprimé)');
select is(
  (select attempt_count from private.auth_attempts where action = 'device_transfer' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  2,
  'start : chaque ouverture est comptée sur device_transfer (par compte)');

-- Transfert remplacé (« first »), puis transfert courant d'alice depuis a2.
set local role service_role;
select lives_ok($$ select pg_temp.start('alice', 'alice', 'a2', 3) $$, 'start : alice ouvre le transfert courant');
reset role;

-- -----------------------------------------------------------------------------
-- 4. Jonction
-- -----------------------------------------------------------------------------

-- Appareil cible attendu (lu par le propriétaire : service_role n'a aucun
-- droit sur public.devices).
create temporary table a2_device as
  select d.name, d.platform::text as platform, d.created_at from public.devices as d where d.session_id = pg_temp.s('a2');
grant select on a2_device to service_role;

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.join_device_transfer(null, pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), null, pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), null, pg_temp.pk(3), pg_temp.pk(9)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), null, pg_temp.pk(9)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), null) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9, 31)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3, 33), pg_temp.pk(9)) $$,
     $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(3)) $$
   ]) as q),
  array['22023'],
  'join : argument NULL, clé qui n''a pas 32 octets ou clé source égale à la clé cible, 22023');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
  '42501', 'opération non autorisée', 'join : une source non vérifiée ne peut pas rejoindre');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
  '42501', 'opération non autorisée', 'join : session vérifiée d''un autre compte, refusée');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
  'P0002', 'transfert introuvable', 'join : transfert d''un autre compte, introuvable');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(4), pg_temp.pk(9)) $$,
  'P0002', 'transfert introuvable', 'join : mauvaise clé cible, même erreur');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), gen_random_uuid(), pg_temp.pk(3), pg_temp.pk(9)) $$,
  'P0002', 'transfert introuvable', 'join : transfert inconnu, même erreur');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('first'), pg_temp.pk(2), pg_temp.pk(9)) $$,
  'P0002', 'transfert introuvable', 'join : transfert remplacé par une nouvelle ouverture, même erreur');
select results_eq(
  $$ select target_device_name, target_device_platform::text, target_device_created_at, expires_at
     from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
  $$ select name, platform, created_at, now() + interval '5 minutes' from a2_device $$,
  'join : la source vérifiée rejoint et reçoit le nom, la plateforme et la date d''ajout de l''appareil cible');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(9)) $$,
  'P0002', 'transfert introuvable', 'join : seconde jonction par la même source, refusée');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a5'), pg_temp.tid('alice'), pg_temp.pk(3), pg_temp.pk(8)) $$,
  'P0002', 'transfert introuvable', 'join : jonction par une autre source après la première, refusée');
reset role;
select results_eq(
  $$ select source_device_id, source_public_key, joined_at from public.device_transfers where id = pg_temp.tid('alice') $$,
  $$ values (pg_temp.dev('a1'), pg_temp.pk(9), now()) $$,
  'join : source, clé publique source et date de jonction enregistrées');
select is(
  (select attempt_count from private.auth_attempts where action = 'device_transfer' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  4,
  'join : la jonction réussie est comptée sur device_transfer (3 ouvertures + 1 jonction), pas les refus');

-- -----------------------------------------------------------------------------
-- 5. Interrogation
-- -----------------------------------------------------------------------------

set local role service_role;
select results_eq(
  $$ select source_public_key, sealed, delivered, expires_at
     from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice')) $$,
  $$ values (pg_temp.pk(9), false, false, now() + interval '5 minutes') $$,
  'poll : la cible obtient la clé publique source, enveloppe pas encore déposée');
select results_eq(
  $$ select source_public_key, sealed, delivered from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice')) $$,
  $$ values (pg_temp.pk(9), false, false) $$,
  'poll : la source peut aussi interroger');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a5'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'poll : un appareil du compte étranger au transfert ne le lit pas');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'poll : un autre compte ne le lit pas (même erreur qu''un transfert inconnu)');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.tid('alice')) $$,
  'P0002', 'appareil introuvable', 'poll : session d''un autre compte');
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.poll_device_transfer(null, pg_temp.s('a2'), pg_temp.tid('alice')) $$,
     $$ select * from public.poll_device_transfer(pg_temp.u('alice'), null, pg_temp.tid('alice')) $$,
     $$ select * from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), null) $$
   ]) as q),
  array['22023'],
  'poll : argument NULL, 22023');

-- -----------------------------------------------------------------------------
-- 6. Dépôt
-- -----------------------------------------------------------------------------

select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.seal_device_transfer(null, pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), null, pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), null, pg_temp.env(7), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), null, pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7), null) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7, 1, 168), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7, 1, 170), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7, 2), pg_temp.k('alice1')) $$,
     $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), ''::bytea, pg_temp.k('alice1')) $$
   ]) as q),
  array['22023'],
  'seal : argument NULL ou enveloppe qui n''a pas 169 octets ou pas la version 1, 22023');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('alice1')) $$,
  '42501', 'opération non autorisée', 'seal : la cible (non vérifiée) ne dépose pas');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a5'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('alice1')) $$,
  'P0002', 'transfert introuvable', 'seal : un autre appareil vérifié que la source ne dépose pas');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('bob1')) $$,
  '40001', 'jeu de clés périmé', 'seal : jeu de clés d''un autre compte, 40001');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('inconnu')) $$,
  '40001', 'jeu de clés périmé', 'seal : jeu de clés inconnu, 40001');
select lives_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(7), pg_temp.k('alice1')) $$,
  'seal : la source qui a rejoint dépose l''enveloppe pour le jeu actif');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice'), pg_temp.env(6), pg_temp.k('alice1')) $$,
  'P0002', 'transfert introuvable', 'seal : second dépôt refusé');
reset role;
select results_eq(
  $$ select envelope, user_key_id, sealed_at from public.device_transfers where id = pg_temp.tid('alice') $$,
  $$ values (pg_temp.env(7), pg_temp.k('alice1'), now()) $$,
  'seal : enveloppe, jeu de clés et date du dépôt enregistrés (le premier dépôt est conservé)');
set local role service_role;
select results_eq(
  $$ select sealed, delivered from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice')) $$,
  $$ values (true, false) $$,
  'poll : la cible voit l''enveloppe déposée');

-- -----------------------------------------------------------------------------
-- 7. Relève
-- -----------------------------------------------------------------------------

select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.deliver_device_transfer(null, pg_temp.s('a2'), pg_temp.tid('alice')) $$,
     $$ select * from public.deliver_device_transfer(pg_temp.u('alice'), null, pg_temp.tid('alice')) $$,
     $$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), null) $$
   ]) as q),
  array['22023'],
  'deliver : argument NULL, 22023');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('b2'), pg_temp.tid('alice')) $$,
  'P0002', 'appareil introuvable', 'deliver : session d''un autre compte');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('nope'), pg_temp.tid('alice')) $$,
  'P0002', 'appareil introuvable', 'deliver : session inconnue (sans session), même erreur');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('bob'), pg_temp.s('b2'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'deliver : autre compte, transfert introuvable');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'deliver : la source n''est pas la cible, transfert introuvable');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'deliver : un autre appareil non vérifié du compte ne relève pas');
reset role;
select is(
  (select count(*) from private.auth_attempts where action = 'key_backup_delivery'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  0::bigint,
  'deliver : les refus ne sont pas comptés');

set local role service_role;
select results_eq(
  $$ select user_key_id, envelope from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice')) $$,
  $$ values (pg_temp.k('alice1'), pg_temp.env(7)) $$,
  'deliver : la cible reçoit le jeu de clés et l''enveloppe');
reset role;
select results_eq(
  $$ select envelope, delivered_at from public.device_transfers where id = pg_temp.tid('alice') $$,
  $$ values (null::bytea, now()) $$,
  'deliver : l''enveloppe est EFFACÉE de la ligne et delivered_at posé (usage unique)');
select results_eq(
  $$ select l.actor_id, l.target_id from audit.audit_log as l where l.action = 'device_transfer_delivered' $$,
  $$ values (pg_temp.u('alice'), pg_temp.dev('a2')) $$,
  'deliver : journal device_transfer_delivered (compte, cible : l''appareil cible)');
select is(
  (select attempt_count from private.auth_attempts where action = 'key_backup_delivery' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  1,
  'deliver : remise comptée sur key_backup_delivery (même sujet que deliver_key_backup)');
set local role service_role;
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice')) $$,
  'P0002', 'transfert introuvable', 'deliver : seconde relève refusée');
select results_eq(
  $$ select sealed, delivered from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice')) $$,
  $$ values (true, true) $$,
  'poll : la source voit le transfert relevé');

-- Relève avant dépôt : transfert ouvert depuis a3 et rejoint par a5.
select lives_ok($$ select pg_temp.start('alice3', 'alice', 'a3', 21) $$, 'start : alice ouvre un transfert depuis a3');
select lives_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('alice'), pg_temp.s('a5'), pg_temp.tid('alice3'), pg_temp.pk(21), pg_temp.pk(22)) $$,
  'join : a5 rejoint le transfert de a3');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.tid('alice3')) $$,
  'P0002', 'transfert introuvable', 'deliver : avant le dépôt, transfert introuvable');
reset role;

-- -----------------------------------------------------------------------------
-- 8. Jeu de clés remplacé entre le dépôt et la relève (dave)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select pg_temp.start('dave', 'dave', 'd2', 31);
     select * from public.join_device_transfer(pg_temp.u('dave'), pg_temp.s('d1'), pg_temp.tid('dave'), pg_temp.pk(31), pg_temp.pk(32));
     select public.seal_device_transfer(pg_temp.u('dave'), pg_temp.s('d1'), pg_temp.tid('dave'), pg_temp.env(3), pg_temp.k('dave1')) $$,
  'dave : ouverture, jonction et dépôt pour le jeu dave1');
reset role;
update public.user_keys set superseded_at = now() where id = pg_temp.k('dave1');
select pg_temp.add_keys('dave', 'dave2');
set local role service_role;
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('dave'), pg_temp.s('d2'), pg_temp.tid('dave')) $$,
  '40001', 'jeu de clés périmé', 'deliver : jeu de clés remplacé depuis le dépôt, 40001');
reset role;
select results_eq(
  $$ select (select count(*) from private.auth_attempts where action = 'key_backup_delivery'
               and subject_hash = sha256(uuid_send(pg_temp.u('dave')))),
            (select count(*) from audit.audit_log where action = 'device_transfer_delivered'
               and actor_id = pg_temp.u('dave')),
            (select delivered_at from public.device_transfers where id = pg_temp.tid('dave')) $$,
  $$ values (0::bigint, 0::bigint, null::timestamptz) $$,
  'deliver : refus 40001 ni compté, ni journalisé, transfert non relevé');

-- -----------------------------------------------------------------------------
-- 9. Expiration (erin) : ni lisible ni modifiable avant la purge
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.start('erin_open', 'erin', 'e2', 41) $$, 'erin : ouverture');
reset role;
-- now() est figée dans la transaction : on recule les dates du transfert.
-- Le trigger set_updated_at conserve created_at (donnée d'audit) : il est
-- suspendu le temps de cette manipulation (propriétaire, transaction annulée),
-- pour garder une durée de vie de 5 minutes (device_transfers_expires_at_check).
create function pg_temp.age_transfer(p_name text)
returns void
language plpgsql
as $$
begin
  alter table public.device_transfers disable trigger set_updated_at;
  update public.device_transfers
  set created_at = created_at - interval '10 minutes', expires_at = expires_at - interval '10 minutes'
  where id = pg_temp.tid(p_name);
  alter table public.device_transfers enable trigger set_updated_at;
end;
$$;
select pg_temp.age_transfer('erin_open');
set local role service_role;
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.tid('erin_open'), pg_temp.pk(41), pg_temp.pk(42)) $$,
  'P0002', 'transfert introuvable', 'expiré : la jonction est refusée');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('erin'), pg_temp.s('e2'), pg_temp.tid('erin_open')) $$,
  'P0002', 'transfert introuvable', 'expiré : l''interrogation est refusée');
select is(
  (select public.cancel_device_transfer(pg_temp.u('erin'), pg_temp.s('e2'), pg_temp.tid('erin_open'))),
  false,
  'expiré : l''annulation ne fait rien');
reset role;
select is((select count(*) from public.device_transfers where id = pg_temp.tid('erin_open')), 1::bigint,
  'expiré : la ligne est intacte jusqu''à la purge');

-- Transfert déposé puis expiré avant la relève. Ouvert depuis e2 : remplace
-- erin_open (supprimé par l'ouverture, même expiré).
set local role service_role;
select lives_ok(
  $$ select pg_temp.start('erin_sealed', 'erin', 'e2', 43);
     select * from public.join_device_transfer(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.tid('erin_sealed'), pg_temp.pk(43), pg_temp.pk(44));
     select public.seal_device_transfer(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.tid('erin_sealed'), pg_temp.env(4), pg_temp.k('erin1')) $$,
  'erin : nouvelle ouverture, jonction et dépôt');
reset role;
select is((select count(*) from public.device_transfers where id = pg_temp.tid('erin_open')), 0::bigint,
  'start : la nouvelle ouverture a supprimé le transfert expiré du même appareil');
select pg_temp.age_transfer('erin_sealed');
set local role service_role;
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('erin'), pg_temp.s('e2'), pg_temp.tid('erin_sealed')) $$,
  'P0002', 'transfert introuvable', 'expiré : la relève est refusée, même enveloppe déposée');
reset role;
select ok((select envelope is not null from public.device_transfers where id = pg_temp.tid('erin_sealed')),
  'expiré : l''enveloppe reste en base jusqu''à la purge, inaccessible');

-- -----------------------------------------------------------------------------
-- 10. Annulation
-- -----------------------------------------------------------------------------

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.cancel_device_transfer(null, pg_temp.s('a3'), pg_temp.tid('alice3')) $$,
     $$ select public.cancel_device_transfer(pg_temp.u('alice'), null, pg_temp.tid('alice3')) $$,
     $$ select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), null) $$
   ]) as q),
  array['22023'],
  'cancel : argument NULL, 22023');
select throws_ok($$ select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('nope'), pg_temp.tid('alice3')) $$,
  'P0002', 'appareil introuvable', 'cancel : session inconnue');
select is((select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.tid('alice3'))), false,
  'cancel : un appareil du compte étranger au transfert n''annule rien');
select is((select public.cancel_device_transfer(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.tid('alice3'))), false,
  'cancel : un autre compte n''annule rien (même réponse qu''un transfert inconnu)');
select is((select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a5'), pg_temp.tid('alice3'))), true,
  'cancel : la source annule');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.tid('alice3')) $$,
  'P0002', 'transfert introuvable', 'cancel : le transfert annulé est introuvable pour la cible');
select lives_ok($$ select pg_temp.start('alice3b', 'alice', 'a3', 23) $$, 'start : a3 ouvre un nouveau transfert');
select is((select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.tid('alice3b'))), true,
  'cancel : la cible annule');
select is((select public.cancel_device_transfer(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.tid('alice'))), false,
  'cancel : un transfert déjà relevé n''est pas annulé');
reset role;
select is((select count(*) from public.device_transfers where target_device_id = pg_temp.dev('a3')), 0::bigint,
  'cancel : les transferts annulés sont supprimés');

-- -----------------------------------------------------------------------------
-- 11. Budget commun de 5 remises (carol)
-- -----------------------------------------------------------------------------

insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
values (pg_temp.k('carol1'), decode('01' || repeat('aa', 168), 'hex'),
        '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}');

set local role service_role;
select lives_ok(
  $$ select count(*) from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c2'));
     select count(*) from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c2'));
     select count(*) from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c2'));
     select count(*) from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c2'));
     select pg_temp.start('carol', 'carol', 'c2', 51);
     select * from public.join_device_transfer(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.tid('carol'), pg_temp.pk(51), pg_temp.pk(52));
     select public.seal_device_transfer(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.tid('carol'), pg_temp.env(5), pg_temp.k('carol1'));
     select count(*) from public.deliver_device_transfer(pg_temp.u('carol'), pg_temp.s('c2'), pg_temp.tid('carol')) $$,
  'budget commun : 4 remises par phrase puis 1 par transfert = 5 dans la journée');
select lives_ok(
  $$ select pg_temp.start('carol2', 'carol', 'c2', 53);
     select * from public.join_device_transfer(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.tid('carol2'), pg_temp.pk(53), pg_temp.pk(54));
     select public.seal_device_transfer(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.tid('carol2'), pg_temp.env(5), pg_temp.k('carol1')) $$,
  'budget commun : un nouveau transfert peut être déposé');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('carol'), pg_temp.s('c2'), pg_temp.tid('carol2')) $$,
  '23514', 'trop de remises de sauvegarde', 'budget commun : la 6e remise (par transfert) est refusée');
select throws_ok($$ select * from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c2')) $$,
  '23514', null, 'budget commun : la 6e remise par phrase est refusée aussi');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('carol'), pg_temp.s('c2'), gen_random_uuid()) $$,
  '23514', 'trop de remises de sauvegarde',
  'verrou : 23514 même pour un transfert inconnu (rien n''est révélé sur son existence)');
reset role;

-- -----------------------------------------------------------------------------
-- 12. Limite device_transfer : 10 par heure (grace)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select pg_temp.start('grace', 'grace', 'g2', n) from generate_series(61, 70) as n $$,
  'limite : 10 ouvertures dans l''heure (la 10e pose le verrou)');
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('grace'), pg_temp.s('g2'), pg_temp.pk(71)) $$,
  '23514', 'trop de transferts d''appareil', 'limite : la 11e ouverture est refusée');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('grace'), pg_temp.s('g1'), pg_temp.tid('grace'), pg_temp.pk(70), pg_temp.pk(72)) $$,
  '23514', 'trop de transferts d''appareil', 'limite : la jonction partage le budget et est refusée aussi');
reset role;
select is(
  (select locked_until from private.auth_attempts where action = 'device_transfer' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('grace')))),
  now() + interval '1 hour',
  'limite : verrou d''1 h au premier dépassement');

-- -----------------------------------------------------------------------------
-- 12 bis. Relecture de sécurité (N3, N4)
-- -----------------------------------------------------------------------------

-- (a) Sessions échues (auth.sessions.not_after dépassé) : henry a un transfert
-- rejoint (cible h2, source h1) et un transfert ouvert (cible h3).
set local role service_role;
select lives_ok(
  $$ select pg_temp.start('henry_joined', 'henry', 'h2', 81);
     select * from public.join_device_transfer(pg_temp.u('henry'), pg_temp.s('h1'), pg_temp.tid('henry_joined'), pg_temp.pk(81), pg_temp.pk(82));
     select pg_temp.start('henry_open', 'henry', 'h3', 83) $$,
  'henry : un transfert rejoint (h2, h1) et un transfert ouvert (h3)');
reset role;
update auth.sessions set not_after = now() - interval '1 second' where id in (pg_temp.s('h1'), pg_temp.s('h2'));
set local role service_role;
select throws_ok($$ select * from public.start_device_transfer(pg_temp.u('henry'), pg_temp.s('h2'), pg_temp.pk(84)) $$,
  'P0002', 'appareil introuvable', 'session échue : start refusé');
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('henry'), pg_temp.s('h1'), pg_temp.tid('henry_open'), pg_temp.pk(83), pg_temp.pk(85)) $$,
  '42501', 'opération non autorisée', 'session échue : join refusé (source vérifiée mais session échue)');
select throws_ok($$ select * from public.poll_device_transfer(pg_temp.u('henry'), pg_temp.s('h2'), pg_temp.tid('henry_joined')) $$,
  'P0002', 'appareil introuvable', 'session échue : poll refusé');
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('henry'), pg_temp.s('h1'), pg_temp.tid('henry_joined'), pg_temp.env(8), pg_temp.k('henry1')) $$,
  '42501', 'opération non autorisée', 'session échue : seal refusé');
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('henry'), pg_temp.s('h2'), pg_temp.tid('henry_joined')) $$,
  'P0002', 'appareil introuvable', 'session échue : deliver refusé');
select throws_ok($$ select public.cancel_device_transfer(pg_temp.u('henry'), pg_temp.s('h2'), pg_temp.tid('henry_joined')) $$,
  'P0002', 'appareil introuvable', 'session échue : cancel refusé');

-- (b) Cible révoquée entre l'ouverture et la jonction (i2), puis entre la
-- jonction et le dépôt (i3).
select lives_ok($$ select pg_temp.start('ivy_a', 'ivy', 'i2', 91) $$, 'ivy : ouverture depuis i2');
reset role;
update public.devices set revoked_at = now() where session_id = pg_temp.s('i2');
set local role service_role;
select throws_ok(
  $$ select * from public.join_device_transfer(pg_temp.u('ivy'), pg_temp.s('i1'), pg_temp.tid('ivy_a'), pg_temp.pk(91), pg_temp.pk(92)) $$,
  'P0002', 'transfert introuvable', 'cible révoquée entre l''ouverture et la jonction : jonction refusée');
select lives_ok(
  $$ select pg_temp.start('ivy_b', 'ivy', 'i3', 93);
     select * from public.join_device_transfer(pg_temp.u('ivy'), pg_temp.s('i1'), pg_temp.tid('ivy_b'), pg_temp.pk(93), pg_temp.pk(94)) $$,
  'ivy : ouverture depuis i3 et jonction par i1');
reset role;
update public.devices set revoked_at = now() where session_id = pg_temp.s('i3');
set local role service_role;
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('ivy'), pg_temp.s('i1'), pg_temp.tid('ivy_b'), pg_temp.env(9), pg_temp.k('ivy1')) $$,
  'P0002', 'transfert introuvable', 'cible révoquée entre la jonction et le dépôt : dépôt refusé');

-- (c) Dépôt après expiration.
select lives_ok(
  $$ select pg_temp.start('jack', 'jack', 'j2', 101);
     select * from public.join_device_transfer(pg_temp.u('jack'), pg_temp.s('j1'), pg_temp.tid('jack'), pg_temp.pk(101), pg_temp.pk(102)) $$,
  'jack : ouverture et jonction');
reset role;
select pg_temp.age_transfer('jack');
set local role service_role;
select throws_ok(
  $$ select public.seal_device_transfer(pg_temp.u('jack'), pg_temp.s('j1'), pg_temp.tid('jack'), pg_temp.env(10), pg_temp.k('jack1')) $$,
  'P0002', 'transfert introuvable', 'expiré : le dépôt est refusé');

-- (d) Source révoquée entre le dépôt et la relève (N4).
select lives_ok(
  $$ select pg_temp.start('kate', 'kate', 'q2', 111);
     select * from public.join_device_transfer(pg_temp.u('kate'), pg_temp.s('q1'), pg_temp.tid('kate'), pg_temp.pk(111), pg_temp.pk(112));
     select public.seal_device_transfer(pg_temp.u('kate'), pg_temp.s('q1'), pg_temp.tid('kate'), pg_temp.env(11), pg_temp.k('kate1')) $$,
  'kate : ouverture, jonction et dépôt par q1');
reset role;
update public.devices set revoked_at = now() where session_id = pg_temp.s('q1');
set local role service_role;
select throws_ok($$ select * from public.deliver_device_transfer(pg_temp.u('kate'), pg_temp.s('q2'), pg_temp.tid('kate')) $$,
  'P0002', 'transfert introuvable', 'source révoquée entre le dépôt et la relève : relève refusée (même erreur)');
reset role;
select results_eq(
  $$ select (select count(*) from private.auth_attempts where action = 'key_backup_delivery'
               and subject_hash = sha256(uuid_send(pg_temp.u('kate')))),
            (select count(*) from audit.audit_log where action = 'device_transfer_delivered'
               and actor_id = pg_temp.u('kate')),
            (select envelope = pg_temp.env(11) and delivered_at is null
               from public.device_transfers where id = pg_temp.tid('kate')) $$,
  $$ values (0::bigint, 0::bigint, true) $$,
  'source révoquée : remise ni comptée ni journalisée, enveloppe toujours en base mais non remise');

-- (e) Source simplement déconnectée entre le dépôt et la relève (seconde
-- relecture, N3) : sa session disparaît (déconnexion ; devices.session_id
-- passe à NULL par la clé étrangère ON DELETE SET NULL), mais l'appareil
-- n'est pas révoqué. Choix figé ici : une déconnexion n'est pas un retrait de
-- confiance, la relève d'un transfert confirmé réussit.
set local role service_role;
select lives_ok(
  $$ select pg_temp.start('liam', 'liam', 'l2', 121);
     select * from public.join_device_transfer(pg_temp.u('liam'), pg_temp.s('l1'), pg_temp.tid('liam'), pg_temp.pk(121), pg_temp.pk(122));
     select public.seal_device_transfer(pg_temp.u('liam'), pg_temp.s('l1'), pg_temp.tid('liam'), pg_temp.env(12), pg_temp.k('liam1')) $$,
  'liam : ouverture, jonction et dépôt par l1');
reset role;
create temporary table liam_source as select pg_temp.dev('l1') as id;
delete from auth.sessions where id = pg_temp.s('l1');
set local role service_role;
select results_eq(
  $$ select user_key_id, envelope from public.deliver_device_transfer(pg_temp.u('liam'), pg_temp.s('l2'), pg_temp.tid('liam')) $$,
  $$ values (pg_temp.k('liam1'), pg_temp.env(12)) $$,
  'source déconnectée (non révoquée) : la relève réussit et renvoie l''enveloppe');
reset role;
select results_eq(
  $$ select (select d.session_id is null and d.revoked_at is null and d.verified_at is not null
               from public.devices as d where d.id = (select id from liam_source)),
            (select attempt_count from private.auth_attempts where action = 'key_backup_delivery'
               and subject_kind = 'identifier' and subject_hash = sha256(uuid_send(pg_temp.u('liam')))),
            (select count(*) from audit.audit_log where action = 'device_transfer_delivered'
               and actor_id = pg_temp.u('liam') and target_id = pg_temp.dev('l2')) $$,
  $$ values (true, 1, 1::bigint) $$,
  'source déconnectée : appareil détaché mais non révoqué, remise comptée sur key_backup_delivery et journalisée');

-- -----------------------------------------------------------------------------
-- 13. Purge
-- -----------------------------------------------------------------------------

create temporary table expected_purge as
  select count(*) as n from public.device_transfers where expires_at <= now() or delivered_at is not null;

select cmp_ok((select n from expected_purge), '>=', 2::bigint,
  'purge : au moins un transfert expiré (erin) et un relevé (alice) à purger');
set local role service_role;
create temporary table purge_run as select * from public.run_maintenance_purges();
reset role;
select is((select p.device_transfers from purge_run as p), (select n from expected_purge),
  'purge : run_maintenance_purges renvoie le nombre de transferts expirés ou relevés supprimés');
select results_eq(
  $$ select (select count(*) from public.device_transfers where expires_at <= now() or delivered_at is not null),
            (select count(*) from public.device_transfers where id = pg_temp.tid('grace')) $$,
  $$ values (0::bigint, 1::bigint) $$,
  'purge : plus aucun transfert expiré ni relevé, les transferts en cours restent');

-- -----------------------------------------------------------------------------
-- 14. Contraintes et cascades
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.device_transfers (user_id, target_device_id, target_public_key, expires_at)
     values (pg_temp.u('alice'), pg_temp.dev('b2'), pg_temp.pk(1), now() + interval '1 minute') $$,
  '23503', null,
  'clé étrangère composite : un appareil cible d''un autre compte est refusé, même pour le propriétaire de la base');
select throws_ok(
  $$ insert into public.device_transfers (user_id, target_device_id, target_public_key, expires_at, user_key_id,
                                          envelope, sealed_at)
     values (pg_temp.u('bob'), pg_temp.dev('b2'), pg_temp.pk(1), now() + interval '1 minute', pg_temp.k('bob1'),
             pg_temp.env(1), now()) $$,
  '23514', null,
  'contrainte d''état : pas de dépôt sans jonction');
select throws_ok(
  $$ insert into public.device_transfers (user_id, target_device_id, target_public_key, expires_at)
     values (pg_temp.u('bob'), pg_temp.dev('b2'), pg_temp.pk(1), now() + interval '6 minutes') $$,
  '23514', null,
  'contrainte : durée de vie de 5 minutes au plus');
delete from auth.users where id = pg_temp.u('grace');
select is((select count(*) from public.device_transfers where user_id = pg_temp.u('grace')), 0::bigint,
  'cascade : supprimer le compte supprime ses transferts');

select * from finish();
rollback;
