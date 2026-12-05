-- =============================================================================
-- Tests d'isolation entre utilisateurs authentifiés (pgTAP), protection IDOR :
-- sur chaque table de l'étape 3, un utilisateur ne lit, ne crée, ne modifie
-- ni ne supprime rien chez autrui (CLAUDE.md, règles 4 et 14).
--
-- Chaque table est vérifiée pour les quatre commandes. Pour UPDATE (et pour
-- DELETE quand le droit existe), la RLS filtre silencieusement : on vérifie
-- ensuite, en tant que propriétaire de la base, que la ligne d'autrui est
-- intacte. Un contrôle positif (l'utilisateur voit bien ses propres lignes)
-- empêche un test d'isolation de passer sur une table vide.
--
-- Utilisateurs fictifs : A (aaaa…), l'attaquant, et B (bbbb…), la victime,
-- chacun avec profil, clés, sauvegarde, appareil et session. Étape 4a : C
-- (cccc…), contact de A (contrôle positif : A lit le pseudo et les clés de C,
-- jamais sa sauvegarde ni son fuseau) et auteur d'une invitation en attente
-- vers B ; D (dddd…), contact de B, dont B a vérifié les clés (étape 4c).
-- Étape 5b : B a un calendrier dont D est destinataire, avec un item ouvert
-- (date passée) ; A a un calendrier dont C est destinataire (contrôle
-- positif). Réactions (ADR 0036) : D a réagi à l'item de B. Vues (ADR 0038) :
-- D a vu l'item de B. A agit depuis un
-- appareil actif et vient de s'authentifier (claim amr récent) : chaque refus
-- ci-dessous vient donc de l'isolation entre comptes (RLS, droits), et non de
-- la règle d'appareil actif ou d'authentification récente. Transaction
-- annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(62);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'America/New_York'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'chloe', 'Asia/Tokyo'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'dan', 'Europe/Paris');
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

