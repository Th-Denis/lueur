-- =============================================================================
-- Tests des calendriers et des items (pgTAP), migration
-- 20261130130000_calendars_items (étape 5b, ADR 0015) — partie 1 :
--   - structure : tables, clés primaires, clés étrangères composites et leurs
--     règles ON DELETE / ON UPDATE, domaines, triggers, RLS, bucket ;
--   - contraintes du format v1 : titre scellé de 304 octets, signature de 64,
--     empreinte de 32, clé enveloppée de 80, tailles d'enveloppe (41 à
--     26 214 441), reveal_local à la seconde entière et dans [2020, 2101),
--     UUID v7 ;
--   - règles des triggers (tous rôles) : calendrier, destinataire, item, clé ;
--   - droits : SELECT seul pour authenticated, rien pour service_role sur les
--     tables ; EXECUTE des dix fonctions d'écriture pour service_role seul
--     (déclaré, et appel réel refusé à authenticated ; anon : 008) ;
--   - fonctions d'écriture : arguments (22023), appareil non vérifié ou
--     session d'un autre compte (42501), introuvable (P0002), données
--     périmées (40001), plafonds (50 calendriers actifs, 30 destinataires,
--     200 items) et compteur item_upload (23514), ensemble EXACT des clés,
--     journal, idempotence ;
--   - cascade : retrait d'un contact → destinataire et ses clés retirés, clés
--     de l'expéditeur intactes.
-- RLS, fuseaux, gel et cases : 033 ; stockage et confirmation de l'envoi : 034.
--
-- Comptes fictifs : identifiant = md5('user:' || nom)::uuid, session =
-- md5('session:' || code)::uuid (comme 031). alice (propriétaire), bea et
-- chloe (contacts d'alice), dan (sans relation avec alice). Calendriers et
-- items : UUID v7 dérivés d'un code. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(166);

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

-- UUID v7 (version 7, variante 10) dérivé d'un code : identifiant fourni par
-- le client pour un calendrier ou un item.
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

-- Octets fictifs : p_byte répété p_length fois.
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

-- Comptes et contacts (deux sens).
create function pg_temp.add_user(p_name text, p_timezone text default 'Europe/Paris')
returns void
language sql
as $$
  insert into auth.users (id, email, email_confirmed_at) values (pg_temp.u(p_name), p_name || '@example.test', now());
  insert into public.profiles (user_id, pseudo, timezone) values (pg_temp.u(p_name), p_name, p_timezone);
$$;

create function pg_temp.link(p_a text, p_b text)
returns void
language sql
as $$
  insert into public.contacts (owner_id, contact_id) values
    (pg_temp.u(p_a), pg_temp.u(p_b)), (pg_temp.u(p_b), pg_temp.u(p_a));
$$;

-- Appels des fonctions d'écriture avec des valeurs valides par défaut.
create function pg_temp.create_calendar(p_owner text, p_session text, p_calendar text)
returns void
language sql
as $$
  select public.create_calendar(pg_temp.u(p_owner), pg_temp.s(p_session), pg_temp.v7(p_calendar),
                                pg_temp.b(1, 304), pg_temp.b(2, 64));
$$;
grant execute on function pg_temp.create_calendar(text, text, text) to authenticated, service_role;

create function pg_temp.add_recipient(p_owner text, p_session text, p_calendar text, p_recipient text,
                                      p_revision integer default 1)
returns boolean
language sql
as $$
  select public.add_calendar_recipient(pg_temp.u(p_owner), pg_temp.s(p_session), pg_temp.v7(p_calendar),
                                       pg_temp.u(p_recipient), p_revision, pg_temp.b(3, 304), pg_temp.b(4, 64));
$$;
grant execute on function pg_temp.add_recipient(text, text, text, text, integer) to service_role;

create function pg_temp.members(p_names text[])
returns uuid[]
language sql
immutable
as $$
  select array_agg(pg_temp.u(n) order by n) from unnest(p_names) as n;
$$;
grant execute on function pg_temp.members(text[]) to service_role;

create function pg_temp.repeat_bytes(p_byte integer, p_length integer, p_count integer)
returns bytea[]
language sql
immutable
as $$
  select array_agg(pg_temp.b(p_byte, p_length)) from generate_series(1, p_count);
$$;
grant execute on function pg_temp.repeat_bytes(integer, integer, integer) to service_role;

create function pg_temp.create_item(p_owner text, p_session text, p_calendar text, p_item text,
                                    p_members text[], p_reveal timestamp default '2026-12-01 00:00:00')
returns void
language sql
as $$
  select public.create_item(pg_temp.u(p_owner), pg_temp.s(p_session), pg_temp.v7(p_calendar), pg_temp.v7(p_item),
                            p_reveal, 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
                            pg_temp.members(p_members), pg_temp.repeat_bytes(7, 80, cardinality(p_members)),
                            pg_temp.repeat_bytes(8, 64, cardinality(p_members)));
$$;
grant execute on function pg_temp.create_item(text, text, text, text, text[], timestamp) to service_role;

create function pg_temp.replace_item(p_owner text, p_session text, p_item text, p_revision integer,
                                     p_members text[])
returns integer
language sql
as $$
  select public.replace_item_media(pg_temp.u(p_owner), pg_temp.s(p_session), pg_temp.v7(p_item), p_revision,
                                   'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
                                   pg_temp.members(p_members), pg_temp.repeat_bytes(11, 80, cardinality(p_members)),
                                   pg_temp.repeat_bytes(12, 64, cardinality(p_members)));
$$;
grant execute on function pg_temp.replace_item(text, text, text, integer, text[]) to service_role;

-- Nombre d'événements du journal (action, acteur, cible).
create function pg_temp.events(p_action text, p_actor text, p_target uuid)
returns bigint
language sql
stable
as $$
  select count(*) from audit.audit_log as l
  where l.action::text = p_action and l.actor_id = pg_temp.u(p_actor) and l.target_id = p_target;
$$;

-- Compteur item_upload d'un compte (nombre de tentatives de la fenêtre).
create function pg_temp.upload_attempts(p_name text)
returns integer
language sql
stable
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action = 'item_upload' and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(pg_temp.u(p_name)))
  ), 0);
$$;

