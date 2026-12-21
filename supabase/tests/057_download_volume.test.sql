-- =============================================================================
-- Tests du quota de volume des livraisons (pgTAP), migration
-- 20261221203045_download_volume_quota (lot C ASVS 2.4.1 et 15.2.2,
-- ADR 0051) :
--   1. structure et droits : table private.download_volume_buckets (RLS sans
--      politique, aucun droit pour anon, authenticated ni service_role, clé
--      primaire naturelle, clé étrangère ON DELETE CASCADE, contraintes),
--      constante de 1 Gio, volatilités, fonctions internes sans EXECUTE, types
--      de retour de read_security_signals et run_maintenance_purges,
--      catégorie egress ; ordre des contrôles dans authorize_item_delivery
--      (catalogue) ;
--   2. matrice d'autorisation : anon, authenticated et service_role ne lisent
--      ni n'écrivent la table ; service_role n'appelle pas
--      consume_download_volume ;
--   3. comptage : photo et miniature comptées selon le rôle, expéditeur
--      compris ; refus d'accès (case fermée, item inconnu, autre compte) sans
--      aucun octet ;
--   4. quota atteint pile (permis), puis tout appel refusé en 23514 avant le
--      contrôle d'accès (item inconnu, case fermée : aucun oracle), sans
--      consommer le compteur de fichiers ; autre compte intact ;
--   5. quota dépassé par le fichier demandé : photo refusée (23514, aucun
--      octet, aucun gel, aucun événement), miniature plus petite permise ;
--   6. fenêtre glissante : tranche de 25 h ignorée, tranche commençant au
--      début de la fenêtre (24 h) et de 23 h comptées ;
--   7. quota de fichiers item_download toujours appliqué (23514, aucun
--      octet) ;
--   8. signaux : delivered_bytes_24h et max_account_delivered_bytes_24h
--      (fenêtre de 24 h, tranche de 25 h exclue), sans identifiant ;
--   9. purge par run_maintenance_purges (colonne download_volume_buckets),
--      cascade à la suppression du compte, validation de
--      consume_download_volume ;
--  10. catégorie d'alerte egress réservable, 4 catégories au plus.
--
-- Concurrence : pgTAP s'exécute dans une seule session (voir 022) ; deux
-- livraisons simultanées ne peuvent pas être jouées ici. Le test vérifie que
-- consume_download_volume prend le verrou consultatif propre au compte
-- (pg_locks) avant la lecture du volume (catalogue).
--
-- Heure : now() est figée au début de la transaction ; les tranches sont
-- nommées par leur âge en heures entières (date_bin d'une heure), à une heure
-- au moins de chaque borne, sauf la borne exacte de la fenêtre (24 h).
--
-- Robustesse : la base de test peut contenir des tranches écrites par des
-- e2e. Le total des signaux est comparé à une photographie prise au début.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire), kiri, lena et
-- noor (destinataires), zed (sans relation), tmp (sans profil, cascade).
-- Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(68);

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

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;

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

-- Item direct (propriétaire de la base, triggers actifs), prêt : photo de
-- 1 000 octets, miniature de 100, clés de tous les membres.
create function pg_temp.add_item(p_item text, p_reveal timestamp)
returns void
language plpgsql
as $$
begin
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7('cal'), pg_temp.u('alice'), p_reveal, 'photo',
          pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select pg_temp.v7(p_item), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
  from unnest(array['alice', 'kiri', 'lena', 'noor']) as n;
  update public.items set status = 'ready' where id = pg_temp.v7(p_item);
end;
$$;