-- Identifiants fixes (UUID v7 valides) pour viser les lignes de B.
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex')),
  ('0bbbbbbb-0000-7000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex')),
  ('0ccccccc-0000-7000-8000-000000000001', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
   decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')),
  ('0ddddddd-0000-7000-8000-000000000001', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
   decode(repeat('d1', 32), 'hex'), decode(repeat('d2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('aa', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'),
  ('0bbbbbbb-0000-7000-8000-000000000001', decode('01' || repeat('bb', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'),
  ('0ccccccc-0000-7000-8000-000000000001', decode('01' || repeat('cc', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"cccccccccccccccccccccccccccccccc"}');

-- Étape 4a (écritures directes du propriétaire de la base) : A et C en
-- contact, B et D en contact, invitation en attente de C vers B.
insert into public.contacts (owner_id, contact_id) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
insert into public.contact_invitations (id, inviter_id, invitee_id) values
  ('0c0c0c0c-0000-7000-8000-000000000001', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
   'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
-- Étape 4c : B a vérifié les clés de D (verified_at imposé par trigger).
update public.contacts
set verified_key_id = '0ddddddd-0000-7000-8000-000000000001', verification_signature = decode(repeat('5b', 64), 'hex')
where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' and contact_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

-- Étape 5b (écritures directes du propriétaire de la base, triggers actifs) :
-- calendrier de B (destinataire D) avec un item prêt à date passée et ses
-- clés ; calendrier de A (destinataire C).
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature) values
  ('0190b000-0000-7000-8000-0000000000b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b3', 304), 'hex'), decode(repeat('b4', 64), 'hex')),
  ('0190a000-0000-7000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a3', 304), 'hex'), decode(repeat('a4', 64), 'hex'));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature) values
  ('0190b000-0000-7000-8000-0000000000b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   'dddddddd-dddd-4ddd-8ddd-dddddddddddd', decode(repeat('b5', 304), 'hex'), decode(repeat('b6', 64), 'hex')),
  ('0190a000-0000-7000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   'cccccccc-cccc-4ccc-8ccc-cccccccccccc', decode(repeat('a5', 304), 'hex'), decode(repeat('a6', 64), 'hex'));
insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                          photo_size, thumbnail_size) values
  ('0190b000-0000-7000-8000-0000000017b1', '0190b000-0000-7000-8000-0000000000b1',
   'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2020-12-01 00:00:00', 'photo',
   decode(repeat('b7', 32), 'hex'), decode(repeat('b8', 32), 'hex'), 1000, 100);
insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature) values
  ('0190b000-0000-7000-8000-0000000017b1', 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b9', 80), 'hex'), decode(repeat('ba', 64), 'hex')),
  ('0190b000-0000-7000-8000-0000000017b1', 1, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
   decode(repeat('bb', 80), 'hex'), decode(repeat('bc', 64), 'hex'));
update public.items set status = 'ready' where id = '0190b000-0000-7000-8000-0000000017b1';
-- Réaction de D sur l'item de B (ADR 0036, migration 20261212090000).
insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature) values
  ('0190b000-0000-7000-8000-0000000017b1', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
   decode(repeat('d1', 2096), 'hex'), decode(repeat('d2', 2096), 'hex'), decode(repeat('d3', 64), 'hex'));
-- Vue de D sur l'item de B (ADR 0038, migration 20261214090000).
insert into public.item_views (item_id, viewer_id) values
  ('0190b000-0000-7000-8000-0000000017b1', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');

select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dadadada-dada-4ada-8ada-dadadadadada', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select set_config('request.jwt.claims', '{"session_id":"b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
-- Les deux appareils sont vérifiés par l'action serveur (N7).
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');

-- Désormais : A, authentifié à l'instant (amr), sur sa session a1.
set local role authenticated;
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated', 'aal', 'aal1',
    'session_id', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', extract(epoch from now())::bigint))
  )::text,
  true
);

-- -----------------------------------------------------------------------------
-- public.profiles
-- -----------------------------------------------------------------------------

select results_eq(
  'select user_id from public.profiles',
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'profiles : A ne voit que son profil, même sans filtre'
);
select is_empty(
  $$ select 1 from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  'profiles : A ne lit pas le profil de B, même en le visant par son identifiant'
);
select throws_ok(
  $$ insert into public.profiles (user_id, pseudo, timezone)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'usurpateur', 'Europe/Paris') $$,
  '42501', null,
  'profiles : A ne crée pas de profil au nom de B'
);
-- Le pseudo n'est modifiable par aucun client (action serveur) : seul le
-- fuseau demandé est visé ici.
update public.profiles set timezone_pending = 'Asia/Tokyo'
where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
-- Sans WHERE, seule la politique UPDATE filtre (la politique SELECT n'est
-- appliquée que si la commande lit des colonnes) : ce second essai la vise
-- seule. Il modifie aussi la ligne de A, ce qui est permis.
update public.profiles set timezone_pending = 'Asia/Tokyo';
select throws_ok(
  $$ delete from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  '42501', null,
  'profiles : A ne supprime pas le profil de B'
);
select throws_ok(
  $$ delete from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  '42501', null,
  'profiles : A ne supprime pas non plus son propre profil (suppression du compte par Supabase Auth seulement)'
);

-- -----------------------------------------------------------------------------
-- public.user_keys
-- -----------------------------------------------------------------------------

select results_eq(
  'select id from public.user_keys order by id',
  $$ values ('0aaaaaaa-0000-7000-8000-000000000001'::uuid), ('0ccccccc-0000-7000-8000-000000000001'::uuid) $$,
  'user_keys : A ne voit que son jeu de clés et celui de son contact C (ni B ni D, qui ne sont pas ses contacts)'
);
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null,
  'user_keys : A ne publie pas de clés au nom de B'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now() where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_keys : A ne retire pas le jeu de clés de B'
);
select throws_ok(
  $$ delete from public.user_keys where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_keys : A ne supprime pas les clés de B'
);

-- -----------------------------------------------------------------------------
-- public.user_key_backups
-- -----------------------------------------------------------------------------

select results_eq(
  'select user_key_id from public.user_key_backups',
  $$ values ('0aaaaaaa-0000-7000-8000-000000000001'::uuid) $$,
  'user_key_backups : A ne voit que sa sauvegarde'
);
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     values ('0bbbbbbb-0000-7000-8000-000000000001', decode('01' || repeat('cc', 168), 'hex'),
             '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"cccccccccccccccccccccccccccccccc"}') $$,
  '42501', null,
  'user_key_backups : A ne dépose pas de sauvegarde pour le jeu de clés de B'
);
select throws_ok(
  $$ update public.user_key_backups set encrypted_private_key_backup = decode('01' || repeat('cc', 168), 'hex')
     where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_key_backups : A n''écrase pas la sauvegarde de B'
);
select throws_ok(
  $$ delete from public.user_key_backups where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'user_key_backups : A ne supprime pas la sauvegarde de B'
);