select pg_temp.add_user(n) from unnest(array['alice', 'bea', 'chloe', 'dan']) as n;
select pg_temp.link('alice', 'bea');
select pg_temp.link('alice', 'chloe');

-- alice1 : appareil vérifié ; alice2 : appareil non vérifié.
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('alice', 'alice2', false);
select pg_temp.add_session(n, n || '1', true) from unnest(array['bea', 'chloe', 'dan']) as n;

-- -----------------------------------------------------------------------------
-- 1. Structure
-- -----------------------------------------------------------------------------

select has_table('public', 'calendars', 'la table public.calendars existe');
select has_table('public', 'calendar_recipients', 'la table public.calendar_recipients existe');
select has_table('public', 'items', 'la table public.items existe');
select has_table('public', 'item_keys', 'la table public.item_keys existe');

select col_is_pk('public', 'calendar_recipients', array['calendar_id', 'recipient_id'],
  'calendar_recipients : clé primaire (calendar_id, recipient_id)');
select col_is_pk('public', 'item_keys', array['item_id', 'recipient_id'],
  'item_keys : clé primaire (item_id, recipient_id)');

select col_type_is('public', 'items', 'reveal_local', 'reveal_local_timestamp',
  'items.reveal_local est du domaine reveal_local_timestamp (timestamp sans fuseau)');
select is(
  (select format_type(t.typbasetype, null) from pg_type as t where t.oid = 'public.reveal_local_timestamp'::regtype),
  'timestamp without time zone',
  'le domaine reveal_local_timestamp repose sur timestamp without time zone');

-- Clés étrangères : colonnes, cible et règles (a = no action, r = restrict,
-- c = cascade).
select results_eq(
  $$ select k.conname::text collate "default", k.confdeltype::text collate "default",
            k.confupdtype::text collate "default",
            k.confrelid::regclass::text collate "default"
     from pg_constraint as k
     where k.contype = 'f'
       and k.conrelid in ('public.calendars'::regclass, 'public.calendar_recipients'::regclass,
                          'public.items'::regclass, 'public.item_keys'::regclass)
     order by k.conname $$,
  $$ values ('calendar_recipients_calendar_id_owner_id_fkey', 'c', 'a', 'calendars'),
            ('calendar_recipients_owner_id_recipient_id_fkey', 'c', 'a', 'contacts'),
            ('calendars_owner_id_fkey', 'c', 'a', 'profiles'),
            ('item_keys_item_id_item_revision_fkey', 'c', 'r', 'items'),
            ('item_keys_recipient_id_fkey', 'c', 'a', 'profiles'),
            ('items_calendar_id_sender_id_fkey', 'c', 'a', 'calendars') $$,
  'clés étrangères : cibles et règles ON DELETE CASCADE, ON UPDATE RESTRICT pour la révision des clés'
);
select fk_ok('public', 'calendar_recipients', array['owner_id', 'recipient_id'],
             'public', 'contacts', array['owner_id', 'contact_id'],
  'destinataire = contact du propriétaire (clé étrangère composite)');
select fk_ok('public', 'items', array['calendar_id', 'sender_id'],
             'public', 'calendars', array['id', 'owner_id'],
  'expéditeur = propriétaire du calendrier (clé étrangère composite)');
select fk_ok('public', 'item_keys', array['item_id', 'item_revision'],
             'public', 'items', array['id', 'revision'],
  'clé = révision actuelle de l''item (clé étrangère composite)');

select has_index('public', 'items', 'items_calendar_id_reveal_local_idx', array['calendar_id', 'reveal_local'],
  'index des cases d''un calendrier par date');
select has_index('public', 'calendar_recipients', 'calendar_recipients_recipient_id_owner_id_idx',
  array['recipient_id', 'owner_id'], 'index des calendriers reçus');
select has_index('public', 'item_keys', 'item_keys_recipient_id_idx', array['recipient_id'],
  'index des clés d''un compte');
select has_index('public', 'calendars', 'calendars_owner_id_idx', array['owner_id'],
  'index des calendriers d''un compte');

select results_eq(
  $$ select enum_range(null::public.media_type)::text, enum_range(null::public.audience_type)::text,
            enum_range(null::public.calendar_visibility)::text, enum_range(null::public.item_status)::text $$,
  $$ values ('{photo,video}', '{direct}', '{private}', '{pending,ready}') $$,
  'enums : media_type photo et video (ADR 0037) ; une seule valeur pour audience_type et calendar_visibility ; '
  'item_status pending, ready'
);

select ok(
  (select bool_and(c.relrowsecurity) from pg_class as c
   where c.oid in ('public.calendars'::regclass, 'public.calendar_recipients'::regclass,
                   'public.items'::regclass, 'public.item_keys'::regclass)),
  'RLS activée sur les quatre tables'
);

select set_eq(
  $$ select tgrelid::regclass::text || '.' || tgname from pg_trigger
     where not tgisinternal
       and tgrelid in ('public.calendars'::regclass, 'public.calendar_recipients'::regclass,
                       'public.items'::regclass, 'public.item_keys'::regclass) $$,
  array['calendars.apply_rules', 'calendars.set_updated_at', 'calendar_recipients.apply_rules',
        'calendar_recipients.set_updated_at', 'calendar_recipients.remove_item_keys', 'items.apply_rules',
        'items.set_updated_at', 'items.remove_reactions_on_replace', 'items.remove_views_on_replace',
        'item_keys.apply_rules'],
  'triggers des quatre tables (remove_reactions_on_replace : migration 20261212090000, ADR 0036 ; '
    || 'remove_views_on_replace : migration 20261214090000, ADR 0038)'
);

-- -----------------------------------------------------------------------------
-- 2. Droits
-- -----------------------------------------------------------------------------

