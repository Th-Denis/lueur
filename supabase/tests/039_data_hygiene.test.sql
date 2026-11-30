-- =============================================================================
-- Tests de l'hygiène des données (pgTAP), migration 20261204090000_data_hygiene
-- (étape 8a, ADR 0022, D2 à D4) :
--   1. structure et droits : public.run_maintenance_purges et
--      public.list_orphan_media SECURITY DEFINER, search_path vide, EXECUTE
--      pour service_role seulement (anon et authenticated refusés, 42501) ;
--      purges et utilitaire internes (aucun EXECUTE) ; index partiels ;
--   2. purges de lignes : calendrier supprimé il y a 25 h purgé avec ses
--      destinataires, items (un item LIVRÉ, donc gelé, compris) et clés ;
--      calendrier supprimé il y a 23 h et calendrier actif conservés ; item
--      en attente depuis 25 h purgé avec ses clés ; item en attente depuis
--      1 h, item prêt ancien et item ancien remplacé il y a 1 h (encore en
--      attente) conservés ; purges existantes appelées (un cas simple
--      chacune) ; compte par catégorie, puis idempotence ; verrou consultatif
--      pris ;
--   3. fichiers orphelins : révision remplacée, item retiré, calendrier
--      purgé, chemins inconnus (forme libre, majuscules) désignés ; révision
--      actuelle (photo et miniature) d'un item prêt ou en attente, fichiers
--      d'un calendrier supprimé mais pas encore purgé, fichier de moins
--      d'1 h et fichier d'un autre bucket non désignés ; borne respectée ;
--      0, 501 et NULL refusés (22023) ; révision actuelle rangée sous un
--      autre calendrier désignée ; objet sans date de création non désigné ;
--   4. compteur media_upload : règles, liste fermée (par compte, comptage
--      seulement), 800e dépôt permis et verrouillant 24 h, 801e refusé.
--
-- Concurrence : pgTAP s'exécute dans une seule session (voir 022) ; un verrou
-- consultatif est réentrant pour la session qui le tient, un second appel
-- simultané ne peut donc pas être joué ici. Le test vérifie que l'appel prend
-- le verrou de transaction à la clé attendue et que la fonction sort sans
-- rien faire quand pg_try_advisory_xact_lock échoue (lu dans le catalogue).
--
-- Stockage : les lignes de storage.objects sont insérées directement
-- (propriétaire de la base), comme les écrirait l'API de stockage, avec une
-- date de création choisie (comme 034).
--
-- Heure : now() est figée au début de la transaction ; les âges sont à une
-- heure au moins de chaque seuil (24 h, 1 h).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire), bea
-- (destinataire). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(50);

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

-- Item direct (triggers actifs) : clés pour les membres donnés, puis prêt ou
-- non.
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

-- Chemin d'un fichier dans le bucket item-media.
create function pg_temp.path(p_calendar text, p_item text, p_revision integer, p_part text)
returns text
language sql
immutable
as $$
  select pg_temp.v7(p_calendar)::text || '/' || pg_temp.v7(p_item)::text || '/' || p_revision::text || '/' || p_part;
$$;

-- Fichier déposé il y a p_age, comme l'écrirait l'API de stockage.
create function pg_temp.put(p_bucket text, p_name text, p_age interval)
returns void
language sql
as $$
  insert into storage.objects (bucket_id, name, created_at, metadata)
  values (p_bucket, p_name, now() - p_age, jsonb_build_object('size', 100, 'mimetype', 'application/octet-stream'));
$$;

-- Noms désignés par list_orphan_media(p_limit), appelée par service_role.
create function pg_temp.orphans(p_limit integer)
returns setof text
language plpgsql
as $$
begin
  set local role service_role;
  return query select o.name from public.list_orphan_media(p_limit) as o;
  reset role;
