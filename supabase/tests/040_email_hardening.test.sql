-- =============================================================================
-- Tests du durcissement des emails (pgTAP), migration
-- 20261205090000_email_hardening (étape 8b-1, ADR 0023, D1 et D2) :
--   1. structure et droits : private.contact_invitation_email_state (RLS,
--      aucun droit pour les rôles de l'API, clé étrangère en cascade, index de
--      purge) ; public.claim_due_invitation_emails SECURITY DEFINER,
--      search_path vide, VOLATILE, EXECUTE pour service_role seulement (anon et
--      authenticated refusés, 42501) ; public.send_contact_invitation garde sa
--      signature et son type de retour ;
--   2. D1, compteur security_email : règles (5 par 24 h, verrou de 24 h, règle
--      par IP déclarée), liste fermée (par compte, comptage seulement), 5e
--      alerte permise et verrouillante, 6e refusée sans allonger le verrou,
--      autre type d'alerte (autre sujet) non touché, effacement et IP refusés
--      (22023) ;
--   3. D2, envoi : NULL renvoyé, invitation créée, aucun compteur d'email ni
--      aucun état d'email touché ;
--   4. D2, réservation : invités dus (invitation en attente et visible créée
--      après le dernier email, aucun email depuis 24 h, adresse confirmée)
--      renvoyés avec l'adresse de auth.users, plus ancienne invitation d'abord,
--      p_limit respecté ; non dus : invitant banni (invisible), invitation
--      expirée, close, invité à l'email non confirmé, banni ou supprimé, email
--      de moins de 24 h, invitation déjà couverte par le dernier email ;
--      notify_by_email sans effet ; état écrit avant l'envoi (dates du
--      serveur), second appel vide ; 24 h plus tard, rien sans nouvelle
--      invitation, un email avec une invitation plus récente ; p_limit 0, 501
--      et NULL refusés (22023) ; verrou consultatif pris, sortie sans rien
--      faire s'il est tenu ; purge des états de plus de 30 jours ; cascade à
--      la suppression du compte ;
--   5. trous comblés par test-writer : invité anonyme, SSO ou sans adresse
--      jamais dû (relecture 8b-1, N3) ; invitation validée APRÈS une
--      réservation qui ne l'a pas vue (créée entre notified_through et
--      last_email_at) : due 24 h plus tard, et la nouvelle couverture vaut sa
--      date de création, pas l'heure de la réservation.
--
-- Concurrence : pgTAP s'exécute dans une seule session (voir 022) ; un verrou
-- consultatif est réentrant pour la session qui le tient. Le test vérifie que
-- l'appel prend le verrou de transaction à la clé attendue et que la fonction
-- sort sans rien faire quand pg_try_advisory_xact_lock échoue (lu dans le
-- catalogue), comme 037 et 039.
--
-- Heure : now() est figée au début de la transaction ; le passage du temps
-- est simulé en reculant les dates (invitations : trigger suspendu le temps
-- de l'instruction ; états : écriture directe du propriétaire).
--
-- Comptes fictifs (md5('user:' || nom)). Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(45);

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
grant execute on function pg_temp.u(text) to authenticated, service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to authenticated, service_role;

-- Session liée à un appareil vérifié du compte (comme 029).
create function pg_temp.add_verified_session(p_name text, p_code text)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil', 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
end;
$$;

-- Invitation en attente directe (propriétaire, trigger actif : dates du
-- serveur), éventuellement vieillie de p_age (trigger suspendu le temps de
-- l'instruction ; les contraintes restent vraies).
create function pg_temp.invite(p_inviter text, p_invitee text, p_age interval default interval '0')
returns void
language plpgsql
as $$
begin
  insert into public.contact_invitations (inviter_id, invitee_id) values (pg_temp.u(p_inviter), pg_temp.u(p_invitee));
  if p_age > interval '0' then
    alter table public.contact_invitations disable trigger apply_rules;
    update public.contact_invitations
    set created_at = created_at - p_age, expires_at = expires_at - p_age
    where inviter_id = pg_temp.u(p_inviter) and invitee_id = pg_temp.u(p_invitee);
    alter table public.contact_invitations enable trigger apply_rules;
  end if;
end;
$$;

-- État d'email d'un invité, daté de p_age dans le passé (dernier email,
-- invitations couvertes et création à la même date).
create function pg_temp.set_state(p_invitee text, p_age interval)
returns void
language sql
as $$
  insert into private.contact_invitation_email_state (invitee_id, last_email_at, notified_through, created_at)
  values (pg_temp.u(p_invitee), now() - p_age, now() - p_age, now() - p_age)
  on conflict (invitee_id) do update
    set last_email_at = excluded.last_email_at, notified_through = excluded.notified_through,
        created_at = excluded.created_at;
$$;

-- Invitation en attente du couple orienté (SECURITY DEFINER : utilisable sous
-- service_role, qui n'a aucun droit sur la table).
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

-- Comptes : email confirmé et pseudo, sauf mention contraire.
insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'carl', 'ben', 'xavier', 'gina', 'hugo', 'ines', 'jade', 'kim', 'leo', 'mia',
                  'noe', 'omar', 'paul', 'rose', 'tom', 'una']) as n;
-- ben : invitant banni (ses invitations sont invisibles) ; kim : email non
-- confirmé ; leo : banni ; rose : supprimé en douceur.
update auth.users set banned_until = now() + interval '1 day' where id in (pg_temp.u('ben'), pg_temp.u('leo'));
update auth.users set email_confirmed_at = null where id = pg_temp.u('kim');
update auth.users set deleted_at = now() where id = pg_temp.u('rose');
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris'
from unnest(array['alice', 'carl', 'ben', 'xavier', 'gina', 'hugo', 'ines', 'jade', 'kim', 'leo', 'mia',
                  'noe', 'omar', 'paul', 'rose', 'tom', 'una']) as n;
-- gina a coupé l'email du jour de révélation : sans effet sur l'email
-- d'invitation (ADR 0023, D2).
update public.profiles set notify_by_email = false where user_id = pg_temp.u('gina');
select pg_temp.add_verified_session('alice', 'alice1');

-- -----------------------------------------------------------------------------
-- 1. Structure et droits
-- -----------------------------------------------------------------------------

select has_table('private', 'contact_invitation_email_state', 'la table private.contact_invitation_email_state existe');
select ok(
  (select c.relrowsecurity from pg_class as c where c.oid = 'private.contact_invitation_email_state'::regclass)
    and not has_table_privilege('anon', 'private.contact_invitation_email_state', 'select')
    and not has_table_privilege('authenticated', 'private.contact_invitation_email_state', 'select,insert,update,delete')
    and not has_table_privilege('service_role', 'private.contact_invitation_email_state', 'select,insert,update,delete'),
  'état des emails : RLS activée, aucun droit pour anon, authenticated ni service_role');
select results_eq(
  $$ select confdeltype::text, confrelid::regclass::text from pg_constraint
     where conname = 'contact_invitation_email_state_invitee_id_fkey' $$,
  $$ values ('c', 'profiles') $$,
  'clé étrangère invitee_id vers public.profiles, ON DELETE CASCADE');
select has_index('private', 'contact_invitation_email_state', 'contact_invitation_email_state_notified_through_idx',
  'index de purge sur notified_through');

select function_privs_are('public', 'claim_due_invitation_emails', array['integer'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur claim_due_invitation_emails');
select function_privs_are('public', 'claim_due_invitation_emails', array['integer'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur claim_due_invitation_emails');
select function_privs_are('public', 'claim_due_invitation_emails', array['integer'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur claim_due_invitation_emails');
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
   from pg_proc as p where p.oid = 'public.claim_due_invitation_emails(integer)'::regprocedure),
  'claim_due_invitation_emails est SECURITY DEFINER, search_path vide, VOLATILE');
select function_returns('public', 'send_contact_invitation', array['uuid', 'uuid', 'text', 'text'], 'uuid',
  'send_contact_invitation garde sa signature et son type de retour (compatibilité du client)');

set local role anon;
select throws_ok($$ select * from public.claim_due_invitation_emails(10) $$,
  '42501', null, 'anon ne peut pas appeler claim_due_invitation_emails');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u('alice'), 'role', 'authenticated')::text, true);
select throws_ok($$ select * from public.claim_due_invitation_emails(10) $$,
  '42501', null, 'authenticated ne peut pas appeler claim_due_invitation_emails');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 2. D1 : compteur security_email
-- -----------------------------------------------------------------------------

select ok('security_email' = any (enum_range(null::private.auth_attempt_action)::text[]),
  'private.auth_attempt_action contient security_email');
select results_eq(
  $$ select k::text, p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
     from unnest(array['identifier', 'ip']::private.auth_attempt_subject[]) as k,
          private.auth_attempt_policy('security_email', k) as p
     order by 1 $$,
  $$ values ('identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
            ('ip', 5, interval '24 hours', interval '24 hours', interval '24 hours') $$,
  'security_email : 5 par 24 h, verrou de 24 h (règle par IP déclarée, jamais atteinte)');
select ok(
  private.server_auth_attempt_is_allowed('security_email', 'identifier', false)
    and not private.server_auth_attempt_is_allowed('security_email', 'ip', false)
    and not private.server_auth_attempt_is_allowed('security_email', 'identifier', true)
    and not private.server_auth_attempt_is_allowed('security_email', 'ip', true)
    and not private.server_auth_attempt_is_allowed('contact_invitation_email', 'identifier', false),
  'liste fermée : security_email par compte, en comptage seulement ; contact_invitation_email toujours absente');

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('security_email', 'identifier', sha256('040:alice:device_revoked')) $$,
  $$ values (true, null::timestamptz) $$,
  'première alerte d''un type : permise et comptée');
reset role;

-- Trois alertes de plus dans la fenêtre : la 5e est permise et verrouille
-- 24 h, la 6e est refusée.
update private.auth_attempts set attempt_count = 3
where action = 'security_email' and subject_kind = 'identifier' and subject_hash = sha256('040:alice:device_revoked');

set local role service_role;
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('security_email', 'identifier', sha256('040:alice:device_revoked')) $$,
  $$ values (true, null::timestamptz) $$,
  '4e alerte du type : permise');
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('security_email', 'identifier', sha256('040:alice:device_revoked')) $$,
  $$ values (true, now() + interval '24 hours') $$,
  '5e alerte du type : permise, et verrouille ce type 24 h');
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('security_email', 'identifier', sha256('040:alice:device_revoked')) $$,
  $$ values (false, now() + interval '24 hours') $$,
  '6e alerte du type : refusée (email non envoyé), sans allonger le verrou');
