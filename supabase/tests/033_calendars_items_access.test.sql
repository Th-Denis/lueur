-- =============================================================================
-- Tests des calendriers et des items (pgTAP), migration
-- 20261130130000_calendars_items (étape 5b, ADR 0015) — partie 2 : accès.
--   - private.can_access_item : expéditeur, destinataire avant et après
--     reveal_local, à la seconde près, dans les fuseaux extrêmes UTC+14
--     (Pacific/Kiritimati) et UTC−12 (Etc/GMT+12) ; item en attente ; sans
--     clé ; non-destinataire ; calendrier supprimé ;
--   - changement de fuseau : l'ancien fuseau s'applique tant que les 24 h ne
--     sont pas écoulées, le nouveau ensuite (heure du serveur) ;
--   - RLS (lecture) : propriétaire, destinataire (items complets seulement
--     après l'ouverture, SA clé seulement, SA ligne de destinataire
--     seulement), autre utilisateur (contact non destinataire, inconnu), sans
--     session, session liée à un appareil non vérifié ;
--   - public.calendar_item_slots : colonnes, cases prêtes seulement, état
--     ouvert par destinataire et pour le propriétaire, rien pour les autres ;
--   - gel : remplacement et retrait refusés dès que la case est ouverte pour
--     le destinataire le plus en avance (fonctions et trigger, même sans les
--     clés) ; permis tant qu'elle est fermée pour tous, pour un item en
--     attente, et après le retrait du seul destinataire pour qui elle était
--     ouverte ;
--   - suppression logique : calendrier et items inaccessibles aux
--     destinataires, fonctions d'écriture refusées.
--
-- L'heure est celle du serveur (now(), fixe dans la transaction) : les dates
-- de révélation sont calculées à partir d'elle. Le passage du temps pour le
-- fuseau est simulé en déplaçant timezone_effective_at (comme 010).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire, Europe/Paris),
-- kiri (Pacific/Kiritimati, UTC+14), baker (Etc/GMT+12, UTC−12), eve
-- (contact d'alice, non destinataire), zed (sans relation). Calendriers cal
-- et cal2 d'alice, destinataires kiri et baker. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(69);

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
grant execute on function pg_temp.u(text) to authenticated, service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to authenticated, service_role;

create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to authenticated, service_role;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to authenticated, service_role;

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

-- Requête d'un utilisateur authentifié sur une session (p_code NULL : jeton
-- sans claim session_id).
create function pg_temp.act_as(p_name text, p_code text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_strip_nulls(json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated',
                                       'session_id', pg_temp.s(p_code)))::text,
    true
  );
$$;
grant execute on function pg_temp.act_as(text, text) to authenticated;

-- Item direct (propriétaire de la base) : clés pour les membres donnés,
-- puis prêt ou non.
create function pg_temp.add_item(p_calendar text, p_item text, p_reveal timestamp, p_key_names text[],
                                 p_ready boolean)
returns void
language plpgsql
as $$
begin
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7(p_calendar), pg_temp.u('alice'), p_reveal, 'photo',
          pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select pg_temp.v7(p_item), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
  from unnest(p_key_names) as n;
  if p_ready then
    update public.items set status = 'ready' where id = pg_temp.v7(p_item);
  end if;
end;
$$;

-- Remplacement avec l'ensemble de clés donné (service_role).
create function pg_temp.replace_item(p_item text, p_revision integer, p_members text[])
returns integer
language sql
as $$
  select public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7(p_item), p_revision,
                                   'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
                                   (select array_agg(pg_temp.u(m)) from unnest(p_members) as m),
                                   (select array_agg(pg_temp.b(11, 80)) from unnest(p_members) as m),
                                   (select array_agg(pg_temp.b(12, 64)) from unnest(p_members) as m));
$$;
grant execute on function pg_temp.replace_item(text, integer, text[]) to service_role;

-- Fuseau demandé par p_name, effectif dans p_remaining (négatif : échu).
create function pg_temp.set_pending_timezone(p_name text, p_timezone text, p_remaining interval)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles
  set timezone_pending = p_timezone,
      timezone_effective_at = now() + p_remaining,
      timezone_requested_at = now() + p_remaining - interval '24 hours'
  where user_id = pg_temp.u(p_name);
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