-- Livraison demandée par p_name depuis sa session (service_role, comme
-- l'Edge Function).
create function pg_temp.deliver(p_name text, p_item text, p_part text)
returns text
language sql
as $$
  select public.authorize_item_delivery(pg_temp.u(p_name), pg_temp.s(p_name || '1'), pg_temp.v7(p_item), p_part);
$$;
grant execute on function pg_temp.deliver(text, text, text) to service_role;

-- Volume de la fenêtre d'un compte (lu par le propriétaire de la base).
create function pg_temp.volume(p_name text)
returns bigint
language sql
stable
as $$
  select private.download_volume_used(pg_temp.u(p_name));
$$;

-- Quota (constante unique).
create function pg_temp.q()
returns bigint
language sql
immutable
as $$
  select private.download_volume_quota();
$$;

-- Tranche de p_bytes octets pour p_name, commencée il y a p_hours heures.
create function pg_temp.add_bucket(p_name text, p_hours integer, p_bytes bigint)
returns void
language sql
as $$
  insert into private.download_volume_buckets (user_id, bucket_start, byte_count)
  values (pg_temp.u(p_name),
          private.download_volume_bucket_start(now() - make_interval(hours => p_hours)),
          p_bytes);
$$;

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

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'kiri', 'lena', 'noor', 'zed', 'tmp']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris'
from unnest(array['alice', 'kiri', 'lena', 'noor', 'zed']) as n;
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'kiri'), ('kiri', 'alice'), ('alice', 'lena'), ('lena', 'alice'),
             ('alice', 'noor'), ('noor', 'alice')) as v (a, b);

select pg_temp.add_session(n, n || '1') from unnest(array['alice', 'kiri', 'lena', 'noor', 'zed']) as n;
select set_config('request.jwt.claims', '', true);

insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.u(n), pg_temp.b(3, 304), pg_temp.b(4, 64)
from unnest(array['kiri', 'lena', 'noor']) as n;

-- past, past2 : ouvertes ; future : fermée.
select pg_temp.add_item('past', '2020-12-01 00:00:00');
select pg_temp.add_item('past2', '2020-12-02 00:00:00');
select pg_temp.add_item('future', '2100-12-01 00:00:00');

-- Photographie des signaux avant toute écriture de ce fichier.
create temporary table base_signals as select * from public.read_security_signals();

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'private.download_volume_buckets'::regclass),
  'RLS activée sur download_volume_buckets');
select is_empty(
  $$ select 1 from pg_policies where schemaname = 'private' and tablename = 'download_volume_buckets' $$,
  'download_volume_buckets : aucune politique (accès par fonctions seulement)');
select ok(
  (select bool_and(not has_table_privilege(r, 'private.download_volume_buckets', p))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) as p),
  'aucun droit sur download_volume_buckets pour anon, authenticated et service_role');
select col_is_pk('private', 'download_volume_buckets', array['user_id', 'bucket_start'],
  'download_volume_buckets : clé primaire naturelle (user_id, bucket_start)');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'download_volume_buckets_user_id_fkey'
      and k.conrelid = 'private.download_volume_buckets'::regclass
      and k.confrelid = 'auth.users'::regclass
      and k.confdeltype = 'c'
  ),
  'download_volume_buckets.user_id → auth.users, ON DELETE CASCADE');
select throws_ok(
  $$ insert into private.download_volume_buckets (user_id, bucket_start, byte_count)
     values (md5('user:zed')::uuid, private.download_volume_bucket_start(now()), 0) $$,
  '23514', null, 'une tranche de 0 octet est refusée');
select throws_ok(
  $$ insert into private.download_volume_buckets (user_id, bucket_start, byte_count)
     values (md5('user:zed')::uuid, private.download_volume_bucket_start(now()) + interval '1 minute', 10) $$,
  '23514', null, 'une tranche non alignée sur l''heure est refusée');
select is(private.download_volume_quota(), 1073741824::bigint, 'quota de volume : 1 Gio (1 073 741 824 octets)');
select is(private.download_volume_window_start(),
  date_bin('1 hour', now(), timestamptz '2000-01-01 00:00:00+00') - interval '24 hours',
  'fenêtre : début de la tranche horaire en cours moins 24 heures');

select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['private.download_volume_quota()',
                     'private.download_volume_bucket_start(timestamp with time zone)',
                     'private.download_volume_window_start()',
                     'private.download_volume_used(uuid)',
                     'private.consume_download_volume(uuid, bigint)',
                     'private.purge_download_volume_buckets()']) as f),
  'fonctions du quota de volume : aucun EXECUTE pour les rôles de l''API');
