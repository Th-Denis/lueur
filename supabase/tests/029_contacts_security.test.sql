-- =============================================================================
-- Tests de sécurité complémentaires des contacts et invitations (pgTAP),
-- migration 20261130100000_contacts_invitations (étape 4a). Complète 028 sur
-- les points suivants :
--   - lecture (contact_profiles, contact_invitations, contacts, user_keys des
--     contacts) depuis chaque état de session refusé : appareil non vérifié,
--     appareil révoqué, session échue (not_after), session d'un autre compte,
--     session inexistante ; ce que voit l'invitant (rien) ; écriture de clés
--     au nom d'un contact refusée ;
--   - matrice « session refusée × fonction » : les quatre fonctions refusent
--     (42501) chacun de ces états, sans rien écrire ni compter ;
--   - IDOR : retrait d'un contact d'autrui (false, rien de changé, aucun délai
--     ouvert, aucun journal) ;
--   - expiration à la seconde : visible et acceptable une seconde avant
--     expires_at, absente à expires_at exactement ; refus de l'invitant après
--     un refus ;
--   - anti-énumération : chaque cas silencieux, mesuré un par un, renvoie
--     NULL, consomme exactement une tentative du compteur de l'invitant, ne
--     touche aucun compteur d'emails et ne change rien en base (invitations,
--     contacts, délais, journal) ; un contrôle positif prouve que la mesure
--     voit une vraie invitation. Comptes non invitables (email non confirmé,
--     SSO, anonyme, supprimé, banni) refusés par les DEUX voies, email et
--     pseudo (relecture 4a, N3) ; invitation réciproque par email silencieuse
--     (B1 : pas d'oracle email → compte) ; banni dans le passé : invitable ;
--   - délais de réinvitation à la seconde (refus et retrait) ;
--   - plafonds : 20 envois par invitant, un seul email de synthèse par invité
--     et par 24 h (relecture 4a, N2), et leur levée ;
--   - verrou consultatif de paire : clé exacte de la paire non orientée prise
--     par chacune des quatre fonctions, et prise avant les contrôles d'état ;
--   - suppression d'un compte : plus rien de lui n'est lisible par son ancien
--     contact ;
--   - invitant non invitable (banni) : n'envoie plus, son invitation est
--     invisible et non acceptable, la réciproque par pseudo ne crée rien ;
--     tout se rétablit quand le ban expire (relecture 4a, N1).
--
-- Non couvert (une seule session pgTAP, voir 018 et 022) : deux transactions
-- réellement simultanées. Une seconde connexion (dblink) exigerait des
-- identifiants dans le test et des données validées hors de la transaction
-- annulée. Le test vérifie à la place que le verrou de la bonne paire est
-- pris, et qu'il l'est avant toute lecture de l'état du couple.
--
-- Les mesures d'anti-énumération appellent send_contact_invitation en tant
-- que propriétaire de la base (fonction SECURITY DEFINER : même comportement
-- que sous service_role, dont les droits sont testés en 028), pour pouvoir
-- lire les compteurs et l'état avant et après chaque appel.
--
-- Comptes fictifs : identifiant = md5(nom)::uuid, session = md5(nom +
-- numéro)::uuid. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(105);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

-- Identifiant de compte fictif, stable et lisible dans le test.
create function pg_temp.u(p_name text)
returns uuid
language sql
immutable
as $$
  select md5('user:' || p_name)::uuid;
$$;
grant execute on function pg_temp.u(text) to authenticated, service_role;

-- Identifiant de session fictif ('alice1', 'alice2'…).
create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to authenticated, service_role;

-- Session liée à un appareil (vérifié ou non) du compte.
create function pg_temp.add_session(p_name text, p_code text, p_verified boolean)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil', 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  if p_verified then
    perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
  end if;
end;
$$;

-- Claims d'un utilisateur authentifié sur une session (avant `set local role
-- authenticated`).
create function pg_temp.act_as(p_name text, p_code text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
    true
  );
$$;

-- Fait vieillir les invitations d'un couple orienté (même technique que 028 :
-- trigger suspendu le temps de l'instruction, dates reculées ensemble).
create function pg_temp.age_invitations(p_inviter text, p_invitee text, p_age interval)
returns void
language plpgsql
as $$
begin
  alter table public.contact_invitations disable trigger apply_rules;
  update public.contact_invitations
  set created_at = created_at - p_age, expires_at = expires_at - p_age, responded_at = responded_at - p_age
  where inviter_id = pg_temp.u(p_inviter) and invitee_id = pg_temp.u(p_invitee);
  alter table public.contact_invitations enable trigger apply_rules;
end;
$$;

-- Fait vieillir le délai de réinvitation d'un couple orienté.
create function pg_temp.age_cooldown(p_inviter text, p_invitee text, p_age interval)
returns void
language sql
as $$
  update private.contact_invitation_cooldowns
  set started_at = started_at - p_age
  where inviter_id = pg_temp.u(p_inviter) and invitee_id = pg_temp.u(p_invitee);
$$;

-- Invitation en attente d'un couple orienté. SECURITY DEFINER : utilisable
-- sous service_role, qui n'a aucun droit sur la table.
create function pg_temp.pending(p_inviter text, p_invitee text)
returns uuid
language sql
stable
security definer
as $$
  select id from public.contact_invitations
  where inviter_id = pg_temp.u(p_inviter) and invitee_id = pg_temp.u(p_invitee) and status = 'pending';
$$;
grant execute on function pg_temp.pending(text, text) to service_role;

-- Tentatives comptées pour un compte et une opération (sujet : SHA-256 de
-- l'identifiant du compte).
create function pg_temp.attempts(p_action text, p_name text)
returns integer
language sql
stable
as $$
  select coalesce((
    select a.attempt_count from private.auth_attempts as a
    where a.action::text = p_action and a.subject_kind = 'identifier'
      and a.subject_hash = sha256(uuid_send(pg_temp.u(p_name)))
  ), 0);
$$;

-- Empreinte de tout ce qu'un envoi peut changer en base : invitations,
-- contacts, délais de réinvitation et journal (tous événements confondus).
create function pg_temp.contact_state()
returns text
language sql
stable
as $$
  select md5(concat_ws('|',
    (select string_agg(concat_ws(',', id, inviter_id, invitee_id, status, created_at, expires_at, responded_at), ';' order by id)
     from public.contact_invitations),
    (select string_agg(concat_ws(',', owner_id, contact_id, created_at), ';' order by owner_id, contact_id)
     from public.contacts),
    (select string_agg(concat_ws(',', inviter_id, invitee_id, started_at), ';' order by inviter_id, invitee_id)
     from private.contact_invitation_cooldowns),
    (select count(*)::text from audit.audit_log)
  ));
$$;

-- Empreinte de tous les compteurs d'emails d'invitation (tous invités).
create function pg_temp.email_counters()
returns text
language sql
stable
as $$
  select md5(coalesce(string_agg(concat_ws(',', encode(subject_hash, 'hex'), attempt_count, locked_until), ';'
                                 order by subject_hash), ''))
  from private.auth_attempts
  where action = 'contact_invitation_email';
$$;

-- Mesure d'un envoi de xavier : compteur de xavier remis à zéro, puis
-- résultat, tentatives comptées, compteurs d'emails touchés ou non, état
-- changé ou non.
create temporary table probe_results (
  label text primary key,
  result uuid,
  inviter_attempts integer,
  email_counters_changed boolean,
  state_changed boolean
);

create function pg_temp.probe(p_label text, p_email text, p_pseudo text)
returns void
language plpgsql
as $$
declare
  v_state text;
  v_emails text;
  v_result uuid;
begin
  delete from private.auth_attempts
  where action = 'contact_invitation' and subject_kind = 'identifier'
    and subject_hash = sha256(uuid_send(pg_temp.u('xavier')));
  v_state := pg_temp.contact_state();
  v_emails := pg_temp.email_counters();
  v_result := public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), p_email, p_pseudo);
  insert into probe_results values (
    p_label,
    v_result,
    pg_temp.attempts('contact_invitation', 'xavier'),
    pg_temp.email_counters() is distinct from v_emails,
    pg_temp.contact_state() is distinct from v_state
  );
end;
$$;

-- Verrou consultatif de transaction de la paire NON orientée tenu par la
-- session ? Clé recalculée indépendamment de private.lock_contact_pair ; une
-- clé bigint apparaît dans pg_locks en (classid = 32 bits hauts, objid = 32
-- bits bas, objsubid = 1).
create function pg_temp.pair_lock_held(p_a text, p_b text)
returns boolean
language sql
stable
as $$
  with k as (
    select hashtextextended(
      'contact_pair:' || least(pg_temp.u(p_a), pg_temp.u(p_b))::text
        || ':' || greatest(pg_temp.u(p_a), pg_temp.u(p_b))::text, 0) as key
  )
  select exists (
    select 1 from pg_locks as l, k
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid::text::bigint = ((k.key >> 32) & 4294967295)
      and l.objid::text::bigint = (k.key & 4294967295)
  );
$$;

-- Comptes : pseudo choisi, email confirmé, sauf mention contraire.
insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bea', 'chloe', 'tom', 'xavier', 'kim', 'paul', 'rose', 'will', 'gina',
                  'hugo', 'una', 'vic', 'omar', 'jade', 'leo', 'mia', 'noe', 'fred', 'ines', 'eli']) as n;
-- Comptes exclus de la recherche par email (cas silencieux).
insert into auth.users (id, email, email_confirmed_at) values (pg_temp.u('nora'), 'nora@example.test', null);
insert into auth.users (id, email, email_confirmed_at, is_sso_user) values (pg_temp.u('sam'), 'sam@example.test', now(), true);
insert into auth.users (id, email, email_confirmed_at, is_anonymous) values (pg_temp.u('quinn'), 'quinn@example.test', now(), true);
insert into auth.users (id, email, email_confirmed_at, deleted_at) values (pg_temp.u('zoe'), 'zoe@example.test', now(), now());
-- ben : banni jusqu'à demain (non invitable) ; eli : ban échu hier (invitable).
insert into auth.users (id, email, email_confirmed_at, banned_until)
values (pg_temp.u('ben'), 'ben@example.test', now(), now() + interval '1 day');
update auth.users set banned_until = now() - interval '1 day' where id = pg_temp.u('eli');
-- fred : compte confirmé sans profil.
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris'
from unnest(array['alice', 'bea', 'chloe', 'tom', 'xavier', 'kim', 'paul', 'rose', 'will', 'gina',
                  'hugo', 'una', 'vic', 'omar', 'jade', 'leo', 'mia', 'noe',
                  'nora', 'sam', 'quinn', 'zoe', 'ben', 'ines', 'eli']) as n;

-- Sessions d'alice : 1 vérifiée, 2 non vérifiée, 3 vérifiée puis révoquée,
-- 4 vérifiée puis échue. Une session vérifiée pour les autres acteurs.
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('alice', 'alice2', false);
select pg_temp.add_session('alice', 'alice3', true);
select pg_temp.add_session('alice', 'alice4', true);
select pg_temp.add_session(n, n || '1', true)
from unnest(array['bea', 'chloe', 'tom', 'xavier', 'rose', 'will']) as n;
-- La révocation supprime la session (trigger), mais son JWT reste valable :
-- la base doit refuser sur la seule foi de l'état de l'appareil.
update public.devices set revoked_at = now() where session_id = pg_temp.s('alice3');
update auth.sessions set not_after = now() - interval '1 second' where id = pg_temp.s('alice4');

-- Clés publiques d'alice et de bea.
insert into public.user_keys (user_id, enc_public_key, sign_public_key) values
  (pg_temp.u('alice'), decode(repeat('a1', 32), 'hex'), decode(repeat('a2', 32), 'hex')),
  (pg_temp.u('bea'), decode(repeat('b1', 32), 'hex'), decode(repeat('b2', 32), 'hex'));

-- Relations d'alice : bea est son contact ; tom et una l'ont invitée ;
-- l'invitation de vic arrive exactement à expiration, celle d'una une
-- seconde avant. Écritures directes du propriétaire (aucun verrou de paire).
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice'));
insert into public.contact_invitations (inviter_id, invitee_id) values
  (pg_temp.u('tom'), pg_temp.u('alice')),
  (pg_temp.u('una'), pg_temp.u('alice')),
  (pg_temp.u('vic'), pg_temp.u('alice'));
select pg_temp.age_invitations('una', 'alice', interval '719 hours 59 minutes 59 seconds');
select pg_temp.age_invitations('vic', 'alice', interval '720 hours');

-- Situations de xavier (anti-énumération) : kim est son contact, il a une
-- invitation en attente vers paul ; rose a refusé son invitation ; will,
-- son contact, l'a retiré.
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('xavier'), pg_temp.u('kim')), (pg_temp.u('kim'), pg_temp.u('xavier')),
  (pg_temp.u('xavier'), pg_temp.u('will')), (pg_temp.u('will'), pg_temp.u('xavier'));
insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.u('xavier'), pg_temp.u('paul'));
-- ines a invité xavier (invitation réciproque possible, B1).
insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.u('ines'), pg_temp.u('xavier'));
select public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'rose');
select public.decline_contact_invitation(pg_temp.u('rose'), pg_temp.s('rose1'), pg_temp.pending('xavier', 'rose'));
select public.remove_contact(pg_temp.u('will'), pg_temp.s('will1'), pg_temp.u('xavier'));

-- -----------------------------------------------------------------------------
-- 1. Lecture : seulement depuis un appareil vérifié de son propre compte
-- -----------------------------------------------------------------------------

-- Contrôle positif : depuis alice1, alice voit son contact et ses invitants.
select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select set_eq(
  'select user_id from public.contact_profiles',
  $$ values (pg_temp.u('bea')), (pg_temp.u('tom')), (pg_temp.u('una')) $$,
  'appareil vérifié : alice voit son contact et les invitants non expirés (pas vic, expirée à la seconde près, ni elle-même)'
);
select set_eq(
  'select inviter_id from public.contact_invitations',
  $$ values (pg_temp.u('tom')), (pg_temp.u('una')) $$,
  'appareil vérifié : une seconde avant expires_at l''invitation est visible, à expires_at elle ne l''est plus'
);
select isnt_empty($$ select 1 from public.user_keys where user_id = pg_temp.u('bea') $$,
  'appareil vérifié : alice lit les clés publiques de son contact bea (contrôle positif)');
reset role;

-- Chaque état de session refusé : rien de lisible sur les autres comptes.
create function pg_temp.visible_count()
returns bigint
language sql
stable
as $$
  select (select count(*) from public.contact_profiles)
       + (select count(*) from public.contact_invitations)
       + (select count(*) from public.contacts)
       + (select count(*) from public.user_keys where user_id <> pg_temp.u('alice'));
$$;
grant execute on function pg_temp.visible_count() to authenticated;

select pg_temp.act_as('alice', 'alice2');
set local role authenticated;
select is(pg_temp.visible_count(), 0::bigint,
  'appareil non vérifié : ni profils de contacts, ni invitations, ni contacts, ni clés d''autrui');
reset role;
select pg_temp.act_as('alice', 'alice3');
set local role authenticated;
select is(pg_temp.visible_count(), 0::bigint,
  'appareil révoqué (JWT encore valable) : rien de lisible');
reset role;
select pg_temp.act_as('alice', 'alice4');
set local role authenticated;
select is(pg_temp.visible_count(), 0::bigint,
  'session échue (not_after dépassé) : rien de lisible');
reset role;
select pg_temp.act_as('alice', 'bea1');
set local role authenticated;
select is(pg_temp.visible_count(), 0::bigint,
  'session vérifiée d''un autre compte (bea) sous l''identité d''alice : rien de lisible');
reset role;
select pg_temp.act_as('alice', 'ghost');
set local role authenticated;
select is(pg_temp.visible_count(), 0::bigint,
  'session inexistante : rien de lisible');
reset role;

-- L'invitant (tom) ne voit rien de la personne invitée.
select pg_temp.act_as('tom', 'tom1');
set local role authenticated;
select is(
  (select count(*) from public.contact_profiles where user_id = pg_temp.u('alice'))
    + (select count(*) from public.contact_invitations)
    + (select count(*) from public.user_keys where user_id = pg_temp.u('alice')),
  0::bigint,
  'l''invitant ne voit ni l''invitation envoyée, ni le pseudo, ni les clés de l''invitée'
);
reset role;

-- Un contact lit les clés, mais n'en publie pas au nom de l'autre.
select pg_temp.act_as('bea', 'bea1');
set local role authenticated;
select throws_ok(
  $$ insert into public.user_keys (user_id, enc_public_key, sign_public_key)
     values (pg_temp.u('alice'), decode(repeat('c1', 32), 'hex'), decode(repeat('c2', 32), 'hex')) $$,
  '42501', null, 'bea, contact d''alice, ne publie pas de jeu de clés au nom d''alice');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 2. Matrice : session refusée × fonction (42501, rien d'écrit ni de compté)
-- -----------------------------------------------------------------------------

-- Chaque appel vise une opération qui RÉUSSIRAIT avec alice1 : invitation
-- réelle d'omar, invitation de tom en attente, contact bea.
create temporary table refused_sessions (code text primary key, label text not null);
insert into refused_sessions values
  ('alice2', 'appareil non vérifié'),
  ('alice3', 'appareil révoqué'),
  ('alice4', 'session échue'),
  ('bea1', 'session d''un autre compte'),
  ('ghost', 'session inexistante');
grant select on refused_sessions to service_role;

set local role service_role;
select throws_ok(
  format('select public.send_contact_invitation(%L, %L, null, %L)', pg_temp.u('alice'), pg_temp.s(code), 'omar'),
  '42501', 'opération non autorisée', 'envoi refusé : ' || label)
from refused_sessions order by code;
select throws_ok(
  format('select public.accept_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s(code), pg_temp.pending('tom', 'alice')),
  '42501', 'opération non autorisée', 'acceptation refusée : ' || label)
from refused_sessions order by code;
select throws_ok(
  format('select public.decline_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s(code), pg_temp.pending('tom', 'alice')),
  '42501', 'opération non autorisée', 'refus refusé : ' || label)
from refused_sessions order by code;
select throws_ok(
  format('select public.remove_contact(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s(code), pg_temp.u('bea')),
  '42501', 'opération non autorisée', 'retrait refusé : ' || label)
from refused_sessions order by code;
reset role;

select results_eq(
  $$ select (select status::text from public.contact_invitations where inviter_id = pg_temp.u('tom') and invitee_id = pg_temp.u('alice')),
            (select count(*) from public.contacts where pg_temp.u('alice') in (owner_id, contact_id)),
            (select count(*) from public.contact_invitations where inviter_id = pg_temp.u('alice')),
            (select count(*) from private.contact_invitation_cooldowns where pg_temp.u('alice') in (inviter_id, invitee_id)),
            (select count(*) from audit.audit_log where action::text like 'contact_%' and actor_id = pg_temp.u('alice')),
            pg_temp.attempts('contact_invitation', 'alice') $$,
  $$ values ('pending'::text, 2::bigint, 0::bigint, 0::bigint, 0::bigint, 0) $$,
  'les 20 appels refusés n''ont rien écrit, rien journalisé, rien compté'
);

-- -----------------------------------------------------------------------------
-- 3. Expiration à la seconde, refus, IDOR sur le retrait
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.accept_contact_invitation(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('una', 'alice')),
  pg_temp.u('una'), 'une seconde avant expires_at, l''invitation s''accepte');
select throws_ok(
  format('select public.accept_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('vic', 'alice')),
  'P0002', 'invitation introuvable', 'à expires_at exactement, l''invitation ne s''accepte plus');
select throws_ok(
  format('select public.decline_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('vic', 'alice')),
  'P0002', 'invitation introuvable', 'à expires_at exactement, l''invitation ne se refuse plus');
select lives_ok(
  format('select public.decline_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('tom', 'alice')),
  'alice refuse l''invitation de tom (contrôle positif de la matrice)');
reset role;

select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select is_empty($$ select 1 from public.contact_profiles where user_id = pg_temp.u('tom') $$,
  'après le refus, alice ne voit plus le pseudo de tom');
reset role;
select pg_temp.act_as('tom', 'tom1');
set local role authenticated;
select is(
  (select count(*) from public.contact_profiles) + (select count(*) from public.contact_invitations),
  0::bigint, 'après le refus, tom ne voit toujours rien (ni le refus, ni alice)');
reset role;
select set_config('request.jwt.claims', '', true);

-- IDOR : chloe, sur sa propre session vérifiée, vise la relation alice ↔ bea.
set local role service_role;
select is(public.remove_contact(pg_temp.u('chloe'), pg_temp.s('chloe1'), pg_temp.u('alice')), false,
  'IDOR : chloe « retire » alice, qui n''est pas son contact : false');
select is(public.remove_contact(pg_temp.u('chloe'), pg_temp.s('chloe1'), pg_temp.u('bea')), false,
  'IDOR : chloe « retire » bea : false');
reset role;
select results_eq(
  $$ select (select count(*) from public.contacts
             where (owner_id, contact_id) in ((pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice')))),
            (select count(*) from private.contact_invitation_cooldowns where pg_temp.u('chloe') in (inviter_id, invitee_id)),
            (select count(*) from audit.audit_log where action::text like 'contact_%' and actor_id = pg_temp.u('chloe')) $$,
  $$ values (2::bigint, 0::bigint, 0::bigint) $$,
  'IDOR : la relation alice ↔ bea est intacte, aucun délai ouvert, aucun journal'
);

-- -----------------------------------------------------------------------------
-- 4. Anti-énumération : chaque cas silencieux, mesuré un par un
-- -----------------------------------------------------------------------------

select pg_temp.probe('compte inconnu (pseudo)', null, 'personne');
select pg_temp.probe('compte inconnu (email)', 'personne@example.test', null);
select pg_temp.probe('email non confirmé', 'nora@example.test', null);
select pg_temp.probe('compte SSO (email)', 'sam@example.test', null);
select pg_temp.probe('compte anonyme (email)', 'quinn@example.test', null);
select pg_temp.probe('compte supprimé (email)', 'zoe@example.test', null);
select pg_temp.probe('compte sans profil (email)', 'fred@example.test', null);
select pg_temp.probe('compte banni (email)', 'ben@example.test', null);
select pg_temp.probe('email non confirmé (pseudo)', null, 'nora');
select pg_temp.probe('compte SSO (pseudo)', null, 'sam');
select pg_temp.probe('compte anonyme (pseudo)', null, 'quinn');
select pg_temp.probe('compte supprimé (pseudo)', null, 'zoe');
select pg_temp.probe('compte banni (pseudo)', null, 'ben');
select pg_temp.probe('invitation réciproque en attente (email)', 'ines@example.test', null);
select pg_temp.probe('soi-même (pseudo)', null, 'xavier');
select pg_temp.probe('soi-même (email)', 'xavier@example.test', null);
select pg_temp.probe('déjà contact (pseudo)', null, 'kim');
select pg_temp.probe('déjà contact (email)', 'kim@example.test', null);
select pg_temp.probe('invitation déjà en attente (pseudo)', null, 'paul');
select pg_temp.probe('invitation déjà en attente (email)', 'paul@example.test', null);
select pg_temp.probe('délai après refus (pseudo)', null, 'rose');
select pg_temp.probe('délai après refus (email)', 'rose@example.test', null);
select pg_temp.probe('délai après retrait (pseudo)', null, 'will');
select pg_temp.probe('délai après retrait (email)', 'will@example.test', null);
select pg_temp.probe('zz contrôle : invitation réelle', null, 'gina');

select is(
  row(result, inviter_attempts, email_counters_changed, state_changed)::text,
  row(null::uuid, 1, false, false)::text,
  'silencieux identique (NULL, une tentative comptée, aucun email, rien en base) : ' || label)
from probe_results
where label not like 'zz %'
order by label;
select is((select count(*) from probe_results where label not like 'zz %'), 24::bigint,
  'garde-fou : les 24 cas silencieux ont bien été mesurés');
select is(
  (select row(result, inviter_attempts, email_counters_changed, state_changed)::text
   from probe_results where label like 'zz %'),
  row(pg_temp.u('gina'), 1, true, true)::text,
  'contrôle positif : la mesure distingue une vraie invitation (identifiant, email compté, état changé)'
);
select ok(
  pg_temp.pending('ines', 'xavier') is not null
    and pg_temp.pending('xavier', 'ines') is null
    and not exists (select 1 from public.contacts where pg_temp.u('ines') in (owner_id, contact_id)),
  'B1 : par email, l''invitation réciproque n''est pas acceptée ; celle d''ines reste en attente, aucun contact'
);
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'eli'), pg_temp.u('eli'),
  'ban échu (banned_until passé) : le compte est de nouveau invitable');
reset role;

-- -----------------------------------------------------------------------------
-- 5. Délais de réinvitation à la seconde (refus de rose, retrait par will)
-- -----------------------------------------------------------------------------

select pg_temp.age_cooldown('xavier', 'rose', interval '719 hours 59 minutes 59 seconds');
select pg_temp.age_cooldown('xavier', 'will', interval '719 hours 59 minutes 59 seconds');
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'rose'), null::uuid,
  'refus : une seconde avant la fin du délai, l''envoi reste silencieux');
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'will'), null::uuid,
  'retrait : une seconde avant la fin du délai, l''envoi reste silencieux');
reset role;
select pg_temp.age_cooldown('xavier', 'rose', interval '1 second');
-- rose a reçu son email de synthèse à l'arrange (un par 24 h) : il est oublié
-- ici, où seule la levée du délai est mesurée (plafond d'emails : section 6).
delete from private.auth_attempts
where action = 'contact_invitation_email' and subject_hash = sha256(uuid_send(pg_temp.u('rose')));
select pg_temp.age_cooldown('xavier', 'will', interval '1 second');
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'rose'), pg_temp.u('rose'),
  'refus : à 720 heures exactement, le délai est levé');
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'will'), pg_temp.u('will'),
  'retrait : à 720 heures exactement, le délai est levé');
reset role;

-- -----------------------------------------------------------------------------
-- 6. Levée des plafonds
-- -----------------------------------------------------------------------------

-- Un email de synthèse par invité et par 24 h (hugo), puis levée.
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('alice'), pg_temp.s('alice1'), null, 'hugo'), pg_temp.u('hugo'),
  'hugo : première invitation des 24 h, un email de synthèse');
select is(public.send_contact_invitation(pg_temp.u('bea'), pg_temp.s('bea1'), null, 'hugo'), null::uuid,
  'hugo : 2e invitation des 24 h, pas de second email');
select is(public.send_contact_invitation(pg_temp.u('chloe'), pg_temp.s('chloe1'), null, 'hugo'), null::uuid,
  'hugo : 3e invitation, toujours aucun email');
reset role;
select is((select count(*) from public.contact_invitations where invitee_id = pg_temp.u('hugo') and status = 'pending'),
  3::bigint, 'hugo : les trois invitations sont créées, avec un seul email');
update private.auth_attempts
set locked_until = now() - interval '1 second',
    window_started_at = now() - interval '24 hours',
    last_attempt_at = now() - interval '24 hours'
where action = 'contact_invitation_email' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('hugo')));
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('xavier'), pg_temp.s('xavier1'), null, 'hugo'), pg_temp.u('hugo'),
  'hugo : 24 h plus tard, le plafond d''emails est levé');
reset role;

-- 20 envois par invitant et par 24 h (chloe, compteur remis à zéro), puis levée.
delete from private.auth_attempts
where action = 'contact_invitation' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('chloe')));
create function pg_temp.chloe_sends(p_count integer)
returns void
language plpgsql
as $$
begin
  for i in 1..p_count loop
    perform public.send_contact_invitation(pg_temp.u('chloe'), pg_temp.s('chloe1'), null, 'inconnu' || i);
  end loop;
end;
$$;
grant execute on function pg_temp.chloe_sends(integer) to service_role;
create temporary table gina_emails_before as select pg_temp.email_counters() as n;
set local role service_role;
select lives_ok('select pg_temp.chloe_sends(20)', 'chloe : 20 envois en 24 h sont permis');
select throws_ok(
  format('select public.send_contact_invitation(%L, %L, null, %L)', pg_temp.u('chloe'), pg_temp.s('chloe1'), 'inconnu'),
  '23514', 'trop d''invitations', 'chloe : 21e envoi refusé vers un compte inconnu');
select throws_ok(
  format('select public.send_contact_invitation(%L, %L, null, %L)', pg_temp.u('chloe'), pg_temp.s('chloe1'), 'gina'),
  '23514', 'trop d''invitations', 'chloe : 21e envoi refusé de même vers un compte existant');
reset role;
select ok(
  pg_temp.pending('chloe', 'gina') is null
    and pg_temp.email_counters() = (select n from gina_emails_before),
  'envoi refusé par le plafond : aucune invitation créée, aucun email compté pour la cible'
);
update private.auth_attempts
set locked_until = now() - interval '1 second',
    window_started_at = now() - interval '24 hours',
    last_attempt_at = now() - interval '24 hours'
where action = 'contact_invitation' and subject_kind = 'identifier'
  and subject_hash = sha256(uuid_send(pg_temp.u('chloe')));
-- gina a reçu son email de synthèse dans la sonde de contrôle : il est oublié
-- ici, où seule la levée du plafond d'envois est mesurée.
delete from private.auth_attempts
where action = 'contact_invitation_email' and subject_hash = sha256(uuid_send(pg_temp.u('gina')));
set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('chloe'), pg_temp.s('chloe1'), null, 'gina'), pg_temp.u('gina'),
  'chloe : 24 h plus tard, le plafond d''envois est levé');
reset role;

-- -----------------------------------------------------------------------------
-- 7. Verrou consultatif de paire (clé exacte, pris avant les contrôles)
-- -----------------------------------------------------------------------------

-- Couples neufs (aucune fonction ne les a encore touchés) ; invitations et
-- contacts écrits directement par le propriétaire (sans verrou).
insert into public.contact_invitations (inviter_id, invitee_id) values
  (pg_temp.u('leo'), pg_temp.u('bea')), (pg_temp.u('mia'), pg_temp.u('bea'));
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('bea'), pg_temp.u('noe')), (pg_temp.u('noe'), pg_temp.u('bea'));

select ok(
  not (pg_temp.pair_lock_held('bea', 'jade') or pg_temp.pair_lock_held('bea', 'leo')
       or pg_temp.pair_lock_held('bea', 'mia') or pg_temp.pair_lock_held('bea', 'noe')),
  'garde-fou : aucun verrou de ces paires avant les appels'
);
set local role service_role;
select public.send_contact_invitation(pg_temp.u('bea'), pg_temp.s('bea1'), null, 'jade');
reset role;
select ok(pg_temp.pair_lock_held('bea', 'jade'), 'envoi : verrou de la paire {bea, jade}');
set local role service_role;
select public.accept_contact_invitation(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.pending('leo', 'bea'));
reset role;
select ok(pg_temp.pair_lock_held('bea', 'leo'), 'acceptation : verrou de la paire {bea, leo}');
set local role service_role;
select public.decline_contact_invitation(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.pending('mia', 'bea'));
reset role;
select ok(pg_temp.pair_lock_held('bea', 'mia'), 'refus : verrou de la paire {bea, mia}');
set local role service_role;
select public.remove_contact(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.u('noe'));
reset role;
select ok(pg_temp.pair_lock_held('bea', 'noe'), 'retrait : verrou de la paire {bea, noe}');
select ok(
  not pg_temp.pair_lock_held('jade', 'leo') and not pg_temp.pair_lock_held('mia', 'noe'),
  'garde-fou : le contrôle du verrou distingue les paires (aucun verrou de paires non touchées)'
);

-- Le verrou précède toute lecture de l'état du couple (sinon une transaction
-- concurrente pourrait décider sur un état périmé). Positions dans le texte
-- des fonctions, comme 018 pour les pseudos.
create function pg_temp.lock_before(p_function regprocedure, p_lock text, p_first_read text)
returns boolean
language sql
stable
as $$
  select position(p_lock in pg_get_functiondef(p_function)) > 0
     and position(p_first_read in pg_get_functiondef(p_function)) > 0
     and position(p_lock in pg_get_functiondef(p_function)) < position(p_first_read in pg_get_functiondef(p_function));
$$;
select ok(
  pg_temp.lock_before('public.send_contact_invitation(uuid, uuid, text, text)',
    'perform private.lock_contact_pair(p_inviter_id, v_invitee_id)', 'delete from public.contact_invitations'),
  'envoi : verrou pris avant la suppression des expirées et les contrôles (contacts, attente, réciproque, délai)'
);
select ok(
  pg_temp.lock_before('public.accept_contact_invitation(uuid, uuid, uuid)',
    'perform private.lock_contact_pair(p_user_id, v_inviter_id)', 'set status = ''accepted'''),
  'acceptation : verrou pris avant la relecture de l''invitation (UPDATE … status = pending)'
);
select ok(
  pg_temp.lock_before('public.decline_contact_invitation(uuid, uuid, uuid)',
    'perform private.lock_contact_pair(p_user_id, v_inviter_id)', 'set status = ''declined'''),
  'refus : verrou pris avant la relecture de l''invitation'
);
select ok(
  pg_temp.lock_before('public.remove_contact(uuid, uuid, uuid)',
    'perform private.lock_contact_pair(p_user_id, p_contact_id)', 'delete from public.contacts'),
  'retrait : verrou pris avant la suppression des contacts'
);
select ok(
  pg_temp.lock_before('private.lock_contact_pair(uuid, uuid)', 'pg_advisory_xact_lock', 'order by p.user_id')
    and pg_temp.lock_before('private.lock_contact_pair(uuid, uuid)', 'order by p.user_id', 'for key share'),
  'verrou de paire puis les deux profils FOR KEY SHARE, dans l''ordre des user_id (contre l''interblocage avec une suppression de compte)'
);

-- -----------------------------------------------------------------------------
-- 8. Suppression d'un compte : plus rien de lisible par son ancien contact
-- -----------------------------------------------------------------------------

delete from auth.users where id = pg_temp.u('bea');
select results_eq(
  $$ select (select count(*) from public.contacts where pg_temp.u('bea') in (owner_id, contact_id)),
            (select count(*) from public.contact_invitations where pg_temp.u('bea') in (inviter_id, invitee_id)),
            (select count(*) from private.contact_invitation_cooldowns where pg_temp.u('bea') in (inviter_id, invitee_id)),
            (select count(*) from public.user_keys where user_id = pg_temp.u('bea')) $$,
  $$ values (0::bigint, 0::bigint, 0::bigint, 0::bigint) $$,
  'suppression de bea : contacts, invitations (envoyées et reçues), délais et clés supprimés'
);
select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select is(
  (select count(*) from public.contact_profiles where user_id = pg_temp.u('bea'))
    + (select count(*) from public.contacts where contact_id = pg_temp.u('bea'))
    + (select count(*) from public.user_keys where user_id = pg_temp.u('bea')),
  0::bigint, 'alice ne voit plus ni le pseudo, ni la relation, ni les clés de bea');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 9. Invitant non invitable : compte inerte côté contacts (relecture 4a, N1)
-- -----------------------------------------------------------------------------

-- kai, session vérifiée, a invité alice ; puis il est banni jusqu'à demain.
insert into auth.users (id, email, email_confirmed_at) values (pg_temp.u('kai'), 'kai@example.test', now());
insert into public.profiles (user_id, pseudo, timezone) values (pg_temp.u('kai'), 'kai', 'Europe/Paris');
select pg_temp.add_session('kai', 'kai1', true);
insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.u('kai'), pg_temp.u('alice'));
update auth.users set banned_until = now() + interval '1 day' where id = pg_temp.u('kai');
create temporary table kai_state_before as select pg_temp.contact_state() as state;
grant select on kai_state_before to service_role;

set local role service_role;
select throws_ok(
  format('select public.send_contact_invitation(%L, %L, null, %L)', pg_temp.u('kai'), pg_temp.s('kai1'), 'bea'),
  '42501', 'opération non autorisée',
  'invitant banni : envoi refusé comme une session sans appareil vérifié (42501 générique)');
select throws_ok(
  format('select public.accept_contact_invitation(%L, %L, %L)', pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('kai', 'alice')),
  'P0002', 'invitation introuvable',
  'l''invitation d''un invitant banni ne s''accepte pas (même erreur qu''une invitation inconnue)');
select is(public.send_contact_invitation(pg_temp.u('alice'), pg_temp.s('alice1'), null, 'kai'), null::uuid,
  'invitation réciproque par pseudo vers un banni : silencieuse, rien n''est accepté');
reset role;
select ok(
  pg_temp.attempts('contact_invitation', 'kai') = 0
    and pg_temp.contact_state() = (select state from kai_state_before)
    and pg_temp.pending('kai', 'alice') is not null
    and not exists (select 1 from public.contacts where pg_temp.u('kai') in (owner_id, contact_id)),
  'banni : refus sans écriture ni comptage, aucun contact créé, l''invitation de kai intacte'
);

select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select is_empty($$ select 1 from public.contact_invitations where inviter_id = pg_temp.u('kai') $$,
  'l''invitation d''un invitant banni est invisible pour l''invitée');
select is_empty($$ select 1 from public.contact_profiles where user_id = pg_temp.u('kai') $$,
  'le pseudo d''un invitant banni n''est plus visible');
select ok(
  not private.received_invitation_inviter_is_invitable(pg_temp.u('eli'))
    and not private.received_invitation_inviter_is_invitable(pg_temp.u('bea')),
  'la fonction de la RLS ne répond que pour les invitants de l''appelant (pas d''oracle sur un compte quelconque)');
reset role;
select set_config('request.jwt.claims', '', true);

-- Le ban expire : tout redevient visible et acceptable.
update auth.users set banned_until = now() - interval '1 second' where id = pg_temp.u('kai');
select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select isnt_empty($$ select 1 from public.contact_invitations where inviter_id = pg_temp.u('kai') $$,
  'ban expiré : l''invitation de kai est de nouveau visible');
select isnt_empty($$ select 1 from public.contact_profiles where user_id = pg_temp.u('kai') $$,
  'ban expiré : le pseudo de kai est de nouveau visible');
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select is(public.accept_contact_invitation(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.pending('kai', 'alice')),
  pg_temp.u('kai'), 'ban expiré : l''invitation de kai s''accepte');
reset role;

select * from finish();

rollback;
