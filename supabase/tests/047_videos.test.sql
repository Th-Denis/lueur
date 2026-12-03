-- =============================================================================
-- Tests des vidéos courtes (pgTAP), ADR 0037 (D1 et D3), migrations
-- 20261213090000_media_type_video et 20261213091000_video_media_sizes :
--   1. type et bornes : valeur video de public.media_type ; domaine
--      public.media_envelope_size de 41 à 52 428 841 ;
--      private.item_media_sizes_are_valid (IMMUTABLE, aucun EXECUTE pour les
--      rôles de l'API) ; contrainte items_media_sizes_check (photo et
--      miniature 26 214 441 au plus, vidéo 52 428 841), y compris pour une
--      écriture directe du propriétaire de la base ;
--   2. public.create_item : vidéo acceptée jusqu'à la borne, refusée au-delà
--      (22023) ; photo au-delà de 25 Mio + 41 refusée ; miniature au-delà
--      refusée, même pour une vidéo ; type inconnu refusé ; une création
--      refusée ne consomme pas le compteur item_upload ;
--   3. public.replace_item_media : photo → vidéo et vidéo → photo ; bornes
--      selon le NOUVEAU type ; p_media_type NULL ou inconnu (22023) ; rejeu
--      d'une révision (40001) ; gel inchangé (55000, type inchangé) ;
--      ancienne signature supprimée ;
--   4. trigger private.items_apply_rules : media_type immuable hors
--      remplacement (à révision égale, avec la confirmation, avec la pose de
--      first_delivered_at, avec un saut de révision : 42501) ;
--   5. autorisations : anon et authenticated sans EXECUTE sur la nouvelle
--      signature (et 42501 à l'appel) ; un autre compte reçoit P0002 et ne
--      change pas le type ; session d'un autre compte : 42501 ;
--   6. stockage : un fichier vidéo à la borne confirme l'envoi
--      (public.mark_item_uploaded).
--
-- Comptes fictifs : identifiant = md5('user:' || nom)::uuid, session =
-- md5('session:' || code)::uuid (comme 032 et 042). alice (propriétaire),
-- bea (contact d'alice, destinataire), dan (sans relation, appareil vérifié).
-- Calendriers et items : UUID v7 dérivés d'un code. Transaction annulée à la
-- fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(54);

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
grant execute on function pg_temp.u(text) to service_role, anon, authenticated;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to service_role, anon, authenticated;

-- UUID v7 (version 7, variante 10) dérivé d'un code.
create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to service_role, anon, authenticated;

-- Octets fictifs : p_byte répété p_length fois.
create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to service_role, anon, authenticated;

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

create function pg_temp.add_user(p_name text)
returns void
language sql
as $$
  insert into auth.users (id, email, email_confirmed_at) values (pg_temp.u(p_name), p_name || '@example.test', now());
  insert into public.profiles (user_id, pseudo, timezone) values (pg_temp.u(p_name), p_name, 'Europe/Paris');
$$;

-- Clés de l'ensemble exact {alice, bea}.
create function pg_temp.members()
returns uuid[]
language sql
immutable
as $$
  select array[pg_temp.u('alice'), pg_temp.u('bea')];
$$;
grant execute on function pg_temp.members() to service_role, anon, authenticated;

create function pg_temp.repeat_bytes(p_byte integer, p_length integer)
returns bytea[]
language sql
immutable
as $$
  select array[pg_temp.b(p_byte, p_length), pg_temp.b(p_byte, p_length)];
$$;
grant execute on function pg_temp.repeat_bytes(integer, integer) to service_role, anon, authenticated;

-- Création par alice dans cal-1 (date future par défaut : case fermée).
create function pg_temp.create_item(p_item text, p_media_type text, p_size bigint, p_thumbnail_size bigint,
                                    p_reveal timestamp default '2099-12-24 08:00:00')
returns void
language sql
as $$
  select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7(p_item),
                            p_reveal, p_media_type, pg_temp.b(5, 32), pg_temp.b(6, 32), p_size, p_thumbnail_size,
                            pg_temp.members(), pg_temp.repeat_bytes(7, 80), pg_temp.repeat_bytes(8, 64));
$$;
grant execute on function pg_temp.create_item(text, text, bigint, bigint, timestamp) to service_role;

-- Remplacement par p_name depuis p_session (alice par défaut).
create function pg_temp.replace_item(p_item text, p_revision integer, p_media_type text, p_size bigint,
                                     p_thumbnail_size bigint, p_name text default 'alice',
                                     p_session text default 'alice1')
returns integer
language sql
as $$
  select public.replace_item_media(pg_temp.u(p_name), pg_temp.s(p_session), pg_temp.v7(p_item), p_revision,
                                   p_media_type, pg_temp.b(9, 32), pg_temp.b(10, 32), p_size, p_thumbnail_size,
                                   pg_temp.members(), pg_temp.repeat_bytes(11, 80), pg_temp.repeat_bytes(12, 64));
$$;
grant execute on function pg_temp.replace_item(text, integer, text, bigint, bigint, text, text)
  to service_role, anon, authenticated;

-- Type, révision et état d'un item (lecture du propriétaire de la base).
create function pg_temp.state(p_item text)
returns text
language sql
stable
as $$
  select i.media_type::text || '@' || i.revision || ':' || i.status::text || ':' || i.photo_size
  from public.items as i where i.id = pg_temp.v7(p_item);
$$;

-- Compteur item_upload d'alice.
create function pg_temp.upload_attempts()
returns integer
language sql
stable
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action = 'item_upload' and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(pg_temp.u('alice')))
  ), 0);
