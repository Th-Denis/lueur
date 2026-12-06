-- =============================================================================
-- Tests de l'état des calendriers reçus (pgTAP), migration
-- 20261215090000_received_status (ADR 0038, D3 : pastille de l'onglet
-- « Reçus » et actualisation en arrière-plan) :
--   1. structure : fonctions privée (SECURITY DEFINER) et publique (SECURITY
--      INVOKER), STABLE, search_path vide, forme du retour, EXECUTE pour
--      authenticated seulement ;
--   2. refus : anon (42501) ; sans session, sans appareil vérifié, compte sans
--      relation, propriétaire-expéditeur : une ligne ('{}', 0, 0, NULL), sans
--      erreur (comportement de received_unseen_calendars hors garde) ;
--   3. destinataires : compteurs (items prêts, ouverts), calendriers « à
--      voir » identiques à received_unseen_calendars ; les calendriers dont le
--      compte est propriétaire ne comptent jamais (bob possède bob-own, reçu
--      par carol) ; isolation entre destinataires ; open_item_count et
--      ready_item_count égaux à une référence calculée item par item avec
--      private.can_access_item (avant et après changement de fuseau) ;
--   4. next_reveal_in_seconds : item à 2 h → NULL ; item à 30 min → entre 1 et
--      1800 ; item du propriétaire ignoré pour lui, compté pour son
--      destinataire ;
--   5. avant / après reveal_local dans le fuseau effectif (kiri, Europe/Paris,
--      changement vers Pacific/Kiritimati en attente puis effectif) ;
--   6. vues (mark_items_seen) : unseen suit received_unseen_calendars, les
--      compteurs ne changent pas ; item passé prêt : ready et open augmentent ;
--   7. calendrier supprimé logiquement : ignoré (compteurs et réveil) ;
--   8. destinataire retiré : ses compteurs baissent ;
--   9. une seule ligne, toujours (chaque appel ci-dessus est vérifié par
--      pg_temp.status_as, qui échoue s'il y a zéro ou plusieurs lignes).
--
-- Retour arrière : vérifié par `pnpm db:check-rollbacks` (convention du dépôt).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire et expéditrice
-- de cal, cal-b, cal-del, cal-soon, cal-t), bob (destinataire de cal, cal-b,
-- cal-del, cal-soon ; propriétaire de bob-own), carol (destinataire de cal et
-- de bob-own), zed (sans relation), kiri (destinataire de cal-t). Sessions
-- md5('session:' || code) : « 1 » vérifiée, bob2 non vérifiée. Comme pgTAP
-- s'exécute dans une transaction, now() est figé : le passage du temps est
-- simulé par des changements de fuseau (comme 049). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(52);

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

create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to anon, authenticated, service_role;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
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

-- Item direct (propriétaire de la base, triggers actifs) : expéditeur = le
-- propriétaire du calendrier, clés pour les membres donnés, puis prêt ou non.
create function pg_temp.add_item(p_calendar text, p_item text, p_reveal timestamp, p_key_names text[],
                                 p_ready boolean)
returns void
language plpgsql
as $$
begin
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  select pg_temp.v7(p_item), c.id, c.owner_id, p_reveal, 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100
  from public.calendars as c
  where c.id = pg_temp.v7(p_calendar);
  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select pg_temp.v7(p_item), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
  from unnest(p_key_names) as n;
  if p_ready then
    update public.items set status = 'ready' where id = pg_temp.v7(p_item);
  end if;
end;
$$;

-- État des calendriers reçus pour p_name depuis la session p_code (NULL :
-- sans claims, donc sans session), en tant que authenticated. Les
-- calendriers « à voir » sont traduits en codes lisibles, triés ('{}' si
-- aucun). `into strict` : échoue s'il n'y a pas EXACTEMENT une ligne.
create function pg_temp.status_as(p_name text, p_code text)
returns table (unseen text[], open_count integer, ready_count integer, next_reveal integer)
language plpgsql
as $$
declare
  v_ids uuid[];