create function pg_temp.clear_pending_timezone(p_name text)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles
  set timezone_pending = null, timezone_effective_at = null
  where user_id = pg_temp.u(p_name);
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'kiri', 'baker', 'eve', 'zed']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice', 'Europe/Paris'),
  (pg_temp.u('kiri'), 'kiri', 'Pacific/Kiritimati'),
  (pg_temp.u('baker'), 'baker', 'Etc/GMT+12'),
  (pg_temp.u('eve'), 'eve', 'Europe/Paris'),
  (pg_temp.u('zed'), 'zed', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'kiri'), ('kiri', 'alice'), ('alice', 'baker'), ('baker', 'alice'),
             ('alice', 'eve'), ('eve', 'alice')) as v (a, b);

select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('kiri', 'kiri1', true);
select pg_temp.add_session('kiri', 'kiri2', false);
select pg_temp.add_session('baker', 'baker1', true);
select pg_temp.add_session('eve', 'eve1', true);
select pg_temp.add_session('zed', 'zed1', true);

insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal', 'cal2']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from unnest(array['cal', 'cal2']) as c, unnest(array['kiri', 'baker']) as r;

-- cal : past (ouverte pour tous), k13 (UTC+13 : ouverte pour kiri seulement),
-- future (fermée), pending (date passée mais en attente).
select pg_temp.add_item('cal', 'past', '2020-12-01 00:00:00', array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'k13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'future', '2100-12-01 00:00:00', array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'pending', '2020-12-02 00:00:00', array['alice', 'kiri', 'baker'], false);
-- cal2 : bornes à la seconde. b0 = heure locale de baker (ouverte pour lui),
-- b1 = b0 + 1 s ; k0 = heure locale de kiri, k1 = k0 + 1 s ; nokey : date
-- passée, pas de clé pour baker.
select pg_temp.add_item('cal2', 'b0', date_trunc('second', now() at time zone 'Etc/GMT+12'),
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal2', 'b1', date_trunc('second', now() at time zone 'Etc/GMT+12') + interval '1 second',
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal2', 'k0', date_trunc('second', now() at time zone 'Pacific/Kiritimati'),
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal2', 'k1',
                        date_trunc('second', now() at time zone 'Pacific/Kiritimati') + interval '1 second',
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal2', 'nokey', '2020-12-03 00:00:00', array['alice', 'kiri'], true);
-- k1h = k0 + 1 h : pour les tests du gel. Le gel lit clock_timestamp()
-- (relecture 5b, N2), qui avance pendant le test : k1 (une seconde de marge)
-- s'ouvre avant la fin du fichier et ne peut servir qu'aux tests de l'accès,
-- évalués avec now() (heure du début de la transaction).
select pg_temp.add_item('cal2', 'k1h',
                        date_trunc('second', now() at time zone 'Pacific/Kiritimati') + interval '1 hour',
                        array['alice', 'kiri', 'baker'], true);

-- -----------------------------------------------------------------------------
-- 1. can_access_item (propriétaire de la base)
-- -----------------------------------------------------------------------------

select ok(private.can_access_item(pg_temp.u('alice'), pg_temp.v7('future')),
  'expéditeur : accès à son item prêt, même avant la date');
select ok(not private.can_access_item(pg_temp.u('alice'), pg_temp.v7('pending')),
  'expéditeur : pas d''accès par can_access_item à un item en attente (lecture par la RLS de l''expéditeur)');
select ok(private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('past'))
          and private.can_access_item(pg_temp.u('baker'), pg_temp.v7('past')),
  'destinataires : accès après la date');
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('future')),
  'destinataire : aucun accès avant la date');
select ok(private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k13')),
  'UTC+14 (Pacific/Kiritimati) : une date à UTC+13 est atteinte');
select ok(not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('k13')),
  'UTC−12 (Etc/GMT+12) : la même date n''est pas atteinte');
select ok(private.can_access_item(pg_temp.u('baker'), pg_temp.v7('b0')),
  'UTC−12 : ouverte à la seconde exacte de reveal_local (>=)');
select ok(not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('b1')),
  'UTC−12 : fermée une seconde avant reveal_local');
select ok(private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k0')),
  'UTC+14 : ouverte à la seconde exacte de reveal_local');
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k1')),
  'UTC+14 : fermée une seconde avant reveal_local');
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('pending')),
  'destinataire : aucun accès à un item en attente, même date passée');
select ok(not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('nokey'))
          and private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('nokey')),
  'destinataire sans sa clé : aucun accès');
select ok(not private.can_access_item(pg_temp.u('eve'), pg_temp.v7('past'))
          and not private.can_access_item(pg_temp.u('zed'), pg_temp.v7('past')),
  'non-destinataire (contact ou inconnu) : aucun accès');
select ok(not private.can_access_item(pg_temp.u('kiri'), gen_random_uuid()),
  'item inconnu : false');

