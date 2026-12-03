-- =============================================================================
-- Tests de la livraison des fichiers chiffrés et du gel définitif (pgTAP),
-- migration 20261201090000_item_delivery (étape 6, ADR 0018, D1, D2 et D6) :
--   1. structure : colonne items.first_delivered_at (type, NULL, contraintes),
--      illisible par les clients (droits par colonne), aucune écriture pour
--      les rôles de l'API ; public.authorize_item_delivery SECURITY DEFINER,
--      search_path vide, VOLATILE, EXECUTE pour service_role seulement ;
--      valeurs d'enum, règles item_download (2000 et 3000 par 24 h, verrou de
--      24 h), liste fermée des enveloppes ; trigger set_updated_at conditionnel ;
--   2. matrice d'autorisation : anon et authenticated refusés (42501) ;
--      service_role ne peut pas forger item_first_delivered par
--      record_auth_event (22023) ;
--   3. paramètres (22023) ; session sans appareil vérifié, révoquée, expirée,
--      d'un autre compte, inconnue (42501) ;
--   4. expéditeur : avant et après la date, photo et miniature, aucun gel ni
--      événement ; item en attente refusé ;
--   5. refus identiques (NULL, sans exception) : destinataire avant la date,
--      fuseau en retard, item en attente, sans clé, contact non destinataire,
--      autre compte, item inconnu, calendrier supprimé ; aucun gel posé,
--      aucun événement, mais chaque tentative refusée est comptée ;
--   6. livraison à un destinataire : chemin, gel posé (date du serveur,
--      postérieure à la création), un seul événement même appelé plusieurs
--      fois ou par plusieurs destinataires, gel inchangé ensuite, updated_at
--      et created_at inchangés ;
--   7. fuseaux : destinataire en avance (ouverte) et en retard (fermée, même
--      item gelé), changement de fuseau en attente (vers l'est avant / après
--      24 h, vers l'ouest avant 24 h) ;
--   8. révision actuelle : après un remplacement, chemin de la révision 2 ;
--   9. gel DÉFINITIF : après livraison, retrait du seul destinataire puis
--      replace_item_media et delete_item → 55000 (contrôle : un item non livré
--      du même calendrier reste remplaçable), trigger (remplacement et
--      suppression directs → 55000), destinataire parti vers l'ouest →
--      55000 ; first_delivered_at immuable, imposée NULL à l'insertion, jamais
--      posée sur un item en attente ;
--  9 bis. étape MFA (relecture 6, N3) : compte avec facteur vérifié en aal1
--      → 42501 sans comptage ni gel, en aal2 → livré ; compte sans facteur
--      (ou avec un facteur non vérifié) en aal1 → livré ;
--  10. compteur item_download : livraisons et refus comptés,
--      compte verrouillé → 23514 même pour un item inconnu, 2000e
--      téléchargement permis et verrouillant 24 h.
--
-- Concurrence : pgTAP s'exécute dans une seule session (voir 022) ; deux
-- livraisons simultanées ne peuvent pas être jouées ici. Le test vérifie (a)
-- que la fonction verrouille la ligne de l'item (FOR NO KEY UPDATE, lu dans le
-- catalogue) avant de lire first_delivered_at, et (b) qu'une seconde livraison
-- après la première ne journalise rien et ne change pas la date.
--
-- Heure : now() est figée au début de la transaction ; le gel lit
-- clock_timestamp() : les dates des items sont donc à une heure au moins de
-- toute bascule (marges d'1 h).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire, Europe/Paris),
-- kiri (Pacific/Kiritimati, UTC+14), baker (Etc/GMT+12, UTC−12), eve (contact
-- d'alice, non destinataire), zed (sans relation), mira (Europe/Paris, facteur
-- MFA vérifié, destinataire de calm). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(100);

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

-- Item direct (propriétaire de la base, triggers actifs) : clés pour les
-- membres donnés, puis prêt ou non.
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

-- Livraison demandée par p_name depuis la session p_code (service_role, comme
-- l'Edge Function).
create function pg_temp.deliver(p_name text, p_code text, p_item text, p_part text)
returns text
language sql
as $$
  select public.authorize_item_delivery(pg_temp.u(p_name), pg_temp.s(p_code), pg_temp.v7(p_item), p_part);
$$;
grant execute on function pg_temp.deliver(text, text, text, text) to service_role;

-- Chemin attendu dans le bucket item-media.
create function pg_temp.path(p_calendar text, p_item text, p_revision integer, p_part text)
returns text
language sql
immutable
as $$
  select pg_temp.v7(p_calendar)::text || '/' || pg_temp.v7(p_item)::text || '/' || p_revision::text || '/' || p_part;
$$;
grant execute on function pg_temp.path(text, text, integer, text) to service_role;

-- Événements item_first_delivered d'un item.
create function pg_temp.delivered_events(p_item text)
returns bigint
language sql
stable
as $$
  select count(*) from audit.audit_log as l
  where l.action::text = 'item_first_delivered' and l.target_id = pg_temp.v7(p_item);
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
from unnest(array['alice', 'kiri', 'baker', 'eve', 'zed', 'mira']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice', 'Europe/Paris'),
  (pg_temp.u('kiri'), 'kiri', 'Pacific/Kiritimati'),
  (pg_temp.u('baker'), 'baker', 'Etc/GMT+12'),
  (pg_temp.u('eve'), 'eve', 'Europe/Paris'),
  (pg_temp.u('zed'), 'zed', 'Europe/Paris'),
  (pg_temp.u('mira'), 'mira', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'kiri'), ('kiri', 'alice'), ('alice', 'baker'), ('baker', 'alice'),
             ('alice', 'eve'), ('eve', 'alice'), ('alice', 'mira'), ('mira', 'alice')) as v (a, b);

-- kiri1 : vérifié ; kiri2 : non vérifié ; kiri3 : vérifié puis révoqué ;
-- kiri4 : vérifié puis expiré (not_after dépassé).
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('kiri', 'kiri1', true);
select pg_temp.add_session('kiri', 'kiri2', false);
select pg_temp.add_session('kiri', 'kiri3', true);
select pg_temp.add_session('kiri', 'kiri4', true);
select pg_temp.add_session(n, n || '1', true) from unnest(array['baker', 'eve', 'zed']) as n;
select set_config('request.jwt.claims', '', true);
update public.devices set revoked_at = now() where session_id = pg_temp.s('kiri3');
update auth.sessions set not_after = now() - interval '1 second' where id = pg_temp.s('kiri4');

-- Étape MFA (relecture 6, N3) : mira a un facteur TOTP vérifié, mira1 en
-- aal1, mira2 en aal2 ; baker a un facteur NON vérifié (enrôlement inachevé) ;
-- kiri n'a aucun facteur. kiri1 et baker1 sont en aal1 explicitement : toutes
-- les livraisons de kiri et de baker de ce fichier passent donc en aal1.
select pg_temp.add_session('mira', 'mira1', true);
select pg_temp.add_session('mira', 'mira2', true);
select set_config('request.jwt.claims', '', true);
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values
  ('0f000000-0000-4000-8000-0000000036a1', pg_temp.u('mira'), 'TOTP', 'totp', 'verified', now(), now()),
  ('0f000000-0000-4000-8000-0000000036b1', pg_temp.u('baker'), 'TOTP', 'totp', 'unverified', now(), now());
update auth.sessions set aal = 'aal1'
where id in (pg_temp.s('mira1'), pg_temp.s('kiri1'), pg_temp.s('baker1'));
update auth.sessions set aal = 'aal2' where id = pg_temp.s('mira2');

-- Calendriers d'alice :
--   cal     : kiri, baker ; past (ouverte pour tous), future (fermée), k13 et
--             w13 (UTC+13 : ouvertes chez kiri depuis 1 h, fermées chez
--             baker), pending (date passée, en attente), nokey (date passée,
--             sans clé pour baker), rev (fermée, remplacée en section 8) ;
--   calg    : kiri seule ; g13 (livrée puis gelée), g13b (témoin non livré) ;
--   calk    : kiri seule ; kw (livrée, puis kiri part vers l'ouest) ;
--   cal-del : kiri ; del-item (date passée) ; supprimé logiquement ;
--   calm    : mira seule ; m-past (date passée).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal', 'calg', 'calk', 'cal-del', 'calm']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from (values ('cal', 'kiri'), ('cal', 'baker'), ('calg', 'kiri'), ('calk', 'kiri'), ('cal-del', 'kiri'),
             ('calm', 'mira'))
  as v (c, r);

select pg_temp.add_item('cal', 'past', '2020-12-01 00:00:00', array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'future', '2100-12-01 00:00:00', array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'k13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'w13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('cal', 'pending', '2020-12-02 00:00:00', array['alice', 'kiri', 'baker'], false);
select pg_temp.add_item('cal', 'nokey', '2020-12-03 00:00:00', array['alice', 'kiri'], true);
select pg_temp.add_item('cal', 'rev', '2100-12-02 00:00:00', array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('calg', 'g13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);
select pg_temp.add_item('calg', 'g13b', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);
select pg_temp.add_item('calk', 'kw', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);
select pg_temp.add_item('cal-del', 'del-item', '2020-12-01 00:00:00', array['alice', 'kiri'], true);
update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-del');
select pg_temp.add_item('calm', 'm-past', '2020-12-01 00:00:00', array['alice', 'mira'], true);

-- k13 : création et dernière modification reculées d'un jour (triggers
-- suspendus le temps de l'écriture), pour vérifier que la livraison ne les
-- change pas (dans la transaction du test, now() ne bouge pas).
alter table public.items disable trigger apply_rules;
alter table public.items disable trigger set_updated_at;
update public.items
set created_at = now() - interval '1 day', updated_at = now() - interval '1 day'
where id = pg_temp.v7('k13');
alter table public.items enable trigger apply_rules;
alter table public.items enable trigger set_updated_at;

-- -----------------------------------------------------------------------------
-- 1. Structure, droits, règles
-- -----------------------------------------------------------------------------

select has_column('public', 'items', 'first_delivered_at', 'items.first_delivered_at existe');
select col_type_is('public', 'items', 'first_delivered_at', 'timestamp with time zone',
  'first_delivered_at est un timestamptz');
select col_is_null('public', 'items', 'first_delivered_at', 'first_delivered_at accepte NULL (pas encore livré)');
select results_eq(
  $$ select k.conname::text collate "default", pg_get_constraintdef(k.oid) collate "default"
     from pg_constraint as k
     where k.conrelid = 'public.items'::regclass and k.conname::text like 'items_first_delivered_at%'
     order by k.conname $$,
  $$ values ('items_first_delivered_at_check', 'CHECK ((first_delivered_at >= created_at))'),
            ('items_first_delivered_at_status_check',
             'CHECK (((first_delivered_at IS NULL) OR (status = ''ready''::item_status)))') $$,
  'contraintes : livraison postérieure à la création, item livré forcément prêt');

select ok(
  not has_column_privilege('authenticated', 'public.items', 'first_delivered_at', 'select')
    and not has_table_privilege('authenticated', 'public.items', 'select')
    and (select bool_and(has_column_privilege('authenticated', 'public.items', c, 'select'))
         from unnest(array['id', 'calendar_id', 'sender_id', 'revision', 'reveal_local', 'media_type',
                           'audience_type', 'status', 'photo_hash', 'thumbnail_hash', 'photo_size',
                           'thumbnail_size', 'created_at', 'updated_at']) as c),
  'authenticated lit toutes les colonnes de items SAUF first_delivered_at (aucun accusé de lecture)');
select ok(
  (select bool_and(not has_column_privilege(r, 'public.items', 'first_delivered_at', p))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['select', 'insert', 'update']) as p)
    and (select bool_and(not has_table_privilege(r, 'public.items', p))
         from unnest(array['anon', 'authenticated', 'service_role']) as r,
              unnest(array['insert', 'update', 'delete']) as p),
  'aucun rôle de l''API ne lit ni n''écrit first_delivered_at, ni n''écrit items');

select function_privs_are('public', 'authorize_item_delivery', array['uuid', 'uuid', 'uuid', 'text'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur authorize_item_delivery');
select function_privs_are('public', 'authorize_item_delivery', array['uuid', 'uuid', 'uuid', 'text'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur authorize_item_delivery');
select function_privs_are('public', 'authorize_item_delivery', array['uuid', 'uuid', 'uuid', 'text'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur authorize_item_delivery');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
          and p.prorettype = 'text'::regtype
   from pg_proc as p where p.oid = 'public.authorize_item_delivery(uuid, uuid, uuid, text)'::regprocedure),
  'authorize_item_delivery : SECURITY DEFINER, search_path vide, VOLATILE (écriture sous PostgREST), renvoie text');

select ok(
  'item_first_delivered' = any (enum_range(null::audit.audit_action)::text[])
    and 'item_download' = any (enum_range(null::private.auth_attempt_action)::text[]),
  'audit.audit_action contient item_first_delivered, private.auth_attempt_action contient item_download');
select results_eq(
  $$ select k::text, p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) as k,
          private.auth_attempt_policy('item_download', k) as p
     order by 1 $$,
  $$ values ('identifier', 2000, interval '24 hours', interval '24 hours', interval '24 hours'),
            ('ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours') $$,
  'item_download : 2000 par 24 h par compte, 3000 par IP, verrou de 24 h');
select ok(
  private.server_auth_attempt_is_allowed('item_download', 'ip', false)
    and not private.server_auth_attempt_is_allowed('item_download', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('item_download', 'ip', true)
    and not private.server_auth_attempt_is_allowed('item_download', 'identifier', true),
  'liste fermée : item_download par IP en comptage seulement ; par compte, tenu en base');

-- Verrou de ligne avant la lecture de first_delivered_at (concurrence : un
-- seul événement), et gel définitif dans la règle du gel.
select ok(
  pg_get_functiondef('public.authorize_item_delivery(uuid, uuid, uuid, text)'::regprocedure)
    ~ 'i\.first_delivered_at\s+into[^;]*for no key update;'
  and pg_get_functiondef('private.item_is_open_for_any_recipient(uuid)'::regprocedure)
    ~ 'i\.first_delivered_at is not null',
  'authorize_item_delivery lit first_delivered_at sous verrou FOR NO KEY UPDATE ; le gel lit first_delivered_at');
select ok(
  (select pg_get_triggerdef(t.oid)
            ~ 'WHEN \(\(NOT \(old\.first_delivered_at IS DISTINCT FROM new\.first_delivered_at\)\)\)'
          and t.tgfoid = 'private.set_updated_at()'::regprocedure
   from pg_trigger as t where t.tgrelid = 'public.items'::regclass and t.tgname = 'set_updated_at'),
  'items.set_updated_at : private.set_updated_at, sauf pour la pose de first_delivered_at');

-- -----------------------------------------------------------------------------
-- 2. Matrice d'autorisation
-- -----------------------------------------------------------------------------

-- Valeurs littérales : un appel à pg_temp.* échouerait aussi en 42501 pour
-- anon et masquerait le vrai refus.
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(
  $$ select public.authorize_item_delivery('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '0190a000-0000-7000-8000-0000000017e1', 'photo') $$,
  '42501', null, 'anon ne peut pas appeler authorize_item_delivery');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', md5('user:kiri')::uuid, 'role', 'authenticated',
                    'session_id', md5('session:kiri1')::uuid)::text, true);
select throws_ok(
  format('select public.authorize_item_delivery(%L, %L, %L, %L)', md5('user:kiri')::uuid,
         md5('session:kiri1')::uuid, '0190a000-0000-7000-8000-0000000017e1', 'photo'),
  '42501', null, 'authenticated ne peut pas appeler authorize_item_delivery (même pour soi)');
select throws_ok('update public.items set first_delivered_at = now()', '42501', null,
  'authenticated ne peut pas poser first_delivered_at directement');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select public.record_auth_event('item_first_delivered', null, null) $$,
  '22023', 'paramètres invalides', 'service_role ne peut pas forger item_first_delivered par record_auth_event');
select throws_ok('update public.items set first_delivered_at = now()', '42501', null,
  'service_role ne peut pas poser first_delivered_at directement (seulement par la fonction)');
reset role;

select results_eq(
  $$ select (select count(*) from public.items where first_delivered_at is not null),
            (select count(*) from audit.audit_log where action::text = 'item_first_delivered') $$,
  $$ values (0::bigint, 0::bigint) $$,
  'les appels refusés n''ont rien posé ni journalisé');

-- -----------------------------------------------------------------------------
-- 3. Paramètres et sessions (service_role)
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.authorize_item_delivery(null, pg_temp.s('kiri1'), pg_temp.v7('past'), 'photo') $$,
  '22023', 'paramètres invalides', 'compte NULL → 22023');
select throws_ok($$ select public.authorize_item_delivery(pg_temp.u('kiri'), null, pg_temp.v7('past'), 'photo') $$,
  '22023', 'paramètres invalides', 'session NULL → 22023');
select throws_ok($$ select public.authorize_item_delivery(pg_temp.u('kiri'), pg_temp.s('kiri1'), null, 'photo') $$,
  '22023', 'paramètres invalides', 'item NULL → 22023');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past', null) $$,
  '22023', 'paramètres invalides', 'rôle de fichier NULL → 22023');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past', 'original') $$,
  '22023', 'paramètres invalides', 'rôle de fichier inconnu → 22023, message sans écho');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past', 'PHOTO') $$,
  '22023', 'paramètres invalides', 'rôle de fichier : la casse compte, aucune normalisation');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past', 'photo/../thumbnail') $$,
  '22023', 'paramètres invalides', 'rôle de fichier : aucun chemin accepté');

select throws_ok($$ select pg_temp.deliver('kiri', 'kiri2', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'appareil non vérifié → 42501');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri3', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'appareil révoqué (session supprimée) → 42501');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri4', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'session expirée (not_after) → 42501');
select throws_ok($$ select pg_temp.deliver('kiri', 'alice1', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'session d''un autre compte → 42501');
select throws_ok($$ select pg_temp.deliver('kiri', 'inconnue', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'session inconnue → 42501');

-- -----------------------------------------------------------------------------
-- 4. Expéditeur : autorisé avant et après la date, ne gèle rien
-- -----------------------------------------------------------------------------

select is(pg_temp.deliver('alice', 'alice1', 'future', 'photo'), pg_temp.path('cal', 'future', 1, 'photo'),
  'expéditeur avant la date : chemin de la photo');
select is(pg_temp.deliver('alice', 'alice1', 'future', 'thumbnail'), pg_temp.path('cal', 'future', 1, 'thumbnail'),
  'expéditeur avant la date : chemin de la miniature');
select is(pg_temp.deliver('alice', 'alice1', 'past', 'photo'), pg_temp.path('cal', 'past', 1, 'photo'),
  'expéditeur après la date : chemin de la photo');
select is(pg_temp.deliver('alice', 'alice1', 'pending', 'photo'), null::text,
  'expéditeur : item en attente → NULL (fichiers non confirmés)');
reset role;

select results_eq(
  $$ select (select count(*) from public.items where first_delivered_at is not null),
            (select count(*) from audit.audit_log where action::text = 'item_first_delivered') $$,
  $$ values (0::bigint, 0::bigint) $$,
  'les téléchargements de l''expéditeur ne gèlent rien et ne journalisent rien');

-- -----------------------------------------------------------------------------
-- 5. Refus identiques : NULL, sans exception, tentative comptée
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'future', 'photo'), null::text,
  'destinataire avant la date → NULL');
select is(pg_temp.deliver('baker', 'baker1', 'k13', 'photo'), null::text,
  'destinataire en retard (UTC−12) : date UTC+13 non atteinte → NULL');
select is(pg_temp.deliver('kiri', 'kiri1', 'pending', 'photo'), null::text,
  'destinataire : item en attente (date passée) → NULL');
select is(pg_temp.deliver('baker', 'baker1', 'nokey', 'photo'), null::text,
  'destinataire sans sa clé → NULL');
select is(pg_temp.deliver('eve', 'eve1', 'past', 'photo'), null::text,
  'contact de l''expéditeur non destinataire → NULL');
select is(pg_temp.deliver('zed', 'zed1', 'past', 'photo'), null::text,
  'autre compte sans relation → NULL');
select is(public.authorize_item_delivery(pg_temp.u('kiri'), pg_temp.s('kiri1'), gen_random_uuid(), 'photo'), null::text,
  'item inconnu → NULL');
select is(pg_temp.deliver('kiri', 'kiri1', 'del-item', 'photo'), null::text,
  'destinataire : calendrier supprimé → NULL');
select is(pg_temp.deliver('alice', 'alice1', 'del-item', 'photo'), null::text,
  'expéditeur : calendrier supprimé → NULL');
reset role;

select results_eq(
  $$ select (select count(*) from public.items where first_delivered_at is not null),
            (select count(*) from audit.audit_log where action::text = 'item_first_delivered'),
            pg_temp.download_attempts('alice'), pg_temp.download_attempts('kiri'),
            pg_temp.download_attempts('baker'), pg_temp.download_attempts('eve'),
            pg_temp.download_attempts('zed') $$,
  $$ values (0::bigint, 0::bigint, 5, 4, 2, 1, 1) $$,
  'refus : aucun gel, aucun événement, mais chaque tentative refusée est comptée (alice : 3 livraisons et 2 '
  'refus ; kiri 4, baker 2, eve 1, zed 1 refus)');

-- -----------------------------------------------------------------------------
-- 6. Livraison à un destinataire : gel posé, un seul événement
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'past', 'photo'), pg_temp.path('cal', 'past', 1, 'photo'),
  'destinataire après la date : chemin de la photo');
