-- =============================================================================
-- Tests de public.set_pseudo et du gel des pseudos (pgTAP) :
--   - droits : EXECUTE pour service_role seulement ; aucun client n'écrit le
--     pseudo, ni à la création du profil ni ensuite ;
--   - choix, changement, journal pseudo_changed sans le pseudo ;
--   - gel de 30 jours de l'ancien pseudo : refusé aux tiers (même erreur
--     qu'un pseudo pris), repris par son ancien titulaire, libre à échéance ;
--   - limitation : 5 changements par 24 h et par compte ;
--   - suppression du compte : son pseudo est gelé aussi ;
--   - pseudo pris et pseudo gelé : exactement la même erreur (code, message,
--     DETAIL vide), N2 ;
--   - verrous consultatifs sur l'ancien et le nouveau pseudo (N1) : garde-fou
--     sur la définition ;
--   - purge des réservations échues ; table privée inaccessible.
-- Validation du format : 011_pseudos.
--
-- Utilisateurs fictifs : A (aaaa…), B (bbbb…), C (cccc…), D (dddd…).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(41);

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd@example.test');
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Europe/Paris'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Europe/Paris');

-- Erreur complète d'un appel de set_pseudo : « code|message|detail », ou NULL
-- si l'appel réussit (annulé ensuite, sous-transaction).
create function pg_temp.set_pseudo_error(p_user_id uuid, p_pseudo text)
returns text
language plpgsql
as $$
declare
  v_state text;
  v_message text;
  v_detail text;
begin
  begin
    perform public.set_pseudo(p_user_id, p_pseudo);
    raise exception using errcode = 'P0001', message = 'accepté';
  exception
    when sqlstate 'P0001' then return null;
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_message = message_text, v_detail = pg_exception_detail;
      return v_state || '|' || v_message || '|' || coalesce(v_detail, '');
  end;
end;
$$;
grant execute on function pg_temp.set_pseudo_error(uuid, text) to service_role;

