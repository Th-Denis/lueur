-- =============================================================================
-- Retour arrière de la migration 20261206090000_recovery_email_proof
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261205090000).
--
-- Rétablit, à l'identique (corps et commentaires) :
--   - private.devices_apply_rules et le commentaire de public.devices
--     (définition d'origine, migration 20261128214349) : 20 appareils actifs
--     et 10 nouveaux par 24 h pour toutes les sessions ;
--   - public.reset_abandoned_signup (version 20261129214500) : la reprise
--     est de nouveau refusée tant que la fenêtre d'amorçage est ouverte ;
-- puis supprime private.session_has_recent_email_proof, qui n'est plus
-- appelée (RESTRICT : échoue si autre chose en dépend encore).
-- Les droits ne changent pas (CREATE OR REPLACE).
--
-- À n'exécuter qu'avec un serveur web qui n'annonce plus la reprise pendant
-- l'heure d'amorçage (ADR 0024) : sinon le titulaire verrait un refus
-- générique pendant la première heure.
-- =============================================================================

create or replace function private.devices_apply_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request_user_id uuid := (select auth.uid());
  v_request_session_id uuid := private.request_session_id();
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

    -- Plafond des appareils actifs : non révoqués ET liés à une session.
    -- Pourquoi exclure les appareils détachés : leur session est immuable,
    -- ils ne peuvent plus jamais servir. Les compter bloquerait l'utilisateur
    -- après 20 déconnexions : sans appareil actif, la RLS l'empêcherait aussi
    -- de révoquer les anciens (interblocage). La limite de 10 nouveaux
    -- appareils par 24 h borne, elle, le renouvellement.
    if (
      select count(*) from public.devices as d
      where d.user_id = new.user_id and d.revoked_at is null and d.session_id is not null
    ) >= 20 then
      raise exception 'nombre maximal d''appareils actifs atteint'
        using errcode = 'check_violation';
    end if;

    -- N4 : au plus 10 nouveaux appareils par 24 h glissantes, révoqués
    -- compris. Pourquoi : sans cette limite, révoquer puis recréer en boucle
    -- contournerait le plafond de 20 et remplirait le journal.
    if (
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
  'verrou du profil) ; ensuite, session immuable (sauf ON DELETE SET NULL et révocation), propriétaire '
  'immuable, verified_at posé seulement par public.mark_device_verified puis immuable, révocation '
  'définitive ; révoquer son propre appareil est libre, révoquer un autre appareil exige un appareil '
  'vérifié et une authentification de premier facteur récente ; toute autre modification par un '
  'utilisateur exige un appareil vérifié.';

comment on table public.devices is
  'Appareils (navigateurs, applications) d''un compte. Chaque ligne est liée à vie à la session Supabase '
  'Auth qui l''a enregistrée : la session de la requête doit appartenir à un appareil actif ET vérifié '
  '(verified_at, preuve de possession des clés) pour lire ou écrire une donnée sensible '
  '(private.current_session_is_active_device). La révocation (revoked_at) '
  'supprime la session liée : déconnexion à distance. Une ligne révoquée est conservée pour l''historique '
  'et ne peut plus changer ; une ligne détachée (déconnexion) ne peut plus servir. Au plus 20 appareils '
  'actifs (liés à une session, non révoqués) et 10 nouveaux par 24 h glissantes par compte.';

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

drop function private.session_has_recent_email_proof(uuid, uuid) restrict;