begin
  if p_code is null then
    perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  else
    perform set_config(
      'request.jwt.claims',
      json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
      true
    );
  end if;
  set local role authenticated;
  select s.unseen_calendar_ids, s.open_item_count, s.ready_item_count, s.next_reveal_in_seconds
  into strict v_ids, open_count, ready_count, next_reveal
  from public.received_status() as s;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  select coalesce(array_agg(n order by n), '{}')
  into unseen
  from unnest(array['cal', 'cal-b', 'cal-del', 'cal-soon', 'cal-t', 'bob-own']) as n
  where pg_temp.v7(n) = any (v_ids);
  if cardinality(v_ids) <> cardinality(unseen) then
    raise exception 'calendrier inattendu dans unseen_calendar_ids';
  end if;
  return next;
end;
$$;

-- Vrai si unseen_calendar_ids (brut) est exactement le résultat trié de
-- public.received_unseen_calendars() (ou '{}' sans résultat), et jamais NULL.
create function pg_temp.unseen_matches(p_name text, p_code text)
returns boolean
language plpgsql
as $$
declare
  v_status uuid[];
  v_reference uuid[];
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
    true
  );
  set local role authenticated;
  select s.unseen_calendar_ids into strict v_status from public.received_status() as s;
  select coalesce(array_agg(r.calendar_id order by r.calendar_id), '{}') into v_reference
  from public.received_unseen_calendars() as r;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_status is not null and v_status = v_reference;
end;
$$;

-- Vrai si open_item_count et ready_item_count de p_name (session p_code)
-- sont égaux aux comptes de RÉFÉRENCE calculés item par item avec
-- private.can_access_item (LA règle d'accès), sur les items prêts des
-- calendriers non supprimés dont p_name est destinataire, expéditeur exclu.
-- Vérifie le périmètre (calendriers reçus, non supprimés, items prêts,
-- expéditeur exclu) et le préfiltre de private.received_status.
create function pg_temp.counts_match(p_name text, p_code text)
returns boolean
language plpgsql
as $$
declare
  v_open integer;
  v_ready integer;
  v_reference_open integer;
  v_reference_ready integer;
begin
  select count(*) filter (where private.can_access_item(pg_temp.u(p_name), i.id)), count(*)
  into v_reference_open, v_reference_ready
  from public.items as i
  join public.calendars as c on c.id = i.calendar_id and c.deleted_at is null
  join public.calendar_recipients as r on r.calendar_id = c.id and r.recipient_id = pg_temp.u(p_name)
  where i.status = 'ready'
    and i.sender_id <> pg_temp.u(p_name);
  select s.open_count, s.ready_count into strict v_open, v_ready from pg_temp.status_as(p_name, p_code) as s;
  return v_open = v_reference_open and v_ready = v_reference_ready;
end;
$$;

-- Marque vus (service_role, comme l'action serveur).
create function pg_temp.mark(p_name text, p_code text, p_items text[])
returns void
language sql
as $$
  select public.mark_items_seen(pg_temp.u(p_name), pg_temp.s(p_code),
                                (select array_agg(pg_temp.v7(x)) from unnest(p_items) as x));
$$;
grant execute on function pg_temp.mark(text, text, text[]) to service_role;

-- Fuseau de kiri, trigger des fuseaux suspendu (contraintes respectées :
-- échéance = demande + 24 h).
create function pg_temp.set_kiri_timezone(p_timezone text, p_pending text, p_effective_at timestamptz)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles
  set timezone = p_timezone,
      timezone_pending = p_pending,
      timezone_effective_at = p_effective_at,
      timezone_requested_at = p_effective_at - interval '24 hours'
  where user_id = pg_temp.u('kiri');
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'carol', 'zed', 'kiri']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['alice', 'bob', 'carol', 'zed', 'kiri']) as n;
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'bob'), ('bob', 'alice'), ('alice', 'carol'), ('carol', 'alice'),
             ('alice', 'kiri'), ('kiri', 'alice'), ('bob', 'carol'), ('carol', 'bob')) as v (a, b);

select pg_temp.add_session(n, n || '1', true)
from unnest(array['alice', 'bob', 'carol', 'zed', 'kiri']) as n;
select pg_temp.add_session('bob', 'bob2', false);
select set_config('request.jwt.claims', '', true);

