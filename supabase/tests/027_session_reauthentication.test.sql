-- =============================================================================
-- Tests de la réauthentification sans nouvelle session (pgTAP), étape 3d,
-- migration 20261130090000 :
--   - public.record_session_reauthentication(p_user_id, p_session_id,
--     p_proof_session_id) : service_role seulement ; 22023 pour un argument
--     NULL ; false pour tout refus ; la preuve est vérifiée EN BASE sur la
--     session jetable p_proof_session_id (auth.mfa_amr_claims : password de
--     moins de 10 minutes ; et, si MFA vérifiée, totp de moins de 10 minutes
--     sur une session aal2) ; la session de preuve est supprimée, preuve
--     acceptée ou non, sauf si elle est d'un autre compte, liée à un appareil,
--     égale à la session courante, ou pas créée dans les 2 dernières minutes
--     (N3 ; alors intacte) ;
--   - private.session_reauthentications : aucun droit pour les rôles de l'API ;
--     lignes supprimées avec la session (cascade) et avec le compte ;
--   - private.request_is_recently_authenticated : une preuve de moins de
--     10 minutes pour la session DE LA REQUÊTE vaut premier facteur récent
--     pour révoquer un autre appareil ; preuve trop ancienne, datée dans le
--     futur ou enregistrée pour une autre session du même compte : refus ;
--     compte avec MFA vérifiée : aal2 toujours exigé malgré la preuve.
--
-- Utilisateurs fictifs : A (aaaa…) sans MFA ; B (bbbb…) autre compte ; M
-- (eeee…) avec un facteur TOTP vérifié. Le JWT porte toujours un amr d'il y a
-- 2 heures (trop ancien) : seule la preuve peut autoriser.
-- Sessions de preuve (jetables) : identifiants en « c… » et « d… » (compte MFA), créées par
-- pg_temp.proof.
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(58);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'm@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris'),
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values
  ('0f000000-0000-4000-8000-0000000000e1', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'TOTP', 'totp', 'verified', now(), now());

