-- =============================================================================
-- Tests de la remise de la sauvegarde, de l'amorçage borné et de la
-- réinitialisation d'une inscription abandonnée (pgTAP), décisions du
-- 2026-11-29 :
--   - public.deliver_key_backup(p_user_id, p_session_id) : service_role
--     seulement ; appareil résolu par la session (du compte, non révoqué) ;
--     même erreur (P0002) pour une session inconnue, d'un autre compte ou un
--     appareil révoqué ou détaché ; 5 remises par 24 h et par compte ;
--     journal key_backup_delivered ;
--   - amorçage : seul l'appareil publieur du premier jeu en dépose la
--     sauvegarde ; pas de publication plus d'1 h après l'enregistrement de
--     l'appareil ; un appareil vérifié puis révoqué ne rouvre pas l'amorçage ;
--     published_by_device_id imposé et immuable ;
--   - fenêtre d'amorçage du compte (profiles.key_bootstrap_opened_at), ancrée
--     sur auth.users.email_confirmed_at : un profil créé tard ou un appareil
--     neuf sur un compte ancien sans clés ne la rouvre pas ;
--   - public.reset_abandoned_signup(p_user_id, p_session_id) : preuve par
--     email récente exigée (auth.mfa_amr_claims, otp ou magiclink, moins de
--     10 min), fenêtre échue, refusée si le compte a eu un appareil vérifié
--     (même révoqué) ; sinon clés et sauvegarde supprimées, appareils
--     révoqués, autres sessions sans appareil supprimées, fenêtre rouverte et
--     réservée à la session de preuve (key_bootstrap_session_id), journal
--     signup_reset ;
--   - N2 : verrou commun du compte pris avant tout contrôle (garde-fou sur
--     les définitions) ;
--   - N1 : la branche de vérification du trigger des appareils refuse toute
--     autre colonne modifiée, et un client ne peut pas s'en servir.
--
-- Comptes fictifs : A (aaaa…) inscrit, appareil vérifié ; B (bbbb…) en cours
-- d'inscription ; C (cccc…) dont l'appareil a plus d'une heure ; E (eeee…) qui
-- a eu un appareil vérifié, révoqué depuis ; F (compte créé il y a 2 h, sans
-- clés) et G (email confirmé il y a plus d'une heure, profil créé maintenant),
-- créés plus bas pour la fenêtre du compte. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(42);

-- -----------------------------------------------------------------------------
-- Arrange
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Europe/Paris'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris');

-- Session et appareil n° p_n d'un compte : identifiants dérivés du préfixe p_p.
create function pg_temp.sid(p_p text, p_n integer) returns uuid language sql immutable as $$
  select (p_p || '0000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
create function pg_temp.did(p_p text, p_n integer) returns uuid language sql immutable as $$
  select (p_p || 'd000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
grant execute on function pg_temp.sid(text, integer), pg_temp.did(text, integer) to authenticated, service_role;

-- Enregistre l'appareil n° p_n du compte (session de même numéro).
create function pg_temp.add_device(p_p text, p_n integer, p_user_id uuid)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.sid(p_p, p_n), p_user_id);
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.sid(p_p, p_n))::text, true);
  insert into public.devices (id, user_id, name, platform, session_id)
  values (pg_temp.did(p_p, p_n), p_user_id, 'Appareil ' || p_n, 'web', pg_temp.sid(p_p, p_n));
  perform set_config('request.jwt.claims', '', true);
end;
$$;

-- JWT de l'utilisateur sur sa session n° p_n.
create function pg_temp.as_user(p_p text, p_n integer, p_user_id uuid)
returns void
language sql
as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_user_id, 'role', 'authenticated', 'session_id', pg_temp.sid(p_p, p_n))::text, true);
$$;
grant execute on function pg_temp.as_user(text, integer, uuid) to authenticated;

-- Publie le premier jeu de clés (octets dérivés de p_byte) en tant que l'utilisateur.
create function pg_temp.publish_keys(p_user_id uuid, p_byte text)
returns void
language sql
as $$
  insert into public.user_keys (user_id, enc_public_key, sign_public_key)
  values (p_user_id, decode(repeat(p_byte || '1', 32), 'hex'), decode(repeat(p_byte || '2', 32), 'hex'));
