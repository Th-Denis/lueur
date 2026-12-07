-- Confinement d'un incident de sécurité (docs/securite/incident.md, § 4.3).
--
-- ÉCRIT EN BASE. NE JAMAIS EXÉCUTER CE FICHIER EN ENTIER : sélectionner UN
-- bloc (SQL Editor : sélection puis Run ; psql : copier le bloc), après avoir
-- noté l'heure et la raison (compte rendu, § 7).
--
-- Chaque bloc se vérifie lui-même : s'il ne touche pas exactement ce qu'il
-- doit, il lève une exception et rien n'est écrit (pas besoin de relire un
-- résultat avant un `commit`). Les blocs C (levée du blocage) et D (tout le
-- monde) sont en commentaire : une exécution du fichier entier par erreur ne
-- peut ni débloquer un compte ni déconnecter tout le monde.
--
-- Avec psql, activer l'arrêt à la première erreur : `\set ON_ERROR_STOP on`.
--
-- Variable : :'account_id' (UUID, auth.users.id), trouvée avec
-- incident-evaluation.sql. Dans le SQL Editor, remplacer :'account_id' par la
-- valeur entre apostrophes.
--
-- Pourquoi des écritures directes dans le schéma `auth` : ce sont les tables
-- de Supabase Auth (GoTrue, open source), identiques en auto-hébergement ; le
-- tableau de bord fait la même chose (Authentication → Users). Aucune donnée
-- n'est effacée : seules des sessions sont fermées, ou un compte bloqué.
--
-- Pourquoi `set_config` puis `current_setting` : un bloc DO ne voit pas les
-- variables de psql ; la valeur passe par un réglage local à la transaction.

-- -----------------------------------------------------------------------------
-- A. Déconnecter tous les appareils d'un compte
--    Effet immédiat sur les données sensibles : la session supprimée détache
--    l'appareil (clé étrangère `devices_session_id_fkey`, ON DELETE SET NULL)
--    et toute lecture sensible exige une session liée à un appareil actif
--    (private.current_session_is_active_device). Le jeton déjà émis reste
--    valable 15 minutes au plus, pour son seul profil et ses clés publiques.
-- -----------------------------------------------------------------------------
begin;
select set_config('lueur.incident_account', :'account_id', true);

do $$
declare
  v_account uuid := current_setting('lueur.incident_account')::uuid;
begin
  if not exists (select 1 from auth.users where id = v_account) then
    raise exception 'compte inconnu : rien n''est fait';
  end if;
  delete from auth.sessions where user_id = v_account;
  if exists (select 1 from auth.sessions where user_id = v_account) then
    raise exception 'des sessions subsistent : rien n''est fait';
  end if;
end;
$$;

commit;

-- -----------------------------------------------------------------------------
-- B. Bloquer un compte (plus aucune connexion, ni renouvellement de jeton)
--    À combiner avec A : le blocage n'arrête pas les sessions déjà ouvertes.
--    Date finie (100 ans), comme le « Ban user » du tableau de bord : une
--    valeur infinie n'a pas été éprouvée avec Supabase Auth.
-- -----------------------------------------------------------------------------
begin;
select set_config('lueur.incident_account', :'account_id', true);

do $$
declare
  v_rows integer;
begin
  update auth.users
  set banned_until = now() + interval '100 years'
  where id = current_setting('lueur.incident_account')::uuid;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'blocage : % ligne(s) au lieu d''une, rien n''est fait', v_rows;
  end if;
end;
$$;

commit;

-- -----------------------------------------------------------------------------
-- C. Lever le blocage (après l'incident, à la demande vérifiée du titulaire)
--    En commentaire exprès : retirer les `--` du bloc seulement pour l'exécuter.
-- -----------------------------------------------------------------------------
-- begin;
-- select set_config('lueur.incident_account', :'account_id', true);
--
-- do $$
-- declare
--   v_rows integer;
-- begin
--   update auth.users
--   set banned_until = null
--   where id = current_setting('lueur.incident_account')::uuid;
--   get diagnostics v_rows = row_count;
--   if v_rows <> 1 then
--     raise exception 'levée : % ligne(s) au lieu d''une, rien n''est fait', v_rows;
--   end if;
-- end;
-- $$;
--
-- commit;

-- -----------------------------------------------------------------------------
-- D. Déconnecter TOUT LE MONDE (incident G1 sur l'authentification)
--    En commentaire exprès. Chacun se reconnecte avec un nouvel appareil, non
--    vérifié. N'arrête pas des jetons forgés avec un secret JWT volé : seule
--    la rotation du secret le fait (incident.md, § 4.4).
-- -----------------------------------------------------------------------------
-- begin;
-- delete from auth.sessions;
-- commit;
