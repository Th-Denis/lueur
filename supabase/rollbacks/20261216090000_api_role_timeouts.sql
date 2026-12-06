-- =============================================================================
-- Retour arrière de la migration 20261216090000_api_role_timeouts (ADR 0039,
-- D2)
--
-- Rétablit l'état CONNU d'avant la migration : les valeurs que l'image
-- Supabase pose elle-même (anon 3s, authenticated 8s, constatées dans
-- pg_db_role_setting en local et documentées comme défauts du cloud).
--
-- Pourquoi pas `ALTER ROLE ... RESET statement_timeout` : avant la migration,
-- ces réglages existaient déjà (posés par l'image). Un RESET les supprimerait
-- et laisserait les rôles d'API SANS délai, état qui n'a jamais existé et
-- qui diverge de celui de l'image : le retour arrière affaiblirait la base au
-- lieu de la restaurer. Réécrire les valeurs de l'image est donc le vrai
-- retour à l'état précédent (en pratique sans effet sur une base Supabase).
--
-- Note : `pnpm db:check-rollbacks` compare `pg_dump --schema-only`, qui
-- n'exporte pas les réglages des rôles (objets globaux) ; ce retour arrière
-- est vérifié par lecture et par 051_api_role_timeouts (valeurs attendues).
-- =============================================================================

alter role anon set statement_timeout = '3s';
alter role authenticated set statement_timeout = '8s';

notify pgrst, 'reload config';