-- -----------------------------------------------------------------------------
-- public.devices
-- -----------------------------------------------------------------------------

select results_eq(
  'select id from public.devices',
  $$ values ('dadadada-dada-4ada-8ada-dadadadadada'::uuid) $$,
  'devices : A ne voit que ses appareils'
);
select throws_ok(
  $$ insert into public.devices (user_id, name, platform)
     values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Intrus', 'web') $$,
  '42501', null,
  'devices : A n''ajoute pas d''appareil au compte de B'
);
-- Renommage et révocation à distance de l'appareil de B (A est pourtant
-- authentifié récemment : seule la RLS le protège).
update public.devices set name = 'Piraté' where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb';
update public.devices set revoked_at = now() where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb';
-- Détachement de session : refusé par les droits, quelle que soit la ligne.
select throws_ok(
  $$ update public.devices set session_id = null where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  '42501', null,
  'devices : A ne détache pas la session de l''appareil de B (aucun droit sur session_id)'
);
-- Sans WHERE : vise la seule politique UPDATE (voir profiles ci-dessus).
update public.devices set name = 'Piraté';
select throws_ok(
  $$ delete from public.devices where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  '42501', null,
  'devices : A ne supprime pas l''appareil de B'
);
-- Un appareil ne peut pas être transféré vers un autre compte.
select throws_ok(
  $$ update public.devices set user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
     where id = 'dadadada-dada-4ada-8ada-dadadadadada' $$,
  '42501', null,
  'devices : A ne transfère pas son appareil au compte de B'
);

-- -----------------------------------------------------------------------------
-- Étape 4a : contacts, invitations, profils des contacts
-- -----------------------------------------------------------------------------

select results_eq(
  'select owner_id, contact_id from public.contacts',
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'::uuid) $$,
  'contacts : A ne voit que sa propre ligne de contact, même sans filtre'
);
select is_empty(
  $$ select 1 from public.contacts where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        or contact_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  'contacts : A ne lit pas les contacts de B, même en les visant'
);
select is_empty(
  $$ select 1 from public.contact_invitations $$,
  'contact_invitations : A ne voit ni l''invitation reçue par B ni celle envoyée par C (son contact)'
);
select results_eq(
  'select user_id, pseudo from public.contact_profiles',
  $$ values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc'::uuid, 'chloe'::text) $$,
  'contact_profiles : A ne voit que le pseudo de son contact C (ni B, ni D)'
);
select is_empty(
  $$ select 1 from public.profiles where user_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' $$,
  'profiles : même le profil complet (fuseau) d''un contact reste illisible par la table'
);
select throws_ok(
  $$ insert into public.contacts (owner_id, contact_id) values
       ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
       ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null,
  'contacts : A ne s''ajoute pas lui-même comme contact de B'
);
select throws_ok(
  $$ insert into public.contact_invitations (inviter_id, invitee_id)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') $$,
  '42501', null,
  'contact_invitations : A ne crée pas d''invitation directement (fonction service_role seulement)'
);
select throws_ok(
  $$ update public.contact_invitations set status = 'accepted'
     where id = '0c0c0c0c-0000-7000-8000-000000000001' $$,
  '42501', null,
  'contact_invitations : A n''accepte pas l''invitation de B en la modifiant'
);
select throws_ok(
  $$ delete from public.contacts where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  '42501', null,
  'contacts : A ne retire pas les contacts de B'
);
-- Étape 4c : vérification signée des clés d'un contact.
select is_empty(
  $$ select verified_key_id, verification_signature from public.contacts
     where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  'contacts : A ne lit pas la vérification des clés de D par B'
);
select throws_ok(
  $$ update public.contacts
     set verified_key_id = null, verification_signature = null, verified_at = null
     where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  '42501', null,
  'contacts : A n''efface pas la vérification de B'
);
select throws_ok(
  $$ update public.contacts
     set verified_key_id = '0ccccccc-0000-7000-8000-000000000001',
         verification_signature = decode(repeat('5a', 64), 'hex'), verified_at = now()
     where owner_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  '42501', null,
  'contacts : A ne se déclare pas vérifié en écrivant sa propre ligne (fonction service_role seulement)'
);

-- -----------------------------------------------------------------------------
-- Étape 5b : calendriers, destinataires, items, clés d'items
-- -----------------------------------------------------------------------------

