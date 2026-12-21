-- =============================================================================
-- Tests de la règle « session liée à un appareil actif » (B1, pgTAP) :
--   - private.current_session_is_active_device() : vraie seulement pour une
--     session existante, du bon compte, non échue (not_after, et durée de
--     vie de Lueur : 90 jours au plus, 30 jours sans renouvellement au plus,
--     ADR 0050 ; cas détaillés dans 055_session_lifetime), liée à un
--     appareil non révoqué ET vérifié (N7) ;
--   - une session sans appareil ne lit ni n'écrit aucune donnée sensible
--     (sauvegarde, appareils, publication de clés), mais peut enregistrer son
--     premier appareil (RETURNING compris) ; l'accès n'est ouvert qu'une fois
--     cet appareil vérifié (public.mark_device_verified) ;
--   - un appareil révoqué perd l'accès immédiatement, alors que son JWT est
--     toujours valable ;
--   - jeton sans session, session d'un autre compte : aucun accès, aucun
--     enregistrement ;
--   - session détachée par GoTrue : plus d'accès ; détachement manuel refusé ;
--   - appareil enregistré mais non vérifié (N7) : ne lit que sa propre ligne
--     jusqu'à public.mark_device_verified ;
--   - modification du profil (demande de fuseau) depuis une session sans
--     appareil, un appareil révoqué ou non vérifié : refusée (N3) ;
--   - la révocation supprime la session ET ses refresh tokens (cascade, N5).
--
-- Utilisateurs fictifs : A (aaaa…), sessions a1 (appareil d1), a2 (sans
-- appareil), a3 (appareil d3, révoqué en cours de test), a4 (appareil d4,
-- déconnecté en cours de test) ; B (bbbb…), session b1 (appareil db).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(30);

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
  ('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
-- Refresh tokens de GoTrue (user_id en texte, comme dans le schéma auth).
insert into auth.refresh_tokens (token, user_id, session_id, revoked) values
  ('rt-a3-1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', false),
  ('rt-a3-2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3', true),
  ('rt-a1-1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', false);

select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select set_config('request.jwt.claims', '{"session_id":"a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Téléphone volé', 'web',
   'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3');
select set_config('request.jwt.claims', '{"session_id":"a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Tablette', 'web',
   'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4');
select set_config('request.jwt.claims', '{"session_id":"b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
select set_config('request.jwt.claims', '', true);
-- Appareils vérifiés par l'action serveur (N7).
select public.mark_device_verified(user_id, session_id) from public.devices;

insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('aa', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');

-- Joue le rôle authenticated avec le JWT de A sur la session donnée (NULL :
-- jeton sans session). amr récent : l'authentification récente n'est pas
-- en cause dans ce fichier.
create function pg_temp.as_a(p_session_id text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_strip_nulls(json_build_object(
      'sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated', 'aal', 'aal1',
      'session_id', p_session_id,
      'amr', json_build_array(json_build_object('method', 'password', 'timestamp', extract(epoch from now())::bigint))
    ))::text,
    true
  );
$$;
grant execute on function pg_temp.as_a(text) to authenticated;

-- Nombre de lignes visibles par la requête en cours, par table sensible.
create function pg_temp.visible_counts()
returns table (backups bigint, devices bigint)
language sql
as $$
  select (select count(*) from public.user_key_backups), (select count(*) from public.devices);
$$;
grant execute on function pg_temp.visible_counts() to authenticated;

-- Demande un changement de fuseau et renvoie le nombre de profils modifiés
-- (la RLS filtre en silence : 0 si refusé).
create function pg_temp.request_timezone_change()
returns bigint
language plpgsql
as $f$
declare
  v_count bigint;
begin
  update public.profiles set timezone_pending = 'Asia/Tokyo';
  get diagnostics v_count = row_count;
  return v_count;
end;
$f$;
grant execute on function pg_temp.request_timezone_change() to authenticated;

set local role authenticated;

-- -----------------------------------------------------------------------------
-- Appareil actif : accès normal
-- -----------------------------------------------------------------------------

select pg_temp.as_a('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is(private.current_session_is_active_device(), true,
  'session liée à un appareil actif : la fonction renvoie vrai');
select results_eq('select * from pg_temp.visible_counts()', $$ values (1::bigint, 3::bigint) $$,
  'depuis un appareil actif, A lit sa sauvegarde et ses appareils');

-- -----------------------------------------------------------------------------
-- Session sans appareil (a2)
-- -----------------------------------------------------------------------------

select pg_temp.as_a('a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2');
select is(private.current_session_is_active_device(), false,
  'session sans appareil : la fonction renvoie faux');
select results_eq('select * from pg_temp.visible_counts()', $$ values (0::bigint, 0::bigint) $$,
  'session sans appareil : aucune sauvegarde ni aucun appareil lisible');
select is(pg_temp.request_timezone_change(), 0::bigint,
  'N3 : session sans appareil : la demande de fuseau est sans effet (RLS)');
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null,
  'session sans appareil : publication de clés refusée'
);
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     values ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('cc', 168), 'hex'),
             '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"cccccccccccccccccccccccccccccccc"}') $$,
  '42501', null,
  'session sans appareil : dépôt de sauvegarde refusé'
);
update public.devices set name = 'Renommé sans appareil' where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
update public.devices set revoked_at = now() where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
reset role;
select results_eq(
  $$ select name, revoked_at from public.devices where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  $$ values ('Ordinateur', null::timestamptz) $$,
  'session sans appareil : ni renommage ni révocation d''un appareil du compte'
);
set local role authenticated;

