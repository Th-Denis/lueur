-- =============================================================================
-- Tests des enrôlements MFA et des codes de secours (pgTAP), migration
-- 20261129163213_mfa_recovery_codes :
--   - droits : EXECUTE pour service_role seulement (droits déclarés et appel
--     réel refusé à anon sans session et à authenticated, 42501) ; aucune
--     table lisible ni écrivable par les rôles de l'API, service_role compris ;
--   - register_mfa_enrollment : arguments NULL, nombre, taille, doublons et
--     éléments NULL des empreintes (22023, message neutre) ; facteur d'un
--     autre utilisateur, non vérifié, non TOTP ou inconnu (P0002, un seul
--     message) ; effet réel, journal, remplacement, verrou consultatif ;
--   - consume_mfa_recovery_code : usage unique, code d'un autre utilisateur,
--     code d'un enrôlement remplacé, journal (une seule trace), NULL sans
--     erreur distincte ;
--   - unknown_verified_mfa_factors et remaining_mfa_recovery_codes ;
--   - contraintes en base et cascades (suppression du facteur, du compte) ;
--   - mfa_recovery_code_used et mfa_factor_enrolled, écrits par la base, sont
--     refusés par public.record_auth_event (22023).
--
-- Utilisateurs fictifs : A (aaaa…) avec deux TOTP vérifiés (…a1, …a2), un
-- TOTP non vérifié (…a3) et un WebAuthn vérifié (…a4) ; B (bbbb…) avec un
-- TOTP vérifié (…b1) ; D (dddd…) sans facteur.
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(91);

-- Empreinte fictive n° p_n : p_len octets identiques (32 par défaut).
create function pg_temp.h(p_n integer, p_len integer default 32)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), p_len), 'hex');
$$;
grant execute on function pg_temp.h(integer, integer) to service_role;

-- p_count empreintes distinctes h(p_base) … h(p_base + p_count - 1).
create function pg_temp.hashes(p_base integer, p_count integer default 10)
returns bytea[]
language sql
immutable
as $$
  select coalesce(array_agg(pg_temp.h(p_base + g.n) order by g.n), '{}'::bytea[])
  from generate_series(0, p_count - 1) as g (n);
