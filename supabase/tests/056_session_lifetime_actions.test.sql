-- =============================================================================
-- Durée de vie des sessions, vue des actions serveur et de la maintenance
-- (migration 20261221100000, ADR 0050, ASVS 7.3.1 et 7.3.2 ; pgTAP).
--
-- Complète 055 (qui teste private.session_has_verified_device et la purge
-- directement) par les points d'entrée publics :
--   1. public.authorize_item_delivery (Edge Function de révélation, règle 3) :
--      destinataire depuis une session ouverte il y a 91 jours → 42501, sans
--      gel, sans comptage de téléchargement ni signal de refus ; la même
--      session ramenée à 89 jours obtient le chemin (témoin : seul l'âge de
--      la session change) ;
--   2. public.set_notification_preferences (autre action serveur qui passe
--      par private.session_has_verified_device) : session inactive depuis
--      31 jours → 42501, préférence inchangée ; inactive depuis 29 jours →
--      acceptée (témoin) ;
--   3. public.run_maintenance_purges lancé deux fois de suite (service_role,
--      même transaction : le verrou consultatif de transaction est
--      réentrant pour la même connexion) : le premier passage purge les deux
--      sessions expirées du fichier, le second renvoie expired_sessions = 0
--      et ne supprime aucune session de plus.
--
-- Comptes fictifs (md5('user:56-' || nom)) : alice (propriétaire,
-- Europe/Paris), kiri (destinataire, Pacific/Kiritimati). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(14);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

-- Sessions déjà expirables de la base locale (données d'e2e anciennes) :
-- purgées d'abord, pour que les nombres renvoyés par la maintenance ne
-- portent que sur ce fichier (lots de 1 000 ; annulé à la fin).
do $$
begin
  while private.purge_expired_sessions() > 0 loop
  end loop;
end;
$$;

create function pg_temp.u(p_name text)
returns uuid
language sql
immutable
as $$
  select md5('user:56-' || p_name)::uuid;
$$;
grant execute on function pg_temp.u(text) to service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:56-' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to service_role;

create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:56-' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to service_role;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;

-- Session liée à un appareil vérifié (même parcours que 036).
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

-- Âges d'une session (même forme que 055) : ouverture, dernière modification
-- et dernier renouvellement il y a p_*_ago ; refreshed_at écrit comme GoTrue
-- (heure UTC sans fuseau).
create function pg_temp.age_session(
  p_code text,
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
  where id = pg_temp.s(p_code);
$$;

-- Livraison demandée par p_name depuis la session p_code (service_role, comme
-- l'Edge Function).
create function pg_temp.deliver(p_name text, p_code text, p_item text)
returns text
language sql
as $$
  select public.authorize_item_delivery(pg_temp.u(p_name), pg_temp.s(p_code), pg_temp.v7(p_item), 'photo');
$$;
grant execute on function pg_temp.deliver(text, text, text) to service_role;

-- Préférence demandée par p_name depuis la session p_code (service_role).
create function pg_temp.set_email_pref(p_name text, p_code text, p_value boolean)
returns void
language sql
as $$
  select public.set_notification_preferences(pg_temp.u(p_name), pg_temp.s(p_code), p_value);
$$;
grant execute on function pg_temp.set_email_pref(text, text, boolean) to service_role;

-- Compteur item_download d'un compte (tentatives de la fenêtre).
create function pg_temp.download_attempts(p_name text)
returns integer
language sql
stable
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action::text = 'item_download' and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(pg_temp.u(p_name)))
  ), 0);
$$;

-- Refus de livraison comptés anonymement (toutes tranches).
create function pg_temp.refusal_signals()
returns bigint
language sql
stable
as $$
  select coalesce(sum(c.signal_count), 0)::bigint from private.security_signal_counts as c
  where c.signal = 'item_access_refused';
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '-56@example.test', now()
from unnest(array['alice', 'kiri']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice56', 'Europe/Paris'),
  (pg_temp.u('kiri'), 'kiri56', 'Pacific/Kiritimati');
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('kiri')),
  (pg_temp.u('kiri'), pg_temp.u('alice'));

select pg_temp.add_session('alice', 'alice1');
select pg_temp.add_session('kiri', 'kiri1');