-- Session de code p_n (deux caractères hexadécimaux) : identifiant lisible.
create function pg_temp.sid(p_n text) returns uuid language sql immutable as $$
  select ('5e550000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
grant execute on function pg_temp.sid(text) to authenticated, service_role, anon;

insert into auth.sessions (id, user_id, not_after) values
  (pg_temp.sid('a1'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null),           -- A, appareil courant
  (pg_temp.sid('a2'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null),           -- A, autre appareil
  (pg_temp.sid('a3'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null),           -- A, autre appareil
  (pg_temp.sid('a4'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null),           -- A, autre appareil vérifié
  (pg_temp.sid('a9'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', now() - interval '1 minute'), -- A, échue
  (pg_temp.sid('b1'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null),           -- B
  (pg_temp.sid('e1'), 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null),           -- M, appareil courant
  (pg_temp.sid('e2'), 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null);           -- M, autre appareil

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

select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'A courant');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a2'), 'A2');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a3'), 'A3');
select pg_temp.add_device('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a4'), 'A4');
select pg_temp.add_device('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), 'M courant');
select pg_temp.add_device('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e2'), 'M2');
-- Les appareils courants et A4 sont vérifiés (N7) : A4 pourrait lui-même
-- révoquer, une preuve enregistrée pour lui ne doit pourtant servir qu'à lui.
select public.mark_device_verified(user_id, session_id) from public.devices
where name in ('A courant', 'A4', 'M courant');

-- Authentification enregistrée par GoTrue pour une session
-- (auth.mfa_amr_claims), il y a p_ago (updated_at = dernière
-- authentification par la méthode).
create function pg_temp.amr(p_session_id uuid, p_method text, p_ago interval)
returns void
language sql
as $$
  insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
  values (gen_random_uuid(), p_session_id, p_method, now() - p_ago, now() - p_ago);
$$;

-- Session jetable de preuve p_n du compte p_user_id, au niveau p_aal, avec
-- un mot de passe il y a p_password_ago et un TOTP il y a p_totp_ago (NULL :
-- pas de ligne pour la méthode).
create function pg_temp.proof(
  p_n text, p_user_id uuid, p_aal text, p_password_ago interval, p_totp_ago interval
)
returns uuid
language plpgsql
as $$
begin
  -- Créée à l'instant, comme une session jetable que l'action serveur vient
  -- d'ouvrir (N3 : 2 minutes au plus).
  insert into auth.sessions (id, user_id, aal, created_at)
  values (pg_temp.sid(p_n), p_user_id, p_aal::auth.aal_level, now());
  if p_password_ago is not null then
    perform pg_temp.amr(pg_temp.sid(p_n), 'password', p_password_ago);
  end if;
  if p_totp_ago is not null then
    perform pg_temp.amr(pg_temp.sid(p_n), 'totp', p_totp_ago);
  end if;
  return pg_temp.sid(p_n);
end;
$$;

-- La session existe-t-elle encore ?
create function pg_temp.session_exists(p_session_id uuid) returns boolean language sql as $$
  select exists (select 1 from auth.sessions where id = p_session_id);
$$;

-- Pose le JWT d'un utilisateur : session, niveau aal, amr d'il y a 2 heures
-- (trop ancien pour la voie amr).
create function pg_temp.set_jwt(p_user_id uuid, p_session_id uuid, p_aal text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    jsonb_build_object(
      'sub', p_user_id, 'role', 'authenticated', 'aal', p_aal, 'session_id', p_session_id,
      'amr', jsonb_build_array(jsonb_build_object(
        'method', 'password', 'timestamp', floor(extract(epoch from now() - interval '2 hours'))::bigint))
    )::text,
    true
  );
$$;
grant execute on function pg_temp.set_jwt(uuid, uuid, text) to authenticated;

-- Révoque l'appareil nommé (en tant que l'utilisateur courant).
create function pg_temp.revoke_named(p_name text)
returns void
language sql
as $$
  update public.devices set revoked_at = now() where name = p_name;
$$;
grant execute on function pg_temp.revoke_named(text) to authenticated;

-- Appelle l'enveloppe en tant que service_role (comme l'action serveur).
create function pg_temp.record(p_user_id uuid, p_session_id uuid, p_proof_session_id uuid)
returns boolean
language plpgsql
as $$
declare
  v_result boolean;
begin
  set local role service_role;
  v_result := public.record_session_reauthentication(p_user_id, p_session_id, p_proof_session_id);
  reset role;
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Droits et forme
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'record_session_reauthentication', array['uuid', 'uuid', 'uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur record_session_reauthentication');
select function_privs_are('public', 'record_session_reauthentication', array['uuid', 'uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur record_session_reauthentication');
select function_privs_are('public', 'record_session_reauthentication', array['uuid', 'uuid', 'uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur record_session_reauthentication');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
     and p.prorettype = 'boolean'::regtype
   from pg_proc as p where p.oid = 'public.record_session_reauthentication(uuid, uuid, uuid)'::regprocedure),
  'record_session_reauthentication est SECURITY DEFINER, search_path vide, VOLATILE, renvoie un booléen'
);
select ok(
  (select not p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 's'
   from pg_proc as p where p.oid = 'private.request_is_recently_authenticated()'::regprocedure)
    and not has_function_privilege('authenticated', 'private.request_is_recently_authenticated()', 'execute')
    and not has_function_privilege('anon', 'private.request_is_recently_authenticated()', 'execute')
    and not has_function_privilege('service_role', 'private.request_is_recently_authenticated()', 'execute'),
  'request_is_recently_authenticated reste SECURITY INVOKER, STABLE, search_path vide, sans EXECUTE'
);
select ok(
  (select bool_and(not has_table_privilege(r.role, 'private.session_reauthentications', p.priv))
   from (values ('anon'), ('authenticated'), ('service_role')) as r (role)
   cross join (values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references')) as p (priv)),
  'aucun droit sur private.session_reauthentications pour anon, authenticated et service_role'
);
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'private.session_reauthentications'::regclass),
  'RLS activée sur private.session_reauthentications'
);

-- -----------------------------------------------------------------------------
-- Appels refusés aux rôles de l'API
-- -----------------------------------------------------------------------------

select pg_temp.proof('c0', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(
  $$ select public.record_session_reauthentication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'),
       pg_temp.sid('c0')) $$,
  '42501', null, 'anon ne peut pas enregistrer de preuve');
reset role;

set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select throws_ok(
  $$ select public.record_session_reauthentication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'),
       pg_temp.sid('c0')) $$,
  '42501', null, 'authenticated (titulaire, sa propre session) ne peut pas enregistrer de preuve');
select throws_ok($$ select count(*) from private.session_reauthentications $$,
  '42501', null, 'authenticated ne lit pas la table des preuves');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok($$ select count(*) from private.session_reauthentications $$,
  '42501', null, 'service_role ne lit pas directement la table des preuves');
reset role;

-- -----------------------------------------------------------------------------
-- Arguments NULL : 22023, rien n'est touché
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok(
  $$ select public.record_session_reauthentication(null, pg_temp.sid('a1'), pg_temp.sid('c0')) $$,
  '22023', 'paramètres invalides', 'compte NULL : 22023');
select throws_ok(
  $$ select public.record_session_reauthentication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, pg_temp.sid('c0')) $$,
  '22023', 'paramètres invalides', 'session courante NULL : 22023');
