-- =============================================================================
-- Tests des sauvegardes des clés par passkey (pgTAP), migration
-- 20261210090000_passkey_backups (ADR 0032, D3) :
--   1. structure : table public.user_key_passkey_backups (colonnes, domaines,
--      clé étrangère composite en cascade, unicité, RLS sans politique, aucun
--      droit) ; fonctions SECURITY DEFINER, search_path vide, volatilité,
--      EXECUTE pour service_role seulement ; règles et liste fermée de
--      passkey_backup_change ; événements refusés par record_auth_event ;
--   2. aucun accès direct : anon, authenticated et service_role ne lisent ni
--      n'écrivent la table, anon et authenticated n'appellent aucune fonction ;
--   3. domaines : identifiant base64url de 22 à 1364 caractères, enveloppe de
--      169 octets en version 1 ;
--   4. enregistrement : paramètres (22023), session absente, d'un autre
--      compte, appareil non vérifié ou révoqué (42501), jeu de clés d'un autre
--      compte, inconnu ou remplacé (40001), rien d'écrit sur refus ; création,
--      journal, compteur ; remplacement (même ligne, dates conservées) ;
--      plafond de 5 (23514 + HINT, non compté), remplacement permis au
--      plafond ;
--   5. limite de débit passkey_backup_change : 10 par 24 h (enregistrements et
--      retraits), 11e refusée sans HINT, retrait refusé pendant le verrou ;
--   6. retrait : paramètres, appareil vérifié, idempotent (ni compteur ni
--      journal sans effet), jamais la passkey d'un autre compte, journal ;
--   7. liste : paramètres, appareil vérifié, colonnes sans enveloppe, état
--      « jeu actif » avant et après une rotation ;
--   8. remise : mêmes conditions que deliver_key_backup (appareil du compte
--      non révoqué, vérifié ou non ; P0002 identiques ; compteur
--      key_backup_delivery COMMUN avec la phrase ; verrou → 23514 même pour une
--      passkey inconnue) ; passkey inconnue, d'un autre compte ou périmée :
--      même réponse, non comptée ; last_used_at ; journal ;
--   9. cascade : suppression d'un jeu de clés et du compte.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (cas nominal, remise), bob
-- (autre compte), carol (plafond de 5), dave (rotation), erin (limite de
-- débit), frank (cascade). Sessions : md5('session:' || code) ; « a1 »
-- vérifiée, « a2 » non vérifiée, « a3 » révoquée. Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(115);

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
create function pg_temp.env(p_byte integer, p_version integer default 1, p_length integer default 169)
returns bytea
language sql
immutable
as $$
  select case when p_length = 0 then ''::bytea
    else decode(lpad(to_hex(p_version), 2, '0') || repeat(lpad(to_hex(p_byte), 2, '0'), p_length - 1), 'hex')
  end;
$$;
grant execute on function pg_temp.env(integer, integer, integer) to anon, authenticated, service_role;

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

-- Vrai si la valeur est acceptée par le domaine p_domain.
create function pg_temp.domain_ok(p_value text, p_domain text)
returns boolean
language plpgsql
as $$
begin
  execute format('select %L::%s', p_value, p_domain);
  return true;
exception
  when check_violation then
    return false;
end;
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

-- Jeu de clés p_code du compte (clés publiques distinctes, publiées hors
-- requête d'utilisateur).
create function pg_temp.add_keys(p_name text, p_code text)
returns void
language sql
as $$
  insert into public.user_keys (id, user_id, enc_public_key, sign_public_key)
  values (pg_temp.k(p_code), pg_temp.u(p_name),
          sha256(convert_to('enc:' || p_code, 'UTF8')), sha256(convert_to('sign:' || p_code, 'UTF8')));
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'frank']) as n;

insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'frank']) as n;

select pg_temp.add_keys(n, n || '1')
from unnest(array['alice', 'bob', 'carol', 'dave', 'erin', 'frank']) as n;

select pg_temp.add_session('alice', 'a1', true);
select pg_temp.add_session('alice', 'a2', false);
select pg_temp.add_session('alice', 'a3', true);
select pg_temp.add_session('bob', 'b1', true);
select pg_temp.add_session('carol', 'c1', true);
select pg_temp.add_session('dave', 'd1', true);
select pg_temp.add_session('dave', 'd2', false);
select pg_temp.add_session('erin', 'e1', true);
select pg_temp.add_session('frank', 'f1', true);
select set_config('request.jwt.claims', '', true);

