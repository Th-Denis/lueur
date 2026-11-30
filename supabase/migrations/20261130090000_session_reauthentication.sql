-- =============================================================================
-- Migration 20261130090000_session_reauthentication
--
-- But (étape 3d) : réauthentification SANS nouvelle session pour révoquer un
-- AUTRE appareil (ADR 0008, « À faire en 3d »).
--
-- Situation d'avant : le trigger des appareils (private.devices_apply_rules)
-- exige, pour révoquer un autre appareil, une authentification de premier
-- facteur de moins de 10 minutes, lue dans le claim amr du JWT
-- (private.request_is_recently_authenticated). Le seul moyen de la
-- rafraîchir était de se reconnecter, donc d'ouvrir une NOUVELLE session :
-- nouvel appareil (une place consommée sur les 10 par 24 h), non vérifié,
-- à revérifier par la phrase de récupération. Coût disproportionné pour
-- « déconnecter mon ancien téléphone ».
--
-- Nouveau mécanisme :
--   a. l'action serveur (Next.js) fait ressaisir le mot de passe (et le code
--      TOTP si le compte a la MFA) et ouvre avec eux, auprès de GoTrue, une
--      session JETABLE (comptée sur les compteurs sign_in existants : hors de
--      cette migration) ;
--   b. elle appelle public.record_session_reauthentication(user_id,
--      session_id, proof_session_id), avec l'identité et la session tirées du
--      JWT VÉRIFIÉ de la session COURANTE (jamais du corps de la requête) et
--      l'identifiant de la session jetable. La base vérifie elle-même, dans
--      auth.mfa_amr_claims, que la session jetable porte un mot de passe (et
--      un TOTP en aal2 si MFA) de moins de 10 minutes, la supprime, puis
--      enregistre la preuve pour la session courante ;
--   c. pendant 10 minutes, private.request_is_recently_authenticated()
--      considère le premier facteur de CETTE session comme récent.
--
-- Ce que cette migration crée ou change :
--   1. private.session_reauthentications : une preuve (la dernière) par
--      session, supprimée avec la session ;
--   2. public.record_session_reauthentication(uuid, uuid, uuid) : seul point
--      d'écriture, service_role seulement ; consomme la session jetable ;
--   3. private.request_is_recently_authenticated() redéfinie : amr récent
--      (inchangé) OU preuve récente de la session de la requête ; la
--      condition aal2 si MFA vérifiée reste inchangée et s'applique dans les
--      deux cas.
--
-- Ce qui ne change pas : le trigger des appareils (appareil courant vérifié
-- exigé, message 42501 sans détail, révocation de son propre appareil
-- libre), la liste fermée des méthodes amr, les garde-fous de forme du claim.
--
-- Journal : aucun événement ajouté en base. L'action serveur journalise la
-- réauthentification : sign_in_succeeded si elle réussit, sign_in_failed si
-- elle échoue ; chaque révocation l'est par le trigger (device_revoked).
-- Aucune valeur d'enum ajoutée (elle ne pourrait pas être retirée par le
-- retour arrière).
--
-- Retour arrière : supabase/rollbacks/20261130090000_session_reauthentication.sql
-- Tests : supabase/tests/027_session_reauthentication.test.sql (pgTAP).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Preuves de réauthentification
-- -----------------------------------------------------------------------------

