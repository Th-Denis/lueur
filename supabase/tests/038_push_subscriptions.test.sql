-- =============================================================================
-- Tests des abonnements web push (pgTAP), migration
-- 20261203090000_push_subscriptions (étape 7b-2, ADR 0021, D2 à D4) :
--   1. structure : table private.push_subscriptions (colonnes, clé primaire,
--      domaine de l'adresse, clé étrangère en cascade, unicité de l'adresse,
--      index, aucun droit pour les rôles de l'API) ; fonctions SECURITY
--      DEFINER, search_path vide, VOLATILE, EXECUTE pour service_role
--      seulement ; type de retour de claim_due_notifications inchangé ;
--   2. matrice d'autorisation : anon et authenticated ne peuvent appeler
--      aucune des quatre fonctions ni lire la table (42501) ;
--   3. adresse (private.push_endpoint) : http hors bouclage, espace,
--      caractère de contrôle, caractère non ASCII, majuscules, hôte inconnu,
--      identifiants, suffixe trompeur, port, 2049 caractères (refusés,
--      23514) ; services connus, faux service local des e2e, 2048 caractères
--      (acceptés) ;
--   4. enregistrement : paramètres et adresse invalide (22023), session non
--      vérifiée ou d'un autre compte (42501), création, idempotence (aucune
--      date ne bouge), transfert d'une adresse à un autre compte ;
--   5. borne de 10 : le moins récemment utilisé est remplacé, un
--      réenregistrement ne remplace rien ;
--   6. suppression par le compte : paramètres (22023), session non vérifiée
--      (42501), adresse d'un autre compte intacte, adresse inconnue sans
--      erreur ;
--   7. adresse expirée (forget_push_endpoint) : quel que soit le compte, sans
--      erreur si inconnue ;
--   8. push_endpoints_for : paramètres (22023), adresses des seuls comptes
--      demandés, last_used_at posé sur elles seules ;
--   9. réservation push : avec abonnement → réservé, sans abonnement → rien,
--      une fois par jour, indépendante de l'option email (coupée sans
--      effet) ; destinataire sans abonnement notifié par email, destinataire
--      abonné non (email de secours depuis 20261209090000, ADR 0030, voir
--      043) ;
--  10. cascade : la suppression du compte efface ses abonnements.
--
-- Heure : now() est figée au début de la transaction ; les cases du jour sont
-- à minuit local dans un fuseau « midi » (comme 037), loin de toute bascule.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire) ; psub
-- (destinataire abonné), pnone (destinataire sans abonnement), poff
-- (destinataire abonné, email coupé) ; u1, u2 (enregistrement, transfert,
-- suppression), u3 (borne de 10, adresses expirées, cascade). Transaction
-- annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(79);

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

-- Vrai si p_value est une adresse acceptée par le domaine.
create function pg_temp.endpoint_ok(p_value text)
returns boolean
language plpgsql
as $$
begin
  perform p_value::private.push_endpoint;
  return true;
exception
  when check_violation then
    return false;
end;
$$;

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
from unnest(array['alice', 'psub', 'pnone', 'poff', 'u1', 'u2', 'u3']) as n;

-- Pseudo « p » + nom : 3 caractères au moins (public.pseudo).
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, pg_temp.noon_zone()
from unnest(array['alice', 'psub', 'pnone', 'poff', 'u1', 'u2', 'u3']) as n;

update public.profiles set notify_by_email = false where user_id = pg_temp.u('poff');

-- u1a, u2a, u3a : vérifiées ; u1b : non vérifiée.
select pg_temp.add_session('u1', 'u1a', true);
select pg_temp.add_session('u1', 'u1b', false);
select pg_temp.add_session('u2', 'u2a', true);
select pg_temp.add_session('u3', 'u3a', true);
select set_config('request.jwt.claims', '', true);

-- Calendrier d'alice : une case ouverte aujourd'hui (minuit du jour local)
-- pour psub, pnone et poff.
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from unnest(array['psub', 'pnone', 'poff']) as n,
     lateral (values ('alice', n), (n, 'alice')) as v (a, b);

insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('c-push'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7('c-push'), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from unnest(array['psub', 'pnone', 'poff']) as r;
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size)
values (pg_temp.v7('i-push'), pg_temp.v7('c-push'), pg_temp.u('alice'),
        date_trunc('day', now() at time zone pg_temp.noon_zone()), 'photo',
        pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
select pg_temp.v7('i-push'), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
from unnest(array['alice', 'psub', 'pnone', 'poff']) as n;
update public.items set status = 'ready' where id = pg_temp.v7('i-push');

-- Abonnements de psub et poff (pnone n'en a aucun).
insert into private.push_subscriptions (user_id, endpoint) values
  (pg_temp.u('psub'), pg_temp.e('psub')),
  (pg_temp.u('poff'), pg_temp.e('poff'));

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select columns_are('private', 'push_subscriptions', array['id', 'user_id', 'endpoint', 'created_at', 'last_used_at'],
  'private.push_subscriptions : compte, adresse, dates seulement (ni p256dh, ni auth, ni appareil)');
select col_is_pk('private', 'push_subscriptions', 'id', 'clé primaire id');
select col_type_is('private', 'push_subscriptions', 'endpoint', 'private.push_endpoint',
  'endpoint est du domaine private.push_endpoint');
select ok(
  (select bool_and(a.attnotnull) from pg_attribute as a
   where a.attrelid = 'private.push_subscriptions'::regclass
     and a.attname in ('id', 'user_id', 'endpoint', 'created_at')),
  'id, user_id, endpoint et created_at sont NOT NULL');
select col_is_null('private', 'push_subscriptions', 'last_used_at', 'last_used_at est nullable (aucun envoi)');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'push_subscriptions_user_id_fkey'
      and k.conrelid = 'private.push_subscriptions'::regclass
      and k.confrelid = 'public.profiles'::regclass
      and k.confdeltype = 'c'
  ),
  'push_subscriptions.user_id référence profiles en ON DELETE CASCADE');
select col_is_unique('private', 'push_subscriptions', array['endpoint'],
  'endpoint unique globalement (une adresse ne notifie qu''un compte)');
select is(
  (select pg_get_indexdef(i.indexrelid) from pg_index as i
   where i.indexrelid = 'private.push_subscriptions_user_id_idx'::regclass),
  'CREATE INDEX push_subscriptions_user_id_idx ON private.push_subscriptions USING btree (user_id)',
  'index sur user_id (cascade, plafond, réservation push)');
select ok(
  (select bool_and(not has_table_privilege(r, 'private.push_subscriptions', p))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) as p),
  'aucun rôle de l''API n''a de droit sur private.push_subscriptions');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'private.push_subscriptions'::regclass),
  'RLS activée sur private.push_subscriptions');

create temporary table new_functions (f regprocedure);
insert into new_functions values
  ('public.register_push_subscription(uuid, uuid, text)'),
  ('public.remove_push_subscription(uuid, uuid, text)'),
  ('public.forget_push_endpoint(text)'),
  ('public.push_endpoints_for(uuid[])');

select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
   from new_functions, unnest(array['anon', 'authenticated']) as r),
  'anon et authenticated n''ont EXECUTE sur aucune des quatre fonctions');
select ok(
  (select bool_and(has_function_privilege('service_role', f, 'execute')) from new_functions),
  'service_role a EXECUTE sur les quatre fonctions');
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v')
   from pg_proc as p
   where p.oid in (select f from new_functions)
      or p.oid = 'public.claim_due_notifications(public.notification_channel, integer)'::regprocedure),
  'les fonctions sont SECURITY DEFINER, search_path vide, VOLATILE (claim_due_notifications comprise)');
select is(
  pg_get_function_result('public.claim_due_notifications(public.notification_channel, integer)'::regprocedure),
  'TABLE(recipient_id uuid, email text)',
  'claim_due_notifications : type de retour de 7b-1 inchangé');
select is(
  pg_get_function_result('public.push_endpoints_for(uuid[])'::regprocedure),
  'TABLE(user_id uuid, endpoint text)',
  'push_endpoints_for renvoie (user_id, endpoint)');