$$;
grant execute on function pg_temp.hashes(integer, integer) to service_role;

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd@example.test');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values
  ('0f000000-0000-4000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'TOTP 1', 'totp', 'verified', now() - interval '4 minutes', now()),
  ('0f000000-0000-4000-8000-0000000000a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'TOTP 2', 'totp', 'verified', now() - interval '3 minutes', now()),
  ('0f000000-0000-4000-8000-0000000000a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'TOTP 3', 'totp', 'unverified', now() - interval '2 minutes', now()),
  ('0f000000-0000-4000-8000-0000000000a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Clé', 'webauthn', 'verified', now() - interval '1 minute', now()),
  ('0f000000-0000-4000-8000-0000000000b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'TOTP B', 'totp', 'verified', now(), now());

-- -----------------------------------------------------------------------------
-- Droits déclarés
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'register_mfa_enrollment', array['uuid', 'uuid', 'bytea[]'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur register_mfa_enrollment');
select function_privs_are('public', 'register_mfa_enrollment', array['uuid', 'uuid', 'bytea[]'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur register_mfa_enrollment');
select function_privs_are('public', 'register_mfa_enrollment', array['uuid', 'uuid', 'bytea[]'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur register_mfa_enrollment');

select function_privs_are('public', 'consume_mfa_recovery_code', array['uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur consume_mfa_recovery_code');
select function_privs_are('public', 'consume_mfa_recovery_code', array['uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur consume_mfa_recovery_code');
select function_privs_are('public', 'consume_mfa_recovery_code', array['uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur consume_mfa_recovery_code');

select function_privs_are('public', 'unknown_verified_mfa_factors', array['uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur unknown_verified_mfa_factors');
select function_privs_are('public', 'unknown_verified_mfa_factors', array['uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur unknown_verified_mfa_factors');
select function_privs_are('public', 'unknown_verified_mfa_factors', array['uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur unknown_verified_mfa_factors');

select function_privs_are('public', 'remaining_mfa_recovery_codes', array['uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur remaining_mfa_recovery_codes');
select function_privs_are('public', 'remaining_mfa_recovery_codes', array['uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur remaining_mfa_recovery_codes');
select function_privs_are('public', 'remaining_mfa_recovery_codes', array['uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur remaining_mfa_recovery_codes');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
   from pg_proc as p
   where p.oid in (
     'public.register_mfa_enrollment(uuid, uuid, bytea[])'::regprocedure,
     'public.consume_mfa_recovery_code(uuid, bytea)'::regprocedure,
     'public.unknown_verified_mfa_factors(uuid)'::regprocedure,
     'public.remaining_mfa_recovery_codes(uuid)'::regprocedure
   )),
  'les quatre enveloppes sont SECURITY DEFINER avec search_path vide'
);

-- VOLATILE pour les écritures (transaction en écriture sous PostgREST),
-- STABLE pour les lectures (transaction en lecture seule).
select results_eq(
  $$ select p.proname::text collate "C", p.provolatile::text collate "C" from pg_proc as p
     where p.oid in (
       'public.register_mfa_enrollment(uuid, uuid, bytea[])'::regprocedure,
       'public.consume_mfa_recovery_code(uuid, bytea)'::regprocedure,
       'public.unknown_verified_mfa_factors(uuid)'::regprocedure,
       'public.remaining_mfa_recovery_codes(uuid)'::regprocedure
     )
     order by 1 $$,
  $$ values ('consume_mfa_recovery_code' collate "C", 'v' collate "C"), ('register_mfa_enrollment', 'v'),
            ('remaining_mfa_recovery_codes', 's'), ('unknown_verified_mfa_factors', 's') $$,
  'écritures VOLATILE, lectures STABLE'
);

select ok(
  not has_function_privilege('service_role', 'private.mfa_recovery_code_count()', 'execute')
    and not has_function_privilege('authenticated', 'private.mfa_recovery_code_count()', 'execute'),
  'private.mfa_recovery_code_count est interne (aucun EXECUTE pour les rôles de l''API)'
);
select is(private.mfa_recovery_code_count(), 10, '10 codes de secours par enrôlement');

-- Tables : aucun droit pour les rôles de l'API, service_role compris.
select ok(
  (select bool_and(not has_table_privilege(r.role, t.tbl, p.priv))
   from (values ('anon'), ('authenticated'), ('service_role')) as r (role)
   cross join (values ('private.mfa_enrollments'), ('private.mfa_recovery_codes')) as t (tbl)
   cross join (values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references')) as p (priv)),
  'aucun droit sur private.mfa_enrollments ni private.mfa_recovery_codes pour anon, authenticated et service_role'
);

set local role service_role;
select throws_ok($$ select count(*) from private.mfa_recovery_codes $$,
  '42501', null, 'service_role ne lit pas directement les empreintes des codes');
select throws_ok($$ insert into private.mfa_enrollments (factor_id, user_id)
                    values ('0f000000-0000-4000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null, 'service_role n''écrit pas directement un enrôlement');
reset role;

-- -----------------------------------------------------------------------------
-- Appel réel refusé sans session (anon) et à authenticated (même titulaire)
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1)) $$,
  '42501', null, 'sans session : register_mfa_enrollment refusée');
select throws_ok(
  $$ select public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)) $$,
  '42501', null, 'sans session : consume_mfa_recovery_code refusée');
select throws_ok(
  $$ select * from public.unknown_verified_mfa_factors('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null, 'sans session : unknown_verified_mfa_factors refusée');
select throws_ok(
  $$ select public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null, 'sans session : remaining_mfa_recovery_codes refusée');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}', true);
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1)) $$,
  '42501', null, 'authenticated (titulaire, aal2) ne peut pas appeler register_mfa_enrollment');
select throws_ok(
  $$ select public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)) $$,
  '42501', null, 'authenticated ne peut pas appeler consume_mfa_recovery_code');
select throws_ok(
  $$ select * from public.unknown_verified_mfa_factors('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null, 'authenticated ne peut pas appeler unknown_verified_mfa_factors');
select throws_ok(
  $$ select public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null, 'authenticated ne peut pas appeler remaining_mfa_recovery_codes');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- register_mfa_enrollment : arguments invalides (22023, message neutre)
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok(
  $$ select public.register_mfa_enrollment(null, '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1)) $$,
  '22023', 'paramètres invalides', 'register : utilisateur NULL refusé, message neutre');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, pg_temp.hashes(1)) $$,
  '22023', 'paramètres invalides', 'register : facteur NULL refusé');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', null) $$,
  '22023', 'paramètres invalides', 'register : tableau NULL refusé');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', '{}'::bytea[]) $$,
  '22023', 'paramètres invalides', 'register : tableau vide refusé');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 9)) $$,
  '22023', 'paramètres invalides', 'register : 9 empreintes refusées');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 11)) $$,
  '22023', 'paramètres invalides', 'register : 11 empreintes refusées');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 9) || pg_temp.h(99, 31)) $$,
  '22023', 'paramètres invalides', 'register : une empreinte de 31 octets refusée');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 9) || pg_temp.h(99, 33)) $$,
  '22023', 'paramètres invalides', 'register : une empreinte de 33 octets refusée');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 9) || null::bytea) $$,
  '22023', 'paramètres invalides', 'register : un élément NULL refusé');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1, 9) || pg_temp.h(1)) $$,
  '22023', 'paramètres invalides', 'register : 10 empreintes dont un doublon refusées');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1',
       array[pg_temp.hashes(1, 5), pg_temp.hashes(6, 5)]) $$,
  '22023', 'paramètres invalides', 'register : tableau à deux dimensions (2 × 5) refusé');