$$;
grant execute on function pg_temp.publish_keys(uuid, text) to authenticated;

-- Dépose la sauvegarde du jeu actif de l'utilisateur.
create function pg_temp.store_backup(p_byte text)
returns void
language sql
as $$
  insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
  select id, decode('01' || repeat(p_byte || p_byte, 168), 'hex'),
         '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'
  from public.user_keys where superseded_at is null;
$$;
grant execute on function pg_temp.store_backup(text) to authenticated;

-- A : inscription complète depuis l'appareil 1 (amorçage), vérifié ensuite ;
-- appareil 2 neuf (non vérifié), 3 révoqué, 4 détaché.
select pg_temp.add_device('a', n, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') from generate_series(1, 4) as n;
set local role authenticated;
select pg_temp.as_user('a', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select pg_temp.publish_keys('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a');
select pg_temp.store_backup('a');
reset role;
select set_config('request.jwt.claims', '', true);
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 1));
update public.devices set revoked_at = now() where id = pg_temp.did('a', 3);
delete from auth.sessions where id = pg_temp.sid('a', 4);

-- B : deux appareils non vérifiés pendant l'inscription.
select pg_temp.add_device('b', n, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') from generate_series(1, 2) as n;

-- C : un appareil enregistré il y a 1 h et 1 s (trigger désactivé pour
-- l'arrange : il impose created_at = now()).
insert into auth.sessions (id, user_id) values (pg_temp.sid('c', 1), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
alter table public.devices disable trigger apply_rules;
insert into public.devices (id, user_id, name, platform, session_id, created_at, last_seen_at) values
  (pg_temp.did('c', 1), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Ancien', 'web', pg_temp.sid('c', 1),
   now() - interval '1 hour 1 second', now() - interval '1 hour 1 second');
alter table public.devices enable trigger apply_rules;

-- E : un appareil vérifié puis révoqué (sans clés : cas défensif), et un neuf.
select pg_temp.add_device('e', n, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') from generate_series(1, 2) as n;
select public.mark_device_verified('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 1));
update public.devices set revoked_at = now() where id = pg_temp.did('e', 1);

-- -----------------------------------------------------------------------------
-- deliver_key_backup : droits et refus
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'deliver_key_backup', array['uuid', 'uuid'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur deliver_key_backup');
select function_privs_are('public', 'deliver_key_backup', array['uuid', 'uuid'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur deliver_key_backup');
select function_privs_are('public', 'deliver_key_backup', array['uuid', 'uuid'], 'service_role', array['EXECUTE'],
  'service_role (action serveur) a EXECUTE sur deliver_key_backup');

set local role authenticated;
select pg_temp.as_user('a', 2, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select throws_ok(
  $$ select * from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2)) $$,
  '42501', null,
  'un appareil neuf ne peut pas se faire remettre la sauvegarde lui-même (action serveur seulement)'
);
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok(
  $$ select * from public.deliver_key_backup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('a', 2)) $$,
  'P0002', 'appareil introuvable',
  'remise refusée pour la session d''un autre compte'
);
select throws_ok(
  $$ select * from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '99999999-9999-4999-8999-999999999999') $$,
  'P0002', 'appareil introuvable',
  'remise refusée pour une session inconnue, avec la même erreur'
);
select throws_ok(
  $$ select * from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 3)) $$,
  'P0002', 'appareil introuvable',
  'remise refusée à un appareil révoqué (sa session a été supprimée : introuvable)'
);
select throws_ok(
  $$ select * from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 4)) $$,
  'P0002', 'appareil introuvable',
  'remise refusée à un appareil détaché (session supprimée : introuvable)'
);
select throws_ok(
  $$ select * from public.deliver_key_backup('cccccccc-cccc-4ccc-8ccc-cccccccccccc', pg_temp.sid('c', 1)) $$,
  'P0002', 'sauvegarde introuvable',
  'remise refusée à un compte sans sauvegarde'
);

-- -----------------------------------------------------------------------------
-- deliver_key_backup : remise, journal, limite de 5 par 24 h
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select encrypted_private_key_backup from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2)) $$,
  $$ values (decode('01' || repeat('aa', 168), 'hex')) $$,
  'l''appareil neuf (non vérifié) du compte reçoit la sauvegarde du jeu actif'
);
reset role;
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'key_backup_delivered' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.did('a', 2)) $$,
  'la remise est journalisée (compte et appareil, sans contenu)'
);
set local role service_role;
select lives_ok(
  $$ select count(*) from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2));
     select count(*) from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2));
     select count(*) from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2));
     select count(*) from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2)) $$,
  '5 remises dans la journée sont acceptées'
);
select throws_ok(
  $$ select * from public.deliver_key_backup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2)) $$,
  '23514', null,
  'la 6e remise en 24 h est refusée'
);
reset role;