-- -----------------------------------------------------------------------------
-- 2. Changement de fuseau : effectif après 24 h seulement
-- -----------------------------------------------------------------------------

-- baker demande Pacific/Kiritimati : 1 h restante, l'ancien fuseau s'applique.
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '1 hour');
select ok(not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('k13')),
  'changement de fuseau avant 24 h : l''ancien fuseau (UTC−12) s''applique encore');
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '-1 second');
select ok(private.can_access_item(pg_temp.u('baker'), pg_temp.v7('k13')),
  'changement de fuseau après 24 h : le nouveau fuseau (UTC+14) s''applique');
select pg_temp.clear_pending_timezone('baker');

-- kiri demande Etc/GMT+12 : tant que le délai court, sa case reste ouverte.
select pg_temp.set_pending_timezone('kiri', 'Etc/GMT+12', interval '23 hours');
select ok(private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k13')),
  'changement vers l''ouest avant 24 h : l''ancien fuseau (UTC+14) s''applique encore');
select pg_temp.clear_pending_timezone('kiri');

-- -----------------------------------------------------------------------------
-- 3. RLS : destinataire kiri (appareil vérifié)
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');

select set_eq(
  'select id from public.items',
  $$ select pg_temp.v7(c) from unnest(array['past', 'k13', 'b0', 'b1', 'k0', 'nokey']) as c $$,
  'kiri : items complets seulement pour les cases ouvertes chez elle (jamais future, k1 ni pending)');
select set_eq(
  'select item_id, recipient_id from public.item_keys',
  $$ select pg_temp.v7(c), pg_temp.u('kiri') from unnest(array['past', 'k13', 'b0', 'b1', 'k0', 'nokey']) as c $$,
  'kiri : SA clé seulement, et seulement pour les cases ouvertes (jamais celles d''alice ni de baker)');
select is_empty(
  $$ select 1 from public.item_keys where recipient_id <> pg_temp.u('kiri') $$,
  'kiri : aucune clé d''un autre membre, même en la visant');
select is_empty(
  $$ select 1 from public.items where id = pg_temp.v7('future') $$,
  'kiri : l''item fermé reste invisible même visé par son identifiant');
select set_eq(
  'select id from public.calendars',
  $$ select pg_temp.v7(c) from unnest(array['cal', 'cal2']) as c $$,
  'kiri : les deux calendriers dont elle est destinataire');
select set_eq(
  'select calendar_id, recipient_id from public.calendar_recipients',
  $$ select pg_temp.v7(c), pg_temp.u('kiri') from unnest(array['cal', 'cal2']) as c $$,
  'kiri : SA ligne de destinataire seulement (elle ne voit pas baker)');
select results_eq(
  $$ select item_id, is_open from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  $$ values (pg_temp.v7('past'), true), (pg_temp.v7('k13'), true), (pg_temp.v7('future'), false) $$,
  'calendar_item_slots (kiri) : cases prêtes par date, ouvertes chez elle ; pas d''item en attente');
select results_eq(
  $$ select reveal_local, media_type::text from public.calendar_item_slots(pg_temp.v7('cal'))
     where item_id = pg_temp.v7('future') $$,
  $$ values ('2100-12-01 00:00:00'::timestamp, null::text) $$,
  'calendar_item_slots : date d''une case fermée, type NULL (ADR 0037, N4)');
select results_eq(
  $$ select media_type::text from public.calendar_item_slots(pg_temp.v7('cal'))
     where item_id = pg_temp.v7('past') $$,
  $$ values ('photo') $$,
  'calendar_item_slots : type d''une case ouverte');

-- -----------------------------------------------------------------------------
-- 4. RLS : destinataire baker, autres comptes, sessions
-- -----------------------------------------------------------------------------

select pg_temp.act_as('baker', 'baker1');
select set_eq('select id from public.items', $$ select pg_temp.v7(c) from unnest(array['past', 'b0']) as c $$,
  'baker (UTC−12) : items ouverts chez lui seulement (k13 ouverte chez kiri, pas chez lui)');
select set_eq(
  'select item_id from public.item_keys',
  $$ select pg_temp.v7(c) from unnest(array['past', 'b0']) as c $$,
  'baker : ses clés des cases ouvertes chez lui seulement');
select results_eq(
  $$ select item_id, is_open from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  $$ values (pg_temp.v7('past'), true), (pg_temp.v7('k13'), false), (pg_temp.v7('future'), false) $$,
  'calendar_item_slots (baker) : k13 fermée chez lui');