-- Calendriers :
--   cal      (alice ; bob, carol) : open, open2 (ouvertes), closed (2100),
--            pending (date passée, en attente) ;
--   cal-b    (alice ; bob) : other (ouverte) ; bob retiré en section 8 ;
--   cal-del  (alice ; bob) : del-item (ouverte) ; supprimé en section 7 ;
--   cal-soon (alice ; bob) : later (dans 2 h à Paris), puis soon (dans 30 min)
--            ajouté en section 4 ;
--   bob-own  (bob ; carol) : own-open (ouverte), own-soon (dans 10 min) ;
--   cal-t    (alice ; kiri) : tz (now() UTC + 13 h en heure murale : fermée à
--            Paris, ouverte depuis 1 h à Kiritimati), tz-soon (dans 20 min à
--            Kiritimati, dans plus de 13 h à Paris).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u(o), pg_temp.b(1, 304), pg_temp.b(2, 64)
from (values ('cal', 'alice'), ('cal-b', 'alice'), ('cal-del', 'alice'), ('cal-soon', 'alice'),
             ('cal-t', 'alice'), ('bob-own', 'bob')) as v (c, o);
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u(o), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from (values ('cal', 'alice', 'bob'), ('cal', 'alice', 'carol'), ('cal-b', 'alice', 'bob'),
             ('cal-del', 'alice', 'bob'), ('cal-soon', 'alice', 'bob'), ('cal-t', 'alice', 'kiri'),
             ('bob-own', 'bob', 'carol')) as v (c, o, r);

select pg_temp.add_item('cal', 'open', '2020-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'open2', '2020-12-02 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'closed', '2100-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'pending', '2020-12-03 00:00:00', array['alice', 'bob', 'carol'], false);
select pg_temp.add_item('cal-b', 'other', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-del', 'del-item', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-soon', 'later',
                        date_trunc('second', (now() + interval '2 hours') at time zone 'Europe/Paris'),
                        array['alice', 'bob'], true);
select pg_temp.add_item('bob-own', 'own-open', '2020-12-01 00:00:00', array['bob', 'carol'], true);
select pg_temp.add_item('bob-own', 'own-soon',
                        date_trunc('second', (now() + interval '10 minutes') at time zone 'Europe/Paris'),
                        array['bob', 'carol'], true);
select pg_temp.add_item('cal-t', 'tz', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);
select pg_temp.add_item('cal-t', 'tz-soon',
                        date_trunc('second', (now() + interval '20 minutes') at time zone 'Pacific/Kiritimati'),
                        array['alice', 'kiri'], true);

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'private.received_status()'::regprocedure)
  and (select not p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
       from pg_proc as p where p.oid = 'public.received_status()'::regprocedure),
  'received_status : privée SECURITY DEFINER STABLE, publique SECURITY INVOKER STABLE, search_path vide');
select is(
  (select pg_get_function_result('public.received_status()'::regprocedure)),
  'TABLE(unseen_calendar_ids uuid[], open_item_count integer, ready_item_count integer, next_reveal_in_seconds integer)',
  'public.received_status : forme du retour');
select is(
  (select pg_get_function_result('private.received_status()'::regprocedure)),
  'TABLE(unseen_calendar_ids uuid[], open_item_count integer, ready_item_count integer, next_reveal_in_seconds integer)',
  'private.received_status : même forme');
select ok(
  (select bool_and(has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute')
                   and not has_function_privilege('public', f, 'execute'))
   from unnest(array['public.received_status()', 'private.received_status()']) as f),
  'received_status : EXECUTE pour authenticated, jamais anon ni public');
select ok(
  (select p.prosrc ~ 'private\.received_unseen_calendars\(\)'
          and p.prosrc ~ 'private\.current_session_is_active_device\(\)'
          and p.prosrc ~ 'private\.effective_timezone\('
          and p.prosrc ~ 'private\.can_access_item\(x\.user_id, x\.id\)'
          and p.prosrc !~ 'public\.item_keys' and p.prosrc ~ 'c\.deleted_at is null'
          and p.prosrc ~ 'i\.sender_id <> v\.user_id'
   from pg_proc as p where p.oid = 'private.received_status()'::regprocedure),
  'received_status : received_unseen_calendars, can_access_item pour open_item_count, garde d''appareil, fuseau effectif');