-- Un calendrier d'alice pour kiri, un item prêt dont la date est passée
-- (ouvert pour kiri : seul l'âge de la session décide).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
values (pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.u('kiri'), pg_temp.b(3, 304), pg_temp.b(4, 64));
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size)
values (pg_temp.v7('past'), pg_temp.v7('cal'), pg_temp.u('alice'), '2020-12-01 00:00:00', 'photo',
        pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
select pg_temp.v7('past'), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
from unnest(array['alice', 'kiri']) as n;
update public.items set status = 'ready' where id = pg_temp.v7('past');

-- -----------------------------------------------------------------------------
-- 1. public.authorize_item_delivery : session de 91 jours
-- -----------------------------------------------------------------------------

-- Session de kiri ouverte il y a 91 jours, renouvelée il y a une heure
-- (active : seule la durée maximale la condamne).
select pg_temp.age_session('kiri1', '91 days', '1 hour', '1 hour');
create temporary table before_refusal as
  select pg_temp.download_attempts('kiri') as attempts, pg_temp.refusal_signals() as signals;

set local role service_role;
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past') $$,
  '42501', 'opération non autorisée',
  'authorize_item_delivery : session ouverte il y a 91 jours, pourtant active → 42501');
reset role;

select is((select first_delivered_at from public.items where id = pg_temp.v7('past')), null::timestamptz,
  'refus pour session échue : aucun gel posé sur l''item');
select results_eq(
  $$ select pg_temp.download_attempts('kiri'), pg_temp.refusal_signals() $$,
  $$ select attempts, signals from before_refusal $$,
  'refus pour session échue : ni téléchargement compté, ni signal de refus (session contrôlée d''abord)');

-- Témoin : la même session, ramenée à 89 jours, obtient le fichier.
select pg_temp.age_session('kiri1', '89 days', '1 hour', '1 hour');
set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'past'),
  pg_temp.v7('cal')::text || '/' || pg_temp.v7('past')::text || '/1/photo',
  'témoin : la même session ouverte il y a 89 jours obtient le chemin du fichier');
reset role;

-- -----------------------------------------------------------------------------
-- 2. public.set_notification_preferences : session inactive depuis 31 jours
-- -----------------------------------------------------------------------------

-- Ouverte il y a 60 jours (loin des 90), dernier renouvellement il y a 31 jours.
select pg_temp.age_session('alice1', '60 days', '31 days', '31 days');
select is((select notify_by_email from public.profiles where user_id = pg_temp.u('alice')), true,
  'prémisse : alice reçoit l''email du jour (valeur par défaut)');

set local role service_role;
select throws_ok($$ select pg_temp.set_email_pref('alice', 'alice1', false) $$,
  '42501', 'opération non autorisée',
  'set_notification_preferences : session inactive depuis 31 jours → 42501');
reset role;
select is((select notify_by_email from public.profiles where user_id = pg_temp.u('alice')), true,
  'refus pour inactivité : préférence inchangée');

-- Témoin : renouvelée il y a 29 jours, la même session est acceptée.
select pg_temp.age_session('alice1', '60 days', '29 days', '29 days');
set local role service_role;
select lives_ok($$ select pg_temp.set_email_pref('alice', 'alice1', false) $$,
  'témoin : session renouvelée il y a 29 jours acceptée');
reset role;
select is((select notify_by_email from public.profiles where user_id = pg_temp.u('alice')), false,
  'témoin : préférence enregistrée');

-- -----------------------------------------------------------------------------
-- 3. public.run_maintenance_purges deux fois de suite
-- -----------------------------------------------------------------------------

-- Deux sessions expirées (kiri1 : durée maximale ; alice1 : inactivité), et
-- une session saine d'alice qui doit survivre aux deux passages.
select pg_temp.age_session('kiri1', '91 days', '1 hour', '1 hour');
select pg_temp.age_session('alice1', '60 days', '31 days', '31 days');
insert into auth.sessions (id, user_id, created_at, updated_at)
values (pg_temp.s('alice2'), pg_temp.u('alice'), now() - interval '1 day', now() - interval '1 hour');

set local role service_role;
create temporary table first_run as select * from public.run_maintenance_purges();
create temporary table second_run as select * from public.run_maintenance_purges();
reset role;

select is((select count(*) from first_run), 1::bigint,
  'premier passage : une ligne de compteurs (verrou obtenu)');
select is((select expired_sessions from first_run), 2::bigint,
  'premier passage : les deux sessions expirées du fichier sont purgées');
select is((select count(*) from second_run), 1::bigint,
  'second passage dans la même transaction : verrou réentrant, une ligne de compteurs');
select is((select expired_sessions from second_run), 0::bigint,
  'second passage : expired_sessions = 0, rien de plus à purger');
select set_eq(
  $$ select id from auth.sessions where user_id in (pg_temp.u('alice'), pg_temp.u('kiri')) $$,
  $$ values (pg_temp.s('alice2')) $$,
  'après les deux passages : seule la session saine d''alice reste');

select * from finish();

rollback;
