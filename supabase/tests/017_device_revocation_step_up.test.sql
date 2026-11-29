-- =============================================================================
-- Tests de la révocation d'un AUTRE appareil (pgTAP) : authentification forte
-- et récente exigée (private.request_is_recently_authenticated).
--   - compte sans MFA vérifiée : dernière authentification de PREMIER FACTEUR
--     (claim amr : password, otp, magiclink, oauth, sso/saml) de moins de 10
--     minutes, sinon refus ; une entrée totp ou une méthode inconnue récente ne
--     compte pas ; amr absent ou mal formé : refus ;
--   - l'appareil courant doit être vérifié (N7) ; un appareil non vérifié ne
--     peut que se révoquer lui-même ;
--   - compte avec un facteur MFA vérifié : aal2 ET authentification de moins de
--     10 minutes exigés ; aal1 refusé même avec
--     une authentification récente ; un facteur non vérifié ne compte pas ;
--   - révoquer l'appareil de la session courante reste toujours libre ;
--   - un appareil détaché (sans session) compte comme un autre appareil ;
--   - refus en 42501, message sans détail ; rien n'est modifié.
--
-- Structure des claims (GoTrue local v2.198.0) : "aal": "aal1" | "aal2",
-- "amr": [{"method": "password", "timestamp": <secondes Unix>}].
--
-- Utilisateurs fictifs : A (aaaa…) sans MFA ; M (mmmm…, eeee…) avec un
-- facteur TOTP vérifié ; U (uuuu…, ffff…) avec un facteur non vérifié.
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
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'm@example.test'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'u@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris'),
  ('ffffffff-ffff-4fff-8fff-ffffffffffff', 'Europe/Paris');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values
  ('0f000000-0000-4000-8000-0000000000e1', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'TOTP', 'totp', 'verified', now(), now()),
  ('0f000000-0000-4000-8000-0000000000f1', 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'TOTP', 'totp', 'unverified', now(), now());

-- Sessions et appareils : pour chaque compte, l'appareil courant (…1) et des
-- appareils à révoquer (…2, …3, …).
insert into auth.sessions (id, user_id)
select s.id::uuid, s.user_id::uuid
from (values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
  ('e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
  ('e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
  ('f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1', 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
  ('f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2', 'ffffffff-ffff-4fff-8fff-ffffffffffff')
) as s (id, user_id);

-- Enregistre l'appareil de nom p_name, lié à la session p_session_id.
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

select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'A courant');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', 'A2');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', 'A3');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', 'A4 détaché');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5', 'A5');
select pg_temp.add_device('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'M courant');
select pg_temp.add_device('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2', 'M2');
select pg_temp.add_device('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3', 'M3');
select pg_temp.add_device('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1', 'U courant');
select pg_temp.add_device('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2', 'U2');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6', 'A non vérifié');
-- Les appareils courants sont vérifiés par l'action serveur (N7) ; « A non
-- vérifié » ne l'est pas.
select public.mark_device_verified(user_id, session_id) from public.devices
where name in ('A courant', 'M courant', 'U courant');
-- A4 : déconnecté (GoTrue supprime sa session), donc détaché mais non révoqué.
delete from auth.sessions where id = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';

-- Pose le JWT d'un utilisateur : session, niveau aal et claim amr (p_amr,
-- tel quel ; NULL : pas de claim amr).
create function pg_temp.set_jwt(p_user_id uuid, p_session_id uuid, p_aal text, p_amr jsonb)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    jsonb_strip_nulls(jsonb_build_object(
      'sub', p_user_id, 'role', 'authenticated', 'aal', p_aal, 'session_id', p_session_id, 'amr', p_amr
    ))::text,
    true
  );
$$;
grant execute on function pg_temp.set_jwt(uuid, uuid, text, jsonb) to authenticated;

