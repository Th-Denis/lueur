-- =============================================================================
-- Tests des notifications du jour de révélation (pgTAP), migration
-- 20261202090000_notifications (étape 7b-1, ADR 0020, D2 et D4) :
--   1. structure : profiles.notify_by_email (booléen, NOT NULL, vrai par
--      défaut) ; type public.notification_channel ; table
--      private.notification_claims (colonnes, clé primaire, clé étrangère en
--      cascade, aucun droit pour les rôles de l'API) ; index partiel
--      items_reveal_local_ready_idx ; fonctions SECURITY DEFINER, search_path
--      vide, VOLATILE, EXECUTE pour service_role seulement ; règles et liste
--      fermée de notification_settings ;
--   2. matrice d'autorisation : anon et authenticated ne peuvent appeler
--      aucune des deux fonctions (42501) ; authenticated lit sa préférence
--      mais ne peut pas l'écrire directement (42501) ;
--   3. paramètres de claim_due_notifications : canal ou limite NULL, limite 0
--      ou 501 → 22023 ;
--   4. qui est notifié (canal email) : destinataire dont une case s'est
--      ouverte aujourd'hui (oui) ; case qui s'ouvre plus tard dans la journée,
--      case ouverte hier, calendrier supprimé, destinataire retiré, sans clé,
--      item en attente, option coupée, email non confirmé, expéditeur (non) ;
--   5. fuseaux : UTC+14 et UTC−12 au même instant (deux jours locaux
--      différents, chacun réservé sur SON jour local) ; changement de fuseau
--      en attente (l'ancien fuseau s'applique) et échu (le nouveau
--      s'applique) ;
--   6. au plus un envoi par jour : limite p_limit respectée, second et
--      troisième appels sans doublon ; canal push indépendant (réservé à part,
--      email NULL, option email sans effet ; depuis 7b-2, migration
--      20261203090000, il exige un abonnement : baker n'en a pas, voir aussi
--      038 ; les abonnements sont posés après les appels email, car depuis
--      20261209090000 un compte abonné ne reçoit plus l'email, voir 043) ;
--   7. verrou consultatif de transaction pris par l'appel ; purge des
--      réservations de plus de 7 jours (celles de 6 jours restent) ;
--   8. set_notification_preferences : paramètres (22023), session non
--      vérifiée ou d'un autre compte (42501), écriture et idempotence ;
--   9. comptes (relecture de sécurité 7b-1, N1) : compte banni (banned_until
--      futur) et compte supprimé (deleted_at) non notifiés, ban échu notifié ;
--      la suppression du compte efface ses réservations (cascade) ;
--  10. changements d'heure (relecture de sécurité 7b-1, N2), Europe/Paris :
--      jour local et case du jour à des instants FIXES (voir plus bas).
--
-- Changements d'heure (N2) : impossible de jouer claim_due_notifications un
-- jour de changement d'heure. Elle lit now(), figée au début de la transaction
-- sur l'heure RÉELLE du lancement des tests, et l'appelle par pg_catalog
-- (search_path vide) : aucune fonction de test ne peut la masquer ; les cases
-- du test doivent rester relatives à now() pour que la CI passe toute
-- l'année. Le test vérifie donc, à des instants fixés, l'EXPRESSION même de la
-- fonction (pg_temp.paris_due recopie ses trois conditions : jour local de
-- l'instant dans le fuseau effectif, date de la case dans ce jour, instant
-- d'ouverture atteint), sous un fuseau de session volontairement différent
-- (set local timezone : la fonction ne dépend pas du fuseau de la session).
-- L'ouverture elle-même (can_access_item) aux changements d'heure est
-- couverte par le test 035.
--
-- Concurrence : pgTAP s'exécute dans une seule session (voir 022) ; deux
-- appels simultanés ne peuvent pas être joués ici. Le test vérifie que l'appel
-- prend le verrou consultatif de transaction (pg_locks) et qu'un second appel
-- ne renvoie personne de déjà réservé (clé primaire).
--
-- Heure : now() est figée au début de la transaction (claim_due_notifications
-- et can_access_item lisent now()). Les dates des items sont relatives à
-- now() et choisies loin de toute bascule de jour :
--   - fuseau « midi » (pg_temp.noon_zone) : un fuseau Etc/GMT±n choisi pour
--     qu'il y soit entre 12 h et 13 h ; cases à 00:00 (ouverte aujourd'hui),
--     23:00 (plus tard aujourd'hui), la veille à 12:00 (ouverte hier) ;
--   - Pacific/Kiritimati (UTC+14) et Etc/GMT+12 (UTC−12) : 26 h d'écart, donc
--     toujours deux jours locaux différents ; cases à 00:00 de chacun des deux
--     jours.
--
-- Comptes fictifs (md5('user:' || nom)) : alice (propriétaire, fuseau midi) ;
-- destinataires d'alice, un calendrier par cas : today, later, yest, del, rem,
-- nokey, pend, off, unconf (fuseau midi), kiri (UTC+14) et baker (UTC−12) dans
-- le même calendrier, tzp et tzq (changements de fuseau), ban (banni), gone
-- (supprimé en douceur) et unban (ban échu) ; zed (sans relation : purge et
-- préférences). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(80);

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

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;

-- Fuseau Etc/GMT±n où il est entre 12 h et 13 h à now() (heure locale =
-- heure UTC + n, n entre −11 et +12 ; Etc/GMT-n signifie UTC+n).
create function pg_temp.noon_zone()
returns text
language sql
stable
as $$
  select case
    when n = 0 then 'Etc/GMT'
    when n > 0 then 'Etc/GMT-' || n
    else 'Etc/GMT+' || (-n)
  end
  from (select 12 - extract(hour from now() at time zone 'UTC')::integer as n) as x;
$$;

-- Minuit local du jour de now() dans p_zone, décalé de p_shift.
create function pg_temp.local_day(p_zone text, p_shift interval default interval '0')
returns timestamp
language sql
stable
as $$
  select date_trunc('day', now() at time zone p_zone) + p_shift;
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

-- Calendrier p_calendar d'alice, avec les destinataires donnés.
create function pg_temp.add_calendar(p_calendar text, p_recipients text[])
returns void
language plpgsql
as $$
begin
  insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
  values (pg_temp.v7(p_calendar), pg_temp.u('alice'), pg_temp.b(1, 304), pg_temp.b(2, 64));
  insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
  select pg_temp.v7(p_calendar), pg_temp.u('alice'), pg_temp.u(r), pg_temp.b(3, 304), pg_temp.b(4, 64)
  from unnest(p_recipients) as r;
end;
$$;

-- Item direct (triggers actifs) : clés pour les membres donnés, puis prêt ou non.
create function pg_temp.add_item(p_calendar text, p_item text, p_reveal timestamp, p_key_names text[],
                                 p_ready boolean)
returns void
language plpgsql
as $$
begin
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7(p_calendar), pg_temp.u('alice'), date_trunc('second', p_reveal), 'photo',
          pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select pg_temp.v7(p_item), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
  from unnest(p_key_names) as n;
  if p_ready then
    update public.items set status = 'ready' where id = pg_temp.v7(p_item);
  end if;
end;
$$;

-- Fuseau demandé par p_name, effectif dans p_remaining (négatif : échu, pas
-- encore intégré par le trigger).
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

-- Comptes : unconf n'a pas confirmé son email.
insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', case when n = 'unconf' then null else now() end
from unnest(array['alice', 'today', 'later', 'yest', 'del', 'rem', 'nokey', 'pend', 'off', 'unconf',
                  'kiri', 'baker', 'tzp', 'tzq', 'zed', 'ban', 'gone', 'unban']) as n;
-- ban : banni pour 1 jour ; gone : supprimé en douceur ; unban : ban échu.
update auth.users set banned_until = now() + interval '1 day' where id = pg_temp.u('ban');
update auth.users set deleted_at = now() where id = pg_temp.u('gone');
update auth.users set banned_until = now() - interval '1 hour' where id = pg_temp.u('unban');

insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, pg_temp.noon_zone()
from unnest(array['alice', 'today', 'later', 'yest', 'del', 'rem', 'nokey', 'pend', 'off', 'unconf', 'zed',
                  'ban', 'gone', 'unban']) as n;
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.u('kiri'), 'kiri', 'Pacific/Kiritimati'),
  (pg_temp.u('baker'), 'baker', 'Etc/GMT+12'),
  (pg_temp.u('tzp'), 'tzp', 'Pacific/Kiritimati'),
  (pg_temp.u('tzq'), 'tzq', 'Pacific/Kiritimati');

insert into public.contacts (owner_id, contact_id)
select pg_temp.u(a), pg_temp.u(b)
from unnest(array['today', 'later', 'yest', 'del', 'rem', 'nokey', 'pend', 'off', 'unconf',
                  'kiri', 'baker', 'tzp', 'tzq', 'ban', 'gone', 'unban']) as n,
     lateral (values ('alice', n), (n, 'alice')) as v (a, b);

-- off a coupé l'email.
update public.profiles set notify_by_email = false where user_id = pg_temp.u('off');

-- tzp : passage vers UTC−12 demandé, pas encore effectif (l'ancien fuseau
-- UTC+14 s'applique) ; tzq : même demande, échue (UTC−12 s'applique déjà).
select pg_temp.set_pending_timezone('tzp', 'Etc/GMT+12', interval '2 hours');
select pg_temp.set_pending_timezone('tzq', 'Etc/GMT+12', interval '-2 hours');

-- zed1 : vérifiée ; zed2 : non vérifiée ; today1 : vérifiée (autre compte).
select pg_temp.add_session('zed', 'zed1', true);
select pg_temp.add_session('zed', 'zed2', false);
select pg_temp.add_session('today', 'today1', true);
select set_config('request.jwt.claims', '', true);

-- Un calendrier par cas (fuseau midi : cases à 00:00, 23:00, veille 12:00).
select pg_temp.add_calendar(c, array[r])
from (values ('c-today', 'today'), ('c-later', 'later'), ('c-yest', 'yest'), ('c-del', 'del'),
             ('c-rem', 'rem'), ('c-nokey', 'nokey'), ('c-pend', 'pend'), ('c-off', 'off'),
             ('c-unconf', 'unconf'), ('c-tzp', 'tzp'), ('c-tzq', 'tzq'),
             ('c-ban', 'ban'), ('c-gone', 'gone'), ('c-unban', 'unban')) as v (c, r);
select pg_temp.add_calendar('c-kb', array['kiri', 'baker']);

select pg_temp.add_item('c-today', 'i-today', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'today'], true);
select pg_temp.add_item('c-later', 'i-later', pg_temp.local_day(pg_temp.noon_zone(), interval '23 hours'),
                        array['alice', 'later'], true);
select pg_temp.add_item('c-yest', 'i-yest', pg_temp.local_day(pg_temp.noon_zone(), interval '-12 hours'),
                        array['alice', 'yest'], true);
select pg_temp.add_item('c-del', 'i-del', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'del'], true);
select pg_temp.add_item('c-rem', 'i-rem', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'rem'], true);
select pg_temp.add_item('c-nokey', 'i-nokey', pg_temp.local_day(pg_temp.noon_zone()), array['alice'], true);
select pg_temp.add_item('c-pend', 'i-pend', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'pend'], false);
select pg_temp.add_item('c-off', 'i-off', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'off'], true);
select pg_temp.add_item('c-unconf', 'i-unconf', pg_temp.local_day(pg_temp.noon_zone()), array['alice', 'unconf'], true);
select pg_temp.add_item(c, 'i-' || n, pg_temp.local_day(pg_temp.noon_zone()), array['alice', n], true)
from (values ('c-ban', 'ban'), ('c-gone', 'gone'), ('c-unban', 'unban')) as v (c, n);
-- kiri et baker : chacun sa case de minuit, dans le même calendrier.
select pg_temp.add_item('c-kb', 'i-kiri', pg_temp.local_day('Pacific/Kiritimati'), array['alice', 'kiri', 'baker'], true);
select pg_temp.add_item('c-kb', 'i-baker', pg_temp.local_day('Etc/GMT+12'), array['alice', 'kiri', 'baker'], true);
-- tzp : case du jour UTC+14 (ouverte dans l'ancien fuseau, future dans le
-- nouveau) ; tzq : case du jour UTC−12 (ouverte hier dans l'ancien fuseau,
-- aujourd'hui dans le nouveau, échu).
select pg_temp.add_item('c-tzp', 'i-tzp', pg_temp.local_day('Pacific/Kiritimati'), array['alice', 'tzp'], true);
select pg_temp.add_item('c-tzq', 'i-tzq', pg_temp.local_day('Etc/GMT+12'), array['alice', 'tzq'], true);

-- c-del supprimé logiquement ; rem retiré de c-rem (ses clés partent avec lui).
update public.calendars set deleted_at = now() where id = pg_temp.v7('c-del');
delete from public.calendar_recipients where calendar_id = pg_temp.v7('c-rem') and recipient_id = pg_temp.u('rem');

-- Abonnements web push : posés plus bas, juste avant le canal push (6 bis),
-- APRÈS les appels du canal email. Depuis la migration 20261209090000
-- (ADR 0030), un compte abonné ne reçoit plus l'email : les contrôles email
-- de 4 à 6 portent donc sur des comptes sans abonnement (l'email de secours
-- avec abonnement est couvert par 043).

-- Réservations anciennes de zed (purge) : 8 jours (effacée), 6 jours (gardée).
insert into private.notification_claims (recipient_id, local_date, channel, created_at) values
  (pg_temp.u('zed'), (now() - interval '8 days')::date, 'email', now() - interval '8 days'),
  (pg_temp.u('zed'), (now() - interval '6 days')::date, 'email', now() - interval '6 days');

-- -----------------------------------------------------------------------------
-- 1. Structure, droits, règles
-- -----------------------------------------------------------------------------

select col_type_is('public', 'profiles', 'notify_by_email', 'boolean', 'profiles.notify_by_email est un booléen');
select col_not_null('public', 'profiles', 'notify_by_email', 'profiles.notify_by_email est NOT NULL');
select col_default_is('public', 'profiles', 'notify_by_email', 'true', 'profiles.notify_by_email est vrai par défaut');

select enum_has_labels('public', 'notification_channel', array['email', 'push'],
  'public.notification_channel : email, push (dans cet ordre)');

select columns_are('private', 'notification_claims', array['recipient_id', 'local_date', 'channel', 'created_at'],
  'private.notification_claims : compte, jour local, canal, date seulement (ni calendrier, ni item)');
select col_is_pk('private', 'notification_claims', array['recipient_id', 'local_date', 'channel'],
  'clé primaire (recipient_id, local_date, channel) : un envoi par compte, jour local et canal');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'notification_claims_recipient_id_fkey'
      and k.conrelid = 'private.notification_claims'::regclass
      and k.confrelid = 'public.profiles'::regclass
      and k.confdeltype = 'c'
  ),
  'notification_claims.recipient_id référence profiles en ON DELETE CASCADE');