reset role;

select ok(
  (select first_delivered_at is not null and first_delivered_at >= created_at
          and first_delivered_at >= now() and first_delivered_at <= clock_timestamp()
   from public.items where id = pg_temp.v7('past')),
  'première livraison : first_delivered_at posée à l''heure du serveur (clock_timestamp), après la création');
select results_eq(
  $$ select actor_id, target_id, ip_hash from audit.audit_log where action::text = 'item_first_delivered' $$,
  $$ values (pg_temp.u('kiri'), pg_temp.v7('past'), null::bytea) $$,
  'un événement item_first_delivered : auteur le destinataire, cible l''item, sans IP');

create temporary table past_delivery as
  select first_delivered_at from public.items where id = pg_temp.v7('past');

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'past', 'thumbnail'), pg_temp.path('cal', 'past', 1, 'thumbnail'),
  'même destinataire, seconde livraison : chemin de la miniature');
select is(pg_temp.deliver('baker', 'baker1', 'past', 'photo'), pg_temp.path('cal', 'past', 1, 'photo'),
  'autre destinataire : chemin de la photo');
reset role;

select results_eq(
  $$ select i.first_delivered_at = d.first_delivered_at, pg_temp.delivered_events('past')
     from public.items as i, past_delivery as d where i.id = pg_temp.v7('past') $$,
  $$ values (true, 1::bigint) $$,
  'livraisons suivantes : date de première livraison inchangée, toujours un seul événement');

