-- =============================================================================
-- Tests de la suppression du compte par son titulaire (pgTAP), migration
-- 20261221090000_account_deletion (ADR 0049, D1) :
--   1. structure et droits : public.delete_own_account() SECURITY DEFINER,
--      search_path vide, VOLATILE, renvoie text, EXECUTE pour authenticated
--      SEULEMENT (ni anon, ni service_role, ni PUBLIC) ; verrou consultatif ;
--      valeur account_deleted de audit.audit_action, refusée par
--      public.record_auth_event (écrite par la base seulement) ; contrat des
--      tables de GoTrue sans clé étrangère (audit_log_entries.payload en json,
--      flow_state.user_id et linking_target_id en uuid) et droits SELECT et
--      DELETE du propriétaire de la fonction sur auth.users,
--      auth.audit_log_entries et auth.flow_state (hypothèse à revérifier sur
--      Supabase Cloud avant déploiement, voir l'en-tête de la migration) ;
--   2. autorisation : sans JWT (42501), anon et service_role sans EXECUTE
--      (42501), session sans appareil, appareil non vérifié, appareil révoqué
--      (session supprimée), session échue, session d'un autre compte (42501,
--      même message) ;
--   3. authentification récente : amr ancien, aal1 avec MFA vérifiée, amr
--      récent de second facteur seulement (totp), preuve de
--      réauthentification d'une AUTRE session du compte : tous
--      'reauthentication_required', et RIEN n'est changé (empreinte complète
--      du compte, journal) ;
--   4. succès sans MFA (amr récent, aal1) : dan supprimé ;
--   5. succès avec MFA (preuve de réauthentification de la session, aal2) :
--      vic supprimée avec TOUTES ses données (clés, sauvegardes, passkey,
--      appareils, sessions, contacts dans les deux sens, invitations, délais,
--      calendriers, items livrés et gelés compris, clés d'items, réactions,
--      vues, push, réservations de notification, défis, transferts, preuves,
--      MFA) ; ses entrées des tables de GoTrue sans clé étrangère effacées
--      (auth.audit_log_entries : auteur, cible par identifiant, email seul
--      sans casse, cible par email ; auth.flow_state : user_id et
--      linking_target_id), celles de bob intactes ; second appel avec le même
--      jeton : 42501 ;
--   6. données des AUTRES comptes intactes : bob (contact de vic, propriétaire
--      d'un calendrier dont vic était destinataire : seules la ligne de
--      destinataire de vic, ses clés, sa réaction et sa vue disparaissent),
--      carol (co-destinataire), zed (sans relation) ;
--   7. journal : account_deleted (auteur et cible : le compte) présent et
--      conservé, anciens événements du compte conservés ; pseudo gelé dans
--      private.released_pseudos.
--
-- Section 0 : les fixtures couvrent bien chaque table du compte (sinon une
-- cascade manquante passerait inaperçue).
--
-- Concurrence : pgTAP s'exécute dans une seule session ; deux suppressions
-- simultanées ne peuvent pas être jouées ici. Le test vérifie que le corps
-- prend le verrou consultatif par compte AVANT le contrôle de la session, et
-- qu'un second appel après le succès est refusé (42501, sa session n'existe
-- plus) sans second événement.
--
-- Comptes fictifs (md5('user:' || nom)) : vic (compte supprimé, MFA TOTP
-- vérifiée, calendrier propre et destinataire de bob), dan (compte supprimé,
-- sans MFA), bob (contact de vic, calendrier avec vic et carol), carol
-- (contact de bob, co-destinataire), zed (sans relation, invite vic). Sessions
-- md5('session:' || code). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(77);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

create function pg_temp.u(p_name text)
returns uuid
language sql
immutable
as $$
  select md5('user:' || p_name)::uuid;
$$;
grant execute on function pg_temp.u(text) to anon, authenticated, service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to anon, authenticated, service_role;

-- Identifiant de forme v7 (calendriers, items, jeux de clés).
create function pg_temp.v7(p_code text)
returns uuid
language sql
immutable
as $$
  select (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-8' || substr(h, 18, 3)
          || '-' || substr(h, 21, 12))::uuid
  from (select md5('v7:' || p_code) as h) as x;
$$;
grant execute on function pg_temp.v7(text) to anon, authenticated, service_role;

create function pg_temp.b(p_byte integer, p_length integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.b(integer, integer) to anon, authenticated, service_role;

-- Résultat d'une instruction : 'ok' ou son SQLSTATE.
create function pg_temp.outcome(p_sql text)
returns text
language plpgsql
as $$
begin
  execute p_sql;
  return 'ok';
exception
  when others then
    return sqlstate;
end;
$$;
grant execute on function pg_temp.outcome(text) to anon, authenticated, service_role;

-- Session et appareil (vérifié ou non) ; p_not_after : fin de vie de la session.
create function pg_temp.add_session(p_name text, p_code text, p_verified boolean,
                                    p_not_after timestamptz default null)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id, not_after) values (pg_temp.s(p_code), pg_temp.u(p_name), p_not_after);
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil ' || p_code, 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  if p_verified then
    perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
  end if;
end;
$$;

-- JWT d'un utilisateur : session, niveau aal, et un amr de méthode p_method
-- daté d'il y a p_ago.
create function pg_temp.set_jwt(p_name text, p_code text, p_aal text, p_ago interval,
                                p_method text default 'password')
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    jsonb_build_object(
      'sub', pg_temp.u(p_name), 'role', 'authenticated', 'aal', p_aal, 'session_id', pg_temp.s(p_code),
      'amr', jsonb_build_array(jsonb_build_object(
        'method', p_method, 'timestamp', floor(extract(epoch from now() - p_ago))::bigint))
    )::text,
    true
  );
