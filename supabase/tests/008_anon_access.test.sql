-- =============================================================================
-- Tests du visiteur anonyme (pgTAP) : aucun accès, ni en lecture ni en
-- écriture, aux tables de l'étape 3 (profiles, user_keys, user_key_backups,
-- devices) et de l'étape 4a (contact_invitations, contacts, vue
-- contact_profiles ; vérification des contacts en 4c) et de l'étape 5b
-- (calendars, calendar_recipients, items, item_keys) et des réactions
-- (item_reactions, ADR 0036) et des vues (item_views, ADR 0038), aucune fonction
-- réservée à authenticated ou service_role exécutable par anon (ni
-- calendar_item_slots, ni received_unseen_calendars, ni received_status), et aucune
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

select plan(85);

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

-- Étape 5b : un calendrier de A dont B est destinataire, un item prêt et ses
-- deux clés (écritures directes du propriétaire de la base, triggers actifs).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature) values
  ('0190a000-0000-7000-8000-00000000ca01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('11', 304), 'hex'), decode(repeat('12', 64), 'hex'));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature) values
  ('0190a000-0000-7000-8000-00000000ca01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', decode(repeat('13', 304), 'hex'), decode(repeat('14', 64), 'hex'));
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size) values
  ('0190a000-0000-7000-8000-0000000017e1', '0190a000-0000-7000-8000-00000000ca01',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2020-12-01 00:00:00', 'photo',
   decode(repeat('15', 32), 'hex'), decode(repeat('16', 32), 'hex'), 1000, 100);
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature) values
  ('0190a000-0000-7000-8000-0000000017e1', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('17', 80), 'hex'), decode(repeat('18', 64), 'hex')),
  ('0190a000-0000-7000-8000-0000000017e1', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('19', 80), 'hex'), decode(repeat('1a', 64), 'hex'));
update public.items set status = 'ready' where id = '0190a000-0000-7000-8000-0000000017e1';
-- ADR 0036 : réaction de B sur cet item.
insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature) values
  ('0190a000-0000-7000-8000-0000000017e1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('1b', 2096), 'hex'), decode(repeat('1c', 2096), 'hex'), decode(repeat('1d', 64), 'hex'));
-- ADR 0038 : B a vu cet item.
insert into public.item_views (item_id, viewer_id) values
  ('0190a000-0000-7000-8000-0000000017e1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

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

-- -----------------------------------------------------------------------------
-- Étape 5b : calendriers, destinataires, items, clés d'items
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.calendars', '42501', null, 'anon ne lit pas les calendriers');
select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values ('0190a000-0000-7000-8000-00000000ca02', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
             decode(repeat('21', 304), 'hex'), decode(repeat('22', 64), 'hex')) $$,
  '42501', null, 'anon ne crée pas de calendrier');
select throws_ok($$ update public.calendars set deleted_at = now() $$, '42501', null,
  'anon ne supprime pas logiquement un calendrier');
select throws_ok('delete from public.calendars', '42501', null, 'anon ne supprime pas de calendrier');
select throws_ok('select * from public.calendar_recipients', '42501', null,
  'anon ne lit pas les destinataires');
select throws_ok(
  $$ insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
     values ('0190a000-0000-7000-8000-00000000ca01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
             'cccccccc-cccc-4ccc-8ccc-cccccccccccc', decode(repeat('23', 304), 'hex'), decode(repeat('24', 64), 'hex')) $$,
  '42501', null, 'anon n''ajoute pas de destinataire');
select throws_ok($$ update public.calendar_recipients set sealed_title = decode(repeat('25', 304), 'hex') $$,
  '42501', null, 'anon ne remplace pas une copie du titre');
select throws_ok('delete from public.calendar_recipients', '42501', null, 'anon ne retire pas de destinataire');
select throws_ok('select * from public.items', '42501', null, 'anon ne lit pas les items');
select throws_ok(
  $$ insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                               photo_size, thumbnail_size)
     values ('0190a000-0000-7000-8000-0000000017e2', '0190a000-0000-7000-8000-00000000ca01',
             'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-02 00:00:00', 'photo',
             decode(repeat('26', 32), 'hex'), decode(repeat('27', 32), 'hex'), 1000, 100) $$,
  '42501', null, 'anon ne crée pas d''item');
select throws_ok($$ update public.items set status = 'pending' $$, '42501', null, 'anon ne modifie pas les items');
select throws_ok('delete from public.items', '42501', null, 'anon ne retire pas d''item');
select throws_ok('select * from public.item_keys', '42501', null, 'anon ne lit pas les clés d''items');
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values ('0190a000-0000-7000-8000-0000000017e1', 1, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
             decode(repeat('28', 80), 'hex'), decode(repeat('29', 64), 'hex')) $$,
  '42501', null, 'anon ne dépose pas de clé d''item');