$$;

-- Insertion directe (propriétaire de la base), pour la contrainte seule.
create function pg_temp.direct_item(p_item text, p_media_type text, p_size bigint, p_thumbnail_size bigint)
returns void
language sql
as $$
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7('cal-1'), pg_temp.u('alice'), '2099-01-01', p_media_type::public.media_type,
          pg_temp.b(5, 32), pg_temp.b(6, 32), p_size, p_thumbnail_size);
$$;

-- Fichier déposé, comme l'écrirait l'API de stockage.
create function pg_temp.put(p_item text, p_revision integer, p_part text, p_size bigint)
returns void
language sql
as $$
  insert into storage.objects (bucket_id, name, metadata)
  values ('item-media',
          pg_temp.v7('cal-1')::text || '/' || pg_temp.v7(p_item)::text || '/' || p_revision || '/' || p_part,
          jsonb_build_object('size', p_size, 'mimetype', 'application/octet-stream'));
$$;

select pg_temp.add_user(n) from unnest(array['alice', 'bea', 'dan']) as n;
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice'));
select pg_temp.add_session('alice', 'alice1');
select pg_temp.add_session('dan', 'dan1');

select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.b(1, 304),
                              pg_temp.b(2, 64));
select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'),
                                     pg_temp.u('bea'), 1, pg_temp.b(3, 304), pg_temp.b(4, 64));

-- -----------------------------------------------------------------------------
-- 1. Type et bornes
-- -----------------------------------------------------------------------------

select is(enum_range(null::public.media_type)::text, '{photo,video}', 'public.media_type : photo et video');
select ok(
  pg_input_is_valid('52428841', 'public.media_envelope_size')
  and not pg_input_is_valid('52428842', 'public.media_envelope_size')
  and pg_input_is_valid('41', 'public.media_envelope_size')
  and not pg_input_is_valid('40', 'public.media_envelope_size'),
  'public.media_envelope_size : de 41 à 52 428 841 (50 Mio + 41)');
select is(
  (select p.provolatile::text from pg_proc as p
   where p.oid = 'private.item_media_sizes_are_valid(public.media_type, bigint, bigint)'::regprocedure),
  'i', 'private.item_media_sizes_are_valid est IMMUTABLE');
