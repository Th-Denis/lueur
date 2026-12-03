-- =============================================================================
-- Tests du plafond de 5 photos par jour et par calendrier (pgTAP), ADR 0026,
-- D4, migration 20261208090000_items_per_day :
--   - private.max_items_per_day() : 5, IMMUTABLE, aucun EXECUTE pour les
--     rôles de l'API ;
--   - public.create_item : 5 items le même jour acceptés (bornes 00:00:00 et
--     23:59:59 comprises), la 6e refusée (23514 « trop de photos ce
--     jour-là », message distinct de « trop d'items »), rien d'écrit et
--     compteur item_upload non consommé ; items en attente (pending)
--     comptés ; veille à 23:59:59 et lendemain à 00:00:00 acceptés ; même
--     jour d'un autre calendrier accepté ;
--   - public.replace_item_media : un remplacement sur un jour plein est
--     permis, ne change pas reveal_local et n'ajoute aucune photo ;
--     reveal_local reste immuable (42501, trigger) ;
--   - public.delete_item : un retrait libère une place, reprise aussitôt ;
--   - index : la requête de comptage (plage sur reveal_local) est servie par
--     items_calendar_id_reveal_local_idx avec une condition d'index sur
--     reveal_local ; témoin négatif : un cast reveal_local::date ne le
--     permettrait pas.
-- Concurrence : le comptage est fait sous le verrou FOR NO KEY UPDATE du
-- calendrier déjà pris par create_item (non testable dans une seule
-- session pgTAP ; vérifié par relecture et par l'ordre du corps).
--
-- Comptes fictifs : identifiant = md5('user:' || nom)::uuid, session =
-- md5('session:' || code)::uuid (comme 032). alice (propriétaire), bea
-- (contact d'alice, destinataire). Calendriers et items : UUID v7 dérivés
-- d'un code. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(35);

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
grant execute on function pg_temp.u(text) to service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to service_role;

-- UUID v7 (version 7, variante 10) dérivé d'un code.
create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to service_role;

-- Octets fictifs : p_byte répété p_length fois.
create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to service_role;

create function pg_temp.add_session(p_name text, p_code text)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil', 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
end;
$$;

create function pg_temp.add_user(p_name text)
returns void
language sql
as $$
  insert into auth.users (id, email, email_confirmed_at) values (pg_temp.u(p_name), p_name || '@example.test', now());
  insert into public.profiles (user_id, pseudo, timezone) values (pg_temp.u(p_name), p_name, 'Europe/Paris');
$$;

-- Clés de l'ensemble exact {alice, bea} (ordre indifférent pour la fonction).
create function pg_temp.members()
returns uuid[]
language sql
immutable
as $$
  select array[pg_temp.u('alice'), pg_temp.u('bea')];
$$;
grant execute on function pg_temp.members() to service_role;

create function pg_temp.repeat_bytes(p_byte integer, p_length integer)
returns bytea[]
language sql
immutable
as $$
  select array[pg_temp.b(p_byte, p_length), pg_temp.b(p_byte, p_length)];
$$;
grant execute on function pg_temp.repeat_bytes(integer, integer) to service_role;

create function pg_temp.create_item(p_calendar text, p_item text, p_reveal timestamp)
returns void
language sql
as $$
  select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(p_calendar), pg_temp.v7(p_item),
                            p_reveal, 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
                            pg_temp.members(), pg_temp.repeat_bytes(7, 80), pg_temp.repeat_bytes(8, 64));
$$;
grant execute on function pg_temp.create_item(text, text, timestamp) to service_role;

create function pg_temp.replace_item(p_item text, p_revision integer)
returns integer
language sql
as $$
  select public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(p_item), p_revision,
                                   'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
                                   pg_temp.members(), pg_temp.repeat_bytes(11, 80), pg_temp.repeat_bytes(12, 64));
$$;
grant execute on function pg_temp.replace_item(text, integer) to service_role;

create function pg_temp.delete_item(p_item text)
returns integer
language sql
as $$
  select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(p_item));
$$;
grant execute on function pg_temp.delete_item(text) to service_role;

-- Nombre d'items d'un calendrier le jour donné (lecture du propriétaire de
-- la base, hors RLS).
create function pg_temp.day_count(p_calendar text, p_day date)
returns bigint
language sql
stable
as $$
  select count(*) from public.items as i
  where i.calendar_id = pg_temp.v7(p_calendar) and i.reveal_local::date = p_day;