select results_eq(
  $$ select p.proname::text collate "default", p.provolatile::text collate "default", p.prosecdef, p.proconfig @> array['search_path=""']
     from pg_proc as p
     where p.pronamespace = 'private'::regnamespace
       and p.proname in ('download_volume_quota', 'download_volume_bucket_start', 'download_volume_window_start',
                         'download_volume_used', 'consume_download_volume', 'purge_download_volume_buckets')
     order by p.proname $$,
  $$ values ('consume_download_volume', 'v', false, true),
            ('download_volume_bucket_start', 'i', false, true),
            ('download_volume_quota', 'i', false, true),
            ('download_volume_used', 's', false, true),
            ('download_volume_window_start', 's', false, true),
            ('purge_download_volume_buckets', 'v', false, true) $$,
  'volatilités (IMMUTABLE, STABLE, VOLATILE), SECURITY INVOKER, search_path vide');
select function_privs_are('public', 'authorize_item_delivery', array['uuid', 'uuid', 'uuid', 'text'], 'service_role',
  array['EXECUTE'], 'service_role garde EXECUTE sur authorize_item_delivery');
select ok(
  not has_function_privilege('authenticated', 'public.authorize_item_delivery(uuid, uuid, uuid, text)', 'execute')
    and not has_function_privilege('anon', 'public.authorize_item_delivery(uuid, uuid, uuid, text)', 'execute'),
  'anon et authenticated n''ont toujours pas EXECUTE sur authorize_item_delivery');
select is(
  pg_get_function_result('public.read_security_signals()'::regprocedure),
  'TABLE(sign_in_failed_count integer, sign_in_throttled_count integer, sign_in_locked_count integer, '
  'download_heavy_count integer, download_locked_count integer, access_refused_count integer, '
  'delivered_bytes_24h bigint, max_account_delivered_bytes_24h bigint)',
  'read_security_signals : deux bigint en dernier (volume total et plus gros compte), aucun identifiant');
select is(
  pg_get_function_result('public.run_maintenance_purges()'::regprocedure),
  'TABLE(audit_events bigint, auth_attempts bigint, released_pseudos bigint, contact_invitations bigint, '
  'contact_invitation_cooldowns bigint, calendars bigint, pending_items bigint, security_signal_counts bigint, '
  'device_transfers bigint, expired_sessions bigint, download_volume_buckets bigint)',
  'run_maintenance_purges : colonne download_volume_buckets en dernier');
select is(
  enum_range(null::private.security_alert_category)::text[], array['sign_in', 'downloads', 'access_refused', 'egress'],
  'private.security_alert_category : egress ajoutée en dernier');

-- Ordre dans authorize_item_delivery : compteur de fichiers, pré-contrôle du
-- volume, contrôle d'accès ; ajout du volume après la lecture verrouillée et
-- avant la pose du gel.
select ok(
  (select strpos(d, 'consume_account_attempt') < strpos(d, 'download_volume_used')
          and strpos(d, 'download_volume_used') < strpos(d, 'can_access_item')
          and strpos(d, 'for no key update') < strpos(d, 'consume_download_volume')
          and strpos(d, 'consume_download_volume') < strpos(d, 'set first_delivered_at')
          and regexp_count(d, 'return null;') = 2
   from pg_get_functiondef('public.authorize_item_delivery(uuid, uuid, uuid, text)'::regprocedure) as d),
  'authorize_item_delivery : pré-contrôle du volume avant l''accès, ajout après le verrou et avant le gel');
select ok(
  (select strpos(d, 'pg_advisory_xact_lock') > 0
          and strpos(d, 'pg_advisory_xact_lock') < strpos(d, 'download_volume_used')
          and d ~ 'on conflict on constraint download_volume_buckets_pkey'
   from pg_get_functiondef('private.consume_download_volume(uuid, bigint)'::regprocedure) as d),
  'consume_download_volume : verrou consultatif avant la lecture, ajout atomique (on conflict)');

-- -----------------------------------------------------------------------------
-- 2. Matrice d'autorisation
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok('select * from private.download_volume_buckets', '42501', null,
  'anon ne lit pas download_volume_buckets');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('kiri'), 'role', 'authenticated', 'session_id', pg_temp.s('kiri1'))::text,
  true);