-- has_any_column_privilege : depuis l'étape 6 (migration 20261201090000),
-- items est lisible colonne par colonne (first_delivered_at exclue, test 036).
select ok(
  (select bool_and(has_any_column_privilege('authenticated', t, 'select')
                   and not has_table_privilege('authenticated', t, 'insert')
                   and not has_table_privilege('authenticated', t, 'update')
                   and not has_table_privilege('authenticated', t, 'delete')
                   and not has_table_privilege('authenticated', t, 'truncate'))
   from unnest(array['public.calendars', 'public.calendar_recipients', 'public.items', 'public.item_keys']) as t),
  'authenticated : SELECT seulement sur les quatre tables'
);
select ok(
  (select bool_and(not has_table_privilege('service_role', t, 'select')
                   and not has_table_privilege('service_role', t, 'insert')
                   and not has_table_privilege('service_role', t, 'update')
                   and not has_table_privilege('service_role', t, 'delete')
                   and not has_table_privilege('anon', t, 'select'))
   from unnest(array['public.calendars', 'public.calendar_recipients', 'public.items', 'public.item_keys']) as t),
  'service_role et anon : aucun droit sur les quatre tables (écriture par les fonctions)'
);

create temporary table write_function as
  select p.oid, p.proname::text as name
  from pg_proc as p
  join pg_namespace as n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in ('create_calendar', 'set_calendar_title', 'delete_calendar', 'add_calendar_recipient',
                      'remove_calendar_recipient', 'create_item', 'mark_item_uploaded', 'replace_item_media',
                      'delete_item', 'add_item_keys');

select is((select count(*) from write_function), 10::bigint, 'les dix fonctions d''écriture existent');
select ok(
  (select bool_and(p.prosecdef) from pg_proc as p where p.oid in (select oid from write_function)),
  'les dix fonctions d''écriture sont SECURITY DEFINER'
);
select is_empty(
  $$ select name from write_function
     where not has_function_privilege('service_role', oid, 'execute')
        or has_function_privilege('authenticated', oid, 'execute')
        or has_function_privilege('anon', oid, 'execute') $$,
  'EXECUTE des fonctions d''écriture : service_role seul'
);
select ok(
  has_function_privilege('authenticated', 'public.calendar_item_slots(uuid)', 'execute')
    and not has_function_privilege('anon', 'public.calendar_item_slots(uuid)', 'execute')
    and not (select prosecdef from pg_proc where oid = 'public.calendar_item_slots(uuid)'::regprocedure),
  'calendar_item_slots : SECURITY INVOKER, exécutable par authenticated seul'
);
select ok(
  not has_function_privilege('authenticated', 'private.can_access_item(uuid, uuid)', 'execute')
    and not has_function_privilege('service_role', 'private.can_access_item(uuid, uuid)', 'execute')
    and not has_function_privilege('authenticated', 'private.item_is_open_for_any_recipient(uuid)', 'execute'),
  'can_access_item (compte quelconque) et item_is_open_for_any_recipient : aucun EXECUTE (pas d''oracle)'
);

-- Appel réel par authenticated, depuis un appareil vérifié : refusé.
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated', 'session_id', pg_temp.s('alice1'))::text, true);
select throws_ok($$ select pg_temp.create_calendar('alice', 'alice1', 'cal-auth') $$, '42501', null,
  'authenticated ne peut pas appeler create_calendar, même pour lui-même');
select throws_ok(
  $$ select public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-auth')) $$,
  '42501', null, 'authenticated ne peut pas appeler delete_calendar');
select throws_ok(
  $$ select public.mark_item_uploaded(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('item-auth'), 1) $$,
  '42501', null, 'authenticated ne peut pas appeler mark_item_uploaded');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Contraintes du format v1 (écritures directes du propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('cal-direct'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));

select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values (pg_temp.v7('cal-x1'), pg_temp.u('alice'), pg_temp.b(1, 303), pg_temp.b(2, 64)) $$,
  '23514', null, 'titre scellé de 303 octets refusé');
select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values (pg_temp.v7('cal-x2'), pg_temp.u('alice'), pg_temp.b(1, 305), pg_temp.b(2, 64)) $$,
  '23514', null, 'titre scellé de 305 octets refusé');
select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values (pg_temp.v7('cal-x3'), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 63)) $$,
  '23514', null, 'signature de 63 octets refusée');
select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)) $$,
  '23514', null, 'identifiant de calendrier non v7 (v4) refusé');

-- Insère un item direct (en attente) ; renvoie rien.
create function pg_temp.direct_item(p_item text, p_reveal timestamp, p_photo_size bigint default 1000,
                                    p_hash_length integer default 32)
returns void
language sql
as $$
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7('cal-direct'), pg_temp.u('alice'), p_reveal, 'photo',
          pg_temp.b(5, p_hash_length), pg_temp.b(6, 32), p_photo_size, 100);
$$;

select throws_ok($$ select pg_temp.direct_item('it-frac', '2026-12-01 00:00:00.5') $$, '23514', null,
  'reveal_local avec une fraction de seconde refusée');
select throws_ok($$ select pg_temp.direct_item('it-old', '2019-12-31 23:59:59') $$, '23514', null,
  'reveal_local avant 2020 refusée');
select throws_ok($$ select pg_temp.direct_item('it-far', '2101-01-01 00:00:00') $$, '23514', null,
  'reveal_local à partir de 2101 refusée');
select lives_ok($$ select pg_temp.direct_item('it-2020', '2020-01-01 00:00:00') $$,
  'reveal_local 2020-01-01 00:00:00 acceptée (borne incluse)');
select lives_ok($$ select pg_temp.direct_item('it-2100', '2100-12-31 23:59:59') $$,
  'reveal_local 2100-12-31 23:59:59 acceptée');
select throws_ok($$ select pg_temp.direct_item('it-s40', '2026-12-01', 40) $$, '23514', null,
  'enveloppe de 40 octets refusée (minimum 41)');
select lives_ok($$ select pg_temp.direct_item('it-s41', '2026-12-01', 41) $$,
  'enveloppe de 41 octets acceptée (contenu vide)');
select lives_ok($$ select pg_temp.direct_item('it-smax', '2026-12-01', 26214441) $$,
  'enveloppe de 25 Mio + 41 octets acceptée');
select throws_ok($$ select pg_temp.direct_item('it-sbig', '2026-12-01', 26214442) $$, '23514', null,
  'enveloppe de 25 Mio + 42 octets refusée');
select throws_ok($$ select pg_temp.direct_item('it-h31', '2026-12-01', 1000, 31) $$, '23514', null,
  'empreinte de 31 octets refusée');
select throws_ok($$ select pg_temp.direct_item('it-h33', '2026-12-01', 1000, 33) $$, '23514', null,
  'empreinte de 33 octets refusée');
