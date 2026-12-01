-- =============================================================================
-- Tests de la preuve par email dans la récupération (pgTAP), étape 8b-2,
-- ADR 0024, migration 20261206090000_recovery_email_proof :
--   - private.session_has_recent_email_proof(p_user_id, p_session_id) :
--     vraie pour une session du compte authentifiée par otp ou magiclink il
--     y a moins de 10 minutes ; fausse pour le mot de passe, une preuve trop
--     ancienne, la session d'un autre compte ou toute autre méthode GoTrue,
--     même récente (recovery, email/signup, invite, email_change,
--     token_refresh) ; aucun EXECUTE ;
--   - D1 : public.reset_abandoned_signup permise PENDANT la fenêtre
--     d'amorçage, avec la preuve par email ; refusée sans preuve, avec une
--     preuve de plus de 10 minutes, ou si un appareil a été vérifié ; une
--     reprise dont la session de preuve a été fermée peut être recommencée
--     tout de suite ; la fermeture d'une session détache son appareil
--     (ON DELETE SET NULL, non révoqué) ;
--   - D2 : trigger des appareils. Session par mot de passe : 11e nouvel
--     appareil en 24 h refusé, 21e actif refusé (inchangé). Session prouvée
--     par email : au-delà de 10 en 24 h, 21e à 25e actifs permis, 26e refusé ;
--     ses appareils comptent pour les sessions par mot de passe. Preuve trop
--     ancienne ou méthode non email (totp) : limites normales. La session
--     prouvée d'un autre compte ne sert pas (B1) ;
--   - la preuve d'une session ne profite pas à une AUTRE session du même
--     compte : 10 appareils créés en 24 h par des sessions prouvées, puis une
--     session par mot de passe → limite des 24 h (et non le plafond d'actifs) ;
--   - reprise refusée après un appareil vérifié puis révoqué, fenêtre ouverte ;
--   - garde-fou : le trigger verrouille le profil avant d'évaluer la preuve
--     et de compter.
--
-- Comptes fictifs : R (aaaa…) reprise pendant la fenêtre ; V (bbbb…) appareil
-- vérifié ; P (cccc…) sessions par mot de passe ; M (dddd…) sessions par lien
-- magique ; O (eeee…) preuves trop anciennes ou non email ; F (ffff…) preuve
-- sur d'autres sessions du même compte. Sessions et
-- appareils numérotés par compte (préfixe a, b, c, d, e).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(43);

-- -----------------------------------------------------------------------------
-- Arrange
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'r@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'v@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'p@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'm@example.test'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'o@example.test'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Europe/Paris'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Europe/Paris'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'Europe/Paris');

-- Fenêtre d'amorçage OUVERTE pour R et V (ouverte il y a 5 minutes).
update public.profiles set key_bootstrap_opened_at = now() - interval '5 minutes'
where user_id in ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- Session et appareil n° p_n d'un compte : identifiants dérivés du préfixe p_p.
create function pg_temp.sid(p_p text, p_n integer) returns uuid language sql immutable as $$
  select (p_p || '0000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
create function pg_temp.did(p_p text, p_n integer) returns uuid language sql immutable as $$
  select (p_p || 'd000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
grant execute on function pg_temp.sid(text, integer), pg_temp.did(text, integer) to authenticated, service_role;

-- Ouvre la session n° p_n du compte, authentifiée par p_method il y a p_ago
-- (ligne de auth.mfa_amr_claims, comme GoTrue).
create function pg_temp.open_session(p_p text, p_n integer, p_user_id uuid, p_method text, p_ago interval)
returns void
language sql
as $$
  insert into auth.sessions (id, user_id) values (pg_temp.sid(p_p, p_n), p_user_id);
  insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
  values (gen_random_uuid(), pg_temp.sid(p_p, p_n), p_method, now() - p_ago, now() - p_ago);
$$;

-- Enregistre l'appareil n° p_n sur la session de même numéro, comme l'action
-- serveur de connexion (claim session_id de la requête), via le trigger.
create function pg_temp.register(p_p text, p_n integer, p_user_id uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.sid(p_p, p_n))::text, true);
  insert into public.devices (id, user_id, name, platform, session_id)
  values (pg_temp.did(p_p, p_n), p_user_id, 'Appareil ' || p_n, 'web', pg_temp.sid(p_p, p_n));
  perform set_config('request.jwt.claims', '', true);
end;
$$;

-- Ajoute directement (trigger désactivé, propriétaire de la base) l'appareil
-- actif n° p_n, créé il y a 2 jours : remplit le plafond d'actifs sans
-- toucher la limite des 24 h.
create function pg_temp.add_old_device(p_p text, p_n integer, p_user_id uuid)
returns void
language sql
as $$
  insert into public.devices (id, user_id, name, platform, session_id, created_at, last_seen_at)
  values (pg_temp.did(p_p, p_n), p_user_id, 'Ancien ' || p_n, 'web', pg_temp.sid(p_p, p_n),
          now() - interval '2 days', now() - interval '2 days');
$$;

-- Appareils actifs (non révoqués, liés à une session) d'un compte.
create function pg_temp.active_devices(p_user_id uuid) returns bigint language sql stable as $$
  select count(*) from public.devices
  where user_id = p_user_id and revoked_at is null and session_id is not null;
$$;

-- -----------------------------------------------------------------------------
-- D1 : reprise pendant la fenêtre d'amorçage ouverte
-- -----------------------------------------------------------------------------

-- R : session 1 par mot de passe (le « tiers ») qui a publié un jeu de clés
-- dans l'heure ; session 2 par lien magique il y a 1 min (le titulaire),
-- avec son appareil ; session 3 par lien magique il y a 10 min et 1 s.
select pg_temp.open_session('a', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'password', interval '0');
select pg_temp.register('a', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated',
                    'session_id', pg_temp.sid('a', 1))::text, true);
insert into public.user_keys (user_id, enc_public_key, sign_public_key)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('71', 32), 'hex'), decode(repeat('72', 32), 'hex'));
reset role;
select set_config('request.jwt.claims', '', true);
select pg_temp.open_session('a', 2, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'magiclink', interval '1 minute');
select pg_temp.register('a', 2, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select pg_temp.open_session('a', 3, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'magiclink', interval '10 minutes 1 second');

set local role service_role;
select throws_ok(
  $$ select public.reset_abandoned_signup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 1)) $$,
  '42501', 'réinitialisation refusée',
  'fenêtre ouverte : reprise refusée sans preuve par email (session par mot de passe)'
);
select throws_ok(
  $$ select public.reset_abandoned_signup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 3)) $$,
  '42501', 'réinitialisation refusée',
  'fenêtre ouverte : reprise refusée avec une preuve par email de plus de 10 minutes'
);
reset role;
select results_eq(
  $$ select (select count(*) from public.user_keys where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            pg_temp.active_devices('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  $$ values (1::bigint, 2::bigint) $$,
  'un refus n''efface aucune clé et ne révoque aucun appareil'
);

set local role service_role;
select lives_ok(
  $$ select public.reset_abandoned_signup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 2)) $$,
  'fenêtre encore ouverte : reprise permise avec une preuve par email récente (ADR 0024, D1)'
);
reset role;
select results_eq(
  $$ select (select count(*) from public.user_keys where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            p.key_bootstrap_session_id, p.key_bootstrap_opened_at
     from public.profiles as p where p.user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values (0::bigint, pg_temp.sid('a', 2), now()) $$,
  'le jeu publié par le tiers est effacé ; fenêtre rouverte maintenant, réservée à la session de preuve'
);
select results_eq(
  $$ select id from public.devices
     where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and revoked_at is null $$,
  $$ values (pg_temp.did('a', 2)) $$,
  'seul l''appareil de la session de preuve reste actif (celui du tiers est révoqué)'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'signup_reset' and target_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  1::bigint,
  'la reprise est journalisée (signup_reset)'
);

-- Le tiers ferme la session de preuve (déconnexion générale) : l'appareil
-- est détaché par la clé étrangère (ON DELETE SET NULL), pas révoqué.
delete from auth.sessions where id = pg_temp.sid('a', 2);
select results_eq(
  $$ select session_id, revoked_at from public.devices where id = pg_temp.did('a', 2) $$,
  $$ values (null::uuid, null::timestamptz) $$,
  'la suppression d''une session détache son appareil (session_id NULL, non révoqué)'
);

-- Le titulaire recommence aussitôt, fenêtre (rouverte) encore ouverte.
select pg_temp.open_session('a', 5, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'otp', interval '0');
set local role service_role;
select lives_ok(
  $$ select public.reset_abandoned_signup('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a', 5)) $$,
  'une reprise dont la session de preuve a été fermée peut être recommencée sans attendre'
);
reset role;
select is(
  (select key_bootstrap_session_id from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  pg_temp.sid('a', 5),
  'la fenêtre est désormais réservée à la nouvelle session de preuve'
);

-- V : appareil vérifié, fenêtre ouverte, preuve par email récente.
select pg_temp.open_session('b', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'password', interval '0');
select pg_temp.register('b', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 1));
select pg_temp.open_session('b', 2, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'magiclink', interval '0');
set local role service_role;
select throws_ok(
  $$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 2)) $$,
  '42501', 'réinitialisation refusée',
  'fenêtre ouverte et preuve récente : reprise refusée si un appareil a été vérifié'
);
reset role;