-- -----------------------------------------------------------------------------
-- 7. Fuseaux
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'k13', 'photo'), pg_temp.path('cal', 'k13', 1, 'photo'),
  'destinataire en avance (UTC+14) : date UTC+13 atteinte, livrée');
reset role;

select results_eq(
  $$ select first_delivered_at is not null, created_at = now() - interval '1 day',
            updated_at = now() - interval '1 day', pg_temp.delivered_events('k13')
     from public.items where id = pg_temp.v7('k13') $$,
  $$ values (true, true, true, 1::bigint) $$,
  'k13 livrée : gel posé, created_at et updated_at inchangés (rien de visible pour les autres destinataires)');

set local role service_role;
select is(pg_temp.deliver('baker', 'baker1', 'k13', 'photo'), null::text,
  'destinataire en retard : toujours NULL sur un item gelé (le gel n''ouvre rien)');
reset role;

-- baker demande Pacific/Kiritimati : 1 h restante, l'ancien fuseau s'applique.
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '1 hour');
set local role service_role;
select is(pg_temp.deliver('baker', 'baker1', 'w13', 'photo'), null::text,
  'changement vers l''est avant 24 h : ancien fuseau (UTC−12), NULL');
reset role;
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '-1 second');
set local role service_role;
select is(pg_temp.deliver('baker', 'baker1', 'w13', 'photo'), pg_temp.path('cal', 'w13', 1, 'photo'),
  'changement vers l''est après 24 h : nouveau fuseau (UTC+14), livrée');