select results_eq(
  $$ select allowed, locked_until from public.consume_auth_attempt('security_email', 'identifier', sha256('040:alice:key_backup_delivered')) $$,
  $$ values (true, null::timestamptz) $$,
  'autre type d''alerte du même compte (autre sujet) : non touché par le verrou');
select throws_ok(
  $$ select public.clear_auth_attempts('security_email', 'identifier', sha256('040:alice:device_revoked')) $$,
  '22023', 'paramètres invalides', 'le compteur security_email ne peut pas être effacé par une enveloppe');
select throws_ok(
  $$ select * from public.consume_auth_attempt('security_email', 'ip', sha256('040:ip')) $$,
  '22023', 'paramètres invalides', 'security_email par IP : hors liste fermée');
reset role;

-- -----------------------------------------------------------------------------
-- 3. D2 : l'envoi ne désigne plus personne
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.send_contact_invitation(pg_temp.u('alice'), pg_temp.s('alice1'), null, 'gina'), null::uuid,
  'envoi d''une invitation réelle : NULL (aucun compte à prévenir)');
reset role;
select ok(
  pg_temp.pending('alice', 'gina') is not null
    and not exists (select 1 from private.auth_attempts where action = 'contact_invitation_email')
    and not exists (select 1 from private.contact_invitation_email_state),
  'l''invitation est créée ; aucun compteur contact_invitation_email ni aucun état d''email n''est écrit');