$$;
grant execute on function pg_temp.set_jwt(text, text, text, interval, text) to anon, authenticated, service_role;

-- Appel en tant que authenticated avec le JWT posé : valeur renvoyée, ou
-- SQLSTATE de l'erreur.
create function pg_temp.call_as_user()
returns text
language plpgsql
as $$
declare
  v_result text;
begin
  set local role authenticated;
  begin
    v_result := public.delete_own_account();
  exception
    when others then
      v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$$;

-- Item direct (propriétaire de la base, triggers actifs) d'un calendrier de
-- p_sender, avec des clés pour les membres donnés, prêt.
create function pg_temp.add_item(p_sender text, p_calendar text, p_item text, p_reveal timestamp,
                                 p_key_names text[])
returns void
language plpgsql
as $$
begin
  insert into public.items (id, calendar_id, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash,
                            photo_size, thumbnail_size)
  values (pg_temp.v7(p_item), pg_temp.v7(p_calendar), pg_temp.u(p_sender), p_reveal, 'photo',
          pg_temp.b(5, 32), pg_temp.b(6, 32), 1000, 100);
  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select pg_temp.v7(p_item), 1, pg_temp.u(n), pg_temp.b(7, 80), pg_temp.b(8, 64)
  from unnest(p_key_names) as n;
  update public.items set status = 'ready' where id = pg_temp.v7(p_item);
end;
$$;

-- Empreinte d'un compte : nombre de lignes qui le concernent dans chaque
-- table du compte (sans le journal, compté à part). Sert à prouver qu'un refus
-- ne change RIEN, puis qu'un succès efface TOUT.
create function pg_temp.footprint(p_user_id uuid)
returns table (tbl text, n bigint)
language sql
stable
as $$
  select * from (values
    ('auth.users', (select count(*) from auth.users where id = p_user_id)),
    ('auth.sessions', (select count(*) from auth.sessions where user_id = p_user_id)),
    ('auth.mfa_factors', (select count(*) from auth.mfa_factors where user_id = p_user_id)),
    ('auth.mfa_amr_claims', (select count(*) from auth.mfa_amr_claims as c
                              join auth.sessions as s on s.id = c.session_id where s.user_id = p_user_id)),
    ('public.profiles', (select count(*) from public.profiles where user_id = p_user_id)),
    ('public.user_keys', (select count(*) from public.user_keys where user_id = p_user_id)),
    ('public.user_key_backups', (select count(*) from public.user_key_backups as b
                                  join public.user_keys as k on k.id = b.user_key_id where k.user_id = p_user_id)),
    ('public.user_key_passkey_backups', (select count(*) from public.user_key_passkey_backups where user_id = p_user_id)),
    ('public.devices', (select count(*) from public.devices where user_id = p_user_id)),
    ('public.device_transfers', (select count(*) from public.device_transfers where user_id = p_user_id)),
    ('public.contacts', (select count(*) from public.contacts where p_user_id in (owner_id, contact_id))),
    ('public.contact_invitations', (select count(*) from public.contact_invitations
                                     where p_user_id in (inviter_id, invitee_id))),
    ('public.calendars', (select count(*) from public.calendars where owner_id = p_user_id)),
    ('public.calendar_recipients', (select count(*) from public.calendar_recipients
                                     where p_user_id in (owner_id, recipient_id))),
    ('public.items', (select count(*) from public.items where sender_id = p_user_id)),
    ('public.item_keys', (select count(*) from public.item_keys as k
                           where k.recipient_id = p_user_id
                              or k.item_id in (select i.id from public.items as i where i.sender_id = p_user_id))),
    ('public.item_reactions', (select count(*) from public.item_reactions as x
                                where x.author_id = p_user_id
                                   or x.item_id in (select i.id from public.items as i where i.sender_id = p_user_id))),
    ('public.item_views', (select count(*) from public.item_views as w
                            where w.viewer_id = p_user_id
                               or w.item_id in (select i.id from public.items as i where i.sender_id = p_user_id))),
    ('private.push_subscriptions', (select count(*) from private.push_subscriptions where user_id = p_user_id)),
    ('private.notification_claims', (select count(*) from private.notification_claims where recipient_id = p_user_id)),
    ('private.contact_invitation_cooldowns', (select count(*) from private.contact_invitation_cooldowns
                                               where p_user_id in (inviter_id, invitee_id))),
    ('private.contact_invitation_email_state', (select count(*) from private.contact_invitation_email_state
                                                 where invitee_id = p_user_id)),
    ('private.device_challenges', (select count(*) from private.device_challenges where user_id = p_user_id)),
    ('private.session_reauthentications', (select count(*) from private.session_reauthentications
                                            where user_id = p_user_id)),
    ('private.mfa_enrollments', (select count(*) from private.mfa_enrollments where user_id = p_user_id)),
    ('private.mfa_recovery_codes', (select count(*) from private.mfa_recovery_codes as r
                                     join private.mfa_enrollments as e on e.factor_id = r.factor_id
                                     where e.user_id = p_user_id)),
    ('private.mfa_totp_codes_used', (select count(*) from private.mfa_totp_codes_used where user_id = p_user_id))
  ) as v (tbl, n);
$$;