-- a3 : appareil vérifié puis révoqué (sa session est supprimée).
update public.devices set revoked_at = now() where session_id = pg_temp.s('a3');

-- bob : jeu bob1 remplacé par bob2 (refus d'un jeu remplacé, 40001).
update public.user_keys set superseded_at = now() where id = pg_temp.k('bob1');
select pg_temp.add_keys('bob', 'bob2');

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select columns_are('public', 'user_key_passkey_backups',
  array['id', 'user_id', 'user_key_id', 'credential_id', 'envelope', 'created_at', 'updated_at', 'last_used_at'],
  'user_key_passkey_backups : compte, jeu de clés, passkey, enveloppe, dates');
select col_is_pk('public', 'user_key_passkey_backups', 'id', 'clé primaire id (UUID v7 par défaut)');
select col_type_is('public', 'user_key_passkey_backups', 'credential_id', 'passkey_credential_id',
  'credential_id est du domaine public.passkey_credential_id');
select col_type_is('public', 'user_key_passkey_backups', 'envelope', 'passkey_backup_envelope',
  'envelope est du domaine public.passkey_backup_envelope');
select ok(
  (select bool_and(a.attnotnull) from pg_attribute as a
   where a.attrelid = 'public.user_key_passkey_backups'::regclass
     and a.attname in ('id', 'user_id', 'user_key_id', 'credential_id', 'envelope', 'created_at', 'updated_at'))
  and not (select a.attnotnull from pg_attribute as a
           where a.attrelid = 'public.user_key_passkey_backups'::regclass and a.attname = 'last_used_at'),
  'toutes les colonnes sont NOT NULL sauf last_used_at');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'user_key_passkey_backups_user_id_user_key_id_fkey'
      and k.conrelid = 'public.user_key_passkey_backups'::regclass
      and k.confrelid = 'public.user_keys'::regclass
      and k.contype = 'f'
      and k.confdeltype = 'c'
      and pg_get_constraintdef(k.oid) = 'FOREIGN KEY (user_id, user_key_id) REFERENCES user_keys(user_id, id) ON DELETE CASCADE'
  ),
  'clé étrangère composite (user_id, user_key_id) → user_keys (user_id, id), ON DELETE CASCADE');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'user_key_passkey_backups_user_id_credential_id_key'
      and k.conrelid = 'public.user_key_passkey_backups'::regclass
      and pg_get_constraintdef(k.oid) = 'UNIQUE (user_id, credential_id)'
  ),
  'unicité (user_id, credential_id)');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'public.user_key_passkey_backups'::regclass)
  and not exists (select 1 from pg_policy as p where p.polrelid = 'public.user_key_passkey_backups'::regclass),
  'RLS activée, sans aucune politique (tout accès direct refusé)');
-- Pourquoi la définition plutôt qu'une date : now() est figée dans la
-- transaction du test. Une remise (last_used_at seul) ne doit pas changer
-- updated_at, qui date le dernier remplacement de l'enveloppe.
select is(
  (select pg_get_triggerdef(t.oid) from pg_trigger as t
   where t.tgrelid = 'public.user_key_passkey_backups'::regclass and t.tgname = 'set_updated_at'),
  'CREATE TRIGGER set_updated_at BEFORE UPDATE OF envelope, user_key_id ON public.user_key_passkey_backups '
    || 'FOR EACH ROW EXECUTE FUNCTION private.set_updated_at()',
  'updated_at maintenu par trigger sur les seules colonnes envelope et user_key_id');
select table_privs_are('public', 'user_key_passkey_backups', 'anon', array[]::text[],
  'anon n''a aucun droit sur la table');
select table_privs_are('public', 'user_key_passkey_backups', 'authenticated', array[]::text[],
  'authenticated n''a aucun droit sur la table');
select table_privs_are('public', 'user_key_passkey_backups', 'service_role', array[]::text[],
  'service_role n''a aucun droit sur la table (fonctions seulement)');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
   from pg_proc as p
   where p.oid in (
     'public.register_passkey_backup(uuid, uuid, text, bytea, uuid)'::regprocedure,
     'public.remove_passkey_backup(uuid, uuid, text)'::regprocedure,
     'public.list_passkey_backups(uuid, uuid)'::regprocedure,
     'public.deliver_passkey_backup(uuid, uuid, text)'::regprocedure
   )),
  'les quatre fonctions sont SECURITY DEFINER avec search_path vide');
