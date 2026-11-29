-- =============================================================================
-- Tests complémentaires des clés (pgTAP) :
--   - domaine public.argon2id_kdf_params : chaque borne et chaque forme
--     invalide (la base refuse ce que restoreKeyBackup refuserait, ADR 0007) ;
--   - taille et version de l'enveloppe de sauvegarde v1 (169 octets, octet 1) ;
--   - mise à la retraite d'un jeu de clés : une seule fois, jamais annulée,
--     même par le propriétaire de la base ; pas de sauvegarde pour un jeu
--     retiré ; clés publiques jamais réutilisées ;
--   - immuabilité des clés publiques, même pour le propriétaire de la base.
--
-- Utilisateurs fictifs : A (aaaa…) et B (bbbb…). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(34);

-- Paramètres valides de référence (ceux de createKeyBackup par défaut).
create temporary table kdf as
  select '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'::jsonb as valid;

-- Renvoie NULL si la valeur est acceptée par le domaine, sinon le SQLSTATE.
create function pg_temp.kdf_error(p_value jsonb)
returns text
language plpgsql
as $$
begin
  perform p_value::public.argon2id_kdf_params;
  return null;
exception
  when others then return sqlstate;
end;
$$;

-- -----------------------------------------------------------------------------
-- Paramètres Argon2id
-- -----------------------------------------------------------------------------

select is(pg_temp.kdf_error(valid), null, 'kdf_params : les paramètres par défaut sont acceptés') from kdf;
select is(pg_temp.kdf_error(valid - 'salt'), '23514', 'kdf_params : un sel absent est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{salt}', '"27A0B00BE1C894E34F90B37BEBF30D3C"')), '23514',
  'kdf_params : un sel en majuscules est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{salt}', to_jsonb(repeat('a', 31)))), '23514',
  'kdf_params : un sel de 31 caractères hexadécimaux est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{salt}', to_jsonb(repeat('a', 32) || E'\n'))), '23514',
  'kdf_params : un sel suivi d''un saut de ligne est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{opsLimit}', '3.5')), '23514',
  'kdf_params : un nombre de passes non entier (3.5) est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{opsLimit}', '2')), '23514',
  'kdf_params : 2 passes sont refusées (minimum 3)') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{opsLimit}', '10')), null,
  'kdf_params : 10 passes sont acceptées (plafond)') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{opsLimit}', '11')), '23514',
  'kdf_params : 11 passes sont refusées') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{memLimitBytes}', '67108863')), '23514',
  'kdf_params : 64 Mio − 1 octet est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{memLimitBytes}', '268435456')), null,
  'kdf_params : 256 Mio sont acceptés (plafond)') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{memLimitBytes}', '268435457')), '23514',
  'kdf_params : 256 Mio + 1 octet est refusé') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{memLimitBytes}', '67108864.5')), '23514',
  'kdf_params : une mémoire non entière est refusée') from kdf;
select is(pg_temp.kdf_error(jsonb_set(valid, '{algorithm}', '"argon2i13"')), '23514',
  'kdf_params : un autre algorithme qu''argon2id13 est refusé') from kdf;
select is(pg_temp.kdf_error(valid || '{"parallelism":1}'), '23514',
  'kdf_params : une clé en trop est refusée') from kdf;
select is(pg_temp.kdf_error('[]'), '23514', 'kdf_params : un tableau JSON est refusé');
select is(pg_temp.kdf_error('"argon2id13"'), '23514', 'kdf_params : une chaîne JSON est refusée');
select is(pg_temp.kdf_error('null'), '23514', 'kdf_params : le null JSON est refusé');
select is(pg_temp.kdf_error(jsonb_set(valid, '{opsLimit}', 'true')), '23514',
  'kdf_params : un booléen à la place d''un nombre est refusé') from kdf;

