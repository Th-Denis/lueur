-- =============================================================================
-- Tests de la réservation des codes TOTP (pgTAP), migration
-- 20261129163213_mfa_recovery_codes, section 6 (OWASP ASVS V2.8.4) :
--   - droits : EXECUTE pour service_role seulement (déclaré, et appel réel
--     refusé sans session et à authenticated, 42501) ; aucune table lisible
--     ni écrivable par les rôles de l'API, service_role compris ;
--   - premier appel true, rejeu false, rien d'écrit en double ;
--   - comptes indépendants ;
--   - purge des lignes du compte de plus de 3 minutes, pas des autres comptes
--     ni des lignes récentes ;
--   - cascade à la suppression du compte ;
--   - erreurs 22023 au message neutre.
--
-- Utilisateurs fictifs : A (aaaa…) et B (bbbb…).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(29);

-- Empreinte fictive n° p_n : p_len octets identiques (32 par défaut).
create function pg_temp.h(p_n integer, p_len integer default 32)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), p_len), 'hex');
$$;
grant execute on function pg_temp.h(integer, integer) to service_role;

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'claim_totp_code', array['uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur claim_totp_code');
select function_privs_are('public', 'claim_totp_code', array['uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur claim_totp_code');
select function_privs_are('public', 'claim_totp_code', array['uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur claim_totp_code');

select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p where p.oid = 'public.claim_totp_code(uuid, bytea)'::regprocedure),
  'claim_totp_code est SECURITY DEFINER, search_path vide, VOLATILE'
);
select ok(
  not has_function_privilege('service_role', 'private.totp_code_reuse_window()', 'execute')
    and not has_function_privilege('authenticated', 'private.totp_code_reuse_window()', 'execute'),
  'private.totp_code_reuse_window est interne (aucun EXECUTE)'
);
select is(private.totp_code_reuse_window(), interval '3 minutes', 'un code reste réservé 3 minutes');

select ok(
  (select bool_and(not has_table_privilege(r.role, 'private.mfa_totp_codes_used', p.priv))
   from (values ('anon'), ('authenticated'), ('service_role')) as r (role)
   cross join (values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references')) as p (priv)),
  'aucun droit sur private.mfa_totp_codes_used pour anon, authenticated et service_role'
);

set local role service_role;
select throws_ok($$ select count(*) from private.mfa_totp_codes_used $$,
  '42501', null, 'service_role ne lit pas directement la table');
reset role;

set local role anon;
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)) $$,
  '42501', null, 'sans session : claim_totp_code refusée');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)) $$,
  '42501', null, 'authenticated (titulaire) ne peut pas appeler claim_totp_code');
reset role;
select set_config('request.jwt.claims', '', true);

select is((select count(*) from private.mfa_totp_codes_used), 0::bigint, 'les appels refusés n''ont rien écrit');

-- -----------------------------------------------------------------------------
-- Erreurs 22023 (message neutre)
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.claim_totp_code(null, pg_temp.h(1)) $$,
  '22023', 'paramètres invalides', 'utilisateur NULL refusé, message neutre');
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null) $$,
  '22023', 'paramètres invalides', 'empreinte NULL refusée');
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1, 31)) $$,
  '22023', 'paramètres invalides', 'empreinte de 31 octets refusée');
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1, 33)) $$,
  '22023', 'paramètres invalides', 'empreinte de 33 octets refusée');
select throws_ok($$ select public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ''::bytea) $$,
  '22023', 'paramètres invalides', 'empreinte vide refusée');

-- -----------------------------------------------------------------------------
-- Usage unique et indépendance des comptes
-- -----------------------------------------------------------------------------

select is(public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)), true,
  'premier appel : code jamais présenté, true');
select is(public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)), false,
  'rejeu du même code : false');
select is(public.claim_totp_code('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.h(1)), true,
  'le même code pour un autre compte est indépendant : true');
select is(public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(2)), true,
  'un autre code du même compte : true');
reset role;

select results_eq(
  $$ select user_id, code_hash, used_at from private.mfa_totp_codes_used
     order by user_id, code_hash $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.h(1), now()),
            ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.h(2), now()),
            ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid, pg_temp.h(1), now()) $$,
  'une ligne par (compte, code), datée par le serveur, sans doublon'
);

-- -----------------------------------------------------------------------------
-- Purge après 3 minutes (dates modifiées en tant que propriétaire)
-- -----------------------------------------------------------------------------

-- h(1) de A et de B présentés il y a plus de 3 minutes ; h(2) de A juste
-- à la limite (non purgé : la purge est stricte, `<`).
update private.mfa_totp_codes_used
set used_at = now() - interval '3 minutes 1 second'
where code_hash = pg_temp.h(1);
update private.mfa_totp_codes_used
set used_at = now() - interval '3 minutes'
where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and code_hash = pg_temp.h(2);

set local role service_role;
select is(public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(1)), true,
  'après 3 minutes, la réservation échue est purgée et le code redevient présentable');
select is(public.claim_totp_code('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(2)), false,
  'un code présenté il y a exactement 3 minutes reste réservé');
reset role;

select results_eq(
  $$ select user_id, code_hash, used_at from private.mfa_totp_codes_used
     order by user_id, code_hash $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.h(1), now()),
            ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.h(2), now() - interval '3 minutes'),
            ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid, pg_temp.h(1), now() - interval '3 minutes 1 second') $$,
  'la purge ne touche que le compte appelant : la ligne échue de B reste jusqu''à son prochain appel'
);

set local role service_role;
select is(public.claim_totp_code('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.h(9)), true,
  'B présente un nouveau code');
reset role;
select is(
  (select count(*) from private.mfa_totp_codes_used where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  1::bigint,
  'l''appel de B a purgé sa réservation échue (reste son nouveau code)'
);

-- -----------------------------------------------------------------------------
-- Contrainte et cascade
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into private.mfa_totp_codes_used (user_id, code_hash)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.h(3, 31)) $$,
  '23514', null, 'une empreinte de 31 octets est refusée par la contrainte CHECK');

delete from auth.users where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

select is(
  (select count(*) from private.mfa_totp_codes_used where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  0::bigint,
  'cascade : la suppression du compte supprime ses codes réservés'
);
select is(
  (select count(*) from private.mfa_totp_codes_used where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  1::bigint,
  'cascade : les codes des autres comptes restent'
);

select * from finish();
rollback;