end;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bea']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice', 'Europe/Paris'),
  (pg_temp.u('bea'), 'bea', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')),
  (pg_temp.u('bea'), pg_temp.u('alice'));

-- Calendriers d'alice, bea destinataire de chacun :
--   cal-old    : supprimé il y a 25 h ; old-deliv (prêt, ouvert, LIVRÉ à bea :
--                gelé) et old-pending (en attente) ;
--   cal-recent : supprimé il y a 23 h ; recent-item (prêt) ;
--   cal-active : actif ; p-old (en attente depuis 25 h), p-new (en attente
--                depuis 1 h), r-old (prêt, créé il y a 30 jours), p-replaced
--                (créé il y a 30 jours, remplacé il y a 1 h : révision 2 en
--                attente), keep (prêt, révision 2), gone (retiré).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal-old', 'cal-recent', 'cal-active']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u('bea'), pg_temp.b(3, 304), pg_temp.b(4, 64)
from unnest(array['cal-old', 'cal-recent', 'cal-active']) as c;

select pg_temp.add_item('cal-old', 'old-deliv', '2020-12-01 00:00:00', array['alice', 'bea'], true);
select pg_temp.add_item('cal-old', 'old-pending', '2100-12-01 00:00:00', array['alice', 'bea'], false);
select pg_temp.add_item('cal-recent', 'recent-item', '2100-12-01 00:00:00', array['alice', 'bea'], true);
select pg_temp.add_item('cal-active', 'p-old', '2100-12-01 00:00:00', array['alice', 'bea'], false);
select pg_temp.add_item('cal-active', 'p-new', '2100-12-02 00:00:00', array['alice', 'bea'], false);
select pg_temp.add_item('cal-active', 'r-old', '2100-12-03 00:00:00', array['alice', 'bea'], true);
select pg_temp.add_item('cal-active', 'p-replaced', '2100-12-04 00:00:00', array[]::text[], true);
select pg_temp.add_item('cal-active', 'keep', '2100-12-05 00:00:00', array[]::text[], true);
select pg_temp.add_item('cal-active', 'gone', '2100-12-06 00:00:00', array[]::text[], false);

-- Première livraison de old-deliv (pose permise par le trigger : item prêt).
update public.items set first_delivered_at = now() where id = pg_temp.v7('old-deliv');

-- Remplacements (révision 2 ; sans clé, rien ne bloque) : p-replaced reste
-- en attente, keep est confirmé.
update public.items set revision = 2, status = 'pending', photo_size = 2000
where id in (pg_temp.v7('p-replaced'), pg_temp.v7('keep'));
update public.items set status = 'ready' where id = pg_temp.v7('keep');

-- Passage du temps (triggers suspendus le temps de l'écriture).
alter table public.calendars disable trigger apply_rules;
alter table public.calendars disable trigger set_updated_at;
update public.calendars set created_at = now() - interval '30 days', deleted_at = now() - interval '25 hours'
where id = pg_temp.v7('cal-old');
update public.calendars set created_at = now() - interval '30 days', deleted_at = now() - interval '23 hours'
where id = pg_temp.v7('cal-recent');
alter table public.calendars enable trigger apply_rules;
alter table public.calendars enable trigger set_updated_at;

alter table public.items disable trigger apply_rules;
alter table public.items disable trigger set_updated_at;
update public.items set created_at = now() - interval '25 hours', updated_at = now() - interval '25 hours'
where id in (pg_temp.v7('p-old'), pg_temp.v7('old-pending'));
update public.items set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'
where id = pg_temp.v7('p-new');
update public.items set created_at = now() - interval '30 days', updated_at = now() - interval '30 days'
where id = pg_temp.v7('r-old');
update public.items set created_at = now() - interval '30 days', updated_at = now() - interval '1 hour'
where id = pg_temp.v7('p-replaced');
alter table public.items enable trigger apply_rules;
alter table public.items enable trigger set_updated_at;

-- Fichiers du bucket (2 h, sauf mention) :
--   désignés : keep révision 1 (remplacée), gone (item retiré), old-deliv
--   photo et miniature (calendrier purgé), deux chemins inconnus, un chemin
--   actuel écrit en majuscules ;
--   non désignés : keep révision 2 (photo et miniature), p-new révision 1
--   (en attente, actuelle), recent-item (calendrier supprimé il y a 23 h,
--   pas encore purgé), keep révision 1 miniature de 30 min, un fichier d'un
--   autre bucket.
insert into storage.buckets (id, name, public) values ('other-bucket', 'other-bucket', false);
select pg_temp.put('item-media', pg_temp.path('cal-active', 'keep', 1, 'photo'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-active', 'keep', 1, 'thumbnail'), interval '30 minutes');
select pg_temp.put('item-media', pg_temp.path('cal-active', 'keep', 2, 'photo'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-active', 'keep', 2, 'thumbnail'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-active', 'p-new', 1, 'photo'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-active', 'gone', 1, 'photo'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-old', 'old-deliv', 1, 'photo'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-old', 'old-deliv', 1, 'thumbnail'), interval '2 hours');
select pg_temp.put('item-media', pg_temp.path('cal-recent', 'recent-item', 1, 'photo'), interval '2 hours');
select pg_temp.put('item-media', 'garbage.bin', interval '2 hours');
select pg_temp.put('item-media', 'not-a-uuid/x/1/photo', interval '2 hours');
select pg_temp.put('item-media', upper(pg_temp.path('cal-active', 'keep', 2, 'photo')), interval '2 hours');
select pg_temp.put('other-bucket', 'garbage.bin', interval '2 hours');

-- Retrait de gone (en attente : jamais gelé).
delete from public.items where id = pg_temp.v7('gone');

-- Une ligne échue pour chacune des purges existantes.
alter table audit.audit_log disable trigger set_created_at;
insert into audit.audit_log (id, action, created_at)
values ('0e000000-0000-7000-8000-000000003901', 'sign_out', now() - private.audit_retention() - interval '1 day');
alter table audit.audit_log enable trigger set_created_at;

insert into private.auth_attempts (action, subject_kind, subject_hash, last_attempt_at)
values ('sign_in', 'ip', sha256('039:old-attempt'), now() - interval '25 hours');

insert into private.released_pseudos (pseudo, released_by, released_at)
values ('purged39', pg_temp.u('alice'), now() - private.pseudo_freeze_duration() - interval '1 second');

alter table public.contact_invitations disable trigger apply_rules;
insert into public.contact_invitations (id, inviter_id, invitee_id, status, created_at, expires_at, responded_at)
values ('0e000000-0000-7000-8000-000000003902', pg_temp.u('bea'), pg_temp.u('alice'), 'declined',
        now() - interval '2 days', now() - interval '2 days' + private.contact_invitation_lifetime(),
        now() - interval '1 day');
alter table public.contact_invitations enable trigger apply_rules;

insert into private.contact_invitation_cooldowns (inviter_id, invitee_id, started_at)
values (pg_temp.u('bea'), pg_temp.u('alice'), now() - private.contact_invitation_cooldown() - interval '1 second');

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'run_maintenance_purges', array[]::text[], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur run_maintenance_purges');
select function_privs_are('public', 'run_maintenance_purges', array[]::text[], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur run_maintenance_purges');
select function_privs_are('public', 'run_maintenance_purges', array[]::text[], 'service_role', array['EXECUTE'],
  'service_role a EXECUTE sur run_maintenance_purges');
select function_privs_are('public', 'list_orphan_media', array['integer'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur list_orphan_media');
select function_privs_are('public', 'list_orphan_media', array['integer'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur list_orphan_media');
select function_privs_are('public', 'list_orphan_media', array['integer'], 'service_role', array['EXECUTE'],
  'service_role a EXECUTE sur list_orphan_media');
select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['private.purge_deleted_calendars()', 'private.purge_abandoned_items()',
                     'private.item_media_object_item_id(text)']) as f),
  'purges et utilitaire internes : aucun EXECUTE pour les rôles de l''API');

select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p where p.oid = 'public.run_maintenance_purges()'::regprocedure),
  'run_maintenance_purges : SECURITY DEFINER, search_path vide, VOLATILE');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'public.list_orphan_media(integer)'::regprocedure),
  'list_orphan_media : SECURITY DEFINER, search_path vide, STABLE (lecture seule)');
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
   from pg_proc as p
   where p.oid in ('private.purge_deleted_calendars()'::regprocedure, 'private.purge_abandoned_items()'::regprocedure)),
  'purges des calendriers et des envois abandonnés : SECURITY DEFINER, search_path vide');

select results_eq(
  $$ select indexname::text collate "default", indexdef collate "default" from pg_indexes
     where indexname in ('calendars_deleted_at_idx', 'items_pending_updated_at_idx') order by indexname $$,
  $$ values
       ('calendars_deleted_at_idx',
        'CREATE INDEX calendars_deleted_at_idx ON public.calendars USING btree (deleted_at) WHERE (deleted_at IS NOT NULL)'),
       ('items_pending_updated_at_idx',
        'CREATE INDEX items_pending_updated_at_idx ON public.items USING btree (updated_at) WHERE (status = ''pending''::item_status)') $$,
  'index partiels des deux purges');

-- Appels réels refusés (valeurs littérales : un appel à pg_temp.* échouerait
-- aussi en 42501 pour anon et masquerait le vrai refus).
set local role anon;
select throws_ok('select public.run_maintenance_purges()', '42501', null,
  'anon ne peut pas appeler run_maintenance_purges');
select throws_ok('select public.list_orphan_media(10)', '42501', null,
  'anon ne peut pas appeler list_orphan_media');
reset role;
set local role authenticated;
select throws_ok('select public.run_maintenance_purges()', '42501', null,
  'authenticated ne peut pas appeler run_maintenance_purges');
select throws_ok('select public.list_orphan_media(10)', '42501', null,
  'authenticated ne peut pas appeler list_orphan_media');
reset role;

-- -----------------------------------------------------------------------------
-- 2. Purges de lignes
-- -----------------------------------------------------------------------------

-- Garde-fous du test : les situations visées existent bien avant la purge.
select results_eq(
  $$ select (select first_delivered_at is not null and status::text = 'ready'
             from public.items where id = pg_temp.v7('old-deliv')),
            (select count(*) from public.items where calendar_id = pg_temp.v7('cal-old')),
            (select count(*) from public.calendar_recipients where calendar_id = pg_temp.v7('cal-old')),
            (select count(*) from public.item_keys
             where item_id in (pg_temp.v7('old-deliv'), pg_temp.v7('old-pending'))),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('p-old')) $$,
  $$ values (true, 2::bigint, 1::bigint, 4::bigint, 2::bigint) $$,
  'avant la purge : old-deliv livré (gelé), cal-old a 2 items, 1 destinataire, 4 clés ; p-old a 2 clés');

set local role service_role;
create temporary table first_run as select * from public.run_maintenance_purges();
reset role;

select results_eq(
  $$ select audit_events, auth_attempts, released_pseudos, contact_invitations, contact_invitation_cooldowns,
            calendars, pending_items
     from first_run $$,
  $$ values (1::bigint, 1::bigint, 1::bigint, 1::bigint, 1::bigint, 1::bigint, 1::bigint) $$,
  'une ligne : un événement, un compteur, une réservation, une invitation, un délai, un calendrier, un item');

select ok(
  exists (
    select 1 from pg_locks as l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ExclusiveLock'
      and l.objsubid = 1
      and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('lueur.run_maintenance_purges', 0)
  ),
  'l''appel prend le verrou consultatif de transaction lueur.run_maintenance_purges');
select ok(
  pg_get_functiondef('public.run_maintenance_purges()'::regprocedure)
    ~ 'if not pg_catalog\.pg_try_advisory_xact_lock\([^;]*\) then\s+return;',
  'sans le verrou (appel simultané), la fonction sort sans rien faire ni rien renvoyer');

-- Calendrier supprimé il y a 25 h : tout est parti, item livré compris.
select results_eq(
  $$ select (select count(*) from public.calendars where id = pg_temp.v7('cal-old')),
            (select count(*) from public.calendar_recipients where calendar_id = pg_temp.v7('cal-old')),
            (select count(*) from public.items
             where id in (pg_temp.v7('old-deliv'), pg_temp.v7('old-pending'))),
            (select count(*) from public.item_keys
             where item_id in (pg_temp.v7('old-deliv'), pg_temp.v7('old-pending'))) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'calendrier supprimé il y a 25 h : purgé avec son destinataire, ses items (livré compris) et leurs clés');

-- Calendriers conservés.
select results_eq(
  $$ select c.id, c.deleted_at is not null,
            (select count(*) from public.calendar_recipients as r where r.calendar_id = c.id),
            (select count(*) from public.items as i where i.calendar_id = c.id)
     from public.calendars as c
     where c.id in (pg_temp.v7('cal-recent'), pg_temp.v7('cal-active'))
     order by c.id $$,
  $$ select id, deleted, recipients, items from (values
       (pg_temp.v7('cal-recent'), true, 1::bigint, 1::bigint),
       (pg_temp.v7('cal-active'), false, 1::bigint, 4::bigint)) as v (id, deleted, recipients, items)
     order by id $$,
  'calendrier supprimé il y a 23 h et calendrier actif conservés, avec destinataires et items');
select is((select count(*) from public.item_keys where item_id = pg_temp.v7('recent-item')), 2::bigint,
  'les clés de l''item du calendrier supprimé il y a 23 h sont conservées');

-- Items en attente.
select results_eq(
  $$ select (select count(*) from public.items where id = pg_temp.v7('p-old')),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('p-old')) $$,
  $$ values (0::bigint, 0::bigint) $$,
  'item en attente depuis 25 h : purgé avec ses clés');