-- Enregistrement du premier appareil de la session : seule opération permise.
select results_eq(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Nouveau navigateur', 'web', 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2')
     returning name, session_id $$,
  $$ values ('Nouveau navigateur', 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2'::uuid) $$,
  'une session sans appareil enregistre son appareil, et le RETURNING renvoie la ligne créée'
);
select results_eq('select * from pg_temp.visible_counts()', $$ values (0::bigint, 1::bigint) $$,
  'appareil enregistré mais non vérifié : aucune sauvegarde lisible, seulement la ligne de son propre appareil');
select is(pg_temp.request_timezone_change(), 0::bigint,
  'N3 : appareil non vérifié : la demande de fuseau est sans effet (RLS)');
reset role;
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', session_id)
from public.devices where name = 'Nouveau navigateur';
set local role authenticated;
select results_eq('select * from pg_temp.visible_counts()', $$ values (1::bigint, 4::bigint) $$,
  'une fois l''appareil vérifié par l''action serveur, la session lit la sauvegarde et les appareils');

-- -----------------------------------------------------------------------------
-- Appareil révoqué : plus d'accès immédiat, JWT encore valable
-- -----------------------------------------------------------------------------

-- A, depuis d1, révoque le téléphone volé (d3, session a3).
select pg_temp.as_a('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
update public.devices set revoked_at = now() where id = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3';

-- Le voleur utilise encore le JWT de la session a3 (non expiré).
select pg_temp.as_a('a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3');
select is(private.current_session_is_active_device(), false,
  'appareil révoqué : la fonction renvoie faux, même avec un JWT non expiré');
select results_eq('select * from pg_temp.visible_counts()', $$ values (0::bigint, 0::bigint) $$,
  'appareil révoqué : plus aucune lecture de la sauvegarde ni des appareils, immédiatement');
select is(pg_temp.request_timezone_change(), 0::bigint,
  'N3 : appareil révoqué : la demande de fuseau est sans effet (RLS)');
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Retour du voleur', 'web', 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3') $$,
  '42501', null,
  'appareil révoqué : sa session supprimée ne peut pas réenregistrer un appareil'
);

