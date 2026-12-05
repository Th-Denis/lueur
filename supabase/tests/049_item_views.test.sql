-- =============================================================================
-- Tests des vues des cases (pgTAP), migration 20261214090000_item_views
-- (ADR 0038 : « déjà vu » en base, AUCUN accusé de lecture) :
--   1. structure : table public.item_views (deux colonnes, AUCUNE date, clé
--      primaire composite, clés étrangères en cascade, index du spectateur),
--      RLS et sa politique unique, droits (SELECT pour authenticated
--      seulement), fonctions (SECURITY, search_path vide, volatilité, retour,
--      EXECUTE), triggers ;
--   2. aucun accès direct : anon ne lit ni n'appelle rien ; authenticated
--      n'écrit pas et n'appelle pas mark_items_seen ; service_role ne lit ni
--      n'écrit la table directement ;
--   3. mark_items_seen, refus : identifiants NULL, tableau NULL, vide, de 251
--      éléments, à deux dimensions, avec un NULL (22023) ; session inconnue,
--      non vérifiée, d'un autre compte (42501) ; 250 identifiants acceptés ;
--      puis items IGNORÉS en silence (case fermée avant reveal_local, item en
--      attente, expéditeur, contact non destinataire, compte sans relation,
--      item inconnu) : aucune erreur, rien d'écrit, aucun journal ;
--   4. received_unseen_calendars avant toute vue : chaque destinataire voit
--      ses calendriers à cases ouvertes non vues ; calendrier à cases
--      seulement futures absent ; propriétaire, contact, tiers, appareil non
--      vérifié : rien ; forme du retour (calendar_id uuid) ;
--   5. mark_items_seen, effet : seuls les items ouverts sont écrits,
--      idempotence (rejeu, doublons), received_unseen_calendars après ;
--   6. RLS : le spectateur lit ses seules lignes ; propriétaire, autre
--      destinataire, contact, tiers, appareil non vérifié : rien ;
--   7. avant / après ouverture (fuseau UTC+14 de kiri, case à now() UTC +
--      13 h : test aussi du préfiltre de received_unseen_calendars) ;
--   8. calendrier supprimé logiquement : absent, mark ignoré ;
--   9. retrait d'un destinataire : ses vues sur ce calendrier disparaissent
--      (trigger remove_item_keys), pas les autres ; mark ignoré ensuite ;
--  10. remplacement du média : vues supprimées (trigger
--      remove_views_on_replace), le calendrier redevient « à voir » ; la pose
--      de first_delivered_at (même révision) ne touche pas les vues ;
--  11. cascades : suppression du compte, du calendrier ; aucun événement de
--      journal (vérifié en fin de section 7) ;
--  12. compteur item_view (relecture N1) : règle 600 par heure, verrou de
--      15 min ; IP hors liste fermée ; jamais effacé.
--
-- Concurrence : pgTAP s'exécute dans une seule session ; le test vérifie que
-- le corps de mark_items_seen verrouille les lignes du destinataire (FOR KEY
-- SHARE) et insère par `on conflict … do nothing`.
-- Retour arrière : vérifié par `pnpm db:check-rollbacks` (convention du dépôt,
-- comparaison des structures), pas ici.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire et
-- expéditrice), bob et carol (destinataires de cal), eve (contact d'alice,
-- non destinataire), zed (sans relation), kiri (destinataire de cal-t,
-- Europe/Paris puis Pacific/Kiritimati). Sessions md5('session:' || code) :
-- « 1 » vérifiée, bob2 non vérifiée. Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(96);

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
grant execute on function pg_temp.v7(text) to anon, authenticated, service_role;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to anon, authenticated, service_role;

-- Résultat d'une instruction : 'ok' ou son SQLSTATE.
create function pg_temp.outcome(p_sql text)
returns text
language plpgsql
as $$
begin
  execute p_sql;
  return 'ok';
exception
  when others then
    return sqlstate;
end;
$$;
grant execute on function pg_temp.outcome(text) to anon, authenticated, service_role;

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
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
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