-- Empreinte figée sous un nom (table temporaire), pour comparer plus tard.
create temporary table footprint_snapshot (label text, tbl text, n bigint);

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['vic', 'dan', 'bob', 'carol', 'zed']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), 'p' || n, 'Europe/Paris'
from unnest(array['vic', 'dan', 'bob', 'carol', 'zed']) as n;

-- vic : v1 vérifié (courant), v2 non vérifié, v3 vérifié puis révoqué, v4
-- vérifié (autre appareil), v5 vérifié mais session échue.
select pg_temp.add_session('vic', 'v1', true);
select pg_temp.add_session('vic', 'v2', false);
select pg_temp.add_session('vic', 'v3', true);
select pg_temp.add_session('vic', 'v4', true);
select pg_temp.add_session('vic', 'v5', true, now() - interval '1 minute');
select pg_temp.add_session('dan', 'd1', true);
select pg_temp.add_session('bob', 'b1', true);
select pg_temp.add_session('carol', 'c1', true);
select pg_temp.add_session('zed', 'z1', true);
-- Session sans appareil de vic (mot de passe volé, appareil jamais créé).
insert into auth.sessions (id, user_id) values (pg_temp.s('v6'), pg_temp.u('vic'));
update public.devices set revoked_at = now() where session_id = pg_temp.s('v3');

-- Jeux de clés publiés depuis l'appareil vérifié (published_by_device_id
-- posé par le trigger : clé étrangère NO ACTION vers devices exercée).
create function pg_temp.add_keys(p_name text, p_code text)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text, true);
  insert into public.user_keys (id, user_id, enc_public_key, sign_public_key)
  values (pg_temp.v7('key:' || p_name), pg_temp.u(p_name),
          sha256(convert_to('enc:' || p_name, 'UTF8')), sha256(convert_to('sign:' || p_name, 'UTF8')));
  perform set_config('request.jwt.claims', '', true);
end;
$$;
select pg_temp.add_keys(n, c)
from (values ('vic', 'v1'), ('dan', 'd1'), ('bob', 'b1'), ('carol', 'c1'), ('zed', 'z1')) as v (n, c);

insert into public.user_key_backups (user_key_id, encrypted_private_key_backup, kdf_params)
select pg_temp.v7('key:' || n), decode('01' || repeat('00', 168), 'hex'),
       '{"algorithm":"argon2id13","opsLimit":3,"memLimitBytes":67108864,"salt":"27a0b00be1c894e34f90b37bebf30d3c"}'
from unnest(array['vic', 'bob']) as n;
insert into public.user_key_passkey_backups (user_id, user_key_id, credential_id, envelope)
select pg_temp.u(n), pg_temp.v7('key:' || n), 'credential-' || n || '-AAAAAAAAAAAAAA',
       decode('01' || repeat('11', 168), 'hex')
from unnest(array['vic', 'bob']) as n;

-- Contacts : vic ↔ bob (vérifiés dans les deux sens : bob a vérifié la clé
-- de vic, clé étrangère NO ACTION contacts_contact_id_verified_key_id_fkey
-- exercée), bob ↔ carol, zed sans contact.
insert into public.contacts (owner_id, contact_id, verified_key_id, verification_signature, verified_at)
values
  (pg_temp.u('vic'), pg_temp.u('bob'), pg_temp.v7('key:bob'), pg_temp.b(9, 64), now()),
  (pg_temp.u('bob'), pg_temp.u('vic'), pg_temp.v7('key:vic'), pg_temp.b(9, 64), now()),
  (pg_temp.u('bob'), pg_temp.u('carol'), pg_temp.v7('key:carol'), pg_temp.b(9, 64), now()),
  (pg_temp.u('carol'), pg_temp.u('bob'), null, null, null);

-- Invitations en attente : vic → carol, zed → vic (deux sens), bob → zed (autres).
insert into public.contact_invitations (inviter_id, invitee_id) values
  (pg_temp.u('vic'), pg_temp.u('carol')),
  (pg_temp.u('zed'), pg_temp.u('vic')),
  (pg_temp.u('bob'), pg_temp.u('zed'));
insert into private.contact_invitation_cooldowns (inviter_id, invitee_id) values
  (pg_temp.u('vic'), pg_temp.u('zed')),
  (pg_temp.u('carol'), pg_temp.u('vic')),
  (pg_temp.u('carol'), pg_temp.u('zed'));
insert into private.contact_invitation_email_state (invitee_id, notified_through) values
  (pg_temp.u('vic'), now()),
  (pg_temp.u('zed'), now());

-- Calendrier de vic (destinataire bob) : un item ouvert et LIVRÉ (gelé
-- définitivement), un item fermé ; bob a réagi et vu l'item ouvert.
insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
values (pg_temp.v7('cal-vic'), pg_temp.u('vic'), pg_temp.b(1, 304), pg_temp.b(2, 64)),
       (pg_temp.v7('cal-bob'), pg_temp.u('bob'), pg_temp.b(1, 304), pg_temp.b(2, 64));
insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
values (pg_temp.v7('cal-vic'), pg_temp.u('vic'), pg_temp.u('bob'), pg_temp.b(3, 304), pg_temp.b(4, 64)),
       (pg_temp.v7('cal-bob'), pg_temp.u('bob'), pg_temp.u('vic'), pg_temp.b(3, 304), pg_temp.b(4, 64)),
       (pg_temp.v7('cal-bob'), pg_temp.u('bob'), pg_temp.u('carol'), pg_temp.b(3, 304), pg_temp.b(4, 64));
