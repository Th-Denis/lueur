-- =============================================================================
-- Tests des défis de vérification des appareils (pgTAP), migration
-- 20261129193216_device_challenges (étape 3c-1, N7) :
--   - droits : EXECUTE pour service_role seulement (déclaré, et appel réel
--     refusé sans session et à authenticated, 42501) ; aucune table lisible
--     ni écrivable par les rôles de l'API, service_role compris ;
--   - erreurs 22023 au message neutre (argument NULL, défi ≠ 32 octets) ;
--   - émission : P0002 au message unique pour une session inconnue, d'un
--     autre compte, sans appareil, un appareil révoqué ou détaché ; dates du
--     serveur ; remplacement du défi ouvert de la session ;
--   - consommation : usage unique, mauvaise session, mauvais compte, défi
--     inconnu ou remplacé : false ; expiration à 5 minutes (bornes) ;
--   - contraintes (longueur, expiration, consommation, unicité) ;
--   - purge du compte à l'émission ; cascade à la fermeture de la session,
--     à la révocation de l'appareil et à la suppression du compte ;
--   - limite de débit device_verification : politique (compte, IP), 10 essais
--     par compte puis refus, effacement du compteur du compte permis, de
--     l'IP refusé ;
--   - public.active_key_backup_exists : droits, appels refusés, NULL (22023),
--     sans jeu, jeu sans sauvegarde, avec sauvegarde, jeu remplacé, compte
--     inconnu.
--
-- Non couvert ici (une seule session pgTAP) : deux consommations réellement
-- simultanées. L'usage unique repose sur un UPDATE … WHERE consumed_at IS
-- NULL (verrou de ligne, réévaluation en READ COMMITTED), testé en séquence.
--
-- Utilisateurs fictifs : A (aaaa…), sessions a1 à a6 ; B (bbbb…), session b1
-- (appareil vérifié). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(82);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

-- Défi fictif n° p_n : p_len octets identiques (32 par défaut).
create function pg_temp.c(p_n integer, p_len integer default 32)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), p_len), 'hex');
$$;
grant execute on function pg_temp.c(integer, integer) to anon, authenticated, service_role;

-- Identifiant de session fictif : a1 → a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1.
create function pg_temp.sid(p_code text)
returns uuid
language sql
immutable
as $$
  select format('%1$s%1$s%1$s%1$s-%1$s%1$s-4%2$s-8%2$s-%1$s%1$s%1$s%1$s%1$s%1$s',
    p_code, p_code || substr(p_code, 1, 1))::uuid;
$$;
grant execute on function pg_temp.sid(text) to anon, authenticated, service_role;

-- Enregistre un appareil lié à sa session (claim session_id de la « requête »).
create function pg_temp.add_device(p_user_id uuid, p_session_id uuid, p_name text)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('session_id', p_session_id)::text, true);
  insert into public.devices (user_id, name, platform, session_id) values (p_user_id, p_name, 'web', p_session_id);
  perform set_config('request.jwt.claims', '', true);
