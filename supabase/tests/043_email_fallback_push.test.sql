-- =============================================================================
-- Tests de l'email de secours (pgTAP), ADR 0030, migration
-- 20261209090000_email_fallback_push : l'email du jour de révélation ne part
-- plus pour un compte qui a au moins un abonnement web push.
--   1. structure : public.claim_due_notifications toujours SECURITY DEFINER,
--      search_path vide, VOLATILE, même type de retour ; EXECUTE pour
--      service_role seulement (anon et authenticated refusés, 42501) ;
--      commentaires de la fonction et de l'index push_subscriptions_user_id_idx
--      à jour ;
--   2. premier passage du planificateur (email PUIS push, comme la route
--      /api/internal/notifications/dispatch) :
--        (a) sans abonnement → réservé sur email, avec son adresse ;
--        (b) avec un abonnement → rien sur email, réservé sur push ;
--      règles existantes de l'email inchangées : option coupée ou adresse
--      non confirmée, sans abonnement → pas d'email ; option coupée avec
--      abonnement → push quand même ;
--   3. abonnement mort oublié (404/410, public.forget_push_endpoint) :
--        (c) au passage suivant, l'email est réservé, le même jour local ;
--      au plus une réservation par jour et par canal (aucun doublon) ;
--   4. abonnement pris APRÈS l'email du jour : push réservé aussi (réservation
--      par canal), l'email déjà parti n'est pas rejoué.
--
-- Heure : now() est figée au début de la transaction ; la case du jour est à
-- minuit local dans un fuseau « midi » (comme 037 et 038), loin de toute
-- bascule de jour.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire) ; fnone
-- (destinataire sans abonnement), fsub (destinataire abonné), fdead
-- (destinataire abonné dont l'abonnement meurt), foff (option email coupée,
-- sans abonnement), fsoff (option email coupée, abonné), funconf (adresse non
-- confirmée, sans abonnement). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(24);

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

create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;

-- Adresse FCM fictive n° p_code.
create function pg_temp.e(p_code text)
returns text
language sql
immutable
as $$
  select 'https://fcm.googleapis.com/fcm/send/' || p_code;
$$;
grant execute on function pg_temp.e(text) to anon, authenticated, service_role;

-- Fuseau Etc/GMT±n où il est entre 12 h et 13 h à now() (comme 037).
create function pg_temp.noon_zone()
returns text
language sql
stable
as $$
  select case
    when n = 0 then 'Etc/GMT'
    when n > 0 then 'Etc/GMT-' || n
    else 'Etc/GMT+' || (-n)
  end
  from (select 12 - extract(hour from now() at time zone 'UTC')::integer as n) as x;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', case when n <> 'funconf' then now() end
from unnest(array['alice', 'fnone', 'fsub', 'fdead', 'foff', 'fsoff', 'funconf']) as n;

-- Pseudo « p » + nom : 3 caractères au moins (public.pseudo).
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, pg_temp.noon_zone()
from unnest(array['alice', 'fnone', 'fsub', 'fdead', 'foff', 'fsoff', 'funconf']) as n;

update public.profiles set notify_by_email = false where user_id in (pg_temp.u('foff'), pg_temp.u('fsoff'));

-- Calendrier d'alice : une case ouverte aujourd'hui (minuit du jour local)
-- pour chaque destinataire.
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from unnest(array['fnone', 'fsub', 'fdead', 'foff', 'fsoff', 'funconf']) as n,
     lateral (values ('alice', n), (n, 'alice')) as v (a, b);

insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('c-fb'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7('c-fb'), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from unnest(array['fnone', 'fsub', 'fdead', 'foff', 'fsoff', 'funconf']) as r;
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size)
values (pg_temp.v7('i-fb'), pg_temp.v7('c-fb'), pg_temp.u('alice'),
        date_trunc('day', now() at time zone pg_temp.noon_zone()), 'photo',
        pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
select pg_temp.v7('i-fb'), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
from unnest(array['alice', 'fnone', 'fsub', 'fdead', 'foff', 'fsoff', 'funconf']) as n;
update public.items set status = 'ready' where id = pg_temp.v7('i-fb');

-- Abonnements : fsub (deux appareils), fdead (un seul, qui mourra), fsoff.
insert into private.push_subscriptions (user_id, endpoint) values
  (pg_temp.u('fsub'), pg_temp.e('fsub-1')),
  (pg_temp.u('fsub'), pg_temp.e('fsub-2')),
  (pg_temp.u('fdead'), pg_temp.e('fdead')),
  (pg_temp.u('fsoff'), pg_temp.e('fsoff'));

-- -----------------------------------------------------------------------------
-- 1. Structure et droits (inchangés par CREATE OR REPLACE)
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur claim_due_notifications');
select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur claim_due_notifications');
select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur claim_due_notifications');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p
   where p.oid = 'public.claim_due_notifications(public.notification_channel, integer)'::regprocedure),
  'claim_due_notifications : toujours SECURITY DEFINER, search_path vide, VOLATILE');
