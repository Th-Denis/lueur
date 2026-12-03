-- =============================================================================
-- Tests de sécurité complémentaires des calendriers et des items (pgTAP),
-- migration 20261130130000_calendars_items (étape 5b, ADR 0015) — partie 4.
-- Complète 032 (règles et fonctions), 033 (accès, fuseaux, gel) et 034
-- (stockage) sans les répéter :
--   1. autorisation des dix fonctions d'écriture : appareil non vérifié,
--      appareil RÉVOQUÉ, session EXPIRÉE (not_after), session d'un autre
--      compte, session inconnue (42501 neutre pour les dix) ; appel réel par
--      authenticated (42501) ; IDOR : réponses IDENTIQUES (code et message)
--      que l'objet soit à un autre compte, inexistant, à un compte dont
--      l'appelant est destinataire, ou à un calendrier supprimé ; écritures
--      directes de service_role sur les tables refusées ;
--   2. lecture (RLS et calendar_item_slots) : appareil révoqué, session
--      expirée, session d'un autre compte, jeton sans aucun claim ;
--   3. ensemble exact des clés au remplacement (en trop, étrangère, en double,
--      sans l'expéditeur), non-énumération de add_calendar_recipient, rejeu
--      (révision d'item, révision du titre, clé d'une ancienne révision) ;
--   4. fuseaux : Europe/Paris à la seconde, indépendance du fuseau de la
--      session Postgres, changement vers l'ouest après 24 h, borne exacte des
--      24 h ; passage à l'heure d'été et d'hiver (voir ci-dessous) ;
--   5. gel : fuseau du seul destinataire changé avant / après 24 h, ajout d'un
--      destinataire SANS clés qui gèle déjà, clés ajoutées à un item gelé,
--      suppression logique d'un calendrier contenant un item gelé ;
--   6. retrait : un destinataire retiré (ou dont le contact est retiré) perd
--      IMMÉDIATEMENT calendrier, ligne, items déjà ouverts, clés et cases ; ré-
--      ajouté, il ne retrouve pas l'accès sans nouvelles clés ; une clé qui
--      survivrait au retrait (trigger désactivé) ne donne aucun accès ;
--   7. journal : événements exacts des actions réussies, aucun pour les refus,
--      aucune colonne binaire hors ip_hash, ip_hash NULL ;
--   8. cascade : purge d'un calendrier et suppression du compte propriétaire
--      possibles malgré un item gelé ;
--   9. N5 : le propriétaire de public.mark_item_uploaded contourne la RLS.
--
-- Heure d'été / d'hiver (N8) : now() est figée au début de la transaction et
-- can_access_item lit l'horloge du serveur sans point d'injection : on ne peut
-- pas placer « maintenant » le 2026-03-29 ou le 2026-10-25. On teste donc
-- (a) que les deux fonctions d'accès et de gel comparent bien des instants,
-- `horloge >= (reveal_local AT TIME ZONE fuseau_effectif)` (définition lue
-- dans le catalogue), (b) cette expression à des instants UTC fixés autour
-- des deux changements d'heure de Europe/Paris, et (c) qu'un item daté dans
-- le trou ou dans l'heure répétée est accepté et évalué comme l'expression.
-- Le gel peut lire clock_timestamp() : aucun test de gel ne dépend donc d'une
-- seconde près (marges d'une heure au moins).
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire, Europe/Paris),
-- kiri (Pacific/Kiritimati, UTC+14), baker (Etc/GMT+12, UTC−12), paris
-- (Europe/Paris), eve (contact d'alice, non destinataire), zed (sans
-- relation), mallory (sans relation, appareil vérifié). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(77);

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

-- Item direct (propriétaire de la base), clés des membres donnés, prêt.
create function pg_temp.add_item(p_calendar text, p_item text, p_reveal timestamp, p_key_names text[])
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
  update public.items set status = 'ready' where id = pg_temp.v7(p_item);
end;
$$;

-- Remplacement d'un item d'alice (service_role) avec l'ensemble de clés donné.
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

-- Fuseau demandé, effectif dans p_remaining (négatif ou nul : échu), comme 033.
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

-- Appelle les dix fonctions d'écriture avec des arguments VALIDES (pour que
-- seule l'autorisation ou l'existence de l'objet décide), et renvoie pour
-- chacune « SQLSTATE message » ou « ok:<résultat> ». Chaque appel est annulé
-- (exception levée dans son bloc, donc sous-transaction annulée) : aucun
-- appel réussi ne laisse de trace (ligne, journal, compteur).
create function pg_temp.write_outcomes(p_user uuid, p_session uuid, p_calendar uuid, p_item uuid,
                                       p_recipient uuid)
returns table (fn text, outcome text)
language plpgsql
as $$
declare
  v_fn text;
  v_result text;
begin
  foreach v_fn in array array['create_calendar', 'set_calendar_title', 'delete_calendar', 'add_calendar_recipient',
                              'remove_calendar_recipient', 'create_item', 'mark_item_uploaded',
                              'replace_item_media', 'delete_item', 'add_item_keys'] loop
    begin
      v_result := '';
      case v_fn
        when 'create_calendar' then
          perform public.create_calendar(p_user, p_session, pg_temp.v7('new-cal'), pg_temp.b(1, 304),
                                         pg_temp.b(2, 64));
        when 'set_calendar_title' then
          perform public.set_calendar_title(p_user, p_session, p_calendar, 2, pg_temp.b(21, 304), pg_temp.b(22, 64),
                                            '{}'::uuid[], '{}'::bytea[], '{}'::bytea[]);
        when 'delete_calendar' then
          v_result := public.delete_calendar(p_user, p_session, p_calendar)::text;
        when 'add_calendar_recipient' then
          v_result := public.add_calendar_recipient(p_user, p_session, p_calendar, p_recipient, 1,
                                                    pg_temp.b(3, 304), pg_temp.b(4, 64))::text;
        when 'remove_calendar_recipient' then
          v_result := public.remove_calendar_recipient(p_user, p_session, p_calendar, p_recipient)::text;
        when 'create_item' then
          perform public.create_item(p_user, p_session, p_calendar, pg_temp.v7('new-item'), '2026-12-24 00:00:00',
                                     'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100, array[p_user],
                                     array[pg_temp.b(7, 80)], array[pg_temp.b(8, 64)]);
        when 'mark_item_uploaded' then
          v_result := public.mark_item_uploaded(p_user, p_session, p_item, 1)::text;
        when 'replace_item_media' then
          v_result := public.replace_item_media(p_user, p_session, p_item, 2, 'photo', pg_temp.b(9, 32), pg_temp.b(10, 32),
                                                2000, 200, array[p_user], array[pg_temp.b(11, 80)],
                                                array[pg_temp.b(12, 64)])::text;
        when 'delete_item' then
          v_result := public.delete_item(p_user, p_session, p_item)::text;
        when 'add_item_keys' then
          v_result := public.add_item_keys(p_user, p_session, p_calendar, p_recipient, array[p_item], array[1],
                                           array[pg_temp.b(13, 80)], array[pg_temp.b(14, 64)])::text;
      end case;
      raise exception using errcode = 'P0001', message = 'ok:' || coalesce(v_result, '');
    exception
      when others then
        fn := v_fn;
        outcome := case when sqlstate = 'P0001' and sqlerrm like 'ok:%' then sqlerrm
                        else sqlstate || ' ' || sqlerrm end;
        return next;
    end;
  end loop;
end;
$$;
grant execute on function pg_temp.write_outcomes(uuid, uuid, uuid, uuid, uuid) to authenticated, service_role;

-- Comptes, contacts (deux sens), sessions.
insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'kiri', 'baker', 'paris', 'eve', 'zed', 'mallory']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('alice'), 'alice', 'Europe/Paris'),
  (pg_temp.u('kiri'), 'kiri', 'Pacific/Kiritimati'),
  (pg_temp.u('baker'), 'baker', 'Etc/GMT+12'),
  (pg_temp.u('paris'), 'paris', 'Europe/Paris'),
  (pg_temp.u('eve'), 'eve', 'Europe/Paris'),
  (pg_temp.u('zed'), 'zed', 'Europe/Paris'),
  (pg_temp.u('mallory'), 'mallory', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from (values ('alice', 'kiri'), ('kiri', 'alice'), ('alice', 'baker'), ('baker', 'alice'),
             ('alice', 'paris'), ('paris', 'alice'), ('alice', 'eve'), ('eve', 'alice')) as v (a, b);

-- alice1 : vérifié ; alice2 : non vérifié ; alice3 : vérifié puis révoqué ;
-- alice4 : vérifié puis expiré. Idem kiri3 et kiri4.
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('alice', 'alice2', false);
select pg_temp.add_session('alice', 'alice3', true);
select pg_temp.add_session('alice', 'alice4', true);
select pg_temp.add_session('kiri', 'kiri1', true);
select pg_temp.add_session('kiri', 'kiri3', true);
select pg_temp.add_session('kiri', 'kiri4', true);
select pg_temp.add_session(n, n || '1', true)
from unnest(array['baker', 'paris', 'eve', 'zed', 'mallory']) as n;

-- Révocation (le trigger supprime la session) et fin de vie dépassée.
select set_config('request.jwt.claims', '', true);
update public.devices set revoked_at = now() where session_id in (pg_temp.s('alice3'), pg_temp.s('kiri3'));
update auth.sessions set not_after = now() - interval '1 second'
where id in (pg_temp.s('alice4'), pg_temp.s('kiri4'));

-- Calendriers d'alice (écritures directes, triggers actifs) :
--   cal  : kiri, baker ; past (ouverte pour tous), future (fermée), k13
--          (UTC+13 : ouverte pour kiri seulement) ;
--   calp : paris ; p0 (heure de Paris à la seconde), p1 (p0 + 1 s) ;
--   calg : baker seul ; g13 (UTC+13 : fermée pour baker) ;
--   calx : kiri, paris ; xp (date passée) ;
--   cal-del : kiri ; del-item ; supprimé logiquement.
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64)
from unnest(array['cal', 'calp', 'calg', 'calx', 'cal-del']) as c;
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
select pg_temp.v7(c), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
from (values ('cal', 'kiri'), ('cal', 'baker'), ('calp', 'paris'), ('calg', 'baker'), ('calx', 'kiri'),
             ('calx', 'paris'), ('cal-del', 'kiri')) as v (c, r);