reset role;
select is(
  (select count(*) from auth.sessions where id = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3'),
  0::bigint,
  'N5 : la révocation supprime la session de l''appareil'
);
select is(
  (select count(*) from auth.refresh_tokens where session_id = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3'),
  0::bigint,
  'N5 : la révocation supprime aussi tous les refresh tokens de la session (cascade GoTrue)'
);
select is(
  (select count(*) from auth.refresh_tokens where session_id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'),
  1::bigint,
  'N5 : les refresh tokens des autres sessions sont conservés'
);
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Jeton sans session, session d'un autre compte, session échue
-- -----------------------------------------------------------------------------

select pg_temp.as_a(null);
select is(private.current_session_is_active_device(), false,
  'jeton sans session_id : la fonction renvoie faux');
select results_eq('select * from pg_temp.visible_counts()', $$ values (0::bigint, 0::bigint) $$,
  'jeton sans session_id : aucune lecture des données sensibles');

-- JWT de A portant la session de B (incohérent : ne peut venir que d'un bogue).
select pg_temp.as_a('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
select is(private.current_session_is_active_device(), false,
  'session d''un autre compte : la fonction renvoie faux');
select throws_ok(
  $$ insert into public.devices (user_id, name, platform, session_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Session de B', 'web', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  '42501', null,
  'un appareil ne peut pas être lié à une session d''un autre compte, même si le JWT la désigne'
);

reset role;
update auth.sessions set not_after = now() - interval '1 second' where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
set local role authenticated;
select pg_temp.as_a('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is(private.current_session_is_active_device(), false,
  'session arrivée à sa fin de vie (not_after) : la fonction renvoie faux');
reset role;
update auth.sessions set not_after = null where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

-- ADR 0050 : durée maximale (90 jours) et inactivité (30 jours), même avec
-- un appareil actif et vérifié.
update auth.sessions
set created_at = now() - interval '91 days', refreshed_at = (now() - interval '1 hour') at time zone 'UTC'
where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
set local role authenticated;
select pg_temp.as_a('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is(private.current_session_is_active_device(), false,
  'session ouverte il y a 91 jours, renouvelée il y a une heure : la fonction renvoie faux (durée maximale)');
reset role;
update auth.sessions
set created_at = now() - interval '60 days', refreshed_at = (now() - interval '31 days') at time zone 'UTC'
where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
set local role authenticated;
select pg_temp.as_a('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select is(private.current_session_is_active_device(), false,
  'session sans renouvellement depuis 31 jours : la fonction renvoie faux (inactivité)');
reset role;
-- Retour aux dates des fixtures (NULL : aucune échéance calculable, voir
-- private.session_expires_at) pour que les tests suivants ne dépendent pas
-- de la durée de vie.
update auth.sessions set created_at = null, refreshed_at = null where id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

-- -----------------------------------------------------------------------------
-- Session détachée par GoTrue
-- -----------------------------------------------------------------------------

-- Déconnexion de la tablette (d4) : GoTrue supprime la session a4.
delete from auth.sessions where id = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';
select results_eq(
  $$ select session_id, revoked_at from public.devices where id = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4' $$,
  $$ values (null::uuid, null::timestamptz) $$,
  'la suppression de la session par GoTrue détache l''appareil (ON DELETE SET NULL admis par le trigger)'
);
set local role authenticated;
select pg_temp.as_a('a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4');
select results_eq('select * from pg_temp.visible_counts()', $$ values (0::bigint, 0::bigint) $$,
  'session détachée : son JWT encore valable ne lit plus rien');
reset role;

-- Le propriétaire de la base ne peut pas détacher une session encore vivante.
select throws_ok(
  $$ update public.devices set session_id = null where id = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1' $$,
  '42501', null,
  'détacher la session d''un appareil alors qu''elle existe encore est refusé, même au propriétaire de la base'
);

-- Contrôle : aucune des demandes refusées n'a été enregistrée.
select is(
  (select count(*) from audit.audit_log where action = 'timezone_change_requested'),
  0::bigint,
  'N3 : aucune demande de fuseau n''a été enregistrée ni journalisée'
);

select * from finish();

rollback;