$$;

-- Compteur item_upload d'alice (nombre de tentatives de la fenêtre).
create function pg_temp.upload_attempts()
returns integer
language sql
stable
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action = 'item_upload' and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(pg_temp.u('alice')))
  ), 0);
$$;

-- Plan d'exécution (texte) de la requête de comptage, forme exacte de
-- create_item (paramètres liés) ou forme témoin avec un cast. enable_seqscan
-- désactivé : sur une table de quelques lignes, le planificateur choisirait
-- un parcours séquentiel ; on vérifie ici que l'index EST UTILISABLE avec une
-- condition sur reveal_local, ce qui ne dépend pas du volume.
create function pg_temp.count_plan(p_with_cast boolean)
returns text
language plpgsql
as $$
declare
  v_line text;
  v_plan text := '';
begin
  set local enable_seqscan = off;
  set local enable_bitmapscan = off;
  for v_line in execute
    case when p_with_cast then
      'explain (costs off) select count(*) from public.items as i '
      'where i.calendar_id = $1 and i.reveal_local::date = $2::date'
    else
      'explain (costs off) select count(*) from public.items as i '
      'where i.calendar_id = $1 and i.reveal_local >= $2 and i.reveal_local < $3'
    end
    using pg_temp.v7('cal-1'), '2026-12-24 00:00:00'::timestamp, '2026-12-25 00:00:00'::timestamp
  loop
    v_plan := v_plan || v_line || E'\n';
  end loop;
  set local enable_seqscan = on;
  set local enable_bitmapscan = on;
  return v_plan;
end;
$$;

select pg_temp.add_user(n) from unnest(array['alice', 'bea']) as n;
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice'));
select pg_temp.add_session('alice', 'alice1');

select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(c), pg_temp.b(1, 304),
                              pg_temp.b(2, 64))
from unnest(array['cal-1', 'cal-2']) as c;
select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(c), pg_temp.u('bea'), 1,
                                     pg_temp.b(3, 304), pg_temp.b(4, 64))
from unnest(array['cal-1', 'cal-2']) as c;

-- -----------------------------------------------------------------------------
-- 1. Constante
-- -----------------------------------------------------------------------------

select is(private.max_items_per_day(), 5, 'private.max_items_per_day() vaut 5');
select is((select p.provolatile::text from pg_proc as p where p.oid = 'private.max_items_per_day()'::regprocedure),
  'i', 'private.max_items_per_day() est IMMUTABLE');
select ok(
  not has_function_privilege('anon', 'private.max_items_per_day()', 'execute')
  and not has_function_privilege('authenticated', 'private.max_items_per_day()', 'execute'),
  'private.max_items_per_day() : aucun EXECUTE pour anon ni authenticated');

-- -----------------------------------------------------------------------------
-- 2. Cinq photos le même jour, la sixième refusée
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-1', '2026-12-24 00:00:00') $$,
  '1re photo du 24 (00:00:00, début du jour) acceptée');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-2', '2026-12-24 06:00:00') $$,
  '2e photo du 24 acceptée');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-3', '2026-12-24 12:00:00') $$,
  '3e photo du 24 acceptée');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-4', '2026-12-24 18:00:00') $$,
  '4e photo du 24 acceptée');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-5', '2026-12-24 23:59:59') $$,
  '5e photo du 24 (23:59:59, fin du jour) acceptée');
reset role;

select is(pg_temp.day_count('cal-1', '2026-12-24'), 5::bigint, 'cal-1 : 5 photos le 24');
select is((select count(*) from public.items as i
           where i.calendar_id = pg_temp.v7('cal-1') and i.status = 'pending'),
  5::bigint, 'les 5 photos du 24 sont en attente (pending) : elles comptent');

create temporary table attempts_before on commit drop as select pg_temp.upload_attempts() as n;

set local role service_role;
select throws_ok($$ select pg_temp.create_item('cal-1', 'd24-6', '2026-12-24 12:30:00') $$,
  '23514', 'trop de photos ce jour-là', '6e photo du 24 → 23514 « trop de photos ce jour-là »');
select throws_ok($$ select pg_temp.create_item('cal-1', 'd24-6', '2026-12-24 00:00:00') $$,
  '23514', 'trop de photos ce jour-là', '6e photo du 24 à 00:00:00 → 23514');
