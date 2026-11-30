-- =============================================================================
-- Retour arrière de la migration 20261130090000_session_reauthentication
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse.
-- Vérifié en CI par `pnpm db:check-rollbacks` : après ce script, la structure
-- doit être identique à celle d'avant la migration.
--
-- 3. private.request_is_recently_authenticated() reprend sa définition
--    d'origine (migration 20261128214349 : corps et commentaire recopiés tels
--    quels, l'export pg_dump doit être identique) : seul le claim amr compte.
--    CREATE OR REPLACE conserve l'OID et les droits (aucun EXECUTE).
-- 2. public.record_session_reauthentication(uuid, uuid, uuid) supprimée.
-- 1. private.session_reauthentications supprimée.
--
-- DONNÉES SUPPRIMÉES : les preuves de réauthentification en cours (utiles 10
-- minutes au plus). Aucune perte durable : l'utilisateur ressaisit son mot de
-- passe, ou se reconnecte (comportement d'avant 3d). À n'exécuter qu'avec un
-- code serveur qui n'appelle plus public.record_session_reauthentication.
--
-- Ordre : la fonction redéfinie d'abord, pour qu'elle ne nomme plus la table
-- (une fonction SQL ne crée pas de dépendance suivie par Postgres, mais un
-- appel entre la suppression de la table et la redéfinition échouerait).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 3. Définition d'origine (migration 20261128214349).
-- Authentification forte et récente de la requête, exigée pour révoquer un
-- AUTRE appareil que celui de la session courante (une session volée ne doit
-- pas pouvoir déconnecter les appareils légitimes de la victime) :
--   - toujours : la dernière authentification de PREMIER FACTEUR (plus récent
--     `timestamp` du claim `amr` parmi une liste fermée de méthodes, en
--     secondes Unix) doit dater de moins de 10 minutes ; sans amr exploitable,
--     refus. Pourquoi une liste fermée : une session volée peut enrôler son
--     propre facteur TOTP en aal1 et obtenir ainsi une entrée amr « totp »
--     toute fraîche ; seule une méthode qui prouve la connaissance du mot de
--     passe ou la possession de l'email (ou d'un compte d'identité) compte.
--     Méthodes émises par GoTrue v2.198 (relevées dans le binaire local) :
--       retenues : password, otp, magiclink, oauth, sso/saml ;
--       exclues  : totp, mfa/phone, mfa/webauthn (second facteur), recovery,
--                  invite, email/signup, email_change, token_refresh,
--                  anonymous, web3, oauth_provider/authorization_code, et
--                  toute méthode inconnue ;
--   - en plus, si le compte a un facteur MFA vérifié : la session doit être en
--     aal2 (code TOTP saisi). Pourquoi les deux (décision de Thibaut du
--     2026-11-29) : une session aal2 ancienne, volée, ne doit pas suffire.
-- Structure des claims vérifiée sur le GoTrue local (v2.198.0) :
--   "aal": "aal1" | "aal2", "amr": [{"method": "password", "timestamp": 1795924461}].
-- Hypothèse À CONFIRMER par un test e2e en 3b (seule la structure a été
-- vérifiée) : GoTrue recalcule amr à chaque renouvellement à partir de
-- auth.mfa_amr_claims (date de la dernière authentification par méthode), si
-- bien qu'un jeton renouvelé ne rajeunit pas l'authentification.
-- Pourquoi SECURITY INVOKER : elle n'est appelée que depuis le trigger
-- SECURITY DEFINER des appareils, qui a déjà les droits sur auth.mfa_factors ;
-- aucun EXECUTE n'est accordé.
create or replace function private.request_is_recently_authenticated()
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    -- Authentification de moins de 10 minutes, dans tous les cas.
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
    -- Et aal2 si le compte a un facteur MFA vérifié.
    and (
      not exists (
        select 1 from auth.mfa_factors as f
        where f.user_id = (select auth.uid()) and f.status = 'verified'
      )
      or coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
    );
$$;

comment on function private.request_is_recently_authenticated() is
  'Vrai si la requête porte une authentification de premier facteur récente (moins de 10 minutes, claim '
  'amr, méthodes password, otp, magiclink, oauth ou sso/saml seulement) et, si le compte a un facteur '
  'MFA vérifié (auth.mfa_factors), forte (aal2). Interne : appelée par le trigger des appareils pour '
  'révoquer un autre appareil (aucun EXECUTE).';

-- 2. Enveloppe de l'action serveur.
drop function public.record_session_reauthentication(uuid, uuid, uuid) restrict;

-- 1. Table des preuves (son index et ses contraintes avec elle).
drop table private.session_reauthentications restrict;
