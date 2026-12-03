-- =============================================================================
-- Tests des réactions sur les photos reçues (pgTAP), migration
-- 20261212090000_item_reactions (ADR 0036, D3) :
--   1. structure : domaine public.sealed_item_reaction (2 096 octets exactement),
--      table public.item_reactions (colonnes, types, NOT NULL sauf les deux
--      scellés d'une tombe, clé primaire composite, clés étrangères en
--      cascade, CHECK de révision et de cohérence des scellés, index de
--      l'auteur, triggers), RLS et ses deux politiques, droits (SELECT pour
--      authenticated seulement), fonctions SECURITY DEFINER, search_path vide,
--      VOLATILE, EXECUTE pour service_role seulement, verrous lus dans le corps ;
--   2. aucun accès direct : anon ne lit ni n'appelle rien, authenticated
--      n'écrit pas et n'appelle aucune fonction d'écriture ;
--   3. set_item_reaction, refus : paramètres NULL et tailles (22023), session
--      inconnue, non vérifiée, d'un autre compte (42501), puis P0002 identique
--      pour une case fermée (avant reveal_local), un item en attente,
--      l'expéditeur, un contact non destinataire, un compte sans relation, un
--      item inconnu, un calendrier supprimé ; rien d'écrit ;
--   4. set_item_reaction, révisions : 1 puis 2, révision rejouée ou sautée
--      (40001), première réaction en révision 2 (40001), contenu remplacé,
--      created_at conservé ; aucun événement de journal ;
--   5. trigger de règles (propriétaire de la base) : insertion hors révision 1,
--      insertion d'une tombe, révision sautée, identité modifiée → 42501 ;
--      un seul scellé NULL → 23514 (item_reactions_sealed_check) ;
--   6. RLS : l'auteur lit la sienne seulement, l'expéditeur toutes celles de
--      ses items, un autre destinataire ne lit pas celle des autres, un
--      contact ou un tiers rien, sans appareil vérifié rien ; calendrier
--      supprimé : l'auteur ne la lit plus, l'expéditeur si ;
--   7. delete_item_reaction (tombe signée, relecture ADR 0036, B1) :
--      paramètres (22023, dont révision < 2 et signature mal formée), appareil
--      vérifié (42501), sans ligne → rien, révision rejouée ou sautée → 40001,
--      cycle complet réagir (1) → modifier (2) → retirer (tombe 3) → réagir
--      (4), tombe lue par l'auteur et l'expéditeur, retrait d'une tombe → rien,
--      la réaction de l'autre destinataire intacte ;
--   8. retrait d'un destinataire : ses réactions sur les items du calendrier
--      disparaissent, celles d'un autre calendrier et des autres destinataires
--      restent ; retrait du contact (cascade) aussi ;
--  8 bis. remplacement de la photo (trigger remove_reactions_on_replace des
--      items) : kiri (UTC+14) réagit à une case ouverte chez lui seul, la case
--      se referme (fuseau changé vers Europe/Paris, sans livraison) : kiri ne
--      relit plus sa réaction (RLS) et set_item_reaction lui répond P0002
--      (relecture N4) ; alice remplace la photo par public.replace_item_media
--      → réactions effacées ;
--      la pose de first_delivered_at (même révision) ne les touche pas ;
--   9. cascades : suppression de l'item (avec son calendrier) et du compte.
--
-- Concurrence : pgTAP s'exécute dans une seule session ; deux écritures
-- simultanées ne peuvent pas être jouées ici. Le test vérifie que le corps de
-- set_item_reaction verrouille la ligne du destinataire et l'item (FOR KEY
-- SHARE) et la réaction (FOR UPDATE), et que l'insertion d'une première
-- réaction passe par `on conflict do nothing` (40001 sinon).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire et expéditrice),
-- bob et carol (destinataires de cal), eve (contact d'alice, non
-- destinataire), zed (sans relation), dan (destinataire de cal-c, retiré en
-- cascade de son contact), kiri (Pacific/Kiritimati, UTC+14, destinataire de
-- cal-t). Sessions md5('session:' || code) : « 1 » vérifiée,
-- bob2 et alice2 non vérifiées. Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(101);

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

-- Vrai si la valeur est acceptée par le domaine.
create function pg_temp.domain_ok(p_value bytea)
returns boolean
language plpgsql
as $$
begin
  perform p_value::public.sealed_item_reaction;
  return true;
exception
  when check_violation then
    return false;
end;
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