-- -----------------------------------------------------------------------------
-- register_mfa_enrollment : facteur refusé (P0002, un seul message)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000b1', pg_temp.hashes(1)) $$,
  'P0002', 'facteur introuvable', 'register : facteur d''un autre utilisateur refusé');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a3', pg_temp.hashes(1)) $$,
  'P0002', 'facteur introuvable', 'register : facteur TOTP non vérifié refusé (même message)');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a4', pg_temp.hashes(1)) $$,
  'P0002', 'facteur introuvable', 'register : facteur vérifié mais non TOTP (webauthn) refusé (même message)');
select throws_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-00000000ffff', pg_temp.hashes(1)) $$,
  'P0002', 'facteur introuvable', 'register : facteur inconnu refusé (même message)');
select throws_ok(
  $$ select public.register_mfa_enrollment('cccccccc-cccc-4ccc-8ccc-cccccccccccc',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1)) $$,
  'P0002', 'facteur introuvable', 'register : utilisateur inconnu refusé (même message)');

reset role;

select is(
  (select count(*) from private.mfa_enrollments) + (select count(*) from private.mfa_recovery_codes)
    + (select count(*) from audit.audit_log),
  0::bigint,
  'les appels refusés n''ont rien écrit (enrôlements, codes, journal)'
);

-- -----------------------------------------------------------------------------
-- register_mfa_enrollment : effet réel
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a1', pg_temp.hashes(1)) $$,
  'register : TOTP vérifié de l''utilisateur et 10 empreintes distinctes acceptés');
reset role;

select results_eq(
  $$ select factor_id, user_id, created_at from private.mfa_enrollments $$,
  $$ values ('0f000000-0000-4000-8000-0000000000a1'::uuid, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, now()) $$,
  'un enrôlement : facteur a1 de A, daté par le serveur'
);
select set_eq(
  $$ select code_hash from private.mfa_recovery_codes
     where factor_id = '0f000000-0000-4000-8000-0000000000a1' and used_at is null $$,
  $$ select unnest(pg_temp.hashes(1)) $$,
  'les 10 empreintes reçues sont stockées telles quelles, non utilisées'
);

-- Verrou consultatif de sérialisation par utilisateur, tenu jusqu'à la fin de
-- la transaction (le test entier en est une).
select ok(
  exists (
    select 1 from pg_locks as l
    where l.locktype = 'advisory'
      and l.pid = pg_backend_pid()
      and l.objsubid = 1
      and ((l.classid::bigint << 32) | l.objid::bigint)
          = hashtextextended('mfa_enrollment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 0)
  ),
  'register prend le verrou consultatif de transaction de l''utilisateur'
);

select results_eq(
  $$ select actor_id, target_id, ip_hash from audit.audit_log where action = 'mfa_factor_enrolled' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, '0f000000-0000-4000-8000-0000000000a1'::uuid, null::bytea) $$,
  'register journalise mfa_factor_enrolled (acteur : A, cible : le facteur)'
);

set local role service_role;
select is(public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 10,
  'remaining : 10 codes restants après l''enrôlement');