-- -----------------------------------------------------------------------------
-- 2. Refus et comptes hors périmètre
-- -----------------------------------------------------------------------------

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select * from public.received_status() $$, '42501', null,
  'anon ne peut pas appeler received_status');
select throws_ok($$ select * from private.received_status() $$, '42501', null,
  'anon ne peut pas appeler la fonction privée');
reset role;
select set_config('request.jwt.claims', '', true);

select results_eq($$ select * from pg_temp.status_as('bob', null) $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'sans session (aucun claim) : une ligne vide, sans erreur');
select results_eq($$ select * from pg_temp.status_as('bob', 'bob2') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'bob sans appareil vérifié : une ligne vide, sans erreur');
select results_eq($$ select * from pg_temp.status_as('zed', 'zed1') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'compte sans relation : une ligne vide');
select results_eq($$ select * from pg_temp.status_as('alice', 'alice1') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'propriétaire-expéditrice : ses propres calendriers ne comptent jamais');
select results_eq($$ select * from pg_temp.status_as('bob', 'carol1') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'session vérifiée d''un autre compte : une ligne vide');

-- Valeur brute : tableau vide et non NULL.
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('zed'), 'role', 'authenticated', 'session_id', pg_temp.s('zed1'))::text, true);
select is((select s.unseen_calendar_ids from public.received_status() as s), '{}'::uuid[],
  'aucun calendrier à voir : ''{}'' et non NULL');
select is((select count(*) from public.received_status()), 1::bigint, 'zed : exactement une ligne');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 3. Destinataires : compteurs et calendriers à voir
-- -----------------------------------------------------------------------------

-- bob : cal (ready open, open2, closed ; pending exclu), cal-b (other),
-- cal-del (del-item), cal-soon (later, fermée) → 6 prêts, 4 ouverts. Pas
-- bob-own (il en est propriétaire), ni own-soon dans le délai.
select results_eq($$ select * from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal', 'cal-b', 'cal-del'], 4, 6, null::integer) $$,
  'bob : 6 prêts, 4 ouverts, cal/cal-b/cal-del à voir, aucune ouverture dans l''heure (later à 2 h)');
select ok(pg_temp.unseen_matches('bob', 'bob1'), 'bob : unseen identique à received_unseen_calendars');

-- carol : cal (3 prêts, 2 ouverts) et bob-own (own-open ouverte, own-soon
-- dans 10 min) → 5 prêts, 3 ouverts, prochaine ouverture dans ≈ 600 s.
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('carol', 'carol1') $$,
  $$ values (array['bob-own', 'cal'], 3, 5) $$,
  'carol : ses deux calendriers reçus (dont celui de bob), 5 prêts, 3 ouverts');
select ok((select next_reveal between 1 and 600 from pg_temp.status_as('carol', 'carol1')),
  'carol : own-soon (dans 10 min) compte pour elle, destinataire : entre 1 et 600 s');
select ok(pg_temp.unseen_matches('carol', 'carol1'), 'carol : unseen identique à received_unseen_calendars');
select ok(
  pg_temp.counts_match('bob', 'bob1') and pg_temp.counts_match('carol', 'carol1')
    and pg_temp.counts_match('kiri', 'kiri1') and pg_temp.counts_match('alice', 'alice1'),
  'compteurs identiques à la référence item par item private.can_access_item (bob, carol, kiri, alice)');

-- kiri (Europe/Paris) : tz fermée (dans ≈ 12 h), tz-soon dans plus de 13 h.
select results_eq($$ select * from pg_temp.status_as('kiri', 'kiri1') $$,
  $$ values ('{}'::text[], 0, 2, null::integer) $$,
  'kiri à Paris : 2 prêts, aucun ouvert, aucune ouverture dans l''heure');

-- -----------------------------------------------------------------------------
-- 4. next_reveal_in_seconds
-- -----------------------------------------------------------------------------

-- soon : dans 30 min à Paris (heure murale tronquée à la seconde : instant
-- dans ]now() + 1799 s, now() + 1800 s]).
select pg_temp.add_item('cal-soon', 'soon',
                        date_trunc('second', (now() + interval '30 minutes') at time zone 'Europe/Paris'),
                        array['alice', 'bob'], true);
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal', 'cal-b', 'cal-del'], 4, 7) $$,
  'item ajouté : ready passe à 7, open inchangé (soon encore fermée)');
