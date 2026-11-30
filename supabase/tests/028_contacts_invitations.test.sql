-- =============================================================================
-- Tests des contacts et des invitations (pgTAP), migration
-- 20261130100000_contacts_invitations (étape 4a) :
--   - droits : EXECUTE pour service_role seulement sur les quatre fonctions
--     publiques et les deux purges (déclaré, et appel réel refusé à
--     authenticated) ;
--     tables lisibles seulement (aucune écriture pour les rôles de l'API,
--     service_role compris) ; user_keys.published_by_device_id illisible ;
--   - arguments (22023, message neutre) ; appareil vérifié et pseudo exigés
--     (42501 générique) ;
--   - envoi : invitation créée (dates du serveur, journal ; NULL renvoyé et
--     aucun compteur d'email consommé depuis 8b-1, ADR 0023, D2 : l'email est
--     réservé par public.claim_due_invitation_emails, testé en 040) ; cas
--     silencieux qui renvoient tous NULL et ne laissent rien voir à
--     l'invitant (compte inconnu, email non confirmé, compte sans profil,
--     soi-même, déjà en attente, déjà contact, refus de moins de 30 jours,
--     invitation réciproque par email) ; compteur de l'invitant consommé à
--     chaque appel ; plafond de 20 envois ;
--   - lecture : l'invité voit ses invitations en attente et le pseudo de
--     l'invitant (jamais le fuseau), seulement depuis un appareil vérifié ;
--     l'invitant ne voit rien de ses invitations envoyées ; les contacts
--     voient leurs lignes, leurs pseudos et leurs clés (actives et
--     remplacées), jamais la sauvegarde ;
--   - acceptation (IDOR, double acceptation, expiration, pseudo exigé), refus
--     (délai de 30 jours orienté, refus puis invitation de l'autre sens),
--     invitation réciproque, retrait (deux sens, idempotent) ;
--   - délais de réinvitation (private.contact_invitation_cooldowns) : ouverts
--     par un refus (invitant refusé → invité) et par un retrait (compte
--     retiré → compte qui retire), envoi silencieux et compté pendant le
--     délai, levée après 30 jours, réciprocité inchangée, effacement à la
--     création d'une relation, purge ;
--   - contraintes et triggers (symétrie par clé étrangère réflexive,
--     inviter ≠ invitee, owner ≠ contact, une invitation en attente par
--     couple orienté, réponse unique, dates imposées) ;
--   - suppression du compte en cascade ; purge ; verrou consultatif de paire.
--
-- Non couvert ici (une seule session pgTAP) : deux transactions réellement
-- simultanées. La sérialisation repose sur private.lock_contact_pair (verrou
-- consultatif de transaction pris avant tout contrôle) : le test vérifie que
-- le verrou est pris ; l'effet (relecture de l'état validé) découle de READ
-- COMMITTED.
--
-- Utilisateurs fictifs : A (aaaa…, alice), B (bbbb…, bea), C (cccc…,
-- chloe), D (dddd…, sans pseudo), E (eeee…, eve, email non confirmé jusqu'à la section 8), F
-- (ffff…, compte sans profil), H (9999…, hugo, invité par tous). Sessions
-- a1, b1, c1, d1, e1 liées à un appareil vérifié ; a2 et b2 à un appareil
-- non vérifié. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(181);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

-- Identifiant de session fictif : a1 → a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1.
create function pg_temp.sid(p_code text)
returns uuid
language sql
immutable
as $$
  select format('%1$s%1$s%1$s%1$s-%1$s%1$s-4%2$s-8%2$s-%1$s%1$s%1$s%1$s%1$s%1$s',
    p_code, p_code || substr(p_code, 1, 1))::uuid;
$$;
grant execute on function pg_temp.sid(text) to anon, authenticated, service_role;

-- Identifiant de compte fictif : 'a' → aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.
create function pg_temp.uid(p_letter text)
returns uuid
language sql
immutable
as $$
  select format('%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s-%1$s%1$s%1$s%1$s-4%1$s%1$s%1$s-8%1$s%1$s%1$s-%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s%1$s',
    p_letter)::uuid;
$$;
grant execute on function pg_temp.uid(text) to anon, authenticated, service_role;

-- Enregistre un appareil lié à sa session (claim session_id de la « requête »).
create function pg_temp.add_device(p_user_id uuid, p_session_id uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('session_id', p_session_id)::text, true);
  insert into public.devices (user_id, name, platform, session_id) values (p_user_id, 'Appareil', 'web', p_session_id);
  perform set_config('request.jwt.claims', '', true);
end;
$$;

-- Claims d'un utilisateur authentifié sur une session (à appeler avant
-- `set local role authenticated`).
create function pg_temp.act_as(p_user_id uuid, p_session_id uuid)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_build_object('sub', p_user_id, 'role', 'authenticated', 'session_id', p_session_id)::text,
    true
  );
$$;
grant execute on function pg_temp.act_as(uuid, uuid) to authenticated, service_role;

-- Fait vieillir les invitations d'un couple orienté (dates reculées
-- ensemble : les contraintes restent vraies). Le trigger, qui refuse toute
-- modification de ces dates, est suspendu le temps de l'instruction
-- (propriétaire de la table). Pourquoi le couple et non un identifiant : un
-- argument lu dans la table par la requête appelante la garderait ouverte, et
-- ALTER TABLE serait refusé.
create function pg_temp.age_invitations(p_inviter uuid, p_invitee uuid, p_age interval)
returns void
language plpgsql
as $$
begin
  alter table public.contact_invitations disable trigger apply_rules;
  update public.contact_invitations
  set created_at = created_at - p_age, expires_at = expires_at - p_age, responded_at = responded_at - p_age
  where inviter_id = p_inviter and invitee_id = p_invitee;
  alter table public.contact_invitations enable trigger apply_rules;
end;
$$;

-- Fait vieillir le délai de réinvitation d'un couple orienté (propriétaire).
create function pg_temp.age_cooldown(p_inviter uuid, p_invitee uuid, p_age interval)
returns void
language sql
as $$
  update private.contact_invitation_cooldowns
  set started_at = started_at - p_age
  where inviter_id = p_inviter and invitee_id = p_invitee;
$$;

-- Email de synthèse attribué à un invité dans les 24 h (ancien régime,
-- compteur contact_invitation_email) ? Depuis 8b-1 (ADR 0023, D2), l'envoi
-- n'en attribue plus aucun : les tests vérifient que c'est toujours faux.
-- SECURITY DEFINER : utilisable sous service_role.
create function pg_temp.email_attributed(p_user_id uuid)
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1 from private.auth_attempts as a
    where a.action::text = 'contact_invitation_email' and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(p_user_id)) and a.locked_until > now()
  );
