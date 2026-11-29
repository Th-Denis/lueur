-- =============================================================================
-- Tests complémentaires de public.devices (pgTAP) :
--   - révocation de l'appareil courant (déconnexion de la session en cours) ;
--   - rattachement uniquement à la session de la requête, y compris pour une
--     autre session du même compte ; session immuable ensuite (B1), même pour
--     le propriétaire de la base ; jeton sans session refusé ;
--   - une révocation ne supprime jamais la session d'un autre compte, même si
--     une ligne la désigne (défense en profondeur) ;
--   - plafond de 20 appareils actifs, révoqués et détachés non comptés, y compris pour
--     le propriétaire de la base ;
--   - jeton push effacé à la révocation ; révocation définitive ;
--   - last_seen_at, created_at et revoked_at à l'heure du serveur, dès
--     l'insertion ;
--   - propriétaire immuable, même pour le propriétaire de la base.
--
-- Utilisateurs fictifs : A (aaaa…) avec quatre sessions, B (bbbb…) avec deux,
-- C (cccc…) avec sept sessions et des appareils anciens. A s'est authentifié à
-- l'instant (claim amr) : révoquer un autre appareil l'exige (017).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(23);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'Europe/Paris'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe', 'Europe/Paris');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  ('b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
insert into auth.sessions (id, user_id)
select ('c' || n || 'c' || n || 'c' || n || 'c' || n || '-c' || n || 'c' || n || '-4c' || n || 'c-8c' || n || 'c-c' || n
        || 'c' || n || 'c' || n || 'c' || n || 'c' || n || 'c' || n)::uuid,
       'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
from generate_series(1, 7) as n;

-- Ligne incohérente, créable seulement par le propriétaire de la base (trigger
-- désactivé) : un appareil de A qui désigne la session b2 de B. Elle simule
-- une corruption ou une fonction serveur fautive ; la révocation ne doit pas
-- toucher B.
alter table public.devices disable trigger apply_rules;
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dfdfdfdf-dfdf-4dfd-8dfd-dfdfdfdfdfdf', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Incohérent', 'web',
   'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2');
-- Appareil de A détaché (déconnecté), pour le test de rattachement (N5).
insert into public.devices (id, user_id, name, platform) values
  ('d5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Détaché', 'web');
alter table public.devices enable trigger apply_rules;
-- Appareil courant de A, sur la session a1.
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
-- Vérifié par l'action serveur (N7) : il pourra révoquer les autres appareils.
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
-- Appareil de A sur la session a2, avec un jeton push (écrit par le serveur).
select set_config('request.jwt.claims', '{"session_id":"a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Téléphone', 'ios',
   'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2');
update public.devices set push_token = 'ExponentPushToken[test]' where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';

-- Heure du serveur dès l'insertion, même pour le propriétaire de la base.
select set_config('request.jwt.claims', '{"session_id":"a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4"}', true);
insert into public.devices (id, user_id, name, platform, session_id, last_seen_at, revoked_at, created_at) values
  ('d3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Tablette', 'web',
   'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', '2000-01-01T00:00:00Z', '2999-01-01T00:00:00Z', '2000-01-01T00:00:00Z');
select set_config('request.jwt.claims', '', true);

select results_eq(
  $$ select last_seen_at, revoked_at, created_at from public.devices where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' $$,
  $$ values (now(), null::timestamptz, now()) $$,
  'à l''insertion, last_seen_at et created_at prennent l''heure du serveur et revoked_at fourni est ignoré'
);

-- Désormais : A, sur sa session a1, authentifié à l'instant.
set local role authenticated;
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated', 'aal', 'aal1',
    'session_id', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', extract(epoch from now())::bigint))
  )::text,
  true
);