select is(
  (select string_agg(p.proname || '=' || p.provolatile::text, ',' order by p.proname)
   from pg_proc as p
   where p.oid in (
     'public.register_passkey_backup(uuid, uuid, text, bytea, uuid)'::regprocedure,
     'public.remove_passkey_backup(uuid, uuid, text)'::regprocedure,
     'public.list_passkey_backups(uuid, uuid)'::regprocedure,
     'public.deliver_passkey_backup(uuid, uuid, text)'::regprocedure
   )),
  'deliver_passkey_backup=v,list_passkey_backups=s,register_passkey_backup=v,remove_passkey_backup=v',
  'liste STABLE, écritures et remise VOLATILE');
select ok(
  (select bool_and(has_function_privilege('service_role', f, 'execute')
                   and not has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute'))
   from unnest(array[
     'public.register_passkey_backup(uuid, uuid, text, bytea, uuid)',
     'public.remove_passkey_backup(uuid, uuid, text)',
     'public.list_passkey_backups(uuid, uuid)',
     'public.deliver_passkey_backup(uuid, uuid, text)'
   ]) as f),
  'EXECUTE pour service_role seulement (ni anon ni authenticated) sur les quatre fonctions');
select ok(
  pg_get_function_result('public.list_passkey_backups(uuid, uuid)'::regprocedure) !~ 'envelope',
  'list_passkey_backups ne renvoie jamais l''enveloppe');
select is(
  pg_get_function_result('public.deliver_passkey_backup(uuid, uuid, text)'::regprocedure),
  'TABLE(user_key_id uuid, envelope bytea)',
  'deliver_passkey_backup renvoie (user_key_id, envelope)');

select results_eq(
  $$ select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) with ordinality as k (kind, n),
          private.auth_attempt_policy('passkey_backup_change', k.kind) as p
     order by k.n $$,
  $$ values (10, interval '24 hours', interval '24 hours', interval '24 hours'),
            (30, interval '24 hours', interval '1 hour', interval '24 hours') $$,
  'passkey_backup_change : 10 par 24 h et par compte (verrou de 24 h), 30 par 24 h et par IP (1 h doublé)');
select ok(
  private.server_auth_attempt_is_allowed('passkey_backup_change', 'ip', false)
    and not private.server_auth_attempt_is_allowed('passkey_backup_change', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('passkey_backup_change', 'ip', true)
    and not private.server_auth_attempt_is_allowed('passkey_backup_change', 'identifier', true),
  'liste fermée : passkey_backup_change par IP en comptage seulement (le compteur par compte est tenu en base)');

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(format('select public.record_auth_event(%L, null, null)', v)))
   from unnest(array['passkey_backup_registered', 'passkey_backup_removed', 'passkey_backup_delivered']) as v),
  array['22023'],
  'record_auth_event refuse les trois événements passkey_backup_* (écrits par la base seulement)');
reset role;

-- -----------------------------------------------------------------------------
-- 2. Aucun accès direct
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select * from public.user_key_passkey_backups $$, '42501', null,
  'anon ne lit pas la table');
select throws_ok($$ select * from public.list_passkey_backups(pg_temp.u('alice'), pg_temp.s('a1')) $$, '42501', null,
  'anon ne peut pas appeler list_passkey_backups');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('x')) $$,
  '42501', null, 'anon ne peut pas appeler deliver_passkey_backup');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('a1'))::text, true);
select throws_ok($$ select * from public.user_key_passkey_backups $$, '42501', null,
  'authenticated (appareil vérifié) ne lit pas la table');
select throws_ok(
  $$ insert into public.user_key_passkey_backups (user_id, user_key_id, credential_id, envelope)
     values (pg_temp.u('alice'), pg_temp.k('alice1'), pg_temp.cid('x'), pg_temp.env(1)) $$,
  '42501', null, 'authenticated n''insère pas directement');
select throws_ok($$ update public.user_key_passkey_backups set last_used_at = now() $$, '42501', null,
  'authenticated ne modifie pas directement');
select throws_ok($$ delete from public.user_key_passkey_backups $$, '42501', null,
  'authenticated ne supprime pas directement');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('x'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '42501', null, 'authenticated ne peut pas appeler register_passkey_backup (action serveur seulement)');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('x')) $$,
  '42501', null, 'authenticated ne peut pas appeler remove_passkey_backup');
