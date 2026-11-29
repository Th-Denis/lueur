-- =============================================================================
-- Tests de public.user_keys et public.user_key_backups (pgTAP) : tailles du
-- format v1 (ADR 0007), paramètres Argon2id, unicité et immuabilité des clés
-- publiques, un seul jeu actif, accès du seul propriétaire, journalisation.
-- A agit depuis un appareil actif (session a1 liée à un appareil) : sans lui,
-- la RLS refuserait tout (voir 016_active_device_session).
--
-- Utilisateurs fictifs : A (aaaa…) et B (bbbb…). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(22);

-- Arrange : comptes et profils.
insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'Europe/Paris');

-- Valeurs d'exemple : clés de 32 octets distinctes, sauvegarde v1 de 169 octets.
create temporary table sample as
  select
    decode(repeat('a1', 32), 'hex') as a_enc,
    decode(repeat('a2', 32), 'hex') as a_sign,
    decode(repeat('b1', 32), 'hex') as b_enc,
    decode(repeat('b2', 32), 'hex') as b_sign,
    decode('01' || repeat('00', 168), 'hex') as backup,
    '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'::jsonb as kdf;
grant select on sample to authenticated;

-- B publie ses clés (en tant que propriétaire de la base, pour l'arrange).
insert into public.user_keys (user_id, enc_public_key, sign_public_key)
select 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', b_enc, b_sign from sample;
create temporary table b_key as
  select id from public.user_keys where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
grant select on b_key to authenticated;

-- Appareil actif de A : session a1, enregistrée par le propriétaire de la base
-- (le claim session_id doit désigner la session liée).
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (user_id, name, platform, session_id) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
-- Appareil vérifié par l'action serveur (preuve de possession des clés, N7).
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', session_id) from public.devices
where session_id = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}',
  true
);

-- -----------------------------------------------------------------------------
-- Publication des clés publiques
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     select 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', a_enc, a_sign from sample $$,
  '42501', null,
  'un utilisateur ne peut pas publier de clés pour un autre'
);

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', substring(a_enc from 2), a_sign from sample $$,
  '23514', null,
  'une clé publique de chiffrement de 31 octets est refusée'
);

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', a_enc, a_sign || '\x00'::bytea from sample $$,
  '23514', null,
  'une clé publique de signature de 33 octets est refusée'
);

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', b_enc, a_sign from sample $$,
  '23505', null,
  'recopier la clé publique d''un autre compte est refusé'
);

select lives_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', a_enc, a_sign from sample $$,
  'un utilisateur publie ses propres clés'
);

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '23505', null,
  'un second jeu de clés actif est refusé'
);

select results_eq(
  'select user_id from public.user_keys',
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'un utilisateur ne lit que ses propres clés (étape 3)'
);

select throws_ok(
  $$ update public.user_keys set enc_public_key = decode(repeat('c1', 32), 'hex') $$,
  '42501', null,
  'un utilisateur ne peut pas modifier ses clés publiques'
);

select throws_ok(
  $$ update public.user_keys set superseded_at = now() $$,
  '42501', null,
  'un utilisateur ne peut pas retirer lui-même son jeu de clés'
);

select throws_ok(
  'delete from public.user_keys',
  '42501', null,
  'un utilisateur ne peut pas supprimer ses clés publiques'
);

-- -----------------------------------------------------------------------------
-- Sauvegarde chiffrée
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), substring(backup from 2), kdf from sample $$,
  '23514', null,
  'une sauvegarde de 168 octets est refusée'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), '\x02'::bytea || substring(backup from 2), kdf from sample $$,
  '23514', null,
  'une sauvegarde d''une autre version que v1 est refusée'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, jsonb_set(kdf, '{memLimitBytes}', '33554432') from sample $$,
  '23514', null,
  'une mémoire Argon2id inférieure à 64 Mio est refusée'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, jsonb_set(kdf, '{opsLimit}', '11') from sample $$,
  '23514', null,
  'plus de 10 passes Argon2id sont refusées'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, jsonb_set(kdf, '{opsLimit}', '"3"') from sample $$,
  '23514', null,
  'un nombre de passes écrit comme une chaîne est refusé'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, jsonb_set(kdf, '{salt}', '"27A0B00BE1C894E34F90B37BEBF30D3C"') from sample $$,
  '23514', null,
  'un sel en hexadécimal majuscule est refusé'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, kdf || '{"extra":1}' from sample $$,
  '23514', null,
  'une clé inattendue dans les paramètres est refusée'
);

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select b_key.id, backup, kdf from sample, b_key $$,
  '42501', null,
  'un utilisateur ne peut pas sauvegarder le jeu de clés d''un autre'
);

select lives_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select (select id from public.user_keys), backup, kdf from sample $$,
  'un utilisateur sauvegarde son jeu de clés actif'
);

select throws_ok(
  $$ update public.user_key_backups set kdf_params = kdf_params $$,
  '42501', null,
  'un utilisateur ne peut pas écraser sa sauvegarde'
);

reset role;

-- Le propriétaire de la base lui-même ne peut pas substituer une clé publique.
select throws_ok(
  $$ update public.user_keys set sign_public_key = decode(repeat('c2', 32), 'hex')
     where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  '42501', null,
  'une clé publique est immuable, même pour le propriétaire de la base'
);

select is(
  (select array_agg(action::text order by action::text) from audit.audit_log
   where actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  array['device_verified', 'key_backup_stored', 'user_keys_published'],
  'la vérification de l''appareil, la publication des clés et la sauvegarde sont journalisées'
);

select * from finish();

rollback;
