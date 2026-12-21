-- =============================================================================
-- Tests des signaux de sécurité et des alertes d'exploitation (pgTAP),
-- migration 20261217090000_security_signals (étape 8c-1, ADR 0040) :
--   1. structure et droits : tables private.security_signal_counts et
--      private.security_alert_state (RLS, aucun droit pour anon,
--      authenticated ni service_role, contraintes), enums, fonctions
--      publiques read_security_signals et claim_security_alerts (SECURITY
--      DEFINER, search_path vide, STABLE / VOLATILE, EXECUTE pour
--      service_role seulement), fonctions internes sans EXECUTE, types de
--      retour (dont la nouvelle colonne de run_maintenance_purges) ;
--   2. matrice d'autorisation : anon et authenticated refusés (42501) pour
--      les deux fonctions et les deux tables ; service_role exécute les
--      fonctions mais ne lit ni n'écrit les tables ;
--   3. read_security_signals : exactement une ligne ; chaque compteur
--      (échecs et blocages de connexion du journal, verrous sign_in,
--      comptes proches du plafond de téléchargements, verrous
--      item_download, refus de livraison), avec ses cas exclus (plus d'1 h,
--      autre action, verrou échu, sous le seuil, IP, tranches de plus
--      d'1 h) ;
--   4. authorize_item_delivery : refus comptés (avant la date, autre
--      compte, item inconnu) dans la tranche de 5 minutes en cours ;
--      livraisons accordées (destinataire, expéditeur avant la date) et
--      exceptions (42501, 22023) non comptées ; compteur item_download
--      toujours consommé ; les deux `return null` précédés du comptage
--      (catalogue) ;
--   5. purge : tranches de plus de 7 jours supprimées par
--      run_maintenance_purges (colonne security_signal_counts), tranche de
--      6 jours conservée ;
--   6. claim_security_alerts : première réservation renvoyée (triée),
--      seconde dans les 6 h vide, après 6 h de nouveau renvoyée (5 h 59 :
--      non), doublons absorbés, validation (22023).
--
-- Concurrence (claim) : pgTAP s'exécute dans une seule session (voir 022) ;
-- deux réservations simultanées ne peuvent pas être jouées ici. L'atomicité
-- repose sur `insert ... on conflict do update ... where` (lu dans le
-- catalogue).
--
-- Robustesse : la base de test peut contenir des lignes écrites par d'autres
-- tests ou par des e2e (journal, compteurs). Les compteurs de
-- read_security_signals sont donc comparés à une photographie prise au
-- début (écarts), jamais à des valeurs absolues.
--
-- Heure : now() est figée au début de la transaction ; les âges sont à
-- 10 minutes au moins de chaque seuil (1 h, 7 jours), sauf les bornes
-- exactes de claim (6 h pile : renvoyée).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire), kiri
-- (destinataire), zed (sans relation). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(67);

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

-- Empreinte de sujet de 32 octets propre à ce fichier.
create function pg_temp.h(p_code text)
returns bytea
language sql
immutable
as $$
  select sha256(convert_to('052:' || p_code, 'UTF8'));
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

-- Item direct (propriétaire de la base, triggers actifs), prêt, avec les clés
-- d'alice et de kiri.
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
  from unnest(array['alice', 'kiri']) as n;
  update public.items set status = 'ready' where id = pg_temp.v7(p_item);
end;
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

