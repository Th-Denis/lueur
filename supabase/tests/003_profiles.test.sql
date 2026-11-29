-- =============================================================================
-- Tests de public.profiles (pgTAP) : RLS, droits par colonne (le pseudo n'est
-- jamais écrit par le client : voir 018_set_pseudo), validation du fuseau,
-- règle des 24 h pour un changement de fuseau (specs, section 5) et
-- journalisation dans audit.audit_log.
--
-- Utilisateurs fictifs : A (aaaa…) et B (bbbb…), créés dans auth.users.
-- Tout se déroule dans une transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(25);

-- Arrange : deux comptes Supabase Auth, le profil de B créé par lui-même (sans
-- pseudo), puis son pseudo choisi par l'action serveur (service_role).
insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","role":"authenticated"}', true);
insert into public.profiles (user_id, timezone)
values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'America/New_York');
reset role;
set local role service_role;
select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea');
reset role;
set local role authenticated;

-- Désormais, la session est celle de A.
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);

-- -----------------------------------------------------------------------------
-- Création du profil
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris') $$,
  '42501', null,
  'un utilisateur ne peut pas créer le profil d''un autre'
);

select throws_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Mars/Olympus_Mons') $$,
  '23514', null,
  'un fuseau inconnu est refusé'
);

select throws_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'posix/Europe/Paris') $$,
  '23514', null,
  'les copies posix/ de tzdata sont refusées'
);

select throws_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'europe/paris') $$,
  '23514', null,
  'un fuseau à la mauvaise casse est refusé'
);

select throws_ok(
  $$ insert into public.profiles (user_id, pseudo, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris') $$,
  '42501', null,
  'un utilisateur ne peut pas fournir de pseudo à la création, même valide (action serveur seulement)'
);

select throws_ok(
  $$ insert into public.profiles (user_id, timezone, account_type)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris', 'creator') $$,
  '42501', null,
  'un utilisateur ne peut pas choisir son type de compte'
);

select lives_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris') $$,
  'un utilisateur crée son propre profil, avec son premier fuseau et sans pseudo'
);

-- A enregistre ensuite son appareil, vérifié par l'action serveur : modifier
-- son profil l'exige (N3, voir 016_active_device_session).
reset role;
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}',
  true
);

select throws_ok(
  $$ update public.profiles set pseudo = 'alice' $$,
  '42501', null,
  'un utilisateur ne peut pas choisir ni changer son pseudo directement (action serveur seulement)'
);

-- -----------------------------------------------------------------------------
-- Isolation entre utilisateurs
-- -----------------------------------------------------------------------------

select results_eq(
  'select user_id from public.profiles',
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'un utilisateur ne lit que son propre profil'
);

update public.profiles set timezone_pending = 'Asia/Tokyo' where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

select throws_ok(
  $$ update public.profiles set timezone = 'Asia/Tokyo' $$,
  '42501', null,
  'timezone n''est pas modifiable directement'
);

select throws_ok(
  $$ update public.profiles set account_type = 'creator' $$,
  '42501', null,
  'account_type n''est pas modifiable par l''utilisateur'
);

select throws_ok(
  $$ update public.profiles set timezone_effective_at = now() $$,
  '42501', null,
  'timezone_effective_at n''est pas modifiable par l''utilisateur'
);

select throws_ok(
  $$ update public.profiles set timezone_requested_at = now() - interval '1 day' $$,
  '42501', null,
  'timezone_requested_at n''est pas modifiable par l''utilisateur (contournement de la limite horaire)'
);

select throws_ok(
  $$ update public.profiles set key_bootstrap_opened_at = now() $$,
  '42501', null,
  'key_bootstrap_opened_at n''est pas modifiable par l''utilisateur (réouverture de l''amorçage)'
);

select throws_ok(
  $$ update public.profiles set key_bootstrap_session_id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1' $$,
  '42501', null,
  'key_bootstrap_session_id n''est pas modifiable par l''utilisateur (amorçage réservé)'
);

-- -----------------------------------------------------------------------------
-- Changement de fuseau : effectif après 24 h
-- -----------------------------------------------------------------------------

update public.profiles set timezone_pending = 'Pacific/Kiritimati';

reset role;

select results_eq(
  $$ select pseudo::text, timezone_pending::text from public.profiles
     where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  $$ values ('bea', null::text) $$,
  'la modification du profil d''un autre est sans effet (RLS)'
);

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Europe/Paris', 'Pacific/Kiritimati', now() + interval '24 hours') $$,
  'une demande de changement de fuseau prend effet 24 h plus tard (heure du serveur)'
);

select is(
  (select private.effective_timezone(timezone, timezone_pending, timezone_effective_at)
   from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'Europe/Paris',
  'pendant le délai, l''ancien fuseau reste effectif'
);

select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_requested'
     and actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
     and target_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  1::bigint,
  'la demande de changement de fuseau est journalisée'
);

-- Simulation du passage du temps : la demande est ramenée 24 h et 1 s dans le
-- passé (échéance et date de demande, liées par CHECK), trigger désactivé le
-- temps de l'écriture (transaction annulée à la fin).
alter table public.profiles disable trigger apply_timezone_rules;
update public.profiles
set timezone_effective_at = now() - interval '1 second',
    timezone_requested_at = now() - interval '24 hours 1 second'
where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
alter table public.profiles enable trigger apply_timezone_rules;

select is(
  (select private.effective_timezone(timezone, timezone_pending, timezone_effective_at)
   from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'Pacific/Kiritimati',
  'après le délai, le nouveau fuseau est effectif'
);

-- Toute modification suffit ; ici, la même valeur redemandée.
set local role authenticated;
update public.profiles set timezone_pending = 'Pacific/Kiritimati';
reset role;

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Pacific/Kiritimati', null::text, null::timestamptz) $$,
  'à la modification suivante, le changement échu est intégré à timezone'
);

-- Une nouvelle demande, puis son annulation.
set local role authenticated;
update public.profiles set timezone_pending = 'Etc/GMT+12';
update public.profiles set timezone_pending = null;
reset role;

select results_eq(
  $$ select timezone::text, timezone_pending::text
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Pacific/Kiritimati', null::text) $$,
  'une demande annulée laisse le fuseau en vigueur'
);

select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_cancelled' and target_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  1::bigint,
  'l''annulation est journalisée'
);

-- -----------------------------------------------------------------------------
-- Visiteur anonyme
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok(
  'select * from public.profiles',
  '42501', null,
  'anon n''a aucun accès aux profils'
);
reset role;

-- À la création, la fenêtre d'amorçage est ancrée sur la confirmation de
-- l'email du compte, et non sur la création du profil, même si le
-- propriétaire de la base fournit d'autres valeurs.
insert into auth.users (id, email, created_at, email_confirmed_at) values
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test', now() - interval '3 hours', now() - interval '2 hours');
insert into public.profiles (user_id, timezone, key_bootstrap_opened_at, key_bootstrap_session_id)
values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Europe/Paris', now(), 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select results_eq(
  $$ select key_bootstrap_opened_at, key_bootstrap_session_id from public.profiles
     where user_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' $$,
  $$ values (now() - interval '2 hours', null::uuid) $$,
  'la fenêtre d''amorçage s''ouvre à la confirmation de l''email, sans session réservée'
);

select * from finish();

rollback;
