-- =============================================================================
-- Migration 20261206090000_recovery_email_proof
--
-- But (étape 8b-2, ADR 0024, D1 et D2) : la PREUVE PAR EMAIL lève les deux
-- limites du parcours de récupération que l'ADR 0011 avait reportées, toutes
-- deux ouvertes à un tiers qui ne connaît que le mot de passe.
--   1. private.session_has_recent_email_proof(p_user_id, p_session_id) :
--      nouvelle règle interne partagée, « la session appartient au compte et
--      a été authentifiée par une méthode email (otp ou magiclink) il y a
--      moins de 10 minutes » (auth.mfa_amr_claims). Même requête que celle
--      que public.reset_abandoned_signup portait en ligne depuis l'origine ;
--   2. D1 : public.reset_abandoned_signup ne refuse plus une fenêtre
--      d'amorçage encore ouverte. Restent exigés, en base : la preuve par
--      email de moins de 10 minutes sur p_session_id et aucun appareil
--      jamais vérifié sur le compte. Tout le reste est identique (verrou du
--      profil avant tout contrôle, effacement, fenêtre rouverte réservée à
--      p_session_id, journal signup_reset, droits) ;
--   3. D2 : private.devices_apply_rules (trigger des appareils), à
--      l'insertion, quand la session de l'appareil est prouvée par email :
--      la limite de 10 nouveaux appareils par 24 h ne s'applique pas et le
--      plafond d'appareils actifs passe de 20 à 25. Sessions ouvertes par mot
--      de passe : limites inchangées.
--
-- Pourquoi la preuve par email : c'est ce qui distingue le titulaire d'un
-- tiers qui a volé le mot de passe. Un lien magique ou un code email prouve
-- l'accès à la boîte du titulaire ; quiconque l'a contrôle déjà le compte (il
-- peut changer le mot de passe). La connexion par lien ou code est bornée en
-- amont : par le compteur magic_link sur le chemin du site (3 par heure et
-- par email, 10 par heure et par IP), et dans tous les cas par les limites de
-- GoTrue (un email par minute et par compte, 30 vérifications par 5 min et
-- par IP ; relecture 8b-2, N1). Seule la personne qui a la boîte peut ouvrir
-- ces sessions : lever la limite des 24 h ne rouvre pas la boucle d'un tiers.
--
-- Pourquoi 25 et non « aucun plafond » : un plafond reste garanti en base ;
-- la marge de 5 au-dessus des 20 qu'un tiers peut remplir suffit au titulaire
-- pour se connecter, puis changer son mot de passe (secure_password_change
-- ferme les autres sessions, ce qui détache leurs appareils : ON DELETE SET
-- NULL de devices_session_id_fkey, ils ne comptent plus).
--
-- Pourquoi une fonction partagée : une seule définition de « preuve par
-- email récente » pour la reprise et pour la limite des appareils ; un écart
-- entre les deux (méthodes, durée) serait une faille silencieuse.
--
-- Aucune signature publique ne change (reset_abandoned_signup garde ses
-- arguments, son type de retour et ses codes d'erreur ; le trigger lève
-- toujours 23514 au-delà des limites). CREATE OR REPLACE conserve les droits
-- existants (reset_abandoned_signup : service_role seulement ; trigger :
-- aucun EXECUTE).
--
-- Retour arrière : supabase/rollbacks/20261206090000_recovery_email_proof.sql
-- (définitions d'avant, fonction partagée supprimée).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Règle partagée : preuve par email récente sur une session
-- -----------------------------------------------------------------------------

-- Vrai si la session p_session_id existe, appartient à p_user_id et porte,
-- dans auth.mfa_amr_claims, une authentification par une méthode email (otp :
-- code reçu par email ; magiclink : lien magique) datant de moins de 10
-- minutes. auth.mfa_amr_claims : une ligne par session et par méthode,
-- updated_at = dernière authentification par cette méthode (structure
-- vérifiée sur le GoTrue local v2.198 et par 000_schema_guards).
-- Pourquoi la jointure sur auth.sessions avec user_id : la preuve d'une
-- session d'un AUTRE compte ne doit jamais compter.
-- Pourquoi 10 minutes : même durée que l'authentification récente exigée
-- ailleurs (private.request_is_recently_authenticated) ; une session prouvée
-- il y a longtemps peut avoir été volée depuis.
-- Pourquoi STABLE : lecture seule, résultat constant dans une instruction.
-- SECURITY INVOKER, aucun EXECUTE : appelée seulement par des fonctions
-- SECURITY DEFINER (public.reset_abandoned_signup, trigger des appareils),
-- qui ont les droits de lecture sur le schéma auth. Index servi :
-- auth.sessions (clé primaire id) et auth.mfa_amr_claims (contrainte unique
-- session_id, authentication_method, créée par GoTrue).
create function private.session_has_recent_email_proof(p_user_id uuid, p_session_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from auth.sessions as s
    join auth.mfa_amr_claims as c on c.session_id = s.id
    where s.id = p_session_id
      and s.user_id = p_user_id
      and c.authentication_method in ('otp', 'magiclink')
      and c.updated_at >= now() - interval '10 minutes'
  );
$$;

comment on function private.session_has_recent_email_proof(uuid, uuid) is
  'Vrai si la session p_session_id appartient à p_user_id et a été authentifiée par une méthode email '
  '(otp ou magiclink, auth.mfa_amr_claims) il y a moins de 10 minutes (ADR 0024). Interne : appelée par '
  'public.reset_abandoned_signup et le trigger des appareils (aucun EXECUTE).';

revoke all on function private.session_has_recent_email_proof(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. D1 : reprise d'une inscription abandonnée, aussi pendant la fenêtre
-- -----------------------------------------------------------------------------

-- Inscription abandonnée (décisions du 2026-11-29, ADR 0011 et 0024) : un
-- compte qui n'a jamais vérifié d'appareil peut être remis à l'état « profil
-- seul », fenêtre d'amorçage rouverte :
--   - clés et sauvegarde (jamais prouvées) supprimées ;
--   - tous les appareils révoqués (leurs sessions supprimées), SAUF celui de
--     la session p_session_id, qui a prouvé l'email (migration
--     20261129214500) ;
--   - les autres sessions du compte sans appareil supprimées ;
--   - profiles.key_bootstrap_opened_at = now(), fenêtre réservée à
--     p_session_id (key_bootstrap_session_id).
-- Conditions, vérifiées en base et non sur la foi de l'appelant :
--   - preuve par email AVANT d'agir (private.session_has_recent_email_proof) :
--     la session p_session_id appartient au compte et a été authentifiée par
--     otp ou magiclink il y a moins de 10 minutes. Pourquoi l'email : un
--     tiers qui n'a que le mot de passe ne doit pas pouvoir effacer puis
--     rouvrir l'inscription pour y publier ses propres clés ;
--   - aucun appareil jamais vérifié (même révoqué depuis) : des clés prouvées
--     peuvent déjà chiffrer des photos.
-- Plus de condition sur la fenêtre d'amorçage (ADR 0024, D1) : la version
-- précédente refusait la reprise pendant l'heure (« l'inscription normale
-- suffit »), ce qui laissait à un tiers qui avait publié son propre jeu dans
-- l'heure le temps de vérifier son appareil (reprise alors fermée pour de
-- bon), et lui permettait, après une reprise, de fermer la session de preuve
-- du titulaire sans que celui-ci puisse recommencer avant une heure. La
-- condition retirée n'était qu'une commodité : la preuve par email et
-- l'absence d'appareil vérifié suffisent à la sécurité.
-- La session p_session_id et son appareil sont conservés : toute connexion
-- enregistre son appareil (3b), y compris par lien magique, et révoquer cet
-- appareil supprimerait la session (trigger des appareils), donc
-- déconnecterait la personne qui vient de prouver l'email. Cet appareil n'est
-- pas vérifié (aucun appareil du compte ne l'a jamais été, condition
-- ci-dessus) : il le deviendra après la publication du nouveau jeu de clés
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
-- (preuve par email absente ou trop ancienne, ou compte avec un appareil
-- vérifié).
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
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N2 : verrou commun du compte, avant tout autre contrôle (la date
  -- d'ouverture de la fenêtre n'est plus lue : ADR 0024, D1).
  perform 1
  from public.profiles as p
  where p.user_id = p_user_id
  for no key update;
  if not found then
    raise exception 'profil introuvable' using errcode = 'no_data_found';
  end if;

  if not private.session_has_recent_email_proof(p_user_id, p_session_id)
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
  'email récente sur la session p_session_id (otp ou magiclink, moins de 10 min, '
  'private.session_has_recent_email_proof) et si aucun appareil n''a jamais été vérifié (42501 sinon), '
  'que la fenêtre d''amorçage soit encore ouverte ou échue (ADR 0024) : supprime clés et sauvegarde, '
  'révoque les autres appareils (pas celui de p_session_id), supprime les autres sessions sans '
  'appareil, rouvre la fenêtre d''amorçage réservée à p_session_id. Journalise signup_reset.';