select ok(
  (select bool_and(not has_table_privilege(r, 'private.notification_claims', p))
   from unnest(array['anon', 'authenticated', 'service_role']) as r,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) as p),
  'aucun rôle de l''API n''a de droit sur private.notification_claims');

select ok(
  has_column_privilege('authenticated', 'public.profiles', 'notify_by_email', 'select')
    and (select bool_and(not has_column_privilege(r, 'public.profiles', 'notify_by_email', p))
         from unnest(array['anon', 'authenticated', 'service_role']) as r,
              unnest(array['insert', 'update']) as p)
    and not has_column_privilege('anon', 'public.profiles', 'notify_by_email', 'select'),
  'notify_by_email : lisible par authenticated (RLS : son titulaire), écrite par aucun rôle de l''API');

select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur claim_due_notifications');
select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur claim_due_notifications');
select function_privs_are('public', 'claim_due_notifications', array['notification_channel', 'integer'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur claim_due_notifications');
select function_privs_are('public', 'set_notification_preferences', array['uuid', 'uuid', 'boolean'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur set_notification_preferences');
select function_privs_are('public', 'set_notification_preferences', array['uuid', 'uuid', 'boolean'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur set_notification_preferences');
select function_privs_are('public', 'set_notification_preferences', array['uuid', 'uuid', 'boolean'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur set_notification_preferences');
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v')
   from pg_proc as p
   where p.oid in ('public.claim_due_notifications(public.notification_channel, integer)'::regprocedure,
                   'public.set_notification_preferences(uuid, uuid, boolean)'::regprocedure)),
  'les deux fonctions sont SECURITY DEFINER, search_path vide, VOLATILE (écriture sous PostgREST)');

select is(
  (select pg_get_indexdef(i.indexrelid) from pg_index as i
   where i.indexrelid = 'public.items_reveal_local_ready_idx'::regclass),
  'CREATE INDEX items_reveal_local_ready_idx ON public.items USING btree (reveal_local) WHERE (status = ''ready''::item_status)',
  'index partiel des items prêts par date de révélation');

select ok(
  'notification_settings' = any (enum_range(null::private.auth_attempt_action)::text[])
    and (select bool_and(p.max_attempts = 50 and p.window_length = interval '24 hours'
                         and p.base_lockout = interval '1 hour' and p.max_lockout = interval '24 hours')
         from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) as k,
              private.auth_attempt_policy('notification_settings', k) as p),
  'notification_settings : 50 par 24 h, verrou d''1 h doublé, plafond 24 h');
select ok(
  private.server_auth_attempt_is_allowed('notification_settings', 'ip', false)
    and not private.server_auth_attempt_is_allowed('notification_settings', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('notification_settings', 'ip', true)
    and not private.server_auth_attempt_is_allowed('notification_settings', 'identifier', true),
  'liste fermée : notification_settings par IP en comptage seulement');

-- -----------------------------------------------------------------------------
-- 2. Matrice d'autorisation
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select * from public.claim_due_notifications('email', 10) $$,
  '42501', null, 'anon ne peut pas appeler claim_due_notifications');
select throws_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed1'), false) $$,
  '42501', null, 'anon ne peut pas appeler set_notification_preferences');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u('zed'), 'role', 'authenticated', 'session_id', pg_temp.s('zed1'))::text, true);
select throws_ok($$ select * from public.claim_due_notifications('email', 10) $$,
  '42501', null, 'authenticated ne peut pas appeler claim_due_notifications');
select throws_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed1'), false) $$,
  '42501', null, 'authenticated ne peut pas appeler set_notification_preferences');
select is(
  (select notify_by_email from public.profiles where user_id = pg_temp.u('zed')),
  true,
  'authenticated lit sa propre préférence (vrai par défaut)');
select is(
  (select count(*) from public.profiles where user_id = pg_temp.u('today')),
  0::bigint,
  'authenticated ne lit pas le profil (ni la préférence) d''un autre compte');
select throws_ok(
  $$ update public.profiles set notify_by_email = false where user_id = pg_temp.u('zed') $$,
  '42501', null, 'authenticated ne peut pas écrire sa préférence directement (appareil vérifié compris)');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 3. Paramètres de claim_due_notifications
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select * from public.claim_due_notifications(null, 10) $$,
  '22023', 'paramètres invalides', 'canal NULL : 22023');