select pg_temp.add_item('vic', 'cal-vic', 'vic-open', '2020-12-01 00:00:00', array['vic', 'bob']);
select pg_temp.add_item('vic', 'cal-vic', 'vic-closed', '2100-12-01 00:00:00', array['vic', 'bob']);
update public.items set first_delivered_at = now() where id = pg_temp.v7('vic-open');

-- Calendrier de bob (destinataires vic et carol) : deux items ouverts ; vic
-- et carol ont réagi et vu le premier.
select pg_temp.add_item('bob', 'cal-bob', 'bob-open', '2020-12-01 00:00:00', array['bob', 'vic', 'carol']);
select pg_temp.add_item('bob', 'cal-bob', 'bob-open2', '2020-12-02 00:00:00', array['bob', 'vic', 'carol']);
update public.items set first_delivered_at = now() where id = pg_temp.v7('bob-open');

insert into public.item_reactions (item_id, author_id, sealed_for_sender, sealed_for_author, author_signature)
select pg_temp.v7(i), pg_temp.u(a), pg_temp.b(11, 2096), pg_temp.b(12, 2096), pg_temp.b(13, 64)
from (values ('vic-open', 'bob'), ('bob-open', 'vic'), ('bob-open', 'carol')) as v (i, a);
insert into public.item_views (item_id, viewer_id)
select pg_temp.v7(i), pg_temp.u(a)
from (values ('vic-open', 'bob'), ('bob-open', 'vic'), ('bob-open', 'carol'), ('bob-open2', 'vic')) as v (i, a);

-- Notifications et push.
insert into private.push_subscriptions (user_id, endpoint) values
  (pg_temp.u('vic'), 'https://fcm.googleapis.com/fcm/send/vic'),
  (pg_temp.u('bob'), 'https://fcm.googleapis.com/fcm/send/bob');
insert into private.notification_claims (recipient_id, local_date, channel) values
  (pg_temp.u('vic'), current_date, 'email'),
  (pg_temp.u('bob'), current_date, 'email');

-- MFA de vic : facteur TOTP vérifié, enrôlement, code de secours, code TOTP
-- consommé ; amr de la session courante.
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
values (pg_temp.v7('factor:vic'), pg_temp.u('vic'), 'TOTP', 'totp', 'verified', now(), now());
insert into private.mfa_enrollments (factor_id, user_id) values (pg_temp.v7('factor:vic'), pg_temp.u('vic'));
insert into private.mfa_recovery_codes (factor_id, code_hash) values (pg_temp.v7('factor:vic'), pg_temp.b(21, 32));
insert into private.mfa_totp_codes_used (user_id, code_hash) values (pg_temp.u('vic'), pg_temp.b(22, 32));
insert into auth.mfa_amr_claims (id, session_id, authentication_method, created_at, updated_at)
values (gen_random_uuid(), pg_temp.s('v1'), 'password', now(), now());

-- Défi de vérification (appareil v2 non vérifié) et transfert par QR code
-- ouvert par v2 (fonction de la migration 20261218090000).
insert into private.device_challenges (user_id, session_id, challenge, expires_at)
values (pg_temp.u('vic'), pg_temp.s('v2'), pg_temp.b(31, 32), now() + private.device_challenge_lifetime());
select public.start_device_transfer(pg_temp.u('vic'), pg_temp.s('v2'), pg_temp.b(41, 32));

-- Preuve de réauthentification d'une AUTRE session de vic (v4) : ne vaut pas
-- pour v1.
insert into private.session_reauthentications (session_id, user_id, reauthenticated_at)
values (pg_temp.s('v4'), pg_temp.u('vic'), now());

-- Journal de GoTrue (auth.audit_log_entries, sans clé étrangère), forme
-- relevée sur le GoTrue local : vic auteur (actor_id), vic cible d'une action
-- d'administration (traits.user_id), entrée ancienne repérée par l'email
-- seul (actor_username en majuscules, sans actor_id), vic cible par email
-- seul (traits.user_email) ; dan auteur ; bob auteur et cible d'une action
-- d'administration (à garder).
create function pg_temp.gotrue_event(p_code text, p_payload jsonb)
returns void
language sql
as $$
  insert into auth.audit_log_entries (instance_id, id, payload, created_at, ip_address)
  values ('00000000-0000-0000-0000-000000000000', pg_temp.v7('gotrue:' || p_code), p_payload::json, now(), '192.0.2.1');
$$;
select pg_temp.gotrue_event('vic-login', jsonb_build_object(
  'action', 'login', 'actor_id', pg_temp.u('vic'), 'actor_username', 'vic@example.test',
  'actor_via_sso', false, 'log_type', 'account', 'traits', jsonb_build_object('provider', 'email')));
select pg_temp.gotrue_event('vic-target', jsonb_build_object(
  'action', 'user_modified', 'actor_id', '00000000-0000-0000-0000-000000000000', 'actor_username', 'service_role',
  'actor_via_sso', false, 'log_type', 'user',
  'traits', jsonb_build_object('user_id', pg_temp.u('vic'), 'user_email', 'vic@example.test')));
select pg_temp.gotrue_event('vic-email-only', jsonb_build_object(
  'action', 'user_recovery_requested', 'actor_username', 'VIC@example.test', 'log_type', 'user'));
select pg_temp.gotrue_event('vic-target-email', jsonb_build_object(
  'action', 'user_invited', 'actor_id', '00000000-0000-0000-0000-000000000000', 'actor_username', 'service_role',
  'log_type', 'team', 'traits', jsonb_build_object('user_email', 'vic@example.test')));