-- Réaction de p_name depuis la session p_code (service_role, comme l'action
-- serveur) : scellés remplis de l'octet p_byte, signature de l'octet p_byte + 1.
create function pg_temp.react(p_name text, p_code text, p_item text, p_revision integer, p_byte integer)
returns void
language sql
as $$
  select public.set_item_reaction(pg_temp.u(p_name), pg_temp.s(p_code), pg_temp.v7(p_item), p_revision,
                                   pg_temp.b(p_byte, 2096), pg_temp.b(p_byte, 2096), pg_temp.b(p_byte + 1, 64));
$$;
grant execute on function pg_temp.react(text, text, text, integer, integer) to anon, authenticated, service_role;

-- Retrait (tombe) par p_name depuis la session p_code, à la révision
-- p_revision, signature remplie de l'octet p_byte (service_role).
create function pg_temp.retire(p_name text, p_code text, p_item text, p_revision integer, p_byte integer)
returns void
language sql
as $$
  select public.delete_item_reaction(pg_temp.u(p_name), pg_temp.s(p_code), pg_temp.v7(p_item), p_revision,
                                     pg_temp.b(p_byte, 64));
$$;
grant execute on function pg_temp.retire(text, text, text, integer, integer) to anon, authenticated, service_role;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'dan', 'kiri']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, case when n = 'kiri' then 'Pacific/Kiritimati' else 'Europe/Paris' end
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'dan', 'kiri']) as n;
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'bob'), ('bob', 'alice'), ('alice', 'carol'), ('carol', 'alice'),
             ('alice', 'eve'), ('eve', 'alice'), ('alice', 'dan'), ('dan', 'alice'),
             ('alice', 'kiri'), ('kiri', 'alice')) as v (a, b);

select pg_temp.add_session(n, n || '1', true)
from unnest(array['alice', 'bob', 'carol', 'eve', 'zed', 'dan', 'kiri']) as n;
select pg_temp.add_session('bob', 'bob2', false);
select pg_temp.add_session('alice', 'alice2', false);
select set_config('request.jwt.claims', '', true);

-- Calendriers d'alice :
--   cal     : bob, carol ; open et open2 (ouvertes), closed (fermée jusqu'en
--             2100), pending (date passée, en attente) ;
--   cal-b   : bob seul ; other (ouverte) : retrait de bob en section 8 ;
--   cal-c   : dan seul ; c-item (ouverte) : retrait du contact de dan ;
--   cal-del : bob ; del-item (ouverte) ; supprimé logiquement en section 6,
--             puis définitivement en section 9 ;
--   cal-t   : kiri seule ; tz (date = maintenant UTC + 13 h : ouverte chez
--             kiri depuis 1 h, fermée en Europe/Paris), remplacée en 8 bis.
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal', 'cal-b', 'cal-c', 'cal-del', 'cal-t']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from (values ('cal', 'bob'), ('cal', 'carol'), ('cal-b', 'bob'), ('cal-c', 'dan'), ('cal-del', 'bob'),
             ('cal-t', 'kiri')) as v (c, r);