select throws_ok($$ select * from public.claim_due_notifications('email', null) $$,
  '22023', 'paramètres invalides', 'limite NULL : 22023');
select throws_ok($$ select * from public.claim_due_notifications('email', 0) $$,
  '22023', 'paramètres invalides', 'limite 0 : 22023');
select throws_ok($$ select * from public.claim_due_notifications('email', 501) $$,
  '22023', 'paramètres invalides', 'limite 501 : 22023');
reset role;

select is(
  (select count(*) from private.notification_claims),
  2::bigint,
  'les appels refusés n''ont rien réservé ni purgé');

-- -----------------------------------------------------------------------------
-- 4 à 6. Appels du canal email (limite 1, puis 500, puis 500)
-- -----------------------------------------------------------------------------

set local role service_role;
create temporary table email_first as select * from public.claim_due_notifications('email', 1);
create temporary table email_rest as select * from public.claim_due_notifications('email', 500);
create temporary table email_again as select * from public.claim_due_notifications('email', 500);
reset role;

-- Ensemble attendu sur l'email : today, kiri, baker, tzp, tzq, unban.
create temporary table email_expected as
  select pg_temp.u(n) as recipient_id, n || '@example.test' as email
  from unnest(array['today', 'kiri', 'baker', 'tzp', 'tzq', 'unban']) as n;

