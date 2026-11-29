-- =============================================================================
-- Tests de la reprise d'une inscription abandonnée (pgTAP), étape 3c-2,
-- migration 20261129214500 : public.reset_abandoned_signup conserve
-- l'appareil (et donc la session) de la session qui a prouvé l'email.
--
-- Pourquoi : toute connexion enregistre son appareil, y compris par lien
-- magique ; révoquer cet appareil supprimerait la session, et la personne
-- qui vient de prouver l'email ne pourrait plus publier ses nouvelles clés.
--
-- Parcours simulé : le compte R publie un premier jeu depuis l'appareil 1
-- (connexion par mot de passe), ne vérifie jamais d'appareil, laisse passer
-- la fenêtre d'amorçage ; il se reconnecte par lien magique (session 2, avec
-- son appareil 2) ; une session 3 sans appareil traîne. Après la
-- réinitialisation depuis la session 2 :
--   - l'appareil 2 et la session 2 subsistent, l'appareil n'est pas vérifié ;
--   - l'appareil 1 est révoqué (journalisé), les sessions 1 et 3 supprimées ;
--   - clés et sauvegarde supprimées ;
--   - la session 2 publie un nouveau jeu et en dépose la sauvegarde ;
--   - une réinitialisation depuis une session qui n'a pas prouvé l'email
--     reste refusée, et ne touche à aucun appareil ;
--   - une session ouverte par mot de passe APRÈS la reprise ne peut pas
--     publier de jeu (fenêtre réservée à la session de preuve).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(12);

-- -----------------------------------------------------------------------------
-- Arrange
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('12121212-1212-4121-8121-121212121212', 'r@example.test');
insert into public.profiles (user_id, timezone) values
  ('12121212-1212-4121-8121-121212121212', 'Europe/Paris');

-- Session et appareil n° p_n du compte R.
create function pg_temp.sid(p_n integer) returns uuid language sql immutable as $$
  select ('10000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
create function pg_temp.did(p_n integer) returns uuid language sql immutable as $$
  select ('1d000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
grant execute on function pg_temp.sid(integer), pg_temp.did(integer) to authenticated, service_role;

-- Enregistre l'appareil n° p_n (session de même numéro), comme l'action
-- serveur de connexion.
create function pg_temp.add_device(p_n integer)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.sid(p_n), '12121212-1212-4121-8121-121212121212');
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.sid(p_n))::text, true);
  insert into public.devices (id, user_id, name, platform, session_id)
  values (pg_temp.did(p_n), '12121212-1212-4121-8121-121212121212', 'Appareil ' || p_n, 'web', pg_temp.sid(p_n));
  perform set_config('request.jwt.claims', '', true);
end;
$$;

-- JWT de R sur sa session n° p_n.
create function pg_temp.as_user(p_n integer)
returns void
language sql
as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '12121212-1212-4121-8121-121212121212', 'role', 'authenticated',
                      'session_id', pg_temp.sid(p_n))::text, true);
$$;
grant execute on function pg_temp.as_user(integer) to authenticated;

-- Publie un jeu de clés (octets dérivés de p_byte), puis sa sauvegarde.
create function pg_temp.publish_keys_and_backup(p_byte text)
returns void
language sql
as $$
  insert into public.user_keys (user_id, enc_public_key, sign_public_key)
  values ('12121212-1212-4121-8121-121212121212',
          decode(repeat(p_byte || '1', 32), 'hex'), decode(repeat(p_byte || '2', 32), 'hex'));
  insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
  select id, decode('01' || repeat(p_byte || p_byte, 168), 'hex'),
         '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'
  from public.user_keys where superseded_at is null;
$$;
grant execute on function pg_temp.publish_keys_and_backup(text) to authenticated;

-- Authentification enregistrée par GoTrue pour une session (auth.mfa_amr_claims).
create function pg_temp.amr(p_session_id uuid, p_method text)
returns void
language sql
as $$
  insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
  values (gen_random_uuid(), p_session_id, p_method, now(), now());
$$;

-- Appareil 1 (mot de passe) : premier jeu publié, jamais vérifié.
select pg_temp.add_device(1);
select pg_temp.amr(pg_temp.sid(1), 'password');
set local role authenticated;
select pg_temp.as_user(1);
select pg_temp.publish_keys_and_backup('a');
reset role;
select set_config('request.jwt.claims', '', true);