-- Refus de livraison comptés dans la tranche de 5 minutes en cours (lu par le
-- propriétaire de la base : service_role n'a pas accès à la table).
create function pg_temp.refused_now()
returns integer
language sql
stable
as $$
  select coalesce((
    select s.signal_count from private.security_signal_counts as s
    where s.signal = 'item_access_refused'
      and s.bucket_start = date_bin('5 minutes', now(), timestamptz '2000-01-01 00:00:00+00')
  ), 0);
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
from unnest(array['alice', 'kiri', 'zed']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice', 'Europe/Paris'),
  (pg_temp.u('kiri'), 'kiri', 'Europe/Paris'),
  (pg_temp.u('zed'), 'zed', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('kiri')),
  (pg_temp.u('kiri'), pg_temp.u('alice'));

-- kiri1 : vérifié ; kiri2 : non vérifié.
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('kiri', 'kiri1', true);
select pg_temp.add_session('kiri', 'kiri2', false);
select pg_temp.add_session('zed', 'zed1', true);
select set_config('request.jwt.claims', '', true);

-- Calendrier d'alice, destinataire kiri : past (ouverte), future (fermée).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
values (pg_temp.v7('cal'), pg_temp.u('alice'), pg_temp.u('kiri'), pg_temp.b(3, 304), pg_temp.b(4, 64));
select pg_temp.add_item('past', '2020-12-01 00:00:00');
select pg_temp.add_item('future', '2100-12-01 00:00:00');

-- Photographie des signaux avant toute écriture de ce fichier.
create temporary table base_signals as select * from public.read_security_signals();

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select ok(
  (select bool_and(c.relrowsecurity)
   from pg_class as c
   where c.oid in ('private.security_signal_counts'::regclass, 'private.security_alert_state'::regclass)),
  'RLS activée sur security_signal_counts et security_alert_state');
select ok(
  (select bool_and(not has_table_privilege(r, t, p))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['private.security_signal_counts', 'private.security_alert_state']) as t,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) as p),
  'aucun droit sur les deux tables pour anon, authenticated et service_role');
select is(
  enum_range(null::private.security_signal)::text[], array['item_access_refused'],
  'private.security_signal : item_access_refused seulement');
select is(
  enum_range(null::private.security_alert_category)::text[], array['sign_in', 'downloads', 'access_refused', 'egress'],
  'private.security_alert_category : sign_in, downloads, access_refused (egress ajoutée par la migration '
  '20261221203045, ADR 0051)');
select col_is_pk('private', 'security_signal_counts', array['signal', 'bucket_start'],
  'security_signal_counts : clé primaire naturelle (signal, bucket_start)');
select col_is_pk('private', 'security_alert_state', array['category'],
  'security_alert_state : clé primaire naturelle (category)');

select throws_ok(
  $$ insert into private.security_signal_counts (signal, bucket_start, signal_count)
     values ('item_access_refused', timestamptz '2026-01-01 00:01:00+00', 1) $$,
  '23514', null, 'une tranche non alignée sur 5 minutes est refusée');
select throws_ok(
  $$ insert into private.security_signal_counts (signal, bucket_start, signal_count)
     values ('item_access_refused', timestamptz '2026-01-01 00:05:00+00', -1) $$,
  '23514', null, 'un compteur négatif est refusé');
select throws_ok(
  $$ insert into private.security_alert_state (category, last_sent_at, created_at)
     values ('sign_in', now() - interval '1 hour', now()) $$,
  '23514', null, 'last_sent_at antérieur à created_at est refusé');

select function_privs_are('public', 'read_security_signals', array[]::text[], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur read_security_signals');
select function_privs_are('public', 'read_security_signals', array[]::text[], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur read_security_signals');
select function_privs_are('public', 'read_security_signals', array[]::text[], 'service_role', array['EXECUTE'],
  'service_role a EXECUTE sur read_security_signals');
select function_privs_are('public', 'claim_security_alerts', array['text[]'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur claim_security_alerts');
select function_privs_are('public', 'claim_security_alerts', array['text[]'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur claim_security_alerts');
select function_privs_are('public', 'claim_security_alerts', array['text[]'], 'service_role', array['EXECUTE'],
  'service_role a EXECUTE sur claim_security_alerts');
select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['private.count_security_signal(private.security_signal)',
                     'private.purge_security_signal_counts()']) as f),
  'count_security_signal et purge_security_signal_counts : aucun EXECUTE pour les rôles de l''API');

select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'public.read_security_signals()'::regprocedure),
  'read_security_signals : SECURITY DEFINER, search_path vide, STABLE');
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v')
   from pg_proc as p
   where p.oid in ('public.claim_security_alerts(text[])'::regprocedure,
                   'private.count_security_signal(private.security_signal)'::regprocedure,
                   'private.purge_security_signal_counts()'::regprocedure,
                   'public.run_maintenance_purges()'::regprocedure)),
  'claim_security_alerts, count_security_signal, purge_security_signal_counts et run_maintenance_purges : '
  'SECURITY DEFINER, search_path vide, VOLATILE');