select is(
  pg_get_function_result('public.claim_due_notifications(public.notification_channel, integer)'::regprocedure),
  'TABLE(recipient_id uuid, email text)',
  'claim_due_notifications : type de retour inchangé');
select ok(
  obj_description('public.claim_due_notifications(public.notification_channel, integer)'::regprocedure, 'pg_proc')
    like '%AUCUN abonnement web push%',
  'commentaire de la fonction : décrit la règle de l''email de secours');
select ok(
  obj_description('private.push_subscriptions_user_id_idx'::regclass, 'pg_class') like '%email de secours%',
  'commentaire de l''index push_subscriptions_user_id_idx : sert aussi le canal email');

set local role anon;
select throws_ok($$ select * from public.claim_due_notifications('email', 10) $$,
  '42501', null, 'anon ne peut pas appeler claim_due_notifications');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('fnone'), 'role', 'authenticated')::text, true);
select throws_ok($$ select * from public.claim_due_notifications('email', 10) $$,
  '42501', null, 'authenticated ne peut pas appeler claim_due_notifications');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 2. Premier passage : email, puis push (ordre de la route)
-- -----------------------------------------------------------------------------

set local role service_role;
create temporary table email_1 as select * from public.claim_due_notifications('email', 500);
create temporary table push_1 as select * from public.claim_due_notifications('push', 500);
reset role;

select set_eq(
  $$ select recipient_id, email from email_1 $$,
  $$ values (pg_temp.u('fnone'), 'fnone@example.test') $$,
  '(a) email : seul fnone (sans abonnement, option active, adresse confirmée), avec son adresse');
select ok(pg_temp.u('fsub') not in (select recipient_id from email_1),
  '(b) email : fsub, abonné, ne reçoit pas l''email');
select ok(pg_temp.u('fdead') not in (select recipient_id from email_1),
  '(b) email : fdead, abonné, ne reçoit pas l''email');
select ok(pg_temp.u('foff') not in (select recipient_id from email_1),
  'règle inchangée : option email coupée, sans abonnement → pas d''email');
select ok(pg_temp.u('funconf') not in (select recipient_id from email_1),
  'règle inchangée : adresse non confirmée, sans abonnement → pas d''email');
select set_eq(
  $$ select recipient_id from push_1 $$,
  $$ select pg_temp.u(n) from unnest(array['fsub', 'fdead', 'fsoff']) as n $$,
  '(b) push : réservé pour les abonnés (fsub, fdead, et fsoff malgré l''option email coupée)');
select is(
  (select count(*) from private.notification_claims
   where channel = 'email' and recipient_id in (pg_temp.u('fsub'), pg_temp.u('fdead'), pg_temp.u('fsoff'))),
  0::bigint,
  '(b) aucune réservation email pour un compte abonné');

-- -----------------------------------------------------------------------------
-- 3. Abonnement mort oublié (404/410), passage suivant
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select public.forget_push_endpoint(pg_temp.e('fdead')) $$,
  'le planificateur oublie l''abonnement mort de fdead (réponse 410)');
-- Un des deux appareils de fsub meurt aussi : il lui en reste un.
select lives_ok($$ select public.forget_push_endpoint(pg_temp.e('fsub-1')) $$,
  'un des deux abonnements de fsub est oublié');
create temporary table email_2 as select * from public.claim_due_notifications('email', 500);
create temporary table push_2 as select * from public.claim_due_notifications('push', 500);
reset role;

select set_eq(
  $$ select recipient_id, email from email_2 $$,
  $$ values (pg_temp.u('fdead'), 'fdead@example.test') $$,
  '(c) passage suivant : fdead, sans abonnement désormais, reçoit l''email ; fsub, encore abonné, non ; '
  'fnone, déjà réservé, pas de doublon');
select is(
  (select local_date from private.notification_claims where recipient_id = pg_temp.u('fdead') and channel = 'email'),
  (now() at time zone pg_temp.noon_zone())::date,
  '(c) l''email de fdead est réservé sur le même jour local que son push');
select is((select count(*) from push_2), 0::bigint,
  'passage suivant : aucun push en double (une réservation par jour et par canal)');

-- -----------------------------------------------------------------------------
-- 4. Abonnement pris après l'email du jour
-- -----------------------------------------------------------------------------

insert into private.push_subscriptions (user_id, endpoint) values (pg_temp.u('fnone'), pg_temp.e('fnone'));

set local role service_role;
create temporary table email_3 as select * from public.claim_due_notifications('email', 500);
create temporary table push_3 as select * from public.claim_due_notifications('push', 500);
reset role;

select is((select count(*) from email_3), 0::bigint,
  'troisième passage : aucun email (chacun au plus une fois par jour)');
select set_eq(
  $$ select recipient_id from push_3 $$,
  $$ values (pg_temp.u('fnone')) $$,
  'fnone, abonné après l''email du jour, reçoit aussi le push (réservation par canal)');
select is(
  (select count(*) from private.notification_claims where channel = 'email'),
  2::bigint,
  'au total, deux emails seulement (fnone et fdead), aucun pour un compte abonné au moment du passage');

select * from finish();

rollback;
