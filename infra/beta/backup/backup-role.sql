-- Compte de base réservé aux sauvegardes (ADR 0055), à créer à la main dans
-- chaque projet Supabase. SANS mot de passe : le donner ensuite dans psql par
-- « \password lueur_backup », qui n'en envoie qu'une empreinte.
--
-- Lecture seule, par l'absence de tout droit d'écriture ; le réglage read_only ne
-- protège que d'une erreur, le compte peut le changer. BYPASSRLS : une sauvegarde
-- doit voir toutes les lignes, sinon elle serait incomplète SANS erreur. Ce compte
-- lit donc toute la base, y compris `auth`, que la clé service_role n'atteint pas
-- par l'API. Il ne peut pas déchiffrer le coffre (`vault`).
create role lueur_backup with login bypassrls connection limit 3;
grant pg_read_all_data to lueur_backup;
alter role lueur_backup set default_transaction_read_only = on;
alter role lueur_backup set statement_timeout = 0;