-- Une ligne par session (clé primaire session_id) : la table est bornée par
-- le nombre de sessions ouvertes, sans purge planifiée. Une nouvelle preuve
-- remplace la précédente (upsert) : seule la plus récente compte.
--
-- Pourquoi lier la preuve à la SESSION (et pas au compte) : une preuve
-- obtenue depuis l'appareil A ne doit pas permettre à une session B du même
-- compte (par exemple volée) de révoquer les autres appareils. Et la
-- fermeture de la session (déconnexion, révocation, suppression du compte)
-- rend la preuve caduque par cascade.
--
-- Pourquoi une table private sans aucun droit : aucun client n'a à lire ni à
-- écrire ces preuves, pas même service_role directement ; l'écriture passe par
-- public.record_session_reauthentication, la lecture par
-- private.request_is_recently_authenticated (dans le contexte du trigger
-- SECURITY DEFINER des appareils).
--
-- Dénormalisation assumée (documentée dans docs/DATA_MODEL.md) : user_id se
-- déduit de auth.sessions.user_id (session_id). Il est gardé pour que
-- private.request_is_recently_authenticated compare le compte (auth.uid())
-- sans rejoindre la table de GoTrue, et pour une cascade explicite depuis
-- auth.users. Cohérence : la ligne n'est écrite que par
-- public.record_session_reauthentication, qui vérifie que la session
-- appartient au compte ; une session ne change jamais de titulaire dans
-- GoTrue. Une clé étrangère composite vers auth.sessions (id, user_id)
-- exigerait une contrainte UNIQUE sur une table qui n'est pas à nous (même
-- choix que private.device_challenges).
--
-- Pas de created_at ni d'updated_at : la seule donnée est la date de la
-- dernière preuve (reauthenticated_at), réécrite à chaque preuve ; la date de
-- la première n'a aucun usage. Aucune colonne updated_at, donc pas de trigger
-- private.set_updated_at().
create table private.session_reauthentications (
  session_id uuid not null,
  user_id uuid not null,
  reauthenticated_at timestamptz not null,
  constraint session_reauthentications_pkey primary key (session_id),
  -- Session fermée (déconnexion, révocation de l'appareil, suppression par
  -- GoTrue) = preuve caduque.
  constraint session_reauthentications_session_id_fkey foreign key (session_id)
    references auth.sessions (id) on delete cascade,
  constraint session_reauthentications_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade
);

comment on table private.session_reauthentications is
  'Preuves de réauthentification sans nouvelle session (étape 3d) : le mot de passe (et le TOTP si MFA) a '
  'été ressaisi sur une session jetable, vérifiée en base puis supprimée, au profit de la session indiquée. '
  'Une ligne par session (la dernière preuve), '
  'supprimée avec la session ou le compte. Écrite seulement par public.record_session_reauthentication '
  '(service_role) ; lue par private.request_is_recently_authenticated : une preuve de moins de 10 minutes '
  'vaut authentification de premier facteur récente pour révoquer un autre appareil. Jamais exposée : '
  'aucun droit pour anon, authenticated ni service_role. Ni created_at ni updated_at : seule compte la '
  'date de la dernière preuve.';
comment on column private.session_reauthentications.session_id is
  'Session Supabase Auth réauthentifiée (auth.sessions.id), clé primaire (une preuve par session), '
  'ON DELETE CASCADE : une session fermée rend la preuve caduque. La preuve ne vaut que pour cette session.';
comment on column private.session_reauthentications.user_id is
  'Compte (auth.users.id), ON DELETE CASCADE. Dénormalisation assumée de auth.sessions.user_id '
  '(comparaison avec auth.uid() sans lire la table de GoTrue) ; cohérence vérifiée par '
  'public.record_session_reauthentication, seul point d''écriture.';
comment on column private.session_reauthentications.reauthenticated_at is
  'Date (UTC, heure du serveur) de la dernière réauthentification réussie de la session, réécrite à '
  'chaque preuve. Valable 10 minutes pour révoquer un autre appareil.';

alter table private.session_reauthentications enable row level security;
revoke all on table private.session_reauthentications from public, anon, authenticated, service_role;