select throws_ok($$ select * from public.list_passkey_backups(pg_temp.u('alice'), pg_temp.s('a1')) $$, '42501', null,
  'authenticated ne peut pas appeler list_passkey_backups');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('x')) $$,
  '42501', null, 'un appareil neuf ne peut pas se faire remettre l''enveloppe lui-même');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select * from public.user_key_passkey_backups $$, '42501', null,
  'service_role ne lit pas la table directement');
select throws_ok(
  $$ insert into public.user_key_passkey_backups (user_id, user_key_id, credential_id, envelope)
     values (pg_temp.u('alice'), pg_temp.k('alice1'), pg_temp.cid('x'), pg_temp.env(1)) $$,
  '42501', null, 'service_role n''insère pas directement (fonctions seulement)');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Domaines
-- -----------------------------------------------------------------------------

select ok(
  pg_temp.domain_ok(repeat('A', 22), 'public.passkey_credential_id')
    and pg_temp.domain_ok(repeat('z', 1364), 'public.passkey_credential_id')
    and pg_temp.domain_ok('Az09_-' || repeat('b', 16), 'public.passkey_credential_id'),
  'identifiant : 22 et 1364 caractères de l''alphabet base64url acceptés');
select ok(
  not pg_temp.domain_ok(repeat('A', 21), 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 1365), 'public.passkey_credential_id'),
  'identifiant : 21 et 1365 caractères refusés');
select ok(
  not pg_temp.domain_ok(repeat('A', 21) || '+', 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 21) || '/', 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 22) || '=', 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 22) || E'\n', 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 11) || ' ' || repeat('A', 11), 'public.passkey_credential_id')
    and not pg_temp.domain_ok(repeat('A', 21) || 'é', 'public.passkey_credential_id'),
  'identifiant : base64 standard (+ /), remplissage, saut de ligne final, espace, non-ASCII refusés');
select ok(
  pg_temp.domain_ok(pg_temp.env(7)::text, 'public.passkey_backup_envelope'),
  'enveloppe : 169 octets en version 1 acceptée');
select ok(
  not pg_temp.domain_ok(pg_temp.env(7, 1, 168)::text, 'public.passkey_backup_envelope')
    and not pg_temp.domain_ok(pg_temp.env(7, 1, 170)::text, 'public.passkey_backup_envelope')
    and not pg_temp.domain_ok(pg_temp.env(7, 2)::text, 'public.passkey_backup_envelope')
    and not pg_temp.domain_ok(pg_temp.env(7, 0)::text, 'public.passkey_backup_envelope')
    and not pg_temp.domain_ok(pg_temp.env(7, 1, 0)::text, 'public.passkey_backup_envelope'),
  'enveloppe : 168 ou 170 octets, version 2 ou 0, vide refusées');

-- -----------------------------------------------------------------------------
-- 4. Enregistrement : refus
-- -----------------------------------------------------------------------------

set local role service_role;

select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.register_passkey_backup(null, pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
     $$ select public.register_passkey_backup(pg_temp.u('alice'), null, pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
     $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), null, pg_temp.env(1), pg_temp.k('alice1')) $$,
     $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), null, pg_temp.k('alice1')) $$,
     $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), null) $$
   ]) as q),
  array['22023'],
  'register : chaque argument NULL est refusé en 22023');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), repeat('A', 21), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '22023', 'paramètres invalides', 'register : identifiant trop court, 22023 neutre');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), repeat('A', 21) || '+', pg_temp.env(1), pg_temp.k('alice1')) $$,
  '22023', 'paramètres invalides', 'register : identifiant hors base64url, 22023 neutre');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1, 1, 168), pg_temp.k('alice1')) $$,
  '22023', 'paramètres invalides', 'register : enveloppe de 168 octets, 22023 neutre');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1, 2), pg_temp.k('alice1')) $$,
  '22023', 'paramètres invalides', 'register : enveloppe de version 2, 22023 neutre');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('nope'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '42501', 'opération non autorisée', 'register : session inconnue refusée');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '42501', 'opération non autorisée', 'register : session vérifiée d''un autre compte refusée');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '42501', 'opération non autorisée', 'register : appareil non vérifié refusé');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  '42501', 'opération non autorisée', 'register : appareil révoqué refusé');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('bob2')) $$,
  '40001', 'jeu de clés périmé', 'register : jeu de clés (actif) d''un autre compte refusé en 40001');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('inconnu')) $$,
  '40001', 'jeu de clés périmé', 'register : jeu de clés inconnu refusé en 40001');