-- Claim amr d'une authentification par mot de passe il y a p_ago.
create function pg_temp.amr_password(p_ago interval)
returns jsonb
language sql
as $$
  select jsonb_build_array(jsonb_build_object(
    'method', 'password', 'timestamp', floor(extract(epoch from now() - p_ago))::bigint));
$$;
grant execute on function pg_temp.amr_password(interval) to authenticated;

-- Révoque l'appareil nommé (en tant que l'utilisateur courant).
create function pg_temp.revoke_named(p_name text)
returns void
language sql
as $$
  update public.devices set revoked_at = now() where name = p_name;
$$;
grant execute on function pg_temp.revoke_named(text) to authenticated;

set local role authenticated;

-- -----------------------------------------------------------------------------
-- Compte sans MFA : authentification de moins de 10 minutes
-- -----------------------------------------------------------------------------

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1', null);
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'sans MFA, sans claim amr : révoquer un autre appareil est refusé (42501, message sans détail)');

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '10 minutes 1 second'));
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'sans MFA, authentification d''il y a 10 min 1 s : révocation d''un autre appareil refusée');

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  '[{"method":"password","timestamp":"1795924461"}]'::jsonb);
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'sans MFA, horodatage amr mal formé (texte) : refus, sans autre erreur');

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  '{"method":"password"}'::jsonb);
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'sans MFA, claim amr qui n''est pas un tableau : refus');

-- Rien n'a changé après ces refus.
reset role;
select results_eq(
  $$ select revoked_at, (select count(*) from auth.sessions where id = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2')
     from public.devices where name = 'A2' $$,
  $$ values (null::timestamptz, 1::bigint) $$,
  'après un refus, l''appareil reste actif et sa session existe toujours'
);
set local role authenticated;

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '9 minutes 59 seconds'));
select lives_ok($$ select pg_temp.revoke_named('A2') $$,
  'sans MFA, authentification d''il y a 9 min 59 s : révocation d''un autre appareil acceptée');

-- B1 : seule la plus récente des méthodes de PREMIER FACTEUR compte. Une
-- session volée peut enrôler son propre TOTP en aal1 et obtenir une entrée
-- « totp » toute fraîche : elle ne doit pas suffire.
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '2 hours') || jsonb_build_array(jsonb_build_object(
    'method', 'totp', 'timestamp', floor(extract(epoch from now()))::bigint)));
select throws_ok($$ select pg_temp.revoke_named('A3') $$, '42501', 'opération non autorisée',
  'totp récent et mot de passe ancien : refus (le second facteur ne rajeunit pas l''authentification)');

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '2 hours') || jsonb_build_array(jsonb_build_object(
    'method', 'methode_inconnue', 'timestamp', floor(extract(epoch from now()))::bigint)));
select throws_ok($$ select pg_temp.revoke_named('A3') $$, '42501', 'opération non autorisée',
  'méthode inconnue récente : refus (liste fermée)');

select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '2 hours') || jsonb_build_array(jsonb_build_object(
    'method', 'magiclink', 'timestamp', floor(extract(epoch from now()))::bigint)));
select lives_ok($$ select pg_temp.revoke_named('A3') $$,
  'parmi les méthodes de premier facteur, la plus récente est retenue (lien magique à l''instant)');

-- Appareil détaché (session supprimée) : c'est un autre appareil.
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1',
  pg_temp.amr_password(interval '1 hour'));
select throws_ok($$ select pg_temp.revoke_named('A4 détaché') $$, '42501', 'opération non autorisée',
  'un appareil détaché compte comme un autre appareil : authentification récente exigée');
select throws_ok($$ select pg_temp.revoke_named('A5') $$, '42501', 'opération non autorisée',
  'sans MFA, authentification d''il y a 1 h : révocation d''un autre appareil refusée');

-- Appareil courant non vérifié : il ne révoque aucun autre appareil, même
-- authentifié à l'instant (la RLS ne lui montre que sa propre ligne).
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6', 'aal1',
  pg_temp.amr_password(interval '0'));