end;
$$;

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris');
insert into auth.sessions (id, user_id)
select pg_temp.sid(s.code), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
from (values ('a1'), ('a2'), ('a3'), ('a4'), ('a5'), ('a6')) as s (code);
insert into auth.sessions (id, user_id) values (pg_temp.sid('b1'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- A : a1, a2 et a6 avec un appareil non vérifié ; a3 avec un appareil
-- révoqué (la révocation supprime la session) ; a4 sans appareil ; a5 avec
-- un appareil détaché (session supprimée).
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'A1');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), 'A2');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a3'), 'A3 révoqué');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a5'), 'A5 détaché');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a6'), 'A6');
update public.devices set revoked_at = now() where session_id = pg_temp.sid('a3');
delete from auth.sessions where id = pg_temp.sid('a5');
-- B : un appareil déjà vérifié (revérifier reste permis).
select pg_temp.add_device('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b1'), 'B1');
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b1'));

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'issue_device_challenge', array['uuid', 'uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur issue_device_challenge');
select function_privs_are('public', 'issue_device_challenge', array['uuid', 'uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur issue_device_challenge');
select function_privs_are('public', 'issue_device_challenge', array['uuid', 'uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur issue_device_challenge');
select function_privs_are('public', 'consume_device_challenge', array['uuid', 'uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur consume_device_challenge');
select function_privs_are('public', 'consume_device_challenge', array['uuid', 'uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur consume_device_challenge');
select function_privs_are('public', 'consume_device_challenge', array['uuid', 'uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur consume_device_challenge');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v')
   from pg_proc as p
   where p.oid in ('public.issue_device_challenge(uuid, uuid, bytea)'::regprocedure,
                   'public.consume_device_challenge(uuid, uuid, bytea)'::regprocedure)),
  'les deux enveloppes sont SECURITY DEFINER, search_path vide, VOLATILE'
);
select ok(
  not has_function_privilege('service_role', 'private.device_challenge_lifetime()', 'execute')
    and not has_function_privilege('authenticated', 'private.device_challenge_lifetime()', 'execute')
    and not has_function_privilege('anon', 'private.device_challenge_lifetime()', 'execute'),
  'private.device_challenge_lifetime est interne (aucun EXECUTE)'
);
select is(private.device_challenge_lifetime(), interval '5 minutes', 'un défi est valable 5 minutes');

select ok(
  (select bool_and(not has_table_privilege(r.role, 'private.device_challenges', p.priv))
   from (values ('anon'), ('authenticated'), ('service_role')) as r (role)
   cross join (values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references')) as p (priv)),
  'aucun droit sur private.device_challenges pour anon, authenticated et service_role'
);
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'private.device_challenges'::regclass),
  'RLS activée sur private.device_challenges'
);

set local role service_role;
select throws_ok($$ select count(*) from private.device_challenges $$,
  '42501', null, 'service_role ne lit pas directement la table');
reset role;

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '42501', null, 'sans session : issue_device_challenge refusée');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '42501', null, 'sans session : consume_device_challenge refusée');
reset role;

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated',
    'session_id', pg_temp.sid('a1'))::text, true);
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '42501', null, 'authenticated (titulaire, sa propre session) ne peut pas émettre un défi');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '42501', null, 'authenticated (titulaire, sa propre session) ne peut pas consommer un défi');
reset role;
select set_config('request.jwt.claims', '', true);

select is((select count(*) from private.device_challenges), 0::bigint, 'les appels refusés n''ont rien écrit');

-- -----------------------------------------------------------------------------
-- Erreurs 22023 (message neutre)
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.issue_device_challenge(null, pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '22023', 'paramètres invalides', 'émission : compte NULL refusé, message neutre');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, pg_temp.c(1)) $$,
  '22023', 'paramètres invalides', 'émission : session NULL refusée');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), null) $$,
  '22023', 'paramètres invalides', 'émission : défi NULL refusé');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1, 31)) $$,
  '22023', 'paramètres invalides', 'émission : défi de 31 octets refusé');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1, 33)) $$,
  '22023', 'paramètres invalides', 'émission : défi de 33 octets refusé');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), ''::bytea) $$,
  '22023', 'paramètres invalides', 'émission : défi vide refusé');
select throws_ok($$ select public.consume_device_challenge(null, pg_temp.sid('a1'), pg_temp.c(1)) $$,
  '22023', 'paramètres invalides', 'consommation : compte NULL refusé, message neutre');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, pg_temp.c(1)) $$,
  '22023', 'paramètres invalides', 'consommation : session NULL refusée');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), null) $$,
  '22023', 'paramètres invalides', 'consommation : défi NULL refusé');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1, 31)) $$,
  '22023', 'paramètres invalides', 'consommation : défi de 31 octets refusé');
select throws_ok(
  $$ select public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1, 33)) $$,
  '22023', 'paramètres invalides', 'consommation : défi de 33 octets refusé');

-- -----------------------------------------------------------------------------
-- Émission : appareil introuvable (P0002, même message)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '99999999-9999-4999-8999-999999999999', pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'session inconnue : appareil introuvable');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('b1'), pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'session d''un autre compte : appareil introuvable');
select throws_ok(
  $$ select public.issue_device_challenge('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'appareil d''un autre compte (compte B, session de A) : appareil introuvable');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a4'), pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'session du compte sans appareil : appareil introuvable');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a3'), pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'appareil révoqué : appareil introuvable');