select ok(
  has_function_privilege('service_role', 'public.claim_due_notifications(public.notification_channel, integer)', 'execute')
    and not has_function_privilege('authenticated', 'public.claim_due_notifications(public.notification_channel, integer)', 'execute')
    and not has_function_privilege('anon', 'public.claim_due_notifications(public.notification_channel, integer)', 'execute'),
  'claim_due_notifications remplacée : EXECUTE pour service_role seulement, comme en 7b-1');

-- -----------------------------------------------------------------------------
-- 2. Matrice d'autorisation
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('x')) $$,
  '42501', null, 'anon ne peut pas appeler register_push_subscription');
select throws_ok($$ select public.remove_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('x')) $$,
  '42501', null, 'anon ne peut pas appeler remove_push_subscription');
select throws_ok($$ select public.forget_push_endpoint(pg_temp.e('psub')) $$,
  '42501', null, 'anon ne peut pas appeler forget_push_endpoint');
select throws_ok($$ select * from public.push_endpoints_for(array[pg_temp.u('psub')]) $$,
  '42501', null, 'anon ne peut pas appeler push_endpoints_for');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('u1'), 'role', 'authenticated', 'session_id', pg_temp.s('u1a'))::text, true);
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('x')) $$,
  '42501', null, 'authenticated (appareil vérifié compris) ne peut pas appeler register_push_subscription');
select throws_ok($$ select public.remove_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('x')) $$,
  '42501', null, 'authenticated ne peut pas appeler remove_push_subscription');
select throws_ok($$ select public.forget_push_endpoint(pg_temp.e('psub')) $$,
  '42501', null, 'authenticated ne peut pas appeler forget_push_endpoint');
select throws_ok($$ select * from public.push_endpoints_for(array[pg_temp.u('psub')]) $$,
  '42501', null, 'authenticated ne peut pas appeler push_endpoints_for');
select throws_ok($$ select count(*) from private.push_subscriptions $$,
  '42501', null, 'authenticated ne lit pas private.push_subscriptions');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 3. Adresse (private.push_endpoint)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into private.push_subscriptions (user_id, endpoint) values (pg_temp.u('u3'), 'http://fcm.googleapis.com/fcm/send/a') $$,
  '23514', null, 'adresse en http (hors bouclage) refusée');
select throws_ok(
  $$ insert into private.push_subscriptions (user_id, endpoint) values (pg_temp.u('u3'), 'https://fcm.googleapis.com/fcm/send/a b') $$,
  '23514', null, 'adresse avec un espace refusée');
select throws_ok(
  $$ insert into private.push_subscriptions (user_id, endpoint) values (pg_temp.u('u3'), 'https://fcm.googleapis.com/fcm/send/a' || chr(10)) $$,
  '23514', null, 'adresse avec un caractère de contrôle (saut de ligne) refusée');
select throws_ok(
  $$ insert into private.push_subscriptions (user_id, endpoint) values (pg_temp.u('u3'), 'https://fcm.googleapis.com/' || repeat('a', 2049 - 27)) $$,
  '23514', null, 'adresse de 2049 caractères refusée');
select is(char_length('https://fcm.googleapis.com/'), 27, 'préfixe de 27 caractères (calcul des longueurs testées)');
select ok(pg_temp.endpoint_ok('https://fcm.googleapis.com/' || repeat('a', 2048 - 27)),
  'adresse de 2048 caractères acceptée');
select ok(
  not pg_temp.endpoint_ok('https://evil.test/fcm/send/a')
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com@evil.test/a')
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com.evil.test/a')
    and not pg_temp.endpoint_ok('https://evil.test/fcm.googleapis.com')
    and not pg_temp.endpoint_ok('https://push.apple.com/a')
    and not pg_temp.endpoint_ok('https://169.254.169.254/latest/meta-data'),
  'hôte inconnu, identifiants, suffixe ou chemin trompeurs, apex push.apple.com, adresse interne : refusés');