select pg_temp.add_item('cal', 'past', '2020-12-01 00:00:00', array['alice', 'kiri', 'baker']);
select pg_temp.add_item('cal', 'future', '2100-12-01 00:00:00', array['alice', 'kiri', 'baker']);
select pg_temp.add_item('cal', 'k13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'kiri', 'baker']);
select pg_temp.add_item('calp', 'p0', date_trunc('second', now() at time zone 'Europe/Paris'),
                        array['alice', 'paris']);
select pg_temp.add_item('calp', 'p1', date_trunc('second', now() at time zone 'Europe/Paris') + interval '1 second',
                        array['alice', 'paris']);
select pg_temp.add_item('calg', 'g13', date_trunc('second', (now() at time zone 'UTC') + interval '13 hours'),
                        array['alice', 'baker']);
select pg_temp.add_item('calx', 'xp', '2020-12-01 00:00:00', array['alice', 'kiri', 'paris']);
select pg_temp.add_item('cal-del', 'del-item', '2020-12-01 00:00:00', array['alice', 'kiri']);
update public.calendars set deleted_at = now() where id = pg_temp.v7('cal-del');

-- -----------------------------------------------------------------------------
-- 1. Autorisation des fonctions d'écriture
-- -----------------------------------------------------------------------------

set local role service_role;

select is(
  (select array_agg(distinct outcome) from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('alice2'),
     pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri'))),
  array['42501 opération non autorisée'],
  'les dix fonctions d''écriture : appareil NON vérifié → 42501 neutre');
select is(
  (select array_agg(distinct outcome) from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('alice3'),
     pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri'))),
  array['42501 opération non autorisée'],
  'les dix fonctions d''écriture : appareil RÉVOQUÉ → 42501 neutre');
select is(
  (select array_agg(distinct outcome) from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('alice4'),
     pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri'))),
  array['42501 opération non autorisée'],
  'les dix fonctions d''écriture : session EXPIRÉE (not_after dépassé) → 42501 neutre');
select is(
  (select array_agg(distinct outcome) from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('mallory1'),
     pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri'))),
  array['42501 opération non autorisée'],
  'les dix fonctions d''écriture : p_user_id d''alice avec la session (vérifiée) d''un autre compte → 42501');
select is(
  (select array_agg(distinct outcome) from pg_temp.write_outcomes(pg_temp.u('alice'), gen_random_uuid(),
     pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri'))),
  array['42501 opération non autorisée'],
  'les dix fonctions d''écriture : session inconnue → 42501 neutre');

-- IDOR : mallory (appareil vérifié, sa propre session) vise les objets d'alice.
select results_eq(
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('mallory'), pg_temp.s('mallory1'),
       pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri')) $$,
  $$ values ('create_calendar', 'ok:'),
            ('set_calendar_title', 'P0002 calendrier introuvable'),
            ('delete_calendar', 'ok:false'),
            ('add_calendar_recipient', 'P0002 calendrier introuvable'),
            ('remove_calendar_recipient', 'P0002 calendrier introuvable'),
            ('create_item', 'P0002 calendrier introuvable'),
            ('mark_item_uploaded', 'P0002 item introuvable'),
            ('replace_item_media', 'P0002 item introuvable'),
            ('delete_item', 'P0002 item introuvable'),
            ('add_item_keys', 'P0002 calendrier introuvable') $$,
  'IDOR : un autre compte ne peut rien écrire sur le calendrier ni l''item d''alice (P0002 ou false)');
select results_eq(
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('mallory'), pg_temp.s('mallory1'),
       pg_temp.v7('unknown-cal'), pg_temp.v7('unknown-item'), pg_temp.u('nobody')) $$,
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('mallory'), pg_temp.s('mallory1'),
       pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri')) $$,
  'non-énumération : objets inexistants et objets d''un autre compte → réponses identiques');
select results_eq(
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('kiri'), pg_temp.s('kiri1'),
       pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri')) $$,
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('mallory'), pg_temp.s('mallory1'),
       pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri')) $$,
  'un destinataire n''a aucun droit d''écriture sur le calendrier reçu (mêmes réponses qu''un étranger)');
select results_eq(
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('alice1'),
       pg_temp.v7('cal-del'), pg_temp.v7('del-item'), pg_temp.u('kiri')) $$,
  $$ select fn, outcome from pg_temp.write_outcomes(pg_temp.u('mallory'), pg_temp.s('mallory1'),
       pg_temp.v7('cal'), pg_temp.v7('past'), pg_temp.u('kiri')) $$,
  'calendrier supprimé : son propriétaire reçoit les mêmes réponses qu''un étranger (aucune distinction)');

-- service_role n'a aucun droit direct sur les tables : il passe par les
-- fonctions (le gel ne peut donc pas être contourné par un UPDATE de l'API).
select throws_ok(
  $$ update public.items set revision = 2, status = 'pending' where id = pg_temp.v7('past') $$,
  '42501', null, 'service_role : UPDATE direct d''un item refusé (aucun droit)');
select throws_ok($$ delete from public.items where id = pg_temp.v7('past') $$,
  '42501', null, 'service_role : DELETE direct d''un item refusé (aucun droit)');
select throws_ok($$ delete from public.item_keys where item_id = pg_temp.v7('past') $$,
  '42501', null, 'service_role : DELETE direct des clés refusé (aucun droit)');
reset role;

-- Appel réel par authenticated depuis un appareil vérifié : les dix refusées.
set local role authenticated;
select pg_temp.act_as('alice', 'alice1');
select is(
  (select array_agg(distinct split_part(outcome, ' ', 1))
   from pg_temp.write_outcomes(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), pg_temp.v7('past'),
                               pg_temp.u('kiri'))),
  array['42501'],
  'authenticated (appareil vérifié, propriétaire) ne peut appeler aucune des dix fonctions d''écriture');
reset role;

select results_eq(
  $$ select (select revision || status::text from public.items where id = pg_temp.v7('past')),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('past')),
            (select count(*) from public.calendars where owner_id = pg_temp.u('mallory')),
            (select count(*) from audit.audit_log
             where action::text like 'calendar_%' or action::text like 'item_%') $$,
  $$ values ('1ready', 3::bigint, 0::bigint, 0::bigint) $$,
  'après tous ces refus : item et clés intacts, rien créé, aucun événement journalisé');

-- -----------------------------------------------------------------------------
-- 2. Lecture : appareil révoqué, session expirée, session d'un autre compte
-- -----------------------------------------------------------------------------

create function pg_temp.visible_rows()
returns bigint
language sql
stable
as $$
  select (select count(*) from public.calendars) + (select count(*) from public.calendar_recipients)
       + (select count(*) from public.items) + (select count(*) from public.item_keys)
       + (select count(*) from public.calendar_item_slots(pg_temp.v7('cal')));
$$;
grant execute on function pg_temp.visible_rows() to authenticated;

set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select results_eq(
  $$ select (select count(*) from public.items where id = pg_temp.v7('past')),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('past')),
            (select count(*) from public.calendar_item_slots(pg_temp.v7('cal'))) $$,
  $$ values (1::bigint, 1::bigint, 3::bigint) $$,
  'contrôle positif : kiri (appareil vérifié) lit l''item ouvert, sa clé et les cases');
select pg_temp.act_as('kiri', 'kiri3');
select is(pg_temp.visible_rows(), 0::bigint,
  'kiri depuis un appareil RÉVOQUÉ (jeton encore valide) : rien dans les quatre tables ni les cases');
select pg_temp.act_as('kiri', 'kiri4');
select is(pg_temp.visible_rows(), 0::bigint, 'kiri avec une session EXPIRÉE : rien');
select pg_temp.act_as('kiri', 'baker1');
select is(pg_temp.visible_rows(), 0::bigint,
  'kiri avec la session (vérifiée) d''un autre compte : rien');
select set_config('request.jwt.claims', '', true);
select is(pg_temp.visible_rows(), 0::bigint, 'authenticated sans aucun claim (ni sub ni session) : rien');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Ensemble exact des clés, non-énumération, rejeu
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select pg_temp.replace_item('future', 2, array['alice', 'kiri', 'baker', 'eve']) $$,
  '40001', 'données périmées', 'replace_item_media : clé en trop pour un contact non destinataire → 40001');
select throws_ok($$ select pg_temp.replace_item('future', 2, array['alice', 'kiri', 'zed']) $$,
  '40001', 'données périmées', 'replace_item_media : clé d''un compte étranger à la place d''un destinataire → 40001');
select throws_ok($$ select pg_temp.replace_item('future', 2, array['alice', 'kiri', 'kiri', 'baker']) $$,
  '22023', 'paramètres invalides', 'replace_item_media : destinataire en double → 22023');
select throws_ok($$ select pg_temp.replace_item('future', 2, array['kiri', 'baker']) $$,
  '40001', 'données périmées', 'replace_item_media : clé de l''expéditeur manquante → 40001');
select throws_ok($$ select pg_temp.replace_item('future', 1, array['alice', 'kiri', 'baker']) $$,
  '22023', 'paramètres invalides', 'replace_item_media : révision 1 (rejeu de la création) → 22023');
select is(pg_temp.replace_item('future', 2, array['alice', 'kiri', 'baker']), 1,
  'replace_item_media : succès avec l''ensemble exact');
select throws_ok($$ select pg_temp.replace_item('future', 2, array['alice', 'kiri', 'baker']) $$,
  '40001', 'données périmées', 'rejeu du même remplacement → 40001');
select throws_ok(
  $$ select public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), pg_temp.u('alice'),
       array[pg_temp.v7('past')], array[1], array[pg_temp.b(13, 80)], array[pg_temp.b(14, 64)]) $$,
  'P0002', 'destinataire introuvable', 'add_item_keys : l''expéditeur n''est pas un destinataire → P0002');