select ok(
  not has_function_privilege('anon', 'private.item_media_sizes_are_valid(public.media_type, bigint, bigint)', 'execute')
  and not has_function_privilege('authenticated',
                                 'private.item_media_sizes_are_valid(public.media_type, bigint, bigint)', 'execute')
  and not has_function_privilege('service_role',
                                 'private.item_media_sizes_are_valid(public.media_type, bigint, bigint)', 'execute'),
  'private.item_media_sizes_are_valid : aucun EXECUTE pour anon, authenticated ni service_role');
select results_eq(
  $$ select private.item_media_sizes_are_valid(t::public.media_type, p, m)
     from (values ('photo', 26214441::bigint, 26214441::bigint), ('photo', 26214442, 100),
                  ('photo', 1000, 26214442), ('video', 52428841, 26214441), ('video', 52428841, 26214442))
          as v (t, p, m) $$,
  $$ values (true), (false), (false), (true), (false) $$,
  'borne par type : photo et miniature 26 214 441, vidéo 52 428 841');
select ok(
  exists (select 1 from pg_constraint as k
          where k.conrelid = 'public.items'::regclass and k.conname = 'items_media_sizes_check' and k.contype = 'c'),
  'contrainte items_media_sizes_check présente sur public.items');

-- Écritures directes (propriétaire de la base) : la contrainte suffit.
select lives_ok($$ select pg_temp.direct_item('d-video-max', 'video', 52428841, 26214441) $$,
  'insertion directe : vidéo de 52 428 841 octets et miniature de 26 214 441 acceptées');
select throws_ok($$ select pg_temp.direct_item('d-photo-big', 'photo', 26214442, 100) $$, '23514', null,
  'insertion directe : photo de 26 214 442 octets refusée (23514)');
select throws_ok($$ select pg_temp.direct_item('d-video-thumb', 'video', 1000, 26214442) $$, '23514', null,
  'insertion directe : miniature de 26 214 442 octets refusée, même pour une vidéo (23514)');
select throws_ok($$ select pg_temp.direct_item('d-video-big', 'video', 52428842, 100) $$, '23514', null,
  'insertion directe : vidéo de 52 428 842 octets refusée (domaine, 23514)');
delete from public.items where id = pg_temp.v7('d-video-max');

-- -----------------------------------------------------------------------------
-- 2. Création
-- -----------------------------------------------------------------------------

create temporary table attempts_before on commit drop as select pg_temp.upload_attempts() as n;

set local role service_role;
select throws_ok($$ select pg_temp.create_item('v-big', 'video', 52428842, 100) $$,
  '22023', 'paramètres invalides', 'create_item : vidéo de 52 428 842 octets → 22023');
select throws_ok($$ select pg_temp.create_item('p-big', 'photo', 26214442, 100) $$,
  '22023', 'paramètres invalides', 'create_item : photo de 26 214 442 octets (au-delà de 25 Mio + 41) → 22023');
select throws_ok($$ select pg_temp.create_item('v-thumb', 'video', 1000, 26214442) $$,
  '22023', 'paramètres invalides', 'create_item : miniature de 26 214 442 octets d''une vidéo → 22023');
select throws_ok($$ select pg_temp.create_item('a-1', 'audio', 1000, 100) $$,
  '22023', 'paramètres invalides', 'create_item : type inconnu (audio) → 22023');
reset role;

select is(pg_temp.upload_attempts(), (select n from attempts_before),
  'create_item : les créations refusées ne consomment pas le compteur item_upload');
select is((select count(*) from public.items where calendar_id = pg_temp.v7('cal-1')), 0::bigint,
  'create_item : aucune ligne écrite par les créations refusées');

set local role service_role;
select lives_ok($$ select pg_temp.create_item('v-max', 'video', 52428841, 26214441) $$,
  'create_item : vidéo de 52 428 841 octets (50 Mio + 41) et miniature de 26 214 441 acceptées');
select lives_ok($$ select pg_temp.create_item('p-max', 'photo', 26214441, 26214441) $$,
  'create_item : photo de 26 214 441 octets acceptée (borne incluse)');
reset role;

