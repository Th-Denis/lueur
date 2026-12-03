-- =============================================================================
-- Tests du stockage des fichiers chiffrés (pgTAP), migration
-- 20261130130000_calendars_items (étape 5b, ADR 0015) — partie 3 :
--   - bucket item-media : privé, taille maximale = enveloppe maximale
--     (celle d'une vidéo, 50 Mio + 41 octets, domaine
--     public.media_envelope_size, migration 20261213091000),
--     application/octet-stream seul ;
--   - aucune politique sur storage.objects : anon et authenticated (même
--     depuis un appareil vérifié) ne lisent ni n'écrivent aucun fichier ;
--   - chemin déterministe {calendar_id}/{item_id}/{revision}/photo|thumbnail ;
--   - public.mark_item_uploaded : arguments, session, item d'un autre compte,
--     fichiers absents, d'une mauvaise taille, d'un autre bucket ou d'une
--     autre révision (55000), révision périmée (40001), succès (ready),
--     idempotence, remplacement puis nouvelle confirmation, calendrier
--     supprimé.
-- Les lignes de storage.objects sont insérées directement (propriétaire de la
-- base), comme les écrirait l'API de stockage : la base ne vérifie que leur
-- présence, leur chemin et metadata->>'size'.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (expéditrice), bea
-- (destinataire), dan (sans relation). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(32);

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
grant execute on function pg_temp.u(text) to authenticated, service_role, anon;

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
grant execute on function pg_temp.v7(text) to authenticated, service_role, anon;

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

-- Chemin attendu, écrit indépendamment de private.item_media_object_name.
create function pg_temp.path(p_item text, p_revision integer, p_part text)
returns text
language sql
immutable
as $$
  select pg_temp.v7('cal')::text || '/' || pg_temp.v7(p_item)::text || '/' || p_revision || '/' || p_part;
$$;

-- Fichier déposé, comme l'écrirait l'API de stockage.
create function pg_temp.put(p_bucket text, p_name text, p_size bigint)
returns void
language sql
as $$
  insert into storage.objects (bucket_id, name, metadata)
  values (p_bucket, p_name, jsonb_build_object('size', p_size, 'mimetype', 'application/octet-stream'));
$$;

create function pg_temp.mark(p_name text, p_session text, p_item text, p_revision integer)
returns boolean
language sql
as $$
  select public.mark_item_uploaded(pg_temp.u(p_name), pg_temp.s(p_session), pg_temp.v7(p_item), p_revision);
$$;
grant execute on function pg_temp.mark(text, text, text, integer) to service_role;

create function pg_temp.status(p_item text)
returns text
language sql
stable
as $$
  select status::text || '@' || revision from public.items where id = pg_temp.v7(p_item);
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now() from unnest(array['alice', 'bea', 'dan']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris' from unnest(array['alice', 'bea', 'dan']) as n;
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice'));
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('alice', 'alice2', false);
select pg_temp.add_session('dan', 'dan1', true);

set local role service_role;
select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
                              pg_temp.b(1, 304), pg_temp.b(2, 64));
select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), pg_temp.u('bea'),
                                     1, pg_temp.b(3, 304), pg_temp.b(4, 64));
select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), pg_temp.v7('item'),
                          '2100-12-01 00:00:00', 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
                          array[pg_temp.u('alice'), pg_temp.u('bea')],
                          array[pg_temp.b(7, 80), pg_temp.b(7, 80)], array[pg_temp.b(8, 64), pg_temp.b(8, 64)]);
reset role;

-- -----------------------------------------------------------------------------
-- 1. Bucket et absence de politique
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'item-media' $$,
  $$ values (false, 52428841::bigint, array['application/octet-stream']) $$,
  'bucket item-media : privé, 50 Mio + 41 octets (vidéo, ADR 0037), application/octet-stream seul');
select is(
  (select file_size_limit from storage.buckets where id = 'item-media'),
  (select max(n)::bigint from generate_series(52428830::bigint, 52428850::bigint) as n
   where pg_input_is_valid(n::text, 'public.media_envelope_size')),
  'taille maximale du bucket = plus grande enveloppe acceptée par public.media_envelope_size');
select is(private.item_media_bucket(), 'item-media', 'private.item_media_bucket() désigne le bucket créé');
select is(private.item_media_object_name(pg_temp.v7('cal'), pg_temp.v7('item'), 1, 'photo'),
  pg_temp.path('item', 1, 'photo'), 'chemin de la photo : {calendar_id}/{item_id}/{revision}/photo');
select is(private.item_media_object_name(pg_temp.v7('cal'), pg_temp.v7('item'), 3, 'thumbnail'),
  pg_temp.path('item', 3, 'thumbnail'), 'chemin de la miniature : .../{revision}/thumbnail');
select is(private.item_media_object_name(pg_temp.v7('cal'), pg_temp.v7('item'), 1, '../x'), null,
  'aucun chemin pour un autre rôle de fichier');
select ok((select relrowsecurity from pg_class where oid = 'storage.objects'::regclass),
  'RLS activée sur storage.objects');
select is_empty(
  $$ select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' $$,
  'aucune politique sur storage.objects : aucun accès direct pour anon et authenticated');

select pg_temp.put('item-media', pg_temp.path('item', 1, 'photo'), 1000);

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('alice1'))::text, true);
select is_empty($$ select 1 from storage.objects where bucket_id = 'item-media' $$,
  'authenticated (appareil vérifié, expéditrice) ne lit aucun fichier du bucket');