select is(public.remaining_mfa_recovery_codes('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), 0,
  'remaining : 0 pour un utilisateur sans enrôlement');
select is(public.remaining_mfa_recovery_codes('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), 0,
  'remaining : 0 pour un utilisateur inconnu');
select throws_ok($$ select public.remaining_mfa_recovery_codes(null) $$,
  '22023', 'paramètres invalides', 'remaining : utilisateur NULL refusé, message neutre');

select results_eq(
  $$ select * from public.unknown_verified_mfa_factors('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  $$ values ('0f000000-0000-4000-8000-0000000000a2'::uuid), ('0f000000-0000-4000-8000-0000000000a4'::uuid) $$,
  'unknown : facteurs vérifiés non enregistrés de A, tout type, du plus ancien au plus récent (ni a1 connu, ni a3 non vérifié)'
);
select results_eq(
  $$ select * from public.unknown_verified_mfa_factors('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') $$,
  $$ values ('0f000000-0000-4000-8000-0000000000b1'::uuid) $$,
  'unknown : le TOTP vérifié de B, jamais enregistré, est inconnu'
);
select is_empty(
  $$ select * from public.unknown_verified_mfa_factors('cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  'unknown : ensemble vide pour un utilisateur sans facteur'
);
select throws_ok($$ select * from public.unknown_verified_mfa_factors(null) $$,
  '22023', 'paramètres invalides', 'unknown : utilisateur NULL refusé, message neutre');

-- -----------------------------------------------------------------------------
-- consume_mfa_recovery_code
-- -----------------------------------------------------------------------------

select throws_ok($$ select public.consume_mfa_recovery_code(null, pg_temp.h(1)) $$,
  '22023', 'paramètres invalides', 'consume : utilisateur NULL refusé, message neutre');
select throws_ok($$ select public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null) $$,
  '22023', 'paramètres invalides', 'consume : empreinte NULL refusée');
select throws_ok(
  $$ select public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1, 31)) $$,
  '22023', 'paramètres invalides', 'consume : empreinte de 31 octets refusée');

select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(200)), null::uuid,
  'consume : code inconnu, NULL sans erreur');
select is(public.consume_mfa_recovery_code('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.h(1)), null::uuid,
  'consume : le code de A présenté pour B donne NULL');
select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)),
  '0f000000-0000-4000-8000-0000000000a1'::uuid,
  'consume : un code valide de A renvoie son facteur TOTP');
select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)), null::uuid,
  'consume : usage unique, le même code une seconde fois donne NULL');
select is(public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 9,
  'remaining : 9 codes restants après un usage');
reset role;

select results_eq(
  $$ select used_at from private.mfa_recovery_codes where code_hash = pg_temp.h(1) $$,
  $$ values (now()) $$,
  'le code utilisé est marqué à l''heure du serveur, et conservé'
);
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'mfa_recovery_code_used' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, '0f000000-0000-4000-8000-0000000000a1'::uuid) $$,
  'un seul événement mfa_recovery_code_used (le rejeu et les échecs ne journalisent rien)'
);

set local role service_role;
select throws_ok($$ select public.record_auth_event('mfa_recovery_code_used', null, null) $$,
  '22023', 'paramètres invalides', 'record_auth_event refuse mfa_recovery_code_used (écrit par la base seulement)');
select throws_ok($$ select public.record_auth_event('mfa_factor_enrolled', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null) $$,
  '22023', 'paramètres invalides', 'record_auth_event refuse mfa_factor_enrolled (écrit par register_mfa_enrollment seulement)');

-- -----------------------------------------------------------------------------
-- Remplacement de l'enrôlement
-- -----------------------------------------------------------------------------

select lives_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a2', pg_temp.hashes(30)) $$,
  'register : un nouvel enrôlement de A sur un autre TOTP est accepté');
reset role;

select results_eq(
  $$ select e.factor_id, (select count(*) from private.mfa_recovery_codes as c where c.factor_id = e.factor_id)
     from private.mfa_enrollments as e where e.user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('0f000000-0000-4000-8000-0000000000a2'::uuid, 10::bigint) $$,
  'remplacement : un seul enrôlement pour A (a2), avec ses 10 codes'
);
select is(
  (select count(*) from private.mfa_recovery_codes where factor_id = '0f000000-0000-4000-8000-0000000000a1'),
  0::bigint,
  'remplacement : les codes de l''ancien enrôlement, utilisés ou non, ont disparu'
);

set local role service_role;
select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(2)), null::uuid,
  'remplacement : un code de l''ancien enrôlement ne sert plus');