select is((select count(*) from email_first), 1::bigint, 'limite 1 : une seule ligne renvoyée');
select is(
  (select recipient_id from email_first),
  (select recipient_id from email_expected order by recipient_id limit 1),
  'limite 1 : le premier compte dû par recipient_id croissant');
select is(
  (select count(*) from email_rest),
  5::bigint,
  'second appel : les cinq autres comptes dus, sans le premier déjà réservé');
select set_eq(
  $$ select recipient_id, email from email_first union all select recipient_id, email from email_rest $$,
  $$ select recipient_id, email from email_expected $$,
  'email : today, kiri, baker, tzp, tzq et unban exactement, chacun avec son adresse');
select is((select count(*) from email_again), 0::bigint,
  'troisième appel le même jour : personne (au plus un email par jour local)');

select ok(pg_temp.u('later') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'case qui s''ouvre plus tard dans la journée : pas de notification');
select ok(pg_temp.u('yest') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'case ouverte hier : pas de notification');
select ok(pg_temp.u('del') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'calendrier supprimé : pas de notification');
select ok(pg_temp.u('rem') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'destinataire retiré : pas de notification');
select ok(pg_temp.u('nokey') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'destinataire sans clé : pas de notification');
select ok(pg_temp.u('pend') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'item en attente : pas de notification');
select ok(pg_temp.u('off') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'option email coupée : pas d''email');
select ok(pg_temp.u('unconf') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'adresse non confirmée : pas d''email');
select ok(pg_temp.u('ban') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'compte banni (banned_until futur) : pas de notification');
select ok(pg_temp.u('gone') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'compte supprimé (deleted_at) : pas de notification');
select ok(pg_temp.u('unban') in (select recipient_id from email_rest union all select recipient_id from email_first),
  'ban échu (banned_until passé) : notifié');
