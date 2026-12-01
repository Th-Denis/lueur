-- =============================================================================
-- Tests du résultat de public.remove_passkey_backup (pgTAP), migration
-- 20261211090000_passkey_remove_returns_found (ADR 0032, D5 ; relecture de
-- sécurité N1) :
--   1. structure : renvoie boolean, SECURITY DEFINER, search_path vide,
--      VOLATILE, EXECUTE pour service_role seulement, commentaire à jour,
--      aucun objet de la base ne dépend de la fonction ;
--   2. droits : anon et authenticated ne peuvent pas l'appeler (42501) ;
--   3. gardes inchangées : 22023 argument NULL, 42501 appareil non vérifié,
--      session d'un autre compte, appareil révoqué ; rien n'est retiré ;
--   4. résultat : FAUX pour une passkey inconnue ou d'un autre compte (ni
--      compteur ni journal, l'autre compte intact) ; VRAI pour un retrait
--      effectif (ligne supprimée, journal passkey_backup_removed ciblant la
--      ligne, retrait compté) ; FAUX au second appel (idempotent, ni second
--      événement ni comptage) ;
--   5. compteur passkey_backup_change verrouillé : retrait effectif refusé en
--      23514 sans HINT (ligne conservée), retrait sans effet → FAUX sans
--      erreur.
--
-- Ce que ce test ne couvre pas : deux retraits concurrents de la même passkey
-- (deux sessions) ; la sérialisation repose sur le verrou FOR UPDATE, à
-- vérifier par un test d'intégration à deux connexions.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (cas nominal), bob (autre
-- compte), erin (limite de débit). Sessions : md5('session:' || code) ; « a1 »
-- vérifiée, « a2 » non vérifiée, « a3 » révoquée. Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(25);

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

-- Identifiant de passkey fictif n° p_code : base64url de 22 caractères.
create function pg_temp.cid(p_code text)
returns text
language sql
immutable
as $$
  select rpad('cred' || p_code, 22, 'A');
$$;
grant execute on function pg_temp.cid(text) to anon, authenticated, service_role;

-- Enveloppe v1 fictive : octet de version 1 puis 168 octets p_byte.
create function pg_temp.env(p_byte integer)
returns bytea
language sql
immutable
as $$
  select decode('01' || repeat(lpad(to_hex(p_byte), 2, '0'), 168), 'hex');
$$;
grant execute on function pg_temp.env(integer) to anon, authenticated, service_role;

-- Résultat d'une instruction : 'ok', ou SQLSTATE suivi de « /HINT » s'il y en a.
create function pg_temp.outcome(p_sql text)
returns text
language plpgsql
as $$
declare
  v_state text;
  v_hint text;
begin
  execute p_sql;
  return 'ok';
exception
  when others then
    get stacked diagnostics v_state = returned_sqlstate, v_hint = pg_exception_hint;
    return v_state || coalesce('/' || nullif(v_hint, ''), '');
end;
$$;
grant execute on function pg_temp.outcome(text) to anon, authenticated, service_role;

-- Compteur passkey_backup_change par compte (NULL s'il n'existe pas).
create function pg_temp.change_count(p_name text)
returns integer
language sql
stable
as $$
  select a.attempt_count from private.auth_attempts as a
  where a.action = 'passkey_backup_change' and a.subject_kind = 'identifier'
    and a.subject_hash = sha256(uuid_send(pg_temp.u(p_name)));
$$;

create function pg_temp.add_session(p_name text, p_code text, p_verified boolean)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil', 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  if p_verified then
    perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
  end if;
end;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'erin']) as n;

insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['alice', 'bob', 'erin']) as n;

insert into public.user_keys (id, user_id, enc_public_key, sign_public_key)
select pg_temp.k(n), pg_temp.u(n),
       sha256(convert_to('enc:' || n, 'UTF8')), sha256(convert_to('sign:' || n, 'UTF8'))
from unnest(array['alice', 'bob', 'erin']) as n;

select pg_temp.add_session('alice', 'a1', true);
select pg_temp.add_session('alice', 'a2', false);
select pg_temp.add_session('alice', 'a3', true);
select pg_temp.add_session('bob', 'b1', true);
select pg_temp.add_session('erin', 'e1', true);
select set_config('request.jwt.claims', '', true);

-- a3 : appareil vérifié puis révoqué.
update public.devices set revoked_at = now() where session_id = pg_temp.s('a3');

-- alice et bob enregistrent chacun une passkey ; bob avec l'identifiant
-- pg_temp.cid('b'), qu'alice tentera de retirer depuis son compte.
set local role service_role;
select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice'));
select public.register_passkey_backup(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.cid('b'), pg_temp.env(2), pg_temp.k('bob'));
reset role;

-- Identifiant de la ligne d'alice, pour la cible du journal.
create temporary table alice_row as
select b.id from public.user_key_passkey_backups as b where b.user_id = pg_temp.u('alice');

-- -----------------------------------------------------------------------------
-- 1. Structure
-- -----------------------------------------------------------------------------