select throws_ok(
  $$ select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
       gen_random_uuid(), 1, pg_temp.b(3, 304), pg_temp.b(4, 64)) $$,
  'P0002', 'contact introuvable',
  'add_calendar_recipient : compte inexistant → même réponse qu''un non-contact (aucune énumération)');
select lives_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('kiri'), pg_temp.u('baker')],
       array[pg_temp.b(23, 304), pg_temp.b(23, 304)], array[pg_temp.b(24, 64), pg_temp.b(24, 64)]) $$,
  'set_calendar_title : renommage en révision 2');
select throws_ok(
  $$ select public.set_calendar_title(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), 2,
       pg_temp.b(21, 304), pg_temp.b(22, 64), array[pg_temp.u('kiri'), pg_temp.u('baker')],
       array[pg_temp.b(23, 304), pg_temp.b(23, 304)], array[pg_temp.b(24, 64), pg_temp.b(24, 64)]) $$,
  '40001', 'données périmées', 'rejeu du même renommage → 40001');
select throws_ok(
  $$ select public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
       pg_temp.u('eve'), 1, pg_temp.b(3, 304), pg_temp.b(4, 64)) $$,
  '40001', 'données périmées', 'add_calendar_recipient : copie du titre d''une ancienne révision → 40001');
reset role;