select is(
  pg_get_function_result('public.read_security_signals()'::regprocedure),
  'TABLE(sign_in_failed_count integer, sign_in_throttled_count integer, sign_in_locked_count integer, '
  'download_heavy_count integer, download_locked_count integer, access_refused_count integer, '
  'delivered_bytes_24h bigint, max_account_delivered_bytes_24h bigint)',
  'read_security_signals renvoie six entiers nommés (puis deux bigint de volume, ADR 0051, migration '
  '20261221203045)');
select is(
  pg_get_function_result('public.claim_security_alerts(text[])'::regprocedure), 'SETOF text',
  'claim_security_alerts renvoie un ensemble de textes');
select is(
  pg_get_function_result('public.run_maintenance_purges()'::regprocedure),
  'TABLE(audit_events bigint, auth_attempts bigint, released_pseudos bigint, contact_invitations bigint, '
  'contact_invitation_cooldowns bigint, calendars bigint, pending_items bigint, security_signal_counts bigint, '
  'device_transfers bigint, expired_sessions bigint, download_volume_buckets bigint)',
  'run_maintenance_purges : colonne security_signal_counts ajoutée après pending_items (puis device_transfers, '
  'ADR 0047, migration 20261218090000, expired_sessions, ADR 0050, migration 20261221100000, et '
  'download_volume_buckets, ADR 0051, en dernier depuis la migration 20261221203045)');
select ok(
  pg_get_functiondef('public.claim_security_alerts(text[])'::regprocedure)
    ~ 'on conflict on constraint security_alert_state_pkey\s+do update set last_sent_at = excluded\.last_sent_at\s+where s\.last_sent_at <= now\(\) - interval ''6 hours''',
  'claim_security_alerts : réservation atomique (insert ... on conflict do update ... where, 6 heures)');

-- -----------------------------------------------------------------------------
-- 2. Matrice d'autorisation (appels réels)
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok('select * from public.read_security_signals()', '42501', null,
  'anon ne peut pas appeler read_security_signals');
select throws_ok($$ select * from public.claim_security_alerts(array['sign_in']) $$, '42501', null,
  'anon ne peut pas appeler claim_security_alerts');
select throws_ok('select * from private.security_signal_counts', '42501', null,
  'anon ne lit pas security_signal_counts');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('kiri'), 'role', 'authenticated', 'session_id', pg_temp.s('kiri1'))::text,
  true);
select throws_ok('select * from public.read_security_signals()', '42501', null,
  'authenticated ne peut pas appeler read_security_signals');
select throws_ok($$ select * from public.claim_security_alerts(array['sign_in']) $$, '42501', null,
  'authenticated ne peut pas appeler claim_security_alerts');
select throws_ok('select * from private.security_signal_counts', '42501', null,
  'authenticated ne lit pas security_signal_counts');
select throws_ok('select * from private.security_alert_state', '42501', null,
  'authenticated ne lit pas security_alert_state');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok('select * from private.security_signal_counts', '42501', null,
  'service_role ne lit pas security_signal_counts');
select throws_ok('select * from private.security_alert_state', '42501', null,
  'service_role ne lit pas security_alert_state');
select throws_ok(
  $$ insert into private.security_signal_counts (signal, bucket_start, signal_count)
     values ('item_access_refused', date_bin('5 minutes', now(), timestamptz '2000-01-01 00:00:00+00'), 1000) $$,
  '42501', null, 'service_role ne gonfle pas security_signal_counts');
select throws_ok($$ select private.count_security_signal('item_access_refused') $$, '42501', null,
  'service_role ne peut pas appeler count_security_signal');
select is((select count(*) from public.read_security_signals()), 1::bigint,
  'read_security_signals renvoie exactement une ligne');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Compteurs de read_security_signals
-- -----------------------------------------------------------------------------