-- Marque vus, pour p_name depuis la session p_code, les items nommés
-- (service_role, comme l'action serveur).
create function pg_temp.mark(p_name text, p_code text, p_items text[])
returns void
language sql
as $$
  select public.mark_items_seen(pg_temp.u(p_name), pg_temp.s(p_code),
                                (select array_agg(pg_temp.v7(x)) from unnest(p_items) as x));
$$;
grant execute on function pg_temp.mark(text, text, text[]) to anon, authenticated, service_role;

-- Calendriers « à voir » pour p_name depuis la session p_code, triés, en
-- codes lisibles (NULL si aucun). Appel en tant que authenticated.
create function pg_temp.unseen_as(p_name text, p_code text)
returns text[]
language plpgsql
as $$
declare
  v_result text[];
begin
  perform pg_temp.act_as(p_name, p_code);
  set local role authenticated;
  select array_agg(n order by n) into v_result
  from public.received_unseen_calendars() as r
  join unnest(array['cal', 'cal-b', 'cal-del', 'cal-f', 'cal-t']) as n on pg_temp.v7(n) = r.calendar_id;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_result;
end;
$$;

-- Nombre de lignes de item_views visibles (sans filtre) pour p_name depuis
-- la session p_code, en tant que authenticated.
create function pg_temp.visible_views(p_name text, p_code text)
returns bigint
language plpgsql
as $$
declare
  v_count bigint;
begin
  perform pg_temp.act_as(p_name, p_code);
  set local role authenticated;
  select count(*) into v_count from public.item_views;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_count;
end;
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'kiri']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'kiri']) as n;
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'bob'), ('bob', 'alice'), ('alice', 'carol'), ('carol', 'alice'),
             ('alice', 'eve'), ('eve', 'alice'), ('alice', 'kiri'), ('kiri', 'alice')) as v (a, b);

select pg_temp.add_session(n, n || '1', true)
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'kiri']) as n;
select pg_temp.add_session('bob', 'bob2', false);
select set_config('request.jwt.claims', '', true);

-- Calendriers d'alice :
--   cal     : bob, carol ; open et open2 (ouvertes), closed (fermée jusqu'en
--             2100), pending (date passée, en attente) ;
--   cal-b   : bob seul ; other (ouverte) : retrait de bob en section 9 ;
--   cal-del : bob ; del-item (ouverte) ; supprimé logiquement en section 8 ;
--   cal-f   : bob ; future (fermée jusqu'en 2100) seulement ;
--   cal-t   : kiri seule ; tz (date = maintenant UTC + 13 h : fermée en
--             Europe/Paris, ouverte depuis 1 h en Pacific/Kiritimati).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal', 'cal-b', 'cal-del', 'cal-f', 'cal-t']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from (values ('cal', 'bob'), ('cal', 'carol'), ('cal-b', 'bob'), ('cal-del', 'bob'), ('cal-f', 'bob'),
             ('cal-t', 'kiri')) as v (c, r);

select pg_temp.add_item('cal', 'open', '2020-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'open2', '2020-12-02 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'closed', '2100-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'pending', '2020-12-03 00:00:00', array['alice', 'bob', 'carol'], false);
select pg_temp.add_item('cal-b', 'other', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-del', 'del-item', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-f', 'future', '2100-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-t', 'tz', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select columns_are('public', 'item_views', array['item_id', 'viewer_id'],
  'item_views : item et spectateur seulement, AUCUNE colonne de date (minimisation, ADR 0038)');
select results_eq(
  $$ select a.attname::text collate "default", format_type(a.atttypid, a.atttypmod) collate "default", a.attnotnull
     from pg_attribute as a
     where a.attrelid = 'public.item_views'::regclass and a.attnum > 0 and not a.attisdropped
     order by a.attnum $$,
  $$ values ('item_id', 'uuid', true), ('viewer_id', 'uuid', true) $$,
  'deux uuid NOT NULL');
select col_is_pk('public', 'item_views', array['item_id', 'viewer_id'],
  'clé primaire composite (item_id, viewer_id) : une vue par compte et par item');
select results_eq(
  $$ select k.conname::text collate "default", pg_get_constraintdef(k.oid) collate "default"
     from pg_constraint as k
     where k.conrelid = 'public.item_views'::regclass and k.contype in ('f', 'c', 'u')
     order by k.conname $$,
  $$ values ('item_views_item_id_fkey', 'FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE'),
            ('item_views_viewer_id_fkey', 'FOREIGN KEY (viewer_id) REFERENCES profiles(user_id) ON DELETE CASCADE') $$,
  'clés étrangères vers items et profiles, en cascade');
select has_index('public', 'item_views', 'item_views_viewer_id_idx', array['viewer_id'],
  'index sur viewer_id (RLS, cascade du compte, retrait d''un destinataire)');
select is_empty(
  $$ select t.tgname from pg_trigger as t where t.tgrelid = 'public.item_views'::regclass and not t.tgisinternal $$,
  'aucun trigger sur item_views (ligne immuable, sans date)');
select is(
  (select pg_get_triggerdef(t.oid) from pg_trigger as t
   where t.tgrelid = 'public.items'::regclass and t.tgname = 'remove_views_on_replace'),
  'CREATE TRIGGER remove_views_on_replace AFTER UPDATE OF revision ON public.items FOR EACH ROW '
    || 'WHEN ((new.revision <> old.revision)) EXECUTE FUNCTION private.items_remove_views_on_replace()',
  'items : trigger remove_views_on_replace (AFTER UPDATE OF revision, révision changée seulement)');
select ok(
  not has_function_privilege('authenticated', 'private.items_remove_views_on_replace()', 'execute')
    and not has_function_privilege('service_role', 'private.items_remove_views_on_replace()', 'execute'),
  'items_remove_views_on_replace : aucun EXECUTE pour les rôles de l''API');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'public.item_views'::regclass),
  'RLS activée');