select throws_ok(
  $$ select public.record_session_reauthentication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), null) $$,
  '22023', 'paramètres invalides', 'session de preuve NULL : 22023');
reset role;
select ok(pg_temp.session_exists(pg_temp.sid('c0')), 'après les refus des rôles de l''API et 22023, la preuve est intacte');

-- -----------------------------------------------------------------------------
-- Preuves refusées (false) : session de preuve supprimée si c'est une
-- session jetable du compte, intacte sinon
-- -----------------------------------------------------------------------------

-- Sans mot de passe (lien magique récent seulement).
select pg_temp.proof('c1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', null, null);
select pg_temp.amr(pg_temp.sid('c1'), 'magiclink', interval '0');
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c1')), false,
  'preuve sans mot de passe (lien magique récent) : refus');
select ok(not pg_temp.session_exists(pg_temp.sid('c1')), 'la session de preuve refusée du compte est supprimée');

-- Mot de passe d'il y a 11 minutes.
select pg_temp.proof('c2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '11 minutes', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c2')), false,
  'mot de passe d''il y a 11 minutes : refus');
select ok(not pg_temp.session_exists(pg_temp.sid('c2')), 'la session de preuve trop ancienne est supprimée');

-- Mot de passe postdaté.
select pg_temp.proof('c3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '-1 hour', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c3')), false,
  'mot de passe daté dans le futur : refus');

-- Preuve = session courante (qui porte pourtant un mot de passe récent).
select pg_temp.amr(pg_temp.sid('a1'), 'password', interval '0');
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('a1')), false,
  'session de preuve = session courante : refus');
select ok(pg_temp.session_exists(pg_temp.sid('a1')), 'la session courante n''est jamais supprimée');

-- Preuve d'un autre compte (B, mot de passe récent).
select pg_temp.proof('c4', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aal1', interval '0', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c4')), false,
  'session de preuve d''un autre compte : refus');
select ok(pg_temp.session_exists(pg_temp.sid('c4')), 'la session d''un autre compte n''est pas touchée');

-- Preuve liée à un appareil (A4, mot de passe récent, session créée à
-- l'instant : seul le critère de l'appareil la distingue d'une preuve valable).
select pg_temp.amr(pg_temp.sid('a4'), 'password', interval '0');
update auth.sessions set created_at = now() where id = pg_temp.sid('a4');
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('a4')), false,
  'session de preuve liée à un appareil : refus');
select ok(pg_temp.session_exists(pg_temp.sid('a4')), 'la session d''un appareil n''est pas touchée');