-- La clé de kiri de la révision 2 est retirée d'abord : seul le rejeu de
-- l'ancienne révision est en cause (pas la clé primaire).
delete from public.item_keys where item_id = pg_temp.v7('future') and recipient_id = pg_temp.u('kiri');
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values (pg_temp.v7('future'), 1, pg_temp.u('kiri'), pg_temp.b(7, 80), pg_temp.b(8, 64)) $$,
  '23503', null, 'rejeu : une clé de la révision remplacée (1) ne peut plus être déposée, même en direct');
select is(
  (select count(*) from public.item_keys where item_id = pg_temp.v7('future') and item_revision <> 2),
  0::bigint, 'après le remplacement, aucune clé d''une ancienne révision ne subsiste');

-- -----------------------------------------------------------------------------
-- 4. Fuseaux horaires
-- -----------------------------------------------------------------------------

select ok(private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p0')),
  'Europe/Paris (fuseau à heure d''été) : ouverte à la seconde exacte de reveal_local');
select ok(not private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p1')),
  'Europe/Paris : fermée une seconde avant reveal_local');

-- Le fuseau de la SESSION Postgres (celui de la machine ou du pool) ne doit
-- jamais intervenir : une écriture comme now()::timestamp le ferait.
set local timezone = 'Pacific/Kiritimati';
select ok(private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p0'))
          and not private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p1'))
          and not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('k13')),
  'fuseau de session UTC+14 : décisions inchangées');