select throws_ok(
  $$ insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                               photo_size, thumbnail_size)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.v7('cal-direct'), pg_temp.u('alice'), '2026-12-01',
             'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100) $$,
  '23514', null, 'identifiant d''item non v7 refusé');
select throws_ok(
  $$ insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                               photo_size, thumbnail_size)
     values (pg_temp.v7('it-bea'), pg_temp.v7('cal-direct'), pg_temp.u('bea'), '2026-12-01',
             'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100) $$,
  '23503', null, 'un item dont l''expéditeur n''est pas le propriétaire du calendrier est refusé');

-- Trigger des items : insertion forcée en révision 1, pending.
insert into public.items (id, calendar_id, sender_id, revision, status, reveal_local, media_type, photo_hash,
                          thumbnail_hash, photo_size, thumbnail_size)
values (pg_temp.v7('it-forced'), pg_temp.v7('cal-direct'), pg_temp.u('alice'), 7, 'ready', '2026-12-01', 'photo',
        pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
select results_eq(
  $$ select revision, status::text from public.items where id = pg_temp.v7('it-forced') $$,
  $$ values (1, 'pending') $$,
  'insertion d''un item : révision 1 et pending imposés par le trigger');

-- Clés : 80 et 64 octets ; destinataire membre ; révision actuelle.
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values (pg_temp.v7('it-forced'), 1, pg_temp.u('alice'), pg_temp.b(7, 79), pg_temp.b(8, 64)) $$,
  '23514', null, 'clé enveloppée de 79 octets refusée');
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values (pg_temp.v7('it-forced'), 1, pg_temp.u('alice'), pg_temp.b(7, 80), pg_temp.b(8, 65)) $$,
  '23514', null, 'signature de clé de 65 octets refusée');
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values (pg_temp.v7('it-forced'), 1, pg_temp.u('bea'), pg_temp.b(7, 80), pg_temp.b(8, 64)) $$,
  '42501', null, 'clé pour un compte qui n''est ni l''expéditeur ni destinataire : refusée (trigger)');
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values (pg_temp.v7('it-forced'), 2, pg_temp.u('alice'), pg_temp.b(7, 80), pg_temp.b(8, 64)) $$,
  '23503', null, 'clé d''une autre révision que l''actuelle : refusée (clé étrangère composite)');
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
values (pg_temp.v7('it-forced'), 1, pg_temp.u('alice'), pg_temp.b(7, 80), pg_temp.b(8, 64));
select throws_ok(
  $$ update public.item_keys set signature = pg_temp.b(9, 64) where item_id = pg_temp.v7('it-forced') $$,
  '42501', null, 'une clé d''item est immuable');
select throws_ok(
  $$ update public.items set revision = 2 where id = pg_temp.v7('it-forced') $$,
  '23503', null, 'changer la révision avec des clés de l''ancienne : refusé (ON UPDATE RESTRICT)');

-- Règles des items (tous rôles).
select throws_ok(
  $$ update public.items set reveal_local = '2026-12-02' where id = pg_temp.v7('it-forced') $$,
  '42501', null, 'reveal_local immuable');
select throws_ok(
  $$ update public.items set photo_size = 2000 where id = pg_temp.v7('it-forced') $$,
  '42501', null, 'contenu modifiable seulement par une nouvelle révision');
update public.items set status = 'ready' where id = pg_temp.v7('it-forced');
select throws_ok(
  $$ update public.items set status = 'pending' where id = pg_temp.v7('it-forced') $$,
  '42501', null, 'ready → pending sans nouvelle révision refusé');
delete from public.item_keys where item_id = pg_temp.v7('it-forced');
select throws_ok(
  $$ update public.items set revision = 2 where id = pg_temp.v7('it-forced') $$,
  '42501', null, 'nouvelle révision qui resterait ready refusée');
select throws_ok(
  $$ update public.items set revision = 3, status = 'pending' where id = pg_temp.v7('it-forced') $$,
  '42501', null, 'saut de révision refusé');
select lives_ok(
  $$ update public.items set revision = 2, status = 'pending', photo_size = 2000 where id = pg_temp.v7('it-forced') $$,
  'remplacement : révision + 1 en pending accepté (case fermée, sans clés de l''ancienne révision)');

-- Règles des calendriers (tous rôles).
select throws_ok(
  $$ update public.calendars set owner_id = pg_temp.u('bea') where id = pg_temp.v7('cal-direct') $$,
  '42501', null, 'owner_id immuable');
select throws_ok(
  $$ update public.calendars set owner_sealed_title = pg_temp.b(9, 304) where id = pg_temp.v7('cal-direct') $$,
  '42501', null, 'titre changé sans nouvelle révision refusé');
select throws_ok(
  $$ update public.calendars set title_revision = 3, owner_sealed_title = pg_temp.b(9, 304)
     where id = pg_temp.v7('cal-direct') $$,
  '42501', null, 'saut de révision du titre refusé');
update public.calendars set deleted_at = '2000-01-01' where id = pg_temp.v7('cal-direct');
select ok(
  (select deleted_at = now() from public.calendars where id = pg_temp.v7('cal-direct')),
  'suppression logique datée par le serveur (valeur fournie ignorée)');
select throws_ok(
  $$ update public.calendars set title_revision = 2, owner_sealed_title = pg_temp.b(9, 304)
     where id = pg_temp.v7('cal-direct') $$,
  '42501', null, 'un calendrier supprimé ne change plus');
select lives_ok(
  $$ delete from public.calendars where id = pg_temp.v7('cal-direct') $$,
  'suppression physique d''un calendrier (purge) : ses items partent en cascade');
select is((select count(*) from public.items where calendar_id = pg_temp.v7('cal-direct')), 0::bigint,
  'items du calendrier purgé supprimés en cascade');

-- -----------------------------------------------------------------------------
-- 4. create_calendar
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok(
  $$ select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), null, pg_temp.b(1, 304), pg_temp.b(2, 64)) $$,
  '22023', 'paramètres invalides', 'create_calendar : identifiant NULL → 22023 neutre');
select throws_ok(
  $$ select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('c'), pg_temp.b(1, 300),
                                   pg_temp.b(2, 64)) $$,
  '22023', 'paramètres invalides', 'create_calendar : titre de 300 octets → 22023');