$$;
grant execute on function pg_temp.email_attributed(uuid) to service_role;

-- Nombre de compteurs d'emails (tous invités).
create function pg_temp.email_counters()
returns bigint
language sql
stable
security definer
as $$
  select count(*) from private.auth_attempts where action::text = 'contact_invitation_email';
$$;
grant execute on function pg_temp.email_counters() to service_role;

-- Délai de réinvitation présent pour un couple orienté ? SECURITY DEFINER :
-- utilisable sous service_role, qui n'a aucun droit sur la table.
create function pg_temp.has_cooldown(p_inviter uuid, p_invitee uuid)
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1 from private.contact_invitation_cooldowns
    where inviter_id = p_inviter and invitee_id = p_invitee
  );
$$;
grant execute on function pg_temp.has_cooldown(uuid, uuid) to service_role;

-- Invitation en attente d'un couple orienté (au plus une, index unique).
-- SECURITY DEFINER : utilisable aussi sous le rôle service_role, qui n'a aucun
-- droit sur la table.
create function pg_temp.pending(p_inviter uuid, p_invitee uuid)
returns uuid
language sql
stable
security definer
as $$
  select id from public.contact_invitations
  where inviter_id = p_inviter and invitee_id = p_invitee and status = 'pending';
$$;
grant execute on function pg_temp.pending(uuid, uuid) to authenticated, service_role;

-- Envoie une invitation et dit si l'envoi a renvoyé NULL (ADR 0023, D2 : plus
-- aucun compte désigné) ET si une invitation en attente du couple orienté
-- existe ensuite. Pourquoi une fonction : l'ordre d'évaluation des deux
-- membres d'un AND n'est pas garanti dans une seule expression. SECURITY
-- INVOKER : l'envoi s'exécute sous le rôle de l'appelant (service_role).
create function pg_temp.invites(p_inviter uuid, p_session uuid, p_email text, p_pseudo text, p_invitee uuid)
returns boolean
language plpgsql
as $$
declare
  v_result uuid;
begin
  v_result := public.send_contact_invitation(p_inviter, p_session, p_email, p_pseudo);
  return v_result is null and pg_temp.pending(p_inviter, p_invitee) is not null;
end;
$$;
grant execute on function pg_temp.invites(uuid, uuid, text, text, uuid) to service_role;

-- Nombre de tentatives du compteur par compte d'une opération (sujet :
-- SHA-256 de l'identifiant du compte). SECURITY DEFINER, comme ci-dessus.
create function pg_temp.attempts(p_action text, p_user_id uuid)
returns integer
language sql
stable
security definer
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action::text = p_action and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(p_user_id))
  ), 0);
$$;
grant execute on function pg_temp.attempts(text, uuid) to service_role;

insert into auth.users (id, email, email_confirmed_at) values
  (pg_temp.uid('a'), 'a@example.test', now()),
  (pg_temp.uid('b'), 'b@example.test', now()),
  (pg_temp.uid('c'), 'c@example.test', now()),
  (pg_temp.uid('d'), 'd@example.test', now()),
  (pg_temp.uid('e'), 'e@example.test', null),
  (pg_temp.uid('f'), 'f@example.test', now()),
  (pg_temp.uid('9'), 'h@example.test', now());
insert into public.profiles (user_id, pseudo, timezone) values
  (pg_temp.uid('a'), 'alice', 'Europe/Paris'),
  (pg_temp.uid('b'), 'bea', 'America/New_York'),
  (pg_temp.uid('c'), 'chloe', 'Asia/Tokyo'),
  (pg_temp.uid('d'), null, 'Europe/Paris'),
  (pg_temp.uid('e'), 'eve', 'Europe/Paris'),
  (pg_temp.uid('9'), 'hugo', 'Pacific/Kiritimati');
insert into auth.sessions (id, user_id)
select pg_temp.sid(s.code), pg_temp.uid(substr(s.code, 1, 1))
from (values ('a1'), ('a2'), ('b1'), ('b2'), ('c1'), ('d1'), ('e1')) as s (code);
select pg_temp.add_device(pg_temp.uid(substr(s.code, 1, 1)), pg_temp.sid(s.code))
from (values ('a1'), ('a2'), ('b1'), ('b2'), ('c1'), ('d1'), ('e1')) as s (code);
select public.mark_device_verified(pg_temp.uid(substr(s.code, 1, 1)), pg_temp.sid(s.code))
from (values ('a1'), ('b1'), ('c1'), ('d1'), ('e1')) as s (code);

-- Clés de A : un jeu remplacé et un jeu actif, avec sa sauvegarde ; B : un jeu.
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000001', pg_temp.uid('a'), decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex'));
update public.user_keys set superseded_at = now() where id = '0aaaaaaa-0000-7000-8000-000000000001';
insert into public.user_keys (id, user_id, enc_public_key, sign_public_key) values
  ('0aaaaaaa-0000-7000-8000-000000000002', pg_temp.uid('a'), decode(repeat('a3', 32), 'hex'), decode(repeat('a4', 32), 'hex')),
  ('0bbbbbbb-0000-7000-8000-000000000001', pg_temp.uid('b'), decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex'));
insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params) values
  ('0aaaaaaa-0000-7000-8000-000000000002', decode('01' || repeat('aa', 168), 'hex'),
   '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');