select pg_temp.add_item('cal', 'open', '2020-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'open2', '2020-12-02 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'closed', '2100-12-01 00:00:00', array['alice', 'bob', 'carol'], true);
select pg_temp.add_item('cal', 'pending', '2020-12-03 00:00:00', array['alice', 'bob', 'carol'], false);
select pg_temp.add_item('cal-b', 'other', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-c', 'c-item', '2020-12-01 00:00:00', array['alice', 'dan'], true);
select pg_temp.add_item('cal-del', 'del-item', '2020-12-01 00:00:00', array['alice', 'bob'], true);
select pg_temp.add_item('cal-t', 'tz', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri'], true);

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select ok(
  pg_temp.domain_ok(pg_temp.b(1, 2096))
    and not pg_temp.domain_ok(pg_temp.b(1, 2095))
    and not pg_temp.domain_ok(pg_temp.b(1, 2097))
    and not pg_temp.domain_ok(''::bytea),
  'sealed_item_reaction : 2 096 octets acceptés ; 2 095, 2 097 et vide refusés');

select columns_are('public', 'item_reactions',
  array['item_id', 'author_id', 'revision', 'sealed_for_sender', 'sealed_for_author', 'author_signature',
        'created_at', 'updated_at'],
  'item_reactions : item, auteur, révision, deux scellés, signature, dates');
select col_is_pk('public', 'item_reactions', array['item_id', 'author_id'],
  'clé primaire composite (item_id, author_id) : une réaction par destinataire et par photo');
select results_eq(
  $$ select a.attname::text collate "default", format_type(a.atttypid, a.atttypmod) collate "default", a.attnotnull
     from pg_attribute as a
     where a.attrelid = 'public.item_reactions'::regclass and a.attnum > 0 and not a.attisdropped
     order by a.attnum $$,
  $$ values ('item_id', 'uuid', true), ('author_id', 'uuid', true), ('revision', 'integer', true),
            ('sealed_for_sender', 'sealed_item_reaction', false), ('sealed_for_author', 'sealed_item_reaction', false),
            ('author_signature', 'ed25519_signature', true), ('created_at', 'timestamp with time zone', true),
            ('updated_at', 'timestamp with time zone', true) $$,
  'types (domaines des scellés et de la signature) ; NOT NULL partout sauf les scellés (tombe)');
select results_eq(
  $$ select k.conname::text collate "default", pg_get_constraintdef(k.oid) collate "default"
     from pg_constraint as k
     where k.conrelid = 'public.item_reactions'::regclass and k.contype in ('f', 'c')
     order by k.conname $$,
  $$ values ('item_reactions_author_id_fkey', 'FOREIGN KEY (author_id) REFERENCES profiles(user_id) ON DELETE CASCADE'),
            ('item_reactions_item_id_fkey', 'FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE'),
            ('item_reactions_revision_check', 'CHECK ((revision >= 1))'),
            ('item_reactions_sealed_check',
             'CHECK (((sealed_for_sender IS NULL) = (sealed_for_author IS NULL)))') $$,
  'clés étrangères vers items et profiles en cascade, révision ≥ 1, deux scellés ou aucun');
select has_index('public', 'item_reactions', 'item_reactions_author_id_idx', array['author_id'],
  'index sur author_id (RLS de l''auteur, cascade du compte, retrait d''un destinataire)');
select results_eq(
  $$ select t.tgname::text collate "default" from pg_trigger as t
     where t.tgrelid = 'public.item_reactions'::regclass and not t.tgisinternal order by t.tgname $$,
  $$ values ('apply_rules'), ('set_updated_at') $$,
  'triggers apply_rules et set_updated_at');
select is(
  (select pg_get_triggerdef(t.oid) from pg_trigger as t
   where t.tgrelid = 'public.items'::regclass and t.tgname = 'remove_reactions_on_replace'),
  'CREATE TRIGGER remove_reactions_on_replace AFTER UPDATE OF revision ON public.items FOR EACH ROW '
    || 'WHEN ((new.revision <> old.revision)) EXECUTE FUNCTION private.items_remove_reactions_on_replace()',
  'items : trigger remove_reactions_on_replace (AFTER UPDATE OF revision, révision changée seulement)');
select ok(
  not has_function_privilege('authenticated', 'private.items_remove_reactions_on_replace()', 'execute')
    and not has_function_privilege('service_role', 'private.items_remove_reactions_on_replace()', 'execute'),
  'items_remove_reactions_on_replace : aucun EXECUTE pour les rôles de l''API');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'public.item_reactions'::regclass),
  'RLS activée');
select policies_are('public', 'item_reactions',
  array['item_reactions_select_author', 'item_reactions_select_sender'],
  'deux politiques seulement : auteur et expéditeur');
select is_empty(
  $$ select policyname from pg_policies
     where schemaname = 'public' and tablename = 'item_reactions'
       and (cmd <> 'SELECT' or roles <> array['authenticated']::name[]) $$,
  'les politiques sont en SELECT, pour authenticated seulement');
select table_privs_are('public', 'item_reactions', 'anon', array[]::text[], 'anon n''a aucun droit sur la table');
select table_privs_are('public', 'item_reactions', 'authenticated', array['SELECT'],
  'authenticated : SELECT seulement');
select table_privs_are('public', 'item_reactions', 'service_role', array[]::text[],
  'service_role n''a aucun droit sur la table (fonctions seulement)');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
                   and p.prorettype = 'void'::regtype)
   from pg_proc as p
   where p.oid in ('public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea)'::regprocedure,
                   'public.delete_item_reaction(uuid, uuid, uuid, integer, bytea)'::regprocedure)),
  'les deux fonctions : SECURITY DEFINER, search_path vide, VOLATILE, renvoient void');