select throws_ok(
  $$ insert into storage.objects (bucket_id, name, metadata)
     values ('item-media', pg_temp.v7('cal')::text || '/x/1/photo', '{"size": 41}') $$,
  '42501', null, 'authenticated ne dépose aucun fichier directement');
reset role;

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is_empty($$ select 1 from storage.objects where bucket_id = 'item-media' $$,
  'anon ne lit aucun fichier du bucket');
reset role;

-- -----------------------------------------------------------------------------
-- 2. mark_item_uploaded
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', null) $$,
  '22023', 'paramètres invalides', 'mark_item_uploaded : révision NULL → 22023');
select throws_ok($$ select pg_temp.mark('alice', 'alice2', 'item', 1) $$,
  '42501', 'opération non autorisée', 'mark_item_uploaded : appareil non vérifié → 42501');
select throws_ok($$ select pg_temp.mark('dan', 'dan1', 'item', 1) $$,
  'P0002', 'item introuvable', 'mark_item_uploaded : item d''un autre compte → P0002');
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 1) $$,
  '55000', 'envoi incomplet', 'mark_item_uploaded : miniature absente → 55000');
reset role;

select pg_temp.put('item-media', pg_temp.path('item', 1, 'thumbnail'), 99);
set local role service_role;
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 1) $$,
  '55000', 'envoi incomplet', 'mark_item_uploaded : miniature d''une autre taille que l''annoncée → 55000');
reset role;

-- Bonne taille, mais dans un autre bucket.
insert into storage.buckets (id, name, public) values ('other-bucket', 'other-bucket', false);
select pg_temp.put('other-bucket', pg_temp.path('item', 1, 'thumbnail'), 100);
set local role service_role;
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 1) $$,
  '55000', 'envoi incomplet', 'mark_item_uploaded : fichier dans un autre bucket ignoré → 55000');
reset role;

-- Bonne taille, mais pour une autre révision.
select pg_temp.put('item-media', pg_temp.path('item', 2, 'thumbnail'), 100);
set local role service_role;
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 1) $$,
  '55000', 'envoi incomplet', 'mark_item_uploaded : fichier d''une autre révision ignoré → 55000');
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 2) $$,
  '40001', 'données périmées', 'mark_item_uploaded : révision qui n''est pas l''actuelle → 40001');
reset role;
select is(pg_temp.status('item'), 'pending@1', 'après les refus, l''item reste en attente');

select pg_temp.put('item-media', pg_temp.path('item', 1, 'thumbnail') || '.bak', 100);
update storage.objects set metadata = jsonb_build_object('size', 100)
where bucket_id = 'item-media' and name = pg_temp.path('item', 1, 'thumbnail');

set local role service_role;
select is(pg_temp.mark('alice', 'alice1', 'item', 1), true,
  'mark_item_uploaded : deux fichiers aux tailles annoncées → true');
select is(pg_temp.mark('alice', 'alice1', 'item', 1), false,
  'mark_item_uploaded : déjà prêt → false (idempotente)');
reset role;
select is(pg_temp.status('item'), 'ready@1', 'l''item est prêt (révision 1)');

-- Remplacement : révision 2 en attente ; les fichiers de la révision 1 ne la
-- confirment pas.
set local role service_role;
select is(
  public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('item'), 2,
    'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
    array[pg_temp.u('alice'), pg_temp.u('bea')], array[pg_temp.b(11, 80), pg_temp.b(11, 80)],
    array[pg_temp.b(12, 64), pg_temp.b(12, 64)]),
  1, 'replace_item_media : ancienne révision 1 renvoyée (fichiers à purger)');
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 1) $$,
  '40001', 'données périmées', 'mark_item_uploaded : confirmer l''ancienne révision → 40001');
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 2) $$,
  '55000', 'envoi incomplet', 'mark_item_uploaded : fichiers de la révision 2 absents → 55000');
reset role;

select pg_temp.put('item-media', pg_temp.path('item', 2, 'photo'), 2000);
update storage.objects set metadata = jsonb_build_object('size', 200)
where bucket_id = 'item-media' and name = pg_temp.path('item', 2, 'thumbnail');
set local role service_role;
select is(pg_temp.mark('alice', 'alice1', 'item', 2), true, 'mark_item_uploaded : révision 2 confirmée');
reset role;
select is(pg_temp.status('item'), 'ready@2', 'l''item est prêt (révision 2)');
select is(
  (select count(*) from public.item_keys where item_id = pg_temp.v7('item') and item_revision = 2),
  2::bigint, 'les clés de la révision 2 sont en place');

-- Calendrier supprimé : la confirmation est refusée.
set local role service_role;
select is(public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('item'), 3,
    'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
    array[pg_temp.u('alice'), pg_temp.u('bea')], array[pg_temp.b(11, 80), pg_temp.b(11, 80)],
    array[pg_temp.b(12, 64), pg_temp.b(12, 64)]),
  2, 'replace_item_media : révision 3 en attente');
select is(public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal')), true,
  'calendrier supprimé logiquement');
select throws_ok($$ select pg_temp.mark('alice', 'alice1', 'item', 3) $$,
  'P0002', 'item introuvable', 'mark_item_uploaded : calendrier supprimé → P0002');
reset role;

select * from finish();

rollback;