-- -----------------------------------------------------------------------------
-- 1. Droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'send_contact_invitation', array['uuid', 'uuid', 'text', 'text'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur send_contact_invitation');
select function_privs_are('public', 'send_contact_invitation', array['uuid', 'uuid', 'text', 'text'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur send_contact_invitation');
select function_privs_are('public', 'send_contact_invitation', array['uuid', 'uuid', 'text', 'text'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur send_contact_invitation');
select function_privs_are('public', 'accept_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur accept_contact_invitation');
select function_privs_are('public', 'accept_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur accept_contact_invitation');
select function_privs_are('public', 'accept_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur accept_contact_invitation');
select function_privs_are('public', 'decline_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur decline_contact_invitation');
select function_privs_are('public', 'decline_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur decline_contact_invitation');
select function_privs_are('public', 'decline_contact_invitation', array['uuid', 'uuid', 'uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur decline_contact_invitation');
select function_privs_are('public', 'remove_contact', array['uuid', 'uuid', 'uuid'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur remove_contact');
select function_privs_are('public', 'remove_contact', array['uuid', 'uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur remove_contact');
select function_privs_are('public', 'remove_contact', array['uuid', 'uuid', 'uuid'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur remove_contact');
select function_privs_are('private', 'purge_contact_invitations', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur la purge des invitations');
select function_privs_are('private', 'purge_contact_invitations', array[]::text[],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur la purge des invitations');
select function_privs_are('private', 'purge_contact_invitation_cooldowns', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur la purge des délais');
select function_privs_are('private', 'purge_contact_invitation_cooldowns', array[]::text[],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur la purge des délais');
-- Fonctions internes (relecture 4a, N2) : aucun EXECUTE ni pour authenticated
-- ni pour service_role ; elles ne s'exécutent que depuis des fonctions
-- SECURITY DEFINER (ou comme trigger).
select function_privs_are('private', 'account_is_invitable', array['uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.account_is_invitable (interne)');
select function_privs_are('private', 'account_is_invitable', array['uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.account_is_invitable (interne)');
select function_privs_are('private', 'lock_contact_pair', array['uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.lock_contact_pair (interne)');
select function_privs_are('private', 'lock_contact_pair', array['uuid', 'uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.lock_contact_pair (interne)');
select function_privs_are('private', 'consume_account_attempt', array['private.auth_attempt_action', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.consume_account_attempt (interne)');
select function_privs_are('private', 'consume_account_attempt', array['private.auth_attempt_action', 'uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.consume_account_attempt (interne)');
select function_privs_are('private', 'session_has_verified_device', array['uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.session_has_verified_device (interne)');
select function_privs_are('private', 'session_has_verified_device', array['uuid', 'uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.session_has_verified_device (interne)');
select function_privs_are('private', 'start_contact_invitation_cooldown', array['uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.start_contact_invitation_cooldown (interne)');
select function_privs_are('private', 'start_contact_invitation_cooldown', array['uuid', 'uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.start_contact_invitation_cooldown (interne)');
select function_privs_are('private', 'create_contact_pair', array['uuid', 'uuid'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.create_contact_pair (interne)');
select function_privs_are('private', 'create_contact_pair', array['uuid', 'uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.create_contact_pair (interne)');
select function_privs_are('private', 'contact_invitation_lifetime', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.contact_invitation_lifetime (interne)');
select function_privs_are('private', 'contact_invitation_lifetime', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.contact_invitation_lifetime (interne)');
select function_privs_are('private', 'contact_invitation_cooldown', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.contact_invitation_cooldown (interne)');
select function_privs_are('private', 'contact_invitation_cooldown', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.contact_invitation_cooldown (interne)');
select function_privs_are('private', 'contact_invitations_apply_rules', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.contact_invitations_apply_rules (interne)');
select function_privs_are('private', 'contact_invitations_apply_rules', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.contact_invitations_apply_rules (interne)');
-- Seules fonctions internes exécutables par authenticated : celles de la RLS
-- et de la vue (liste blanche complète : 008).
select function_privs_are('private', 'received_invitation_inviter_is_invitable', array['uuid'],
  'authenticated', array['EXECUTE'], 'authenticated a EXECUTE sur received_invitation_inviter_is_invitable (politique RLS)');
select function_privs_are('private', 'received_invitation_inviter_is_invitable', array['uuid'],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur received_invitation_inviter_is_invitable');
select function_privs_are('private', 'visible_contact_profiles', array[]::text[],
  'authenticated', array['EXECUTE'], 'authenticated a EXECUTE sur visible_contact_profiles (vue)');
select function_privs_are('private', 'visible_contact_profiles', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur visible_contact_profiles');
select ok(
  not has_table_privilege('anon', 'private.contact_invitation_cooldowns', 'select, insert, update, delete, truncate')
    and not has_table_privilege('authenticated', 'private.contact_invitation_cooldowns', 'select, insert, update, delete, truncate')
    and not has_table_privilege('service_role', 'private.contact_invitation_cooldowns', 'select, insert, update, delete, truncate'),
  'aucun rôle de l''API n''accède aux délais de réinvitation (qui a refusé ou retiré qui)'
);

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v')
   from pg_proc as p
   where p.oid in ('public.send_contact_invitation(uuid, uuid, text, text)'::regprocedure,
                   'public.accept_contact_invitation(uuid, uuid, uuid)'::regprocedure,
                   'public.decline_contact_invitation(uuid, uuid, uuid)'::regprocedure,
                   'public.remove_contact(uuid, uuid, uuid)'::regprocedure)),
  'les quatre fonctions sont SECURITY DEFINER, search_path vide, VOLATILE'
);
select ok(
  (select bool_and(not p.prosecdef)
   from pg_proc as p
   where p.oid in ('private.session_has_verified_device(uuid, uuid)'::regprocedure,
                   'private.lock_contact_pair(uuid, uuid)'::regprocedure,
                   'private.consume_account_attempt(private.auth_attempt_action, uuid)'::regprocedure,
                   'private.start_contact_invitation_cooldown(uuid, uuid)'::regprocedure,
                   'private.create_contact_pair(uuid, uuid)'::regprocedure,
                   'private.account_is_invitable(uuid)'::regprocedure))
  and (select bool_and(p.prosecdef and p.provolatile = 's' and p.proconfig @> array['search_path=""']) from pg_proc as p
       where p.oid in ('private.visible_contact_profiles()'::regprocedure,
                       'private.received_invitation_inviter_is_invitable(uuid)'::regprocedure)),
  'les règles internes sont SECURITY INVOKER ; seules visible_contact_profiles et received_invitation_inviter_is_invitable sont SECURITY DEFINER (STABLE, search_path vide)'
);

select ok(
  has_table_privilege('authenticated', 'public.contact_invitations', 'select')
    and has_table_privilege('authenticated', 'public.contacts', 'select')
    and has_table_privilege('authenticated', 'public.contact_profiles', 'select')
    and not has_table_privilege('authenticated', 'public.contact_invitations', 'insert, update, delete, truncate')
    and not has_table_privilege('authenticated', 'public.contacts', 'insert, update, delete, truncate')
    and not has_table_privilege('authenticated', 'public.contact_profiles', 'insert, update, delete, truncate'),
  'authenticated lit les invitations, contacts et profils de contacts, sans aucun droit d''écriture'
);
select ok(
  not has_table_privilege('service_role', 'public.contact_invitations', 'select, insert, update, delete, truncate')
    and not has_table_privilege('service_role', 'public.contacts', 'select, insert, update, delete, truncate')
    and not has_table_privilege('anon', 'public.contact_profiles', 'select'),
  'service_role n''a aucun droit direct sur les tables (écritures par les fonctions) ; anon ne lit pas la vue'
);
select columns_are('public', 'contact_profiles', array['user_id', 'pseudo'],
  'la vue contact_profiles n''expose que user_id et pseudo (jamais le fuseau)');
select ok(
  not has_column_privilege('authenticated', 'public.user_keys', 'published_by_device_id', 'select')
    and has_column_privilege('authenticated', 'public.user_keys', 'sign_public_key', 'select'),
  'user_keys : published_by_device_id n''est plus lisible par les clients, les clés publiques le sont'
);
select is(
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'user_key_backups'),
  2::bigint,
  'user_key_backups : aucune politique ajoutée (sauvegarde lisible par son seul propriétaire)'
);

-- Appel réel refusé à authenticated (anon : test 008).
select pg_temp.act_as(pg_temp.uid('a'), pg_temp.sid('a1'));
set local role authenticated;
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'bea') $$,
  '42501', null, 'authenticated ne peut pas appeler send_contact_invitation');
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), pg_temp.uid('0')) $$,
  '42501', null, 'authenticated ne peut pas appeler accept_contact_invitation');
select throws_ok(
  $$ select public.decline_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), pg_temp.uid('0')) $$,
  '42501', null, 'authenticated ne peut pas appeler decline_contact_invitation');
select throws_ok(
  $$ select public.remove_contact(pg_temp.uid('a'), pg_temp.sid('a1'), pg_temp.uid('b')) $$,
  '42501', null, 'authenticated ne peut pas appeler remove_contact');
select throws_ok(
  $$ select published_by_device_id from public.user_keys $$,
  '42501', null, 'authenticated ne lit pas user_keys.published_by_device_id, même pour ses propres clés');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 2. Arguments, appareil vérifié, pseudo
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, null) $$,
  '22023', 'paramètres invalides', 'envoi : aucune cible, 22023 neutre');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'b@example.test', 'bea') $$,
  '22023', 'paramètres invalides', 'envoi : deux cibles à la fois, 22023 neutre');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'B@example.test', null) $$,
  '22023', 'paramètres invalides', 'envoi : email non normalisé (majuscules), 22023 neutre');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'b @example.test', null) $$,
  '22023', 'paramètres invalides', 'envoi : email avec espace, 22023 neutre');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'Bea') $$,
  '22023', 'paramètres invalides', 'envoi : pseudo hors du domaine, 22023 neutre (pas 23514 avec le nom du domaine)');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), null, null, 'bea') $$,
  '22023', 'paramètres invalides', 'envoi : session NULL, 22023 neutre');
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null) $$,
  '22023', 'paramètres invalides', 'acceptation : argument NULL, 22023 neutre');
select throws_ok(
  $$ select public.decline_contact_invitation(null, pg_temp.sid('a1'), pg_temp.uid('0')) $$,
  '22023', 'paramètres invalides', 'refus : argument NULL, 22023 neutre');
select throws_ok(
  $$ select public.remove_contact(pg_temp.uid('a'), pg_temp.sid('a1'), null) $$,
  '22023', 'paramètres invalides', 'retrait : argument NULL, 22023 neutre');

select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a2'), null, 'bea') $$,
  '42501', 'opération non autorisée', 'envoi refusé depuis un appareil non vérifié (42501 générique)');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('b1'), null, 'bea') $$,
  '42501', 'opération non autorisée', 'envoi refusé avec la session d''un autre compte (N3)');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('d'), pg_temp.sid('d1'), null, 'bea') $$,
  '42501', 'opération non autorisée', 'envoi refusé à un invitant sans pseudo (même message)');
select throws_ok(
  $$ select public.remove_contact(pg_temp.uid('a'), pg_temp.sid('a2'), pg_temp.uid('b')) $$,
  '42501', 'opération non autorisée', 'retrait refusé depuis un appareil non vérifié');
select is(pg_temp.attempts('contact_invitation', pg_temp.uid('a')), 0,
  'les appels refusés (arguments, appareil) ne consomment pas le compteur de l''invitant');

-- -----------------------------------------------------------------------------
-- 3. Envoi : invitation créée
-- -----------------------------------------------------------------------------

select ok(
  pg_temp.invites(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'bea', pg_temp.uid('b')),
  'A invite B par pseudo : invitation créée, NULL renvoyé (aucun compte à prévenir, ADR 0023)'
);
select ok(
  exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted),
  'l''envoi prend un verrou consultatif de transaction (paire non orientée)'
);
reset role;
select results_eq(
  $$ select status::text, created_at = now(), expires_at = now() + interval '720 hours', responded_at is null
     from public.contact_invitations where inviter_id = pg_temp.uid('a') and invitee_id = pg_temp.uid('b') $$,
  $$ values ('pending', true, true, true) $$,
  'invitation en attente, datée par le serveur, valable 30 jours (720 heures), sans réponse'
);
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'contact_invitation_sent' $$,
  $$ select pg_temp.uid('a'), pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('b')) $$,
  'journal contact_invitation_sent : acteur A, cible l''invitation (ni pseudo ni email)'
);
select is(pg_temp.attempts('contact_invitation', pg_temp.uid('a')), 1,
  'le compteur de l''invitant compte l''envoi');
select ok(not pg_temp.email_attributed(pg_temp.uid('b')) and pg_temp.email_counters() = 0,
  'l''envoi n''attribue aucun email : aucun compteur contact_invitation_email (ADR 0023, D2)');

-- -----------------------------------------------------------------------------
-- 4. Cas silencieux : tous NULL, rien de visible pour l'invitant
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'inconnu'), null::uuid,
  'silencieux : pseudo inconnu');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'personne@example.test', null), null::uuid,
  'silencieux : email inconnu');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'e@example.test', null), null::uuid,
  'silencieux : email non confirmé');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'f@example.test', null), null::uuid,
  'silencieux : compte confirmé sans profil');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'alice'), null::uuid,
  'silencieux : soi-même (par pseudo)');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'a@example.test', null), null::uuid,
  'silencieux : soi-même (par email)');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'b@example.test', null), null::uuid,
  'silencieux : invitation déjà en attente (même cible par email)');
