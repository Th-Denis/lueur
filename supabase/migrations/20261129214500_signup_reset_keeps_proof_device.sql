-- =============================================================================
-- Migration 20261129214500_signup_reset_keeps_proof_device
--
-- But (étape 3c-2) : public.reset_abandoned_signup conserve l'appareil de la
-- session qui a prouvé l'email.
--
-- Pourquoi : la reprise d'une inscription abandonnée se fait après une
-- connexion par lien magique (preuve par email). Or toute connexion
-- enregistre son appareil (étape 3b, accounts.setUpSession) ; la version
-- d'origine révoquait aussi cet appareil, ce qui supprime sa session
-- (trigger private.devices_revoke_session) : la personne qui venait de prouver
-- l'email aurait été déconnectée, sans pouvoir publier ses nouvelles clés
-- (l'amorçage rouvert est réservé à CETTE session).
--
-- Alternative écartée : appeler la réinitialisation dans le retour du lien
-- (GET /auth/callback), avant l'enregistrement de l'appareil. Une requête GET
-- aurait eu un effet destructeur, avant l'étape MFA ; ici, la
-- réinitialisation reste une action serveur (POST, protection CSRF native),
-- déclenchée par un bouton, après l'étape MFA.
--
-- Ce qui ne change pas : conditions (preuve par email de moins de 10 minutes
-- sur p_session_id, fenêtre échue, aucun appareil jamais vérifié), suppression
-- des clés et de la sauvegarde, des autres sessions, fenêtre rouverte et
-- réservée à p_session_id, journal signup_reset, droits (service_role
-- seulement ; CREATE OR REPLACE conserve les droits existants).
--
-- Retour arrière : supabase/rollbacks/20261129214500_signup_reset_keeps_proof_device.sql
-- (définition d'origine).
-- =============================================================================

-- Inscription abandonnée (décisions du 2026-11-29) : passé l'heure
-- d'amorçage du compte, un compte qui n'a jamais vérifié d'appareil ne peut
-- plus publier ses clés. Cette fonction remet le compte à l'état « profil
-- seul » et rouvre la fenêtre d'amorçage :
--   - clés et sauvegarde (jamais prouvées) supprimées ;
--   - tous les appareils révoqués (leurs sessions supprimées), SAUF celui de
--     la session p_session_id, qui a prouvé l'email (migration
--     20261129214500) ;
--   - les autres sessions du compte sans appareil supprimées ;
--   - profiles.key_bootstrap_opened_at = now().
-- Conditions, vérifiées en base et non sur la foi de l'appelant :
--   - preuve par email AVANT d'agir : la session p_session_id appartient au
--     compte et a été authentifiée par une méthode email (otp ou magiclink)
--     il y a moins de 10 minutes, d'après auth.mfa_amr_claims (une ligne par
--     session et par méthode, updated_at = dernière authentification par
--     cette méthode ; structure vérifiée sur le GoTrue local v2.198 et par
--     000_schema_guards). Pourquoi l'email : un tiers qui n'a que le mot de
--     passe ne doit pas pouvoir effacer puis rouvrir l'inscription pour y
--     publier ses propres clés ;
--   - fenêtre d'amorçage ÉCHUE : pendant l'heure, l'inscription normale suffit ;
--   - aucun appareil jamais vérifié (même révoqué depuis) : des clés prouvées
--     peuvent déjà chiffrer des photos.
-- La session p_session_id et son appareil sont conservés : toute connexion
-- enregistre son appareil (3b), y compris par lien magique, et révoquer cet
-- appareil supprimerait la session (trigger des appareils), donc
-- déconnecterait la personne qui vient de prouver l'email. Cet appareil n'est
-- pas vérifié (aucun appareil du compte ne l'a jamais été, condition
-- ci-dessous) : il le deviendra après la publication du nouveau jeu de clés
-- et la signature du défi.
-- L'action serveur envoie ensuite un email sans contenu au titulaire (3c-2).
-- Pourquoi SECURITY DEFINER : supprimer des clés et des sessions, révoquer
-- des appareils hors requête d'utilisateur, lire auth.mfa_amr_claims.
-- Les révocations passent par le trigger des appareils, qui les journalise
-- (device_revoked). Les règles propres aux requêtes d'utilisateur (« révoquer
-- un autre appareil ») ne doivent pas s'appliquer, même si un JWT
-- d'utilisateur accompagnait l'appel : les claims sont neutralisés le temps
-- de la mise à jour, puis rétablis. Alternatives écartées :
--   - un paramètre de transaction dédié : un rôle authenticated qui
--     exécuterait du SQL pourrait le poser lui-même ; vider ses propres
--     claims, au contraire, lui retire tout accès (RLS) ;
--   - tester current_setting('role', true) = 'service_role' dans le trigger :
--     dans une fonction SECURITY DEFINER, le rôle courant est le propriétaire
--     (postgres), et le paramètre « role » reflète un SET ROLE que rien
--     n'impose à l'appelant ; le trigger ne saurait pas distinguer ce cas
--     d'un appel du propriétaire ou d'une autre fonction serveur.
-- Erreurs : 22023 argument NULL ; P0002 aucun profil ; 42501 refus générique
-- (preuve par email absente ou trop ancienne, fenêtre encore ouverte, ou
-- compte avec un appareil vérifié).
create or replace function public.reset_abandoned_signup(p_user_id uuid, p_session_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_claims text;
  v_claim_sub text;
  v_opened_at timestamptz;
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N2 : verrou commun du compte, avant tout autre contrôle.
  select p.key_bootstrap_opened_at into v_opened_at
  from public.profiles as p
  where p.user_id = p_user_id
  for no key update;
  if not found then
    raise exception 'profil introuvable' using errcode = 'no_data_found';
  end if;

  if not exists (
      select 1
      from auth.sessions as s
      join auth.mfa_amr_claims as c on c.session_id = s.id
      where s.id = p_session_id
        and s.user_id = p_user_id
        and c.authentication_method in ('otp', 'magiclink')
        and c.updated_at >= now() - interval '10 minutes'
    )
    or now() < v_opened_at + interval '1 hour'
    or exists (
      select 1 from public.devices as d
      where d.user_id = p_user_id and d.verified_at is not null
    ) then
    raise exception 'réinitialisation refusée' using errcode = 'insufficient_privilege';
  end if;

  delete from public.user_key_backups as b
  using public.user_keys as k
  where k.id = b.user_key_id and k.user_id = p_user_id;
  delete from public.user_keys as k where k.user_id = p_user_id;

  v_claims := pg_catalog.current_setting('request.jwt.claims', true);
  v_claim_sub := pg_catalog.current_setting('request.jwt.claim.sub', true);
  perform pg_catalog.set_config('request.jwt.claims', '', true);
  perform pg_catalog.set_config('request.jwt.claim.sub', '', true);
  update public.devices as d set revoked_at = now()
  where d.user_id = p_user_id
    and d.revoked_at is null
    and d.session_id is distinct from p_session_id;
  perform pg_catalog.set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(v_claim_sub, ''), true);

  -- Autres sessions du compte restées sans appareil (celles des appareils
  -- révoqués ont été supprimées par la révocation).
  delete from auth.sessions as s
  where s.user_id = p_user_id
    and s.id <> p_session_id
    and not exists (select 1 from public.devices as d where d.session_id = s.id);

  -- Fenêtre rouverte, réservée à la session qui a prouvé l'email (N2/Q3) :
  -- une autre session du compte (mot de passe volé) ne peut pas en profiter.
  update public.profiles as p
  set key_bootstrap_opened_at = now(), key_bootstrap_session_id = p_session_id
  where p.user_id = p_user_id;

  perform private.record_audit_event('signup_reset', null, p_user_id);
end;
$$;

comment on function public.reset_abandoned_signup(uuid, uuid) is
  'Réinitialise une inscription abandonnée (action serveur, service_role seulement), après preuve par '
  'email récente sur la session p_session_id (otp ou magiclink, moins de 10 min, auth.mfa_amr_claims), '
  'fenêtre d''amorçage échue et aucun appareil jamais vérifié (42501 sinon) : supprime clés et '
  'sauvegarde, révoque les autres appareils (pas celui de p_session_id), supprime les autres '
  'sessions sans appareil, rouvre la fenêtre '
  'd''amorçage. Journalise signup_reset.';