-- -----------------------------------------------------------------------------
-- Arrange : A et B, chacun avec un jeu de clés actif (propriétaire de la base)
-- -----------------------------------------------------------------------------

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
insert into public.profiles (user_id, pseudo, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea', 'Europe/Paris');
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex')),
  ('0bbbbbbb-0000-7000-8000-000000000001', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex'));
grant select on kdf to authenticated;

-- Appareil actif de A (session a1) : la RLS des clés et de la sauvegarde
-- l'exige (B1, voir 016_active_device_session).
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
-- Enveloppe de sauvegarde v1
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select '0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('00', 169), 'hex'), valid from kdf $$,
  '23514', null,
  'une sauvegarde de 170 octets est refusée'
);
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select '0aaaaaaa-0000-7000-8000-000000000001', decode('00' || repeat('00', 168), 'hex'), valid from kdf $$,
  '23514', null,
  'une sauvegarde de 169 octets dont le premier octet vaut 0 est refusée'
);
select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select '0aaaaaaa-0000-7000-8000-000000000001', ''::bytea, valid from kdf $$,
  '23514', null,
  'une sauvegarde vide est refusée'
);

-- -----------------------------------------------------------------------------
-- Clés publiques d'un autre compte
-- -----------------------------------------------------------------------------

reset role;
-- A perd son jeu de clés (mise à la retraite, réservée au serveur) pour pouvoir
-- en publier un autre.
update public.user_keys set superseded_at = now() where id = '0aaaaaaa-0000-7000-8000-000000000001';
set local role authenticated;

select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('b2', 32), 'hex')) $$,
  '23505', null,
  'recopier la clé publique de signature d''un autre compte est refusé'
);
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('a1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '23505', null,
  'une clé publique retirée n''est jamais réutilisée, même par son ancien propriétaire'
);

-- -----------------------------------------------------------------------------
-- Jeu retiré
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
     select '0aaaaaaa-0000-7000-8000-000000000001', decode('01' || repeat('00', 168), 'hex'), valid from kdf $$,
  '42501', null,
  'une sauvegarde pour un jeu de clés retiré est refusée'
);

select lives_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  'après le retrait, A publie un nouveau jeu de clés actif'
);

select results_eq(
  'select enc_public_key, superseded_at is null from public.user_keys order by superseded_at nulls last',
  $$ values (decode(repeat('a1', 32), 'hex'), false),
            (decode(repeat('c1', 32), 'hex'), true) $$,
  'le jeu retiré reste lisible par son propriétaire (vérification des anciennes signatures)'
);

reset role;

-- Les cas suivants combinent chaque modification interdite avec une mise à la
-- retraite (seule modification permise) : chaque clause du trigger est ainsi
-- vérifiée isolément, et non masquée par le refus de toute autre mise à jour.
select throws_ok(
  $$ update public.user_keys set superseded_at = now() + interval '1 hour'
     where id = '0aaaaaaa-0000-7000-8000-000000000001' $$,
  '42501', null,
  'un jeu de clés n''est mis à la retraite qu''une fois, même par le propriétaire de la base'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = null
     where id = '0aaaaaaa-0000-7000-8000-000000000001' $$,
  '42501', null,
  'un jeu retiré ne peut pas être réactivé, même par le propriétaire de la base'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now(), enc_public_key = decode(repeat('d1', 32), 'hex')
     where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and superseded_at is null $$,
  '42501', null,
  'la clé publique de chiffrement est immuable, même pour le propriétaire de la base'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now(), user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
     where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'un jeu de clés ne change pas de propriétaire, même par le propriétaire de la base'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now(), created_at = now() - interval '1 year'
     where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'la date de publication est immuable, même pour le propriétaire de la base'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now(), id = '0bbbbbbb-0000-7000-8000-000000000099'
     where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'l''identifiant d''un jeu de clés est immuable (les signatures y renvoient)'
);
select throws_ok(
  $$ update public.user_keys set superseded_at = now(), sign_public_key = decode(repeat('d2', 32), 'hex')
     where id = '0bbbbbbb-0000-7000-8000-000000000001' $$,
  '42501', null,
  'une mise à la retraite ne peut pas servir à substituer une clé publique'
);

select * from finish();

rollback;