reset role;

select is(pg_temp.attempts('contact_invitation', pg_temp.uid('a')), 8,
  'chaque appel valide est compté, silencieux compris (1 envoi + 7 silencieux) : le verrou ne dit rien des cibles');
select is(pg_temp.email_counters(), 0::bigint,
  'ni l''envoi ni un cas silencieux n''attribue d''email (aucun compteur contact_invitation_email)');
select is((select count(*) from public.contact_invitations), 1::bigint,
  'les cas silencieux ne créent aucune invitation');
select is((select count(*) from audit.audit_log where action::text like 'contact_%'), 1::bigint,
  'les cas silencieux ne journalisent rien');

-- Ce que l'invitant voit (client) : rien, que l'invitation existe ou non.
select pg_temp.act_as(pg_temp.uid('a'), pg_temp.sid('a1'));
set local role authenticated;
select is_empty('select 1 from public.contact_invitations',
  'l''invitant ne voit pas ses invitations envoyées (anti-énumération)');
select is_empty('select 1 from public.contact_profiles',
  'l''invitant ne voit pas le profil du compte invité');
select is_empty('select 1 from public.contacts', 'aucun contact pour l''invitant');
select is_empty($$ select 1 from public.user_keys where user_id = pg_temp.uid('b') $$,
  'l''invitant ne lit pas les clés du compte invité');