set local timezone = 'Etc/GMT+12';
select ok(private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p0'))
          and not private.can_access_item(pg_temp.u('paris'), pg_temp.v7('p1'))
          and private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k13')),
  'fuseau de session UTC−12 : décisions inchangées');
reset timezone;

select pg_temp.set_pending_timezone('kiri', 'Etc/GMT+12', interval '-1 second');
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('k13')),
  'changement vers l''ouest après 24 h : le nouveau fuseau (UTC−12) s''applique, k13 se referme pour kiri');
select pg_temp.clear_pending_timezone('kiri');
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '0');
select ok(private.can_access_item(pg_temp.u('baker'), pg_temp.v7('k13')),
  'changement de fuseau à l''instant exact des 24 h : le nouveau fuseau s''applique (<=)');
select pg_temp.clear_pending_timezone('baker');

-- Passage à l'heure d'été / d'hiver (N8). (a) Les deux règles comparent des
-- INSTANTS : l'horloge du serveur à reveal_local converti dans le fuseau
-- effectif (et non des heures murales, qui refermaient une case pendant
-- l'heure répétée d'automne) :
select ok(
  pg_get_functiondef('private.can_access_item(uuid, uuid)'::regprocedure)
    ~ '(pg_catalog\.)?now\(\) >= \(i\.reveal_local at time zone private\.effective_timezone\(p\.timezone, p\.timezone_pending, p\.timezone_effective_at\)\)'
  and pg_get_functiondef('private.item_is_open_for_any_recipient(uuid)'::regprocedure)
    ~ '(pg_catalog\.)?(now|clock_timestamp)\(\) >= \(i\.reveal_local at time zone private\.effective_timezone\(p\.timezone, p\.timezone_pending, p\.timezone_effective_at\)\)',
  'accès et gel : horloge du serveur >= (reveal_local AT TIME ZONE fuseau effectif)');