select ok(
  (select bool_and(has_function_privilege('service_role', f, 'execute')
                   and not has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute'))
   from unnest(array['public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea)',
                     'public.delete_item_reaction(uuid, uuid, uuid, integer, bytea)']) as f),
  'EXECUTE pour service_role seulement sur les deux fonctions');
select ok(
  (select p.prosrc ~ 'for key share of i, r' and p.prosrc ~ 'for update'
          and p.prosrc ~ 'on conflict on constraint item_reactions_pkey do nothing'
   from pg_proc as p
   where p.oid = 'public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea)'::regprocedure),
  'set_item_reaction verrouille destinataire et item (FOR KEY SHARE), la réaction (FOR UPDATE), insère sans écraser');
select ok(
  (select p.prosrc ~ 'for update' and p.prosrc !~* 'delete from'
   from pg_proc as p
   where p.oid = 'public.delete_item_reaction(uuid, uuid, uuid, integer, bytea)'::regprocedure),
  'delete_item_reaction verrouille la ligne (FOR UPDATE) et ne supprime rien physiquement (tombe)');
select ok(
  not exists (select 1 from pg_enum where enumlabel like '%reaction%'),
  'aucune valeur d''enum ajoutée (ni journal ni compteur dédié)');

-- -----------------------------------------------------------------------------
-- 2. Aucun accès direct
-- -----------------------------------------------------------------------------

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select * from public.item_reactions $$, '42501', null, 'anon ne lit pas les réactions');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 1, 20) $$, '42501', null,
  'anon ne peut pas appeler set_item_reaction');
select throws_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 2, 90) $$,
  '42501', null, 'anon ne peut pas appeler delete_item_reaction');
reset role;

set local role authenticated;
select pg_temp.act_as('bob', 'bob1');
select throws_ok(
  $$ insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature)
     values (pg_temp.v7('open'), pg_temp.u('bob'), pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
  '42501', null, 'authenticated n''insère pas directement, même pour lui-même');
select throws_ok($$ update public.item_reactions set revision = revision + 1 $$, '42501', null,
  'authenticated ne modifie pas directement');
select throws_ok($$ delete from public.item_reactions $$, '42501', null,
  'authenticated ne supprime pas directement');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 1, 20) $$, '42501', null,
  'authenticated ne peut pas appeler set_item_reaction (action serveur seulement)');
select throws_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 2, 90) $$,
  '42501', null, 'authenticated ne peut pas appeler delete_item_reaction');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 3. set_item_reaction : refus
-- -----------------------------------------------------------------------------

set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.set_item_reaction(null, pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), null, pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), null, 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), null, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, null, pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), null, pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), null) $$
   ]) as q),
  array['22023'],
  'set : chaque argument NULL est refusé en 22023');
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2095), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2097), pg_temp.b(2, 64)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 63)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 65)) $$,
     $$ select public.set_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 1, ''::bytea, pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$
   ]) as q),
  array['22023'],
  'set : scellé de 2 095 ou 2 097 octets, vide, signature de 63 ou 65 octets refusés en 22023');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 0, 20) $$, '22023', 'paramètres invalides',
  'set : révision 0 refusée en 22023');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', -1, 20) $$, '22023', 'paramètres invalides',
  'set : révision négative refusée en 22023');
select throws_ok($$ select pg_temp.react('bob', 'nope', 'open', 1, 20) $$, '42501', 'opération non autorisée',
  'set : session inconnue refusée');
select throws_ok($$ select pg_temp.react('bob', 'bob2', 'open', 1, 20) $$, '42501', 'opération non autorisée',
  'set : appareil non vérifié refusé');
select throws_ok($$ select pg_temp.react('bob', 'carol1', 'open', 1, 20) $$, '42501', 'opération non autorisée',
  'set : session vérifiée d''un autre compte refusée');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'closed', 1, 20) $$, 'P0002', 'item introuvable',
  'set : case encore fermée (avant reveal_local dans le fuseau du destinataire) refusée en P0002');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'pending', 1, 20) $$, 'P0002', 'item introuvable',
  'set : item en attente, même réponse');
select throws_ok($$ select pg_temp.react('alice', 'alice1', 'open', 1, 20) $$, 'P0002', 'item introuvable',
  'set : l''expéditeur ne réagit pas à sa propre photo, même réponse');
select throws_ok($$ select pg_temp.react('eve', 'eve1', 'open', 1, 20) $$, 'P0002', 'item introuvable',
  'set : contact de l''expéditeur non destinataire, même réponse');
select throws_ok($$ select pg_temp.react('zed', 'zed1', 'open', 1, 20) $$, 'P0002', 'item introuvable',
  'set : compte sans relation, même réponse');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'inconnu', 1, 20) $$, 'P0002', 'item introuvable',
  'set : item inconnu, même réponse');
reset role;

select is((select count(*) from public.item_reactions), 0::bigint, 'les refus n''ont rien écrit');

-- -----------------------------------------------------------------------------
-- 4. set_item_reaction : création et révisions
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.react('bob', 'bob1', 'open', 1, 20) $$,
  'set : bob réagit à une case ouverte (révision 1)');
