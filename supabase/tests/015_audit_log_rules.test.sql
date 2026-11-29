-- =============================================================================
-- Tests complémentaires de audit.audit_log (pgTAP) :
--   - created_at toujours à l'heure du serveur pour les écritures de l'API
--     (aucun rôle de l'API ne peut fournir la date) ;
--   - UPDATE, DELETE et TRUNCATE refusés à service_role et authenticated ;
--     UPDATE refusé même sur une ligne échue ;
--   - purge des seules lignes de plus d'un an, à la seconde près ;
--   - suppression d'un compte dans auth.users (comme le fait Supabase Auth) :
--     elle aboutit (aucun trigger ne la bloque) et conserve le journal.
--
-- Utilisateur fictif : A (aaaa…), avec profil, clés, sauvegarde et appareil.
-- Transaction annulée à la fin : la suppression du compte est annulée aussi.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(22);

-- -----------------------------------------------------------------------------
-- Arrange : A crée son compte comme le fera l'application (événements journalisés)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}',
  true
);
insert into public.profiles (user_id, timezone)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris');
-- Ordre réel de l'inscription : l'appareil (non vérifié), puis le premier jeu
-- de clés et sa sauvegarde (amorçage), puis la vérification de l'appareil par
-- l'action serveur (défi signé), et enfin le reste (fuseau).
insert into public.devices (user_id, name, platform, session_id)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur', 'web', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
insert into public.user_keys (user_id, enc_public_key, sign_public_key)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
select id, decode('01' || repeat('00', 168), 'hex'),
       '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'
from public.user_keys;
reset role;
-- service_role n'a aucun droit sur la table : l'identifiant est relu ici.
create temporary table a_device as select session_id as id from public.devices;
grant select on a_device to service_role;
set local role service_role;
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id) from a_device;
reset role;
set local role authenticated;
update public.profiles set timezone_pending = 'Asia/Tokyo';
reset role;

-- Connexion réussie journalisée par une action serveur.
set local role service_role;
create temporary table sign_in_event as
  select private.record_audit_event('sign_in_succeeded', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null) as id;
reset role;

-- -----------------------------------------------------------------------------
-- Date du serveur
-- -----------------------------------------------------------------------------

select is(
  (select created_at from audit.audit_log where id = (select id from sign_in_event)),
  now(),
  'record_audit_event date l''événement à l''heure du serveur'
);
select results_eq(
  $$ select count(*), bool_and(created_at = now()) from audit.audit_log
     where actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values (6::bigint, true) $$,
  'les événements écrits en base (clés, sauvegarde, appareil, vérification, fuseau, connexion) sont datés par le serveur'
);

-- Défense en profondeur : le trigger refuserait aussi, mais aucun droit ne
-- doit exister en amont.
select ok(
  not exists (
    select 1
    from unnest(array['anon', 'authenticated', 'service_role']) as r (role_name),
         unnest(array['insert', 'update', 'delete', 'truncate']) as p (privilege)
    where has_table_privilege(r.role_name, 'audit.audit_log', p.privilege)
  ),
  'aucun rôle de l''API n''a INSERT, UPDATE, DELETE ni TRUNCATE sur le journal'
);

set local role service_role;
select throws_ok(
  $$ insert into audit.audit_log (action, created_at) values ('sign_out', now() - interval '2 years') $$,
  '42501', null,
  'service_role ne peut pas insérer une ligne datée par lui (ni antidatée pour être purgée)'
);
select throws_ok(
  $$ update audit.audit_log set created_at = now() - interval '2 years' $$,
  '42501', null,
  'service_role ne peut pas antidater une ligne'
);
select throws_ok('delete from audit.audit_log', '42501', null,
  'service_role ne peut pas supprimer de ligne directement');
select throws_ok('truncate audit.audit_log', '42501', null,
  'service_role ne peut pas vider le journal');
reset role;

set local role authenticated;
select throws_ok(
  $$ insert into audit.audit_log (action, created_at) values ('sign_out', now() - interval '2 years') $$,
  '42501', null,
  'authenticated ne peut pas écrire dans le journal'
);
select throws_ok($$ update audit.audit_log set action = 'sign_out' $$, '42501', null,
  'authenticated ne peut pas modifier le journal');
select throws_ok('delete from audit.audit_log', '42501', null,
  'authenticated ne peut pas supprimer de ligne du journal');