-- Session de preuve inexistante.
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('ff')), false,
  'session de preuve inexistante : refus');

-- N3 : session de preuve créée il y a 3 minutes (mot de passe pourtant
-- récent) : ce n'est pas une session jetable tout juste ouverte, elle peut
-- être une connexion légitime en cours ; refus, sans y toucher.
select pg_temp.proof('ca', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
update auth.sessions set created_at = now() - interval '3 minutes' where id = pg_temp.sid('ca');
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('ca')), false,
  'N3 : session de preuve créée il y a 3 minutes : refus');
select ok(pg_temp.session_exists(pg_temp.sid('ca')), 'N3 : la session de 3 minutes n''est pas touchée');

-- N3 : session de preuve créée dans le futur : refus, sans y toucher.
select pg_temp.proof('cc', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
update auth.sessions set created_at = now() + interval '1 minute' where id = pg_temp.sid('cc');
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('cc')), false,
  'N3 : session de preuve datée dans le futur : refus');
select ok(pg_temp.session_exists(pg_temp.sid('cc')), 'N3 : la session datée dans le futur n''est pas touchée');

-- Preuve valable, mais session courante d'un autre compte, puis échue.
select pg_temp.proof('c5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('b1'), pg_temp.sid('c5')), false,
  'session courante d''un autre compte : refus');
select ok(not pg_temp.session_exists(pg_temp.sid('c5')), 'la preuve valable est consommée malgré le refus');
select pg_temp.proof('c6', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a9'), pg_temp.sid('c6')), false,
  'session courante échue (not_after dépassé) : refus');

select is((select count(*) from private.session_reauthentications), 0::bigint,
  'les appels refusés n''ont écrit aucune preuve');

-- -----------------------------------------------------------------------------
-- Révocation d'un autre appareil (compte sans MFA)
-- -----------------------------------------------------------------------------

-- Sans amr frais ni preuve : refus.
set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'sans amr récent ni preuve : révocation d''un autre appareil refusée');
reset role;

-- Preuve enregistrée pour une AUTRE session (a4) du même compte : refus
-- depuis a1.
select pg_temp.proof('c7', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a4'), pg_temp.sid('c7')), true,
  'preuve valable enregistrée pour la session a4');
set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select throws_ok($$ select pg_temp.revoke_named('A2') $$, '42501', 'opération non autorisée',
  'preuve d''une autre session du même compte : refus');
reset role;

-- Preuve de la session courante (a1) : acceptée.
select pg_temp.proof('c8', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '9 minutes', null);
select is(pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c8')), true,
  'mot de passe d''il y a 9 minutes sur une session jetable du compte : preuve enregistrée');
select ok(not pg_temp.session_exists(pg_temp.sid('c8')), 'la session de preuve est supprimée après succès');
select results_eq(
  $$ select user_id, reauthenticated_at from private.session_reauthentications where session_id = pg_temp.sid('a1') $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, now()) $$,
  'la preuve est datée de l''heure du serveur et rattachée au compte'
);

set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select lives_ok($$ select pg_temp.revoke_named('A2') $$,
  'preuve de la session courante de moins de 10 minutes : révocation d''un autre appareil acceptée');
reset role;
select results_eq(
  $$ select d.revoked_at is not null, pg_temp.session_exists(pg_temp.sid('a2'))
     from public.devices as d where d.name = 'A2' $$,
  $$ values (true, false) $$,
  'A2 est révoqué et sa session supprimée'
);

-- Preuve vieillie à 11 minutes : refus.
update private.session_reauthentications set reauthenticated_at = now() - interval '11 minutes'
where session_id = pg_temp.sid('a1');
set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select throws_ok($$ select pg_temp.revoke_named('A3') $$, '42501', 'opération non autorisée',
  'preuve d''il y a 11 minutes : refus');
reset role;