select throws_ok(
  $$ select public.register_passkey_backup(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.cid('b'), pg_temp.env(1), pg_temp.k('bob1')) $$,
  '40001', 'jeu de clés périmé', 'register : jeu de clés remplacé du compte refusé en 40001');
reset role;

select is(
  (select count(*) from public.user_key_passkey_backups)
    + (select count(*) from audit.audit_log where action::text like 'passkey_backup_%')
    + (select count(*) from private.auth_attempts where action = 'passkey_backup_change'),
  0::bigint,
  'les enregistrements refusés n''ont rien écrit (ni ligne, ni journal, ni compteur)');

-- -----------------------------------------------------------------------------
-- 4 bis. Enregistrement : création, remplacement
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(1), pg_temp.k('alice1')) $$,
  'register : alice enregistre sa passkey depuis un appareil vérifié');
reset role;

select results_eq(
  $$ select user_id, user_key_id, credential_id::text, envelope::bytea, created_at, updated_at, last_used_at
     from public.user_key_passkey_backups $$,
  $$ values (pg_temp.u('alice'), pg_temp.k('alice1'), pg_temp.cid('a'), pg_temp.env(1), now(), now(), null::timestamptz) $$,
  'register : ligne créée (compte, jeu actif, passkey, enveloppe, dates du serveur, jamais utilisée)');
select ok(
  (select id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7' from public.user_key_passkey_backups),
  'register : identifiant UUID v7');
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'passkey_backup_registered' $$,
  $$ select pg_temp.u('alice'), id from public.user_key_passkey_backups where user_id = pg_temp.u('alice') $$,
  'register : journal passkey_backup_registered (compte, cible : la ligne)');
select is(
  (select attempt_count from private.auth_attempts
   where action = 'passkey_backup_change' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  1,
  'register : compteur passkey_backup_change du compte (SHA-256 de son identifiant) à 1');

-- Remplacement : même passkey, nouvelle enveloppe. last_used_at posé avant
-- pour vérifier qu'il est conservé.
update public.user_key_passkey_backups set last_used_at = now() where user_id = pg_temp.u('alice');
create temporary table alice_row as select id from public.user_key_passkey_backups where user_id = pg_temp.u('alice');
set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(2), pg_temp.k('alice1')) $$,
  'register : réenregistrer la même passkey est permis (remplacement)');
reset role;
select results_eq(
  $$ select b.id, b.envelope::bytea, b.created_at, b.last_used_at
     from public.user_key_passkey_backups as b where b.user_id = pg_temp.u('alice') $$,
  $$ select a.id, pg_temp.env(2), now(), now() from alice_row as a $$,
  'remplacement : même ligne, enveloppe remplacée, created_at et last_used_at conservés');
select is(
  (select count(*) from audit.audit_log where action = 'passkey_backup_registered' and actor_id = pg_temp.u('alice')),
  2::bigint,
  'remplacement : journalisé (second passkey_backup_registered)');

-- -----------------------------------------------------------------------------
-- 4 ter. Plafond de 5 passkeys (carol)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.cid('c' || n), pg_temp.env(n), pg_temp.k('carol1'))
     from generate_series(1, 5) as n $$,
  'plafond : 5 passkeys acceptées');
select is(
  pg_temp.outcome($$ select public.register_passkey_backup(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.cid('c6'), pg_temp.env(6), pg_temp.k('carol1')) $$),
  '23514/lueur_passkey_backup_limit',
  'plafond : une 6e passkey est refusée en 23514 avec le HINT lueur_passkey_backup_limit');
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('carol'), pg_temp.s('c1'), pg_temp.cid('c5'), pg_temp.env(9), pg_temp.k('carol1')) $$,
  'plafond : remplacer l''enveloppe d''une des 5 passkeys reste permis');
reset role;
select results_eq(
  $$ select (select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('carol')),
            (select attempt_count from private.auth_attempts
             where action = 'passkey_backup_change' and subject_kind = 'identifier'
               and subject_hash = sha256(uuid_send(pg_temp.u('carol')))) $$,
  $$ values (5::bigint, 6) $$,
  'plafond : 5 lignes ; 6 opérations comptées (le refus au plafond n''est pas compté)');