reset role;
select pg_temp.clear_pending_timezone('baker');
select results_eq(
  $$ select actor_id from audit.audit_log where action::text = 'item_first_delivered' and target_id = pg_temp.v7('w13') $$,
  $$ values (pg_temp.u('baker')) $$,
  'w13 : un événement, auteur baker');

-- kiri demande Etc/GMT+12 : tant que les 24 h courent, sa case reste ouverte.
select pg_temp.set_pending_timezone('kiri', 'Etc/GMT+12', interval '23 hours');
set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'k13', 'thumbnail'), pg_temp.path('cal', 'k13', 1, 'thumbnail'),
  'changement vers l''ouest avant 24 h : ancien fuseau (UTC+14), livrée');
reset role;
select pg_temp.clear_pending_timezone('kiri');

-- -----------------------------------------------------------------------------
-- 8. Révision actuelle
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.replace_item('rev', 2, array['alice', 'kiri', 'baker']), 1,
  'rev remplacée (fermée pour tous, non livrée) : révision 2 en attente');
select is(pg_temp.deliver('alice', 'alice1', 'rev', 'photo'), null::text,
  'révision 2 en attente : NULL même pour l''expéditeur');
reset role;
update public.items set status = 'ready' where id = pg_temp.v7('rev');
set local role service_role;
select is(pg_temp.deliver('alice', 'alice1', 'rev', 'photo'), pg_temp.path('cal', 'rev', 2, 'photo'),
  'chemin de la photo de la révision actuelle (2)');