select throws_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a5'), pg_temp.c(1)) $$,
  'P0002', 'appareil introuvable', 'appareil détaché (session fermée) : appareil introuvable');
reset role;

select is((select count(*) from private.device_challenges), 0::bigint,
  'les émissions refusées n''ont rien écrit');

-- -----------------------------------------------------------------------------
-- Émission et remplacement
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)) $$,
  'émission d''un défi pour l''appareil de la session a1');
reset role;

select results_eq(
  $$ select user_id, session_id, challenge, created_at, expires_at, consumed_at from private.device_challenges $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.sid('a1'), pg_temp.c(1), now(),
             now() + interval '5 minutes', null::timestamptz) $$,
  'le défi est lié au compte et à la session, daté par le serveur, valable 5 minutes, ouvert'
);

set local role service_role;
select lives_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(2)) $$,
  'nouvelle émission pour la même session');
reset role;

select results_eq(
  $$ select challenge from private.device_challenges where session_id = pg_temp.sid('a1') $$,
  $$ values (pg_temp.c(2)) $$,
  'le nouveau défi remplace le défi ouvert précédent de la session'
);

set local role service_role;
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(1)),
  false, 'le défi remplacé n''est plus consommable');
select lives_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), pg_temp.c(3)) $$,
  'émission pour une autre session du même compte');
reset role;

select is((select count(*) from private.device_challenges where consumed_at is null), 2::bigint,
  'chaque session garde son propre défi ouvert');

-- -----------------------------------------------------------------------------
-- Consommation : liaison au compte et à la session, usage unique
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), pg_temp.c(2)),
  false, 'mauvaise session : le défi de a1 ne vérifie pas l''appareil de a2');
select is(public.consume_device_challenge('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('a1'), pg_temp.c(2)),
  false, 'mauvais compte : false');
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(9)),
  false, 'défi inconnu : false');
reset role;

select is((select count(*) from private.device_challenges where consumed_at is not null), 0::bigint,
  'les essais refusés n''ont consommé aucun défi');

set local role service_role;
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(2)),
  true, 'bon compte, bonne session, bonne valeur : true');
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(2)),
  false, 'usage unique : la seconde consommation renvoie false');
reset role;

select is((select consumed_at from private.device_challenges where challenge = pg_temp.c(2)), now(),
  'consumed_at est l''heure du serveur');

-- -----------------------------------------------------------------------------
-- Expiration à 5 minutes (dates modifiées en tant que propriétaire)
-- -----------------------------------------------------------------------------

-- a1 : nouveau défi, émis il y a exactement 5 minutes (expire maintenant).
-- a2 : défi c(3), émis il y a 4 min 59 s (encore valable 1 s).
set local role service_role;
select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(4));
reset role;
update private.device_challenges
set created_at = now() - interval '5 minutes', expires_at = now()
where challenge = pg_temp.c(4);
update private.device_challenges
set created_at = now() - interval '4 minutes 59 seconds', expires_at = now() + interval '1 second'
where challenge = pg_temp.c(3);

set local role service_role;
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(4)),
  false, 'un défi émis il y a exactement 5 minutes est expiré');
select is(public.consume_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), pg_temp.c(3)),
  true, 'un défi émis il y a 4 min 59 s est encore consommable');
reset role;

-- -----------------------------------------------------------------------------
-- Contraintes
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ update private.device_challenges set expires_at = expires_at + interval '1 minute' where challenge = pg_temp.c(4) $$,
  '23514', null, 'expires_at ne peut pas s''écarter de created_at + 5 minutes');
select throws_ok(
  $$ insert into private.device_challenges (user_id, session_id, challenge, expires_at)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a4'), pg_temp.c(20, 31), now() + interval '5 minutes') $$,
  '23514', null, 'un défi de 31 octets est refusé par la contrainte CHECK');
select throws_ok(
  $$ update private.device_challenges set consumed_at = created_at - interval '1 second' where challenge = pg_temp.c(3) $$,
  '23514', null, 'consumed_at ne précède pas created_at');