select policies_are('public', 'item_views', array['item_views_select_own'],
  'une seule politique : le spectateur (aucune politique pour l''expéditeur)');
select is_empty(
  $$ select policyname from pg_policies
     where schemaname = 'public' and tablename = 'item_views'
       and (cmd <> 'SELECT' or roles <> array['authenticated']::name[]) $$,
  'la politique est en SELECT, pour authenticated seulement');
select table_privs_are('public', 'item_views', 'anon', array[]::text[], 'anon n''a aucun droit sur la table');
select table_privs_are('public', 'item_views', 'authenticated', array['SELECT'],
  'authenticated : SELECT seulement');
select table_privs_are('public', 'item_views', 'service_role', array[]::text[],
  'service_role n''a aucun droit sur la table (fonction seulement)');

select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
          and p.prorettype = 'void'::regtype
   from pg_proc as p where p.oid = 'public.mark_items_seen(uuid, uuid, uuid[])'::regprocedure),
  'mark_items_seen : SECURITY DEFINER, search_path vide, VOLATILE, renvoie void');
select ok(
  has_function_privilege('service_role', 'public.mark_items_seen(uuid, uuid, uuid[])', 'execute')
    and not has_function_privilege('authenticated', 'public.mark_items_seen(uuid, uuid, uuid[])', 'execute')
    and not has_function_privilege('anon', 'public.mark_items_seen(uuid, uuid, uuid[])', 'execute'),
  'mark_items_seen : EXECUTE pour service_role seulement');
select ok(
  (select p.prosrc ~ 'for key share of r' and p.prosrc ~ 'on conflict on constraint item_views_pkey do nothing'
          and p.prosrc ~ 'private.can_access_item\(p_user_id, i.id\)' and p.prosrc ~ 'i.sender_id <> p_user_id'
   from pg_proc as p where p.oid = 'public.mark_items_seen(uuid, uuid, uuid[])'::regprocedure),
  'mark_items_seen : verrou des lignes du destinataire, can_access_item, expéditeur exclu, insertion sans écraser');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'private.received_unseen_calendars()'::regprocedure)
  and (select not p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
       from pg_proc as p where p.oid = 'public.received_unseen_calendars()'::regprocedure),
  'received_unseen_calendars : privée SECURITY DEFINER STABLE, publique SECURITY INVOKER STABLE, search_path vide');