select is(pg_temp.deliver('alice', 'alice1', 'rev', 'thumbnail'), pg_temp.path('cal', 'rev', 2, 'thumbnail'),
  'chemin de la miniature de la révision actuelle (2)');
reset role;

-- -----------------------------------------------------------------------------
-- 9. Gel définitif
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'g13', 'photo'), pg_temp.path('calg', 'g13', 1, 'photo'),
  'g13 livrée à kiri, seule destinataire de calg');
select is(public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('calg'),
                                           pg_temp.u('kiri')), true,
  'kiri est retirée de calg : plus aucun destinataire');
reset role;

select ok(
  private.item_is_open_for_any_recipient(pg_temp.v7('g13'))
    and not private.item_is_open_for_any_recipient(pg_temp.v7('g13b')),
  'gel : g13 (livrée) reste gelée sans destinataire ; g13b (jamais livrée) ne l''est plus');

create temporary table g13_delivery as
  select first_delivered_at from public.items where id = pg_temp.v7('g13');

set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'g13', 'photo'), null::text,
  'destinataire retiré → NULL');
select throws_ok($$ select pg_temp.replace_item('g13', 2, array['alice']) $$,
  '55000', 'case déjà ouverte', 'replace_item_media : item livré, seul destinataire retiré → 55000 (gel définitif)');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('g13')) $$,
  '55000', 'case déjà ouverte', 'delete_item : item livré, seul destinataire retiré → 55000 (gel définitif)');