reset role;

-- Ce que l'invité voit : l'invitation et le pseudo de l'invitant, depuis un
-- appareil vérifié seulement.
select pg_temp.act_as(pg_temp.uid('b'), pg_temp.sid('b1'));
set local role authenticated;
select results_eq(
  'select inviter_id, invitee_id, status::text from public.contact_invitations',
  $$ values (pg_temp.uid('a'), pg_temp.uid('b'), 'pending') $$,
  'l''invité voit l''invitation reçue en attente'
);
select results_eq(
  'select user_id, pseudo from public.contact_profiles',
  $$ values (pg_temp.uid('a'), 'alice'::text) $$,
  'l''invité voit le pseudo de l''invitant (et rien d''autre de son profil)'
);
select is_empty($$ select 1 from public.profiles where user_id = pg_temp.uid('a') $$,
  'l''invité ne lit pas le profil complet de l''invitant (fuseau)');
select is_empty($$ select 1 from public.user_keys where user_id = pg_temp.uid('a') $$,
  'l''invité ne lit pas les clés de l''invitant avant l''acceptation');
reset role;
select pg_temp.act_as(pg_temp.uid('b'), pg_temp.sid('b2'));
set local role authenticated;
select is_empty('select 1 from public.contact_invitations',
  'depuis un appareil non vérifié, l''invité ne voit pas ses invitations');
select is_empty('select 1 from public.contact_profiles',
  'depuis un appareil non vérifié, aucun profil de contact');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 5. Acceptation
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'),
       pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('b'))) $$,
  'P0002', 'invitation introuvable', 'IDOR : C ne peut pas accepter l''invitation adressée à B');
select throws_ok(
  $$ select public.decline_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'),
       pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('b'))) $$,
  'P0002', 'invitation introuvable', 'IDOR : C ne peut pas refuser l''invitation adressée à B');
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), pg_temp.uid('0')) $$,
  'P0002', 'invitation introuvable', 'invitation inconnue : même erreur');
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b2'),
       pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('b'))) $$,
  '42501', 'opération non autorisée', 'acceptation refusée depuis un appareil non vérifié');

create temporary table accepted_invitation as select pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('b')) as id;
grant select on accepted_invitation to service_role;

select is(
  public.accept_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), (select id from accepted_invitation)),
  pg_temp.uid('a'),
  'B accepte : l''identifiant de l''invitant est renvoyé'
);
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), (select id from accepted_invitation)) $$,
  'P0002', 'invitation introuvable', 'double acceptation : la seconde trouve l''invitation close');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'bea'), null::uuid,
  'silencieux : déjà contacts');
select is(public.send_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'alice'), null::uuid,
  'silencieux : déjà contacts, dans l''autre sens');
reset role;

select results_eq(
  'select owner_id, contact_id from public.contacts order by owner_id',
  $$ values (pg_temp.uid('a'), pg_temp.uid('b')), (pg_temp.uid('b'), pg_temp.uid('a')) $$,
  'l''acceptation crée les deux lignes de contacts'
);
select results_eq(
  $$ select status::text, responded_at = now() from public.contact_invitations where id = (select id from accepted_invitation) $$,
  $$ values ('accepted', true) $$,
  'l''invitation est close (accepted), réponse datée par le serveur'
);
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'contact_invitation_accepted' $$,
  $$ select pg_temp.uid('b'), id from accepted_invitation $$,
  'journal contact_invitation_accepted : acteur l''invité, cible l''invitation'
);
select ok(not pg_temp.email_attributed(pg_temp.uid('a')),
  'une acceptation n''envoie pas d''email');

-- Lecture entre contacts.
select pg_temp.act_as(pg_temp.uid('b'), pg_temp.sid('b1'));
set local role authenticated;
select results_eq('select owner_id, contact_id from public.contacts',
  $$ values (pg_temp.uid('b'), pg_temp.uid('a')) $$, 'B voit sa ligne de contact avec A');
select results_eq('select user_id, pseudo from public.contact_profiles',
  $$ values (pg_temp.uid('a'), 'alice'::text) $$, 'B voit le pseudo de son contact A');
select results_eq(
  $$ select id, superseded_at is null from public.user_keys where user_id = pg_temp.uid('a') order by id $$,
  $$ values ('0aaaaaaa-0000-7000-8000-000000000001'::uuid, false), ('0aaaaaaa-0000-7000-8000-000000000002'::uuid, true) $$,
  'B lit les clés publiques de A : jeu actif et jeu remplacé'
);
select is_empty('select 1 from public.user_key_backups',
  'B ne lit jamais la sauvegarde chiffrée de son contact A');
select is_empty('select 1 from public.contact_invitations',
  'une invitation acceptée n''est plus visible');
reset role;
select pg_temp.act_as(pg_temp.uid('b'), pg_temp.sid('b2'));
set local role authenticated;
select is_empty('select 1 from public.contacts', 'depuis un appareil non vérifié, aucun contact visible');
select is_empty($$ select 1 from public.user_keys where user_id = pg_temp.uid('a') $$,
  'depuis un appareil non vérifié, les clés des contacts sont illisibles');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 6. Refus, délai de 30 jours, invitation réciproque
-- -----------------------------------------------------------------------------

set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('a'), pg_temp.sid('a1'), 'c@example.test', null, pg_temp.uid('c')),
  'A invite C par email confirmé (invitation créée, NULL renvoyé)');