select throws_ok($$ update public.item_keys set signature = decode(repeat('2a', 64), 'hex') $$, '42501', null,
  'anon ne modifie pas les clés d''items');
select throws_ok('delete from public.item_keys', '42501', null, 'anon ne supprime pas les clés d''items');

-- Fonctions des calendriers et des items (écritures réservées à service_role ;
-- cases réservées à authenticated).
select throws_ok(
  $$ select * from public.calendar_item_slots('0190a000-0000-7000-8000-00000000ca01') $$,
  '42501', null, 'anon ne peut pas appeler calendar_item_slots');
select throws_ok(
  $$ select public.create_calendar('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca03', decode(repeat('21', 304), 'hex'), decode(repeat('22', 64), 'hex')) $$,
  '42501', null, 'anon ne peut pas appeler create_calendar');
select throws_ok(
  $$ select public.set_calendar_title('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca01', 2, decode(repeat('21', 304), 'hex'), decode(repeat('22', 64), 'hex'),
       '{}'::uuid[], '{}'::bytea[], '{}'::bytea[]) $$,
  '42501', null, 'anon ne peut pas appeler set_calendar_title');
select throws_ok(
  $$ select public.delete_calendar('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca01') $$,
  '42501', null, 'anon ne peut pas appeler delete_calendar');
select throws_ok(
  $$ select public.add_calendar_recipient('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca01', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 1,
       decode(repeat('23', 304), 'hex'), decode(repeat('24', 64), 'hex')) $$,
  '42501', null, 'anon ne peut pas appeler add_calendar_recipient');
select throws_ok(
  $$ select public.remove_calendar_recipient('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '0190a000-0000-7000-8000-00000000ca01',
       'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') $$,
  '42501', null, 'anon ne peut pas appeler remove_calendar_recipient');
select throws_ok(
  $$ select public.create_item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca01', '0190a000-0000-7000-8000-0000000017e3', '2026-12-03 00:00:00',
       'photo', decode(repeat('26', 32), 'hex'), decode(repeat('27', 32), 'hex'), 1000, 100,
       array['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid], array[decode(repeat('28', 80), 'hex')],
       array[decode(repeat('29', 64), 'hex')]) $$,
  '42501', null, 'anon ne peut pas appeler create_item');
select throws_ok(
  $$ select public.mark_item_uploaded('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-0000000017e1', 1) $$,
  '42501', null, 'anon ne peut pas appeler mark_item_uploaded');
select throws_ok(
  $$ select public.replace_item_media('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-0000000017e1', 2, 'photo', decode(repeat('26', 32), 'hex'), decode(repeat('27', 32), 'hex'),
       1000, 100, array['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid], array[decode(repeat('28', 80), 'hex')],
       array[decode(repeat('29', 64), 'hex')]) $$,
  '42501', null, 'anon ne peut pas appeler replace_item_media');
select throws_ok(
  $$ select public.delete_item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-0000000017e1') $$,
  '42501', null, 'anon ne peut pas appeler delete_item');
select throws_ok(
  $$ select public.add_item_keys('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-00000000ca01', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
       array['0190a000-0000-7000-8000-0000000017e1'::uuid], array[1], array[decode(repeat('28', 80), 'hex')],
       array[decode(repeat('29', 64), 'hex')]) $$,
  '42501', null, 'anon ne peut pas appeler add_item_keys');

-- -----------------------------------------------------------------------------
-- ADR 0036 : réactions sur les photos
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.item_reactions', '42501', null, 'anon ne lit pas les réactions');
select throws_ok(
  $$ insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature)
     values ('0190a000-0000-7000-8000-0000000017e1', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
             decode(repeat('2b', 2096), 'hex'), decode(repeat('2c', 2096), 'hex'), decode(repeat('2d', 64), 'hex')) $$,
  '42501', null, 'anon ne crée pas de réaction');
select throws_ok($$ update public.item_reactions set revision = revision + 1 $$, '42501', null,
  'anon ne modifie pas les réactions');
select throws_ok('delete from public.item_reactions', '42501', null, 'anon ne supprime pas les réactions');
select throws_ok(
  $$ select public.set_item_reaction('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-0000000017e1', 2, decode(repeat('2b', 2096), 'hex'),
       decode(repeat('2c', 2096), 'hex'), decode(repeat('2d', 64), 'hex')) $$,
  '42501', null, 'anon ne peut pas appeler set_item_reaction');