select set_eq(
  $$ select id, status::text, revision from public.items where calendar_id = pg_temp.v7('cal-active') $$,
  $$ values (pg_temp.v7('p-new'), 'pending', 1), (pg_temp.v7('r-old'), 'ready', 1),
            (pg_temp.v7('p-replaced'), 'pending', 2), (pg_temp.v7('keep'), 'ready', 2) $$,
  'conservés : en attente depuis 1 h, prêt ancien, ancien remplacé il y a 1 h (updated_at), prêt remplacé');
select is((select count(*) from public.item_keys where item_id in (pg_temp.v7('p-new'), pg_temp.v7('r-old'))),
  4::bigint, 'les clés des items conservés restent');

-- Purges existantes : les lignes échues ont disparu.
select results_eq(
  $$ select (select count(*) from audit.audit_log where id = '0e000000-0000-7000-8000-000000003901'),
            (select count(*) from private.auth_attempts where subject_hash = sha256('039:old-attempt')),
            (select count(*) from private.released_pseudos where pseudo = 'purged39'),
            (select count(*) from public.contact_invitations where id = '0e000000-0000-7000-8000-000000003902'),
            (select count(*) from private.contact_invitation_cooldowns
             where inviter_id = pg_temp.u('bea') and invitee_id = pg_temp.u('alice')) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'purges existantes appelées : journal, compteur, réservation de pseudo, invitation close, délai échu');