create temporary table declined_invitation as select pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('c')) as id;
grant select on declined_invitation to service_role;
select lives_ok(
  $$ select public.decline_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'), (select id from declined_invitation)) $$,
  'C refuse l''invitation de A');
select throws_ok(
  $$ select public.decline_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'), (select id from declined_invitation)) $$,
  'P0002', 'invitation introuvable', 'second refus : l''invitation est close');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'chloe'), null::uuid,
  'silencieux : refus de ce couple il y a moins de 30 jours');
reset role;
select results_eq(
  $$ select status::text, responded_at is not null from public.contact_invitations where id = (select id from declined_invitation) $$,
  $$ values ('declined', true) $$, 'invitation refusée, réponse datée');
select is((select count(*) from public.contact_invitations where inviter_id = pg_temp.uid('a') and invitee_id = pg_temp.uid('c')),
  1::bigint, 'aucune nouvelle invitation pendant le délai');
select ok(pg_temp.has_cooldown(pg_temp.uid('a'), pg_temp.uid('c')) and not pg_temp.has_cooldown(pg_temp.uid('c'), pg_temp.uid('a')),
  'le refus ouvre un délai orienté : A (refusé) envers C, pas C envers A');
select results_eq(
  $$ select actor_id, target_id from audit.audit_log where action = 'contact_invitation_declined' $$,
  $$ select pg_temp.uid('c'), id from declined_invitation $$,
  'journal contact_invitation_declined : acteur l''invité, cible l''invitation');

-- Le délai est orienté : C, qui a refusé, peut inviter A ; l'invitation de A
-- vers C vaut alors acceptation (examinée avant le délai).
set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('c'), pg_temp.sid('c1'), null, 'alice', pg_temp.uid('a')),
  'C, qui avait refusé, peut inviter A (délai orienté)');
-- B1 : par EMAIL, l'invitation réciproque est un cas silencieux (sinon A,
-- en essayant des adresses, verrait apparaître le contact et apprendrait
-- l'email de C).
create temporary table a_attempts_b1 as select pg_temp.attempts('contact_invitation', pg_temp.uid('a')) as n;
grant select on a_attempts_b1 to service_role;
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'c@example.test', null), null::uuid,
  'B1 : invitation réciproque par email : NULL (silencieux)');
reset role;
select ok(
  pg_temp.pending(pg_temp.uid('c'), pg_temp.uid('a')) is not null
    and pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('c')) is null
    and not exists (select 1 from public.contacts where pg_temp.uid('c') in (owner_id, contact_id))
    and pg_temp.attempts('contact_invitation', pg_temp.uid('a')) = (select n + 1 from a_attempts_b1),
  'B1 : par email, rien n''est créé ni accepté, l''invitation de C reste en attente, l''appel est compté'
);
set local role service_role;
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'chloe'), null::uuid,
  'invitation réciproque par PSEUDO : acceptation, NULL (aucun email), même pendant le délai du refus de C');
reset role;
select ok(
  exists (select 1 from public.contacts where owner_id = pg_temp.uid('a') and contact_id = pg_temp.uid('c'))
    and exists (select 1 from public.contacts where owner_id = pg_temp.uid('c') and contact_id = pg_temp.uid('a')),
  'invitation réciproque : A et C sont contacts (deux sens)'
);
select results_eq(
  $$ select status::text, (select actor_id from audit.audit_log where action = 'contact_invitation_accepted' and target_id = i.id)
     from public.contact_invitations as i where inviter_id = pg_temp.uid('c') and invitee_id = pg_temp.uid('a') $$,
  $$ values ('accepted', pg_temp.uid('a')) $$,
  'invitation réciproque : l''invitation de C est acceptée, journal au nom de A'
);
select is((select count(*) from public.contact_invitations where status = 'pending'), 0::bigint,
  'invitation réciproque : aucune invitation en attente ne subsiste');
select ok(not pg_temp.has_cooldown(pg_temp.uid('a'), pg_temp.uid('c')),
  'la création de la relation efface les délais du couple');

-- Après 30 jours, l'invitant refusé peut réinviter (B et C ne sont pas
-- contacts : B invite C, C refuse, puis 31 jours passent).
set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'chloe', pg_temp.uid('c')),
  'B invite C');
select public.decline_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'), pg_temp.pending(pg_temp.uid('b'), pg_temp.uid('c')));
reset role;
select pg_temp.age_cooldown(pg_temp.uid('b'), pg_temp.uid('c'), interval '31 days');
set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'chloe', pg_temp.uid('c')),
  'après 30 jours, l''invitant refusé peut réinviter');
reset role;

-- -----------------------------------------------------------------------------
-- 7. Expiration, pseudo exigé pour accepter
-- -----------------------------------------------------------------------------

set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('a'), pg_temp.sid('a1'), 'd@example.test', null, pg_temp.uid('d')),
  'A invite D (sans pseudo) par email');
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('d'), pg_temp.sid('d1'), pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('d'))) $$,
  '42501', 'opération non autorisée', 'accepter exige un pseudo (42501 générique)');
reset role;
create temporary table expired_invitation as select pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('d')) as id;
grant select on expired_invitation to service_role;
select pg_temp.age_invitations(pg_temp.uid('a'), pg_temp.uid('d'), interval '721 hours');
select public.set_pseudo(pg_temp.uid('d'), 'dan');

select pg_temp.act_as(pg_temp.uid('d'), pg_temp.sid('d1'));
set local role authenticated;
select is_empty('select 1 from public.contact_invitations', 'une invitation expirée est invisible pour l''invité');
select is_empty('select 1 from public.contact_profiles', 'l''invitant d''une invitation expirée n''est plus visible');
reset role;
select set_config('request.jwt.claims', '', true);

set local role service_role;
select throws_ok(
  $$ select public.accept_contact_invitation(pg_temp.uid('d'), pg_temp.sid('d1'), (select id from expired_invitation)) $$,
  'P0002', 'invitation introuvable', 'une invitation expirée ne s''accepte pas (même erreur)');
select throws_ok(
  $$ select public.decline_contact_invitation(pg_temp.uid('d'), pg_temp.sid('d1'), (select id from expired_invitation)) $$,
  'P0002', 'invitation introuvable', 'une invitation expirée ne se refuse pas (même erreur)');
select ok(pg_temp.invites(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'dan', pg_temp.uid('d')),
  'une invitation expirée est traitée comme absente : A peut réinviter D');
reset role;
select ok(
  not exists (select 1 from public.contact_invitations where id = (select id from expired_invitation))
    and pg_temp.pending(pg_temp.uid('a'), pg_temp.uid('d')) is not null,
  'l''invitation expirée est supprimée, une nouvelle la remplace'
);

