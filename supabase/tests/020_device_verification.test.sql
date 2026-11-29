-- =============================================================================
-- Tests de la vérification des appareils (N7, pgTAP) :
--   - public.mark_device_verified(p_user_id, p_session_id) : réservée à
--     service_role (42501 pour authenticated) ; l'appareil est résolu par la
--     session ; session inconnue, d'un autre compte, appareil révoqué ou
--     détaché : même erreur (P0002) ; argument NULL : 22023 ; heure du
--     serveur ; journal device_verified ; idempotente ;
--   - devices.verified_at : jamais écrite par le client, ni modifiée ni remise
--     à NULL, même par le propriétaire de la base ; ignorée à l'insertion ;
--   - amorçage à l'inscription : depuis un appareil enregistré non vérifié,
--     seuls le PREMIER jeu de clés et sa sauvegarde sont acceptés ; la fenêtre
--     se ferme dès qu'un appareil est vérifié ; course entre deux sessions non
--     vérifiées tranchée par l'unicité du jeu actif ;
--   - après vérification, l'appareil accède aux données sensibles.
--
-- Utilisateurs fictifs : A (aaaa…), qui s'inscrit (sessions a1 et a2), B
-- (bbbb…), qui a déjà un appareil vérifié et un jeu de clés. Transaction
-- annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(27);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  ('b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- Enregistre un appareil lié à sa session (claim session_id de la « requête »).
create function pg_temp.add_device(p_id uuid, p_user_id uuid, p_session_id uuid, p_name text)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('session_id', p_session_id)::text, true);
  insert into public.devices (id, user_id, name, platform, session_id) values (p_id, p_user_id, p_name, 'web', p_session_id);
  perform set_config('request.jwt.claims', '', true);
end;
$$;