select ok(pg_temp.u('alice') not in (select recipient_id from email_rest union all select recipient_id from email_first),
  'l''expéditeur n''est pas notifié de ses propres cases');

-- Jours locaux réservés.
select is(
  (select local_date from private.notification_claims where recipient_id = pg_temp.u('kiri') and channel = 'email'),
  (now() at time zone 'Pacific/Kiritimati')::date,
  'kiri (UTC+14) : réservé sur son jour local');
select is(
  (select local_date from private.notification_claims where recipient_id = pg_temp.u('baker') and channel = 'email'),
  (now() at time zone 'Etc/GMT+12')::date,
  'baker (UTC−12) : réservé sur son jour local');
select isnt(
  (now() at time zone 'Pacific/Kiritimati')::date,
  (now() at time zone 'Etc/GMT+12')::date,
  'UTC+14 et UTC−12 : deux jours locaux différents au même instant');
select is(
  (select local_date from private.notification_claims where recipient_id = pg_temp.u('tzp') and channel = 'email'),
  (now() at time zone 'Pacific/Kiritimati')::date,
  'changement de fuseau en attente : l''ancien fuseau (UTC+14) s''applique');
select is(
  (select local_date from private.notification_claims where recipient_id = pg_temp.u('tzq') and channel = 'email'),
  (now() at time zone 'Etc/GMT+12')::date,
  'changement de fuseau échu : le nouveau fuseau (UTC−12) s''applique');