select ok((select next_reveal between 1 and 1800 from pg_temp.status_as('bob', 'bob1')),
  'bob : item à 30 min → next_reveal entre 1 et 1800 s');
select ok((select next_reveal > 600 from pg_temp.status_as('bob', 'bob1')),
  'bob : own-soon (dans 10 min, calendrier dont il est propriétaire) n''est pas pris en compte');
select ok((select next_reveal between 1 and 600 from pg_temp.status_as('carol', 'carol1')),
  'carol : soon (calendrier non reçu par elle) ne change rien à son délai');

-- Item sans clé du destinataire : compté pour le réveil comme toute case prête
-- (N1 : ne rien dire de la présence de sa clé avant l'ouverture).
-- calendar_item_slots montre déjà la case et sa date.
select pg_temp.add_item('cal-soon', 'nokey',
                        date_trunc('second', (now() + interval '5 minutes') at time zone 'Europe/Paris'),
                        array['alice'], true);
select ok((select next_reveal between 1 and 300 from pg_temp.status_as('bob', 'bob1')),
  'item prêt sans clé de bob (dans 5 min) : compté pour le réveil, comme toute case prête');
delete from public.items where id = pg_temp.v7('nokey');

-- -----------------------------------------------------------------------------
-- 5. Avant / après reveal_local dans le fuseau effectif (kiri)
-- -----------------------------------------------------------------------------

-- Changement vers Pacific/Kiritimati demandé, pas encore effectif (échéance
-- dans 1 h) : le fuseau effectif reste Europe/Paris.
select pg_temp.set_kiri_timezone('Europe/Paris', 'Pacific/Kiritimati', now() + interval '1 hour');
select results_eq($$ select * from pg_temp.status_as('kiri', 'kiri1') $$,
  $$ values ('{}'::text[], 0, 2, null::integer) $$,
  'changement de fuseau en attente : rien d''ouvert, aucun réveil (fuseau effectif inchangé)');

-- Échéance passée : Pacific/Kiritimati effectif. tz ouverte depuis 1 h,
-- tz-soon dans ≈ 20 min.
select pg_temp.set_kiri_timezone('Europe/Paris', 'Pacific/Kiritimati', now() - interval '1 second');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('kiri', 'kiri1') $$,
  $$ values (array['cal-t'], 1, 2) $$,
  'après reveal_local dans le fuseau effectif : tz ouverte et à voir');
select ok((select next_reveal between 1 and 1200 from pg_temp.status_as('kiri', 'kiri1')),
  'kiri à Kiritimati : tz-soon dans 20 min → entre 1 et 1200 s (fuseau effectif)');
select ok(pg_temp.unseen_matches('kiri', 'kiri1'), 'kiri : unseen identique à received_unseen_calendars');
select ok(pg_temp.counts_match('kiri', 'kiri1'),
  'kiri à Kiritimati : compteurs identiques à la référence private.can_access_item');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('carol', 'carol1') $$,
  $$ values (array['bob-own', 'cal'], 3, 5) $$,
  'isolation : le fuseau de kiri ne change rien pour carol');

-- Retour à Europe/Paris effectif : la case se referme pour elle.
select pg_temp.set_kiri_timezone('Europe/Paris', null, null);
select results_eq($$ select * from pg_temp.status_as('kiri', 'kiri1') $$,
  $$ values ('{}'::text[], 0, 2, null::integer) $$,
  'retour à Paris : avant reveal_local de nouveau');

-- -----------------------------------------------------------------------------
-- 6. Vues et items passés prêts
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['open', 'open2']) $$, 'bob voit open et open2');
reset role;
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal-b', 'cal-del'], 4, 7) $$,
  'après les vues de bob : cal n''est plus à voir, compteurs inchangés');
select ok(pg_temp.unseen_matches('bob', 'bob1'), 'bob après vues : unseen identique à received_unseen_calendars');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('carol', 'carol1') $$,
  $$ values (array['bob-own', 'cal'], 3, 5) $$,
  'isolation : les vues de bob ne changent rien pour carol (cal encore à voir)');