-- Journal : 3 échecs et 2 blocages récents ; un succès (autre action) ; un
-- échec et un blocage datés de 2 h (trigger de date suspendu le temps de
-- l'écriture, propriétaire de la base).
select private.record_audit_event('sign_in_failed', null, null) from generate_series(1, 3);
select private.record_audit_event('sign_in_throttled', null, null) from generate_series(1, 2);
select private.record_audit_event('sign_in_succeeded', pg_temp.u('kiri'), null);
alter table audit.audit_log disable trigger set_created_at;
insert into audit.audit_log (action, created_at) values
  ('sign_in_failed', now() - interval '2 hours'),
  ('sign_in_throttled', now() - interval '2 hours');
alter table audit.audit_log enable trigger set_created_at;

-- Compteurs de tentatives.
insert into private.auth_attempts (action, subject_kind, subject_hash, attempt_count, locked_until, last_attempt_at)
values
  -- sign_in verrouillés maintenant : identifiant et IP (comptés).
  ('sign_in', 'identifier', pg_temp.h('si-id-locked'), 0, now() + interval '10 minutes', now()),
  ('sign_in', 'ip', pg_temp.h('si-ip-locked'), 0, now() + interval '10 minutes', now()),
  -- sign_in au verrou échu, mfa_verify verrouillé (non comptés).
  ('sign_in', 'identifier', pg_temp.h('si-expired'), 3, now() - interval '10 minutes', now()),
  ('mfa_verify', 'identifier', pg_temp.h('mfa-locked'), 0, now() + interval '10 minutes', now()),
  -- item_download par compte : 1 000 récents (compté), 999 récents, 1 500
  -- datés de 2 h (non comptés) ; par IP 2 500 récents (non compté : compte
  -- seulement).
  ('item_download', 'identifier', pg_temp.h('dl-heavy'), 1000, null, now() - interval '10 minutes'),
  ('item_download', 'identifier', pg_temp.h('dl-light'), 999, null, now() - interval '10 minutes'),
  ('item_download', 'identifier', pg_temp.h('dl-old'), 1500, null, now() - interval '2 hours'),
  ('item_download', 'ip', pg_temp.h('dl-ip-heavy'), 2500, null, now() - interval '10 minutes'),
  -- item_download verrouillés maintenant : compte et IP (comptés) ; verrou
  -- échu (non compté).
  ('item_download', 'identifier', pg_temp.h('dl-id-locked'), 0, now() + interval '20 hours', now()),
  ('item_download', 'ip', pg_temp.h('dl-ip-locked'), 0, now() + interval '20 hours', now()),
  ('item_download', 'identifier', pg_temp.h('dl-expired'), 0, now() - interval '10 minutes', now());

-- Tranches de refus : 4 dans la tranche commencée il y a 30 minutes (comptés)
-- ; 50 dans celle d'il y a 2 h, 7 il y a 8 jours, 9 il y a 6 jours (non
-- comptés).
insert into private.security_signal_counts (signal, bucket_start, signal_count) values
  ('item_access_refused', date_bin('5 minutes', now() - interval '30 minutes', timestamptz '2000-01-01 00:00:00+00'), 4),
  ('item_access_refused', date_bin('5 minutes', now() - interval '2 hours', timestamptz '2000-01-01 00:00:00+00'), 50),
  ('item_access_refused', date_bin('5 minutes', now() - interval '8 days', timestamptz '2000-01-01 00:00:00+00'), 7),
  ('item_access_refused', date_bin('5 minutes', now() - interval '6 days', timestamptz '2000-01-01 00:00:00+00'), 9);

set local role service_role;
create temporary table signals_1 as select * from public.read_security_signals();
reset role;

select results_eq(
  $$ select n.sign_in_failed_count - b.sign_in_failed_count,
            n.sign_in_throttled_count - b.sign_in_throttled_count
     from signals_1 as n, base_signals as b $$,
  $$ values (3, 2) $$,
  'journal : 3 échecs et 2 blocages de moins d''1 h comptés (2 h, succès : exclus)');
select is(
  (select n.sign_in_locked_count - b.sign_in_locked_count from signals_1 as n, base_signals as b), 2,
  'sign_in_locked_count : compteurs sign_in verrouillés maintenant, identifiant et IP (verrou échu, mfa_verify : exclus)');