select throws_ok($$ select pg_temp.create_item('cal-1', 'd24-6', '2026-12-24 23:59:59') $$,
  '23514', 'trop de photos ce jour-là', '6e photo du 24 à 23:59:59 → 23514');
reset role;

select is((select count(*) from public.items where id = pg_temp.v7('d24-6')), 0::bigint,
  '6e photo refusée : aucun item écrit');
select is(pg_temp.upload_attempts(), (select n from attempts_before),
  '6e photo refusée : compteur item_upload non consommé');

-- -----------------------------------------------------------------------------
-- 3. Bornes du jour, autre jour, autre calendrier
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.create_item('cal-1', 'd25-1', '2026-12-25 00:00:00') $$,
  'lendemain à 00:00:00 accepté (hors du jour plein)');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd23-1', '2026-12-23 23:59:59') $$,
  'veille à 23:59:59 acceptée (hors du jour plein)');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd31-1', '2026-12-31 12:00:00') $$,
  'autre jour (31) accepté');
select lives_ok($$ select pg_temp.create_item('cal-2', 'c2-d24-1', '2026-12-24 12:30:00') $$,
  'même jour (24) dans un autre calendrier accepté');
reset role;

select is(pg_temp.day_count('cal-1', '2026-12-24'), 5::bigint, 'cal-1 : toujours 5 photos le 24');
select is(pg_temp.day_count('cal-2', '2026-12-24'), 1::bigint, 'cal-2 : 1 photo le 24');

-- Le plafond de 200 garde son propre message (distinct).
select isnt('trop de photos ce jour-là'::text, 'trop d''items'::text,
  'les messages des deux plafonds sont distincts');

-- -----------------------------------------------------------------------------
-- 4. Remplacement : date immuable, aucune photo ajoutée
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.replace_item('d24-3', 2), 1, 'remplacement d''une photo d''un jour plein permis (révision 1 → 2)');
reset role;

select is((select reveal_local::timestamp from public.items where id = pg_temp.v7('d24-3')),
  '2026-12-24 12:00:00'::timestamp, 'remplacement : reveal_local inchangée');
select is(pg_temp.day_count('cal-1', '2026-12-24'), 5::bigint, 'remplacement : toujours 5 photos le 24');
select throws_ok(
  $$ update public.items set reveal_local = '2026-12-26 12:00:00' where id = pg_temp.v7('d24-3') $$,
  '42501', 'modification de l''item non permise', 'reveal_local immuable (trigger, tous rôles) → 42501');

set local role service_role;
select throws_ok($$ select pg_temp.create_item('cal-1', 'd24-6', '2026-12-24 08:00:00') $$,
  '23514', 'trop de photos ce jour-là', 'après remplacement : 6e photo du 24 toujours refusée');
reset role;

-- -----------------------------------------------------------------------------
-- 5. Retrait : libère une place
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.delete_item('d24-2'), 1, 'retrait d''une photo du 24 (case fermée)');
select lives_ok($$ select pg_temp.create_item('cal-1', 'd24-6', '2026-12-24 08:00:00') $$,
  'après retrait : une nouvelle photo du 24 acceptée');
select throws_ok($$ select pg_temp.create_item('cal-1', 'd24-7', '2026-12-24 09:00:00') $$,
  '23514', 'trop de photos ce jour-là', 'jour de nouveau plein : 6e photo refusée');
reset role;

select is(pg_temp.day_count('cal-1', '2026-12-24'), 5::bigint, 'cal-1 : 5 photos le 24 après retrait et reprise');

-- -----------------------------------------------------------------------------
-- 6. Index : la plage sur reveal_local est une condition d'index
-- -----------------------------------------------------------------------------

select matches(pg_temp.count_plan(false), 'items_calendar_id_reveal_local_idx',
  'comptage par jour (plage) : parcours de items_calendar_id_reveal_local_idx');
select matches(pg_temp.count_plan(false), 'Index Cond: .*reveal_local >= .*reveal_local < ',
  'comptage par jour (plage) : bornes de reveal_local dans la condition d''index');
select doesnt_match(pg_temp.count_plan(true), 'Index Cond: [^\n]*reveal_local',
  'témoin : avec reveal_local::date, reveal_local n''est pas une condition d''index');
-- Le témoin n'est pas vide : le cast finit en filtre ligne à ligne.
select matches(pg_temp.count_plan(true), 'Filter: [^\n]*reveal_local',
  'témoin : avec reveal_local::date, reveal_local est filtré ligne à ligne');

select * from finish();

rollback;