reset role;
select results_eq(
  $$ select item_id, author_id, revision, sealed_for_sender::bytea, sealed_for_author::bytea,
            author_signature::bytea, created_at, updated_at
     from public.item_reactions $$,
  $$ values (pg_temp.v7('open'), pg_temp.u('bob'), 1, pg_temp.b(20, 2096), pg_temp.b(20, 2096), pg_temp.b(21, 64),
             now(), now()) $$,
  'set : ligne créée (item, auteur, révision 1, scellés, signature, dates du serveur)');

set local role service_role;
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 1, 22) $$, '40001', 'données périmées',
  'set : révision 1 rejouée refusée en 40001');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 3, 22) $$, '40001', 'données périmées',
  'set : révision sautée (3 après 1) refusée en 40001');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 2147483647, 22) $$, '40001', 'données périmées',
  'set : révision maximale sautée refusée en 40001 (sans débordement)');
select throws_ok($$ select pg_temp.react('carol', 'carol1', 'open', 2, 30) $$, '40001', 'données périmées',
  'set : première réaction en révision 2 refusée en 40001');
reset role;

-- created_at reculé d'un jour (triggers suspendus) : il doit être conservé
-- par la modification, et updated_at avancé.
alter table public.item_reactions disable trigger apply_rules;
alter table public.item_reactions disable trigger set_updated_at;
update public.item_reactions set created_at = now() - interval '1 day', updated_at = now() - interval '1 day';
alter table public.item_reactions enable trigger apply_rules;
alter table public.item_reactions enable trigger set_updated_at;

set local role service_role;
select lives_ok($$ select pg_temp.react('bob', 'bob1', 'open', 2, 22) $$,
  'set : bob modifie sa réaction (révision 2)');
reset role;
select results_eq(
  $$ select revision, sealed_for_sender::bytea, sealed_for_author::bytea, author_signature::bytea,
            created_at, updated_at
     from public.item_reactions where item_id = pg_temp.v7('open') and author_id = pg_temp.u('bob') $$,
  $$ values (2, pg_temp.b(22, 2096), pg_temp.b(22, 2096), pg_temp.b(23, 64), now() - interval '1 day', now()) $$,
  'set : révision 2, contenu remplacé, created_at conservé, updated_at avancé');

set local role service_role;
select lives_ok(
  $$ select pg_temp.react('carol', 'carol1', 'open', 1, 30);
     select pg_temp.react('bob', 'bob1', 'open2', 1, 40);
     select pg_temp.react('bob', 'bob1', 'other', 1, 50);
     select pg_temp.react('bob', 'bob1', 'del-item', 1, 60);
     select pg_temp.react('dan', 'dan1', 'c-item', 1, 70) $$,
  'set : carol sur open, bob sur open2, other et del-item, dan sur c-item');
reset role;
select is(
  (select count(*) from audit.audit_log
   where target_id in (select pg_temp.v7(x) from unnest(array['open', 'open2', 'other', 'del-item', 'c-item']) as x)),
  0::bigint,
  'aucun événement de journal pour les réactions');

-- -----------------------------------------------------------------------------
-- 5. Trigger de règles (propriétaire de la base, défense en profondeur)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.item_reactions (item_id, author_id, revision, sealed_for_sender, sealed_for_author, author_signature)
     values (pg_temp.v7('open2'), pg_temp.u('carol'), 2, pg_temp.b(1, 2096), pg_temp.b(1, 2096), pg_temp.b(2, 64)) $$,
  '42501', null, 'trigger : insertion hors révision 1 refusée');
select throws_ok(
  $$ insert into public.item_reactions (item_id, author_id, revision, sealed_for_sender, sealed_for_author, author_signature)
     values (pg_temp.v7('open2'), pg_temp.u('carol'), 1, null, null, pg_temp.b(2, 64)) $$,
  '42501', null, 'trigger : insertion directe d''une tombe refusée (une tombe ne naît que d''un retrait)');
select throws_ok(
  $$ update public.item_reactions set sealed_for_sender = null, revision = revision + 1
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  '23514', null, 'CHECK : un seul scellé NULL refusé (item_reactions_sealed_check)');
select throws_ok(
  $$ update public.item_reactions set revision = revision + 2
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  '42501', null, 'trigger : révision sautée refusée');
select throws_ok(
  $$ update public.item_reactions set sealed_for_sender = pg_temp.b(9, 2096)
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  '42501', null, 'trigger : contenu changé sans nouvelle révision refusé');
select throws_ok(
  $$ update public.item_reactions set item_id = pg_temp.v7('open2'), revision = revision + 1
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  '42501', null, 'trigger : déplacement vers un autre item refusé');
select throws_ok(
  $$ update public.item_reactions set author_id = pg_temp.u('eve'), revision = revision + 1
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  '42501', null, 'trigger : changement d''auteur refusé');