-- -----------------------------------------------------------------------------
-- 5. Limite de débit passkey_backup_change (erin)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('e'), pg_temp.env(n), pg_temp.k('erin1'))
     from generate_series(1, 10) as n $$,
  'débit : 10 enregistrements (remplacements compris) dans la journée');
select is(
  pg_temp.outcome($$ select public.register_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('e'), pg_temp.env(11), pg_temp.k('erin1')) $$),
  '23514',
  'débit : le 11e est refusé en 23514, sans HINT (distinct du plafond)');
select is(
  pg_temp.outcome($$ select public.remove_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('e')) $$),
  '23514',
  'débit : un retrait effectif est refusé pendant le verrou (même compteur)');
select lives_ok(
  $$ select public.remove_passkey_backup(pg_temp.u('erin'), pg_temp.s('e1'), pg_temp.cid('inconnue')) $$,
  'débit : un retrait sans effet reste sans erreur pendant le verrou (rien n''est écrit)');
reset role;
select results_eq(
  $$ select envelope::bytea from public.user_key_passkey_backups where user_id = pg_temp.u('erin') $$,
  $$ values (pg_temp.env(10)) $$,
  'débit : l''enveloppe est celle du 10e enregistrement, la passkey est toujours là');
select ok(
  (select locked_until > now() + interval '23 hours' from private.auth_attempts
   where action = 'passkey_backup_change' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send(pg_temp.u('erin')))),
  'débit : verrou de 24 h posé par le 10e enregistrement');

-- -----------------------------------------------------------------------------
-- 6. Retrait
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('bob'), pg_temp.s('b1'), pg_temp.cid('b'), pg_temp.env(3), pg_temp.k('bob2')) $$,
  'bob enregistre une passkey (jeu actif bob2)');
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.remove_passkey_backup(null, pg_temp.s('a1'), pg_temp.cid('a')) $$,
     $$ select public.remove_passkey_backup(pg_temp.u('alice'), null, pg_temp.cid('a')) $$,
     $$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), null) $$
   ]) as q),
  array['22023'],
  'remove : chaque argument NULL est refusé en 22023');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'remove : appareil non vérifié refusé');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'remove : session d''un autre compte refusée');
select throws_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.cid('a')) $$,
  '42501', 'opération non autorisée', 'remove : appareil révoqué refusé');
select lives_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('b')) $$,
  'remove : la passkey d''un autre compte (même identifiant) ne lève rien…');
reset role;
select is((select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('bob')), 1::bigint,
  '… et reste intacte');
select results_eq(
  $$ select (select attempt_count from private.auth_attempts
             where action = 'passkey_backup_change' and subject_kind = 'identifier'
               and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
            (select count(*) from audit.audit_log where action = 'passkey_backup_removed') $$,
  $$ values (2, 0::bigint) $$,
  'remove sans effet : ni compteur ni journal');

set local role service_role;
select lives_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')) $$,
  'remove : alice retire sa passkey');
reset role;
select results_eq(
  $$ select (select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('alice')),
            (select count(*) from audit.audit_log as l join alice_row as a on a.id = l.target_id
             where l.action = 'passkey_backup_removed' and l.actor_id = pg_temp.u('alice')),
            (select attempt_count from private.auth_attempts
             where action = 'passkey_backup_change' and subject_kind = 'identifier'
               and subject_hash = sha256(uuid_send(pg_temp.u('alice')))) $$,
  $$ values (0::bigint, 1::bigint, 3) $$,
  'remove : ligne supprimée, journal passkey_backup_removed (cible : la ligne), retrait compté');
set local role service_role;
select lives_ok($$ select public.remove_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a')) $$,
  'remove : idempotent (second appel sans erreur)');
reset role;
select is((select count(*) from audit.audit_log where action = 'passkey_backup_removed'), 1::bigint,
  'remove idempotent : aucun second événement');

-- -----------------------------------------------------------------------------
-- 7. Liste, et rotation (dave)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('dave'), pg_temp.s('d1'), pg_temp.cid('d'), pg_temp.env(4), pg_temp.k('dave1')) $$,
  'dave enregistre une passkey pour son jeu dave1');
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.list_passkey_backups(null, pg_temp.s('d1')) $$,
     $$ select * from public.list_passkey_backups(pg_temp.u('dave'), null) $$
   ]) as q),
  array['22023'],
  'list : argument NULL refusé en 22023');