select is(pg_temp.state('v-max'), 'video@1:pending:52428841', 'create_item : item vidéo en révision 1, pending');
select is(pg_temp.state('p-max'), 'photo@1:pending:26214441', 'create_item : item photo en révision 1, pending');
select is(
  (select count(*) from public.item_keys where item_id = pg_temp.v7('v-max') and item_revision = 1),
  2::bigint, 'create_item : clés de la vidéo pour alice et bea');

-- -----------------------------------------------------------------------------
-- 3. Remplacement : changement de type
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.replace_item('p-max', 2, 'video', 52428841, 200), 1,
  'replace_item_media : photo → vidéo (52 428 841 octets), renvoie l''ancienne révision 1');
reset role;
select is(pg_temp.state('p-max'), 'video@2:pending:52428841', 'photo → vidéo : type video, révision 2, pending');
select is(
  (select count(*) from public.item_keys where item_id = pg_temp.v7('p-max') and item_revision = 2),
  2::bigint, 'photo → vidéo : nouvelles clés de la révision 2');

set local role service_role;
select is(pg_temp.replace_item('p-max', 3, 'photo', 2000, 200), 2,
  'replace_item_media : vidéo → photo, renvoie l''ancienne révision 2');
reset role;
select is(pg_temp.state('p-max'), 'photo@3:pending:2000', 'vidéo → photo : type photo, révision 3, pending');

set local role service_role;
select is(pg_temp.replace_item('v-max', 2, 'video', 3000, 300), 1,
  'replace_item_media : vidéo → vidéo (type inchangé) permis');
-- Bornes selon le NOUVEAU type.
select throws_ok($$ select pg_temp.replace_item('p-max', 4, 'photo', 26214442, 200) $$,
  '22023', 'paramètres invalides', 'replace_item_media : photo de 26 214 442 octets → 22023');
select throws_ok($$ select pg_temp.replace_item('v-max', 3, 'photo', 52428841, 200) $$,
  '22023', 'paramètres invalides', 'replace_item_media : vidéo → photo avec la taille d''une vidéo → 22023');
select throws_ok($$ select pg_temp.replace_item('p-max', 4, 'video', 52428842, 200) $$,
  '22023', 'paramètres invalides', 'replace_item_media : vidéo de 52 428 842 octets → 22023');
select throws_ok($$ select pg_temp.replace_item('p-max', 4, 'video', 1000, 26214442) $$,
  '22023', 'paramètres invalides', 'replace_item_media : miniature de 26 214 442 octets d''une vidéo → 22023');
select throws_ok($$ select pg_temp.replace_item('p-max', 4, null, 1000, 100) $$,
  '22023', 'paramètres invalides', 'replace_item_media : p_media_type NULL → 22023');
select throws_ok($$ select pg_temp.replace_item('p-max', 4, 'audio', 1000, 100) $$,
  '22023', 'paramètres invalides', 'replace_item_media : type inconnu (audio) → 22023');
-- Rejeu : la révision 3 est déjà l'actuelle.
select throws_ok($$ select pg_temp.replace_item('p-max', 3, 'video', 1000, 100) $$,
  '40001', 'données périmées', 'replace_item_media : rejeu de la révision 3 avec un autre type → 40001');
reset role;
select is(pg_temp.state('p-max'), 'photo@3:pending:2000', 'remplacements refusés : type, révision et taille inchangés');

select ok(
  to_regprocedure('public.replace_item_media(uuid, uuid, uuid, integer, bytea, bytea, bigint, bigint, uuid[], '
                  'bytea[], bytea[])') is null,
  'replace_item_media : l''ancienne signature (sans p_media_type) n''existe plus');

-- Gel : un item prêt dont la case est ouverte pour bea (date passée) ne
-- change pas de type.
set local role service_role;
select pg_temp.create_item('p-open', 'photo', 1000, 100, '2026-01-01 08:00:00');
reset role;
update public.items set status = 'ready' where id = pg_temp.v7('p-open');
set local role service_role;
select throws_ok($$ select pg_temp.replace_item('p-open', 2, 'video', 1000, 100) $$,
  '55000', 'case déjà ouverte', 'replace_item_media : case ouverte (gel) → 55000, même pour changer de type');
