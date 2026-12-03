-- =============================================================================
-- Tests du type des cases (pgTAP), ADR 0037 et constat N4 de la relecture de
-- sécurité, migration 20261213092000_slots_media_type_when_open :
--   1. signature inchangée de public.calendar_item_slots et de
--      private.calendar_item_slots (colonnes, SECURITY, volatilité) ;
--   2. destinataire (bea) : case fermée → media_type NULL, photo comme
--      vidéo ; case ouverte → type renvoyé, vidéo comprise ;
--   3. propriétaire (alice) : même règle (ouverte = ouverte pour au moins un
--      destinataire) ; il lit toujours le type dans public.items ;
--   4. invariant : aucune ligne fermée avec un type, pour les deux ;
--   5. autre compte (dan) : aucune ligne.
--
-- Comptes fictifs : identifiant = md5('user:' || nom)::uuid, session =
-- md5('session:' || code)::uuid (comme 047). alice (propriétaire), bea
-- (contact d'alice, destinataire, Europe/Paris), dan (sans relation, appareil
-- vérifié). Cases ouvertes : 2026-01-01 08:00 (passé) ; fermées :
-- 2099-12-24 08:00. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(13);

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
grant execute on function pg_temp.u(text) to service_role, authenticated;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to service_role, authenticated;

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
grant execute on function pg_temp.v7(text) to service_role, authenticated;

-- Octets fictifs : p_byte répété p_length fois.
create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to service_role, authenticated;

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

-- Session authenticated de p_name depuis la session p_code.
create function pg_temp.act_as(p_name text, p_code text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
    true
  );
$$;
grant execute on function pg_temp.act_as(text, text) to authenticated;

-- Item d'alice dans cal-1, créé par la fonction de l'API puis marqué prêt.
create function pg_temp.ready_item(p_item text, p_media_type text, p_reveal timestamp)
returns void
language plpgsql
as $$
begin
  perform public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7(p_item),
                             p_reveal, p_media_type, pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
                             array[pg_temp.u('alice'), pg_temp.u('bea')],
                             array[pg_temp.b(7, 80), pg_temp.b(7, 80)], array[pg_temp.b(8, 64), pg_temp.b(8, 64)]);
  update public.items set status = 'ready' where id = pg_temp.v7(p_item);
end;
$$;

select pg_temp.add_user(n) from unnest(array['alice', 'bea', 'dan']) as n;
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice'));
select pg_temp.add_session('alice', 'alice1');
select pg_temp.add_session('bea', 'bea1');
select pg_temp.add_session('dan', 'dan1');

select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.b(1, 304),
                              pg_temp.b(2, 64));
select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'),
                                     pg_temp.u('bea'), 1, pg_temp.b(3, 304), pg_temp.b(4, 64));

select pg_temp.ready_item('v-open', 'video', '2026-01-01 08:00:00');
select pg_temp.ready_item('p-open', 'photo', '2026-01-01 08:00:00');
select pg_temp.ready_item('v-closed', 'video', '2099-12-24 08:00:00');
select pg_temp.ready_item('p-closed', 'photo', '2099-12-24 08:00:00');

-- Attendu commun (propriétaire et destinataire unique : mêmes cases ouvertes).
create temporary table expected_slots on commit drop as
  select pg_temp.v7(c) as item_id, t as media_type, o as is_open
  from (values ('v-open', 'video', true), ('p-open', 'photo', true),
               ('v-closed', null, false), ('p-closed', null, false)) as v (c, t, o);
grant select on expected_slots to authenticated;

-- -----------------------------------------------------------------------------
-- 1. Signature inchangée
-- -----------------------------------------------------------------------------

select is(
  (select proargnames::text from pg_proc where oid = 'public.calendar_item_slots(uuid)'::regprocedure),
  '{p_calendar_id,item_id,reveal_local,media_type,is_open}',
  'public.calendar_item_slots : colonnes inchangées (item_id, reveal_local, media_type, is_open)');
select is(
  (select pg_get_function_result(oid) from pg_proc where oid = 'private.calendar_item_slots(uuid)'::regprocedure),
  'TABLE(item_id uuid, reveal_local timestamp without time zone, media_type media_type, is_open boolean)',
  'private.calendar_item_slots : type de retour inchangé');
select ok(
  (select prosecdef and provolatile = 's' and 'search_path=""' = any(proconfig)
   from pg_proc where oid = 'private.calendar_item_slots(uuid)'::regprocedure),
  'private.calendar_item_slots : SECURITY DEFINER, STABLE, search_path vide');
select ok(
  has_function_privilege('authenticated', 'public.calendar_item_slots(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.calendar_item_slots(uuid)', 'execute')
  and not has_function_privilege('anon', 'private.calendar_item_slots(uuid)', 'execute'),
  'calendar_item_slots : droits conservés (authenticated seul)');

-- -----------------------------------------------------------------------------
-- 2. Destinataire
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.act_as('bea', 'bea1');
select set_eq(
  $$ select item_id, media_type::text, is_open from public.calendar_item_slots(pg_temp.v7('cal-1')) $$,
  $$ select item_id, media_type, is_open from expected_slots $$,
  'bea : type des cases ouvertes (vidéo comprise), NULL pour les cases fermées (photo comme vidéo)');
select is(
  (select media_type::text from public.calendar_item_slots(pg_temp.v7('cal-1')) where item_id = pg_temp.v7('v-closed')),
  null,
  'bea : une vidéo fermée ne révèle pas son type');
select is(
  (select media_type::text from public.calendar_item_slots(pg_temp.v7('cal-1')) where item_id = pg_temp.v7('v-open')),
  'video',
  'bea : une vidéo ouverte renvoie video');
select is_empty(
  $$ select 1 from public.calendar_item_slots(pg_temp.v7('cal-1')) where not is_open and media_type is not null $$,
  'bea : aucune case fermée avec un type');

-- -----------------------------------------------------------------------------
-- 3. Propriétaire
-- -----------------------------------------------------------------------------

select pg_temp.act_as('alice', 'alice1');
select set_eq(
  $$ select item_id, media_type::text, is_open from public.calendar_item_slots(pg_temp.v7('cal-1')) $$,
  $$ select item_id, media_type, is_open from expected_slots $$,
  'alice : même règle que le destinataire (type NULL pour une case fermée, propriétaire compris)');
select is_empty(
  $$ select 1 from public.calendar_item_slots(pg_temp.v7('cal-1')) where not is_open and media_type is not null $$,
  'alice : aucune case fermée avec un type');
select is(
  (select media_type::text from public.items where id = pg_temp.v7('v-closed')),
  'video',
  'alice : le type d''une case fermée reste lisible dans public.items (items_select_sender)');

-- -----------------------------------------------------------------------------
-- 4. Autre compte
-- -----------------------------------------------------------------------------

select pg_temp.act_as('dan', 'dan1');
select is_empty($$ select 1 from public.calendar_item_slots(pg_temp.v7('cal-1')) $$,
  'dan (sans relation) : aucune case');
select is_empty($$ select 1 from public.items where calendar_id = pg_temp.v7('cal-1') $$,
  'dan : aucun item');
reset role;

select * from finish();
rollback;