select pg_temp.gotrue_event('dan-login', jsonb_build_object(
  'action', 'login', 'actor_id', pg_temp.u('dan'), 'actor_username', 'dan@example.test', 'log_type', 'account'));
select pg_temp.gotrue_event('bob-login', jsonb_build_object(
  'action', 'login', 'actor_id', pg_temp.u('bob'), 'actor_username', 'bob@example.test', 'log_type', 'account'));
select pg_temp.gotrue_event('bob-target', jsonb_build_object(
  'action', 'user_modified', 'actor_id', '00000000-0000-0000-0000-000000000000', 'actor_username', 'service_role',
  'log_type', 'user', 'traits', jsonb_build_object('user_id', pg_temp.u('bob'), 'user_email', 'bob@example.test')));

-- États de connexion de GoTrue (auth.flow_state, sans clé étrangère) : vic
-- (user_id), un lien d'identité visant vic (linking_target_id), bob.
insert into auth.flow_state (id, user_id, linking_target_id, provider_type, authentication_method, created_at, updated_at)
values (pg_temp.v7('flow:vic'), pg_temp.u('vic'), null, 'email', 'magiclink', now(), now()),
       (pg_temp.v7('flow:vic-link'), null, pg_temp.u('vic'), 'google', 'oauth', now(), now()),
       (pg_temp.v7('flow:bob'), pg_temp.u('bob'), null, 'email', 'magiclink', now(), now());

-- Lignes GoTrue sans clé étrangère, par code de fixture.
create function pg_temp.gotrue_rows()
returns text[]
language sql
stable
as $$
  select coalesce(array_agg(c order by c), '{}') from (
    select replace(code, 'gotrue:', '') as c
    from (values ('gotrue:vic-login'), ('gotrue:vic-target'), ('gotrue:vic-email-only'), ('gotrue:vic-target-email'),
                 ('gotrue:dan-login'), ('gotrue:bob-login'), ('gotrue:bob-target')) as v (code)
    where exists (select 1 from auth.audit_log_entries as e where e.id = pg_temp.v7(code))
    union all
    select replace(code, 'flow:', 'flow-')
    from (values ('flow:vic'), ('flow:vic-link'), ('flow:bob')) as v (code)
    where exists (select 1 from auth.flow_state as f where f.id = pg_temp.v7(code))
  ) as x;
$$;

select set_config('request.jwt.claims', '', true);

-- Empreintes initiales.
insert into footprint_snapshot select 'vic', f.tbl, f.n from pg_temp.footprint(pg_temp.u('vic')) as f;
insert into footprint_snapshot select o, f.tbl, f.n
from unnest(array['bob', 'carol', 'zed']) as o, pg_temp.footprint(pg_temp.u(o)) as f;

-- -----------------------------------------------------------------------------
-- 0. Les fixtures couvrent bien chaque table du compte
-- -----------------------------------------------------------------------------

select is(
  (select array_agg(tbl order by tbl) from footprint_snapshot where label = 'vic' and n = 0),
  null::text[],
  'fixtures : vic a au moins une ligne dans chacune des tables vérifiées');

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'delete_own_account', array[]::text[],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur delete_own_account');
select function_privs_are('public', 'delete_own_account', array[]::text[],
  'authenticated', array['EXECUTE'], 'authenticated a EXECUTE sur delete_own_account');
select function_privs_are('public', 'delete_own_account', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur delete_own_account');
select ok(
  not exists (
    select 1 from pg_proc as p, aclexplode(p.proacl) as acl
    where p.oid = 'public.delete_own_account()'::regprocedure
      and acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
  ),
  'PUBLIC n''a pas EXECUTE sur delete_own_account');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
     and p.prorettype = 'text'::regtype and p.pronargs = 0
   from pg_proc as p where p.oid = 'public.delete_own_account()'::regprocedure),
  'delete_own_account : SECURITY DEFINER, search_path vide, VOLATILE, sans paramètre, renvoie text');
select ok(
  (select position('pg_advisory_xact_lock' in p.prosrc) between 1 and position('current_session_is_active_device' in p.prosrc)
   from pg_proc as p where p.oid = 'public.delete_own_account()'::regprocedure),
  'delete_own_account prend le verrou consultatif par compte avant de contrôler la session');
select ok('account_deleted' = any (enum_range(null::audit.audit_action)::text[]),
  'audit.audit_action contient account_deleted');
-- Contrat avec GoTrue (tables qui ne sont pas à nous) : une mise à jour qui
-- changerait ces colonnes doit faire échouer la CI, pas laisser des emails.
select ok(
  (select format_type(a.atttypid, a.atttypmod) = 'json' from pg_attribute as a
   where a.attrelid = 'auth.audit_log_entries'::regclass and a.attname = 'payload' and not a.attisdropped)
  and (select count(*) = 2 from pg_attribute as a
       where a.attrelid = 'auth.flow_state'::regclass and a.attname in ('user_id', 'linking_target_id')
         and a.atttypid = 'uuid'::regtype and not a.attisdropped),
  'contrat GoTrue : audit_log_entries.payload en json, flow_state.user_id et linking_target_id en uuid');
select ok(
  (select bool_and(has_table_privilege(r.rolname, t, 'delete') and has_table_privilege(r.rolname, t, 'select'))
   from pg_proc as p join pg_roles as r on r.oid = p.proowner,
        unnest(array['auth.users', 'auth.audit_log_entries', 'auth.flow_state']) as t
   where p.oid = 'public.delete_own_account()'::regprocedure),
  'le propriétaire de delete_own_account a SELECT et DELETE sur auth.users, audit_log_entries et flow_state');