select throws_ok('truncate audit.audit_log', '42501', null,
  'authenticated ne peut pas vider le journal');
select throws_ok('select * from audit.audit_log', '42501', null,
  'authenticated ne peut pas lire le journal');
reset role;

-- -----------------------------------------------------------------------------
-- Purge : plus d'un an seulement, à la seconde près
-- -----------------------------------------------------------------------------

-- Le propriétaire de la table lui-même ne peut pas antidater une insertion.
insert into audit.audit_log (id, action, created_at)
values ('0e000000-0000-7000-8000-0000000000ff', 'sign_out', now() - interval '2 years');
select is(
  (select created_at from audit.audit_log where id = '0e000000-0000-7000-8000-0000000000ff'),
  now(),
  'le propriétaire de la table ne peut pas antidater une insertion (created_at imposé par trigger)'
);

-- Lignes datées par le propriétaire de la table, trigger set_created_at
-- désactivé le temps de l'arrange (seul moyen de simuler le passage du temps).
alter table audit.audit_log disable trigger set_created_at;
insert into audit.audit_log (id, action, created_at) values
  ('0e000000-0000-7000-8000-000000000001', 'sign_out', now() - private.audit_retention() - interval '1 second'),
  ('0e000000-0000-7000-8000-000000000002', 'sign_out', now() - private.audit_retention()),
  ('0e000000-0000-7000-8000-000000000003', 'sign_out', now() - private.audit_retention() + interval '1 second'),
  ('0e000000-0000-7000-8000-000000000004', 'sign_out', now() - private.audit_retention() - interval '1 day');
alter table audit.audit_log enable trigger set_created_at;

select throws_ok(
  $$ update audit.audit_log set action = 'sign_in_succeeded' where id = '0e000000-0000-7000-8000-000000000001' $$,
  '42501', null,
  'même une ligne échue n''est pas modifiable, par le propriétaire de la table'
);
select throws_ok(
  $$ delete from audit.audit_log where id in ('0e000000-0000-7000-8000-000000000001', '0e000000-0000-7000-8000-000000000003') $$,
  '42501', null,
  'une suppression qui inclut une ligne non échue est refusée en bloc'
);
select lives_ok(
  $$ delete from audit.audit_log where id = '0e000000-0000-7000-8000-000000000004' $$,
  'le propriétaire de la table peut supprimer une ligne échue (purge manuelle)'
);

set local role service_role;
select is(private.purge_audit_log(), 1::bigint,
  'la purge supprime la ligne âgée d''un an et une seconde, et elle seule');
reset role;

select results_eq(
  $$ select id from audit.audit_log where id::text like '0e000000-%' order by id $$,
  $$ values ('0e000000-0000-7000-8000-000000000002'::uuid), ('0e000000-0000-7000-8000-000000000003'::uuid),
            ('0e000000-0000-7000-8000-0000000000ff'::uuid) $$,
  'les lignes âgées d''exactement un an, ou de moins, sont conservées'
);

-- -----------------------------------------------------------------------------
-- Suppression du compte par Supabase Auth
-- -----------------------------------------------------------------------------

-- Pourquoi pas « set role supabase_auth_admin » : le rôle postgres qui lance
-- les tests n'en est pas membre (refusé en local). La suppression est faite
-- par postgres, qui a DELETE sur auth.users ; le résultat est le même que
-- pour Supabase Auth, car Postgres exécute les actions des clés étrangères
-- (ON DELETE CASCADE, SET NULL) avec les droits du propriétaire de la table
-- qui référence, quel que soit le rôle à l'origine de la suppression.
select lives_ok(
  $$ delete from auth.users where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  'la suppression d''un compte complet (profil, clés, sauvegarde, appareil, session) aboutit'
);

select results_eq(
  $$ select (select count(*) from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            (select count(*) from public.user_keys where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            (select count(*) from public.user_key_backups),
            (select count(*) from public.devices where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            (select count(*) from auth.sessions where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'la suppression du compte efface en cascade ses données'
);
select is(
  (select count(*) from audit.audit_log where actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  6::bigint,
  'les lignes du journal du compte supprimé sont conservées jusqu''à leur purge'
);
select is(
  (select count(*) from audit.audit_log where action = 'device_revoked'),
  0::bigint,
  'la suppression du compte ne fabrique pas d''événement de révocation'
);

select * from finish();

rollback;