-- -----------------------------------------------------------------------------
-- Rattachement à la seule session de la requête, puis session immuable
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Autre session', 'web', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3') $$,
  '42501', null,
  'un appareil ne peut pas être lié à une autre session du même compte'
);
select throws_ok(
  $$ update public.devices set session_id = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3'
     where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' $$,
  '42501', null,
  'un appareil existant ne peut pas être rattaché à une autre session (refus par droit de colonne : aucun UPDATE sur session_id)'
);
select throws_ok(
  $$ update public.devices set session_id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
     where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' $$,
  '42501', null,
  'un appareil existant ne peut pas non plus être rattaché à la session de la requête (refus par droit de colonne)'
);
select throws_ok(
  $$ update public.devices set session_id = null where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' $$,
  '42501', null,
  'un utilisateur ne peut pas détacher un appareil de sa session (refus par droit de colonne ; le trigger : voir ci-dessous)'
);

-- Sans claim session_id (jeton sans session), aucun appareil ne peut naître.
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Sans session', 'web', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3') $$,
  '42501', null,
  'sans session dans le jeton, aucun appareil ne peut être enregistré'
);
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated', 'aal', 'aal1',
    'session_id', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', extract(epoch from now())::bigint))
  )::text,
  true
);

reset role;
-- Le propriétaire de la base non plus ne change ni ne détache une session.
select throws_ok(
  $$ update public.devices set session_id = null where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' $$,
  '42501', null,
  'la session d''un appareil ne devient NULL que si elle n''existe plus, même pour le propriétaire de la base'
);
-- N5 : le trigger, et non un droit de colonne, refuse au propriétaire de la
-- base de rattacher un appareil détaché à une session vivante, même celle de
-- la « requête ».
select set_config('request.jwt.claims', '{"session_id":"a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3"}', true);
select throws_ok(
  $$ update public.devices set session_id = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3'
     where id = 'd5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5' $$,
  '42501', 'la session d''un appareil ne peut pas être modifiée',
  'un appareil détaché ne peut pas être rattaché à une session vivante, même par le propriétaire de la base (trigger)'
);
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated', 'aal', 'aal1',
    'session_id', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', extract(epoch from now())::bigint))
  )::text,
  true
);
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Révocation
-- -----------------------------------------------------------------------------

-- Appareil d'une autre session (a2), avec jeton push.
update public.devices set revoked_at = now() where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
-- Ligne incohérente qui désigne la session b2 de B.
update public.devices set revoked_at = now() where id = 'dfdfdfdf-dfdf-4dfd-8dfd-dfdfdfdfdfdf';
-- Appareil courant (session a1 de la requête), en dernier : équivaut à se
-- déconnecter, et A n'a plus d'appareil actif ensuite.
update public.devices set revoked_at = now() where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';

reset role;

select results_eq(
  $$ select session_id, push_token, revoked_at from public.devices where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  $$ values (null::uuid, null::text, now()) $$,
  'la révocation efface la session et le jeton push, à l''heure du serveur'
);
select results_eq(
  $$ select id from auth.sessions where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' order by id $$,
  $$ values ('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3'::uuid), ('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4'::uuid) $$,
  'la révocation supprime la session de l''appareil révoqué (a2) et la session courante (a1), pas les autres'
);
select results_eq(
  $$ select revoked_at is not null from public.devices where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  $$ values (true) $$,
  'un utilisateur peut révoquer l''appareil qu''il utilise'
);
select results_eq(
  $$ select id from auth.sessions where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' order by id $$,
  $$ values ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'::uuid), ('b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2'::uuid) $$,
  'aucune session d''un autre compte n''est supprimée par une révocation, même si l''appareil la désigne'
);

-- Révocation définitive : ni annulation, ni nouvelle date, même pour le
-- propriétaire de la base.
select throws_ok(
  $$ update public.devices set revoked_at = null where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  '42501', null,
  'une révocation ne peut pas être annulée, même par le propriétaire de la base'
);
select throws_ok(
  $$ update public.devices set revoked_at = now() + interval '1 day' where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  '42501', null,
  'la date de révocation ne peut pas être réécrite'
);
select throws_ok(
  $$ update public.devices set push_token = 'ExponentPushToken[retour]' where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  '42501', null,
  'un appareil révoqué ne peut plus recevoir de jeton push'
);