-- Preuve datée dans le futur (écriture directe du propriétaire, impossible
-- par l'enveloppe) : refus, sinon elle vaudrait preuve permanente.
update private.session_reauthentications set reauthenticated_at = now() + interval '1 hour'
where session_id = pg_temp.sid('a1');
set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select throws_ok($$ select pg_temp.revoke_named('A3') $$, '42501', 'opération non autorisée',
  'preuve datée dans le futur : refus');
reset role;

-- Nouvelle preuve : la ligne est rajeunie (upsert, une seule ligne).
update private.session_reauthentications set reauthenticated_at = now() - interval '11 minutes'
where session_id = pg_temp.sid('a1');
select pg_temp.proof('c9', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aal1', interval '0', null);
select pg_temp.record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), pg_temp.sid('c9'));
select results_eq(
  $$ select count(*), max(reauthenticated_at) from private.session_reauthentications
     where session_id = pg_temp.sid('a1') $$,
  $$ values (1::bigint, now()) $$,
  'une nouvelle preuve remplace la précédente (une ligne par session, heure du serveur)'
);
set local role authenticated;
select pg_temp.set_jwt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pg_temp.sid('a1'), 'aal1');
select lives_ok($$ select pg_temp.revoke_named('A3') $$,
  'preuve rajeunie : révocation acceptée');
reset role;

-- -----------------------------------------------------------------------------
-- Compte avec MFA vérifiée : la preuve exige un TOTP récent en aal2, et la
-- révocation un JWT aal2
-- -----------------------------------------------------------------------------

select pg_temp.proof('d1', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'aal1', interval '0', null);
select is(pg_temp.record('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), pg_temp.sid('d1')), false,
  'MFA vérifiée, preuve par mot de passe seul (sans ligne totp) : refus');
select ok(not pg_temp.session_exists(pg_temp.sid('d1')), 'la session de preuve refusée est supprimée (compte MFA)');

select pg_temp.proof('d2', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'aal1', interval '0', interval '0');
select is(pg_temp.record('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), pg_temp.sid('d2')), false,
  'MFA vérifiée, mot de passe et totp récents mais session de preuve aal1 : refus');

select pg_temp.proof('d3', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'aal2', interval '0', interval '11 minutes');
select is(pg_temp.record('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), pg_temp.sid('d3')), false,
  'MFA vérifiée, totp d''il y a 11 minutes : refus');

select is((select count(*) from private.session_reauthentications where session_id = pg_temp.sid('e1')), 0::bigint,
  'aucune preuve enregistrée pour le compte MFA après ces refus');

select pg_temp.proof('d4', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'aal2', interval '1 minute', interval '0');
select is(pg_temp.record('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), pg_temp.sid('d4')), true,
  'MFA vérifiée, mot de passe et totp récents en aal2 : preuve enregistrée');
select ok(not pg_temp.session_exists(pg_temp.sid('d4')), 'la session de preuve est supprimée après succès (compte MFA)');

set local role authenticated;
select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), 'aal1');
select throws_ok($$ select pg_temp.revoke_named('M2') $$, '42501', 'opération non autorisée',
  'MFA vérifiée, preuve récente mais JWT aal1 : refus');
select pg_temp.set_jwt('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pg_temp.sid('e1'), 'aal2');
select lives_ok($$ select pg_temp.revoke_named('M2') $$,
  'MFA vérifiée, preuve récente et JWT aal2 : révocation acceptée');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- Cascades
-- -----------------------------------------------------------------------------

-- Fin de la session (déconnexion par GoTrue) : la preuve disparaît.
delete from auth.sessions where id = pg_temp.sid('a1');
select is((select count(*) from private.session_reauthentications where session_id = pg_temp.sid('a1')),
  0::bigint, 'la preuve disparaît avec sa session (ON DELETE CASCADE)');

-- Suppression du compte : ses preuves disparaissent.
select pg_temp.proof('cb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aal1', interval '0', null);
select pg_temp.record('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pg_temp.sid('b1'), pg_temp.sid('cb'));
delete from auth.users where id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
select is((select count(*) from private.session_reauthentications
           where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  0::bigint, 'les preuves disparaissent avec le compte');

select * from finish();
rollback;