select throws_ok(
  $$ insert into private.device_challenges (user_id, session_id, challenge, expires_at)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.c(21), now() + interval '5 minutes') $$,
  '23505', null, 'au plus un défi ouvert par session (index unique partiel)');

set local role service_role;
select throws_ok(
  $$ select public.issue_device_challenge('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b1'), pg_temp.c(4)) $$,
  '23505', null, 'une valeur de défi déjà enregistrée (pour un autre compte) est refusée');

-- -----------------------------------------------------------------------------
-- Purge à l'émission
-- -----------------------------------------------------------------------------

select lives_ok(
  $$ select public.issue_device_challenge('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b1'), pg_temp.c(5)) $$,
  'un appareil déjà vérifié peut recevoir un défi (revérification inoffensive)');
select lives_ok(
  $$ select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a6'), pg_temp.c(8)) $$,
  'émission pour la session a6 : le défi expiré de a1 et le défi consommé de a2 sont purgés');
reset role;

select results_eq(
  $$ select user_id, session_id, challenge from private.device_challenges order by user_id, challenge $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, pg_temp.sid('a6'), pg_temp.c(8)),
            ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid, pg_temp.sid('b1'), pg_temp.c(5)) $$,
  'la purge retire les défis expirés et consommés du compte ; ceux des autres comptes restent'
);

set local role service_role;
select public.issue_device_challenge('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), pg_temp.c(6));
reset role;
select is(
  (select count(*) from private.device_challenges
   where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and consumed_at is null and expires_at > now()),
  2::bigint,
  'la purge garde les défis ouverts et valables des autres sessions du compte'
);

-- -----------------------------------------------------------------------------
-- Cascades
-- -----------------------------------------------------------------------------

delete from auth.sessions where id = pg_temp.sid('a6');
select is((select count(*) from private.device_challenges where session_id = pg_temp.sid('a6')), 0::bigint,
  'session fermée : son défi disparaît (cascade)');

-- Révocation par le titulaire depuis la session a2 elle-même : supprime la
-- session (trigger), donc le défi.
select set_config('request.jwt.claims',
  json_build_object('sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated',
    'session_id', pg_temp.sid('a2'))::text, true);
update public.devices set revoked_at = now() where session_id = pg_temp.sid('a2');
select set_config('request.jwt.claims', '', true);
select is((select count(*) from private.device_challenges where challenge = pg_temp.c(6)), 0::bigint,
  'appareil révoqué : son défi disparaît avec sa session');

delete from auth.users where id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
select is((select count(*) from private.device_challenges where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  0::bigint, 'compte supprimé : ses défis disparaissent (cascade)');

-- -----------------------------------------------------------------------------
-- Limite de débit device_verification (émission et réponse au défi)
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('device_verification', 'identifier') $$,
  $$ values (10, interval '15 minutes', interval '15 minutes', interval '1 hour') $$,
  'device_verification par compte : 10 essais par 15 minutes, verrou de 15 minutes, plafond 1 h'
);
select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('device_verification', 'ip') $$,
  $$ values (30, interval '15 minutes', interval '15 minutes', interval '1 hour') $$,
  'device_verification par IP : même modèle que mfa_verify (30 par 15 minutes, 15 minutes, plafond 1 h)'
);

-- Onze essais successifs de l'action serveur, un par appel (boucle : une
-- sous-requête non corrélée ne serait évaluée qu'une fois).
create temporary table device_verification_outcomes (n integer, allowed boolean);
grant insert, select on device_verification_outcomes to service_role;
set local role service_role;
do $$
begin
  for i in 1..11 loop
    insert into device_verification_outcomes (n, allowed)
    select i, a.allowed
    from public.consume_auth_attempt('device_verification', 'identifier', pg_temp.c(40)) as a;
  end loop;
end;
$$;
reset role;

select results_eq(
  $$ select array_agg(allowed order by n) from device_verification_outcomes $$,
  $$ values (array[true, true, true, true, true, true, true, true, true, true, false]) $$,
  'par compte : 10 essais permis, le 11e refusé (verrouillé)'
);

set local role service_role;
select lives_ok(
  $$ select public.clear_auth_attempts('device_verification', 'identifier', pg_temp.c(40)) $$,
  'après une vérification réussie, l''action serveur peut effacer le compteur du compte');