select throws_ok('select * from private.download_volume_buckets', '42501', null,
  'authenticated ne lit pas download_volume_buckets');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok('select * from private.download_volume_buckets', '42501', null,
  'service_role ne lit pas download_volume_buckets');
select throws_ok(
  $$ delete from private.download_volume_buckets $$,
  '42501', null, 'service_role n''efface pas download_volume_buckets (pas de remise à zéro du quota)');
select throws_ok(
  $$ select private.consume_download_volume(md5('user:kiri')::uuid, 1) $$,
  '42501', null, 'service_role ne peut pas appeler consume_download_volume');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Comptage selon le rôle, refus sans octet
-- -----------------------------------------------------------------------------

set local role service_role;
select isnt(pg_temp.deliver('kiri', 'past', 'photo'), null, 'kiri, photo d''une case ouverte : livrée');
reset role;
select is(pg_temp.volume('kiri'), 1000::bigint, 'photo : sa taille (photo_size, 1 000) est comptée');

set local role service_role;
select isnt(pg_temp.deliver('kiri', 'past', 'thumbnail'), null, 'kiri, miniature : livrée');
reset role;
select is(pg_temp.volume('kiri'), 1100::bigint, 'miniature : sa taille (thumbnail_size, 100) est comptée');

set local role service_role;
select is(pg_temp.deliver('kiri', 'future', 'photo'), null, 'kiri, case fermée : NULL');
select is(pg_temp.deliver('kiri', 'unknown', 'photo'), null, 'kiri, item inconnu : NULL');
select is(pg_temp.deliver('zed', 'past', 'photo'), null, 'zed (autre compte), case ouverte : NULL');
reset role;
select results_eq(
  $$ select pg_temp.volume('kiri'), pg_temp.volume('zed'),
            (select count(*) from private.download_volume_buckets where user_id = pg_temp.u('zed')) $$,
  $$ values (1100::bigint, 0::bigint, 0::bigint) $$,
  'refus d''accès : aucun octet compté (kiri inchangé, zed sans aucune tranche)');

set local role service_role;
select isnt(pg_temp.deliver('alice', 'future', 'photo'), null, 'alice (expéditrice), aperçu d''une case fermée : livré');
reset role;
select is(pg_temp.volume('alice'), 1000::bigint, 'l''aperçu de l''expéditrice est compté (octets sortis du stockage)');

select is(
  (select count(*) from private.download_volume_buckets
   where user_id = pg_temp.u('kiri') and bucket_start = private.download_volume_bucket_start(now())),
  1::bigint, 'deux livraisons dans la même heure : une seule tranche (ajout par on conflict)');

-- -----------------------------------------------------------------------------
-- 4. Quota atteint pile, puis épuisé
-- -----------------------------------------------------------------------------

-- kiri à 1 100 octets : tranche de 2 h portant le volume à quota − 1 000.
select pg_temp.add_bucket('kiri', 2, pg_temp.q() - 2100);
select is(pg_temp.volume('kiri'), pg_temp.q() - 1000, 'kiri à quota − 1 000 octets');

set local role service_role;
select is(pg_temp.deliver('kiri', 'past', 'photo'),
  pg_temp.v7('cal')::text || '/' || pg_temp.v7('past')::text || '/1/photo',
  'photo de 1 000 octets atteignant le quota pile : livrée');
reset role;
select is(pg_temp.volume('kiri'), pg_temp.q(), 'kiri au quota exactement');

create temporary table kiri_attempts as select pg_temp.download_attempts('kiri') as n;

set local role service_role;
select throws_ok($$ select pg_temp.deliver('kiri', 'past', 'thumbnail') $$,
  '23514', 'trop de téléchargements', 'quota atteint : même une miniature est refusée (23514)');
select throws_ok($$ select pg_temp.deliver('kiri', 'unknown', 'photo') $$,
  '23514', 'trop de téléchargements', 'quota atteint : 23514 aussi pour un item inconnu (aucun oracle)');