-- -----------------------------------------------------------------------------
-- 4. D2 : réservation des emails d'invitation
-- -----------------------------------------------------------------------------

-- Dus :
--   hugo : deux invitations visibles, dont une de 2 h (la plus ancienne due) ;
--   gina : l'invitation de la section 3 (notify_by_email coupé) ;
--   paul : dernier email il y a 25 h, invitation créée depuis.
select pg_temp.invite('alice', 'hugo');
select pg_temp.invite('carl', 'hugo', interval '2 hours');
select pg_temp.set_state('paul', interval '25 hours');
select pg_temp.invite('alice', 'paul');
-- Non dus :
--   ines : seule invitation d'un invitant banni (invisible) ;
--   jade : invitation expirée (721 h) ;
--   mia : invitation refusée (close) ;
--   kim, leo, rose : email non confirmé, banni, supprimé ;
--   noe : dernier email il y a 1 h, invitation créée depuis ;
--   omar : dernier email il y a 25 h, invitation antérieure (déjà couverte).
select pg_temp.invite('ben', 'ines');
select pg_temp.invite('alice', 'jade', interval '721 hours');
select pg_temp.invite('alice', 'mia');
update public.contact_invitations set status = 'declined' where invitee_id = pg_temp.u('mia');
select pg_temp.invite('alice', 'kim');
select pg_temp.invite('alice', 'leo');
select pg_temp.invite('alice', 'rose');
select pg_temp.set_state('noe', interval '1 hour');
select pg_temp.invite('alice', 'noe');
select pg_temp.set_state('omar', interval '25 hours');
select pg_temp.invite('alice', 'omar', interval '26 hours');
-- Purge : tom (états de 31 jours) purgé, una (29 jours) gardé.
select pg_temp.set_state('tom', interval '31 days');
select pg_temp.set_state('una', interval '29 days');