select is(
  pg_get_function_result('public.remove_passkey_backup(uuid, uuid, text)'::regprocedure),
  'boolean',
  'remove_passkey_backup renvoie boolean');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p where p.oid = 'public.remove_passkey_backup(uuid, uuid, text)'::regprocedure),
  'SECURITY DEFINER, search_path vide, VOLATILE (inchangés)');
select ok(
  has_function_privilege('service_role', 'public.remove_passkey_backup(uuid, uuid, text)', 'execute')
    and not has_function_privilege('authenticated', 'public.remove_passkey_backup(uuid, uuid, text)', 'execute')
    and not has_function_privilege('anon', 'public.remove_passkey_backup(uuid, uuid, text)', 'execute')
    and not exists (
      select 1
      from pg_proc as p, aclexplode(p.proacl) as a
      where p.oid = 'public.remove_passkey_backup(uuid, uuid, text)'::regprocedure
        and a.grantee = 0
    ),
  'EXECUTE pour service_role seulement (ni PUBLIC, ni anon, ni authenticated)');
select ok(
  obj_description('public.remove_passkey_backup(uuid, uuid, text)'::regprocedure, 'pg_proc')
    ~ 'Renvoie VRAI si et seulement si une sauvegarde a été supprimée par cet appel',
  'le commentaire décrit le résultat');
select is(
  (select count(*) from pg_depend as d
   where d.refclassid = 'pg_proc'::regclass
     and d.refobjid = 'public.remove_passkey_backup(uuid, uuid, text)'::regprocedure
     and d.deptype = 'n'),
  0::bigint,
  'aucun objet de la base ne dépend de la fonction');

-- -----------------------------------------------------------------------------
-- 2. Droits
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')) $$,
  '42501', null, 'anon ne peut pas appeler remove_passkey_backup');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('a1'))::text, true);
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')) $$,
  '42501', null, 'authenticated (appareil vérifié) ne peut pas appeler remove_passkey_backup');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 3. Gardes inchangées
-- -----------------------------------------------------------------------------

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.remove_passkey_backup(null, pg_temp.s('a1'), pg_temp.cid('a')) $$,
     $$ select public.remove_passkey_backup(pg_temp.u('alice'), null, pg_temp.cid('a')) $$,
     $$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), null) $$
   ]) as q),
  array['22023'],
  'chaque argument NULL est refusé en 22023');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'appareil non vérifié refusé');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'session d''un autre compte refusée');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'appareil révoqué refusé');
reset role;
select results_eq(
  $$ select (select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('alice')),
            pg_temp.change_count('alice'),
            (select count(*) from audit.audit_log where action = 'passkey_backup_removed') $$,
  $$ values (1::bigint, 1, 0::bigint) $$,
  'refus : rien n''est retiré, compté ni journalisé');

-- -----------------------------------------------------------------------------
-- 4. Résultat
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('inconnue')), false,
  'passkey inconnue : FAUX');
select is(public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('b')), false,
  'passkey d''un autre compte (même identifiant) : FAUX');
select is(public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), 'mal formé !'), false,
  'identifiant mal formé : FAUX, sans erreur');
reset role;
select results_eq(
  $$ select (select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('bob')),
            pg_temp.change_count('alice'),
            (select count(*) from audit.audit_log where action = 'passkey_backup_removed') $$,
  $$ values (1::bigint, 1, 0::bigint) $$,
  'retraits sans effet : la passkey de bob est intacte, ni compteur ni journal');

set local role service_role;
select is(public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')), true,
  'retrait effectif : VRAI');
reset role;
select results_eq(
  $$ select (select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('alice')),
            (select count(*) from audit.audit_log as l join alice_row as a on a.id = l.target_id
             where l.action = 'passkey_backup_removed' and l.actor_id = pg_temp.u('alice')),
            pg_temp.change_count('alice') $$,
  $$ values (0::bigint, 1::bigint, 2) $$,
  'retrait effectif : ligne supprimée, journal passkey_backup_removed (cible : la ligne), retrait compté');

set local role service_role;
select is(public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')), false,
  'second appel : FAUX (idempotent)');
reset role;
select results_eq(
  $$ select (select count(*) from audit.audit_log where action = 'passkey_backup_removed'),
            pg_temp.change_count('alice') $$,
  $$ values (1::bigint, 2) $$,
  'second appel : ni second événement ni comptage');

-- -----------------------------------------------------------------------------
-- 5. Compteur passkey_backup_change verrouillé (erin)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('e'), pg_temp.env(n), pg_temp.k('erin'))
     from generate_series(1, 10) as n $$,
  'erin : 10 enregistrements (remplacements compris), le compteur est verrouillé');
select is(
  pg_temp.outcome($$ select public.remove_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('e')) $$),
  '23514',
  'verrou : retrait effectif refusé en 23514, sans HINT');
select is(public.remove_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('inconnue')), false,
  'verrou : retrait sans effet → FAUX, sans erreur');
reset role;
select is((select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('erin')), 1::bigint,
  'verrou : la passkey d''erin est toujours là');
select is((select count(*) from audit.audit_log where action = 'passkey_backup_removed' and actor_id = pg_temp.u('erin')),
  0::bigint,
  'verrou : aucun événement passkey_backup_removed pour erin');

select * from finish();

rollback;