-- A : deux appareils non vérifiés (deux navigateurs pendant l'inscription) et
-- un troisième, détaché ensuite.
select pg_temp.add_device('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'Inscription');
select pg_temp.add_device('d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'Second navigateur');
select pg_temp.add_device('d3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'Détaché');
delete from auth.sessions where id = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
-- B : un appareil vérifié, un second non vérifié, et un jeu de clés.
select pg_temp.add_device('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'Ordinateur de B');
select pg_temp.add_device('dcdcdcdc-dcdc-4dcd-8dcd-dcdcdcdcdcdc', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2', 'Nouveau de B');
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0bbbbbbb-0000-7000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex'));

-- Pose le JWT de l'utilisateur sur la session donnée.
create function pg_temp.as_user(p_user_id uuid, p_session_id uuid)
returns void
language sql
as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_user_id, 'role', 'authenticated', 'session_id', p_session_id)::text, true);
$$;
grant execute on function pg_temp.as_user(uuid, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Droits sur mark_device_verified et verified_at
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'mark_device_verified', array['uuid', 'uuid'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur mark_device_verified');
select function_privs_are('public', 'mark_device_verified', array['uuid', 'uuid'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur mark_device_verified');
select function_privs_are('public', 'mark_device_verified', array['uuid', 'uuid'], 'service_role', array['EXECUTE'],
  'service_role (action serveur) a EXECUTE sur mark_device_verified');

set local role authenticated;
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select throws_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  '42501', null,
  'un utilisateur ne peut pas vérifier lui-même son appareil'
);
select throws_ok(
  $$ update public.devices set verified_at = now() where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  '42501', null,
  'un utilisateur ne peut pas écrire verified_at (aucun droit sur la colonne)'
);
reset role;

-- Le propriétaire de la base non plus (trigger), et l'insertion l'ignore.
select throws_ok(
  $$ update public.devices set verified_at = now() where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  '42501', 'la vérification d''un appareil ne se modifie pas',
  'verified_at ne s''écrit pas directement, même pour le propriétaire de la base'
);
insert into auth.sessions (id, user_id) values
  ('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4"}', true);
insert into public.devices (id, user_id, name, platform, session_id, verified_at) values
  ('d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Prévérifié', 'web',
   'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', now());
select set_config('request.jwt.claims', '', true);
select is(
  (select verified_at from public.devices where id = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4'),
  null,
  'un appareil naît non vérifié : verified_at fourni à l''insertion est ignoré, même par le propriétaire'
);
-- Ce quatrième appareil est révoqué (par le propriétaire, sans JWT).
update public.devices set revoked_at = now() where id = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4';

-- -----------------------------------------------------------------------------
-- Refus de mark_device_verified
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok(
  $$ select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  'P0002', 'appareil introuvable',
  'la session d''un autre compte est refusée (l''appareil est résolu par session et compte)'
);
select throws_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '99999999-9999-4999-8999-999999999999') $$,
  'P0002', 'appareil introuvable',
  'une session inconnue est refusée avec la même erreur'
);
select throws_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4') $$,
  'P0002', 'appareil introuvable',
  'un appareil révoqué est introuvable (sa session a été supprimée à la révocation)'
);
select throws_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3') $$,
  'P0002', 'appareil introuvable',
  'un appareil détaché (session supprimée) est introuvable'
);
select throws_ok(
  $$ select public.mark_device_verified(null, 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  '22023', null,
  'un argument NULL est refusé'
);
reset role;

-- -----------------------------------------------------------------------------
-- Amorçage : premier jeu de clés et sa sauvegarde depuis un appareil non vérifié
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select lives_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex')) $$,
  'amorçage : un appareil enregistré non vérifié publie le premier jeu de clés du compte'
);

-- Course : le second navigateur, non vérifié lui aussi, tente un « premier »
-- jeu. Ici les deux transactions se suivent : la politique le voit et refuse.
-- En concurrence réelle, l'index unique du jeu actif fait échouer la seconde
-- (23505) après le COMMIT de la première.
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2');
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null,
  'amorçage : une seconde session non vérifiée ne publie pas un autre jeu une fois le premier publié'
);
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is((select count(*) from public.user_keys), 1::bigint,
  'amorçage : le jeu publié reste lisible par son propriétaire (clés publiques)');
select lives_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select id, decode('01' || repeat('aa', 168), 'hex'),
            '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
     from public.user_keys $$,
  'amorçage : la sauvegarde du premier jeu est acceptée depuis l''appareil non vérifié'
);
select is((select count(*) from public.user_key_backups), 0::bigint,
  'amorçage : la sauvegarde déposée n''est pas relisible tant que l''appareil n''est pas vérifié');
reset role;

-- B a déjà un appareil vérifié et des clés : aucun amorçage depuis son
-- nouvel appareil non vérifié.
set local role authenticated;
select pg_temp.as_user('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2');
select is(private.current_session_may_bootstrap_keys(1), false,
  'pas d''amorçage pour un compte qui a déjà un appareil vérifié');
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     values ('0bbbbbbb-0000-7000-8000-000000000001', decode('01' || repeat('bb', 168), 'hex'),
             '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}') $$,
  '42501', null,
  'un appareil non vérifié d''un compte établi ne dépose pas de sauvegarde'
);
reset role;

-- -----------------------------------------------------------------------------
-- Vérification par l'action serveur, puis accès
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  'l''action serveur marque l''appareil vérifié (après vérification du défi signé)'
);
select lives_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1') $$,
  'mark_device_verified est idempotente'
);
reset role;

select is(
  (select verified_at from public.devices where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1'),
  now(),
  'verified_at prend l''heure du serveur'
);
select results_eq(
  $$ select actor_id, target_id from audit.audit_log
     where action = 'device_verified' and actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1'::uuid) $$,
  'la vérification est journalisée une seule fois (idempotence)'
);
select throws_ok(
  $$ update public.devices set verified_at = null where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  '42501', 'la vérification d''un appareil ne se modifie pas',
  'verified_at ne peut pas être remis à NULL, même par le propriétaire de la base'
);

set local role authenticated;
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is((select count(*) from public.user_key_backups), 1::bigint,
  'après vérification, l''appareil lit la sauvegarde');
-- La fenêtre d'amorçage est close : le second navigateur, non vérifié, ne lit
-- rien et ne publie rien.
select pg_temp.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2');
select is(private.current_session_may_bootstrap_keys(0), false,
  'après la vérification d''un appareil, l''amorçage est fermé pour tout le compte');
select results_eq(
  $$ select (select count(*) from public.user_key_backups), (select count(*) from public.devices) $$,
  $$ values (0::bigint, 1::bigint) $$,
  'un appareil non vérifié ne lit ni la sauvegarde ni les autres appareils (seulement sa propre ligne)'
);
reset role;

select * from finish();

rollback;