-- -----------------------------------------------------------------------------
-- 6. RLS
-- -----------------------------------------------------------------------------

set local role authenticated;

select pg_temp.act_as('bob', 'bob1');
select set_eq(
  $$ select item_id from public.item_reactions $$,
  $$ select pg_temp.v7(x) from unnest(array['open', 'open2', 'other', 'del-item']) as x $$,
  'bob lit ses quatre réactions, jamais celle de carol sur le même item');
select is_empty(
  $$ select 1 from public.item_reactions where author_id <> pg_temp.u('bob') $$,
  'bob ne lit aucune réaction d''un autre destinataire');

select pg_temp.act_as('carol', 'carol1');
select results_eq(
  $$ select item_id, author_id from public.item_reactions $$,
  $$ values (pg_temp.v7('open'), pg_temp.u('carol')) $$,
  'carol lit sa seule réaction, pas celle de bob sur la même photo');

select pg_temp.act_as('alice', 'alice1');
select set_eq(
  $$ select item_id, author_id from public.item_reactions $$,
  $$ values (pg_temp.v7('open'), pg_temp.u('bob')), (pg_temp.v7('open'), pg_temp.u('carol')),
            (pg_temp.v7('open2'), pg_temp.u('bob')), (pg_temp.v7('other'), pg_temp.u('bob')),
            (pg_temp.v7('del-item'), pg_temp.u('bob')), (pg_temp.v7('c-item'), pg_temp.u('dan')) $$,
  'alice (expéditrice) lit toutes les réactions de ses items');

select pg_temp.act_as('alice', 'alice2');
select is_empty($$ select 1 from public.item_reactions $$,
  'alice sans appareil vérifié ne lit rien');
select pg_temp.act_as('bob', 'bob2');
select is_empty($$ select 1 from public.item_reactions $$,
  'bob sans appareil vérifié ne lit rien, pas même les siennes');
select pg_temp.act_as('eve', 'eve1');
select is_empty($$ select 1 from public.item_reactions $$,
  'eve (contact non destinataire) ne lit rien');
select pg_temp.act_as('zed', 'zed1');
select is_empty($$ select 1 from public.item_reactions $$, 'zed (sans relation) ne lit rien');
reset role;
select set_config('request.jwt.claims', '', true);

-- Calendrier supprimé logiquement : l'auteur n'y a plus accès, l'expéditeur
-- garde la lecture (comme ses items).
update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-del');
set local role authenticated;
select pg_temp.act_as('bob', 'bob1');
select is_empty($$ select 1 from public.item_reactions where item_id = pg_temp.v7('del-item') $$,
  'calendrier supprimé : l''auteur ne lit plus sa réaction (can_access_item)');
select pg_temp.act_as('alice', 'alice1');
select isnt_empty($$ select 1 from public.item_reactions where item_id = pg_temp.v7('del-item') $$,
  'calendrier supprimé : l''expéditeur la lit encore');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'del-item', 2, 61) $$, 'P0002', 'item introuvable',
  'set : calendrier supprimé, P0002 identique');
reset role;

-- -----------------------------------------------------------------------------
-- 7. delete_item_reaction : la tombe signée
-- -----------------------------------------------------------------------------

-- État : bob a réagi à open en révision 1 puis 2 (section 4), carol en 1.
set local role service_role;
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select public.delete_item_reaction(null, pg_temp.s('bob1'), pg_temp.v7('open'), 3, pg_temp.b(90, 64)) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), null, pg_temp.v7('open'), 3, pg_temp.b(90, 64)) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), null, 3, pg_temp.b(90, 64)) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), null, pg_temp.b(90, 64)) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 3, null) $$
   ]) as q),
  array['22023'],
  'retrait : chaque argument NULL est refusé en 22023');
select is(
  (select array_agg(distinct pg_temp.outcome(q))
   from unnest(array[
     $$ select pg_temp.retire('bob', 'bob1', 'open', 1, 90) $$,
     $$ select pg_temp.retire('bob', 'bob1', 'open', 0, 90) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 3, pg_temp.b(90, 63)) $$,
     $$ select public.delete_item_reaction(pg_temp.u('bob'), pg_temp.s('bob1'), pg_temp.v7('open'), 3, pg_temp.b(90, 65)) $$
   ]) as q),
  array['22023'],
  'retrait : révision < 2 (une tombe suit toujours une réaction) ou signature de 63 ou 65 octets : 22023');