select results_eq(
  $$ select * from public.unknown_verified_mfa_factors('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  $$ values ('0f000000-0000-4000-8000-0000000000a1'::uuid), ('0f000000-0000-4000-8000-0000000000a4'::uuid) $$,
  'remplacement : l''ancien TOTP a1 devient inconnu (à retirer de GoTrue par le serveur)'
);
select is(public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 10,
  'remplacement : 10 codes restants');

-- Régénération des codes sur le même facteur.
select lives_ok(
  $$ select public.register_mfa_enrollment('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '0f000000-0000-4000-8000-0000000000a2', pg_temp.hashes(50)) $$,
  'register : nouveaux codes pour le même facteur acceptés');
reset role;
select set_eq(
  $$ select code_hash from private.mfa_recovery_codes where factor_id = '0f000000-0000-4000-8000-0000000000a2' $$,
  $$ select unnest(pg_temp.hashes(50)) $$,
  'régénération : seuls les nouveaux codes restent'
);

-- Mêmes empreintes pour un autre utilisateur : l'unicité est par enrôlement.
set local role service_role;
select lives_ok(
  $$ select public.register_mfa_enrollment('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
       '0f000000-0000-4000-8000-0000000000b1', pg_temp.hashes(50)) $$,
  'register : B peut avoir les mêmes empreintes que A (unicité par enrôlement)');
select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(50)),
  '0f000000-0000-4000-8000-0000000000a2'::uuid,
  'consume : l''empreinte commune consomme le code de A seulement');
select is(public.remaining_mfa_recovery_codes('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), 10,
  'consume : le code de B portant la même empreinte reste intact');
reset role;

select is(
  (select count(*) from audit.audit_log where action = 'mfa_factor_enrolled'),
  4::bigint,
  'chaque enrôlement réussi est journalisé une fois (4)'
);

-- -----------------------------------------------------------------------------
-- Contraintes en base (propriétaire de la table)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into private.mfa_recovery_codes (factor_id, code_hash)
     values ('0f000000-0000-4000-8000-0000000000a2', pg_temp.h(51)) $$,
  '23505', null, 'une empreinte en double dans un enrôlement est refusée (UNIQUE)');
select throws_ok(
  $$ insert into private.mfa_recovery_codes (factor_id, code_hash)
     values ('0f000000-0000-4000-8000-0000000000a2', pg_temp.h(200, 31)) $$,
  '23514', null, 'une empreinte de 31 octets est refusée (CHECK)');
select throws_ok(
  $$ insert into private.mfa_enrollments (factor_id, user_id)
     values ('0f000000-0000-4000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '23505', null, 'un second enrôlement pour le même utilisateur est refusé (UNIQUE)');
select throws_ok(
  $$ insert into private.mfa_enrollments (factor_id, user_id)
     values ('0f000000-0000-4000-8000-00000000ffff', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') $$,
  '23503', null, 'un enrôlement d''un facteur inexistant est refusé (clé étrangère)');
select throws_ok(
  $$ update private.mfa_recovery_codes set used_at = created_at - interval '1 second'
     where code_hash = pg_temp.h(51) and factor_id = '0f000000-0000-4000-8000-0000000000a2' $$,
  '23514', null, 'used_at antérieur à created_at refusé (CHECK)');

-- -----------------------------------------------------------------------------
-- Cascades
-- -----------------------------------------------------------------------------

-- Retrait du facteur par GoTrue (API d'administration ou DELETE /factors).
delete from auth.mfa_factors where id = '0f000000-0000-4000-8000-0000000000a2';

select is(
  (select count(*) from private.mfa_enrollments where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    + (select count(*) from private.mfa_recovery_codes where factor_id = '0f000000-0000-4000-8000-0000000000a2'),
  0::bigint,
  'cascade : la suppression du facteur supprime l''enrôlement et ses codes'
);

set local role service_role;
select is(public.remaining_mfa_recovery_codes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 0,
  'cascade : plus aucun code restant pour A');
select is(public.consume_mfa_recovery_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(52)), null::uuid,
  'cascade : un code du facteur supprimé ne sert plus');
reset role;

-- Suppression du compte B (cascade de GoTrue sur ses facteurs et de la
-- nôtre sur user_id).
delete from auth.users where id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

select is(
  (select count(*) from private.mfa_enrollments where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    + (select count(*) from private.mfa_recovery_codes where factor_id = '0f000000-0000-4000-8000-0000000000b1'),
  0::bigint,
  'cascade : la suppression du compte supprime son enrôlement et ses codes'
);
select is(
  (select count(*) from audit.audit_log where actor_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  1::bigint,
  'le journal de B survit à la suppression du compte'
);

select * from finish();
rollback;
