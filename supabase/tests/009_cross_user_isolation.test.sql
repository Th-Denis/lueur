-- =============================================================================
-- Tests d'isolation entre utilisateurs authentifiés (pgTAP), protection IDOR :
-- sur chaque table de l'étape 3, un utilisateur ne lit, ne crée, ne modifie
-- ni ne supprime rien chez autrui (CLAUDE.md, règles 4 et 14).
--
-- Chaque table est vérifiée pour les quatre commandes. Pour UPDATE (et pour
-- DELETE quand le droit existe), la RLS filtre silencieusement : on vérifie
-- ensuite, en tant que propriétaire de la base, que la ligne d'autrui est
-- intacte. Un contrôle positif (l'utilisateur voit bien ses propres lignes)
-- empêche un test d'isolation de passer sur une table vide.
--
-- Utilisateurs fictifs : A (aaaa…), l'attaquant, et B (bbbb…), la victime,
-- chacun avec profil, clés, sauvegarde, appareil et session. A agit depuis un
-- appareil actif et vient de s'authentifier (claim amr récent) : chaque refus
-- ci-dessous vient donc de l'isolation entre comptes (RLS, droits), et non de
-- la règle d'appareil actif ou d'authentification récente. Transaction
-- annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(26);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'America/New_York');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- Identifiants fixes (UUID v7 valides) pour viser les lignes de B.
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex')),
  ('0bbbbbbb-0000-7000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('aa', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'),
  ('0bbbbbbb-0000-7000-8000-000000000001', decode('01' || repeat('bb', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}');

select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dadadada-dada-4ada-8ada-dadadadadada', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select set_config('request.jwt.claims', '{"session_id":"b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
-- Les deux appareils sont vérifiés par l'action serveur (N7).
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');

-- Désormais : A, authentifié à l'instant (amr), sur sa session a1.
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
-- public.profiles
-- -----------------------------------------------------------------------------

select results_eq(
  'select user_id from public.profiles',
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'profiles : A ne voit que son profil, même sans filtre'
);
select is_empty(
  $$ select 1 from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  'profiles : A ne lit pas le profil de B, même en le visant par son identifiant'
);
select throws_ok(
  $$ insert into public.profiles (user_id, pseudo, timezone)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'usurpateur', 'Europe/Paris') $$,
  '42501', null,
  'profiles : A ne crée pas de profil au nom de B'
);
-- Le pseudo n'est modifiable par aucun client (action serveur) : seul le
-- fuseau demandé est visé ici.
update public.profiles set timezone_pending = 'Asia/Tokyo'
where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
-- Sans WHERE, seule la politique UPDATE filtre (la politique SELECT n'est
-- appliquée que si la commande lit des colonnes) : ce second essai la vise
-- seule. Il modifie aussi la ligne de A, ce qui est permis.
update public.profiles set timezone_pending = 'Asia/Tokyo';
select throws_ok(
  $$ delete from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  '42501', null,
  'profiles : A ne supprime pas le profil de B'
);
select throws_ok(
  $$ delete from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  '42501', null,
  'profiles : A ne supprime pas non plus son propre profil (suppression du compte par Supabase Auth seulement)'
);

-- -----------------------------------------------------------------------------
-- public.user_keys
-- -----------------------------------------------------------------------------

select results_eq(
  'select id from public.user_keys',
  $$ values ('0aaaaaaa-0000-7000-8000-000000000001'::uuid) $$,
  'user_keys : A ne voit que son jeu de clés'
);
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null,
  'user_keys : A ne publie pas de clés au nom de B'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now() where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_keys : A ne retire pas le jeu de clés de B'
);
select throws_ok(
  $$ delete from public.user_keys where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_keys : A ne supprime pas les clés de B'
);

-- -----------------------------------------------------------------------------
-- public.user_key_backups
-- -----------------------------------------------------------------------------

select results_eq(
  'select user_key_id from public.user_key_backups',
  $$ values ('0aaaaaaa-0000-7000-8000-000000000001'::uuid) $$,
  'user_key_backups : A ne voit que sa sauvegarde'
);
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     values ('0bbbbbbb-0000-7000-8000-000000000001', decode('01' || repeat('cc', 168), 'hex'),
             '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"cccccccccccccccccccccccccccccccc"}') $$,
  '42501', null,
  'user_key_backups : A ne dépose pas de sauvegarde pour le jeu de clés de B'
);
select throws_ok(
  $$ update public.user_key_backups set encrypted_private_key_backup = decode('01' || repeat('cc', 168), 'hex')
     where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_key_backups : A n''écrase pas la sauvegarde de B'
);
select throws_ok(
  $$ delete from public.user_key_backups where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_key_backups : A ne supprime pas la sauvegarde de B'
);