select is(
  (select count(*) from private.notification_claims where channel = 'email' and created_at = now()),
  6::bigint,
  'six réservations email, une par compte notifié');

-- -----------------------------------------------------------------------------
-- 7. Verrou consultatif et purge
-- -----------------------------------------------------------------------------

select ok(
  exists (
    select 1 from pg_locks as l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ExclusiveLock'
  ),
  'l''appel prend un verrou consultatif de transaction (gardé jusqu''à la fin de la transaction)');
select is(
  (select count(*) from private.notification_claims
   where recipient_id = pg_temp.u('zed') and local_date = (now() - interval '8 days')::date),
  0::bigint,
  'purge : la réservation de 8 jours est effacée');
select is(
  (select count(*) from private.notification_claims
   where recipient_id = pg_temp.u('zed') and local_date = (now() - interval '6 days')::date),
  1::bigint,
  'purge : la réservation de 6 jours est gardée');

-- -----------------------------------------------------------------------------
-- 6 bis. Canal push indépendant
-- -----------------------------------------------------------------------------

-- Abonnements web push (7b-2, migration 20261203090000 : le canal push exige
-- au moins un abonnement) : tous les comptes qui pourraient être dus, sauf
-- baker (dû par email, jamais par push faute d'abonnement). Posés après les
-- appels email (voir l'en-tête de l'arrangement, ADR 0030).
insert into private.push_subscriptions (user_id, endpoint)
select pg_temp.u(n), 'https://fcm.googleapis.com/fcm/send/' || n
from unnest(array['today', 'later', 'yest', 'del', 'rem', 'nokey', 'pend', 'off', 'unconf', 'kiri', 'tzp', 'tzq',
                  'ban', 'gone', 'unban']) as n;

set local role service_role;
create temporary table push_first as select * from public.claim_due_notifications('push', 500);
create temporary table push_again as select * from public.claim_due_notifications('push', 500);
reset role;

select set_eq(
  $$ select recipient_id from push_first $$,
  $$ select pg_temp.u(n) from unnest(array['today', 'kiri', 'tzp', 'tzq', 'unban', 'off', 'unconf']) as n $$,
  'push : réservé indépendamment de l''email (option email et confirmation sans effet ; banni et supprimé exclus ; '
  'baker, sans abonnement, exclu)');
select is((select count(*) from push_first where email is not null), 0::bigint, 'push : email NULL');
select is((select count(*) from push_again), 0::bigint, 'push : un seul envoi par jour local');
select is(
  (select count(*) from private.notification_claims where channel = 'email' and created_at = now()),
  6::bigint,
  'le canal push n''a rien changé aux réservations email');

-- -----------------------------------------------------------------------------
-- 8. set_notification_preferences
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.set_notification_preferences(null, pg_temp.s('zed1'), false) $$,
  '22023', 'paramètres invalides', 'préférences : compte NULL → 22023');