select is(
  (select a.allowed from public.consume_auth_attempt('device_verification', 'identifier', pg_temp.c(40)) as a),
  true, 'compteur effacé : un nouvel essai est permis');
select throws_ok(
  $$ select public.clear_auth_attempts('device_verification', 'ip', pg_temp.c(41)) $$,
  '22023', 'paramètres invalides', 'le compteur device_verification par IP ne peut pas être effacé');
reset role;

-- -----------------------------------------------------------------------------
-- public.active_key_backup_exists (relecture de sécurité 3c-1, N2)
-- -----------------------------------------------------------------------------

-- Comptes : C sans jeu de clés, D avec un jeu sans sauvegarde, E avec un jeu
-- sauvegardé, F avec un jeu sauvegardé puis remplacé par un jeu sans
-- sauvegarde (insertions en tant que propriétaire de la base).
insert into auth.users (id, email) values
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd@example.test'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e@example.test'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f@example.test');
insert into public.profiles (user_id, timezone) values
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Europe/Paris'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Europe/Paris'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'Europe/Paris');
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0ddddddd-0000-7000-8000-000000000001', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
   decode(repeat('d1', 32), 'hex'), decode(repeat('d2', 32), 'hex')),
  ('0eeeeeee-0000-7000-8000-000000000001', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
   decode(repeat('e1', 32), 'hex'), decode(repeat('e2', 32), 'hex')),
  ('0fffffff-0000-7000-8000-000000000001', 'ffffffff-ffff-4fff-8fff-ffffffffffff',
   decode(repeat('f1', 32), 'hex'), decode(repeat('f2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
select k.id, decode('01' || repeat('00', 168), 'hex'),
  '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'
from (values ('0eeeeeee-0000-7000-8000-000000000001'::uuid), ('0fffffff-0000-7000-8000-000000000001'::uuid)) as k (id);
update public.user_keys set superseded_at = now() where id = '0fffffff-0000-7000-8000-000000000001';
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0fffffff-0000-7000-8000-000000000002', 'ffffffff-ffff-4fff-8fff-ffffffffffff',
   decode(repeat('f3', 32), 'hex'), decode(repeat('f4', 32), 'hex'));

select function_privs_are('public', 'active_key_backup_exists', array['uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur active_key_backup_exists');
select function_privs_are('public', 'active_key_backup_exists', array['uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur active_key_backup_exists');
select function_privs_are('public', 'active_key_backup_exists', array['uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur active_key_backup_exists');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'public.active_key_backup_exists(uuid)'::regprocedure),
  'active_key_backup_exists est SECURITY DEFINER, search_path vide, STABLE'
);

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select public.active_key_backup_exists('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') $$,
  '42501', null, 'sans session : active_key_backup_exists refusée');
reset role;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","role":"authenticated"}', true);
select throws_ok($$ select public.active_key_backup_exists('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') $$,
  '42501', null, 'authenticated (titulaire) ne peut pas appeler active_key_backup_exists');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select public.active_key_backup_exists(null) $$,
  '22023', 'paramètres invalides', 'compte NULL refusé, message neutre');
select is(public.active_key_backup_exists('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), false,
  'compte sans jeu de clés : false');
select is(public.active_key_backup_exists('dddddddd-dddd-4ddd-8ddd-dddddddddddd'), false,
  'jeu actif sans sauvegarde : false');
select is(public.active_key_backup_exists('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), true,
  'jeu actif sauvegardé : true');
select is(public.active_key_backup_exists('ffffffff-ffff-4fff-8fff-ffffffffffff'), false,
  'jeu remplacé sauvegardé, jeu actif sans sauvegarde : false (seul le jeu actif compte)');
select is(public.active_key_backup_exists('99999999-9999-4999-8999-999999999999'), false,
  'compte inconnu : false, sans erreur distincte');
reset role;

insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0fffffff-0000-7000-8000-000000000002', decode('01' || repeat('00', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}');
set local role service_role;
select is(public.active_key_backup_exists('ffffffff-ffff-4fff-8fff-ffffffffffff'), true,
  'sauvegarde du nouveau jeu actif déposée : true');
reset role;

select * from finish();
rollback;