set local role service_role;
select throws_ok($$ select * from public.claim_due_invitation_emails(0) $$,
  '22023', 'paramètres invalides', 'p_limit = 0 : 22023');
select throws_ok($$ select * from public.claim_due_invitation_emails(501) $$,
  '22023', 'paramètres invalides', 'p_limit = 501 : 22023');
select throws_ok($$ select * from public.claim_due_invitation_emails(null) $$,
  '22023', 'paramètres invalides', 'p_limit NULL : 22023');

select results_eq(
  $$ select recipient_id, email from public.claim_due_invitation_emails(1) $$,
  $$ values (pg_temp.u('hugo'), 'hugo@example.test') $$,
  'p_limit = 1 : un seul invité, celui dont l''invitation due est la plus ancienne (hugo), avec l''adresse de auth.users');
reset role;

select ok(
  exists (
    select 1 from pg_locks as l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.mode = 'ExclusiveLock'
      and l.objsubid = 1
      and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('lueur.claim_due_invitation_emails', 0)
  ),
  'l''appel prend le verrou consultatif de transaction lueur.claim_due_invitation_emails');
select ok(
  pg_get_functiondef('public.claim_due_invitation_emails(integer)'::regprocedure)
    ~ 'if not pg_catalog\.pg_try_advisory_xact_lock\([^;]*\) then\s+return;',
  'sans le verrou (appel simultané), la fonction sort sans rien faire ni rien renvoyer');