-- Fenêtre d'amorçage échue.
update public.profiles set key_bootstrap_opened_at = now() - interval '2 hours'
where user_id = '12121212-1212-4121-8121-121212121212';

-- Session 2 par lien magique, avec son appareil ; session 3 sans appareil.
select pg_temp.add_device(2);
select pg_temp.amr(pg_temp.sid(2), 'magiclink');
insert into auth.sessions (id, user_id) values (pg_temp.sid(3), '12121212-1212-4121-8121-121212121212');

-- -----------------------------------------------------------------------------
-- Refus : la session 1 n'a pas prouvé l'email ; rien ne change
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok(
  $$ select public.reset_abandoned_signup('12121212-1212-4121-8121-121212121212', pg_temp.sid(1)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée depuis la session ouverte par mot de passe'
);
reset role;
select is(
  (select count(*) from public.devices
   where user_id = '12121212-1212-4121-8121-121212121212' and revoked_at is null),
  2::bigint,
  'un refus ne révoque aucun appareil'
);

-- -----------------------------------------------------------------------------
-- Réinitialisation depuis la session de preuve (lien magique)
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.reset_abandoned_signup('12121212-1212-4121-8121-121212121212', pg_temp.sid(2)) $$,
  'réinitialisation acceptée depuis la session ouverte par lien magique, qui a un appareil'
);
reset role;

select results_eq(
  $$ select id, revoked_at is null, verified_at is null, session_id from public.devices
     where user_id = '12121212-1212-4121-8121-121212121212' and revoked_at is null $$,
  $$ values (pg_temp.did(2), true, true, pg_temp.sid(2)) $$,
  'seul l''appareil de la session de preuve reste actif, toujours non vérifié, lié à sa session'
);
select results_eq(
  $$ select id from auth.sessions where user_id = '12121212-1212-4121-8121-121212121212' $$,
  $$ values (pg_temp.sid(2)) $$,
  'la session de preuve subsiste ; celle de l''appareil 1 et la session sans appareil sont supprimées'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'device_revoked' and target_id in (pg_temp.did(1), pg_temp.did(2))),
  1::bigint,
  'seule la révocation de l''appareil 1 est journalisée'
);
select results_eq(
  $$ select (select count(*) from public.user_keys where user_id = '12121212-1212-4121-8121-121212121212'),
            (select key_bootstrap_session_id from public.profiles
             where user_id = '12121212-1212-4121-8121-121212121212') $$,
  $$ values (0::bigint, pg_temp.sid(2)) $$,
  'clés supprimées ; amorçage rouvert et réservé à la session de preuve'
);

-- -----------------------------------------------------------------------------
-- Une session ouverte par mot de passe après la reprise ne profite pas de la
-- fenêtre rouverte (la vérification d'un appareil sans clé publiée est
-- refusée par l'action serveur, `no_keys`, testée en unitaire)
-- -----------------------------------------------------------------------------

select pg_temp.add_device(4);
select pg_temp.amr(pg_temp.sid(4), 'password');
set local role authenticated;
select pg_temp.as_user(4);
select throws_ok($$ select pg_temp.publish_keys_and_backup('c') $$, '42501', null,
  'une session ouverte par mot de passe après la reprise ne peut pas publier de jeu');
reset role;
select set_config('request.jwt.claims', '', true);
select is(
  (select count(*) from public.user_keys where user_id = '12121212-1212-4121-8121-121212121212'),
  0::bigint,
  'aucune clé publiée par cette session'
);
-- L'appareil 4 et sa session sont retirés pour la suite du scénario.
update public.devices set revoked_at = now() where id = pg_temp.did(4);

-- -----------------------------------------------------------------------------
-- La session de preuve publie un nouveau jeu, puis prouve son appareil
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user(2);
select lives_ok($$ select pg_temp.publish_keys_and_backup('b') $$,
  'la session de preuve publie un nouveau jeu et en dépose la sauvegarde, sans réenregistrer d''appareil');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select lives_ok(
  $$ select public.mark_device_verified('12121212-1212-4121-8121-121212121212', pg_temp.sid(2)) $$,
  'l''appareil conservé peut ensuite être marqué vérifié (après le défi signé)'
);
select throws_ok(
  $$ select public.reset_abandoned_signup('12121212-1212-4121-8121-121212121212', pg_temp.sid(2)) $$,
  '42501', 'réinitialisation refusée',
  'une fois un appareil vérifié, plus aucune réinitialisation'
);
reset role;

select * from finish();
rollback;