select ok(
  not pg_temp.endpoint_ok('https://FCM.googleapis.com/a')
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com:443/a')
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com/' || chr(233))
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com/a' || chr(8238))
    and not pg_temp.endpoint_ok('https://fcm.googleapis.com/a' || chr(8203))
    and not pg_temp.endpoint_ok(''),
  'majuscules, port, caractère non ASCII, bidi, invisible, chaîne vide : refusés');
select ok(
  not pg_temp.endpoint_ok('http://127.0.0.10/a')
    and not pg_temp.endpoint_ok('http://127.0.0.1.evil.test/a')
    and not pg_temp.endpoint_ok('http://localhost:9999/a')
    and not pg_temp.endpoint_ok('https://127.0.0.1/a'),
  'bouclage : seul http://127.0.0.1 exactement (ni 127.0.0.10, ni suffixe, ni localhost, ni https)');
select ok(
  pg_temp.endpoint_ok('https://fcm.googleapis.com/fcm/send/abc:APA91b-_x')
    and pg_temp.endpoint_ok('https://updates.push.services.mozilla.com/wpush/v2/gAAAAA')
    and pg_temp.endpoint_ok('https://web.push.apple.com/QGx2Zm9v')
    and pg_temp.endpoint_ok('https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%2Bb'),
  'services de push connus acceptés (Google, Mozilla, Apple, Microsoft)');
select ok(pg_temp.endpoint_ok('http://127.0.0.1:54399/push/e2e'),
  'faux service de push local des e2e accepté (http://127.0.0.1:<port>)');

-- -----------------------------------------------------------------------------
-- 4. Enregistrement
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.register_push_subscription(null, pg_temp.s('u1a'), pg_temp.e('u1')) $$,
  '22023', 'paramètres invalides', 'enregistrement : compte NULL → 22023');
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), null, pg_temp.e('u1')) $$,
  '22023', 'paramètres invalides', 'enregistrement : session NULL → 22023');
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), null) $$,
  '22023', 'paramètres invalides', 'enregistrement : adresse NULL → 22023');
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), 'https://evil.test/x') $$,
  '22023', 'paramètres invalides', 'enregistrement : adresse hors liste → 22023 neutre');
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1b'), pg_temp.e('u1')) $$,
  '42501', 'opération non autorisée', 'enregistrement : session non vérifiée → 42501');
select throws_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u2a'), pg_temp.e('u1')) $$,
  '42501', 'opération non autorisée', 'enregistrement : session d''un autre compte → 42501');
select lives_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('u1')) $$,
  'enregistrement : session vérifiée, adresse enregistrée');
reset role;

select is(
  (select count(*) from private.push_subscriptions where endpoint = pg_temp.e('u1')),
  1::bigint,
  'enregistrement : refus précédents sans effet, une seule ligne');
select ok(
  (select user_id = pg_temp.u('u1') and last_used_at is null and created_at = now()
   from private.push_subscriptions where endpoint = pg_temp.e('u1')),
  'enregistrement : ligne de u1, jamais utilisée, créée maintenant');

-- Dates vieillies pour voir qu'un réenregistrement ne les touche pas.
update private.push_subscriptions
set created_at = now() - interval '2 days', last_used_at = now() - interval '1 day'
where endpoint = pg_temp.e('u1');
create temporary table u1_before as
  select id, created_at, last_used_at from private.push_subscriptions where endpoint = pg_temp.e('u1');

set local role service_role;
select lives_ok($$ select public.register_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('u1')) $$,
  'réenregistrement de la même adresse par le même compte : sans erreur');
reset role;

select ok(
  (select s.id = b.id and s.created_at = b.created_at and s.last_used_at = b.last_used_at
     and (select count(*) from private.push_subscriptions where endpoint = pg_temp.e('u1')) = 1
   from private.push_subscriptions as s, u1_before as b
   where s.endpoint = pg_temp.e('u1')),
  'idempotence : même ligne, created_at et last_used_at inchangés');

-- Navigateur partagé : u2 se connecte sur le navigateur de u1.
set local role service_role;
select lives_ok($$ select public.register_push_subscription(pg_temp.u('u2'), pg_temp.s('u2a'), pg_temp.e('u1')) $$,
  'transfert : l''adresse de u1 enregistrée par u2, sans erreur');