set local role authenticated;
-- Par l'utilisateur, l'annulation est sans effet (RLS : appareils non révoqués seuls).
update public.devices set revoked_at = null where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
reset role;
select isnt(
  (select revoked_at from public.devices where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2'),
  null,
  'un utilisateur ne peut pas annuler la révocation de son appareil'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'device_revoked' and actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  3::bigint,
  'chaque révocation est journalisée une seule fois'
);

-- -----------------------------------------------------------------------------
-- Plafond de 20 appareils actifs, révoqués non comptés
-- -----------------------------------------------------------------------------

-- C : 15 appareils actifs (liés chacun à sa session), 5 révoqués et 3
-- détachés (déconnectés), créés il y a deux jours par le propriétaire de la
-- base (trigger désactivé : la limite de 10 nouveaux appareils par 24 h
-- empêcherait l'arrange).
select set_config('request.jwt.claims', '', true);
insert into auth.sessions (id, user_id)
select ('0c000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
from generate_series(6, 20) as n;
alter table public.devices disable trigger apply_rules;
insert into public.devices (user_id, name, platform, session_id, created_at, last_seen_at, revoked_at)
select 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Ancien ' || n, 'web',
       case when n > 5 then ('0c000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid end,
       now() - interval '2 days', now() - interval '2 days',
       case when n <= 5 then now() - interval '1 day' end
from generate_series(1, 20) as n;
insert into public.devices (user_id, name, platform, created_at, last_seen_at)
select 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Détaché ' || n, 'web', now() - interval '2 days', now() - interval '2 days'
from generate_series(1, 3) as n;
alter table public.devices enable trigger apply_rules;

-- Enregistre, en tant que C, un appareil lié à la session de numéro p_n.
create function pg_temp.register_device_of_c(p_n integer, p_name text)
returns void
language plpgsql
as $$
declare
  v_session_id text := 'c' || p_n || 'c' || p_n || 'c' || p_n || 'c' || p_n || '-c' || p_n || 'c' || p_n || '-4c' || p_n
                       || 'c-8c' || p_n || 'c-c' || p_n || 'c' || p_n || 'c' || p_n || 'c' || p_n || 'c' || p_n || 'c' || p_n;
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'role', 'authenticated', 'session_id', v_session_id)::text,
    true
  );
  insert into public.devices (user_id, name, platform, session_id)
  values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', p_name, 'web', v_session_id::uuid);
end;
$$;
grant execute on function pg_temp.register_device_of_c(integer, text) to authenticated;

set local role authenticated;
select lives_ok(
  $$ select pg_temp.register_device_of_c(n, 'Remplaçant ' || n) from generate_series(1, 5) as n $$,
  'les appareils révoqués et détachés ne comptent pas dans le plafond : 15 actifs, 5 nouveaux acceptés'
);
select throws_ok(
  $$ select pg_temp.register_device_of_c(6, 'Appareil de trop') $$,
  '23514', null,
  'avec 20 appareils actifs (et 5 révoqués, 3 détachés), le 21e actif est refusé'
);
reset role;

-- Une déconnexion libère une place : l'appareil détaché ne compte plus.
delete from auth.sessions where id = '0c000000-0000-4000-8000-000000000020';
set local role authenticated;
select lives_ok(
  $$ select pg_temp.register_device_of_c(6, 'Après déconnexion') $$,
  'après la déconnexion d''un appareil (session supprimée), un nouvel appareil est accepté : pas d''interblocage'
);
reset role;

select throws_ok(
  $$ select pg_temp.register_device_of_c(7, 'Appareil de trop (propriétaire)') $$,
  '23514', null,
  'le plafond s''applique aussi au propriétaire de la base'
);
select is(
  (select count(*) from public.devices
   where user_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' and revoked_at is null and session_id is not null),
  20::bigint,
  'C a exactement 20 appareils actifs (liés à une session)'
);

-- Sur un appareil actif (un appareil révoqué serait refusé pour une autre raison).
select throws_ok(
  $$ update public.devices set user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' where name = 'Remplaçant 1' $$,
  '42501', null,
  'un appareil actif ne change pas de propriétaire, même par le propriétaire de la base'
);

select * from finish();

rollback;