-- V : l'appareil vérifié est révoqué (tâche serveur, sans JWT). La fenêtre
-- reste ouverte et la preuve récente : la reprise doit rester fermée, car
-- des clés prouvées ont pu chiffrer des photos (ADR 0024, Limites assumées).
update public.devices set revoked_at = now() where id = pg_temp.did('b', 1);
select is(
  (select revoked_at is not null and verified_at is not null from public.devices where id = pg_temp.did('b', 1)),
  true,
  'V : l''appareil vérifié est bien révoqué'
);
set local role service_role;
select throws_ok(
  $$ select public.reset_abandoned_signup('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b', 2)) $$,
  '42501', 'réinitialisation refusée',
  'fenêtre ouverte et preuve récente : reprise toujours refusée après un appareil vérifié puis révoqué'
);
reset role;

-- -----------------------------------------------------------------------------
-- Règle partagée : private.session_has_recent_email_proof
-- -----------------------------------------------------------------------------

select function_privs_are('private', 'session_has_recent_email_proof', array['uuid', 'uuid'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur session_has_recent_email_proof');
select function_privs_are('private', 'session_has_recent_email_proof', array['uuid', 'uuid'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur session_has_recent_email_proof');
select function_privs_are('private', 'session_has_recent_email_proof', array['uuid', 'uuid'], 'service_role', array[]::text[],
  'service_role n''a pas EXECUTE sur session_has_recent_email_proof (règle interne)');

-- Sessions de M (lien magique à l'instant), de P (mot de passe) et de O.
select pg_temp.open_session('d', n, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'magiclink', interval '0')
from generate_series(1, 28) as n;
select pg_temp.open_session('c', n, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'password', interval '0')
from generate_series(1, 22) as n;
select pg_temp.open_session('e', n, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'password', interval '0')
from generate_series(1, 10) as n;
select pg_temp.open_session('e', 11, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'magiclink', interval '10 minutes 1 second');
select pg_temp.open_session('e', 12, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'otp', interval '9 minutes 59 seconds');
select pg_temp.open_session('e', 13, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'totp', interval '0');
-- Méthodes GoTrue exclues de la preuve, authentifiées à l'instant (N2 de la
-- relecture) : sessions 14 à 18 de O.
select pg_temp.open_session('e', 13 + n::integer, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', m, interval '0')
from unnest(array['recovery', 'email/signup', 'invite', 'email_change', 'token_refresh'])
  with ordinality as t(m, n);

select is(private.session_has_recent_email_proof('dddddddd-dddd-4ddd-8ddd-dddddddddddd', pg_temp.sid('d', 1)), true,
  'preuve reconnue : session du compte ouverte par lien magique à l''instant');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('d', 1)), false,
  'la session prouvée d''un autre compte ne vaut pas preuve');
select is(private.session_has_recent_email_proof('cccccccc-cccc-4ccc-8ccc-cccccccccccc', pg_temp.sid('c', 1)), false,
  'une session ouverte par mot de passe ne vaut pas preuve');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 11)), false,
  'un lien magique de plus de 10 minutes ne vaut plus preuve');