-- Idempotence.
set local role service_role;
select results_eq(
  $$ select audit_events, auth_attempts, released_pseudos, contact_invitations, contact_invitation_cooldowns,
            calendars, pending_items
     from public.run_maintenance_purges() $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'second passage : plus rien à purger (idempotente)');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Fichiers orphelins
-- -----------------------------------------------------------------------------

select set_eq(
  $$ select * from pg_temp.orphans(500) $$,
  array[
    pg_temp.path('cal-active', 'keep', 1, 'photo'),
    pg_temp.path('cal-active', 'gone', 1, 'photo'),
    pg_temp.path('cal-old', 'old-deliv', 1, 'photo'),
    pg_temp.path('cal-old', 'old-deliv', 1, 'thumbnail'),
    'garbage.bin',
    'not-a-uuid/x/1/photo',
    upper(pg_temp.path('cal-active', 'keep', 2, 'photo'))
  ],
  'orphelins : révision remplacée, item retiré, calendrier purgé (photo et miniature), chemins inconnus');
select is_empty(
  format($$ select o from pg_temp.orphans(500) as o where o in (%L, %L, %L, %L, %L) $$,
         pg_temp.path('cal-active', 'keep', 2, 'photo'), pg_temp.path('cal-active', 'keep', 2, 'thumbnail'),
         pg_temp.path('cal-active', 'p-new', 1, 'photo'), pg_temp.path('cal-recent', 'recent-item', 1, 'photo'),
         pg_temp.path('cal-active', 'keep', 1, 'thumbnail')),
  'jamais désignés : révision actuelle (photo, miniature), item en attente, calendrier non encore purgé, '
  'fichier de moins d''1 h');