select is(pg_temp.replace_item('g13b', 2, array['alice']), 1,
  'témoin : g13b, jamais livrée, reste remplaçable après le retrait (règle 5b inchangée)');
reset role;

-- Trigger (propriétaire de la base, tous rôles) : défense en profondeur.
select throws_ok(
  $$ update public.items set revision = 2, status = 'pending' where id = pg_temp.v7('g13') $$,
  '55000', null, 'trigger : remplacement direct d''un item livré → 55000');
select throws_ok($$ delete from public.items where id = pg_temp.v7('g13') $$, '55000', null,
  'trigger : suppression directe d''un item livré → 55000');
select throws_ok($$ update public.items set first_delivered_at = null where id = pg_temp.v7('g13') $$,
  '42501', null, 'trigger : effacement de first_delivered_at → 42501');
select throws_ok(
  $$ update public.items set first_delivered_at = first_delivered_at - interval '1 day' where id = pg_temp.v7('g13') $$,
  '42501', null, 'trigger : modification de first_delivered_at → 42501');
select throws_ok(
  $$ update public.items set first_delivered_at = first_delivered_at, status = 'pending' where id = pg_temp.v7('g13') $$,
  '42501', null, 'trigger : un item livré ne repasse pas en attente');

select results_eq(
  $$ select i.first_delivered_at = d.first_delivered_at, i.revision, i.status::text,
            (select count(*) from audit.audit_log
             where target_id = pg_temp.v7('g13') and action::text in ('item_replaced', 'item_deleted'))
     from public.items as i, g13_delivery as d where i.id = pg_temp.v7('g13') $$,
  $$ values (true, 1, 'ready', 0::bigint) $$,
  'g13 intacte : même date de livraison, révision 1, prête, aucun remplacement ni retrait journalisé');