select is(
  (select n.download_heavy_count - b.download_heavy_count from signals_1 as n, base_signals as b), 1,
  'download_heavy_count : compte à 1 000 actif depuis moins d''1 h (999, inactif depuis 2 h, IP : exclus)');
select is(
  (select n.download_locked_count - b.download_locked_count from signals_1 as n, base_signals as b), 2,
  'download_locked_count : compteurs item_download verrouillés maintenant, compte et IP (verrou échu : exclu)');
select is(
  (select n.access_refused_count - b.access_refused_count from signals_1 as n, base_signals as b), 4,
  'access_refused_count : tranches de moins d''1 h seulement (2 h, 6 et 8 jours : exclues)');

-- -----------------------------------------------------------------------------
-- 4. Refus de livraison comptés par authorize_item_delivery
-- -----------------------------------------------------------------------------

create temporary table before_deliveries as
  select pg_temp.refused_now() as refused, pg_temp.download_attempts('kiri') as kiri_downloads,
         pg_temp.download_attempts('zed') as zed_downloads, pg_temp.download_attempts('alice') as alice_downloads;

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'future'), null, 'kiri, case pas encore ouverte : NULL');
reset role;
select is(pg_temp.refused_now() - (select refused from before_deliveries), 1,
  'refus avant la date : compté dans la tranche de 5 minutes en cours');

set local role service_role;
select is(pg_temp.deliver('zed', 'zed1', 'past'), null, 'zed (autre compte), case ouverte : NULL');
reset role;
select is(pg_temp.refused_now() - (select refused from before_deliveries), 2,
  'refus d''un autre compte : compté');

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'unknown'), null, 'kiri, item inconnu : NULL');
reset role;
select is(pg_temp.refused_now() - (select refused from before_deliveries), 3,
  'refus d''un item inconnu : compté');

set local role service_role;
select isnt(pg_temp.deliver('kiri', 'kiri1', 'past'), null, 'kiri, case ouverte : livrée');
select isnt(pg_temp.deliver('alice', 'alice1', 'future'), null, 'alice (expéditrice), case fermée : livrée (aperçu)');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri2', 'future') $$, '42501', null,
  'session sans appareil vérifié : 42501');
select throws_ok(
  $$ select public.authorize_item_delivery(pg_temp.u('kiri'), pg_temp.s('kiri1'), pg_temp.v7('future'), 'video') $$,
  '22023', null, 'rôle de fichier inconnu : 22023');
reset role;
select is(pg_temp.refused_now() - (select refused from before_deliveries), 3,
  'livraisons accordées et exceptions (42501, 22023) : rien de compté');

select results_eq(
  $$ select pg_temp.download_attempts('kiri') - b.kiri_downloads,
            pg_temp.download_attempts('zed') - b.zed_downloads,
            pg_temp.download_attempts('alice') - b.alice_downloads
     from before_deliveries as b $$,
  $$ values (3, 1, 1) $$,
  'compteur item_download toujours consommé : refus et livraisons (kiri 3, zed 1, alice 1), exceptions non');

select ok(
  (select regexp_count(d, 'perform private\.count_security_signal\(''item_access_refused''\);\s+return null;') = 2
          and regexp_count(d, 'return null;') = 2
   from pg_get_functiondef('public.authorize_item_delivery(uuid, uuid, uuid, text)'::regprocedure) as d),
  'authorize_item_delivery : chacun des deux refus d''accès (avant et sous verrou) est compté juste avant return null');

-- -----------------------------------------------------------------------------
-- 5. Purge des tranches de plus de 7 jours
-- -----------------------------------------------------------------------------

create temporary table expected_purge as
  select count(*) as n from private.security_signal_counts where bucket_start < now() - interval '7 days';

set local role service_role;
create temporary table purge_run as select * from public.run_maintenance_purges();
reset role;

select is(
  (select p.security_signal_counts from purge_run as p), (select n from expected_purge),
  'run_maintenance_purges renvoie le nombre de tranches de plus de 7 jours supprimées');