reset role;
select is(pg_temp.state('p-open'), 'photo@1:ready:1000', 'gel : type et révision inchangés');

-- -----------------------------------------------------------------------------
-- 4. Trigger : media_type immuable hors remplacement
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ update public.items set media_type = 'video' where id = pg_temp.v7('p-max') $$,
  '42501', null, 'trigger : media_type changé à révision égale → 42501');
select throws_ok(
  $$ update public.items set media_type = 'video', status = 'ready' where id = pg_temp.v7('p-max') $$,
  '42501', null, 'trigger : media_type changé avec la confirmation de l''envoi → 42501');
select throws_ok(
  $$ update public.items set media_type = 'video', revision = 5 where id = pg_temp.v7('p-max') $$,
  '42501', null, 'trigger : media_type changé avec un saut de révision (3 → 5) → 42501');
select throws_ok(
  $$ update public.items set media_type = 'video', first_delivered_at = now() where id = pg_temp.v7('p-open') $$,
  '42501', null, 'trigger : media_type changé avec la pose de first_delivered_at → 42501');
select is(pg_temp.state('p-max'), 'photo@3:pending:2000', 'trigger : p-max inchangé');
-- Clés de la révision 3 retirées d'abord, comme le fait replace_item_media
-- (clé étrangère (item_id, item_revision) en ON UPDATE RESTRICT).
delete from public.item_keys where item_id = pg_temp.v7('p-max');
select lives_ok(
  $$ update public.items set media_type = 'video', revision = 4, status = 'pending' where id = pg_temp.v7('p-max') $$,
  'trigger : media_type changé par le chemin du remplacement (révision + 1, pending) permis');
select is(pg_temp.state('p-max'), 'video@4:pending:2000', 'trigger : type video en révision 4');

-- -----------------------------------------------------------------------------
-- 5. Autorisations
-- -----------------------------------------------------------------------------

select ok(
  not has_function_privilege('anon',
    'public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])',
    'execute')
  and not has_function_privilege('authenticated',
    'public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])',
    'execute')
  and has_function_privilege('service_role',
    'public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])',
    'execute'),
  'replace_item_media (nouvelle signature) : EXECUTE pour service_role seulement');

set local role anon;
select throws_ok($$ select pg_temp.replace_item('v-max', 3, 'photo', 1000, 100) $$,
  '42501', null, 'anon ne peut pas appeler replace_item_media (changement de type)');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('alice1'))::text,
  true);
select throws_ok($$ select pg_temp.replace_item('v-max', 3, 'photo', 1000, 100) $$,
  '42501', null, 'authenticated (alice elle-même) ne peut pas appeler replace_item_media directement');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select pg_temp.replace_item('v-max', 3, 'photo', 1000, 100, 'dan', 'dan1') $$,
  'P0002', 'item introuvable', 'replace_item_media : item d''alice par dan → P0002');
select throws_ok($$ select pg_temp.replace_item('v-max', 3, 'photo', 1000, 100, 'alice', 'dan1') $$,
  '42501', 'opération non autorisée', 'replace_item_media : alice avec la session de dan → 42501');
reset role;
select is(pg_temp.state('v-max'), 'video@2:pending:3000', 'autre compte : type et révision de v-max inchangés');

-- -----------------------------------------------------------------------------
-- 6. Stockage : un fichier vidéo à la borne confirme l'envoi
-- -----------------------------------------------------------------------------

set local role service_role;
select pg_temp.create_item('v-up', 'video', 52428841, 26214441);
reset role;
select pg_temp.put('v-up', 1, 'photo', 52428841);
select pg_temp.put('v-up', 1, 'thumbnail', 26214441);
set local role service_role;
select is(public.mark_item_uploaded(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('v-up'), 1), true,
  'mark_item_uploaded : vidéo de 52 428 841 octets confirmée');
reset role;
select is(pg_temp.state('v-up'), 'video@1:ready:52428841', 'vidéo prête');
select is((select file_size_limit from storage.buckets where id = 'item-media'), 52428841::bigint,
  'bucket item-media : limite de 52 428 841 octets');

select * from finish();
rollback;