-- (b) Cette expression à des instants fixés. Été 2026 (29 mars, 02:00 →
-- 03:00 à Paris) : 02:30 n'existe pas ; Postgres lui applique le décalage
-- d'avant le changement, soit 01:30 UTC (03:30 CEST).
select results_eq(
  $$ select timestamptz '2026-03-29 01:29:59+00' >= (timestamp '2026-03-29 02:30:00' at time zone 'Europe/Paris'),
            timestamptz '2026-03-29 01:30:00+00' >= (timestamp '2026-03-29 02:30:00' at time zone 'Europe/Paris') $$,
  $$ values (false, true) $$,
  'heure d''été (Europe/Paris) : reveal_local dans le trou (02:30) ouverte à 01:30:00 UTC, pas avant');
-- Hiver 2026 (25 octobre, 03:00 CEST → 02:00 CET) : 02:30 existe deux fois ;
-- Postgres retient la seconde occurrence (02:30 CET = 01:30 UTC). La case
-- s'ouvre une seule fois et ne se referme jamais (monotonie).
select results_eq(
  $$ select timestamptz '2026-10-25 00:30:00+00' >= r, timestamptz '2026-10-25 01:05:00+00' >= r,
            timestamptz '2026-10-25 01:29:59+00' >= r, timestamptz '2026-10-25 01:30:00+00' >= r,
            timestamptz '2026-10-25 03:00:00+00' >= r
     from (select timestamp '2026-10-25 02:30:00' at time zone 'Europe/Paris' as r) as x $$,
  $$ values (false, false, false, true, true) $$,
  'heure d''hiver : ouverte à la seconde occurrence de 02:30 (01:30 UTC), jamais refermée ensuite');
-- (c) Items datés dans le trou et dans l'heure répétée : acceptés, et évalués
-- par can_access_item et le gel comme l'expression, à l'heure du serveur.
set local role service_role;
select lives_ok(
  $$ select public.create_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('calp'), pg_temp.v7(d.code),
       d.reveal, 'photo', pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100,
       array[pg_temp.u('alice'), pg_temp.u('paris')], array[pg_temp.b(7, 80), pg_temp.b(7, 80)],
       array[pg_temp.b(8, 64), pg_temp.b(8, 64)])
     from (values ('dst-gap', timestamp '2026-03-29 02:30:00'),
                  ('dst-dup', timestamp '2026-10-25 02:30:00')) as d (code, reveal) $$,
  'create_item : reveal_local dans le trou et dans l''heure répétée de Europe/Paris acceptées');
reset role;
update public.items set status = 'ready' where id in (pg_temp.v7('dst-gap'), pg_temp.v7('dst-dup'));
select results_eq(
  $$ select private.can_access_item(pg_temp.u('paris'), i.id), private.item_is_open_for_any_recipient(i.id),
            now() >= (i.reveal_local at time zone 'Europe/Paris')
     from public.items as i
     where i.id in (pg_temp.v7('dst-gap'), pg_temp.v7('dst-dup')) order by i.reveal_local $$,
  $$ select now() >= (r at time zone 'Europe/Paris'), now() >= (r at time zone 'Europe/Paris'),
            now() >= (r at time zone 'Europe/Paris')
     from unnest(array[timestamp '2026-03-29 02:30:00', timestamp '2026-10-25 02:30:00']) as r order by r $$,
  'items datés dans le trou ou l''heure répétée : accès et gel conformes à l''expression à l''heure du serveur');

-- -----------------------------------------------------------------------------
-- 5. Gel
-- -----------------------------------------------------------------------------

-- calg : baker (UTC−12) seul destinataire ; g13 datée à UTC+13 (marge ≥ 1 h).
select ok(not private.item_is_open_for_any_recipient(pg_temp.v7('g13')),
  'gel : g13 non gelée tant que son seul destinataire est à UTC−12');
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '1 hour');
select ok(not private.item_is_open_for_any_recipient(pg_temp.v7('g13')),
  'gel : changement de fuseau vers UTC+14 avant 24 h, l''ancien fuseau compte, toujours modifiable');
select pg_temp.set_pending_timezone('baker', 'Pacific/Kiritimati', interval '-1 second');
select ok(private.item_is_open_for_any_recipient(pg_temp.v7('g13')),
  'gel : après 24 h, le nouveau fuseau (UTC+14) ouvre la case, item gelé');
set local role service_role;
select throws_ok($$ select public.delete_item(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('g13')) $$,
  '55000', 'case déjà ouverte', 'gel : retrait refusé dès que le nouveau fuseau effectif ouvre la case');