select throws_ok($$ select pg_temp.deliver('kiri', 'future', 'photo') $$,
  '23514', 'trop de téléchargements', 'quota atteint : 23514 aussi pour une case fermée (aucun oracle)');
reset role;
select results_eq(
  $$ select pg_temp.volume('kiri'), pg_temp.download_attempts('kiri') - (select n from kiri_attempts) $$,
  $$ values (pg_temp.q(), 0) $$,
  'refus de volume : aucun octet ajouté, compteur de fichiers non consommé (transaction annulée)');

set local role service_role;
select isnt(pg_temp.deliver('lena', 'past', 'photo'), null, 'lena (autre compte) : livrée malgré le quota de kiri');
reset role;
select is(pg_temp.volume('lena'), 1000::bigint, 'le quota est par compte : lena compte ses seuls octets');

-- -----------------------------------------------------------------------------
-- 5. Quota dépassé par le fichier demandé
-- -----------------------------------------------------------------------------

-- lena à quota − 999 : une photo (1 000) dépasserait d'un octet, une
-- miniature (100) passe. past2 n'a encore été livrée à personne.
select pg_temp.add_bucket('lena', 3, pg_temp.q() - 1999);
select is(pg_temp.volume('lena'), pg_temp.q() - 999, 'lena à quota − 999 octets');

set local role service_role;
select throws_ok($$ select pg_temp.deliver('lena', 'past2', 'photo') $$,
  '23514', 'trop de téléchargements', 'photo dépassant le quota d''un octet : 23514');
reset role;
select results_eq(
  $$ select pg_temp.volume('lena'),
            (select first_delivered_at is null from public.items where id = pg_temp.v7('past2')),
            (select count(*) from audit.audit_log
             where action::text = 'item_first_delivered' and target_id = pg_temp.v7('past2')) $$,
  $$ values (pg_temp.q() - 999, true, 0::bigint) $$,
  'refus de volume : aucun octet, aucun gel posé, aucun événement item_first_delivered');

set local role service_role;
select isnt(pg_temp.deliver('lena', 'past2', 'thumbnail'), null, 'miniature (100 octets) sous le quota : livrée');
reset role;
select results_eq(
  $$ select pg_temp.volume('lena'),
            (select first_delivered_at is not null from public.items where id = pg_temp.v7('past2')) $$,
  $$ values (pg_temp.q() - 899, true) $$,
  'miniature comptée (quota − 899) ; la livraison accordée pose le gel');

-- -----------------------------------------------------------------------------
-- 6. Fenêtre glissante
-- -----------------------------------------------------------------------------

-- noor : tranche de 25 h pleine (hors fenêtre), 7 octets au début exact de la
-- fenêtre (24 h), 5 000 octets il y a 23 h.
select pg_temp.add_bucket('noor', 25, pg_temp.q());
select pg_temp.add_bucket('noor', 24, 7);
select pg_temp.add_bucket('noor', 23, 5000);
select is(pg_temp.volume('noor'), 5007::bigint,
  'fenêtre : tranche de 25 h ignorée ; tranches de 24 h (début de la fenêtre) et de 23 h comptées');

set local role service_role;
select isnt(pg_temp.deliver('noor', 'past', 'photo'), null,
  'noor : livrée (le quota plein d''il y a 25 h ne compte plus)');
reset role;
select is(pg_temp.volume('noor'), 6007::bigint, 'noor : 1 000 octets ajoutés');

-- -----------------------------------------------------------------------------
-- 7. Quota de fichiers toujours appliqué
-- -----------------------------------------------------------------------------

update private.auth_attempts
set locked_until = now() + interval '1 hour'
where action::text = 'item_download' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('noor')));

set local role service_role;
select throws_ok($$ select pg_temp.deliver('noor', 'past', 'thumbnail') $$,
  '23514', 'trop de téléchargements', 'compteur de fichiers verrouillé, volume disponible : 23514');
reset role;
select is(pg_temp.volume('noor'), 6007::bigint, 'compteur de fichiers verrouillé : aucun octet ajouté');

-- -----------------------------------------------------------------------------
-- 8. Signaux de sortie
-- -----------------------------------------------------------------------------

