-- Confinement d'un incident de sécurité (docs/securite/incident.md, § 4.3).
--
-- ÉCRIT EN BASE. À exécuter bloc par bloc, en connaissance de cause, dans le
-- SQL Editor du projet Supabase ou avec psql (rôle postgres), après avoir noté
-- l'heure et la raison (compte rendu, § 7). Chaque bloc est une transaction :
-- vérifier le nombre de lignes affichées AVANT le `commit`, sinon `rollback`.
-- Variable : :'account_id' (UUID, auth.users.id), trouvée avec
-- incident-evaluation.sql. Dans le SQL Editor, remplacer :'account_id' par la
-- valeur entre apostrophes, et exécuter le bloc en entier.
--
-- Pourquoi des écritures directes dans le schéma `auth` : ce sont les tables
-- de Supabase Auth (GoTrue, open source), identiques en auto-hébergement ; le
-- tableau de bord fait la même chose (Authentication → Users). Aucune donnée
-- n'est effacée : seules des sessions sont fermées, ou un compte bloqué.

-- -----------------------------------------------------------------------------
-- A. Déconnecter tous les appareils d'un compte
--    Effet immédiat sur les données : la session supprimée détache l'appareil
--    (clé étrangère `devices_session_id_fkey`, ON DELETE SET NULL) et toute
--    lecture exige une session liée à un appareil actif
--    (private.current_session_is_active_device). Le jeton déjà émis expire en
--    15 minutes au plus et ne donne plus accès à rien.
-- -----------------------------------------------------------------------------
begin;

delete from auth.sessions
where user_id = :'account_id'::uuid;

-- Doit afficher 0 : plus aucune session pour ce compte.
select count(*) as remaining_sessions
from auth.sessions
where user_id = :'account_id'::uuid;

commit;

-- -----------------------------------------------------------------------------
-- B. Bloquer un compte (plus aucune connexion, ni renouvellement de jeton)
--    À combiner avec A : le blocage n'arrête pas les sessions déjà ouvertes.
-- -----------------------------------------------------------------------------
begin;

update auth.users
set banned_until = 'infinity'
where id = :'account_id'::uuid;

-- Doit afficher une ligne, banned_until = infinity.
select id, banned_until
from auth.users
where id = :'account_id'::uuid;

commit;

-- -----------------------------------------------------------------------------
-- C. Lever le blocage (après l'incident, à la demande vérifiée du titulaire)
-- -----------------------------------------------------------------------------
begin;

update auth.users
set banned_until = null
where id = :'account_id'::uuid;

select id, banned_until
from auth.users
where id = :'account_id'::uuid;

commit;

-- -----------------------------------------------------------------------------
-- D. Déconnecter TOUT LE MONDE (incident G1 sur l'authentification)
--    Commenté exprès : retirer les deux tirets de la ligne `delete` seulement
--    après décision. Tous les utilisateurs devront se reconnecter.
-- -----------------------------------------------------------------------------
begin;

-- delete from auth.sessions;

select count(*) as remaining_sessions from auth.sessions;

commit;