select throws_ok($$ select * from public.list_passkey_backups(pg_temp.u('dave'), pg_temp.s('d2')) $$,
  '42501', 'opération non autorisée', 'list : appareil non vérifié refusé');
select throws_ok($$ select * from public.list_passkey_backups(pg_temp.u('dave'), pg_temp.s('b1')) $$,
  '42501', 'opération non autorisée', 'list : session d''un autre compte refusée');
select results_eq(
  $$ select credential_id, created_at, last_used_at, for_active_key_set
     from public.list_passkey_backups(pg_temp.u('dave'), pg_temp.s('d1')) $$,
  $$ values (pg_temp.cid('d'), now(), null::timestamptz, true) $$,
  'list : passkey de dave, dates, valable pour le jeu actif');
select results_eq(
  $$ select count(*) from public.list_passkey_backups(pg_temp.u('carol'), pg_temp.s('c1')) $$,
  $$ values (5::bigint) $$,
  'list : les passkeys du seul compte demandé');
reset role;

-- Rotation : dave1 remplacé par dave2.
update public.user_keys set superseded_at = now() where id = pg_temp.k('dave1');
select pg_temp.add_keys('dave', 'dave2');

set local role service_role;
select results_eq(
  $$ select for_active_key_set from public.list_passkey_backups(pg_temp.u('dave'), pg_temp.s('d1')) $$,
  $$ values (false) $$,
  'list : après rotation, la passkey est signalée périmée');

-- -----------------------------------------------------------------------------
-- 8. Remise
-- -----------------------------------------------------------------------------

select is(
  pg_temp.outcome($$ select * from public.deliver_passkey_backup(pg_temp.u('dave'), pg_temp.s('d2'), pg_temp.cid('d')) $$),
  'P0002',
  'deliver : enveloppe périmée (jeu remplacé) : P0002');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('dave'), pg_temp.s('d2'), pg_temp.cid('d')) $$,
  'P0002', 'sauvegarde introuvable', 'deliver : périmée, même message qu''une sauvegarde absente');
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('dave'), pg_temp.s('d1'), pg_temp.cid('d'), pg_temp.env(5), pg_temp.k('dave2')) $$,
  'rotation : réenregistrer la passkey pour le nouveau jeu (remplacement)');
select results_eq(
  $$ select for_active_key_set from public.list_passkey_backups(pg_temp.u('dave'), pg_temp.s('d1')) $$,
  $$ values (true) $$,
  'list : après réenregistrement, de nouveau valable');
select results_eq(
  $$ select user_key_id, envelope from public.deliver_passkey_backup(pg_temp.u('dave'), pg_temp.s('d2'), pg_temp.cid('d')) $$,
  $$ values (pg_temp.k('dave2'), pg_temp.env(5)) $$,
  'deliver : l''appareil neuf (non vérifié) reçoit l''enveloppe et le jeu de clés actif');
reset role;

-- Alice : passkey réenregistrée, et sauvegarde par phrase pour le compteur commun.
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
values (pg_temp.k('alice1'), decode('01' || repeat('aa', 168), 'hex'),
        '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}');
set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('alice'), pg_temp.s('a1'), pg_temp.cid('a'), pg_temp.env(8), pg_temp.k('alice1')) $$,
  'alice réenregistre sa passkey');

select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select * from public.deliver_passkey_backup(null, pg_temp.s('a2'), pg_temp.cid('a')) $$,
     $$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), null, pg_temp.cid('a')) $$,
     $$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), null) $$
   ]) as q),
  array['22023'],
  'deliver : chaque argument NULL est refusé en 22023');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('b1'), pg_temp.cid('a')) $$,
  'P0002', 'appareil introuvable', 'deliver : session d''un autre compte (comme deliver_key_backup)');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('nope'), pg_temp.cid('a')) $$,
  'P0002', 'appareil introuvable', 'deliver : session inconnue, même erreur');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a3'), pg_temp.cid('a')) $$,
  'P0002', 'appareil introuvable', 'deliver : appareil révoqué, même erreur');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('inconnue')) $$,
  'P0002', 'sauvegarde introuvable', 'deliver : passkey inconnue, même réponse qu''une sauvegarde absente');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('b')) $$,
  'P0002', 'sauvegarde introuvable', 'deliver : passkey d''un autre compte (même identifiant), même réponse');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), repeat('A', 3)) $$,
  'P0002', 'sauvegarde introuvable', 'deliver : identifiant mal formé, même réponse');