-- -----------------------------------------------------------------------------
-- 3. D2 : limites des appareils, assouplies pour une session prouvée par email
-- -----------------------------------------------------------------------------

-- Pourquoi SECURITY DEFINER : vérifier qu'une session existe et appartient au
-- propriétaire (auth.sessions), lire les facteurs MFA (auth.mfa_factors) et
-- les preuves d'authentification (auth.mfa_amr_claims), et verrouiller le
-- profil, ce que l'utilisateur ne peut pas faire lui-même. Les requêtes de
-- comptage lisent toutes les lignes du compte, sans RLS.
-- S'applique à tous les rôles, propriétaire de la base compris, sauf la
-- vérification d'authentification récente, propre aux requêtes d'un
-- utilisateur (une tâche serveur sans JWT n'en a pas).
-- Seule la branche INSERT change par rapport à la définition d'origine
-- (migration 20261128214349) : limites selon la preuve par email (ADR 0024,
-- D2). Les branches UPDATE sont reprises à l'identique.
create or replace function private.devices_apply_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request_user_id uuid := (select auth.uid());
  v_request_session_id uuid := private.request_session_id();
  v_email_proof boolean;
  v_max_active_devices integer;
begin
  if tg_op = 'INSERT' then
    new.last_seen_at := now();
    new.created_at := now();
    new.revoked_at := null;
    -- N7 : un appareil naît non vérifié, quel que soit l'auteur.
    new.verified_at := null;

    -- B1 : un appareil naît lié à la session de la requête, qui doit exister
    -- et appartenir au même compte. Sans session dans le jeton, aucun
    -- appareil ne peut être créé.
    if new.session_id is null
      or new.session_id is distinct from v_request_session_id
      or not exists (
        select 1 from auth.sessions as s
        where s.id = new.session_id and s.user_id = new.user_id
      ) then
      raise exception 'un appareil ne peut être lié qu''à la session de la requête'
        using errcode = 'insufficient_privilege';
    end if;

    -- N4 : verrou sur le compte avant de compter, pour que deux insertions
    -- simultanées ne voient pas chacune 19 appareils et en créent 21.
    -- FOR NO KEY UPDATE : sérialise les insertions d'appareils du compte sans
    -- bloquer les vérifications de clés étrangères (FOR KEY SHARE) des autres
    -- tables qui référencent le profil.
    perform 1 from public.profiles as p where p.user_id = new.user_id for no key update;

    -- ADR 0024, D2 : une session prouvée par email (otp ou magiclink de
    -- moins de 10 minutes, même règle que public.reset_abandoned_signup)
    -- est celle du titulaire, pas d'un tiers qui n'a que le mot de passe et
    -- se connecte en boucle pour épuiser les limites (déni de service,
    -- relecture 3c-2, N3). Pour elle : pas de limite des 24 h, plafond
    -- d'actifs à 25 au lieu de 20. Ses connexions sont déjà bornées en amont :
    -- compteur magic_link sur le chemin du site, et dans tous les cas limites
    -- de GoTrue (en-tête de la migration). La session est celle de la requête
    -- et du compte (contrôle B1 ci-dessus).
    v_email_proof := private.session_has_recent_email_proof(new.user_id, new.session_id);
    v_max_active_devices := case when v_email_proof then 25 else 20 end;

    -- Plafond des appareils actifs : non révoqués ET liés à une session.
    -- Pourquoi exclure les appareils détachés : leur session est immuable,
    -- ils ne peuvent plus jamais servir. Les compter bloquerait l'utilisateur
    -- après 20 déconnexions : sans appareil actif, la RLS l'empêcherait aussi
    -- de révoquer les anciens (interblocage). La limite de 10 nouveaux
    -- appareils par 24 h borne, elle, le renouvellement.
    -- Pourquoi 25 et pas illimité pour une session prouvée : un plafond reste
    -- garanti ; la marge de 5 laisse au titulaire la place de se connecter
    -- au-dessus des 20 qu'un tiers peut remplir.
    if (
      select count(*) from public.devices as d
      where d.user_id = new.user_id and d.revoked_at is null and d.session_id is not null
    ) >= v_max_active_devices then
      raise exception 'nombre maximal d''appareils actifs atteint'
        using errcode = 'check_violation';
    end if;

    -- N4 : au plus 10 nouveaux appareils par 24 h glissantes, révoqués
    -- compris. Pourquoi : sans cette limite, révoquer puis recréer en boucle
    -- contournerait le plafond de 20 et remplirait le journal. Une session
    -- prouvée par email n'y est pas soumise (D2), mais ses appareils comptent
    -- pour les sessions ouvertes par mot de passe.
    if not v_email_proof
      and (
        select count(*) from public.devices as d
        where d.user_id = new.user_id and d.created_at > now() - interval '24 hours'
      ) >= 10 then
      raise exception 'trop de nouveaux appareils en 24 heures'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if old.revoked_at is not null then
    raise exception 'un appareil révoqué ne peut plus être modifié'
      using errcode = 'insufficient_privilege';
  end if;
  if new.user_id is distinct from old.user_id then
    raise exception 'un appareil ne change pas de propriétaire'
      using errcode = 'insufficient_privilege';
  end if;
  if new.last_seen_at is distinct from old.last_seen_at then
    new.last_seen_at := now();
  end if;

  -- N7 : verified_at ne passe de NULL à une date que par
  -- public.mark_device_verified, qui annonce l'appareil visé dans le
  -- paramètre de transaction lueur.verifying_device_id ; la date est celle du
  -- serveur. Ensuite, immuable (ni modifiée, ni remise à NULL), pour tous les
  -- rôles. Défense en profondeur : aucun client n'a de droit sur la colonne.
  if new.verified_at is distinct from old.verified_at then
    if old.verified_at is null
      and pg_catalog.current_setting('lueur.verifying_device_id', true) = old.id::text then
      -- C'est la mise à jour de mark_device_verified (verified_at seul) :
      -- les règles propres aux requêtes d'utilisateur ne s'appliquent pas,
      -- même si un JWT d'utilisateur accompagne l'appel de service_role.
      -- N1 : cette branche contourne les autres règles ; elle refuse donc
      -- toute modification d'une autre colonne que verified_at (et des
      -- horodatages techniques), au cas où le paramètre serait posé par un
      -- autre chemin que mark_device_verified.
      if (pg_catalog.to_jsonb(new) - array['verified_at', 'updated_at', 'last_seen_at'])
        is distinct from (pg_catalog.to_jsonb(old) - array['verified_at', 'updated_at', 'last_seen_at']) then
        raise exception 'la vérification d''un appareil ne se modifie pas'
          using errcode = 'insufficient_privilege';
      end if;
      new.verified_at := now();
      return new;
    else
      raise exception 'la vérification d''un appareil ne se modifie pas'
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  if new.revoked_at is not null then
    -- Révoquer l'appareil de la session courante (se déconnecter) reste
    -- libre, qu'il soit vérifié ou non. Révoquer un autre appareil exige que
    -- l'appareil courant soit vérifié (N7) et une authentification de premier
    -- facteur récente (aal2 en plus si MFA). Message volontairement sans
    -- détail : il ne dit ni si le compte a la MFA, ni ce qui manque.
    if v_request_user_id is not null
      and old.session_id is distinct from v_request_session_id
      and not (private.current_session_is_active_device() and private.request_is_recently_authenticated()) then
      raise exception 'opération non autorisée'
        using errcode = 'insufficient_privilege';
    end if;
    -- Révocation : date du serveur, session détachée (supprimée par le
    -- trigger AFTER), jeton push effacé.
    new.revoked_at := now();
    new.session_id := null;
    new.push_token := null;
    return new;
  end if;

  if new.session_id is distinct from old.session_id then
    -- B1 : la session d'un appareil ne change jamais. Seul cas admis hors
    -- révocation : l'action ON DELETE SET NULL de la clé étrangère, quand
    -- GoTrue supprime la session (déconnexion, expiration, suppression du
    -- compte). On la reconnaît à ce que la session désignée n'existe plus :
    -- l'action de la clé étrangère s'exécute après la suppression, qui est
    -- donc visible ici. Un client, lui, ne peut pas supprimer une session
    -- (et n'a de toute façon plus de droit UPDATE sur la colonne).
    if new.session_id is null
      and not exists (select 1 from auth.sessions as s where s.id = old.session_id) then
      return new;
    end if;
    raise exception 'la session d''un appareil ne peut pas être modifiée'
      using errcode = 'insufficient_privilege';
  end if;

  -- N7 : hors révocation de son propre appareil (traitée plus haut), une
  -- requête d'utilisateur (renommage, signal d'activité) exige un appareil
  -- vérifié. Défense en profondeur : la RLS ne laisse une session non
  -- vérifiée viser que la ligne de son propre appareil.
  if v_request_user_id is not null and not private.current_session_is_active_device() then
    raise exception 'opération non autorisée'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function private.devices_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.devices : heure du serveur pour created_at, last_seen_at et '
  'revoked_at ; à l''insertion, session obligatoire, égale à celle de la requête et appartenant au compte, '
  'appareil non vérifié, au plus 20 appareils actifs (liés à une session) et 10 nouveaux par 24 h (sous '
  'verrou du profil), ou, si la session est prouvée par email (private.session_has_recent_email_proof, '
  'ADR 0024), au plus 25 actifs sans limite des 24 h ; ensuite, session immuable (sauf ON DELETE SET '
  'NULL et révocation), propriétaire immuable, verified_at posé seulement par public.mark_device_verified '
  'puis immuable, révocation définitive ; révoquer son propre appareil est libre, révoquer un autre '
  'appareil exige un appareil vérifié et une authentification de premier facteur récente ; toute autre '
  'modification par un utilisateur exige un appareil vérifié.';

comment on table public.devices is
  'Appareils (navigateurs, applications) d''un compte. Chaque ligne est liée à vie à la session Supabase '
  'Auth qui l''a enregistrée : la session de la requête doit appartenir à un appareil actif ET vérifié '
  '(verified_at, preuve de possession des clés) pour lire ou écrire une donnée sensible '
  '(private.current_session_is_active_device). La révocation (revoked_at) '
  'supprime la session liée : déconnexion à distance. Une ligne révoquée est conservée pour l''historique '
  'et ne peut plus changer ; une ligne détachée (déconnexion) ne peut plus servir. Au plus 20 appareils '
  'actifs (liés à une session, non révoqués) et 10 nouveaux par 24 h glissantes par compte ; une session '
  'prouvée par email (otp ou magiclink de moins de 10 min) peut en ajouter jusqu''à 25 actifs, sans '
  'limite des 24 h (ADR 0024).';