select throws_ok($$ select pg_temp.retire('bob', 'bob2', 'open', 3, 90) $$,
  '42501', 'opération non autorisée', 'retrait : appareil non vérifié refusé');
select throws_ok($$ select pg_temp.retire('bob', 'carol1', 'open', 3, 90) $$,
  '42501', 'opération non autorisée', 'retrait : session d''un autre compte refusée');
select lives_ok(
  $$ select pg_temp.retire('eve', 'eve1', 'open', 2, 90);
     select pg_temp.retire('bob', 'bob1', 'inconnu', 2, 90) $$,
  'retrait sans ligne (eve sur open, bob sur un item inconnu) : rien, sans erreur…');
reset role;
select results_eq(
  $$ select author_id, revision, sealed_for_sender is null from public.item_reactions
     where item_id = pg_temp.v7('open') order by author_id $$,
  $$ select * from (values (pg_temp.u('bob'), 2, false), (pg_temp.u('carol'), 1, false)) as v (a, r, t)
     order by a $$,
  '… aucune ligne créée ni modifiée');

set local role service_role;
select throws_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 2, 90) $$, '40001', 'données périmées',
  'retrait : révision rejouée (2) refusée en 40001');
select throws_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 4, 90) $$, '40001', 'données périmées',
  'retrait : révision sautée (4) refusée en 40001');
select lives_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 3, 90) $$,
  'retrait : bob retire sa réaction (tombe en révision 3)');
reset role;
select results_eq(
  $$ select revision, sealed_for_sender, sealed_for_author, author_signature::bytea, updated_at
     from public.item_reactions where item_id = pg_temp.v7('open') and author_id = pg_temp.u('bob') $$,
  $$ values (3, null::public.sealed_item_reaction, null::public.sealed_item_reaction, pg_temp.b(90, 64), now()) $$,
  'tombe : la ligne reste, révision 3, scellés NULL, signature de la tombe');
select results_eq(
  $$ select revision, sealed_for_sender::bytea from public.item_reactions
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('carol') $$,
  $$ values (1, pg_temp.b(30, 2096)) $$,
  'tombe : la réaction de carol sur la même photo est intacte');

-- RLS inchangée : la tombe se lit comme une réaction (les clients vérifient
-- sa signature).
set local role authenticated;
select pg_temp.act_as('bob', 'bob1');
select results_eq(
  $$ select revision, sealed_for_author is null from public.item_reactions where item_id = pg_temp.v7('open') $$,
  $$ values (3, true) $$,
  'tombe : bob la relit (révision 3, sans scellé)');
select pg_temp.act_as('alice', 'alice1');
select results_eq(
  $$ select revision, sealed_for_sender is null from public.item_reactions
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('bob') $$,
  $$ values (3, true) $$,
  'tombe : l''expéditrice la lit aussi');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select lives_ok($$ select pg_temp.retire('bob', 'bob1', 'open', 4, 91) $$,
  'retrait d''une tombe : rien, sans erreur (idempotent)…');
reset role;
select results_eq(
  $$ select revision, author_signature::bytea from public.item_reactions
     where item_id = pg_temp.v7('open') and author_id = pg_temp.u('bob') $$,
  $$ values (3, pg_temp.b(90, 64)) $$,
  '… la tombe est inchangée (révision 3, même signature)');

set local role service_role;
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 1, 24) $$, '40001', 'données périmées',
  'après une tombe, une réaction en révision 1 est refusée (la révision ne redescend jamais)');
select throws_ok($$ select pg_temp.react('bob', 'bob1', 'open', 5, 24) $$, '40001', 'données périmées',
  'après une tombe, une révision sautée est refusée');
select lives_ok($$ select pg_temp.react('bob', 'bob1', 'open', 4, 24) $$,
  'après une tombe, bob réagit de nouveau en révision 4');
reset role;
select results_eq(
  $$ select revision, sealed_for_sender::bytea, sealed_for_author::bytea, author_signature::bytea
     from public.item_reactions where item_id = pg_temp.v7('open') and author_id = pg_temp.u('bob') $$,
  $$ values (4, pg_temp.b(24, 2096), pg_temp.b(24, 2096), pg_temp.b(25, 64)) $$,
  'cycle complet 1 → 2 → tombe 3 → 4 : nouvelle réaction en révision 4');

-- -----------------------------------------------------------------------------
-- 8. Retrait d'un destinataire
-- -----------------------------------------------------------------------------

set local role service_role;
select is(
  public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal-b'), pg_temp.u('bob')),
  true,
  'alice retire bob des destinataires de cal-b');