select results_eq(
  $$ select last_email_at = now(), notified_through = now(), created_at = now()
     from private.contact_invitation_email_state where invitee_id = pg_temp.u('hugo') $$,
  $$ values (true, true, true) $$,
  'hugo : état écrit à la réservation (dernier email maintenant, couvre ses invitations jusqu''à la plus récente)');
select ok(
  not exists (select 1 from private.contact_invitation_email_state where invitee_id = pg_temp.u('tom'))
    and exists (select 1 from private.contact_invitation_email_state where invitee_id = pg_temp.u('una')),
  'purge au passage : état de 31 jours effacé, état de 29 jours gardé');

set local role service_role;
select results_eq(
  $$ select recipient_id, email from public.claim_due_invitation_emails(500) $$,
  $$ select x.id, x.email from (values (pg_temp.u('gina'), 'gina@example.test'), (pg_temp.u('paul'), 'paul@example.test'))
       as x (id, email) order by x.id $$,
  'suite : gina (préférence notify_by_email coupée, sans effet) et paul (email de plus de 24 h, invitation plus récente), à date égale par identifiant');
select is_empty($$ select * from public.claim_due_invitation_emails(500) $$,
  'second appel : plus personne (réservations déjà faites, aucun cas non dû renvoyé)');
reset role;

select results_eq(
  $$ select last_email_at = now(), notified_through = now(), created_at = now() - interval '25 hours'
     from private.contact_invitation_email_state where invitee_id = pg_temp.u('paul') $$,
  $$ values (true, true, true) $$,
  'paul : état mis à jour (nouveau dernier email), date du premier email inchangée');
select results_eq(
  $$ select invitee_id, last_email_at = now() - interval '1 hour'
     from private.contact_invitation_email_state where invitee_id in (pg_temp.u('noe'), pg_temp.u('omar'))
     order by invitee_id $$,
  $$ select x.id, x.recent from (values (pg_temp.u('noe'), true), (pg_temp.u('omar'), false)) as x (id, recent)
     order by x.id $$,
  'noe et omar : états inchangés (aucune réservation)');
select is(
  (select count(*) from private.contact_invitation_email_state
   where invitee_id in (pg_temp.u('ines'), pg_temp.u('jade'), pg_temp.u('mia'), pg_temp.u('kim'),
                        pg_temp.u('leo'), pg_temp.u('rose'))),
  0::bigint,
  'invitant banni, invitation expirée ou close, invité non confirmé, banni ou supprimé : aucune réservation');

-- 24 h plus tard (dernier email de hugo reculé de 25 h, invitations couvertes
-- inchangées) : rien sans invitation plus récente.
update private.contact_invitation_email_state
set last_email_at = now() - interval '25 hours', created_at = now() - interval '25 hours'
where invitee_id = pg_temp.u('hugo');
set local role service_role;
select is_empty($$ select * from public.claim_due_invitation_emails(500) $$,
  '24 h plus tard, sans invitation créée après le dernier email : aucun nouvel email');
reset role;

-- Puis une invitation plus récente que les invitations couvertes (couverture
-- reculée de 25 h : l'invitation d'alice, créée maintenant, est postérieure).
update private.contact_invitation_email_state
set notified_through = now() - interval '25 hours'
where invitee_id = pg_temp.u('hugo');
set local role service_role;
select results_eq(
  $$ select recipient_id from public.claim_due_invitation_emails(500) $$,
  $$ values (pg_temp.u('hugo')) $$,
  '24 h plus tard, avec une invitation créée après le dernier email : un nouvel email');
reset role;

-- L'invitant banni retrouve son droit (ban échu) : l'invitation d'ines
-- redevient visible et due.
update auth.users set banned_until = now() - interval '1 second' where id = pg_temp.u('ben');
set local role service_role;
select results_eq(
  $$ select recipient_id from public.claim_due_invitation_emails(500) $$,
  $$ values (pg_temp.u('ines')) $$,
  'ban de l''invitant échu : son invitation redevient visible, l''invitée est prévenue');