select throws_ok(
  $$ select public.create_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), gen_random_uuid(), pg_temp.b(1, 304),
                                   pg_temp.b(2, 64)) $$,
  '22023', 'paramètres invalides', 'create_calendar : identifiant v4 → 22023');
select throws_ok($$ select pg_temp.create_calendar('alice', 'alice2', 'cal-1') $$,
  '42501', 'opération non autorisée', 'create_calendar : appareil non vérifié → 42501');
select throws_ok($$ select pg_temp.create_calendar('alice', 'bea1', 'cal-1') $$,
  '42501', 'opération non autorisée', 'create_calendar : session d''un autre compte → 42501');
select lives_ok($$ select pg_temp.create_calendar('alice', 'alice1', 'cal-1') $$,
  'create_calendar : succès depuis un appareil vérifié');
select throws_ok($$ select pg_temp.create_calendar('bea', 'bea1', 'cal-1') $$,
  '22023', 'paramètres invalides', 'create_calendar : identifiant déjà pris (par un autre compte) → 22023 neutre');

reset role;

select results_eq(
  $$ select owner_id, title_revision, visibility::text, deleted_at is null
     from public.calendars where id = pg_temp.v7('cal-1') $$,
  $$ values (pg_temp.u('alice'), 1, 'private', true) $$,
  'create_calendar : calendrier d''alice, révision 1, privé, actif');
select is(pg_temp.events('calendar_created', 'alice', pg_temp.v7('cal-1')), 1::bigint,
  'create_calendar : calendar_created journalisé (cible : le calendrier)');

-- Plafond de 50 calendriers actifs : 48 de plus en écriture directe (cal-1 et
-- le calendrier supprimé purgé plus haut ne comptent pas double).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7('bulk-' || n), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from generate_series(1, 48) as n;

set local role service_role;
select lives_ok($$ select pg_temp.create_calendar('alice', 'alice1', 'cal-50') $$,
  'create_calendar : 50e calendrier actif accepté');
select throws_ok($$ select pg_temp.create_calendar('alice', 'alice1', 'cal-51') $$,
  '23514', 'trop de calendriers', 'create_calendar : 51e calendrier actif → 23514');
select is(public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('bulk-1')), true,
  'delete_calendar : true pour un calendrier actif');
select is(public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('bulk-1')), false,
  'delete_calendar : false s''il est déjà supprimé (idempotente)');
select is(public.delete_calendar(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.v7('bulk-2')), false,
  'delete_calendar : false pour le calendrier d''un autre compte (sans distinction)');
select throws_ok($$ select public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice2'), pg_temp.v7('bulk-2')) $$,
  '42501', 'opération non autorisée', 'delete_calendar : appareil non vérifié → 42501');
select lives_ok($$ select pg_temp.create_calendar('alice', 'alice1', 'cal-51') $$,
  'create_calendar : un calendrier supprimé ne compte plus dans le plafond');
reset role;

select is(pg_temp.events('calendar_deleted', 'alice', pg_temp.v7('bulk-1')), 1::bigint,
  'delete_calendar : calendar_deleted journalisé une seule fois');
select is((select count(*) from public.calendars where id = pg_temp.v7('bulk-2') and deleted_at is null), 1::bigint,
  'delete_calendar : le calendrier d''alice visé par bea reste actif');

-- -----------------------------------------------------------------------------
-- 5. Destinataires : add_calendar_recipient, remove_calendar_recipient
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok($$ select pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'dan') $$,
  'P0002', 'contact introuvable', 'add_calendar_recipient : un non-contact est refusé (P0002)');
select throws_ok($$ select pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'alice') $$,
  'P0002', 'contact introuvable', 'add_calendar_recipient : soi-même refusé');
select throws_ok($$ select pg_temp.add_recipient('bea', 'bea1', 'cal-1', 'alice') $$,
  'P0002', 'calendrier introuvable', 'add_calendar_recipient : calendrier d''un autre compte → P0002');
select throws_ok($$ select pg_temp.add_recipient('alice', 'alice1', 'bulk-1', 'bea') $$,
  'P0002', 'calendrier introuvable', 'add_calendar_recipient : calendrier supprimé → P0002');
select throws_ok($$ select pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'bea', 2) $$,
  '40001', 'données périmées', 'add_calendar_recipient : révision du titre différente → 40001');
select throws_ok($$ select pg_temp.add_recipient('alice', 'alice2', 'cal-1', 'bea') $$,
  '42501', 'opération non autorisée', 'add_calendar_recipient : appareil non vérifié → 42501');
select throws_ok(
  $$ select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'),
       pg_temp.u('bea'), 1, pg_temp.b(3, 304), pg_temp.b(4, 65)) $$,
  '22023', 'paramètres invalides', 'add_calendar_recipient : signature de 65 octets → 22023');
select is(pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'bea'), true, 'add_calendar_recipient : bea ajoutée');
select is(pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'bea'), false,
  'add_calendar_recipient : déjà destinataire → false (idempotente)');

reset role;

select is(pg_temp.events('calendar_recipient_added', 'alice', pg_temp.u('bea')), 1::bigint,
  'add_calendar_recipient : journalisé une fois (cible : le destinataire)');
select results_eq(
  $$ select owner_id, sealed_title = pg_temp.b(3, 304) from public.calendar_recipients
     where calendar_id = pg_temp.v7('cal-1') and recipient_id = pg_temp.u('bea') $$,
  $$ values (pg_temp.u('alice'), true) $$,
  'add_calendar_recipient : ligne avec owner_id et la copie scellée');
select throws_ok(
  $$ update public.calendar_recipients set recipient_id = pg_temp.u('chloe')
     where calendar_id = pg_temp.v7('cal-1') $$,
  '42501', null, 'calendar_recipients : recipient_id immuable (trigger)');
select throws_ok(
  $$ insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
     values (pg_temp.v7('cal-1'), pg_temp.u('alice'), pg_temp.u('dan'), pg_temp.b(3, 304), pg_temp.b(4, 64)) $$,
  '23503', null, 'calendar_recipients : non-contact refusé par la clé étrangère composite');