select ok(
  (select bool_and(has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute'))
   from unnest(array['public.received_unseen_calendars()', 'private.received_unseen_calendars()']) as f),
  'received_unseen_calendars : EXECUTE pour authenticated, jamais anon');
select is(
  (select pg_get_function_result('public.received_unseen_calendars()'::regprocedure)),
  'TABLE(calendar_id uuid)',
  'received_unseen_calendars renvoie TABLE(calendar_id uuid)');
select ok(
  not exists (select 1 from unnest(enum_range(null::audit.audit_action)) as v
              where v::text like '%view%' or v::text like '%seen%'),
  'aucun événement de journal pour les vues (aucune valeur ajoutée à audit.audit_action)');
select ok('item_view' = any (enum_range(null::private.auth_attempt_action)::text[]),
  'private.auth_attempt_action contient item_view (relecture N1)');
select results_eq(
  $$ select s.kind::text collate "default", p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) as s (kind),
          lateral private.auth_attempt_policy('item_view', s.kind) as p
     order by 1 $$,
  $$ values ('identifier', 600, interval '1 hour', interval '15 minutes', interval '1 hour'),
            ('ip', 600, interval '1 hour', interval '15 minutes', interval '1 hour') $$,
  'item_view : 600 par heure, verrou de 15 min doublé, plafonné à 1 h (par compte ; IP aux mêmes valeurs)');

-- -----------------------------------------------------------------------------
-- 2. Aucun accès direct
-- -----------------------------------------------------------------------------

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select * from public.item_views $$, '42501', null, 'anon ne lit pas les vues');
select throws_ok($$ insert into public.item_views values (pg_temp.v7('open'), pg_temp.u('bob')) $$, '42501', null,
  'anon n''insère pas de vue');
select throws_ok($$ select pg_temp.mark('bob', 'bob1', array['open']) $$, '42501', null,
  'anon ne peut pas appeler mark_items_seen');
select throws_ok($$ select * from public.received_unseen_calendars() $$, '42501', null,
  'anon ne peut pas appeler received_unseen_calendars');
reset role;

set local role authenticated;
select pg_temp.act_as('bob', 'bob1');
select throws_ok($$ insert into public.item_views values (pg_temp.v7('open'), pg_temp.u('bob')) $$, '42501', null,
  'authenticated n''insère pas directement, même pour lui-même');
select throws_ok($$ update public.item_views set viewer_id = viewer_id $$, '42501', null,
  'authenticated ne modifie pas directement');
select throws_ok($$ delete from public.item_views $$, '42501', null,
  'authenticated ne supprime pas directement');
select throws_ok($$ select pg_temp.mark('bob', 'bob1', array['open']) $$, '42501', null,
  'authenticated ne peut pas appeler mark_items_seen (action serveur seulement)');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select * from public.item_views $$, '42501', null, 'service_role ne lit pas la table');
select throws_ok($$ insert into public.item_views values (pg_temp.v7('open'), pg_temp.u('bob')) $$, '42501', null,
  'service_role n''insère pas directement (fonction seulement)');
reset role;

-- -----------------------------------------------------------------------------
-- 3. mark_items_seen : refus et items ignorés
-- -----------------------------------------------------------------------------

-- Taille du journal avant tout appel de mark_items_seen (comparée en fin de
-- section 7 : aucune vue ne doit être journalisée).
create temporary table audit_before as select count(*) as n from audit.audit_log;

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.mark_items_seen(null, pg_temp.s('bob1'), array[pg_temp.v7('open')]) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), null, array[pg_temp.v7('open')]) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'), null) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'), array[]::uuid[]) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'), array[pg_temp.v7('open'), null]) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'),
          array[[pg_temp.v7('open')], [pg_temp.v7('open2')]]) $$,
     $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'),
          array_append((select array_agg(gen_random_uuid()) from generate_series(1, 250)), pg_temp.v7('open'))) $$
   ]) as q),
  array['22023'],
  'mark : identifiant NULL, tableau NULL, vide, avec un NULL, à deux dimensions, de 251 éléments → 22023');
select throws_ok($$ select pg_temp.mark('bob', 'bob1', array[]::text[]) $$, '22023', 'paramètres invalides',
  'mark : message neutre « paramètres invalides »');
select throws_ok($$ select pg_temp.mark('bob', 'nope', array['open']) $$, '42501', 'opération non autorisée',
  'mark : session inconnue refusée');
select throws_ok($$ select pg_temp.mark('bob', 'bob2', array['open']) $$, '42501', 'opération non autorisée',
  'mark : appareil non vérifié refusé');
select throws_ok($$ select pg_temp.mark('bob', 'carol1', array['open']) $$, '42501', 'opération non autorisée',
  'mark : session vérifiée d''un autre compte refusée');