-- Requêtes servies par la clé primaire (session_id) : la lecture de
-- private.request_is_recently_authenticated (`where session_id = …`),
-- l'upsert de public.record_session_reauthentication (`on conflict
-- (session_id)`) et la cascade depuis auth.sessions : aucun index de plus.
-- Index ci-dessous, requête servie : la cascade depuis auth.users (`delete …
-- where user_id = …` à la suppression d'un compte).
create index session_reauthentications_user_id_idx on private.session_reauthentications (user_id);

comment on index private.session_reauthentications_user_id_idx is
  'Clé étrangère user_id : suppression en cascade à la suppression du compte.';

-- -----------------------------------------------------------------------------
-- 2. Enveloppe de l'action serveur
-- -----------------------------------------------------------------------------

-- Enregistre la preuve de réauthentification de la session COURANTE
-- (p_session_id) à partir d'une preuve vérifiée EN BASE : la session jetable
-- p_proof_session_id, que l'action serveur vient d'ouvrir auprès de GoTrue
-- avec le mot de passe ressaisi (et le code TOTP si le compte a la MFA). La
-- base ne croit pas l'appelant sur parole : elle relit dans
-- auth.mfa_amr_claims ce que GoTrue a lui-même enregistré pour cette session.
--
-- Pourquoi une preuve vérifiée en base (option b, retenue le 2026-11-30) :
-- avec une simple déclaration de l'action serveur, une personne qui détenait
-- une session aal2 volée ET le mot de passe pouvait révoquer les autres
-- appareils sans code TOTP (l'aal2 ancien de la session volée suffisait). En
-- exigeant que la session de preuve porte elle-même un mot de passe et, si
-- MFA, un TOTP récents (et soit en aal2), la règle redevient aussi stricte
-- qu'une reconnexion complète, sans son coût (nouvel appareil, vérification
-- par la phrase).
--
-- Conditions, toutes vérifiées en base :
--   - session courante p_session_id : existe, appartient à p_user_id, n'a pas
--     dépassé not_after (limite connue N4 : not_after ne reflète que les
--     sessions SSO en GoTrue v2.198) ;
--   - session de preuve p_proof_session_id :
--       . DISTINCTE de p_session_id (la session courante ne se prouve pas
--         elle-même ; son amr est déjà lu par la voie a de
--         private.request_is_recently_authenticated) ;
--       . existe et appartient à p_user_id ;
--       . a été créée il y a MOINS DE 2 MINUTES (auth.sessions.created_at,
--         et pas dans le futur). Défense en profondeur (relecture de
--         sécurité 3d, N3) : la session jetable vient d'être ouverte par
--         l'action serveur ; une session plus ancienne sans appareil est une
--         session légitime (connexion en cours avant l'enregistrement de son
--         appareil, amorçage d'inscription) qui ne doit jamais être supprimée
--         par erreur. Pourquoi 2 minutes : l'action serveur enchaîne
--         connexion, éventuel code TOTP déjà saisi, puis cet appel en quelques
--         secondes ; la marge couvre la latence sans élargir la fenêtre ;
--       . n'est liée à AUCUN appareil (public.devices.session_id, tous
--         comptes, révoqués compris) : une session jetable n'enregistre jamais
--         d'appareil, et une session d'appareil n'est donc jamais consommée ;
--       . a dans auth.mfa_amr_claims une ligne `password` de moins de
--         10 minutes. Colonne lue : updated_at. GoTrue (v2.198) insère la ligne
--         à la première authentification par la méthode et, à chaque
--         authentification suivante sur la même session, met à jour
--         updated_at (ligne unique par session et méthode) ; created_at ne
--         bouge plus. updated_at est donc la date de la DERNIÈRE
--         authentification, comme dans public.reset_abandoned_signup (contrat
--         vérifié par 000_schema_guards) ;
--       . si le compte a un facteur MFA vérifié : AUSSI une ligne `totp` de
--         moins de 10 minutes ET auth.sessions.aal = 'aal2' (GoTrue pose aal2
--         sur la session à la vérification du code ; contrat vérifié par
--         000_schema_guards).
--   Une date postdatée (updated_at > now()) n'est pas retenue.
--
-- La session de preuve ne doit jamais survivre. Dès qu'elle est reconnue
-- comme une session jetable du compte (même compte, sans appareil, distincte
-- de la session courante, créée il y a moins de 2 minutes), elle est
-- SUPPRIMÉE (refresh tokens et claims amr
-- en cascade), que la preuve soit acceptée ou non. Si elle appartient à un
-- autre compte, est liée à un appareil, est la session courante, ou a été
-- créée il y a 2 minutes ou plus (ou dans le futur, ou sans date), la
-- fonction n'y touche pas : un appel erroné ne doit déconnecter personne.
--
-- Pourquoi un résultat booléen plutôt qu'une erreur P0002 : une exception
-- annulerait toute la transaction de l'appel RPC, Y COMPRIS la suppression de
-- la session de preuve, qui doit disparaître aussi en cas de refus. La
-- fonction renvoie donc false pour TOUT refus (un seul signal, sans
-- distinguer le cas, comme public.consume_device_challenge) et true si la
-- preuve est enregistrée. 22023 reste levée pour un argument NULL (erreur de
-- programmation : rien n'est touché).
--
-- Pas d'appareil exigé pour p_session_id : le trigger des appareils exige
-- déjà, à la révocation, que la session courante soit liée à un appareil
-- actif et VÉRIFIÉ (private.current_session_is_active_device).
--
-- Verrou : la ligne de la session de preuve est verrouillée (FOR UPDATE)
-- avant les contrôles. Deux appels concurrents avec la même preuve sont
-- sérialisés : le second ne la trouve plus et renvoie false (une preuve ne
-- sert qu'une fois).
--
-- Pourquoi SECURITY DEFINER : lire et supprimer dans auth.sessions, lire
-- auth.mfa_amr_claims, auth.mfa_factors et public.devices hors RLS, écrire la
-- table des preuves ; service_role n'a aucun de ces droits.
-- Erreurs : 22023 « paramètres invalides » (argument NULL) ; aucune autre :
-- false pour tout refus.
create function public.record_session_reauthentication(
  p_user_id uuid,
  p_session_id uuid,
  p_proof_session_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_proof_user_id uuid;
  v_proof_aal text;
  v_proof_created_at timestamptz;
  v_proof_is_valid boolean;
  v_row_count bigint;
begin
  if p_user_id is null or p_session_id is null or p_proof_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- La session courante ne sert jamais de preuve, et n'est jamais supprimée.
  if p_proof_session_id = p_session_id then
    return false;
  end if;

  -- Session de preuve, verrouillée : une seule consommation, même en
  -- parallèle.
  select s.user_id, s.aal::text, s.created_at
  into v_proof_user_id, v_proof_aal, v_proof_created_at
  from auth.sessions as s
  where s.id = p_proof_session_id
  for update;

  -- Inconnue, d'un autre compte, liée à un appareil, ou pas tout juste
  -- créée (N3 : 2 minutes au plus, pas dans le futur ; created_at NULL :
  -- refus) : refus, sans y toucher.
  if v_proof_user_id is null
    or v_proof_user_id <> p_user_id
    or v_proof_created_at is null
    or v_proof_created_at <= now() - interval '2 minutes'
    or v_proof_created_at > now()
    or exists (select 1 from public.devices as d where d.session_id = p_proof_session_id) then
    return false;
  end if;

  -- Preuve : mot de passe de moins de 10 minutes et, si MFA vérifiée, code
  -- TOTP de moins de 10 minutes sur une session aal2.
  v_proof_is_valid :=
    exists (
      select 1 from auth.mfa_amr_claims as c
      where c.session_id = p_proof_session_id
        and c.authentication_method = 'password'
        and c.updated_at between now() - interval '10 minutes' and now()
    )
    and (
      not exists (
        select 1 from auth.mfa_factors as f
        where f.user_id = p_user_id and f.status = 'verified'
      )
      or (
        coalesce(v_proof_aal, '') = 'aal2'
        and exists (
          select 1 from auth.mfa_amr_claims as c
          where c.session_id = p_proof_session_id
            and c.authentication_method = 'totp'
            and c.updated_at between now() - interval '10 minutes' and now()
        )
      )
    );

  -- La session jetable ne survit jamais, preuve acceptée ou non (refresh
  -- tokens et claims amr supprimés en cascade, clés étrangères de GoTrue).
  delete from auth.sessions as s where s.id = p_proof_session_id;

  if not v_proof_is_valid then
    return false;
  end if;

  -- Preuve enregistrée pour la session courante, si c'est une session ouverte
  -- du compte. Contrôle et écriture en une instruction ; la condition sur
  -- user_id de la mise à jour est une défense en profondeur (une session ne
  -- change jamais de titulaire).
  begin
    insert into private.session_reauthentications (session_id, user_id, reauthenticated_at)
    select s.id, s.user_id, now()
    from auth.sessions as s
    where s.id = p_session_id
      and s.user_id = p_user_id
      and (s.not_after is null or s.not_after > now())
    on conflict on constraint session_reauthentications_pkey do update
      set reauthenticated_at = excluded.reauthenticated_at
      where private.session_reauthentications.user_id = excluded.user_id;
    -- Lu dans le bloc, juste après l'instruction : 0 ligne = session
    -- courante inconnue, d'un autre compte ou échue.
    get diagnostics v_row_count = row_count;
  exception
    -- Session courante supprimée entre la lecture et la vérification de la
    -- clé étrangère (déconnexion simultanée) : même refus. Seul ce bloc est
    -- annulé ; la suppression de la session de preuve est conservée.
    when foreign_key_violation then
      return false;
  end;

  return v_row_count > 0;
end;
$$;

comment on function public.record_session_reauthentication(uuid, uuid, uuid) is
  'Enregistre (ou rajeunit) la preuve de réauthentification de la session courante p_session_id du compte '
  'p_user_id (action serveur, service_role seulement, RPC PostgREST), à partir de la session jetable '
  'p_proof_session_id ouverte avec le mot de passe ressaisi : distincte de la session courante, du même '
  'compte, liée à aucun appareil, créée il y a moins de 2 minutes (pas dans le futur), avec dans '
  'auth.mfa_amr_claims un password de moins de 10 minutes et, si le compte a un facteur MFA vérifié, un '
  'totp de moins de 10 minutes sur une session aal2. La session de preuve est toujours supprimée dès '
  'qu''elle est reconnue comme session jetable du compte, preuve acceptée ou non ; elle n''est pas touchée '
  'si elle est d''un autre compte, liée à un appareil, égale à la session courante, ou créée il y a 2 '
  'minutes ou plus (ou dans le futur). Renvoie true si la preuve est enregistrée (heure du serveur), false pour tout refus (sans '
  'distinguer le cas) ; 22023 « paramètres invalides » pour un argument NULL. Pendant 10 minutes, '
  'private.request_is_recently_authenticated considère le premier facteur de p_session_id comme récent.';

revoke all on function public.record_session_reauthentication(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.record_session_reauthentication(uuid, uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 3. Authentification récente : amr OU preuve de la session
-- -----------------------------------------------------------------------------

-- Authentification forte et récente de la requête, exigée pour révoquer un
-- AUTRE appareil que celui de la session courante (une session volée ne doit
-- pas pouvoir déconnecter les appareils légitimes de la victime) :
--   - toujours : un PREMIER FACTEUR de moins de 10 minutes, prouvé de l'une
--     des deux façons suivantes :
--       a. le plus récent `timestamp` du claim `amr` parmi une liste fermée de
--          méthodes (en secondes Unix) ; sans amr exploitable, cette voie
--          échoue. Pourquoi une liste fermée : une session volée peut enrôler
--          son propre facteur TOTP en aal1 et obtenir ainsi une entrée amr
--          « totp » toute fraîche ; seule une méthode qui prouve la
--          connaissance du mot de passe ou la possession de l'email (ou d'un
--          compte d'identité) compte. Méthodes émises par GoTrue v2.198
--          (relevées dans le binaire local) :
--            retenues : password, otp, magiclink, oauth, sso/saml ;
--            exclues  : totp, mfa/phone, mfa/webauthn (second facteur),
--                       recovery, invite, email/signup, email_change,
--                       token_refresh, anonymous, web3,
--                       oauth_provider/authorization_code, et toute méthode
--                       inconnue ;
--       b. (migration 20261130090000, étape 3d) une preuve de
--          réauthentification de moins de 10 minutes pour la session DE LA
--          REQUÊTE (claim session_id, private.request_session_id()) et le
--          compte de la requête (auth.uid()), enregistrée par
--          public.record_session_reauthentication à partir d'une session
--          jetable vérifiée en base (mot de passe récent ; TOTP récent et
--          aal2 si MFA vérifiée). Une preuve d'une autre session du même compte ne
--          compte pas. Une preuve datée dans le futur (impossible par la
--          fonction d'écriture, qui date avec now()) ne compte pas non plus :
--          elle vaudrait sinon preuve permanente ;
--   - en plus, si le compte a un facteur MFA vérifié : la session doit être en
--     aal2 (code TOTP saisi), dans les deux cas a et b. Pourquoi les deux
--     (décision de Thibaut du 2026-11-29) : une session aal2 ancienne, volée,
--     ne doit pas suffire.
-- Structure des claims vérifiée sur le GoTrue local (v2.198.0) :
--   "aal": "aal1" | "aal2", "amr": [{"method": "password", "timestamp": 1795924461}].
-- Hypothèse confirmée par les tests e2e de 3b-1 : GoTrue recalcule amr à
-- chaque renouvellement à partir de auth.mfa_amr_claims, si bien qu'un jeton
-- renouvelé ne rajeunit pas l'authentification.
-- Pourquoi SECURITY INVOKER (inchangé) : elle n'est appelée que depuis le
-- trigger SECURITY DEFINER des appareils ; elle s'exécute donc avec les droits
-- du propriétaire de ce trigger (postgres), qui lit auth.mfa_factors et
-- private.session_reauthentications (propriétaire de la table : la RLS, sans
-- FORCE, ne s'applique pas à lui ; aucune politique n'est nécessaire). Appelée
-- directement par un rôle de l'API, elle échouerait faute d'EXECUTE (aucun
-- n'est accordé), et faute de droit sur la table.
create or replace function private.request_is_recently_authenticated()
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    (
      -- a. Claim amr : premier facteur de moins de 10 minutes.
      coalesce(
        (
          select pg_catalog.max(pg_catalog.to_timestamp((e ->> 'timestamp')::double precision))
          from pg_catalog.jsonb_array_elements(
            case
              when pg_catalog.jsonb_typeof((select auth.jwt()) -> 'amr') = 'array' then (select auth.jwt()) -> 'amr'
              else '[]'::jsonb
            end
          ) as e
          -- Seules les méthodes de premier facteur de la liste fermée, et les
          -- horodatages numériques plausibles (0 à l'an 5138) : toute autre
          -- forme est ignorée au lieu de lever une erreur.
          where pg_catalog.jsonb_typeof(e -> 'method') = 'string'
            and e ->> 'method' in ('password', 'otp', 'magiclink', 'oauth', 'sso/saml')
            and pg_catalog.jsonb_typeof(e -> 'timestamp') = 'number'
            and (e ->> 'timestamp')::numeric between 0 and 100000000000
        ) >= now() - interval '10 minutes',
        false
      )
      -- b. Preuve de réauthentification de moins de 10 minutes, pour la
      -- session et le compte de la requête. Session ou compte absents du JWT
      -- (NULL) : aucune ligne ne correspond.
      or exists (
        select 1
        from private.session_reauthentications as r
        where r.session_id = private.request_session_id()
          and r.user_id = (select auth.uid())
          and r.reauthenticated_at between now() - interval '10 minutes' and now()
      )
    )
    -- Et aal2 si le compte a un facteur MFA vérifié (dans les deux cas).
    and (
      not exists (
        select 1 from auth.mfa_factors as f
        where f.user_id = (select auth.uid()) and f.status = 'verified'
      )
      or coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
    );
$$;

comment on function private.request_is_recently_authenticated() is
  'Vrai si la requête porte une authentification de premier facteur récente (moins de 10 minutes) : claim '
  'amr (méthodes password, otp, magiclink, oauth ou sso/saml seulement) OU preuve de réauthentification '
  'de la session de la requête (private.session_reauthentications, public.record_session_reauthentication) ; '
  'et, si le compte a un facteur MFA vérifié (auth.mfa_factors), forte (aal2) dans les deux cas. Interne : '
  'appelée par le trigger des appareils pour révoquer un autre appareil (aucun EXECUTE).';

-- CREATE OR REPLACE conserve les droits (aucun EXECUTE) ; rappel explicite,
-- sans effet, pour qu'une relecture n'ait pas à le déduire.
revoke all on function private.request_is_recently_authenticated() from public, anon, authenticated;