select throws_ok($$ select * from public.deliver_key_backup(pg_temp.u('carol'), pg_temp.s('c1')) $$,
  'P0002', 'sauvegarde introuvable', 'référence : deliver_key_backup sans sauvegarde donne la même réponse');
reset role;
select is(
  (select count(*) from private.auth_attempts where action = 'key_backup_delivery'
     and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  0::bigint,
  'deliver : les refus (appareil, passkey absente) ne sont pas comptés');

set local role service_role;
select results_eq(
  $$ select user_key_id, envelope from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a')) $$,
  $$ values (pg_temp.k('alice1'), pg_temp.env(8)) $$,
  'deliver : l''appareil neuf d''alice reçoit l''enveloppe de cette passkey et le jeu actif');
reset role;
select results_eq(
  $$ select l.actor_id, l.target_id from audit.audit_log as l where l.action = 'passkey_backup_delivered'
       and l.actor_id = pg_temp.u('alice') $$,
  $$ select pg_temp.u('alice'), d.id from public.devices as d where d.session_id = pg_temp.s('a2') $$,
  'deliver : journal passkey_backup_delivered (compte, cible : l''appareil)');
select is(
  (select last_used_at from public.user_key_passkey_backups where user_id = pg_temp.u('alice')),
  now(),
  'deliver : last_used_at posé');
select is(
  (select attempt_count from private.auth_attempts where action = 'key_backup_delivery'
     and subject_kind = 'identifier' and subject_hash = sha256(uuid_send(pg_temp.u('alice')))),
  1,
  'deliver : remise comptée sur key_backup_delivery (même sujet que deliver_key_backup)');

-- Compteur commun : 1 par passkey, 3 par phrase, 1 par passkey = 5.
set local role service_role;
select lives_ok(
  $$ select count(*) from public.deliver_key_backup(pg_temp.u('alice'), pg_temp.s('a2'));
     select count(*) from public.deliver_key_backup(pg_temp.u('alice'), pg_temp.s('a2'));
     select count(*) from public.deliver_key_backup(pg_temp.u('alice'), pg_temp.s('a2'));
     select count(*) from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a')) $$,
  'compteur commun : 5 remises dans la journée, phrase et passkey confondues');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('a')) $$,
  '23514', 'trop de remises de sauvegarde', 'compteur commun : la 6e remise par passkey est refusée');
select throws_ok($$ select * from public.deliver_key_backup(pg_temp.u('alice'), pg_temp.s('a2')) $$,
  '23514', null, 'compteur commun : la 6e remise par phrase est refusée aussi');
select throws_ok($$ select * from public.deliver_passkey_backup(pg_temp.u('alice'), pg_temp.s('a2'), pg_temp.cid('inconnue')) $$,
  '23514', 'trop de remises de sauvegarde',
  'verrou : 23514 même pour une passkey inconnue (rien n''est révélé, comme deliver_key_backup)');
reset role;

-- -----------------------------------------------------------------------------
-- 9. Clés étrangères et cascades
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.user_key_passkey_backups (user_id, user_key_id, credential_id, envelope)
     values (pg_temp.u('alice'), pg_temp.k('bob2'), pg_temp.cid('z'), pg_temp.env(1)) $$,
  '23503', null,
  'clé étrangère composite : un jeu de clés d''un autre compte est refusé, même pour le propriétaire de la base');

set local role service_role;
select lives_ok(
  $$ select public.register_passkey_backup(pg_temp.u('frank'), pg_temp.s('f1'), pg_temp.cid('f'), pg_temp.env(6), pg_temp.k('frank1')) $$,
  'frank enregistre une passkey');
reset role;
delete from public.user_key_backups where user_key_id = pg_temp.k('dave2');
delete from public.user_keys where id = pg_temp.k('dave2');
select is((select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('dave')), 0::bigint,
  'cascade : supprimer le jeu de clés supprime ses sauvegardes par passkey');
delete from auth.users where id = pg_temp.u('frank');
select is((select count(*) from public.user_key_passkey_backups where user_id = pg_temp.u('frank')), 0::bigint,
  'cascade : supprimer le compte supprime ses sauvegardes par passkey');

select * from finish();
rollback;