-- pending passe prêt (date passée) : nouvelle case ouverte, de nouveau à voir.
update public.items set status = 'ready' where id = pg_temp.v7('pending');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal', 'cal-b', 'cal-del'], 5, 8) $$,
  'item passé prêt : open 5, ready 8, cal de nouveau à voir');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('carol', 'carol1') $$,
  $$ values (array['bob-own', 'cal'], 4, 6) $$,
  'carol voit aussi la nouvelle case ouverte');

-- Les vues et réactions d'autrui ne sont pas lues : carol voit tout, bob
-- reste inchangé.
set local role service_role;
select lives_ok($$ select pg_temp.mark('carol', 'carol1', array['open', 'open2', 'pending', 'own-open']) $$,
  'carol voit toutes ses cases ouvertes');
reset role;
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('carol', 'carol1') $$,
  $$ values ('{}'::text[], 4, 6) $$,
  'carol : plus rien à voir');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal', 'cal-b', 'cal-del'], 5, 8) $$,
  'bob : inchangé par les vues de carol');
select results_eq($$ select * from pg_temp.status_as('alice', 'alice1') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'l''expéditrice n''apprend rien des vues de ses destinataires');

-- -----------------------------------------------------------------------------
-- 7. Calendrier supprimé logiquement
-- -----------------------------------------------------------------------------

update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-del');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal', 'cal-b'], 4, 7) $$,
  'calendrier supprimé : ignoré (del-item ne compte plus)');
select ok(pg_temp.unseen_matches('bob', 'bob1'), 'bob : unseen identique après suppression');

-- Calendrier supprimé qui portait la prochaine ouverture de kiri (passée à
-- Kiritimati) : plus aucun compte, plus de réveil.
select pg_temp.set_kiri_timezone('Pacific/Kiritimati', null, null);
select ok((select next_reveal between 1 and 1200 from pg_temp.status_as('kiri', 'kiri1')),
  'kiri à Kiritimati : réveil prévu pour tz-soon');
update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-t');
select results_eq($$ select * from pg_temp.status_as('kiri', 'kiri1') $$,
  $$ values ('{}'::text[], 0, 0, null::integer) $$,
  'cal-t supprimé : tz et tz-soon ignorées, aucun réveil');

-- -----------------------------------------------------------------------------
-- 8. Destinataire retiré
-- -----------------------------------------------------------------------------

delete from public.calendar_recipients
where calendar_id = pg_temp.v7('cal-b') and recipient_id = pg_temp.u('bob');
select results_eq($$ select unseen, open_count, ready_count from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal'], 3, 6) $$,
  'bob retiré de cal-b : other ne compte plus');
select ok(pg_temp.unseen_matches('bob', 'bob1'), 'bob : unseen identique après retrait');

select ok((select next_reveal between 1 and 1800 from pg_temp.status_as('bob', 'bob1')),
  'bob, avant son retrait de cal-soon : réveil prévu pour soon');
delete from public.calendar_recipients
where calendar_id = pg_temp.v7('cal-soon') and recipient_id = pg_temp.u('bob');
select results_eq($$ select * from pg_temp.status_as('bob', 'bob1') $$,
  $$ values (array['cal'], 3, 4, null::integer) $$,
  'bob retiré de cal-soon : soon et later ne comptent plus, plus de réveil');

-- -----------------------------------------------------------------------------
-- 9. Une seule ligne, toujours
-- -----------------------------------------------------------------------------

-- pg_temp.status_as l'a vérifié à chaque appel (`into strict`) ; contrôle
-- explicite, par comptage, pour chaque profil d'appelant.
create function pg_temp.row_count_as(p_name text, p_code text)
returns bigint
language plpgsql
as $$
declare
  v_count bigint;
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
    true
  );
  set local role authenticated;
  select count(*) into v_count from public.received_status();
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_count;
end;
$$;

select is(
  (select array_agg(pg_temp.row_count_as(n, c) order by n, c)
   from (values ('alice', 'alice1'), ('bob', 'bob1'), ('bob', 'bob2'), ('carol', 'carol1'), ('kiri', 'kiri1'),
                ('zed', 'zed1'), ('bob', 'inconnue')) as v (n, c)),
  array_fill(1::bigint, array[7]),
  'exactement une ligne pour chaque appelant (expéditrice, destinataires, non vérifié, sans relation, session inconnue)');

select * from finish();
rollback;