select throws_ok(
  $$ insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
     values (pg_temp.v7('cal-1'), pg_temp.u('bea'), pg_temp.u('alice'), pg_temp.b(3, 304), pg_temp.b(4, 64)) $$,
  '23503', null, 'calendar_recipients : owner_id qui n''est pas le propriétaire du calendrier refusé');

-- Plafond de 30 destinataires : 29 contacts de plus pour alice.
select pg_temp.add_user('rcp' || n) from generate_series(1, 30) as n;
select pg_temp.link('alice', 'rcp' || n) from generate_series(1, 30) as n;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7('cal-50'), pg_temp.u('alice'), pg_temp.u('rcp' || n), pg_temp.b(3, 304), pg_temp.b(4, 64)
from generate_series(1, 29) as n;

set local role service_role;
select is(pg_temp.add_recipient('alice', 'alice1', 'cal-50', 'rcp30'), true,
  'add_calendar_recipient : 30e destinataire accepté');
select throws_ok($$ select pg_temp.add_recipient('alice', 'alice1', 'cal-50', 'bea') $$,
  '23514', 'trop de destinataires', 'add_calendar_recipient : 31e destinataire → 23514');
select is(public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-50'),
                                           pg_temp.u('rcp30')), true,
  'remove_calendar_recipient : true');
select is(public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-50'),
                                           pg_temp.u('rcp30')), false,
  'remove_calendar_recipient : false s''il ne l''est plus (idempotente)');
select throws_ok(
  $$ select public.remove_calendar_recipient(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.v7('cal-50'),
                                             pg_temp.u('rcp1')) $$,
  'P0002', 'calendrier introuvable', 'remove_calendar_recipient : calendrier d''un autre compte → P0002');
reset role;

select is(pg_temp.events('calendar_recipient_removed', 'alice', pg_temp.u('rcp30')), 1::bigint,
  'remove_calendar_recipient : journalisé une fois');

-- -----------------------------------------------------------------------------
-- 6. set_calendar_title
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 3,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea')], array[pg_temp.b(23, 304)],
       array[pg_temp.b(24, 64)]) $$,
  '40001', 'données périmées', 'set_calendar_title : révision qui n''est pas l''actuelle + 1 → 40001');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), '{}'::uuid[], '{}'::bytea[], '{}'::bytea[]) $$,
  '40001', 'données périmées', 'set_calendar_title : copie de bea manquante → 40001');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea'), pg_temp.u('chloe')],
       array[pg_temp.b(23, 304), pg_temp.b(23, 304)], array[pg_temp.b(24, 64), pg_temp.b(24, 64)]) $$,
  '40001', 'données périmées', 'set_calendar_title : copie d''un non-destinataire en plus → 40001');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea'), pg_temp.u('bea')],
       array[pg_temp.b(23, 304), pg_temp.b(23, 304)], array[pg_temp.b(24, 64), pg_temp.b(24, 64)]) $$,
  '22023', 'paramètres invalides', 'set_calendar_title : destinataire en double → 22023');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea')], array[pg_temp.b(23, 303)],
       array[pg_temp.b(24, 64)]) $$,
  '22023', 'paramètres invalides', 'set_calendar_title : copie de 303 octets → 22023');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea')], array[pg_temp.b(23, 304)],
       array[pg_temp.b(24, 64)]) $$,
  'P0002', 'calendrier introuvable', 'set_calendar_title : calendrier d''un autre compte → P0002');
select lives_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('bea')], array[pg_temp.b(23, 304)],
       array[pg_temp.b(24, 64)]) $$,
  'set_calendar_title : succès avec l''ensemble exact des copies');

reset role;

select results_eq(
  $$ select c.title_revision, c.owner_sealed_title = pg_temp.b(21, 304), r.sealed_title = pg_temp.b(23, 304),
            r.title_signature = pg_temp.b(24, 64)
     from public.calendars as c join public.calendar_recipients as r on r.calendar_id = c.id
     where c.id = pg_temp.v7('cal-1') $$,
  $$ values (2, true, true, true) $$,
  'set_calendar_title : révision 2, copies du propriétaire et de bea remplacées ensemble');
select is(pg_temp.events('calendar_title_changed', 'alice', pg_temp.v7('cal-1')), 1::bigint,
  'set_calendar_title : calendar_title_changed journalisé');

set local role service_role;
select is(pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'chloe', 2), true,
  'add_calendar_recipient : chloe ajoutée à la révision 2 du titre');
reset role;

-- -----------------------------------------------------------------------------
-- 7. create_item
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea']) $$,
  '40001', 'données périmées', 'create_item : clé de chloe manquante → 40001');
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['bea', 'chloe']) $$,
  '40001', 'données périmées', 'create_item : clé de l''expéditeur manquante → 40001');
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe', 'dan']) $$,
  '40001', 'données périmées', 'create_item : clé d''un non-destinataire en plus → 40001');
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'bea', 'chloe']) $$,
  '22023', 'paramètres invalides', 'create_item : destinataire de clé en double → 22023');
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe'],
                                '2026-12-01 00:00:00.25') $$,
  '22023', 'paramètres invalides', 'create_item : reveal_local fractionnaire → 22023');
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe'],
                                '2101-01-01 00:00:00') $$,
  '22023', 'paramètres invalides', 'create_item : reveal_local hors plage → 22023');
select throws_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7('item-1'),
       '2026-12-01', 'audio', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
       pg_temp.members(array['alice', 'bea', 'chloe']), pg_temp.repeat_bytes(7, 80, 3),
       pg_temp.repeat_bytes(8, 64, 3)) $$,
  '22023', 'paramètres invalides', 'create_item : type de média inconnu (audio) → 22023');
select throws_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7('item-1'),
       '2026-12-01', 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 40, 100,
       pg_temp.members(array['alice', 'bea', 'chloe']), pg_temp.repeat_bytes(7, 80, 3),
       pg_temp.repeat_bytes(8, 64, 3)) $$,
  '22023', 'paramètres invalides', 'create_item : taille d''enveloppe de 40 octets → 22023');
select throws_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7('item-1'),
       '2026-12-01', 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
       pg_temp.members(array['alice', 'bea', 'chloe']), pg_temp.repeat_bytes(7, 81, 3),
       pg_temp.repeat_bytes(8, 64, 3)) $$,
  '22023', 'paramètres invalides', 'create_item : clé enveloppée de 81 octets → 22023');