set local role service_role;
select is(pg_temp.outcome($$ select public.record_auth_event('account_deleted', null, null) $$), '22023',
  'record_auth_event refuse account_deleted (écrit par la base seulement)');
reset role;

-- -----------------------------------------------------------------------------
-- 2. Autorisation (42501)
-- -----------------------------------------------------------------------------

-- Sans aucun claim.
select set_config('request.jwt.claims', '', true);
set local role authenticated;
select throws_ok($$ select public.delete_own_account() $$, '42501', 'opération non autorisée',
  'sans JWT : 42501, message neutre');
reset role;

-- anon et service_role n'ont pas EXECUTE, même avec un JWT valide de vic.
select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '0');
set local role anon;
select throws_ok($$ select public.delete_own_account() $$, '42501', null,
  'anon : 42501 (aucun EXECUTE)');
reset role;
set local role service_role;
select throws_ok($$ select public.delete_own_account() $$, '42501', null,
  'service_role : 42501 (aucun EXECUTE), même avec le JWT d''un utilisateur');
reset role;

-- Sessions qui ne sont pas liées à un appareil actif et vérifié de vic, avec
-- une authentification fraîche en aal2 (seule la session fait défaut).
select pg_temp.set_jwt('vic', 'v6', 'aal2', interval '0');
select is(pg_temp.call_as_user(), '42501', 'session sans appareil (mot de passe volé) : 42501');
select pg_temp.set_jwt('vic', 'v2', 'aal2', interval '0');
select is(pg_temp.call_as_user(), '42501', 'appareil non vérifié : 42501');
select pg_temp.set_jwt('vic', 'v3', 'aal2', interval '0');
select is(pg_temp.call_as_user(), '42501', 'appareil révoqué (session supprimée) : 42501');
select pg_temp.set_jwt('vic', 'v5', 'aal2', interval '0');
select is(pg_temp.call_as_user(), '42501', 'session échue (not_after passé) : 42501');
select pg_temp.set_jwt('vic', 'b1', 'aal2', interval '0');
select is(pg_temp.call_as_user(), '42501', 'session d''un autre compte (bob) dans le JWT de vic : 42501');
select pg_temp.set_jwt('vic', 'v2', 'aal2', interval '0');
set local role authenticated;
select throws_ok($$ select public.delete_own_account() $$, '42501', 'opération non autorisée',
  'appareil non vérifié : même message neutre que sans JWT');
reset role;

-- -----------------------------------------------------------------------------
-- 3. Authentification récente exigée
-- -----------------------------------------------------------------------------

select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '2 hours');
select is(pg_temp.call_as_user(), 'reauthentication_required',
  'appareil vérifié, aal2, mot de passe saisi il y a 2 h : reauthentication_required');
select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '11 minutes');
select is(pg_temp.call_as_user(), 'reauthentication_required',
  'mot de passe saisi il y a 11 min : reauthentication_required');
select pg_temp.set_jwt('vic', 'v1', 'aal1', interval '0');
select is(pg_temp.call_as_user(), 'reauthentication_required',
  'compte avec MFA vérifiée, mot de passe récent mais aal1 : reauthentication_required');
select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '0', 'totp');
select is(pg_temp.call_as_user(), 'reauthentication_required',
  'amr récent de second facteur seulement (totp) : reauthentication_required');
-- Preuve de réauthentification de v4 (autre appareil vérifié du compte) :
-- ne vaut pas pour v1.
select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '2 hours');
select is(pg_temp.call_as_user(), 'reauthentication_required',
  'preuve de réauthentification d''une autre session du compte : reauthentication_required');
select set_config('request.jwt.claims', '', true);

-- Rien n'a changé après tous ces refus.
select set_eq(
  $$ select f.tbl, f.n from pg_temp.footprint(pg_temp.u('vic')) as f $$,
  $$ select tbl, n from footprint_snapshot where label = 'vic' $$,
  'après les refus : toutes les données de vic sont intactes (empreinte identique)');
select is((select count(*) from audit.audit_log where action = 'account_deleted'), 0::bigint,
  'après les refus : aucun événement account_deleted');
select is(pg_temp.gotrue_rows(),
  array['bob-login', 'bob-target', 'dan-login', 'flow-bob', 'flow-vic', 'flow-vic-link', 'vic-email-only', 'vic-login',
        'vic-target', 'vic-target-email'],
  'après les refus : journal et états de connexion de GoTrue intacts');

-- -----------------------------------------------------------------------------
-- 4. Succès sans MFA : amr récent, aal1 (dan)
-- -----------------------------------------------------------------------------

select pg_temp.set_jwt('dan', 'd1', 'aal1', interval '1 minute');
select is(pg_temp.call_as_user(), 'deleted', 'dan (sans MFA), appareil vérifié, mot de passe récent, aal1 : deleted');
select set_config('request.jwt.claims', '', true);
select is(
  (select coalesce(sum(f.n), 0) from pg_temp.footprint(pg_temp.u('dan')) as f), 0::numeric,
  'dan : plus aucune ligne dans les tables du compte');
select results_eq(
  $$ select actor_id, target_id, ip_hash is null from audit.audit_log where action = 'account_deleted' $$,
  $$ values (pg_temp.u('dan'), pg_temp.u('dan'), true) $$,
  'journal : account_deleted pour dan (auteur et cible : le compte, sans IP)');