select lives_ok(
  $$ select public.mark_items_seen(pg_temp.u('bob'), pg_temp.s('bob1'),
       (select array_agg(gen_random_uuid()) from generate_series(1, 250))) $$,
  'mark : 250 identifiants acceptés (inconnus : ignorés)');
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['closed']) $$,
  'mark : case encore fermée (avant reveal_local) ignorée sans erreur');
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['pending']) $$,
  'mark : item en attente ignoré sans erreur');
select lives_ok($$ select pg_temp.mark('alice', 'alice1', array['open', 'open2', 'closed']) $$,
  'mark : l''expéditeur sur ses propres items, ignoré sans erreur');
select lives_ok($$ select pg_temp.mark('eve', 'eve1', array['open']) $$,
  'mark : contact de l''expéditeur non destinataire, ignoré sans erreur');
select lives_ok($$ select pg_temp.mark('zed', 'zed1', array['open', 'other']) $$,
  'mark : compte sans relation, ignoré sans erreur');
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['inconnu']) $$,
  'mark : item inconnu, ignoré sans erreur');
reset role;

select is((select count(*) from public.item_views), 0::bigint,
  'refus et items ignorés : rien n''a été écrit');

-- -----------------------------------------------------------------------------
-- 4. received_unseen_calendars avant toute vue
-- -----------------------------------------------------------------------------

select is(pg_temp.unseen_as('bob', 'bob1'), array['cal', 'cal-b', 'cal-del'],
  'bob : cal, cal-b et cal-del (cases ouvertes non vues) ; pas cal-f (cases futures seulement)');
select is(pg_temp.unseen_as('carol', 'carol1'), array['cal'], 'carol : cal seulement');
select is(pg_temp.unseen_as('alice', 'alice1'), null::text[], 'propriétaire (expéditrice) : rien');
select is(pg_temp.unseen_as('eve', 'eve1'), null::text[], 'contact non destinataire : rien');
select is(pg_temp.unseen_as('zed', 'zed1'), null::text[], 'compte sans relation : rien');
select is(pg_temp.unseen_as('bob', 'bob2'), null::text[], 'bob sans appareil vérifié : rien');
select is(pg_temp.unseen_as('kiri', 'kiri1'), null::text[],
  'kiri (Europe/Paris) : rien, sa case tz est encore fermée');

-- -----------------------------------------------------------------------------
-- 5. mark_items_seen : effet et idempotence
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['open', 'closed', 'pending', 'open', 'inconnu']) $$,
  'mark : bob marque open (doublé), closed, pending et un inconnu');
reset role;
select results_eq(
  $$ select item_id, viewer_id from public.item_views $$,
  $$ values (pg_temp.v7('open'), pg_temp.u('bob')) $$,
  'seul open (ouvert) est écrit, une fois ; closed, pending et inconnu ignorés');
select is(pg_temp.unseen_as('bob', 'bob1'), array['cal', 'cal-b', 'cal-del'],
  'bob : cal reste à voir (open2 ouverte et non vue)');

set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['open', 'open2']) $$,
  'mark : rejeu sur open (déjà vu) et open2');
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['open', 'open2']) $$,
  'mark : rejeu complet, sans erreur (idempotent)');
select lives_ok($$ select pg_temp.mark('carol', 'carol1', array['open']) $$, 'mark : carol voit open');
reset role;
select is((select count(*) from public.item_views where viewer_id = pg_temp.u('bob')), 2::bigint,
  'bob : deux lignes exactement (open, open2), sans doublon');
select is(pg_temp.unseen_as('bob', 'bob1'), array['cal-b', 'cal-del'],
  'bob : cal n''est plus à voir (closed fermée, pending en attente ne comptent pas)');
select is(pg_temp.unseen_as('carol', 'carol1'), array['cal'],
  'carol : cal encore à voir (open2), indépendamment des vues de bob');

-- -----------------------------------------------------------------------------
-- 6. RLS : aucun accusé de lecture
-- -----------------------------------------------------------------------------

select is(pg_temp.visible_views('bob', 'bob1'), 2::bigint, 'bob lit ses deux vues');
select is(pg_temp.visible_views('carol', 'carol1'), 1::bigint,
  'carol lit sa seule vue, jamais celles de bob (même item)');
select is(pg_temp.visible_views('alice', 'alice1'), 0::bigint,
  'l''expéditrice ne lit AUCUNE vue de ses items (aucun accusé de lecture)');