reset role;
select results_eq(
  $$ select (select count(*) from public.item_reactions where item_id = pg_temp.v7('other')),
            (select count(*) from public.item_reactions where author_id = pg_temp.u('bob')
               and item_id in (pg_temp.v7('open'), pg_temp.v7('open2'))),
            (select count(*) from public.item_reactions where author_id = pg_temp.u('carol')) $$,
  $$ values (0::bigint, 2::bigint, 1::bigint) $$,
  'retrait : la réaction de bob sur cal-b a disparu ; ses réactions sur cal et celle de carol restent');

-- Retrait du contact dan (dans les deux sens) : cascade vers
-- calendar_recipients, puis trigger.
delete from public.contacts
where (owner_id, contact_id) in ((pg_temp.u('alice'), pg_temp.u('dan')), (pg_temp.u('dan'), pg_temp.u('alice')));
select is((select count(*) from public.item_reactions where author_id = pg_temp.u('dan')), 0::bigint,
  'retrait du contact (cascade) : les réactions de dan ont disparu');

-- -----------------------------------------------------------------------------
-- 8 bis. Remplacement de la photo : ses réactions disparaissent
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select pg_temp.react('kiri', 'kiri1', 'tz', 1, 80) $$,
  'kiri (UTC+14) réagit à tz, ouverte chez lui seul');
reset role;

-- kiri passe en Europe/Paris (trigger des fuseaux suspendu : changement
-- effectif tout de suite, comme après les 24 h) : tz se referme pour tous les
-- destinataires actuels ; elle n'a jamais été livrée, donc n'est pas gelée.
alter table public.profiles disable trigger apply_timezone_rules;
update public.profiles set timezone = 'Europe/Paris' where user_id = pg_temp.u('kiri');
alter table public.profiles enable trigger apply_timezone_rules;

-- Relecture N4 : case refermée pour kiri → il ne relit plus sa réaction et ne
-- peut plus réagir (P0002, comme une case jamais ouverte).
set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select is_empty($$ select 1 from public.item_reactions where item_id = pg_temp.v7('tz') $$,
  'case refermée : kiri ne relit plus sa réaction (RLS, can_access_item)');
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select throws_ok($$ select pg_temp.react('kiri', 'kiri1', 'tz', 2, 81) $$, 'P0002', 'item introuvable',
  'case refermée : set_item_reaction répond P0002 à kiri');
select is(
  public.replace_item_media(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('tz'), 2,
                            'photo', pg_temp.b(9, 32), pg_temp.b(10, 32), 2000, 200,
                            array[pg_temp.u('alice'), pg_temp.u('kiri')],
                            array[pg_temp.b(11, 80), pg_temp.b(11, 80)],
                            array[pg_temp.b(12, 64), pg_temp.b(12, 64)]),
  1,
  'case refermée : alice remplace la photo de tz (révision 2)');
reset role;
select is((select count(*) from public.item_reactions where item_id = pg_temp.v7('tz')), 0::bigint,
  'remplacement : la réaction de kiri sur l''ancienne photo a disparu');

-- Modification de l'item SANS changement de révision : pose du gel
-- (first_delivered_at, propriétaire de la base, triggers actifs).
select lives_ok($$ update public.items set first_delivered_at = now() where id = pg_temp.v7('open') $$,
  'pose de first_delivered_at sur open (même révision)');
select results_eq(
  $$ select (select count(*) from public.item_reactions where item_id = pg_temp.v7('open')),
            (select count(*) from public.item_reactions where item_id = pg_temp.v7('open2')) $$,
  $$ values (2::bigint, 1::bigint) $$,
  'sans changement de révision, les réactions restent (open : bob et carol ; open2 : bob)');

-- -----------------------------------------------------------------------------
-- 9. Cascades
-- -----------------------------------------------------------------------------

-- Suppression définitive du calendrier (comme la purge de l'étape 8a) : ses
-- items, puis leurs réactions, en cascade.
delete from public.calendars where id = pg_temp.v7('cal-del');
select is((select count(*) from public.item_reactions where item_id = pg_temp.v7('del-item')), 0::bigint,
  'cascade : supprimer l''item (avec son calendrier) supprime ses réactions');

delete from auth.users where id = pg_temp.u('carol');
select results_eq(
  $$ select (select count(*) from public.item_reactions where author_id = pg_temp.u('carol')),
            (select count(*) from public.item_reactions where author_id = pg_temp.u('bob')) $$,
  $$ values (0::bigint, 2::bigint) $$,
  'cascade : supprimer le compte de carol supprime ses réactions, pas celles de bob');

select * from finish();
rollback;