select is(pg_temp.gotrue_rows(),
  array['bob-login', 'bob-target', 'flow-bob', 'flow-vic', 'flow-vic-link', 'vic-email-only', 'vic-login',
        'vic-target', 'vic-target-email'],
  'dan : son entrée du journal de GoTrue est effacée, rien d''autre');

-- -----------------------------------------------------------------------------
-- 5. Succès avec MFA : preuve de réauthentification de la session, aal2 (vic)
-- -----------------------------------------------------------------------------

-- Événements antérieurs de vic (appareils, clés…) : conservés après.
insert into footprint_snapshot
select 'vic-audit', 'audit.audit_log', count(*) from audit.audit_log
where pg_temp.u('vic') in (actor_id, target_id);

-- Le site a fait ressaisir mot de passe et TOTP : preuve enregistrée pour v1
-- (public.record_session_reauthentication, simulée ici) ; le JWT garde un amr
-- de 2 h, en aal2.
insert into private.session_reauthentications (session_id, user_id, reauthenticated_at)
values (pg_temp.s('v1'), pg_temp.u('vic'), now());
select pg_temp.set_jwt('vic', 'v1', 'aal2', interval '2 hours');
select is(pg_temp.call_as_user(), 'deleted',
  'vic (MFA), appareil vérifié, preuve de réauthentification de la session, aal2 : deleted');

-- Même jeton rejoué après le succès : sa session n'existe plus.
select is(pg_temp.call_as_user(), '42501', 'second appel avec le même jeton : 42501');
select set_config('request.jwt.claims', '', true);

-- Toutes les tables du compte sont vides pour vic.
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'auth.users'), 0::bigint, 'auth.users : vic supprimée');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'auth.sessions'), 0::bigint, 'auth.sessions : toutes les sessions de vic supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'auth.mfa_factors'), 0::bigint, 'auth.mfa_factors : facteur TOTP supprimé');
select is((select count(*) from auth.mfa_amr_claims where session_id in (select pg_temp.s(c) from unnest(array['v1','v2','v3','v4','v5','v6']) as c)),
  0::bigint, 'auth.mfa_amr_claims : supprimés avec les sessions');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.profiles'), 0::bigint, 'profiles : supprimé');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.user_keys'), 0::bigint, 'user_keys : supprimées');
select is((select count(*) from public.user_key_backups where user_key_id = pg_temp.v7('key:vic')), 0::bigint, 'user_key_backups : supprimée');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.user_key_passkey_backups'), 0::bigint, 'user_key_passkey_backups : supprimée');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.devices'), 0::bigint, 'devices : tous supprimés (révoqués compris)');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.device_transfers'), 0::bigint, 'device_transfers : supprimés');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.contacts'), 0::bigint, 'contacts : supprimés dans les deux sens');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.contact_invitations'), 0::bigint, 'contact_invitations : envoyées et reçues supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.contact_invitation_cooldowns'), 0::bigint, 'contact_invitation_cooldowns : supprimés dans les deux sens');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.contact_invitation_email_state'), 0::bigint, 'contact_invitation_email_state : supprimé');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.calendars'), 0::bigint, 'calendars : supprimés');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.calendar_recipients'), 0::bigint, 'calendar_recipients : ceux de ses calendriers et sa ligne chez bob supprimés');
select is((select count(*) from public.items where id in (pg_temp.v7('vic-open'), pg_temp.v7('vic-closed'))), 0::bigint, 'items : supprimés, l''item livré et gelé compris');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.item_keys'), 0::bigint, 'item_keys : clés de ses items et ses clés chez bob supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.item_reactions'), 0::bigint, 'item_reactions : les siennes et celles reçues sur ses items supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'public.item_views'), 0::bigint, 'item_views : les siennes et celles de ses items supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.push_subscriptions'), 0::bigint, 'push_subscriptions : supprimés');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.notification_claims'), 0::bigint, 'notification_claims : supprimées');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.device_challenges'), 0::bigint, 'device_challenges : supprimés');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.session_reauthentications'), 0::bigint, 'session_reauthentications : supprimées');
select is((select count(*) from private.mfa_enrollments where factor_id = pg_temp.v7('factor:vic')), 0::bigint, 'mfa_enrollments : supprimé');
select is((select count(*) from private.mfa_recovery_codes where factor_id = pg_temp.v7('factor:vic')), 0::bigint, 'mfa_recovery_codes : supprimés');
select is((select n from pg_temp.footprint(pg_temp.u('vic')) where tbl = 'private.mfa_totp_codes_used'), 0::bigint, 'mfa_totp_codes_used : supprimés');
select is((select coalesce(sum(n), 0) from pg_temp.footprint(pg_temp.u('vic'))), 0::numeric,
  'vic : plus aucune ligne dans aucune table du compte');
select is(pg_temp.gotrue_rows(), array['bob-login', 'bob-target', 'flow-bob'],
  'GoTrue : entrées de vic effacées (auteur, cible par identifiant, email seul sans casse, cible par email) et '
  'états de connexion (user_id, linking_target_id) ; celles de bob intactes');
select is(
  (select count(*) from auth.audit_log_entries
   where lower(payload::text) like '%vic@example.test%' or payload::text like '%' || pg_temp.u('vic')::text || '%'),
  0::bigint, 'GoTrue : plus aucune entrée du journal ne mentionne l''email ou l''identifiant de vic');

-- -----------------------------------------------------------------------------
-- 6. Les données des autres comptes sont intactes
-- -----------------------------------------------------------------------------