select throws_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.v7('item-1'),
       '2026-12-01', 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
       pg_temp.members(array['alice', 'bea', 'chloe']), pg_temp.repeat_bytes(7, 80, 2),
       pg_temp.repeat_bytes(8, 64, 3)) $$,
  '22023', 'paramètres invalides', 'create_item : tableaux de longueurs différentes → 22023');
select throws_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), gen_random_uuid(),
       '2026-12-01', 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
       pg_temp.members(array['alice', 'bea', 'chloe']), pg_temp.repeat_bytes(7, 80, 3),
       pg_temp.repeat_bytes(8, 64, 3)) $$,
  '22023', 'paramètres invalides', 'create_item : identifiant d''item v4 → 22023');
select throws_ok($$ select pg_temp.create_item('alice', 'alice2', 'cal-1', 'item-1', array['alice', 'bea', 'chloe']) $$,
  '42501', 'opération non autorisée', 'create_item : appareil non vérifié → 42501');
select throws_ok($$ select pg_temp.create_item('bea', 'bea1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe']) $$,
  'P0002', 'calendrier introuvable', 'create_item : calendrier d''un autre compte → P0002');
select lives_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe']) $$,
  'create_item : succès avec l''ensemble exact {expéditeur, bea, chloe}');
select throws_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-1', array['alice', 'bea', 'chloe']) $$,
  '22023', 'paramètres invalides', 'create_item : identifiant déjà pris → 22023');

reset role;

select results_eq(
  $$ select revision, status::text, media_type::text, audience_type::text, sender_id,
            reveal_local::text, photo_size::bigint, thumbnail_size::bigint
     from public.items where id = pg_temp.v7('item-1') $$,
  $$ values (1, 'pending', 'photo', 'direct', pg_temp.u('alice'), '2026-12-01 00:00:00', 1000::bigint, 100::bigint) $$,
  'create_item : révision 1, pending, photo, direct, dates et tailles enregistrées');
select set_eq(
  $$ select recipient_id from public.item_keys where item_id = pg_temp.v7('item-1') and item_revision = 1 $$,
  $$ select pg_temp.u(n) from unnest(array['alice', 'bea', 'chloe']) as n $$,
  'create_item : une clé pour l''expéditeur et pour chaque destinataire, révision 1');
select is(pg_temp.events('item_created', 'alice', pg_temp.v7('item-1')), 1::bigint,
  'create_item : item_created journalisé');
select is(pg_temp.upload_attempts('alice'), 1, 'create_item : compteur item_upload d''alice à 1');
select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('item_upload', 'identifier') $$,
  $$ values (300, interval '24 hours', interval '24 hours', interval '24 hours') $$,
  'item_upload par compte : 300 par 24 h, puis verrou de 24 h');
select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('calendar_change', 'ip') $$,
  $$ values (1000, interval '24 hours', interval '1 hour', interval '24 hours') $$,
  'calendar_change par IP : 1000 par 24 h, verrou d''1 h doublé, plafond 24 h');

-- Compteur verrouillé : création refusée sans rien écrire.
update private.auth_attempts set locked_until = now() + interval '1 hour'
where action = 'item_upload' and subject_hash = sha256(uuid_send(pg_temp.u('alice')));
set local role service_role;
select throws_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-2', array['alice', 'bea', 'chloe']) $$,
  '23514', 'trop d''envois', 'create_item : compteur item_upload verrouillé → 23514');
reset role;
update private.auth_attempts set locked_until = null
where action = 'item_upload' and subject_hash = sha256(uuid_send(pg_temp.u('alice')));
select is((select count(*) from public.items where id = pg_temp.v7('item-2')), 0::bigint,
  'create_item refusé par le compteur : aucun item écrit');

-- Plafond de 200 items : 199 de plus en écriture directe.
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size)
select pg_temp.v7('bulk-item-' || n), pg_temp.v7('cal-1'), pg_temp.u('alice'), '2026-12-02', 'photo',
       pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100
from generate_series(1, 199) as n;
set local role service_role;
select throws_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-2', array['alice', 'bea', 'chloe']) $$,
  '23514', 'trop d''items', 'create_item : 201e item du calendrier → 23514');
reset role;
delete from public.items where id in (select pg_temp.v7('bulk-item-' || n) from generate_series(1, 199) as n);

-- -----------------------------------------------------------------------------
-- 8. replace_item_media et delete_item (case fermée ; gel : 033)
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok($$ select pg_temp.replace_item('alice', 'alice1', 'item-1', 3, array['alice', 'bea', 'chloe']) $$,
  '40001', 'données périmées', 'replace_item_media : révision qui n''est pas l''actuelle + 1 → 40001');
select throws_ok($$ select pg_temp.replace_item('alice', 'alice1', 'item-1', 2, array['alice', 'bea']) $$,
  '40001', 'données périmées', 'replace_item_media : ensemble des clés incomplet → 40001');
select throws_ok($$ select pg_temp.replace_item('bea', 'bea1', 'item-1', 2, array['alice', 'bea', 'chloe']) $$,
  'P0002', 'item introuvable', 'replace_item_media : item d''un autre expéditeur → P0002');
select throws_ok($$ select pg_temp.replace_item('alice', 'alice2', 'item-1', 2, array['alice', 'bea', 'chloe']) $$,
  '42501', 'opération non autorisée', 'replace_item_media : appareil non vérifié → 42501');
select is(pg_temp.replace_item('alice', 'alice1', 'item-1', 2, array['alice', 'bea', 'chloe']), 1,
  'replace_item_media : renvoie l''ancienne révision (1)');

reset role;

select results_eq(
  $$ select revision, status::text, photo_hash = pg_temp.b(9, 32), photo_size::bigint
     from public.items where id = pg_temp.v7('item-1') $$,
  $$ values (2, 'pending', true, 2000::bigint) $$,
  'replace_item_media : révision 2, pending, nouvelles empreintes et tailles');
select results_eq(
  $$ select count(*), count(*) filter (where item_revision = 2 and wrapped_key = pg_temp.b(11, 80))
     from public.item_keys where item_id = pg_temp.v7('item-1') $$,
  $$ values (3::bigint, 3::bigint) $$,
  'replace_item_media : anciennes clés supprimées, trois nouvelles clés de la révision 2');