-- Appareils (décision du 2026-11-29) : changer un pseudo déjà choisi exige un
-- appareil vérifié du compte. A, B et C en ont un ; C a aussi un appareil non
-- vérifié, un révoqué et un détaché, pour les refus.
insert into auth.sessions (id, user_id) values
  ('0e0aaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('0e0bbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  ('0e0ccccc-0000-4000-8000-000000000001', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
  ('0e0ccccc-0000-4000-8000-000000000002', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
  ('0e0ccccc-0000-4000-8000-000000000003', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
  ('0e0ccccc-0000-4000-8000-000000000004', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
create function pg_temp.add_device(p_id uuid, p_user_id uuid, p_session_id uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('session_id', p_session_id)::text, true);
  insert into public.devices (id, user_id, name, platform, session_id) values (p_id, p_user_id, 'Appareil', 'web', p_session_id);
  perform set_config('request.jwt.claims', '', true);
end;
$$;
select pg_temp.add_device('0daaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '0e0aaaaa-0000-4000-8000-000000000001');
select pg_temp.add_device('0dbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '0e0bbbbb-0000-4000-8000-000000000001');
select pg_temp.add_device('0dcccccc-0000-4000-8000-000000000001', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', '0e0ccccc-0000-4000-8000-000000000001');
select pg_temp.add_device('0dcccccc-0000-4000-8000-000000000002', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', '0e0ccccc-0000-4000-8000-000000000002');
select pg_temp.add_device('0dcccccc-0000-4000-8000-000000000003', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', '0e0ccccc-0000-4000-8000-000000000003');
select pg_temp.add_device('0dcccccc-0000-4000-8000-000000000004', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', '0e0ccccc-0000-4000-8000-000000000004');
select public.mark_device_verified(user_id, session_id) from public.devices
where id in ('0daaaaaa-0000-4000-8000-000000000001', '0dbbbbbb-0000-4000-8000-000000000001', '0dcccccc-0000-4000-8000-000000000001', '0dcccccc-0000-4000-8000-000000000003', '0dcccccc-0000-4000-8000-000000000004');
-- …03 vérifié puis révoqué ; …04 vérifié puis détaché (déconnexion) ; …02 jamais vérifié.
update public.devices set revoked_at = now() where id = '0dcccccc-0000-4000-8000-000000000003';
delete from auth.sessions where id = '0e0ccccc-0000-4000-8000-000000000004';

-- Pseudo actuel d'un compte (lecture en propriétaire de la base).
create function pg_temp.pseudo_of(p_user_id uuid)
returns text
language sql
as $$
  select pseudo::text from public.profiles where user_id = p_user_id;
$$;

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'set_pseudo', array['uuid', 'text', 'uuid'], 'anon', array[]::text[],
  'anon n''a pas EXECUTE sur set_pseudo');
select function_privs_are('public', 'set_pseudo', array['uuid', 'text', 'uuid'], 'authenticated', array[]::text[],
  'authenticated n''a pas EXECUTE sur set_pseudo');
select function_privs_are('public', 'set_pseudo', array['uuid', 'text', 'uuid'], 'service_role', array['EXECUTE'],
  'service_role (action serveur) a EXECUTE sur set_pseudo');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok(
  $$ select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', '0e0aaaaa-0000-4000-8000-000000000001') $$,
  '42501', null,
  'un utilisateur connecté ne peut pas appeler set_pseudo, même pour lui-même'
);
select throws_ok(
  $$ update public.profiles set pseudo = 'alice' $$,
  '42501', null,
  'un utilisateur connecté ne peut pas écrire son pseudo directement'
);
select throws_ok(
  $$ select count(*) from private.released_pseudos $$,
  '42501', null,
  'un utilisateur connecté ne lit pas les pseudos gelés'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- Choix, changement, journal
-- -----------------------------------------------------------------------------

set local role service_role;
select lives_ok($$ select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', '0e0aaaaa-0000-4000-8000-000000000001') $$,
  'l''action serveur choisit le premier pseudo d''un compte');
select throws_ok($$ select count(*) from private.released_pseudos $$, '42501', null,
  'service_role lui-même ne lit pas les pseudos gelés (accès par fonctions seulement)');
reset role;

select is(pg_temp.pseudo_of('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'alice', 'le pseudo choisi est enregistré');
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'pseudo_changed' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'le choix du pseudo est journalisé (acteur et cible : le compte)'
);
select is_empty(
  $$ select column_name from information_schema.columns
     where table_schema = 'audit' and table_name = 'audit_log'
       and data_type in ('text', 'character varying', 'character', 'json', 'jsonb') $$,
  'le journal n''a aucune colonne texte : le pseudo n''y est jamais écrit en clair'
);

set local role service_role;
select lives_ok($$ select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', '0e0aaaaa-0000-4000-8000-000000000001') $$,
  'redonner le même pseudo est sans effet et sans erreur');
reset role;
select is(
  (select count(*) from audit.audit_log where action = 'pseudo_changed'),
  1::bigint,
  'redonner le même pseudo n''est pas journalisé'
);

-- A passe de alice à alice2 : alice est gelé au profit de A.
set local role service_role;
select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice2', '0e0aaaaa-0000-4000-8000-000000000001');
reset role;
select results_eq(
  $$ select pseudo::text, released_by, released_at from private.released_pseudos $$,
  $$ values ('alice', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, now()) $$,
  'l''ancien pseudo est gelé au profit de son ancien titulaire, à l''heure du serveur'
);

-- -----------------------------------------------------------------------------
-- Gel : refusé aux tiers, repris par l'ancien titulaire
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice', '0e0bbbbb-0000-4000-8000-000000000001') $$,
  '23505', 'pseudo indisponible',
  'un tiers ne peut pas prendre un pseudo gelé (23505, « pseudo indisponible »)');
select throws_ok($$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice2', '0e0bbbbb-0000-4000-8000-000000000001') $$,
  '23505', 'pseudo indisponible',
  'un tiers ne peut pas prendre un pseudo en usage (même code, même message)');
select is(pg_temp.set_pseudo_error('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice'),
  '23505|pseudo indisponible|',
  'N2 : pseudo gelé : code, message et DETAIL vide');
select is(pg_temp.set_pseudo_error('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice2'),
  pg_temp.set_pseudo_error('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice'),
  'N2 : pseudo pris : erreur strictement identique à celle d''un pseudo gelé (aucun DETAIL de contrainte)');
select lives_ok($$ select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', '0e0aaaaa-0000-4000-8000-000000000001') $$,
  'l''ancien titulaire reprend son pseudo gelé');
reset role;
select results_eq(
  $$ select pseudo::text, released_by from private.released_pseudos order by pseudo $$,
  $$ values ('alice2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'à la reprise, la réservation disparaît et le pseudo quitté (alice2) est gelé à son tour'
);

-- Fin du gel : une seconde avant, encore refusé ; à l'échéance, libre.
update private.released_pseudos set released_at = now() - private.pseudo_freeze_duration() + interval '1 second'
where pseudo = 'alice2';
set local role service_role;
select throws_ok($$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice2', '0e0bbbbb-0000-4000-8000-000000000001') $$,
  '23505', null,
  'une seconde avant la fin du gel de 30 jours, le pseudo reste refusé aux tiers');
reset role;
update private.released_pseudos set released_at = now() - private.pseudo_freeze_duration()
where pseudo = 'alice2';
set local role service_role;
select lives_ok($$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice2', '0e0bbbbb-0000-4000-8000-000000000001') $$,
  'à la fin du gel de 30 jours, un tiers peut prendre le pseudo');
reset role;
select is(
  (select count(*) from private.released_pseudos where pseudo = 'alice2'),
  0::bigint,
  'la réservation échue disparaît quand le pseudo est repris'
);

-- -----------------------------------------------------------------------------
-- Erreurs
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Chloe', '0e0ccccc-0000-4000-8000-000000000001') $$,
  '23514', null, 'un pseudo hors du domaine (majuscule) est refusé');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', null, '0e0ccccc-0000-4000-8000-000000000001') $$,
  '22023', null, 'un pseudo NULL est refusé');
select throws_ok($$ select public.set_pseudo('99999999-9999-4999-8999-999999999999', 'personne') $$,
  'P0002', null, 'un compte sans profil est refusé');

-- -----------------------------------------------------------------------------
-- Limitation : 5 changements par 24 h et par compte
-- -----------------------------------------------------------------------------

-- -----------------------------------------------------------------------------
-- Changer un pseudo déjà choisi exige un appareil vérifié
-- -----------------------------------------------------------------------------

select lives_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe0') $$,
  'le premier choix du pseudo est permis sans appareil vérifié (inscription)');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe00') $$,
  '42501', 'opération non autorisée',
  'changer un pseudo déjà choisi sans appareil est refusé (42501 générique)');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe00',
                                              '0e0ccccc-0000-4000-8000-000000000002') $$,
  '42501', 'opération non autorisée',
  'changer un pseudo depuis un appareil non vérifié est refusé');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe00',
                                              '0e0ccccc-0000-4000-8000-000000000003') $$,
  '42501', 'opération non autorisée',
  'changer un pseudo depuis un appareil vérifié puis révoqué est refusé');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe00',
                                              '0e0ccccc-0000-4000-8000-000000000004') $$,
  '42501', 'opération non autorisée',
  'changer un pseudo depuis un appareil vérifié mais détaché (session supprimée) est refusé');
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe00', '0e0aaaaa-0000-4000-8000-000000000001') $$,
  '42501', 'opération non autorisée',
  'changer un pseudo avec l''appareil vérifié d''un autre compte est refusé');
reset role;
select is((select pseudo::text from public.profiles where user_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'), 'chloe0',
  'les changements refusés n''ont pas modifié le pseudo');
set local role service_role;

-- C : 5 changements acceptés (le 5e déclenche le verrou), le 6e refusé.
select lives_ok(
  $$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe' || n, '0e0ccccc-0000-4000-8000-000000000001') from generate_series(1, 4) as n $$,
  '5 choix ou changements de pseudo dans la journée sont acceptés (chloe0 puis chloe1 à chloe4)'
);
select throws_ok($$ select public.set_pseudo('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe6', '0e0ccccc-0000-4000-8000-000000000001') $$,
  '23514', null, 'le 6e changement de pseudo en 24 h est refusé');
reset role;
select is(pg_temp.pseudo_of('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), 'chloe4',
  'le changement refusé n''a pas modifié le pseudo');
select is(
  (select locked_until from private.auth_attempts
   where action = 'pseudo_change' and subject_kind = 'identifier'
     and subject_hash = sha256(uuid_send('cccccccc-cccc-4ccc-8ccc-cccccccccccc'::uuid))),
  now() + interval '24 hours',
  'le verrou de débit porte sur le compte (empreinte SHA-256 de son identifiant) et dure 24 h'
);

-- -----------------------------------------------------------------------------
-- Suppression du compte et purge
-- -----------------------------------------------------------------------------

-- D prend « dora » puis supprime son compte (cascade depuis auth.users).
set local role service_role;
select public.set_pseudo('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'dora');
reset role;
delete from auth.users where id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
set local role service_role;
select throws_ok($$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'dora', '0e0bbbbb-0000-4000-8000-000000000001') $$,
  '23505', null,
  'le pseudo d''un compte supprimé est gelé : aucun tiers ne le reprend aussitôt');

-- Purge : seules les réservations échues disparaissent.
reset role;
update private.released_pseudos set released_at = now() - private.pseudo_freeze_duration() - interval '1 second'
where pseudo = 'chloe1';
set local role service_role;
select is(private.purge_released_pseudos(), 1::bigint,
  'la purge supprime les seules réservations échues');
reset role;

-- N1 : garde-fou sur les définitions. Un vrai test de concurrence exigerait
-- deux sessions (dblink) voyant des données validées, ce qu'une transaction
-- de test annulée ne permet pas.
-- strpos (sous-chaîne exacte) plutôt qu'une expression régulière : rien à
-- échapper.
select ok(
  strpos(pg_get_functiondef('public.set_pseudo(uuid, text, uuid)'::regprocedure),
         'perform private.lock_pseudos(array[v_current_pseudo, v_pseudo::text])') > 0
  and strpos(pg_get_functiondef('private.profiles_release_pseudo()'::regprocedure),
             'perform private.lock_pseudos(array[old.pseudo::text])') > 0
  and strpos(pg_get_functiondef('private.lock_pseudos(text[])'::regprocedure), 'order by x.pseudo') > 0
  and strpos(pg_get_functiondef('private.lock_pseudos(text[])'::regprocedure),
             'pg_advisory_xact_lock(pg_catalog.hashtextextended(v_pseudo, 0))') > 0,
  'N1 : set_pseudo et la suppression de profil verrouillent l''ancien et le nouveau pseudo, dans un ordre trié'
);
select ok(
  position('lock_pseudos' in pg_get_functiondef('public.set_pseudo(uuid, text, uuid)'::regprocedure))
    < position('released_pseudos' in pg_get_functiondef('public.set_pseudo(uuid, text, uuid)'::regprocedure)),
  'N1 : le verrou est pris avant tout contrôle de gel'
);

select * from finish();

rollback;
