-- =============================================================================
-- Tests du visiteur anonyme (pgTAP) : aucun accès, ni en lecture ni en
-- écriture, aux tables de l'étape 3 (profiles, user_keys, user_key_backups,
-- devices) et de l'étape 4a (contact_invitations, contacts, vue
-- contact_profiles ; vérification des contacts en 4c), aucune fonction
-- service_role exécutable, et aucune
-- fonction des schémas private et audit exécutable par anon (CLAUDE.md,
-- règles 4 et 14).
--
-- Les fonctions sont énumérées depuis pg_proc : une fonction ajoutée par une
-- migration future est couverte sans modifier ce fichier.
--
-- Utilisateurs fictifs : A (aaaa…), et B (bbbb…), contact de A et auteur
-- d'une invitation en attente vers A (étape 4a). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(40);

-- Arrange : un compte complet (profil, clés, sauvegarde, appareil), pour que
-- chaque refus porte sur des lignes existantes et pas sur une table vide.
insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris');
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('00', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}');
-- L'appareil naît lié à la session de la « requête » (claim session_id).
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
-- Étape 4a : B, contact de A (les deux sens), et C, auteur d'une invitation
-- en attente vers A (écritures directes du propriétaire de la base).
insert into auth.users (id, email) values
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'Europe/Paris'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe', 'Europe/Paris');
insert into public.contacts (owner_id, contact_id) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
insert into public.contact_invitations (id, inviter_id, invitee_id) values
  ('0c0c0c0c-0000-7000-8000-000000000001', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

-- Un jeton anonyme (clé anon) porte le rôle anon et aucun sub.
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);

-- -----------------------------------------------------------------------------
-- public.profiles
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.profiles', '42501', null,
  'anon ne lit pas les profils');
select throws_ok(
  $$ insert into public.profiles (user_id, pseudo, timezone)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'intrus', 'Europe/Paris') $$,
  '42501', null, 'anon ne crée pas de profil');
select throws_ok($$ update public.profiles set pseudo = 'intrus' $$, '42501', null,
  'anon ne modifie pas les profils');
select throws_ok('delete from public.profiles', '42501', null,
  'anon ne supprime pas les profils');

-- -----------------------------------------------------------------------------
-- public.user_keys
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.user_keys', '42501', null,
  'anon ne lit pas les clés publiques');
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null, 'anon ne publie pas de clés');
select throws_ok($$ update public.user_keys set superseded_at = now() $$, '42501', null,
  'anon ne modifie pas les clés publiques');
select throws_ok('delete from public.user_keys', '42501', null,
  'anon ne supprime pas les clés publiques');

-- -----------------------------------------------------------------------------
-- public.user_key_backups
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.user_key_backups', '42501', null,
  'anon ne lit pas les sauvegardes chiffrées');
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     values ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('ff', 168), 'hex'),
             '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"00000000000000000000000000000000"}') $$,
  '42501', null, 'anon ne dépose pas de sauvegarde');
select throws_ok(
  $$ update public.user_key_backups set encrypted_private_key_backup = decode('01' || repeat('ff', 168), 'hex') $$,
  '42501', null, 'anon n''écrase pas une sauvegarde');
select throws_ok('delete from public.user_key_backups', '42501', null,
  'anon ne supprime pas les sauvegardes');

-- -----------------------------------------------------------------------------
-- public.devices
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.devices', '42501', null,
  'anon ne lit pas les appareils');
select throws_ok(
  $$ insert into public.devices (user_id, name, platform)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Intrus', 'web') $$,
  '42501', null, 'anon n''ajoute pas d''appareil');
select throws_ok($$ update public.devices set revoked_at = now() $$, '42501', null,
  'anon ne révoque pas d''appareil');
select throws_ok('delete from public.devices', '42501', null,
  'anon ne supprime pas d''appareil');