select pg_temp.revoke_named('A5');
reset role;
select is(
  (select revoked_at from public.devices where name = 'A5'),
  null,
  'N7 : depuis un appareil non vérifié, la révocation d''un autre appareil est sans effet'
);
set local role authenticated;
select lives_ok($$ select pg_temp.revoke_named('A non vérifié') $$,
  'N7 : un appareil non vérifié peut toujours se révoquer lui-même');

-- Son propre appareil : toujours libre, même sans authentification récente.
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aal1', null);
select lives_ok($$ select pg_temp.revoke_named('A courant') $$,
  'révoquer l''appareil de la session courante (se déconnecter) reste libre, sans amr');

reset role;
select results_eq(
  $$ select name, revoked_at is not null from public.devices
     where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' order by name $$,
  $$ values ('A courant', true), ('A non vérifié', true), ('A2', true), ('A3', true), ('A4 détaché', false),
            ('A5', false) $$,
  'seules les révocations autorisées ont eu lieu'
);
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Compte avec un facteur MFA vérifié : aal2 exigé
-- -----------------------------------------------------------------------------

select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal1',
  pg_temp.amr_password(interval '0'));
select throws_ok($$ select pg_temp.revoke_named('M2') $$, '42501', 'opération non autorisée',
  'avec MFA vérifiée, une session aal1 ne révoque pas un autre appareil, même authentifiée à l''instant');

select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', null,
  pg_temp.amr_password(interval '0'));
select throws_ok($$ select pg_temp.revoke_named('M2') $$, '42501', 'opération non autorisée',
  'avec MFA vérifiée, sans claim aal : refus');

-- aal2 ne suffit pas seul (décision du 2026-11-29) : une session aal2
-- ancienne, volée, ne révoque pas les autres appareils.
select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal2',
  pg_temp.amr_password(interval '10 minutes 1 second'));
select throws_ok($$ select pg_temp.revoke_named('M2') $$, '42501', 'opération non autorisée',
  'avec MFA vérifiée, aal2 avec une authentification d''il y a 10 min 1 s : refus');

select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal2',
  pg_temp.amr_password(interval '1 minute'));
-- Le scénario de la session volée : le voleur enrôle son propre TOTP, passe
-- en aal2 avec une entrée totp fraîche ; le mot de passe date de 2 h.
select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal2',
  pg_temp.amr_password(interval '2 hours') || jsonb_build_array(jsonb_build_object(
    'method', 'totp', 'timestamp', floor(extract(epoch from now()))::bigint)));
select throws_ok($$ select pg_temp.revoke_named('M2') $$, '42501', 'opération non autorisée',
  'avec MFA vérifiée, aal2 avec un totp récent mais un mot de passe ancien : refus');

select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal2',
  pg_temp.amr_password(interval '1 minute'));
select lives_ok($$ select pg_temp.revoke_named('M2') $$,
  'avec MFA vérifiée, aal2 et un mot de passe de moins de 10 min : révocation acceptée');

select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'aal1', null);
select lives_ok($$ select pg_temp.revoke_named('M courant') $$,
  'avec MFA vérifiée, révoquer l''appareil de la session courante reste libre en aal1');

-- Facteur non vérifié (inscription MFA inachevée) : règle du compte sans MFA.
select pg_temp.set_jwt('ffffffff-ffff-4fff-8fff-ffffffffffff', 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1', 'aal1',
  pg_temp.amr_password(interval '1 minute'));
select lives_ok($$ select pg_temp.revoke_named('U2') $$,
  'un facteur MFA non vérifié n''exige pas aal2 : authentification récente suffisante');

reset role;
select is(
  (select count(*) from audit.audit_log where action = 'device_revoked'),
  7::bigint,
  'seules les révocations acceptées sont journalisées'
);

select * from finish();

rollback;