-- -----------------------------------------------------------------------------
-- Amorçage borné
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user('b', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select lives_ok($$ select pg_temp.publish_keys('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b') $$,
  'B publie son premier jeu depuis l''appareil 1 (non vérifié)');
reset role;
select is((select published_by_device_id from public.user_keys where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  pg_temp.did('b', 1),
  'published_by_device_id désigne l''appareil de la session qui a publié');
select throws_ok(
  $$ update public.user_keys set published_by_device_id = null, superseded_at = now()
     where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  '42501', null,
  'published_by_device_id est immuable, même pour le propriétaire de la base'
);
set local role authenticated;
-- Squat : l'appareil 2 (autre session non vérifiée) tente de déposer la sauvegarde.
select pg_temp.as_user('b', 2, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select throws_ok($$ select pg_temp.store_backup('c') $$, '42501', null,
  'un autre appareil non vérifié ne peut pas déposer la sauvegarde du premier jeu (squat)');
select pg_temp.as_user('b', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select lives_ok($$ select pg_temp.store_backup('b') $$,
  'l''appareil publieur dépose la sauvegarde du premier jeu');

-- C : appareil enregistré il y a plus d'une heure.
select pg_temp.as_user('c', 1, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
select throws_ok($$ select pg_temp.publish_keys('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c') $$, '42501', null,
  'plus d''une heure après l''enregistrement de l''appareil, l''amorçage est fermé');

-- E : un appareil vérifié puis révoqué ne rouvre pas l'amorçage.
select pg_temp.as_user('e', 2, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
select is(private.current_session_may_bootstrap_keys(0), false,
  'un appareil vérifié puis révoqué ne rouvre pas l''amorçage');
select throws_ok($$ select pg_temp.publish_keys('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e') $$, '42501', null,
  'compte ayant eu un appareil vérifié : le nouvel appareil non vérifié ne publie pas de premier jeu');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- Fenêtre d'amorçage du compte (N1)
-- -----------------------------------------------------------------------------

-- G : email confirmé il y a 1 h et 1 s, profil créé maintenant : la fenêtre,
-- ancrée sur la confirmation, est déjà échue.
insert into auth.users (id, email, created_at, email_confirmed_at) values
  ('99999999-0000-4000-8000-000000000001', 'g@example.test', now() - interval '2 hours', now() - interval '1 hour 1 second');
insert into public.profiles (user_id, timezone) values ('99999999-0000-4000-8000-000000000001', 'Europe/Paris');
select pg_temp.add_device('9', 1, '99999999-0000-4000-8000-000000000001');
set local role authenticated;
select pg_temp.as_user('9', 1, '99999999-0000-4000-8000-000000000001');
select throws_ok($$ select pg_temp.publish_keys('99999999-0000-4000-8000-000000000001', '9') $$, '42501', null,
  'profil créé plus d''une heure après la confirmation de l''email : publication de clés refusée');
reset role;
select set_config('request.jwt.claims', '', true);

-- F : compte créé il y a 2 h, resté sans clés ; un appareil neuf ne rouvre
-- pas la fenêtre.
insert into auth.users (id, email) values ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f@example.test');
insert into public.profiles (user_id, timezone) values ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'Europe/Paris');
update public.profiles set key_bootstrap_opened_at = now() - interval '2 hours'
where user_id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
select pg_temp.add_device('f', 1, 'ffffffff-ffff-4fff-8fff-ffffffffffff');
set local role authenticated;
select pg_temp.as_user('f', 1, 'ffffffff-ffff-4fff-8fff-ffffffffffff');
select throws_ok($$ select pg_temp.publish_keys('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f') $$, '42501', null,
  'appareil neuf sur un compte dont la fenêtre d''amorçage est échue : publication refusée');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- reset_abandoned_signup : preuve par email, fenêtre échue, jamais vérifié
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'reset_abandoned_signup', array['uuid', 'uuid'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur reset_abandoned_signup');
select function_privs_are('public', 'reset_abandoned_signup', array['uuid', 'uuid'], 'service_role', array['EXECUTE'],
  'service_role (action serveur) a EXECUTE sur reset_abandoned_signup');

-- Authentification enregistrée par GoTrue pour une session (auth.mfa_amr_claims).
create function pg_temp.amr(p_session_id uuid, p_method text, p_ago interval)
returns void
language sql
as $$
  insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
  values (gen_random_uuid(), p_session_id, p_method, now() - p_ago, now() - p_ago)
  on conflict (session_id, authentication_method) do update set updated_at = excluded.updated_at;
$$;

-- B : session 3 (sans appareil), ouverte par lien magique à l'instant ;
-- session 4, autre session sans appareil ; sessions 1 et 2 : ses appareils.
insert into auth.sessions (id, user_id) values
  (pg_temp.sid('b', 3), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  (pg_temp.sid('b', 4), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select pg_temp.amr(pg_temp.sid('b', 3), 'password', interval '0');
-- E : preuve par email récente, mais un appareil a été vérifié.
insert into auth.sessions (id, user_id) values (pg_temp.sid('e', 3), 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
select pg_temp.amr(pg_temp.sid('e', 3), 'magiclink', interval '0');
update public.profiles set key_bootstrap_opened_at = now() - interval '2 hours'
where user_id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

set local role service_role;
select throws_ok($$ select public.reset_abandoned_signup('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 3)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée si le compte a eu un appareil vérifié, même révoqué depuis');
select throws_ok($$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 3)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée sans preuve par email (session ouverte par mot de passe)');
reset role;
select pg_temp.amr(pg_temp.sid('b', 3), 'magiclink', interval '0');
set local role service_role;
select throws_ok($$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 3)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée tant que la fenêtre d''amorçage est ouverte');
reset role;
update public.profiles set key_bootstrap_opened_at = now() - interval '1 hour'
where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
select pg_temp.amr(pg_temp.sid('b', 3), 'magiclink', interval '10 minutes 1 second');
set local role service_role;
select throws_ok($$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 3)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée si la preuve par email date de plus de 10 minutes');
select throws_ok($$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('e', 3)) $$,
  '42501', 'réinitialisation refusée',
  'réinitialisation refusée avec la session (prouvée) d''un autre compte');
reset role;
select pg_temp.amr(pg_temp.sid('b', 3), 'otp', interval '1 minute');

-- Même si un JWT d'utilisateur accompagne l'appel (règles d'utilisateur neutralisées).
set local role service_role;
select set_config('request.jwt.claims',
  json_build_object('sub', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'role', 'service_role')::text, true);
select lives_ok($$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 3)) $$,
  'réinitialisation acceptée : code par email récent, fenêtre échue, aucun appareil vérifié');
select is(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'les claims de la requête sont rétablis après la réinitialisation');
reset role;
select set_config('request.jwt.claims', '', true);

select results_eq(
  $$ select (select count(*) from public.user_keys where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
            (select count(*) from public.user_key_backups as b join public.user_keys as k on k.id = b.user_key_id
             where k.user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
            (select count(*) from public.devices where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' and revoked_at is null) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint) $$,
  'après réinitialisation : ni clés, ni sauvegarde, tous les appareils révoqués'
);
select results_eq(
  $$ select id from auth.sessions where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  $$ values (pg_temp.sid('b', 3)) $$,
  'seule la session qui a prouvé l''email subsiste (sessions des appareils et autres sessions supprimées)'
);
select results_eq(
  $$ select key_bootstrap_opened_at, (select count(*) from audit.audit_log
            where action = 'signup_reset' and target_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
     from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  $$ values (now(), 1::bigint) $$,
  'la fenêtre d''amorçage est rouverte et la réinitialisation journalisée'
);
select is(
  (select key_bootstrap_session_id from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  pg_temp.sid('b', 3),
  'après réinitialisation, l''amorçage est réservé à la session qui a prouvé l''email'
);

-- Une autre session du même compte (mot de passe volé), avec un appareil
-- neuf, ne peut pas profiter de la fenêtre rouverte.
select pg_temp.add_device('b', 5, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
set local role authenticated;
select pg_temp.as_user('b', 5, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select throws_ok($$ select pg_temp.publish_keys('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '7') $$, '42501', null,
  'après réinitialisation, une autre session du compte ne peut pas publier le premier jeu');
reset role;

-- La session de preuve enregistre son appareil, puis publie.
select set_config('request.jwt.claims', json_build_object('session_id', pg_temp.sid('b', 3))::text, true);
insert into public.devices (id, user_id, name, platform, session_id)
values (pg_temp.did('b', 3), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Appareil 3', 'web', pg_temp.sid('b', 3));
set local role authenticated;
select pg_temp.as_user('b', 3, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select lives_ok($$ select pg_temp.publish_keys('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '8') $$,
  'après réinitialisation, la session qui a prouvé l''email publie le premier jeu');
select lives_ok($$ select pg_temp.store_backup('8') $$,
  'et en dépose la sauvegarde');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- N2 : verrou commun du compte (garde-fou sur les définitions)
-- -----------------------------------------------------------------------------

-- Le verrou FOR NO KEY UPDATE sur le profil précède tout autre contrôle.
select ok(
  strpos(pg_get_functiondef('public.mark_device_verified(uuid, uuid)'::regprocedure), 'for no key update') > 0
  and strpos(pg_get_functiondef('public.mark_device_verified(uuid, uuid)'::regprocedure), 'for no key update')
      < strpos(pg_get_functiondef('public.mark_device_verified(uuid, uuid)'::regprocedure), 'from public.devices')
  and strpos(pg_get_functiondef('public.reset_abandoned_signup(uuid, uuid)'::regprocedure), 'for no key update')
      < strpos(pg_get_functiondef('public.reset_abandoned_signup(uuid, uuid)'::regprocedure), 'auth.mfa_amr_claims')
  and strpos(pg_get_functiondef('private.user_keys_set_publisher()'::regprocedure), 'for no key update') > 0
  and strpos(pg_get_functiondef('private.user_keys_set_publisher()'::regprocedure), 'for no key update')
      < strpos(pg_get_functiondef('private.user_keys_set_publisher()'::regprocedure), 'current_session_is_active_device'),
  'N2 : mark_device_verified, reset_abandoned_signup et la publication des clés verrouillent le profil avant tout contrôle'
);

-- -----------------------------------------------------------------------------
-- N1 : branche de vérification du trigger des appareils
-- -----------------------------------------------------------------------------

-- Propriétaire qui pose le paramètre et modifie une autre colonne en même temps.
select set_config('lueur.verifying_device_id', pg_temp.did('a', 2)::text, true);
select throws_ok(
  $$ update public.devices set verified_at = now(), session_id = null where id = pg_temp.did('a', 2) $$,
  '42501', 'la vérification d''un appareil ne se modifie pas',
  'la branche de vérification refuse toute autre colonne modifiée (session_id), même au propriétaire'
);
select set_config('lueur.verifying_device_id', '', true);

-- Client qui pose lui-même le paramètre.
set local role authenticated;
select pg_temp.as_user('a', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select throws_ok(
  $$ select set_config('lueur.verifying_device_id', pg_temp.did('a', 2)::text, true);
     update public.devices set verified_at = now() where id = pg_temp.did('a', 2) $$,
  '42501', null,
  'un client qui pose le paramètre de vérification ne peut pas écrire verified_at'
);
reset role;

select * from finish();

rollback;