reset role;

select ok(
  (select user_id = pg_temp.u('u2') and created_at = now() and last_used_at is null
   from private.push_subscriptions where endpoint = pg_temp.e('u1')),
  'transfert : l''adresse est à u2, created_at remis, last_used_at effacé');
select is(
  (select count(*) from private.push_subscriptions where user_id = pg_temp.u('u1')),
  0::bigint,
  'transfert : u1 n''est plus notifié sur ce navigateur');

-- -----------------------------------------------------------------------------
-- 5. Borne de 10 par compte
-- -----------------------------------------------------------------------------

-- u3 : dix abonnements créés il y a 1 à 10 h ; le plus ancien (n° 10) a servi
-- il y a une minute : le moins récemment utilisé est donc le n° 9.
insert into private.push_subscriptions (user_id, endpoint, created_at, last_used_at)
select pg_temp.u('u3'), pg_temp.e('u3-' || n), now() - make_interval(hours => n),
       case when n = 10 then now() - interval '1 minute' end
from generate_series(1, 10) as n;

set local role service_role;
select lives_ok($$ select public.register_push_subscription(pg_temp.u('u3'), pg_temp.s('u3a'), pg_temp.e('u3-11')) $$,
  'borne : onzième adresse acceptée');
reset role;

select is(
  (select count(*) from private.push_subscriptions where user_id = pg_temp.u('u3')),
  10::bigint,
  'borne : toujours 10 abonnements au plus');
select set_eq(
  $$ select endpoint::text from private.push_subscriptions where user_id = pg_temp.u('u3') $$,
  $$ select pg_temp.e('u3-' || n) from generate_series(1, 11) as n where n <> 9 $$,
  'borne : le moins récemment utilisé (n° 9) est remplacé ; le n° 10, utilisé récemment, reste');

set local role service_role;
select lives_ok($$ select public.register_push_subscription(pg_temp.u('u3'), pg_temp.s('u3a'), pg_temp.e('u3-1')) $$,
  'borne : réenregistrement d''une adresse déjà à ce compte, à 10');
reset role;

select set_eq(
  $$ select endpoint::text from private.push_subscriptions where user_id = pg_temp.u('u3') $$,
  $$ select pg_temp.e('u3-' || n) from generate_series(1, 11) as n where n <> 9 $$,
  'borne : un réenregistrement ne remplace rien');

-- -----------------------------------------------------------------------------
-- 6. Suppression par le compte
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.remove_push_subscription(null, pg_temp.s('u2a'), pg_temp.e('u1')) $$,
  '22023', 'paramètres invalides', 'suppression : compte NULL → 22023');
select throws_ok($$ select public.remove_push_subscription(pg_temp.u('u2'), pg_temp.s('u2a'), null) $$,
  '22023', 'paramètres invalides', 'suppression : adresse NULL → 22023');
select throws_ok($$ select public.remove_push_subscription(pg_temp.u('u1'), pg_temp.s('u1b'), pg_temp.e('u1')) $$,
  '42501', 'opération non autorisée', 'suppression : session non vérifiée → 42501');
select lives_ok($$ select public.remove_push_subscription(pg_temp.u('u1'), pg_temp.s('u1a'), pg_temp.e('u1')) $$,
  'suppression : u1 demande la suppression de l''adresse de u2, sans erreur');
reset role;

select is(
  (select user_id from private.push_subscriptions where endpoint = pg_temp.e('u1')),
  pg_temp.u('u2'),
  'suppression : l''abonnement d''un autre compte reste en place');

set local role service_role;
select lives_ok($$ select public.remove_push_subscription(pg_temp.u('u2'), pg_temp.s('u2a'), pg_temp.e('u1')) $$,
  'suppression : u2 supprime son abonnement');
select lives_ok($$ select public.remove_push_subscription(pg_temp.u('u2'), pg_temp.s('u2a'), pg_temp.e('inconnue')) $$,
  'suppression : adresse inconnue, sans erreur');
reset role;