select is(pg_temp.visible_views('eve', 'eve1'), 0::bigint, 'contact : rien');
select is(pg_temp.visible_views('zed', 'zed1'), 0::bigint, 'compte sans relation : rien');
select is(pg_temp.visible_views('bob', 'bob2'), 0::bigint, 'bob sans appareil vérifié : rien');

-- -----------------------------------------------------------------------------
-- 7. Avant / après ouverture (fuseau de kiri)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.mark('kiri', 'kiri1', array['tz']) $$,
  'mark : kiri sur tz encore fermée chez elle, ignoré');
reset role;
select is((select count(*) from public.item_views where viewer_id = pg_temp.u('kiri')), 0::bigint,
  'avant reveal_local dans son fuseau : rien d''écrit');

-- kiri passe en Pacific/Kiritimati (UTC+14 ; trigger des fuseaux suspendu :
-- effectif tout de suite, comme après les 24 h) : tz, datée de now() UTC +
-- 13 h, est ouverte chez elle depuis 1 h. Sa date dépasse l'heure UTC murale :
-- le préfiltre de received_unseen_calendars doit la garder.
alter table public.profiles disable trigger apply_timezone_rules;
update public.profiles set timezone = 'Pacific/Kiritimati' where user_id = pg_temp.u('kiri');
alter table public.profiles enable trigger apply_timezone_rules;

select is(pg_temp.unseen_as('kiri', 'kiri1'), array['cal-t'],
  'après ouverture : cal-t à voir pour kiri (case datée au-delà de l''heure UTC, préfiltre correct)');
set local role service_role;
select lives_ok($$ select pg_temp.mark('kiri', 'kiri1', array['tz']) $$, 'mark : kiri voit tz, ouverte');
reset role;
select is((select count(*) from public.item_views where viewer_id = pg_temp.u('kiri')), 1::bigint,
  'après reveal_local : la vue est écrite');
select is(pg_temp.unseen_as('kiri', 'kiri1'), null::text[], 'après la vue : plus rien à voir pour kiri');
select is((select count(*) from audit.audit_log), (select n from audit_before),
  'aucun événement de journal pour les vues (sections 3 à 7)');

-- -----------------------------------------------------------------------------
-- 8. Calendrier supprimé logiquement
-- -----------------------------------------------------------------------------

update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-del');
select is(pg_temp.unseen_as('bob', 'bob1'), array['cal-b'], 'calendrier supprimé : cal-del n''est plus à voir');
set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['del-item']) $$,
  'mark : item d''un calendrier supprimé, ignoré sans erreur');
reset role;
select is((select count(*) from public.item_views where item_id = pg_temp.v7('del-item')), 0::bigint,
  'calendrier supprimé : rien d''écrit');

-- -----------------------------------------------------------------------------
-- 9. Retrait d'un destinataire
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['other']) $$, 'mark : bob voit other (cal-b)');
reset role;
select is(pg_temp.unseen_as('bob', 'bob1'), null::text[], 'bob : plus rien à voir');

delete from public.calendar_recipients
where calendar_id = pg_temp.v7('cal-b') and recipient_id = pg_temp.u('bob');
select results_eq(
  $$ select (select count(*) from public.item_views where viewer_id = pg_temp.u('bob') and item_id = pg_temp.v7('other')),
            (select count(*) from public.item_views where viewer_id = pg_temp.u('bob')),
            (select count(*) from public.item_views where viewer_id = pg_temp.u('carol')) $$,
  $$ values (0::bigint, 2::bigint, 1::bigint) $$,
  'retrait de bob de cal-b : sa vue de other disparaît ; celles de cal et celle de carol restent');
set local role service_role;
select lives_ok($$ select pg_temp.mark('bob', 'bob1', array['other']) $$,
  'mark : destinataire retiré, ignoré sans erreur');
reset role;
select is((select count(*) from public.item_views where item_id = pg_temp.v7('other')), 0::bigint,
  'destinataire retiré : rien d''écrit');
select is(pg_temp.unseen_as('bob', 'bob1'), null::text[], 'destinataire retiré : cal-b absent');

-- -----------------------------------------------------------------------------
-- 10. Remplacement du média
-- -----------------------------------------------------------------------------