set local role service_role;
create temporary table signals_1 as select * from public.read_security_signals();
reset role;

-- Octets ajoutés dans la fenêtre par ce fichier : kiri (quota), lena
-- (quota − 899), alice (1 000), noor (6 007 ; la tranche de 25 h exclue).
select is(
  (select n.delivered_bytes_24h - b.delivered_bytes_24h from signals_1 as n, base_signals as b),
  2 * pg_temp.q() + 6108,
  'delivered_bytes_24h : total de la fenêtre de 24 h, tranche de 25 h exclue');
select is(
  (select n.max_account_delivered_bytes_24h from signals_1 as n), pg_temp.q(),
  'max_account_delivered_bytes_24h : plus gros volume d''un seul compte sur 24 h (kiri, au quota)');
select is(
  (select count(*) from signals_1), 1::bigint, 'read_security_signals : toujours exactement une ligne');

-- -----------------------------------------------------------------------------
-- 9. Purge, cascade, validation
-- -----------------------------------------------------------------------------

create temporary table expected_purge as
  select count(*) as n from private.download_volume_buckets
  where bucket_start < private.download_volume_window_start();

set local role service_role;
create temporary table purge_run as select * from public.run_maintenance_purges();
reset role;

select is(
  (select p.download_volume_buckets from purge_run as p), (select n from expected_purge),
  'run_maintenance_purges renvoie le nombre de tranches sorties de la fenêtre');
select ok((select n from expected_purge) >= 1, 'au moins la tranche de 25 h de noor était à purger');
select results_eq(
  $$ select (select count(*) from private.download_volume_buckets
             where bucket_start < private.download_volume_window_start()),
            pg_temp.volume('noor') $$,
  $$ values (0::bigint, 6007::bigint) $$,
  'purge : tranches hors fenêtre supprimées ; tranches de 24 h, 23 h et en cours conservées');

select pg_temp.add_bucket('tmp', 1, 42);
delete from auth.users where id = pg_temp.u('tmp');
select is(
  (select count(*) from private.download_volume_buckets where user_id = pg_temp.u('tmp')), 0::bigint,
  'suppression du compte : ses tranches disparaissent (cascade)');

select throws_ok($$ select private.consume_download_volume(null, 10) $$, '22023', null,
  'consume_download_volume : compte NULL → 22023');
select throws_ok($$ select private.consume_download_volume(md5('user:zed')::uuid, 0) $$, '22023', null,
  'consume_download_volume : 0 octet → 22023');
select throws_ok($$ select private.consume_download_volume(md5('user:zed')::uuid, null) $$, '22023', null,
  'consume_download_volume : taille NULL → 22023');

-- Verrou consultatif propre au compte (concurrence), lu dans pg_locks après
-- un appel direct (propriétaire de la base).
select ok(private.consume_download_volume(pg_temp.u('zed'), 10), 'appel direct sous le quota : true');
select ok(
  exists (
    select 1 from pg_locks as l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ExclusiveLock'
      and l.objsubid = 1
      and ((l.classid::bigint << 32) | l.objid::bigint)
          = hashtextextended('lueur.download_volume:' || pg_temp.u('zed')::text, 0)
  ),
  'consume_download_volume prend le verrou consultatif de transaction du compte');

-- -----------------------------------------------------------------------------
-- 10. Catégorie d'alerte egress
-- -----------------------------------------------------------------------------

delete from private.security_alert_state;

set local role service_role;
select results_eq(
  $$ select * from public.claim_security_alerts(array['egress', 'sign_in', 'downloads', 'access_refused']) $$,
  $$ values ('access_refused'), ('downloads'), ('egress'), ('sign_in') $$,
  'egress réservable ; quatre catégories acceptées, triées par nom');
select is_empty(
  $$ select * from public.claim_security_alerts(array['egress']) $$,
  'egress : pas de seconde alerte dans les 6 h');
select throws_ok(
  $$ select * from public.claim_security_alerts(array['egress', 'sign_in', 'downloads', 'access_refused', 'egress']) $$,
  '22023', null, 'claim_security_alerts(plus de 4 éléments) : 22023');
reset role;

select * from finish();

rollback;