-- Seul destinataire parti vers l'ouest après la livraison.
set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'kw', 'photo'), pg_temp.path('calk', 'kw', 1, 'photo'),
  'kw livrée à kiri, seule destinataire de calk');
reset role;
select pg_temp.set_pending_timezone('kiri', 'Etc/GMT+12', interval '-1 second');
set local role service_role;
select is(pg_temp.deliver('kiri', 'kiri1', 'kw', 'photo'), null::text,
  'kiri passée à UTC−12 : la case se referme pour elle (NULL)');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('kw')) $$,
  '55000', 'case déjà ouverte', 'delete_item : seul destinataire parti vers l''ouest, item livré → 55000');
select throws_ok($$ select pg_temp.replace_item('kw', 2, array['alice', 'kiri']) $$,
  '55000', 'case déjà ouverte', 'replace_item_media : seul destinataire parti vers l''ouest, item livré → 55000');
reset role;
select pg_temp.clear_pending_timezone('kiri');

-- Insertion : first_delivered_at imposée à NULL ; pose refusée sur un item en
-- attente.
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size, first_delivered_at)
values (pg_temp.v7('ins'), pg_temp.v7('cal'), pg_temp.u('alice'), '2020-12-04 00:00:00', 'photo',
        pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100, now());
select is((select first_delivered_at from public.items where id = pg_temp.v7('ins')), null::timestamptz,
  'insertion : first_delivered_at fournie ignorée (NULL imposée)');
select throws_ok($$ update public.items set first_delivered_at = now() where id = pg_temp.v7('ins') $$,
  '42501', null, 'trigger : pose de first_delivered_at sur un item en attente → 42501');
select throws_ok(
  $$ update public.items set first_delivered_at = now(), photo_size = 2000 where id = pg_temp.v7('future') $$,
  '42501', null, 'trigger : pose combinée à un autre changement → 42501');

-- -----------------------------------------------------------------------------
-- 9 bis. Étape MFA (relecture 6, N3)
-- -----------------------------------------------------------------------------

select ok(
  (select bool_and(s.aal = 'aal1') from auth.sessions as s
   where s.id in (pg_temp.s('mira1'), pg_temp.s('kiri1'), pg_temp.s('baker1')))
    and (select s.aal = 'aal2' from auth.sessions as s where s.id = pg_temp.s('mira2'))
    and not exists (select 1 from auth.mfa_factors where user_id = pg_temp.u('kiri')),
  'fixtures : mira1, kiri1, baker1 en aal1, mira2 en aal2, kiri sans facteur');
select ok(
  (select bool_and(not has_function_privilege(r, 'private.session_satisfies_mfa(uuid, uuid)', 'execute'))
   from unnest(array['anon', 'authenticated', 'service_role']) as r),
  'private.session_satisfies_mfa est interne (aucun EXECUTE pour les rôles de l''API)');

set local role service_role;
select throws_ok($$ select pg_temp.deliver('mira', 'mira1', 'm-past', 'photo') $$,
  '42501', 'opération non autorisée', 'facteur MFA vérifié, session en aal1 → 42501 (même réponse que l''appareil)');