-- -----------------------------------------------------------------------------
-- public.set_pseudo et public.mark_device_verified (réservées à service_role)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'intrus') $$,
  '42501', null,
  'anon ne peut pas appeler set_pseudo (exposée par l''API, mais réservée à service_role)'
);
select throws_ok(
  $$ select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1') $$,
  '42501', null,
  'anon ne peut pas appeler mark_device_verified (réservée à service_role)'
);

-- -----------------------------------------------------------------------------
-- Étape 4a : public.contact_invitations, public.contacts, public.contact_profiles
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.contact_invitations', '42501', null,
  'anon ne lit pas les invitations de contact');
select throws_ok(
  $$ insert into public.contact_invitations (inviter_id, invitee_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  '42501', null, 'anon ne crée pas d''invitation');
select throws_ok($$ update public.contact_invitations set status = 'accepted' $$, '42501', null,
  'anon n''accepte pas une invitation en la modifiant');
select throws_ok('delete from public.contact_invitations', '42501', null,
  'anon ne supprime pas d''invitation');
select throws_ok('select * from public.contacts', '42501', null,
  'anon ne lit pas les contacts');
select throws_ok(
  $$ insert into public.contacts (owner_id, contact_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  '42501', null, 'anon ne crée pas de contact');
select throws_ok($$ update public.contacts set created_at = now() $$, '42501', null,
  'anon ne modifie pas les contacts');
select throws_ok('delete from public.contacts', '42501', null,
  'anon ne retire pas de contact');
select throws_ok('select * from public.contact_profiles', '42501', null,
  'anon ne lit pas les profils des contacts (vue contact_profiles)');

-- Fonctions des contacts (réservées à service_role).
select throws_ok(
  $$ select public.send_contact_invitation('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', null, 'chloe') $$,
  '42501', null, 'anon ne peut pas appeler send_contact_invitation');
select throws_ok(
  $$ select public.accept_contact_invitation('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '0c0c0c0c-0000-7000-8000-000000000001') $$,
  '42501', null, 'anon ne peut pas appeler accept_contact_invitation');
select throws_ok(
  $$ select public.decline_contact_invitation('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '0c0c0c0c-0000-7000-8000-000000000001') $$,
  '42501', null, 'anon ne peut pas appeler decline_contact_invitation');
select throws_ok(
  $$ select public.remove_contact('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') $$,
  '42501', null, 'anon ne peut pas appeler remove_contact');
-- Étape 4c : vérification signée des clés d'un contact.
select throws_ok(
  $$ select public.set_contact_verification('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
       '0bbbbbbb-0000-7000-8000-000000000001', decode(repeat('5a', 64), 'hex')) $$,
  '42501', null, 'anon ne peut pas appeler set_contact_verification');
select throws_ok(
  $$ update public.contacts set verified_key_id = null, verification_signature = null, verified_at = null $$,
  '42501', null, 'anon ne modifie pas la vérification des contacts');

reset role;

select results_eq(
  $$ select (select count(*) from public.contacts),
            (select count(*) from public.contact_invitations where status = 'pending'),
            (select count(*) from audit.audit_log where action::text like 'contact_%') $$,
  $$ values (2::bigint, 1::bigint, 0::bigint) $$,
  'aucun contact ni aucune invitation n''a été lu, créé, modifié ou supprimé par anon'
);

-- Les refus ci-dessus n'ont rien changé (contrôle en tant que propriétaire).
select results_eq(
  $$ select (select count(*) from public.profiles where pseudo = 'alice'),
            (select count(*) from public.user_keys where superseded_at is null),
            (select count(*) from public.user_key_backups),
            (select count(*) from public.devices where revoked_at is null) $$,
  $$ values (1::bigint, 1::bigint, 1::bigint, 1::bigint) $$,
  'aucune ligne n''a été lue, modifiée ni supprimée par anon'
);

-- -----------------------------------------------------------------------------
-- Fonctions des schémas private et audit
-- -----------------------------------------------------------------------------

-- Liste de toutes les fonctions des deux schémas, avec un appel prêt à
-- l'emploi. Pourquoi des sous-requêtes « (select null::type) » : un argument
-- NULL constant permettrait au planificateur de court-circuiter une fonction
-- STRICT sans jamais vérifier le droit EXECUTE.
create temporary view project_private_function as
  select p.oid,
         format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as name,
         format(
           'select %I.%I(%s)', n.nspname, p.proname,
           coalesce(
             (select string_agg(format('(select null::%s)', format_type(t.type_oid, null)), ', ' order by t.position)
              from unnest(p.proargtypes::oid[]) with ordinality as t (type_oid, position)),
             ''
           )
         ) as call
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('private', 'audit')
    and p.prokind = 'f';

select cmp_ok(
  (select count(*) from project_private_function),
  '>=', 17::bigint,
  'les fonctions de private et audit sont bien énumérées (garde-fou du test lui-même)'
);

select is_empty(
  $$ select name from project_private_function where has_function_privilege('anon', oid, 'execute') $$,
  'anon n''a le droit EXECUTE sur aucune fonction de private ni audit'
);

-- Appel réel de chaque fonction par anon. USAGE sur les schémas est accordé
-- dans cette transaction (annulée) pour isoler le droit EXECUTE de la
-- fonction : sans cela, le refus d'accès au schéma masquerait un GRANT
-- EXECUTE fautif. Renvoie les fonctions dont l'appel n'est PAS refusé par
-- 42501 (insufficient_privilege), avec le code d'erreur obtenu.
create function pg_temp.functions_callable_by_anon()
returns setof text
language plpgsql
as $$
declare
  v_function record;
begin
  for v_function in select name, call from project_private_function order by name loop
    begin
      set local role anon;
      execute v_function.call;
      reset role;
      return next v_function.name || ' : appel accepté';
    exception
      when insufficient_privilege then
        null; -- refus attendu ; le rôle est rétabli avec la sous-transaction
      when others then
        return next v_function.name || ' : ' || sqlstate;
    end;
  end loop;
end;
$$;

grant usage on schema private, audit to anon;

select is_empty(
  'select * from pg_temp.functions_callable_by_anon()',
  'chaque fonction de private et audit refuse l''appel d''anon (42501), même avec USAGE sur le schéma'
);

revoke usage on schema private, audit from anon;

-- Sans ce droit ajouté, le schéma lui-même est déjà refusé (configuration réelle).
set local role anon;
select throws_ok(
  'select private.uuid_generate_v7()',
  '42501', null,
  'anon ne peut même pas référencer le schéma private'
);
reset role;

-- Liste blanche : seules ces fonctions internes sont exécutables par
-- authenticated. Un GRANT ajouté plus tard fait échouer ce test, pour qu'il
-- soit relu (et ce fichier mis à jour) délibérément.
select set_eq(
  $$ select name from project_private_function where has_function_privilege('authenticated', oid, 'execute') $$,
  array[
    -- B1 : appelée par les politiques RLS des données sensibles.
    'private.current_session_is_active_device()',
    -- N7 : amorçage du premier jeu de clés (politiques de user_keys et user_key_backups).
    'private.current_session_may_bootstrap_keys(p_max_key_sets integer)',
    -- N7 : révocation de son propre appareil non vérifié (politique de lecture de devices).
    'private.request_device_id()',
    -- Étape 4a : profils des contacts (user_id et pseudo), vue security_invoker contact_profiles.
    'private.visible_contact_profiles()',
    -- Étape 4a (N1) : éligibilité de l'invitant d'une invitation reçue (politique RLS).
    'private.received_invitation_inviter_is_invitable(p_inviter_id uuid)',
    'private.effective_timezone(p_timezone text, p_timezone_pending text, p_timezone_effective_at timestamp with time zone)',
    'private.is_iana_timezone(p_name text)',
    'private.uuid_generate_v7()'
  ],
  'authenticated n''exécute que les fonctions internes prévues (liste blanche)'
);

select * from finish();

rollback;