select results_eq(
  'select id from public.calendars',
  $$ values ('0190a000-0000-7000-8000-0000000000a1'::uuid) $$,
  'calendars : A ne voit que son calendrier, même sans filtre (contrôle positif)'
);
select results_eq(
  'select calendar_id, recipient_id from public.calendar_recipients',
  $$ values ('0190a000-0000-7000-8000-0000000000a1'::uuid, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'::uuid) $$,
  'calendar_recipients : A ne voit que les destinataires de son calendrier'
);
select is_empty(
  $$ select 1 from public.calendars where id = '0190b000-0000-7000-8000-0000000000b1' $$,
  'calendars : A ne lit pas le calendrier de B, même visé par son identifiant'
);
select is_empty(
  $$ select 1 from public.items where id = '0190b000-0000-7000-8000-0000000017b1' $$,
  'items : A ne lit pas l''item de B, pourtant ouvert pour D'
);
select is_empty(
  $$ select 1 from public.item_keys where item_id = '0190b000-0000-7000-8000-0000000017b1' $$,
  'item_keys : A ne lit aucune clé de l''item de B (ni celle de B, ni celle de D)'
);
select is_empty(
  $$ select 1 from public.calendar_item_slots('0190b000-0000-7000-8000-0000000000b1') $$,
  'calendar_item_slots : A ne voit aucune case du calendrier de B'
);
select throws_ok(
  $$ insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
     values ('0190a000-0000-7000-8000-0000000000a2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
             decode(repeat('a3', 304), 'hex'), decode(repeat('a4', 64), 'hex')) $$,
  '42501', null,
  'calendars : A ne crée pas de calendrier au nom de B'
);
select throws_ok(
  $$ update public.calendars set deleted_at = now() where id = '0190b000-0000-7000-8000-0000000000b1' $$,
  '42501', null,
  'calendars : A ne supprime pas le calendrier de B'
);
select throws_ok(
  $$ insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
     values ('0190b000-0000-7000-8000-0000000000b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
             'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('a5', 304), 'hex'), decode(repeat('a6', 64), 'hex')) $$,
  '42501', null,
  'calendar_recipients : A ne s''ajoute pas aux destinataires de B'
);
select throws_ok(
  $$ insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
     values ('0190b000-0000-7000-8000-0000000017b1', 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
             decode(repeat('aa', 80), 'hex'), decode(repeat('ab', 64), 'hex')) $$,
  '42501', null,
  'item_keys : A ne se dépose pas de clé sur l''item de B'
);
select throws_ok(
  $$ delete from public.items where id = '0190b000-0000-7000-8000-0000000017b1' $$,
  '42501', null,
  'items : A ne retire pas l''item de B'
);

-- Réactions (ADR 0036) : lecture filtrée par la RLS, aucune écriture directe,
-- fonctions réservées à service_role.
select is_empty(
  $$ select 1 from public.item_reactions $$,
  'item_reactions : A ne lit pas la réaction de D sur l''item de B, même sans filtre'
);
select throws_ok(
  $$ insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature)
     values ('0190b000-0000-7000-8000-0000000017b1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
             decode(repeat('a1', 2096), 'hex'), decode(repeat('a2', 2096), 'hex'), decode(repeat('a3', 64), 'hex')) $$,
  '42501', null,
  'item_reactions : A ne réagit pas directement à l''item de B'
);
select throws_ok(
  $$ update public.item_reactions set revision = revision + 1
     where item_id = '0190b000-0000-7000-8000-0000000017b1' $$,
  '42501', null,
  'item_reactions : A ne modifie pas la réaction de D'
);
select throws_ok(
  $$ delete from public.item_reactions where item_id = '0190b000-0000-7000-8000-0000000017b1' $$,
  '42501', null,
  'item_reactions : A ne supprime pas la réaction de D'
);
select throws_ok(
  $$ select public.delete_item_reaction('dddddddd-dddd-4ddd-8ddd-dddddddddddd',
       'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', '0190b000-0000-7000-8000-0000000017b1', 2,
       decode(repeat('a4', 64), 'hex')) $$,
  '42501', null,
  'item_reactions : A ne peut pas appeler delete_item_reaction (service_role seulement)'
);

-- Vues (ADR 0038) : aucun accusé de lecture ; lecture filtrée par la RLS,
-- aucune écriture directe, mark_items_seen réservée à service_role.
select is_empty(
  $$ select 1 from public.item_views $$,
  'item_views : A ne lit pas la vue de D sur l''item de B, même sans filtre'
);
select throws_ok(
  $$ insert into public.item_views (item_id, viewer_id)
     values ('0190b000-0000-7000-8000-0000000017b1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') $$,
  '42501', null,
  'item_views : A ne marque pas directement l''item de B comme vu'
);
select throws_ok(
  $$ delete from public.item_views where item_id = '0190b000-0000-7000-8000-0000000017b1' $$,
  '42501', null,
  'item_views : A ne supprime pas la vue de D'
);
select throws_ok(
  $$ select public.mark_items_seen('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
       array['0190b000-0000-7000-8000-0000000017b1'::uuid]) $$,
  '42501', null,
  'item_views : A ne peut pas appeler mark_items_seen (service_role seulement)'
);

reset role;

select is(
  (select count(*) from public.item_views
   where item_id = '0190b000-0000-7000-8000-0000000017b1' and viewer_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
  1::bigint,
  'item_views : la vue de D est intacte, A n''en a créé aucune'
);

select results_eq(
  $$ select (select count(*) from public.calendars
             where id = '0190b000-0000-7000-8000-0000000000b1' and deleted_at is null),
            (select count(*) from public.calendar_recipients where calendar_id = '0190b000-0000-7000-8000-0000000000b1'),
            (select count(*) from public.items where id = '0190b000-0000-7000-8000-0000000017b1'),
            (select count(*) from public.item_keys where item_id = '0190b000-0000-7000-8000-0000000017b1') $$,
  $$ values (1::bigint, 1::bigint, 1::bigint, 2::bigint) $$,
  'calendrier, destinataire, item et clés de B intacts'
);
select is(
  (select count(*) from public.item_reactions
   where item_id = '0190b000-0000-7000-8000-0000000017b1' and author_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
     and revision = 1),
  1::bigint,
  'item_reactions : la réaction de D est intacte (révision 1)'
);

select results_eq(
  $$ select (select count(*) from public.contacts
             where 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' in (owner_id, contact_id)),
            (select status::text from public.contact_invitations where id = '0c0c0c0c-0000-7000-8000-000000000001'),
            (select verified_key_id from public.contacts
             where owner_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
               and verification_signature = decode(repeat('5b', 64), 'hex')),
            (select count(*) from public.contacts where verified_key_id is not null) $$,
  $$ values (2::bigint, 'pending'::text, '0ddddddd-0000-7000-8000-000000000001'::uuid, 1::bigint) $$,
  'contacts et invitations de B intacts (deux lignes avec D, invitation de C en attente, vérification de D par B inchangée, aucune autre vérification)'
);

-- -----------------------------------------------------------------------------
-- Assert : les lignes de B sont intactes (lecture en propriétaire de la base)
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select pseudo::text, timezone::text, timezone_pending::text
     from public.profiles where user_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' $$,
  $$ values ('bea', 'America/New_York', null::text) $$,
  'profiles : la modification du profil de B par A est sans effet (pseudo et fuseau)'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_requested' and target_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  0::bigint,
  'profiles : aucune demande de changement de fuseau n''a été journalisée pour B'
);
select results_eq(
  $$ select superseded_at from public.user_keys where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  $$ values (null::timestamptz) $$,
  'user_keys : le jeu de clés de B reste actif'
);
select is(
  (select encrypted_private_key_backup from public.user_key_backups
   where user_key_id = '0bbbbbbb-0000-7000-8000-000000000001'),
  decode('01' || repeat('bb', 168), 'hex'),
  'user_key_backups : la sauvegarde de B est intacte'
);
select results_eq(
  $$ select name, session_id, revoked_at from public.devices where id = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb' $$,
  $$ values ('Ordinateur de B', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'::uuid, null::timestamptz) $$,
  'devices : l''appareil de B n''est ni renommé, ni détaché, ni révoqué par A'
);
select is(
  (select count(*) from auth.sessions where id = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'),
  1::bigint,
  'devices : la session de B n''est pas supprimée par une tentative de révocation de A'
);
select is(
  (select count(*) from audit.audit_log where action = 'device_revoked'),
  0::bigint,
  'devices : aucune révocation n''est journalisée'
);
select results_eq(
  $$ select user_id from public.devices where id = 'dadadada-dada-4ada-8ada-dadadadadada' $$,
  $$ values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid) $$,
  'devices : l''appareil de A appartient toujours à A'
);

select * from finish();

rollback;