select is(pg_temp.events('item_replaced', 'alice', pg_temp.v7('item-1')), 1::bigint,
  'replace_item_media : item_replaced journalisé');
select is(pg_temp.upload_attempts('alice'), 2, 'replace_item_media : compteur item_upload d''alice à 2');

-- -----------------------------------------------------------------------------
-- 9. add_item_keys (nouveau destinataire, items existants)
-- -----------------------------------------------------------------------------

select pg_temp.link('alice', 'dan');

set local role service_role;

select lives_ok($$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-3', array['alice', 'bea', 'chloe']) $$,
  'create_item : second item (révision 1)');
select is(pg_temp.add_recipient('alice', 'alice1', 'cal-1', 'dan', 2), true, 'dan devient destinataire');
select throws_ok(
  $$ select public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.u('dan'),
       array[pg_temp.v7('item-1')], array[1], pg_temp.repeat_bytes(13, 80, 1), pg_temp.repeat_bytes(14, 64, 1)) $$,
  '40001', 'données périmées', 'add_item_keys : révision périmée → 40001');
select throws_ok(
  $$ select public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.u('rcp1'),
       array[pg_temp.v7('item-1')], array[2], pg_temp.repeat_bytes(13, 80, 1), pg_temp.repeat_bytes(14, 64, 1)) $$,
  'P0002', 'destinataire introuvable', 'add_item_keys : compte qui n''est pas destinataire → P0002');
select throws_ok(
  $$ select public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-50'), pg_temp.u('rcp1'),
       array[pg_temp.v7('item-1')], array[2], pg_temp.repeat_bytes(13, 80, 1), pg_temp.repeat_bytes(14, 64, 1)) $$,
  '40001', 'données périmées', 'add_item_keys : item d''un autre calendrier → 40001');
select throws_ok(
  $$ select public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.u('dan'),
       array[pg_temp.v7('item-1'), pg_temp.v7('item-1')], array[2, 2], pg_temp.repeat_bytes(13, 80, 2),
       pg_temp.repeat_bytes(14, 64, 2)) $$,
  '22023', 'paramètres invalides', 'add_item_keys : item en double → 22023');
select is(
  public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.u('dan'),
    array[pg_temp.v7('item-1'), pg_temp.v7('item-3')], array[2, 1], pg_temp.repeat_bytes(13, 80, 2),
    pg_temp.repeat_bytes(14, 64, 2)),
  2, 'add_item_keys : deux clés déposées pour dan');
select is(
  public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-1'), pg_temp.u('dan'),
    array[pg_temp.v7('item-1')], array[2], pg_temp.repeat_bytes(15, 80, 1), pg_temp.repeat_bytes(16, 64, 1)),
  0, 'add_item_keys : clé déjà présente laissée telle quelle (0, reprise sans effet)');

-- L'ensemble exact inclut désormais dan.
select throws_ok(
  $$ select pg_temp.create_item('alice', 'alice1', 'cal-1', 'item-4', array['alice', 'bea', 'chloe']) $$,
  '40001', 'données périmées', 'create_item : après l''ajout de dan, sa clé est exigée');

-- delete_item (case fermée).
select throws_ok($$ select public.delete_item(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.v7('item-3')) $$,
  'P0002', 'item introuvable', 'delete_item : item d''un autre expéditeur → P0002');
select is(public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('item-3')), 1,
  'delete_item : renvoie la révision retirée');
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('item-3')) $$,
  'P0002', 'item introuvable', 'delete_item : déjà retiré → P0002');

reset role;

select results_eq(
  $$ select (select count(*) from public.items where id = pg_temp.v7('item-3')),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('item-3')),
            pg_temp.events('item_deleted', 'alice', pg_temp.v7('item-3')) $$,
  $$ values (0::bigint, 0::bigint, 1::bigint) $$,
  'delete_item : item et clés supprimés, item_deleted journalisé');
select is(
  (select wrapped_key = pg_temp.b(13, 80) from public.item_keys
   where item_id = pg_temp.v7('item-1') and recipient_id = pg_temp.u('dan')),
  true, 'add_item_keys : la clé de dan est celle du premier dépôt');

-- -----------------------------------------------------------------------------
-- 10. Cascade : retrait d'un contact, suppression d'un compte destinataire
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.remove_contact(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.u('alice')), true,
  'bea retire alice de ses contacts (dans l''autre sens que le calendrier)');
reset role;

select results_eq(
  $$ select (select count(*) from public.calendar_recipients
             where calendar_id = pg_temp.v7('cal-1') and recipient_id = pg_temp.u('bea')),
            (select count(*) from public.item_keys where recipient_id = pg_temp.u('bea')),
            (select count(*) from public.item_keys
             where item_id = pg_temp.v7('item-1') and recipient_id = pg_temp.u('alice')) $$,
  $$ values (0::bigint, 0::bigint, 1::bigint) $$,
  'retrait du contact : bea n''est plus destinataire, ses clés disparaissent, celle d''alice reste'
);

delete from auth.users where id = pg_temp.u('chloe');
select results_eq(
  $$ select (select count(*) from public.calendar_recipients where recipient_id = pg_temp.u('chloe')),
            (select count(*) from public.item_keys where recipient_id = pg_temp.u('chloe')),
            (select count(*) from public.items where id = pg_temp.v7('item-1')) $$,
  $$ values (0::bigint, 0::bigint, 1::bigint) $$,
  'suppression du compte de chloe : sa ligne et ses clés disparaissent, l''item reste'
);

-- Suppression du compte du propriétaire : tout part en cascade, sans erreur
-- (gel compris : le calendrier a déjà disparu).
select lives_ok($$ delete from auth.users where id = pg_temp.u('alice') $$,
  'suppression du compte d''alice : cascade sans erreur');
select results_eq(
  $$ select (select count(*) from public.calendars where owner_id = pg_temp.u('alice')),
            (select count(*) from public.items where sender_id = pg_temp.u('alice')),
            (select count(*) from public.item_keys) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint) $$,
  'calendriers, items et clés d''alice supprimés en cascade'
);

select * from finish();

rollback;