select pg_temp.act_as('eve', 'eve1');
select is_empty('select 1 from public.calendars', 'eve (contact non destinataire) : aucun calendrier');
select is_empty('select 1 from public.calendar_recipients', 'eve : aucune ligne de destinataire');
select is_empty('select 1 from public.items', 'eve : aucun item');
select is_empty('select 1 from public.item_keys', 'eve : aucune clé');
select is_empty($$ select 1 from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  'eve : aucune case du calendrier d''alice');

select pg_temp.act_as('zed', 'zed1');
select is_empty(
  $$ select 1 from public.calendars union all select 1 from public.items union all select 1 from public.item_keys
     union all select 1 from public.calendar_recipients
     union all select 1 from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  'zed (sans relation) : rien dans les quatre tables ni dans les cases');

select pg_temp.act_as('kiri', 'kiri2');
select is_empty(
  $$ select 1 from public.calendars union all select 1 from public.items union all select 1 from public.item_keys
     union all select 1 from public.calendar_recipients
     union all select 1 from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  'kiri depuis un appareil NON vérifié : rien');

select pg_temp.act_as('kiri', null);
select is_empty(
  $$ select 1 from public.calendars union all select 1 from public.items union all select 1 from public.item_keys
     union all select 1 from public.calendar_recipients
     union all select 1 from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  'kiri sans session (jeton sans session_id) : rien');

select throws_ok($$ select private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('past')) $$, '42501', null,
  'authenticated ne peut pas appeler can_access_item pour un compte quelconque');
select throws_ok($$ select private.item_is_open_for_any_recipient(pg_temp.v7('k13')) $$, '42501', null,
  'authenticated ne peut pas appeler item_is_open_for_any_recipient');

-- -----------------------------------------------------------------------------
-- 5. RLS : propriétaire alice
-- -----------------------------------------------------------------------------

select pg_temp.act_as('alice', 'alice1');
select set_eq(
  'select id from public.items',
  $$ select pg_temp.v7(c)
     from unnest(array['past', 'k13', 'future', 'pending', 'b0', 'b1', 'k0', 'k1', 'k1h', 'nokey']) as c $$,
  'alice : tous ses items, en attente compris');
select set_eq(
  'select item_id, recipient_id from public.item_keys',
  $$ select pg_temp.v7(c), pg_temp.u('alice')
     from unnest(array['past', 'k13', 'future', 'b0', 'b1', 'k0', 'k1', 'k1h', 'nokey']) as c $$,
  'alice : SES clés des items prêts, jamais celles des destinataires');
select is((select count(*) from public.calendar_recipients), 4::bigint,
  'alice : toutes les lignes de destinataires de ses calendriers');
select results_eq(
  $$ select item_id, is_open from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  $$ values (pg_temp.v7('past'), true), (pg_temp.v7('k13'), true), (pg_temp.v7('future'), false) $$,
  'calendar_item_slots (alice) : ouverte si elle l''est pour au moins un destinataire');
select results_eq(
  $$ select item_id, media_type::text from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  $$ values (pg_temp.v7('past'), 'photo'), (pg_temp.v7('k13'), 'photo'), (pg_temp.v7('future'), null::text) $$,
  'calendar_item_slots (alice) : type des cases ouvertes seulement, NULL pour la case fermée (N4)');
select results_eq(
  $$ select item_id, is_open from public.calendar_item_slots(pg_temp.v7('cal2'))
     where item_id <> pg_temp.v7('k1') $$,
  $$ values (pg_temp.v7('nokey'), true), (pg_temp.v7('b0'), true), (pg_temp.v7('b1'), true),
            (pg_temp.v7('k0'), true), (pg_temp.v7('k1h'), false) $$,
  'calendar_item_slots (alice, cal2) : k1h fermée pour tous ; les autres ouvertes chez kiri au moins');

-- Colonnes de calendar_item_slots : rien d'autre que l'identifiant, la date,
-- le type et l'état.
reset role;
select is(
  (select proargnames::text from pg_proc where oid = 'public.calendar_item_slots(uuid)'::regprocedure),
  '{p_calendar_id,item_id,reveal_local,media_type,is_open}',
  'calendar_item_slots ne renvoie que item_id, reveal_local, media_type, is_open');

-- -----------------------------------------------------------------------------
-- 6. Gel (destinataire le plus en avance)
-- -----------------------------------------------------------------------------

select ok(private.item_is_open_for_any_recipient(pg_temp.v7('k13')),
  'gel : k13 ouverte pour kiri (UTC+14), même fermée pour baker');
select ok(not private.item_is_open_for_any_recipient(pg_temp.v7('k1h')),
  'gel : k1h fermée pour tous');
select ok(not private.item_is_open_for_any_recipient(pg_temp.v7('pending')),
  'gel : un item en attente n''est jamais ouvert');