reset role;
select pg_temp.clear_pending_timezone('baker');

-- Ajout de kiri (UTC+14) SANS ses clés : la case compte déjà comme ouverte.
set local role service_role;
select is(public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('calg'),
                                        pg_temp.u('kiri'), 1, pg_temp.b(3, 304), pg_temp.b(4, 64)), true,
  'kiri ajoutée à calg (sans clés)');
reset role;
select ok(private.item_is_open_for_any_recipient(pg_temp.v7('g13'))
          and not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('g13')),
  'gel : un destinataire sans clé gèle déjà la case (prudence), sans y accéder');
set local role service_role;
select throws_ok($$ select pg_temp.replace_item('g13', 2, array['alice', 'baker', 'kiri']) $$,
  '55000', 'case déjà ouverte', 'gel : remplacement refusé avant même le dépôt des clés du nouveau destinataire');
select is(
  public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('calg'), pg_temp.u('kiri'),
    array[pg_temp.v7('g13')], array[1], array[pg_temp.b(13, 80)], array[pg_temp.b(14, 64)]),
  1, 'add_item_keys : permis sur un item gelé (le contenu ne change pas)');
reset role;
select ok(private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('g13')),
  'kiri accède à g13 une fois sa clé déposée');
set local role service_role;
select is(public.delete_calendar(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('calg')), true,
  'suppression logique d''un calendrier contenant un item gelé : permise');
reset role;
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('g13'))
          and (select count(*) = 1 from public.items where id = pg_temp.v7('g13')),
  'calendrier supprimé : item conservé (purge à l''étape 8) mais plus accessible');

-- -----------------------------------------------------------------------------
-- 6. Retrait d'un destinataire, retrait d'un contact
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.remove_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
                                           pg_temp.u('kiri')), true,
  'kiri retirée de cal (elle avait ouvert past)');
reset role;

set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select is_empty(
  $$ select 1 from public.calendars where id = pg_temp.v7('cal')
     union all select 1 from public.calendar_recipients where calendar_id = pg_temp.v7('cal')
     union all select 1 from public.items where calendar_id = pg_temp.v7('cal')
     union all select 1 from public.item_keys where item_id in (pg_temp.v7('past'), pg_temp.v7('k13'))
     union all select 1 from public.calendar_item_slots(pg_temp.v7('cal')) $$,
  'retrait : kiri perd immédiatement calendrier, ligne, items déjà ouverts, clés et cases');
reset role;
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('past')),
  'retrait : can_access_item refuse l''item déjà ouvert');

-- Ré-ajout (titre en révision 2) : sans nouvelles clés, aucun accès retrouvé.
set local role service_role;
select is(public.add_calendar_recipient(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'),
                                        pg_temp.u('kiri'), 2, pg_temp.b(3, 304), pg_temp.b(4, 64)), true,
  'kiri ré-ajoutée à cal');
reset role;
set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select results_eq(
  $$ select (select count(*) from public.calendars where id = pg_temp.v7('cal')),
            (select count(*) from public.items where id = pg_temp.v7('past')),
            (select count(*) from public.item_keys where item_id = pg_temp.v7('past')),
            (select is_open from public.calendar_item_slots(pg_temp.v7('cal')) where item_id = pg_temp.v7('past')) $$,
  $$ values (1::bigint, 0::bigint, 0::bigint, false) $$,
  'ré-ajout : kiri revoit le calendrier, mais past reste fermée pour elle tant qu''elle n''a pas de clé');
reset role;
set local role service_role;
select is(
  public.add_item_keys(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.v7('cal'), pg_temp.u('kiri'),
    array[pg_temp.v7('past')], array[1], array[pg_temp.b(13, 80)], array[pg_temp.b(14, 64)]),
  1, 'nouvelle clé de kiri pour past');
reset role;
set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select results_eq(
  $$ select (select count(*) from public.items where id = pg_temp.v7('past')),
            (select wrapped_key = pg_temp.b(13, 80) from public.item_keys where item_id = pg_temp.v7('past')) $$,
  $$ values (1::bigint, true) $$,
  'avec sa nouvelle clé, kiri relit past (et seulement sa nouvelle clé)');
reset role;

-- Retrait du contact par le destinataire lui-même (baker retire alice).
set local role service_role;
select is(public.remove_contact(pg_temp.u('baker'), pg_temp.s('baker1'), pg_temp.u('alice')), true,
  'baker retire alice de ses contacts');
reset role;
set local role authenticated;
select pg_temp.act_as('baker', 'baker1');
select is(pg_temp.visible_rows(), 0::bigint,
  'retrait du contact : baker ne voit plus rien des calendriers d''alice (items ouverts et clés compris)');
reset role;
select ok(not private.can_access_item(pg_temp.u('baker'), pg_temp.v7('past'))
          and (select count(*) = 0 from public.item_keys where recipient_id = pg_temp.u('baker')),
  'retrait du contact : can_access_item refuse, clés de baker supprimées');