-- -----------------------------------------------------------------------------
-- 8. Plafonds : aucun email attribué à l'envoi (ADR 0023, D2 : l'email est
-- différé et regroupé par le planificateur, testé en 040), 20 envois par
-- invitant
-- -----------------------------------------------------------------------------

-- E confirme son email (non confirmé, il ne pouvait ni recevoir ni, depuis
-- N1, envoyer d'invitation) : il sert d'invitant ci-dessous.
update auth.users set email_confirmed_at = now() where id = pg_temp.uid('e');

set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'hugo', pg_temp.uid('9')),
  'H : première invitation créée, aucun compte désigné (NULL)');
select is(public.send_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'hugo'), null::uuid,
  'H : 2e invitation, NULL');
select is(public.send_contact_invitation(pg_temp.uid('c'), pg_temp.sid('c1'), null, 'hugo'), null::uuid,
  'H : 3e invitation, NULL');
select is(public.send_contact_invitation(pg_temp.uid('e'), pg_temp.sid('e1'), null, 'hugo'), null::uuid,
  'H : 4e invitation, NULL');
reset role;
select ok(
  (select count(*) from public.contact_invitations where invitee_id = pg_temp.uid('9') and status = 'pending') = 4
    and not pg_temp.email_attributed(pg_temp.uid('9')),
  'les quatre invitations sont créées (visibles dans l''application), sans aucun email attribué à l''envoi');

-- E a fait 1 envoi ; 19 de plus (silencieux) atteignent 20 ; le 21e est refusé.
create function pg_temp.send_many(p_count integer)
returns void
language plpgsql
as $$
begin
  for i in 1..p_count loop
    perform public.send_contact_invitation(pg_temp.uid('e'), pg_temp.sid('e1'), null, 'inconnu' || i);
  end loop;
end;
$$;
grant execute on function pg_temp.send_many(integer) to service_role;
set local role service_role;
select lives_ok('select pg_temp.send_many(19)', 'E : 20 envois en 24 h sont permis (le 20e verrouille)');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('e'), pg_temp.sid('e1'), null, 'inconnu') $$,
  '23514', 'trop d''invitations', 'E : le 21e envoi est refusé (23514)');
select throws_ok(
  $$ select public.send_contact_invitation(pg_temp.uid('e'), pg_temp.sid('e1'), null, 'alice') $$,
  '23514', 'trop d''invitations', 'E : même refus vers un compte existant (aucune différence selon la cible)');
reset role;

-- -----------------------------------------------------------------------------
-- 9. Retrait
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.remove_contact(pg_temp.uid('b'), pg_temp.sid('b1'), pg_temp.uid('a')), true,
  'B retire A : true');
select is(public.remove_contact(pg_temp.uid('b'), pg_temp.sid('b1'), pg_temp.uid('a')), false,
  'second retrait : false (idempotent)');
select is(public.remove_contact(pg_temp.uid('b'), pg_temp.sid('b1'), pg_temp.uid('c')), false,
  'retirer un compte qui n''est pas un contact : false');
reset role;
select is((select count(*) from public.contacts where pg_temp.uid('b') in (owner_id, contact_id)), 0::bigint,
  'le retrait supprime les deux sens');
select is(
  (select count(*) from audit.audit_log where action = 'contact_removed'
     and actor_id = pg_temp.uid('b') and target_id = pg_temp.uid('a')),
  1::bigint, 'journal contact_removed : une seule fois, acteur B, cible A');
select pg_temp.act_as(pg_temp.uid('b'), pg_temp.sid('b1'));
set local role authenticated;
select is_empty($$ select 1 from public.user_keys where user_id = pg_temp.uid('a') $$,
  'après le retrait, B ne lit plus les clés de A');
select is_empty($$ select 1 from public.contact_profiles where user_id = pg_temp.uid('a') $$,
  'après le retrait, B ne voit plus le pseudo de A');
reset role;
select set_config('request.jwt.claims', '', true);
select ok(pg_temp.has_cooldown(pg_temp.uid('a'), pg_temp.uid('b')) and not pg_temp.has_cooldown(pg_temp.uid('b'), pg_temp.uid('a')),
  'B retire A : délai orienté de A (retiré) envers B, pas de B envers A');

-- A, retiré, ne peut pas réinviter B : silencieux, compté comme les autres.
create temporary table a_attempts_before as select pg_temp.attempts('contact_invitation', pg_temp.uid('a')) as n;
grant select on a_attempts_before to service_role;
set local role service_role;
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'bea'), null::uuid,
  'silencieux : le compte retiré ne réinvite pas celui qui l''a retiré pendant 30 jours');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), 'b@example.test', null), null::uuid,
  'silencieux aussi par email');
reset role;
select is(pg_temp.attempts('contact_invitation', pg_temp.uid('a')), (select n + 2 from a_attempts_before),
  'les envois bloqués par le délai sont comptés comme les autres appels');
select is((select count(*) from public.contact_invitations where inviter_id = pg_temp.uid('a') and invitee_id = pg_temp.uid('b') and status = 'pending'),
  0::bigint, 'aucune invitation créée pendant le délai de retrait');

-- B, qui a retiré, peut réinviter A tout de suite ; l'invitation de A en
-- retour vaut acceptation (réciprocité inchangée, même pendant le délai).
set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'alice', pg_temp.uid('a')),
  'celui qui a retiré peut réinviter aussitôt');
select is(public.send_contact_invitation(pg_temp.uid('a'), pg_temp.sid('a1'), null, 'bea'), null::uuid,
  'invitation réciproque pendant le délai de retrait : acceptation (NULL, aucun email)');
reset role;
select ok(
  exists (select 1 from public.contacts where owner_id = pg_temp.uid('a') and contact_id = pg_temp.uid('b'))
    and exists (select 1 from public.contacts where owner_id = pg_temp.uid('b') and contact_id = pg_temp.uid('a'))
    and not pg_temp.has_cooldown(pg_temp.uid('a'), pg_temp.uid('b')),
  'réciprocité : A et B de nouveau contacts, délai du couple effacé'
);

-- A retire B à son tour : B est retenu ; le délai se lève après 30 jours.
set local role service_role;
select is(public.remove_contact(pg_temp.uid('a'), pg_temp.sid('a1'), pg_temp.uid('b')), true, 'A retire B');
select is(public.send_contact_invitation(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'alice'), null::uuid,
  'silencieux : B, retiré par A, ne réinvite pas A');