select is(
  (select count(*) from pg_temp.orphans(500) as o
   where o = 'garbage.bin'),
  1::bigint,
  'un fichier homonyme d''un autre bucket n''est pas désigné (un seul garbage.bin : celui de item-media)');

select is((select count(*) from pg_temp.orphans(2)), 2::bigint, 'borne : au plus p_limit noms (2)');
select is((select count(*) from pg_temp.orphans(1)), 1::bigint, 'borne : au plus p_limit noms (1)');

set local role service_role;
select throws_ok('select * from public.list_orphan_media(0)', '22023', 'paramètres invalides',
  'p_limit = 0 → 22023');
select throws_ok('select * from public.list_orphan_media(501)', '22023', 'paramètres invalides',
  'p_limit = 501 → 22023');
select throws_ok('select * from public.list_orphan_media(null)', '22023', 'paramètres invalides',
  'p_limit NULL → 22023');
select lives_ok('select * from public.list_orphan_media(500)', 'p_limit = 500 accepté');
reset role;

-- Deux cas ajoutés après coup (fichiers déposés ici, APRÈS les contrôles
-- d'ensemble ci-dessus, pour ne pas les modifier) :
--   - la photo de la révision ACTUELLE de keep, mais rangée sous un AUTRE
--     calendrier (cal-recent) : le chemin ne correspond à aucun item, elle
--     est orpheline (une comparaison sur l'item et la révision seuls la
--     garderait à tort) ;
--   - un objet sans date de création (created_at NULL) : jamais désigné,
--     la base ne désigne que ce qu'elle sait dater.
select pg_temp.put('item-media', pg_temp.path('cal-recent', 'keep', 2, 'photo'), interval '2 hours');
insert into storage.objects (bucket_id, name, created_at, metadata)
values ('item-media', 'undated-039.bin', null,
        jsonb_build_object('size', 100, 'mimetype', 'application/octet-stream'));
select is(
  (select count(*) from pg_temp.orphans(500) as o where o = pg_temp.path('cal-recent', 'keep', 2, 'photo')),
  1::bigint,
  'révision actuelle rangée sous un autre calendrier : désignée (le chemin entier compte, pas seulement l''item)');
select is(
  (select count(*) from pg_temp.orphans(500) as o where o = 'undated-039.bin'),
  0::bigint,
  'objet sans date de création : jamais désigné');

-- L'utilitaire de lecture du chemin : jamais d'erreur de conversion.
select results_eq(
  $$ select private.item_media_object_item_id(n)
     from unnest(array[
       pg_temp.path('cal-active', 'keep', 2, 'photo'),
       pg_temp.path('cal-active', 'keep', 12, 'thumbnail'),
       pg_temp.path('cal-active', 'keep', 2, 'original'),
       replace(pg_temp.path('cal-active', 'keep', 2, 'photo'), '/2/', '/02/'),
       replace(pg_temp.path('cal-active', 'keep', 2, 'photo'), '/2/', '/0/'),
       upper(pg_temp.path('cal-active', 'keep', 2, 'photo')),
       pg_temp.path('cal-active', 'keep', 2, 'photo') || '/x',
       'not-a-uuid/x/1/photo',
       '']) with ordinality as t (n, k)
     order by k $$,
  $$ values (pg_temp.v7('keep')), (pg_temp.v7('keep')), (null::uuid), (null::uuid), (null::uuid), (null::uuid),
            (null::uuid), (null::uuid), (null::uuid) $$,
  'item_media_object_item_id : identifiant pour la forme exacte, NULL pour tout autre nom (sans erreur)');

-- -----------------------------------------------------------------------------
-- 4. Compteur media_upload
-- -----------------------------------------------------------------------------

select ok('media_upload' = any (enum_range(null::private.auth_attempt_action)::text[]),
  'private.auth_attempt_action contient media_upload');
select results_eq(
  $$ select k::text, p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) as k,
          private.auth_attempt_policy('media_upload', k) as p
     order by 1 $$,
  $$ values ('identifier', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
            ('ip', 800, interval '24 hours', interval '24 hours', interval '24 hours') $$,
  'media_upload : 800 par 24 h, verrou de 24 h (règle par IP déclarée, jamais atteinte)');
select ok(
  private.server_auth_attempt_is_allowed('media_upload', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('media_upload', 'ip', false)
    and not private.server_auth_attempt_is_allowed('media_upload', 'identifier', true)
    and not private.server_auth_attempt_is_allowed('media_upload', 'ip', true),
  'liste fermée : media_upload par compte, en comptage seulement (jamais effacé, jamais par IP)');

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('media_upload', 'identifier', sha256('039:uploader')) $$,
  $$ values (true, null::timestamptz) $$,
  'premier dépôt : permis et compté');
reset role;
select is(
  (select attempt_count from private.auth_attempts
   where action::text = 'media_upload' and subject_kind = 'identifier' and subject_hash = sha256('039:uploader')),
  1, 'le dépôt est compté par compte');

-- 798 dépôts dans la fenêtre : le 799e est permis, le 800e permis et
-- verrouillant 24 h, le 801e refusé.
update private.auth_attempts set attempt_count = 798
where action::text = 'media_upload' and subject_kind = 'identifier' and subject_hash = sha256('039:uploader');

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('media_upload', 'identifier', sha256('039:uploader')) $$,
  $$ values (true, null::timestamptz) $$,
  '799e dépôt de la fenêtre : permis');
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('media_upload', 'identifier', sha256('039:uploader')) $$,
  $$ values (true, now() + interval '24 hours') $$,
  '800e dépôt : permis, et verrouille le compte 24 h');
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('media_upload', 'identifier', sha256('039:uploader')) $$,
  $$ values (false, now() + interval '24 hours') $$,
  '801e dépôt : refusé, sans allonger le verrou');
select throws_ok(
  $$ select public.clear_auth_attempts('media_upload', 'identifier', sha256('039:uploader')) $$,
  '22023', 'paramètres invalides', 'le compteur media_upload ne peut pas être effacé par une enveloppe');
select throws_ok(
  $$ select * from public.consume_auth_attempt('media_upload', 'ip', sha256('039:uploader')) $$,
  '22023', 'paramètres invalides', 'media_upload par IP : hors liste fermée');
reset role;

select results_eq(
  $$ select attempt_count, lockout_count, locked_until from private.auth_attempts
     where action::text = 'media_upload' and subject_kind = 'identifier' and subject_hash = sha256('039:uploader') $$,
  $$ values (0, 1, now() + interval '24 hours') $$,
  'état final : fenêtre remise à zéro, un verrouillage de 24 h, le refus n''a rien compté');

select * from finish();

rollback;