select is(
  (select count(*) from private.push_subscriptions where endpoint = pg_temp.e('u1')),
  0::bigint,
  'suppression : l''abonnement de u2 est supprimé');

-- -----------------------------------------------------------------------------
-- 7. Adresse expirée (404 ou 410 du service de push)
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.forget_push_endpoint(null) $$,
  '22023', 'paramètres invalides', 'adresse expirée : NULL → 22023');
select lives_ok($$ select public.forget_push_endpoint(pg_temp.e('u3-1')) $$,
  'adresse expirée : oubliée, sans session (route interne)');
select lives_ok($$ select public.forget_push_endpoint(pg_temp.e('u3-1')) $$,
  'adresse expirée : déjà oubliée, sans erreur');
reset role;

select is(
  (select count(*) from private.push_subscriptions where user_id = pg_temp.u('u3')),
  9::bigint,
  'adresse expirée : seule cette adresse est supprimée (9 restent à u3)');

-- -----------------------------------------------------------------------------
-- 8. push_endpoints_for
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select * from public.push_endpoints_for(null) $$,
  '22023', 'paramètres invalides', 'adresses : tableau NULL → 22023');
select throws_ok(
  $$ select * from public.push_endpoints_for(array(select gen_random_uuid() from generate_series(1, 501))) $$,
  '22023', 'paramètres invalides', 'adresses : plus de 500 comptes → 22023');
select is((select count(*) from public.push_endpoints_for(array[]::uuid[])), 0::bigint,
  'adresses : tableau vide → aucune ligne');
create temporary table u3_endpoints as
  select * from public.push_endpoints_for(array[pg_temp.u('u3'), null, pg_temp.u('pnone')]);
reset role;

select set_eq(
  $$ select user_id, endpoint from u3_endpoints $$,
  $$ select pg_temp.u('u3'), pg_temp.e('u3-' || n) from generate_series(2, 11) as n where n <> 9 $$,
  'adresses : toutes celles de u3 (NULL ignoré, compte sans abonnement sans ligne)');
select is(
  (select count(*) from private.push_subscriptions where user_id = pg_temp.u('u3') and last_used_at = now()),
  9::bigint,
  'adresses : last_used_at posé sur chaque adresse renvoyée');
select ok(
  (select bool_and(last_used_at is null) from private.push_subscriptions where user_id <> pg_temp.u('u3')),
  'adresses : last_used_at des autres comptes inchangé');

-- -----------------------------------------------------------------------------
-- 9. Réservation push
-- -----------------------------------------------------------------------------

set local role service_role;
create temporary table push_first as select * from public.claim_due_notifications('push', 500);
create temporary table push_again as select * from public.claim_due_notifications('push', 500);
create temporary table email_first as select * from public.claim_due_notifications('email', 500);
reset role;

select set_eq(
  $$ select recipient_id from push_first $$,
  $$ select pg_temp.u(n) from unnest(array['psub', 'poff']) as n $$,
  'push : réservé pour les destinataires abonnés (email coupé sans effet), pas pour pnone sans abonnement');
select is((select count(*) from push_first where email is not null), 0::bigint, 'push : email NULL');
select is((select count(*) from push_again), 0::bigint, 'push : une seule réservation par jour local');
select set_eq(
  $$ select recipient_id from email_first $$,
  $$ select pg_temp.u(n) from unnest(array['pnone']) as n $$,
  'email de secours (ADR 0030, migration 20261209090000) : pnone sans abonnement notifié, psub abonné exclu, '
  'poff email coupé exclu');
select is(
  (select count(*) from private.notification_claims where channel = 'push'),
  2::bigint,
  'push : deux réservations, une par compte abonné');

-- -----------------------------------------------------------------------------
-- 10. Cascade à la suppression du compte
-- -----------------------------------------------------------------------------

delete from auth.users where id = pg_temp.u('u3');
select is(
  (select count(*) from private.push_subscriptions where user_id = pg_temp.u('u3')),
  0::bigint,
  'suppression du compte (auth.users, puis profiles) : ses abonnements sont effacés en cascade');

select * from finish();

rollback;