select throws_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed1'), null) $$,
  '22023', 'paramètres invalides', 'préférences : valeur NULL → 22023');
select throws_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed2'), false) $$,
  '42501', 'opération non autorisée', 'préférences : session sans appareil vérifié → 42501');
select throws_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('today1'), false) $$,
  '42501', 'opération non autorisée', 'préférences : session d''un autre compte → 42501');
select lives_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed1'), false) $$,
  'préférences : session vérifiée, email coupé');
select lives_ok($$ select public.set_notification_preferences(pg_temp.u('zed'), pg_temp.s('zed1'), false) $$,
  'préférences : même valeur redemandée, sans erreur (idempotente)');
reset role;

select is(
  (select notify_by_email from public.profiles where user_id = pg_temp.u('zed')),
  false,
  'préférences : notify_by_email écrite');
select is(
  (select notify_by_email from public.profiles where user_id = pg_temp.u('today')),
  true,
  'préférences : aucun autre compte touché');

-- -----------------------------------------------------------------------------
-- 9. Suppression du compte : réservations effacées en cascade (N1)
-- -----------------------------------------------------------------------------

select is(
  (select count(*) from private.notification_claims where recipient_id = pg_temp.u('unban')),
  2::bigint,
  'unban a deux réservations (email et push) avant la suppression de son compte');
delete from auth.users where id = pg_temp.u('unban');
select is(
  (select count(*) from private.notification_claims where recipient_id = pg_temp.u('unban')),
  0::bigint,
  'suppression du compte (auth.users, puis profiles) : ses réservations sont effacées en cascade');

-- -----------------------------------------------------------------------------
-- 10. Changements d'heure, Europe/Paris, instants fixes (N2)
-- -----------------------------------------------------------------------------

-- Fuseau de la session volontairement lointain : les calculs n'en dépendent pas.
set local timezone = 'Pacific/Kiritimati';

