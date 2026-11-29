-- =============================================================================
-- Retour arrière de la migration 20261129135755_auth_server_wrappers
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse.
-- Vérifié en CI par `pnpm db:check-rollbacks` : après ce script, la structure
-- doit être identique à celle d'avant la migration.
--
-- Aucune donnée supprimée : la migration ne crée que des fonctions. Les
-- actions serveur qui les appellent cessent de fonctionner (erreur PostgREST
-- « fonction introuvable »).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces
-- fonctions, le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 3. Enveloppe du journal de sécurité
drop function public.record_auth_event(text, uuid, uuid, bytea) restrict;

-- 2. Enveloppes des compteurs de tentatives
drop function public.clear_auth_attempts(text, text, bytea) restrict;
drop function public.consume_auth_attempt(text, text, bytea) restrict;
drop function public.record_auth_attempt(text, text, bytea) restrict;
drop function public.auth_attempt_retry_after(text, text, bytea) restrict;

-- 1. Listes fermées
drop function private.server_audit_action_is_allowed(text) restrict;
drop function private.server_auth_attempt_is_allowed(text, text, boolean) restrict;
