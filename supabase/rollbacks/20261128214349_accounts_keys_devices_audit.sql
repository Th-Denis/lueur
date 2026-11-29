-- =============================================================================
-- Retour arrière de la migration 20261128214349_accounts_keys_devices_audit
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse.
-- Vérifié en CI par `pnpm db:check-rollbacks` : après ce script, la structure
-- doit être identique à celle d'avant la migration.
--
-- ATTENTION : supprime les profils, clés publiques, sauvegardes chiffrées,
-- appareils, compteurs de tentatives, réservations de pseudos et le journal de
-- sécurité. Hors base locale, faire une sauvegarde avant (les clés et
-- sauvegardes perdues rendent les photos déjà envoyées indéchiffrables).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ceux-ci, le
-- retour arrière échoue au lieu de supprimer des données en silence. Les
-- triggers, politiques, index et droits disparaissent avec leur table.
-- =============================================================================

-- 8. Remise de la sauvegarde, inscription abandonnée
drop function public.reset_abandoned_signup(uuid, uuid) restrict;
drop function public.deliver_key_backup(uuid, uuid) restrict;

-- 7. Pseudo
drop function private.purge_released_pseudos() restrict;
drop function public.set_pseudo(uuid, text, uuid) restrict;
-- Le trigger release_pseudo est sur public.profiles, qui existe encore.
drop trigger release_pseudo on public.profiles;
drop function private.profiles_release_pseudo() restrict;
drop function private.lock_pseudos(text[]) restrict;
drop table private.released_pseudos restrict;
drop function private.pseudo_freeze_duration() restrict;

-- 6. Tentatives d'authentification
drop function private.purge_auth_attempts() restrict;
drop function private.clear_auth_attempts(private.auth_attempt_action, private.auth_attempt_subject, bytea) restrict;
drop function private.record_auth_attempt(private.auth_attempt_action, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_retry_after(private.auth_attempt_action, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_is_forgotten(timestamptz, timestamptz) restrict;
drop function private.auth_attempt_policy(private.auth_attempt_action, private.auth_attempt_subject) restrict;
drop table private.auth_attempts restrict;
drop type private.auth_attempt_subject restrict;
drop type private.auth_attempt_action restrict;

-- 5. Clés publiques et sauvegarde chiffrée
drop table public.user_key_backups restrict;
drop table public.user_keys restrict;
drop function private.current_session_may_bootstrap_keys(integer) restrict;
drop function private.user_keys_prevent_changes() restrict;
drop function private.user_keys_set_publisher() restrict;

-- 4. Appareils et session de la requête
-- La politique profiles_update_own est créée en section 4 (elle appelle
-- private.current_session_is_active_device) : retirée ici, avant la fonction.
drop policy profiles_update_own on public.profiles;
drop function public.mark_device_verified(uuid, uuid) restrict;
drop table public.devices restrict;
drop function private.devices_revoke_session() restrict;
drop function private.devices_apply_rules() restrict;
drop function private.request_is_recently_authenticated() restrict;
drop function private.request_device_id() restrict;
drop function private.current_session_is_active_device() restrict;
drop function private.request_session_id() restrict;

-- 3. Profils et fuseau horaire
drop table public.profiles restrict;
drop function private.profiles_apply_timezone_rules() restrict;
drop function private.effective_timezone(text, text, timestamptz) restrict;

-- 2. Journal de sécurité
drop function private.audit_inserted_row() restrict;
drop function private.purge_audit_log() restrict;
drop function private.record_audit_event(audit.audit_action, uuid, uuid, bytea) restrict;
drop table audit.audit_log restrict;
drop function private.audit_log_set_created_at() restrict;
drop function private.audit_log_prevent_changes() restrict;
drop function private.audit_retention() restrict;
drop type audit.audit_action restrict;

-- 1. Types partagés
drop domain public.argon2id_kdf_params restrict;
drop domain public.pseudo restrict;
drop domain public.iana_timezone restrict;
drop function private.is_iana_timezone(text) restrict;
drop type public.device_platform restrict;
drop type public.account_type restrict;