-- Copie exacte des trois conditions de claim_due_notifications pour un
-- destinataire en Europe/Paris (passée par private.effective_timezone, avec un
-- changement échu vers Paris pour exercer aussi cette branche), à l'instant
-- p_at au lieu de now() : jour local, case de ce jour, ouverture atteinte.
create function pg_temp.paris_local_date(p_at timestamptz)
returns date
language sql
stable
as $$
  select (p_at at time zone private.effective_timezone('Etc/GMT+12', 'Europe/Paris', now() - interval '1 hour'))::date;
$$;

create function pg_temp.paris_due(p_at timestamptz, p_reveal timestamp)
returns boolean
language sql
stable
as $$
  select p_reveal >= pg_temp.paris_local_date(p_at)
     and p_reveal < pg_temp.paris_local_date(p_at) + 1
     and p_at >= (p_reveal at time zone private.effective_timezone('Etc/GMT+12', 'Europe/Paris', now() - interval '1 hour'));
$$;

-- Passage à l'heure d'été (2026-03-29, 02:00 CET devient 03:00 CEST) : le jour
-- local commence à 23:00 UTC la veille et se termine à 22:00 UTC.
select is(pg_temp.paris_local_date('2026-03-28 23:00:00+00'), date '2026-03-29',
  'heure d''été : 2026-03-28 23:00 UTC est déjà le 29 mars à Paris (minuit CET)');
select is(
  array[pg_temp.paris_local_date('2026-03-29 21:59:59+00'), pg_temp.paris_local_date('2026-03-29 22:00:00+00')],
  array[date '2026-03-29', date '2026-03-30'],
  'heure d''été : le 29 mars se termine à 22:00 UTC (minuit CEST), journée de 23 h');
-- Passage à l'heure d'hiver (2026-10-25, 03:00 CEST devient 02:00 CET) : le
-- jour local commence à 22:00 UTC la veille et se termine à 23:00 UTC.
select is(pg_temp.paris_local_date('2026-10-24 22:00:00+00'), date '2026-10-25',
  'heure d''hiver : 2026-10-24 22:00 UTC est déjà le 25 octobre à Paris (minuit CEST)');
select is(
  array[pg_temp.paris_local_date('2026-10-25 22:59:59+00'), pg_temp.paris_local_date('2026-10-25 23:00:00+00')],
  array[date '2026-10-25', date '2026-10-26'],
  'heure d''hiver : le 25 octobre se termine à 23:00 UTC (minuit CET), journée de 25 h');

-- Case dans l'heure inexistante (02:30 le 29 mars) : ouverte à 03:30 CEST
-- (01:30 UTC), notifiable le jour même, pas avant l'ouverture.
select is('2026-03-29 02:30:00'::timestamp at time zone 'Europe/Paris', '2026-03-29 01:30:00+00'::timestamptz,
  'heure inexistante : 02:30 du 29 mars s''ouvre à 01:30 UTC (03:30 CEST, décalage d''avant le changement)');
select ok(not pg_temp.paris_due('2026-03-29 01:15:00+00', '2026-03-29 02:30:00'),
  'heure inexistante : pas due avant son ouverture (01:15 UTC)');
select ok(pg_temp.paris_due('2026-03-29 01:45:00+00', '2026-03-29 02:30:00'),
  'heure inexistante : due après son ouverture, le jour même (01:45 UTC)');

-- Case dans l'heure répétée (02:30 le 25 octobre) : seconde occurrence,
-- 02:30 CET (01:30 UTC) ; due une fois ouverte, toujours le 25 octobre.
select ok(
  not pg_temp.paris_due('2026-10-25 01:00:00+00', '2026-10-25 02:30:00')
    and pg_temp.paris_due('2026-10-25 01:30:00+00', '2026-10-25 02:30:00'),
  'heure répétée : due à la seconde occurrence de 02:30 (01:30 UTC), pas à la première');
select ok(pg_temp.paris_due('2026-10-25 22:30:00+00', '2026-10-25 02:30:00')
    and not pg_temp.paris_due('2026-10-25 23:00:00+00', '2026-10-25 02:30:00'),
  'heure répétée : encore due à 23:30 CET le 25 (journée de 25 h), plus le 26 (ouverte hier)');

reset timezone;

select * from finish();

rollback;