reset role;
select pg_temp.age_cooldown(pg_temp.uid('b'), pg_temp.uid('a'), interval '721 hours');
set local role service_role;
select ok(pg_temp.invites(pg_temp.uid('b'), pg_temp.sid('b1'), null, 'alice', pg_temp.uid('a')),
  'après 30 jours, le délai de retrait est levé : B peut réinviter A');
reset role;

-- -----------------------------------------------------------------------------
-- 10. Contraintes et triggers
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.contacts (owner_id, contact_id) values (pg_temp.uid('c'), pg_temp.uid('d')) $$,
  '23503', null, 'symétrie : une ligne de contact sans la ligne inverse est refusée (clé étrangère réflexive)');
select throws_ok(
  $$ insert into public.contacts (owner_id, contact_id) values (pg_temp.uid('c'), pg_temp.uid('c')) $$,
  '23514', null, 'un compte n''est pas son propre contact');
insert into public.contacts (owner_id, contact_id) values (pg_temp.uid('c'), pg_temp.uid('d')), (pg_temp.uid('d'), pg_temp.uid('c'));
delete from public.contacts where owner_id = pg_temp.uid('c') and contact_id = pg_temp.uid('d');
select is((select count(*) from public.contacts where pg_temp.uid('d') in (owner_id, contact_id)), 0::bigint,
  'symétrie : supprimer un sens supprime l''autre (ON DELETE CASCADE réflexif)');
select throws_ok(
  $$ insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.uid('c'), pg_temp.uid('c')) $$,
  '23514', null, 'une invitation ne vise pas son auteur');
select throws_ok(
  $$ insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.uid('b'), pg_temp.uid('a')) $$,
  '23505', null, 'au plus une invitation en attente par couple orienté (index unique partiel)');
select throws_ok(
  $$ insert into private.contact_invitation_cooldowns (inviter_id, invitee_id) values (pg_temp.uid('c'), pg_temp.uid('c')) $$,
  '23514', null, 'un délai de réinvitation ne vise pas son propre compte');
insert into public.contact_invitations (inviter_id, invitee_id, status, created_at, expires_at, responded_at)
values (pg_temp.uid('d'), pg_temp.uid('c'), 'accepted', now() - interval '1 year', now() - interval '1 year', now() - interval '1 year');
select results_eq(
  $$ select status::text, created_at = now(), expires_at = now() + interval '720 hours', responded_at is null
     from public.contact_invitations where inviter_id = pg_temp.uid('d') and invitee_id = pg_temp.uid('c') $$,
  $$ values ('pending', true, true, true) $$,
  'à l''insertion, statut et dates imposés par la base, quelle que soit la valeur fournie (propriétaire compris)'
);
select throws_ok(
  $$ update public.contact_invitations set expires_at = expires_at + interval '1 day'
     where inviter_id = pg_temp.uid('d') and invitee_id = pg_temp.uid('c') $$,
  '42501', null, 'la date d''expiration ne se modifie pas');
select throws_ok(
  $$ update public.contact_invitations set status = 'pending' where id = (select id from declined_invitation) $$,
  '42501', null, 'une invitation close est définitive (propriétaire compris)');

-- -----------------------------------------------------------------------------
-- 11. Purge et suppression du compte
-- -----------------------------------------------------------------------------

-- État : une invitation en attente expire ; les invitations closes (dont le
-- refus récent de A par C) sont purgeables quel que soit leur âge, le délai
-- de réinvitation étant porté par private.contact_invitation_cooldowns. Le
-- délai B → C a 31 jours (échu) ; un délai récent D → C est ajouté.
select pg_temp.age_invitations(pg_temp.uid('d'), pg_temp.uid('c'), interval '721 hours');
insert into private.contact_invitation_cooldowns (inviter_id, invitee_id) values (pg_temp.uid('d'), pg_temp.uid('c'));
create temporary table purge_expected as
  select (select count(*) from public.contact_invitations
          where (status = 'pending' and expires_at <= now()) or status <> 'pending') as n,
         (select count(*) from private.contact_invitation_cooldowns
          where started_at <= now() - interval '720 hours') as cooldowns;
grant select on purge_expected to service_role;
set local role service_role;
select cmp_ok((select n from purge_expected), '>=', 2::bigint,
  'la purge a au moins une invitation expirée et une invitation close à supprimer (garde-fou du test)');
select is(private.purge_contact_invitations(), (select n from purge_expected),
  'la purge supprime les invitations expirées et toutes les invitations closes');
select is(private.purge_contact_invitations(), 0::bigint, 'la purge est idempotente');
select cmp_ok((select cooldowns from purge_expected), '>=', 1::bigint,
  'au moins un délai échu à purger (garde-fou du test)');
select is(private.purge_contact_invitation_cooldowns(), (select cooldowns from purge_expected),
  'la purge des délais supprime les délais échus');
select is(private.purge_contact_invitation_cooldowns(), 0::bigint, 'la purge des délais est idempotente');
reset role;
select ok(
  not exists (select 1 from public.contact_invitations where id = (select id from declined_invitation))
    and pg_temp.has_cooldown(pg_temp.uid('d'), pg_temp.uid('c'))
    and not pg_temp.has_cooldown(pg_temp.uid('b'), pg_temp.uid('c')),
  'invitation refusée purgée, délai récent conservé, délai échu supprimé'
);

-- Suppression du compte de A : profil, invitations envoyées et reçues,
-- contacts dans les deux sens et délais dans les deux sens disparaissent en
-- cascade.
insert into private.contact_invitation_cooldowns (inviter_id, invitee_id) values
  (pg_temp.uid('a'), pg_temp.uid('d')), (pg_temp.uid('e'), pg_temp.uid('a'));
delete from auth.users where id = pg_temp.uid('a');
select results_eq(
  $$ select (select count(*) from public.contacts where pg_temp.uid('a') in (owner_id, contact_id)),
            (select count(*) from public.contact_invitations where pg_temp.uid('a') in (inviter_id, invitee_id)),
            (select count(*) from public.contacts where pg_temp.uid('c') in (owner_id, contact_id)),
            (select count(*) from private.contact_invitation_cooldowns where pg_temp.uid('a') in (inviter_id, invitee_id)) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'suppression du compte : contacts, invitations et délais (deux sens) du compte supprimés en cascade'
);
select ok(
  (select count(*) from audit.audit_log where action::text like 'contact_%' and actor_id = pg_temp.uid('a')) > 0,
  'le journal survit à la suppression du compte (aucune clé étrangère)'
);

select * from finish();

rollback;