set local role service_role;
select throws_ok($$ select pg_temp.replace_item('k13', 2, array['alice', 'kiri', 'baker']) $$,
  '55000', 'case déjà ouverte', 'replace_item_media : refusé dès l''ouverture chez le destinataire le plus en avance');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('k13')) $$,
  '55000', 'case déjà ouverte', 'delete_item : refusé après l''ouverture');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('b1')) $$,
  '55000', 'case déjà ouverte', 'delete_item : refusé quand la case n''est ouverte que chez kiri');
select is(public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('k1h')), 1,
  'delete_item : permis avant l''ouverture chez le plus en avance');
select is(pg_temp.replace_item('future', 2, array['alice', 'kiri', 'baker']), 1,
  'replace_item_media : permis tant que la case est fermée pour tous');
select is(pg_temp.replace_item('pending', 2, array['alice', 'kiri', 'baker']), 1,
  'replace_item_media : permis pour un item en attente, même date passée (jamais lisible)');
reset role;

select is((select count(*) from audit.audit_log where action::text = 'item_replaced'
           and target_id = pg_temp.v7('k13')), 0::bigint,
  'gel : aucun remplacement de k13 journalisé');

-- Défense en profondeur : le trigger refuse aussi, même pour le propriétaire
-- de la base et même sans les clés (supprimées d'abord).
select throws_ok($$ delete from public.items where id = pg_temp.v7('k13') $$, '55000', null,
  'trigger : suppression directe d''un item ouvert refusée');
delete from public.item_keys where item_id = pg_temp.v7('k13');
select throws_ok(
  $$ update public.items set revision = 2, status = 'pending' where id = pg_temp.v7('k13') $$,
  '55000', null, 'trigger : remplacement direct refusé même après suppression des clés (le gel ne dépend pas des clés)');
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k13'))
          and private.item_is_open_for_any_recipient(pg_temp.v7('k13')),
  'sans clé, kiri n''accède plus, mais la case reste gelée');

-- Retrait de kiri : k13 n'est plus ouverte pour aucun destinataire actuel.
set local role service_role;
select is(public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
                                           pg_temp.u('kiri')), true,
  'kiri est retirée du calendrier');
select is(pg_temp.replace_item('k13', 2, array['alice', 'baker']), 1,
  'replace_item_media : permis après le retrait du seul destinataire pour qui la case était ouverte');
reset role;

select results_eq(
  $$ select (select count(*) from public.item_keys
             where recipient_id = pg_temp.u('kiri')
               and item_id in (select id from public.items where calendar_id = pg_temp.v7('cal'))),
            (select count(*) from public.item_keys
             where recipient_id = pg_temp.u('kiri')
               and item_id in (select id from public.items where calendar_id = pg_temp.v7('cal2'))) $$,
  $$ values (0::bigint, 5::bigint) $$,
  'retrait de kiri de cal : ses clés de cal disparaissent, celles de cal2 restent'
);

-- -----------------------------------------------------------------------------
-- 7. Suppression logique d'un calendrier
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal2')), true,
  'cal2 supprimé logiquement');
select throws_ok($$ select pg_temp.replace_item('b0', 2, array['alice', 'kiri', 'baker']) $$,
  'P0002', 'item introuvable', 'replace_item_media : item d''un calendrier supprimé → P0002');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('b0')) $$,
  'P0002', 'item introuvable', 'delete_item : item d''un calendrier supprimé → P0002');
reset role;

select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('b0'))
          and not private.can_access_item(pg_temp.u('alice'), pg_temp.v7('b0')),
  'calendrier supprimé : plus aucun accès à ses items, expéditeur compris');

set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select is_empty(
  $$ select 1 from public.calendars where id = pg_temp.v7('cal2')
     union all select 1 from public.calendar_recipients where calendar_id = pg_temp.v7('cal2')
     union all select 1 from public.items where calendar_id = pg_temp.v7('cal2')
     union all select 1 from public.calendar_item_slots(pg_temp.v7('cal2')) $$,
  'kiri : calendrier supprimé, sa ligne, ses items et ses cases invisibles');
select pg_temp.act_as('alice', 'alice1');
select results_eq(
  $$ select deleted_at is not null from public.calendars where id = pg_temp.v7('cal2') $$,
  $$ values (true) $$,
  'alice : voit encore son calendrier supprimé (deleted_at renseigné)');
select is_empty($$ select 1 from public.calendar_item_slots(pg_temp.v7('cal2')) $$,
  'alice : aucune case d''un calendrier supprimé');
reset role;

select * from finish();

rollback;