select results_eq(
  $$ select (select count(*) from private.security_signal_counts where bucket_start < now() - interval '7 days'),
            (select count(*) from private.security_signal_counts
             where bucket_start = date_bin('5 minutes', now() - interval '6 days', timestamptz '2000-01-01 00:00:00+00')),
            (select count(*) from private.security_signal_counts
             where bucket_start = date_bin('5 minutes', now(), timestamptz '2000-01-01 00:00:00+00')) $$,
  $$ values (0::bigint, 1::bigint, 1::bigint) $$,
  'purge : tranche de 8 jours supprimée ; tranches de 6 jours et en cours conservées');

-- -----------------------------------------------------------------------------
-- 6. Réservation des alertes : claim_security_alerts
-- -----------------------------------------------------------------------------

-- État vide au départ (transaction annulée à la fin).
delete from private.security_alert_state;

set local role service_role;
select results_eq(
  $$ select * from public.claim_security_alerts(array['sign_in', 'access_refused', 'downloads']) $$,
  $$ values ('access_refused'), ('downloads'), ('sign_in') $$,
  'première réservation : les trois catégories renvoyées, triées par nom');
select is_empty(
  $$ select * from public.claim_security_alerts(array['sign_in', 'downloads', 'access_refused']) $$,
  'seconde réservation dans les 6 h : aucune catégorie renvoyée');
reset role;

select is(
  (select count(*) from private.security_alert_state where last_sent_at = now()), 3::bigint,
  'les trois catégories sont réservées à now()');

-- 6 h pile pour sign_in et access_refused, 5 h 59 pour downloads. Le trigger
-- set_updated_at fige created_at : suspendu le temps de l'écriture
-- (propriétaire de la base), sinon la contrainte last_sent_at >= created_at
-- refuserait la date reculée.
alter table private.security_alert_state disable trigger set_updated_at;
update private.security_alert_state
set created_at = now() - interval '6 hours', last_sent_at = now() - interval '6 hours'
where category in ('sign_in', 'access_refused');
update private.security_alert_state
set created_at = now() - interval '5 hours 59 minutes', last_sent_at = now() - interval '5 hours 59 minutes'
where category = 'downloads';
alter table private.security_alert_state enable trigger set_updated_at;

set local role service_role;
select results_eq(
  $$ select * from public.claim_security_alerts(array['sign_in', 'access_refused', 'sign_in']) $$,
  $$ values ('access_refused'), ('sign_in') $$,
  'après 6 h pile : sign_in et access_refused de nouveau renvoyées, une fois chacune (doublon absorbé)');
select is_empty(
  $$ select * from public.claim_security_alerts(array['downloads']) $$,
  'après 5 h 59 : downloads pas encore renvoyée');
reset role;

select results_eq(
  $$ select category::text, last_sent_at = now() from private.security_alert_state order by category::text $$,
  $$ values ('access_refused', true), ('downloads', false), ('sign_in', true) $$,
  'last_sent_at reposé à now() pour les seules catégories renvoyées');

set local role service_role;
select throws_ok($$ select * from public.claim_security_alerts(null) $$, '22023', null,
  'claim_security_alerts(NULL) : 22023');
select throws_ok($$ select * from public.claim_security_alerts('{}'::text[]) $$, '22023', null,
  'claim_security_alerts(tableau vide) : 22023');
select throws_ok(
  $$ select * from public.claim_security_alerts(array['sign_in', 'downloads', 'access_refused', 'egress', 'sign_in']) $$,
  '22023', null, 'claim_security_alerts(plus de 4 éléments, ADR 0051) : 22023');
select throws_ok($$ select * from public.claim_security_alerts(array['sign_in', 'unknown']) $$, '22023', null,
  'claim_security_alerts(catégorie inconnue) : 22023');
select throws_ok($$ select * from public.claim_security_alerts(array['SIGN_IN']) $$, '22023', null,
  'claim_security_alerts(casse différente) : 22023');
select throws_ok($$ select * from public.claim_security_alerts(array['sign_in', null]) $$, '22023', null,
  'claim_security_alerts(élément NULL) : 22023');
select throws_ok($$ select * from public.claim_security_alerts(array[array['sign_in'], array['downloads']]) $$,
  '22023', null, 'claim_security_alerts(tableau à deux dimensions) : 22023');
reset role;

select * from finish();

rollback;