-- kiri revient en Europe/Paris : tz se referme pour tous les destinataires
-- actuels, jamais livrée, donc remplaçable.
alter table public.profiles disable trigger apply_timezone_rules;
update public.profiles set timezone = 'Europe/Paris' where user_id = pg_temp.u('kiri');
alter table public.profiles enable trigger apply_timezone_rules;

set local role service_role;
select is(
  public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('tz'), 2,
                            'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
                            array[pg_temp.u('alice'), pg_temp.u('kiri')],
                            array[pg_temp.b(11, 80), pg_temp.b(11, 80)],
                            array[pg_temp.b(12, 64), pg_temp.b(12, 64)]),
  1,
  'case refermée : alice remplace le média de tz (révision 2)');
reset role;
select is((select count(*) from public.item_views where item_id = pg_temp.v7('tz')), 0::bigint,
  'remplacement : la vue de kiri sur l''ancien média a disparu');

-- Confirmation de l'envoi du nouveau média (pending → ready, propriétaire de
-- la base : mark_item_uploaded vérifierait le stockage, absent ici).
update public.items set status = 'ready' where id = pg_temp.v7('tz');

alter table public.profiles disable trigger apply_timezone_rules;
update public.profiles set timezone = 'Pacific/Kiritimati' where user_id = pg_temp.u('kiri');
alter table public.profiles enable trigger apply_timezone_rules;
select is(pg_temp.unseen_as('kiri', 'kiri1'), array['cal-t'],
  'remplacement : cal-t redevient à voir pour kiri (nouveau média)');

select lives_ok($$ update public.items set first_delivered_at = now() where id = pg_temp.v7('open') $$,
  'pose de first_delivered_at sur open (même révision)');
select is((select count(*) from public.item_views where item_id = pg_temp.v7('open')), 2::bigint,
  'sans changement de révision, les vues restent (bob et carol)');

-- -----------------------------------------------------------------------------
-- 11. Cascades
-- -----------------------------------------------------------------------------

delete from auth.users where id = pg_temp.u('carol');
select results_eq(
  $$ select (select count(*) from public.item_views where viewer_id = pg_temp.u('carol')),
            (select count(*) from public.item_views where viewer_id = pg_temp.u('bob')) $$,
  $$ values (0::bigint, 2::bigint) $$,
  'cascade : supprimer le compte de carol supprime ses vues, pas celles de bob');

delete from public.calendars where id = pg_temp.v7('cal');
select is((select count(*) from public.item_views where viewer_id = pg_temp.u('bob')), 0::bigint,
  'cascade : supprimer le calendrier (et ses items) supprime leurs vues');

-- -----------------------------------------------------------------------------
-- 12. Compteur item_view (enveloppe de l'action serveur)
-- -----------------------------------------------------------------------------

-- Par compte : 599 appels permis, le 600e permis et verrouillant, le suivant
-- refusé sans comptage ; par IP : hors liste fermée (22023).
set local role service_role;
select is(
  (select count(*) from generate_series(1, 599) as g,
          -- Argument dépendant de g : sans cela, Postgres n'exécuterait la
          -- fonction qu'une fois (résultat du Function Scan relu).
          lateral public.consume_auth_attempt('item_view', 'identifier', pg_temp.b(77, 32 + 0 * g)) as c
   where c.allowed and c.locked_until is null),
  599::bigint,
  'item_view par compte : 599 appels permis sans verrou');
select ok(
  (select c.allowed and c.locked_until between now() + interval '14 minutes' and now() + interval '16 minutes'
   from public.consume_auth_attempt('item_view', 'identifier', pg_temp.b(77, 32)) as c),
  'item_view par compte : le 600e appel est permis et pose un verrou de 15 min');
select ok(
  (select not c.allowed from public.consume_auth_attempt('item_view', 'identifier', pg_temp.b(77, 32)) as c),
  'item_view par compte : l''appel suivant est refusé');
select throws_ok($$ select * from public.consume_auth_attempt('item_view', 'ip', pg_temp.b(78, 32)) $$,
  '22023', null, 'item_view par IP : hors liste fermée');
select throws_ok($$ select public.clear_auth_attempts('item_view', 'identifier', pg_temp.b(77, 32)) $$,
  '22023', null, 'item_view : jamais effacé par l''enveloppe');
reset role;

select * from finish();
rollback;