-- Seules otp et magiclink valent preuve : une liste élargie par erreur (ou
-- un test « authentication_method <> 'password' ») ferait échouer ces cas.
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 14)), false,
  'une réinitialisation de mot de passe récente (recovery) ne vaut pas preuve');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 15)), false,
  'une confirmation d''inscription récente (email/signup) ne vaut pas preuve');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 16)), false,
  'une invitation récente (invite) ne vaut pas preuve');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 17)), false,
  'un changement d''adresse récent (email_change) ne vaut pas preuve');
select is(private.session_has_recent_email_proof('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e', 18)), false,
  'un renouvellement de jeton récent (token_refresh) ne vaut pas preuve');

-- -----------------------------------------------------------------------------
-- D2 : sessions par mot de passe, limites inchangées
-- -----------------------------------------------------------------------------

select lives_ok($$ select pg_temp.register('c', n, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') from generate_series(1, 10) as n $$,
  'mot de passe : 10 nouveaux appareils en 24 h acceptés');
select throws_ok($$ select pg_temp.register('c', 11, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  '23514', 'trop de nouveaux appareils en 24 heures',
  'mot de passe : le 11e nouvel appareil en 24 h est refusé (inchangé)');

-- Les 10 appareils de P vieillissent de 2 jours, puis 10 anciens s'ajoutent :
-- 20 actifs, aucun créé dans les 24 h.
alter table public.devices disable trigger apply_rules;
alter table public.devices disable trigger set_updated_at;
update public.devices set created_at = now() - interval '2 days', last_seen_at = now() - interval '2 days'
where user_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
select pg_temp.add_old_device('c', n, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') from generate_series(12, 21) as n;
alter table public.devices enable trigger set_updated_at;
alter table public.devices enable trigger apply_rules;
select throws_ok($$ select pg_temp.register('c', 22, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  '23514', 'nombre maximal d''appareils actifs atteint',
  'mot de passe : le 21e appareil actif est refusé (inchangé)');

-- -----------------------------------------------------------------------------
-- D2 : sessions prouvées par email
-- -----------------------------------------------------------------------------

select lives_ok($$ select pg_temp.register('d', n, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') from generate_series(1, 12) as n $$,
  'lien magique : 12 nouveaux appareils en 24 h acceptés (pas de limite des 24 h)');
select is(
  (select count(*) from public.devices
   where user_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' and created_at > now() - interval '24 hours'),
  12::bigint,
  'les 12 appareils ont bien été créés dans les 24 h'
);

-- 8 anciens appareils actifs de plus : 20 actifs.
alter table public.devices disable trigger apply_rules;
select pg_temp.add_old_device('d', n, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') from generate_series(13, 20) as n;
alter table public.devices enable trigger apply_rules;

select lives_ok($$ select pg_temp.register('d', n, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') from generate_series(21, 25) as n $$,
  'lien magique : 21e à 25e appareils actifs acceptés');
select is(pg_temp.active_devices('dddddddd-dddd-4ddd-8ddd-dddddddddddd'), 25::bigint,
  'M a exactement 25 appareils actifs');
select throws_ok($$ select pg_temp.register('d', 26, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') $$,
  '23514', 'nombre maximal d''appareils actifs atteint',
  'lien magique : le 26e appareil actif est refusé');

-- Une session par mot de passe de M voit les appareils des sessions prouvées.
insert into auth.sessions (id, user_id) values (pg_temp.sid('d', 29), 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
values (gen_random_uuid(), pg_temp.sid('d', 29), 'password', now(), now());
select throws_ok($$ select pg_temp.register('d', 29, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd') $$,
  '23514', null,
  'mot de passe : refusé au-delà des limites, appareils des sessions prouvées compris');

-- -----------------------------------------------------------------------------
-- D2 : preuve trop ancienne ou méthode non email → limites normales
-- -----------------------------------------------------------------------------

select lives_ok($$ select pg_temp.register('e', n, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') from generate_series(1, 10) as n $$,
  'O : 10 nouveaux appareils en 24 h par mot de passe');
select throws_ok($$ select pg_temp.register('e', 11, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') $$,
  '23514', 'trop de nouveaux appareils en 24 heures',
  'lien magique de plus de 10 minutes : la limite des 24 h s''applique');
select lives_ok($$ select pg_temp.register('e', 12, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') $$,
  'code email (otp) de moins de 10 minutes : la limite des 24 h ne s''applique pas');
select throws_ok($$ select pg_temp.register('e', 13, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') $$,
  '23514', 'trop de nouveaux appareils en 24 heures',
  'second facteur (totp) récent : pas une preuve par email, la limite des 24 h s''applique');

-- La session prouvée de M ne peut pas servir à O (B1, avant toute limite).
select set_config('request.jwt.claims', json_build_object('session_id', pg_temp.sid('d', 28))::text, true);
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Emprunt', 'web', pg_temp.sid('d', 28)) $$,
  '42501', null,
  'la session prouvée d''un autre compte ne permet pas d''enregistrer un appareil'
);
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- D2 : la preuve d'une session ne vaut que pour elle
-- -----------------------------------------------------------------------------

-- F : 10 sessions par code email (otp) à l'instant enregistrent chacune leur
-- appareil (10 en 24 h, 10 actifs : sous le plafond de 20). Une 11e session,
-- ouverte par mot de passe sur le même compte, ne doit pas hériter de la
-- preuve des autres : la limite des 24 h s'applique, et c'est bien elle
-- (message exact) qui refuse, pas le plafond d'actifs.
select pg_temp.open_session('f', n, 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'otp', interval '0')
from generate_series(1, 10) as n;
select pg_temp.open_session('f', 11, 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'password', interval '0');
select lives_ok($$ select pg_temp.register('f', n, 'ffffffff-ffff-4fff-8fff-ffffffffffff') from generate_series(1, 10) as n $$,
  'F : 10 appareils enregistrés par des sessions prouvées par email');
select throws_ok($$ select pg_temp.register('f', 11, 'ffffffff-ffff-4fff-8fff-ffffffffffff') $$,
  '23514', 'trop de nouveaux appareils en 24 heures',
  'session par mot de passe du même compte : la preuve des autres sessions ne lève pas la limite des 24 h');
select is(pg_temp.active_devices('ffffffff-ffff-4fff-8fff-ffffffffffff'), 10::bigint,
  'F : le refus n''a créé aucun appareil');

-- -----------------------------------------------------------------------------
-- Garde-fou : verrou du profil avant la preuve et le comptage
-- -----------------------------------------------------------------------------

select ok(
  strpos(pg_get_functiondef('private.devices_apply_rules()'::regprocedure), 'for no key update') > 0
  and strpos(pg_get_functiondef('private.devices_apply_rules()'::regprocedure), 'for no key update')
      < strpos(pg_get_functiondef('private.devices_apply_rules()'::regprocedure), 'private.session_has_recent_email_proof('),
  'le trigger des appareils verrouille le profil avant d''évaluer la preuve par email et de compter'
);

select * from finish();

rollback;