reset role;

-- Invité qui confirme son adresse : prévenu au passage suivant.
update auth.users set email_confirmed_at = now() where id = pg_temp.u('kim');
set local role service_role;
select results_eq(
  $$ select recipient_id, email from public.claim_due_invitation_emails(500) $$,
  $$ values (pg_temp.u('kim'), 'kim@example.test') $$,
  'adresse confirmée ensuite : l''invité est prévenu au passage suivant');
reset role;

-- -----------------------------------------------------------------------------
-- 5. Trous comblés : invités non invitables et invitation validée tard
-- -----------------------------------------------------------------------------

-- vera : email confirmé mais adresse absente ; wes : compte anonyme ; yuri :
-- compte SSO (relecture 8b-1, N3). zoe : dernier email il y a 25 h, qui
-- couvrait ses invitations jusqu'à il y a 26 h ; une invitation créée il y a
-- 25 h 30 (transaction commencée avant cette réservation, validée après : la
-- réservation ne l'a pas vue) n'est pas couverte.
insert into auth.users (id, email, email_confirmed_at, is_anonymous, is_sso_user)
values (pg_temp.u('vera'), null, now(), false, false),
       (pg_temp.u('wes'), 'wes@example.test', now(), true, false),
       (pg_temp.u('yuri'), 'yuri@example.test', now(), false, true),
       (pg_temp.u('zoe'), 'zoe@example.test', now(), false, false);
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris' from unnest(array['vera', 'wes', 'yuri', 'zoe']) as n;
select pg_temp.invite('alice', 'vera');
select pg_temp.invite('alice', 'wes');
select pg_temp.invite('alice', 'yuri');
insert into private.contact_invitation_email_state (invitee_id, last_email_at, notified_through, created_at)
values (pg_temp.u('zoe'), now() - interval '25 hours', now() - interval '26 hours', now() - interval '26 hours');
select pg_temp.invite('alice', 'zoe', interval '25 hours 30 minutes');

set local role service_role;
select results_eq(
  $$ select recipient_id, email from public.claim_due_invitation_emails(500) $$,
  $$ values (pg_temp.u('zoe'), 'zoe@example.test') $$,
  'invitation validée après une réservation qui ne l''a pas vue (créée après notified_through, avant last_email_at) : due 24 h plus tard ; vera, wes, yuri non dus');
reset role;

select results_eq(
  $$ select last_email_at = now(), notified_through = now() - interval '25 hours 30 minutes'
     from private.contact_invitation_email_state where invitee_id = pg_temp.u('zoe') $$,
  $$ values (true, true) $$,
  'zoe : la couverture avance à la date de création de l''invitation vue, jamais à l''heure de la réservation');
select is(
  (select count(*) from private.contact_invitation_email_state
   where invitee_id in (pg_temp.u('vera'), pg_temp.u('wes'), pg_temp.u('yuri'))),
  0::bigint,
  'invité sans adresse, anonyme ou SSO : aucune réservation (private.account_is_invitable, relecture 8b-1, N3)');

-- Suppression du compte : l'état part en cascade.
delete from auth.users where id = pg_temp.u('hugo');
select is(
  (select count(*) from private.contact_invitation_email_state where invitee_id = pg_temp.u('hugo')),
  0::bigint,
  'suppression du compte de l''invité : son état d''email est supprimé en cascade');

-- Contrainte : le dernier email n'est pas antérieur au premier.
select throws_ok(
  $$ insert into private.contact_invitation_email_state (invitee_id, last_email_at, notified_through, created_at)
     values (pg_temp.u('carl'), now() - interval '1 hour', now(), now()) $$,
  '23514', null, 'last_email_at antérieur à created_at : refusé (CHECK)');

select * from finish();

rollback;