select throws_ok(
  $$ select public.delete_item_reaction('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       '0190a000-0000-7000-8000-0000000017e1', 2, decode(repeat('2d', 64), 'hex')) $$,
  '42501', null, 'anon ne peut pas appeler delete_item_reaction');

-- -----------------------------------------------------------------------------
-- ADR 0038 : vues des cases (aucun accusé de lecture)
-- -----------------------------------------------------------------------------

select throws_ok('select * from public.item_views', '42501', null, 'anon ne lit pas les vues');
select throws_ok(
  $$ insert into public.item_views (item_id, viewer_id)
     values ('0190a000-0000-7000-8000-0000000017e1', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') $$,
  '42501', null, 'anon ne crée pas de vue');
select throws_ok($$ update public.item_views set viewer_id = viewer_id $$, '42501', null,
  'anon ne modifie pas les vues');
select throws_ok('delete from public.item_views', '42501', null, 'anon ne supprime pas les vues');
select throws_ok(
  $$ select public.mark_items_seen('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       array['0190a000-0000-7000-8000-0000000017e1'::uuid]) $$,
  '42501', null, 'anon ne peut pas appeler mark_items_seen');
select throws_ok($$ select * from public.received_unseen_calendars() $$, '42501', null,
  'anon ne peut pas appeler received_unseen_calendars');
select throws_ok($$ select * from public.received_status() $$, '42501', null,
  'anon ne peut pas appeler received_status');

reset role;

select is(
  (select count(*) from public.item_reactions where revision = 1 and author_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  1::bigint,
  'aucune réaction n''a été lue, créée, modifiée ou supprimée par anon'
);
select is(
  (select count(*) from public.item_views where viewer_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  1::bigint,
  'aucune vue n''a été créée ou supprimée par anon'
);

select results_eq(
  $$ select (select count(*) from public.calendars where deleted_at is null),
            (select count(*) from public.calendar_recipients),
            (select count(*) from public.items where status = 'ready' and revision = 1),
            (select count(*) from public.item_keys),
            (select count(*) from audit.audit_log
             where action::text like 'calendar_%' or action::text like 'item_%') $$,
  $$ values (1::bigint, 1::bigint, 1::bigint, 2::bigint, 0::bigint) $$,
  'aucun calendrier, destinataire, item ni clé n''a été lu, créé, modifié ou supprimé par anon'
);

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
    -- Étape 5b : accès aux items par la RLS (compte de la requête seulement),
    -- destinataire d'un calendrier (politique de calendars, sans récursion) et
    -- cases d'un calendrier (enveloppe public.calendar_item_slots).
    'private.current_user_can_access_item(p_item_id uuid)',
    'private.current_user_is_calendar_recipient(p_calendar_id uuid)',
    'private.calendar_item_slots(p_calendar_id uuid)',
    -- ADR 0038 : calendriers reçus à cases ouvertes non vues (enveloppe
    -- public.received_unseen_calendars, compte de la requête seulement).
    'private.received_unseen_calendars()',
    -- ADR 0038, D3 : état des calendriers reçus (enveloppe
    -- public.received_status, compte de la requête seulement).
    'private.received_status()',
    'private.effective_timezone(p_timezone text, p_timezone_pending text, p_timezone_effective_at timestamp with time zone)',
    'private.is_iana_timezone(p_name text)',
    'private.uuid_generate_v7()'
  ],
  'authenticated n''exécute que les fonctions internes prévues (liste blanche)'
);

-- Liste blanche des fonctions de public exécutables par authenticated (les
-- autres sont réservées à service_role). Même principe : un GRANT ajouté plus
-- tard fait échouer ce test, pour qu'il soit relu délibérément. Seule
-- delete_own_account est SECURITY DEFINER (ADR 0049, D1 : elle lit le compte
-- et la session dans le JWT, sans paramètre).
select set_eq(
  $$ select format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
     from pg_proc as p
     join pg_namespace as n on n.oid = p.pronamespace
     where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute') $$,
  array[
    -- Étape 5b : enveloppe SECURITY INVOKER de private.calendar_item_slots.
    'public.calendar_item_slots(p_calendar_id uuid)',
    -- ADR 0038 : enveloppes SECURITY INVOKER des calendriers reçus.
    'public.received_unseen_calendars()',
    'public.received_status()',
    -- ADR 0049 : suppression du compte de la requête (SECURITY DEFINER).
    'public.delete_own_account()'
  ],
  'authenticated n''exécute que les fonctions de public prévues (liste blanche)'
);
select is(
  (select array_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text)
   from pg_proc as p
   where p.pronamespace = 'public'::regnamespace and p.prosecdef
     and has_function_privilege('authenticated', p.oid, 'execute')),
  array['delete_own_account()'],
  'seule delete_own_account est SECURITY DEFINER parmi les fonctions de public exécutables par authenticated'
);

select * from finish();

rollback;