reset role;
select results_eq(
  $$ select pg_temp.download_attempts('mira'),
            (select first_delivered_at is null from public.items where id = pg_temp.v7('m-past')),
            pg_temp.delivered_events('m-past') $$,
  $$ values (0, true, 0::bigint) $$,
  'aal1 refusée : aucune tentative comptée, aucun gel, aucun événement');

set local role service_role;
select is(pg_temp.deliver('mira', 'mira2', 'm-past', 'photo'), pg_temp.path('calm', 'm-past', 1, 'photo'),
  'facteur MFA vérifié, session en aal2 → livrée');
select is(pg_temp.deliver('kiri', 'kiri1', 'past', 'thumbnail'), pg_temp.path('cal', 'past', 1, 'thumbnail'),
  'compte sans facteur, session en aal1 → livrée');
select is(pg_temp.deliver('baker', 'baker1', 'past', 'thumbnail'), pg_temp.path('cal', 'past', 1, 'thumbnail'),
  'facteur NON vérifié (enrôlement inachevé), session en aal1 → livrée (comme au web)');
reset role;

-- -----------------------------------------------------------------------------
-- 10. Compteur item_download
-- -----------------------------------------------------------------------------

-- Tentatives comptées, livraisons accordées et refus compris : alice 3 + 2
-- (section 5) + 3 (rev : 1 refus, 2 livraisons) = 8 ; kiri 4 (section 5) +
-- past (2), k13 (2), g13, g13 refusée, kw, kw refusée, past (9 bis) = 13 ;
-- baker 2 (section 5) + past, k13 refusée, w13 refusée, w13, past (9 bis) = 7.
select results_eq(
  $$ select pg_temp.download_attempts('alice'), pg_temp.download_attempts('kiri'), pg_temp.download_attempts('baker') $$,
  $$ values (8, 13, 7) $$,
  'chaque appel valide (livraison accordée ou refus d''accès) compte une tentative item_download, expéditeur compris');

update private.auth_attempts
set locked_until = now() + interval '1 hour'
where action::text = 'item_download' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('kiri')));

set local role service_role;
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri1', 'past', 'photo') $$,
  '23514', 'trop de téléchargements', 'compte verrouillé → 23514 pour un item ouvert');
select throws_ok(
  $$ select public.authorize_item_delivery(pg_temp.u('kiri'), pg_temp.s('kiri1'), gen_random_uuid(), 'photo') $$,
  '23514', 'trop de téléchargements', 'compte verrouillé → 23514 aussi pour un item inconnu (aucun oracle)');
select throws_ok($$ select pg_temp.deliver('kiri', 'kiri2', 'past', 'photo') $$,
  '42501', 'opération non autorisée', 'compte verrouillé, appareil non vérifié → 42501 (session contrôlée d''abord)');
reset role;

-- baker à 1999 tentatives dans la fenêtre : la 2000e est permise et verrouille
-- 24 h, la suivante est refusée.
update private.auth_attempts
set attempt_count = 1999
where action::text = 'item_download' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('baker')));

set local role service_role;
select is(pg_temp.deliver('baker', 'baker1', 'past', 'photo'), pg_temp.path('cal', 'past', 1, 'photo'),
  '2000e téléchargement de la fenêtre : permis');
reset role;
select results_eq(
  $$ select a.attempt_count, a.lockout_count, a.locked_until from private.auth_attempts as a
     where a.action::text = 'item_download' and a.subject_kind = 'identifier'
       and a.subject_hash = sha256(uuid_send(pg_temp.u('baker'))) $$,
  $$ values (0, 1, now() + interval '24 hours') $$,
  'la 2000e tentative verrouille le compte 24 h');
set local role service_role;
select throws_ok($$ select pg_temp.deliver('baker', 'baker1', 'past', 'photo') $$,
  '23514', 'trop de téléchargements', '2001e téléchargement → 23514');
reset role;

-- Bilan du journal : un événement par item livré à un destinataire, jamais
-- pour l'expéditeur.
select set_eq(
  $$ select actor_id, target_id from audit.audit_log where action::text = 'item_first_delivered' $$,
  $$ values (pg_temp.u('kiri'), pg_temp.v7('past')), (pg_temp.u('kiri'), pg_temp.v7('k13')),
            (pg_temp.u('baker'), pg_temp.v7('w13')), (pg_temp.u('kiri'), pg_temp.v7('g13')),
            (pg_temp.u('kiri'), pg_temp.v7('kw')), (pg_temp.u('mira'), pg_temp.v7('m-past')) $$,
  'journal : exactement un item_first_delivered par item livré, aucun pour l''expéditeur');

select * from finish();

rollback;