-- carol et zed : aucune relation directe avec les données de vic, hors
-- invitation reçue (vic → carol), délai (carol → vic, vic → zed) et
-- invitation envoyée (zed → vic), qui disparaissent avec vic.
select set_eq(
  $$ select f.tbl, f.n from pg_temp.footprint(pg_temp.u('carol')) as f $$,
  $$ select tbl, n - case tbl when 'public.contact_invitations' then 1
                              when 'private.contact_invitation_cooldowns' then 1 else 0 end
     from footprint_snapshot where label = 'carol' $$,
  'carol : tout est intact, sauf l''invitation de vic et son délai envers vic');
select set_eq(
  $$ select f.tbl, f.n from pg_temp.footprint(pg_temp.u('zed')) as f $$,
  $$ select tbl, n - case tbl when 'public.contact_invitations' then 1
                              when 'private.contact_invitation_cooldowns' then 1 else 0 end
     from footprint_snapshot where label = 'zed' $$,
  'zed : tout est intact, sauf son invitation à vic et le délai de vic envers lui');

-- bob : ses contacts avec vic (2), la ligne de destinataire de vic dans son
-- calendrier (1) et la sienne dans celui de vic (1), les clés de vic sur ses
-- items (2) et les siennes sur les items de vic (2), les réactions (vic sur
-- bob-open, bob sur vic-open : 2) et vues (vic ×2 sur ses items, bob ×1 sur
-- vic-open : 3) liées à vic disparaissent.
select set_eq(
  $$ select f.tbl, f.n from pg_temp.footprint(pg_temp.u('bob')) as f $$,
  $$ select tbl, n - case tbl
                       when 'public.contacts' then 2
                       when 'public.calendar_recipients' then 2
                       when 'public.item_keys' then 4
                       when 'public.item_reactions' then 2
                       when 'public.item_views' then 3
                       else 0 end
     from footprint_snapshot where label = 'bob' $$,
  'bob : profil, clés, sauvegardes, appareils, calendrier, items, push, MFA intacts ; seuls les liens avec vic disparaissent');
select results_eq(
  $$ select recipient_id from public.calendar_recipients where calendar_id = pg_temp.v7('cal-bob') $$,
  $$ values (pg_temp.u('carol')) $$,
  'calendrier de bob : seule la ligne de destinataire de vic a disparu (carol reste)');
select results_eq(
  $$ select count(*), count(*) filter (where first_delivered_at is not null)
     from public.items where calendar_id = pg_temp.v7('cal-bob') and status = 'ready' $$,
  $$ values (2::bigint, 1::bigint) $$,
  'calendrier de bob : ses deux items restent prêts, l''item livré reste livré');
select set_eq(
  $$ select item_id, recipient_id from public.item_keys
     where item_id in (pg_temp.v7('bob-open'), pg_temp.v7('bob-open2')) $$,
  $$ values (pg_temp.v7('bob-open'), pg_temp.u('bob')), (pg_temp.v7('bob-open'), pg_temp.u('carol')),
            (pg_temp.v7('bob-open2'), pg_temp.u('bob')), (pg_temp.v7('bob-open2'), pg_temp.u('carol')) $$,
  'items de bob : clés de bob et de carol intactes, celles de vic supprimées');
select results_eq(
  $$ select author_id from public.item_reactions where item_id = pg_temp.v7('bob-open') $$,
  $$ values (pg_temp.u('carol')) $$,
  'items de bob : la réaction de carol reste, celle de vic a disparu');
select results_eq(
  $$ select viewer_id from public.item_views where item_id in (pg_temp.v7('bob-open'), pg_temp.v7('bob-open2')) $$,
  $$ values (pg_temp.u('carol')) $$,
  'items de bob : la vue de carol reste, celles de vic ont disparu');
select results_eq(
  $$ select count(*) from public.contacts where pg_temp.u('bob') in (owner_id, contact_id)
       and verified_key_id is not distinct from case when owner_id = pg_temp.u('bob') then pg_temp.v7('key:carol') end $$,
  $$ values (2::bigint) $$,
  'contacts bob ↔ carol intacts, vérification de bob comprise');
select is((select count(*) from auth.users where id in (pg_temp.u('bob'), pg_temp.u('carol'), pg_temp.u('zed'))),
  3::bigint, 'bob, carol et zed existent toujours');

-- -----------------------------------------------------------------------------
-- 7. Journal et pseudo
-- -----------------------------------------------------------------------------

select set_eq(
  $$ select actor_id, target_id, ip_hash is null from audit.audit_log where action = 'account_deleted' $$,
  $$ values (pg_temp.u('dan'), pg_temp.u('dan'), true), (pg_temp.u('vic'), pg_temp.u('vic'), true) $$,
  'journal : un seul account_deleted par compte supprimé (second appel non journalisé), conservé après la suppression');
select is(
  (select count(*) from audit.audit_log
   where pg_temp.u('vic') in (actor_id, target_id) and action <> 'account_deleted'),
  (select n from footprint_snapshot where label = 'vic-audit'),
  'journal : les événements antérieurs de vic sont conservés');
select results_eq(
  $$ select pseudo::text, released_by from private.released_pseudos where pseudo in ('pvic', 'pdan') order by pseudo $$,
  $$ values ('pdan', pg_temp.u('dan')), ('pvic', pg_temp.u('vic')) $$,
  'pseudos gelés dans private.released_pseudos au nom de l''ancien titulaire');

select * from finish();

rollback;