-- Une clé qui survivrait au retrait (trigger de nettoyage désactivé) ne donne
-- aucun accès : can_access_item exige d'être destinataire ACTUEL.
alter table public.calendar_recipients disable trigger remove_item_keys;
delete from public.calendar_recipients where calendar_id = pg_temp.v7('calx') and recipient_id = pg_temp.u('kiri');
alter table public.calendar_recipients enable trigger remove_item_keys;
select ok(not private.can_access_item(pg_temp.u('kiri'), pg_temp.v7('xp'))
          and (select count(*) = 1 from public.item_keys
               where item_id = pg_temp.v7('xp') and recipient_id = pg_temp.u('kiri')),
  'clé orpheline d''un ancien destinataire : aucun accès (l''appartenance est exigée, pas seulement la clé)');
set local role authenticated;
select pg_temp.act_as('kiri', 'kiri1');
select is_empty(
  $$ select 1 from public.items where id = pg_temp.v7('xp')
     union all select 1 from public.item_keys where item_id = pg_temp.v7('xp') $$,
  'clé orpheline : ni l''item ni la clé ne sont lisibles par la RLS');
reset role;

-- -----------------------------------------------------------------------------
-- 7. Journal
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select action::text, target_id, count(*)
     from audit.audit_log
     where actor_id = pg_temp.u('alice') and (action::text like 'calendar_%' or action::text like 'item_%')
     group by action, target_id
     order by action::text, target_id $$,
  $$ select a, t, c from (values
       ('calendar_deleted', pg_temp.v7('calg'), 1::bigint),
       ('calendar_recipient_added', pg_temp.u('kiri'), 2::bigint),
       ('calendar_recipient_removed', pg_temp.u('kiri'), 1::bigint),
       ('calendar_title_changed', pg_temp.v7('cal'), 1::bigint),
       ('item_created', pg_temp.v7('dst-dup'), 1::bigint),
       ('item_created', pg_temp.v7('dst-gap'), 1::bigint),
       ('item_replaced', pg_temp.v7('future'), 1::bigint)) as v (a, t, c)
     order by a, t $$,
  'journal : exactement un événement par action réussie ; aucun pour les refus (gel, droits, IDOR, rejeu)');
select is(
  (select count(*) from audit.audit_log
   where (actor_id is null or actor_id <> pg_temp.u('alice'))
     and (action::text like 'calendar_%' or action::text like 'item_%')),
  0::bigint, 'journal : aucun événement des calendriers au nom d''un autre compte');
select set_eq(
  $$ select column_name::text from information_schema.columns
     where table_schema = 'audit' and table_name = 'audit_log' and data_type = 'bytea' $$,
  array['ip_hash'],
  'journal : aucune colonne binaire hors ip_hash (aucun octet chiffré ne peut y être écrit)');
select is(
  (select count(*) from audit.audit_log
   where (action::text like 'calendar_%' or action::text like 'item_%') and ip_hash is not null),
  0::bigint, 'journal : événements des calendriers sans IP');

-- -----------------------------------------------------------------------------
-- 8. Cascade malgré le gel
-- -----------------------------------------------------------------------------

select ok(private.item_is_open_for_any_recipient(pg_temp.v7('xp')), 'xp est gelée (ouverte pour paris)');
select lives_ok($$ delete from public.calendars where id = pg_temp.v7('calx') $$,
  'purge physique d''un calendrier contenant un item gelé : la cascade passe');
select ok(private.item_is_open_for_any_recipient(pg_temp.v7('past')), 'past est gelée (ouverte pour kiri)');
select lives_ok($$ delete from auth.users where id = pg_temp.u('alice') $$,
  'suppression du compte propriétaire malgré un item gelé : la cascade passe');
select results_eq(
  $$ select (select count(*) from public.calendars where owner_id = pg_temp.u('alice')),
            (select count(*) from public.items where sender_id = pg_temp.u('alice')),
            (select count(*) from public.item_keys) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint) $$,
  'cascade : calendriers, items (gelés compris) et clés supprimés');

-- -----------------------------------------------------------------------------
-- 9. N5 : propriétaire de mark_item_uploaded
-- -----------------------------------------------------------------------------

-- mark_item_uploaded lit storage.objects, protégée par une RLS SANS politique.
-- Si son propriétaire ne contournait pas la RLS, la lecture ne verrait aucun
-- fichier : la fonction échouerait fermée (55000) et tout envoi resterait
-- pending. Ce test signale un changement de propriétaire.
select ok(
  (select r.rolbypassrls from pg_proc as p join pg_roles as r on r.oid = p.proowner
   where p.oid = 'public.mark_item_uploaded(uuid, uuid, uuid, integer)'::regprocedure),
  'le propriétaire de mark_item_uploaded contourne la RLS (sinon aucun envoi ne serait confirmé)');

select * from finish();

rollback;