-- -----------------------------------------------------------------------------
-- public.devices
-- -----------------------------------------------------------------------------

select results_eq(
  'select id from public.devices',
  $$ values ('dadadada-dada-4ada-8ada-dadadadadada'::uuid) $$,
  'devices : A ne voit que ses appareils'
);
select throws_ok(
  $$ insert into public.devices (user_id, name, platform)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Intrus', 'web') $$,
  '42501', null,
  'devices : A n''ajoute pas d''appareil au compte de B'
);
-- Renommage et révocation à distance de l'appareil de B (A est pourtant
-- authentifié récemment : seule la RLS le protège).
update public.devices set name = 'Piraté' where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb';
update public.devices set revoked_at = now() where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb';
-- Détachement de session : refusé par les droits, quelle que soit la ligne.
select throws_ok(
  $$ update public.devices set session_id = null where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  '42501', null,
  'devices : A ne détache pas la session de l''appareil de B (aucun droit sur session_id)'
);
-- Sans WHERE : vise la seule politique UPDATE (voir profiles ci-dessus).
update public.devices set name = 'Piraté';
select throws_ok(
  $$ delete from public.devices where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  '42501', null,
  'devices : A ne supprime pas l''appareil de B'
);
-- Un appareil ne peut pas être transféré vers un autre compte.
select throws_ok(
  $$ update public.devices set user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
     where id = 'dadadada-dada-4ada-8ada-dadadadadada' $$,
  '42501', null,
  'devices : A ne transfère pas son appareil au compte de B'
);

reset role;

-- -----------------------------------------------------------------------------
-- Assert : les lignes de B sont intactes (lecture en propriétaire de la base)
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select pseudo::text, timezone::text, timezone_pending::text
     from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  $$ values ('bea', 'America/New_York', null::text) $$,
  'profiles : la modification du profil de B par A est sans effet (pseudo et fuseau)'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_requested' and target_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  0::bigint,
  'profiles : aucune demande de changement de fuseau n''a été journalisée pour B'
);
select results_eq(
  $$ select superseded_at from public.user_keys where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  $$ values (null::timestamptz) $$,
  'user_keys : le jeu de clés de B reste actif'
);
select is(
  (select encrypted_private_key_backup from public.user_key_backups
   where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001'),
  decode('01' || repeat('bb', 168), 'hex'),
  'user_key_backups : la sauvegarde de B est intacte'
);
select results_eq(
  $$ select name, session_id, revoked_at from public.devices where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  $$ values ('Ordinateur de B', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'::uuid, null::timestamptz) $$,
  'devices : l''appareil de B n''est ni renommé, ni détaché, ni révoqué par A'
);
select is(
  (select count(*) from auth.sessions where id = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'),
  1::bigint,
  'devices : la session de B n''est pas supprimée par une tentative de révocation de A'
);
select is(
  (select count(*) from audit.audit_log where action = 'device_revoked'),
  0::bigint,
  'devices : aucune révocation n''est journalisée'
);
select results_eq(
  $$ select user_id from public.devices where id = 'dadadada-dada-4ada-8ada-dadadadadada' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'devices : l''appareil de A appartient toujours à A'
);

select * from finish();

rollback;
