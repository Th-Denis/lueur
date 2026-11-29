-- =============================================================================
-- Tests de public.devices (pgTAP) : RLS, rattachement à la seule session de la
-- requête, session immuable ensuite (B1), révocation (suppression de la
-- session Supabase Auth, définitive, journalisée), détachement à la
-- déconnexion, heure du serveur, plafond.
--
-- Utilisateurs fictifs : A (aaaa…) avec trois sessions, B (bbbb…) avec une.
-- A s'authentifie récemment (claim amr) : révoquer un autre appareil l'exige
-- (règle détaillée dans 017_device_revocation_step_up).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(18);

-- Arrange : comptes, profils, sessions Supabase Auth et un appareil par compte.
insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'Europe/Paris');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- Appareils créés par le propriétaire de la base, chacun avec la session de
-- la « requête » (claim session_id), comme l'exige le trigger.
select set_config('request.jwt.claims', '{"session_id":"a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Téléphone', 'web',
   'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2');
select set_config('request.jwt.claims', '{"session_id":"b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');

-- Désormais : A, sur sa session a1, authentifié à l'instant (amr).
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
-- Ajout d'un appareil
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Intrus', 'web', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  '42501', null,
  'un utilisateur ne peut pas ajouter un appareil à un autre compte'
);

select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Vol de session', 'web', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  '42501', null,
  'un appareil ne peut pas être lié à une autre session que celle de la requête'
);

-- Avec la session de la requête, pour que le refus vienne bien du nom.
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ' espace ', 'web', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  '23514', null,
  'un nom d''appareil entouré d''espaces est refusé'
);

select lives_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Firefox sur ordinateur', 'web',
             'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  'un utilisateur ajoute un appareil lié à sa session en cours'
);

-- L'action serveur vérifie ensuite l'appareil (défi signé, N7) : sans cela,
-- la session ne lirait que la ligne de son propre appareil.
reset role;
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', session_id)
from public.devices where name = 'Firefox sur ordinateur';
set local role authenticated;

select throws_ok(
  $$ insert into public.devices (id, user_id, name, platform)
     values ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Choisi', 'web') $$,
  '42501', null,
  'l''identifiant d''un appareil est attribué par la base, pas par le client'
);

select results_eq(
  'select name from public.devices order by name',
  $$ values ('Firefox sur ordinateur'), ('Téléphone') $$,
  'un utilisateur ne voit que ses propres appareils'
);

-- -----------------------------------------------------------------------------
-- Modification
-- -----------------------------------------------------------------------------

update public.devices set name = 'Piraté' where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb';

select throws_ok(
  $$ update public.devices set push_token = 'ExponentPushToken[x]' $$,
  '42501', null,
  'push_token n''est pas modifiable par l''utilisateur à ce stade'
);

select throws_ok(
  $$ update public.devices set session_id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
     where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  '42501', null,
  'session_id n''est pas modifiable par l''utilisateur après l''enregistrement (B1)'
);

update public.devices set last_seen_at = '2000-01-01T00:00:00Z' where name = 'Firefox sur ordinateur';

select is(
  (select last_seen_at from public.devices where name = 'Firefox sur ordinateur'),
  now(),
  'last_seen_at prend l''heure du serveur, quelle que soit la valeur envoyée'
);

-- -----------------------------------------------------------------------------
-- Révocation à distance (autre appareil, authentification récente)
-- -----------------------------------------------------------------------------

update public.devices set revoked_at = '2000-01-01T00:00:00Z' where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';

select results_eq(
  $$ select revoked_at, session_id from public.devices where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  $$ values (now(), null::uuid) $$,
  'la révocation prend l''heure du serveur et détache la session'
);

update public.devices set name = 'Ressuscité', revoked_at = null where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';

reset role;

select is(
  (select name from public.devices where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb'),
  'Ordinateur de B',
  'la modification de l''appareil d''un autre est sans effet (RLS)'
);

select is(
  (select count(*) from auth.sessions where id = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2'),
  0::bigint,
  'la révocation supprime la session Supabase Auth de l''appareil'
);

select results_eq(
  $$ select name, revoked_at is not null from public.devices where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  $$ values ('Téléphone', true) $$,
  'un appareil révoqué ne peut pas être réactivé ni renommé par l''utilisateur'
);

select throws_ok(
  $$ update public.devices set name = 'Ressuscité' where id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' $$,
  '42501', null,
  'un appareil révoqué est immuable, même pour le propriétaire de la base'
);

select is(
  (select count(*) from audit.audit_log
   where action = 'device_revoked'
     and actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
     and target_id = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2'),
  1::bigint,
  'la révocation est journalisée'
);

-- Déconnexion ordinaire : Supabase Auth supprime la session.
delete from auth.sessions where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

select results_eq(
  $$ select session_id, revoked_at from public.devices where name = 'Firefox sur ordinateur' $$,
  $$ values (null::uuid, null::timestamptz) $$,
  'à la déconnexion, l''appareil est détaché de sa session sans être révoqué'
);

-- -----------------------------------------------------------------------------
-- Plafond d'appareils actifs
-- -----------------------------------------------------------------------------

-- A n'a plus d'appareil actif (Firefox est détaché, il ne compte pas). 20
-- appareils liés chacun à sa session, créés il y a deux jours par le
-- propriétaire de la base (trigger désactivé : la limite de 10 nouveaux
-- appareils par 24 h empêcherait l'arrange), atteignent le plafond de 20.
select set_config('request.jwt.claims', '', true);
insert into auth.sessions (id, user_id)
select ('0a000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
from generate_series(1, 20) as n;
alter table public.devices disable trigger apply_rules;
insert into public.devices (user_id, name, platform, session_id, created_at, last_seen_at)
select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Appareil ' || n, 'web',
       ('0a000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       now() - interval '2 days', now() - interval '2 days'
from generate_series(1, 20) as n;
alter table public.devices enable trigger apply_rules;

set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3"}',
  true
);
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Appareil de trop', 'web', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3') $$,
  '23514', null,
  'au-delà de 20 appareils actifs, l''ajout est refusé'
);
reset role;

select is(
  (select count(*) from audit.audit_log
   where action = 'device_registered' and actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  1::bigint,
  'l''ajout d''appareil par l''utilisateur est journalisé (les ajouts refusés ne le sont pas)'
);

select * from finish();

rollback;
