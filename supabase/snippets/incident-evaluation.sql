-- Évaluation d'un incident de sécurité (docs/securite/incident.md, § 5).
--
-- LECTURE SEULE : aucune requête n'écrit. À exécuter dans le SQL Editor du
-- projet Supabase, ou avec psql (rôle postgres), en remplaçant les variables :
--   :'account_id' identifiant du compte (UUID, auth.users.id) ;
--   :'ip_hash'    empreinte d'IP en hexadécimal (64 caractères), lue dans le
--                 journal par une requête précédente ;
--   :'since'      début de la période, en UTC (ex. '2026-12-07 00:00:00+00').
-- Avec psql (les trois variables, toujours) :
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -v account_id=... -v ip_hash=... \n--     -v since='...' -f ce_fichier
-- Dans le SQL Editor, remplacer chaque :'variable' par sa valeur entre
-- apostrophes.
--
-- Pourquoi aucune requête ne renvoie d'email ni d'IP : le journal de sécurité
-- n'en contient pas (identifiants et empreintes seulement, règle 5), et un
-- compte rendu d'incident ne doit pas en contenir non plus. Pour retrouver
-- l'email d'un compte, passer par le tableau de bord (Authentication → Users),
-- jamais par une copie dans un ticket.
--
-- Les empreintes d'IP sont des BLAKE2b à clé (LUEUR_SERVER_SECRET) :
-- comparables entre elles tant que ce secret n'a pas changé, impossibles à
-- inverser sans lui.

-- -----------------------------------------------------------------------------
-- 1. Vue d'ensemble : événements de sécurité par heure et par action (48 h)
-- -----------------------------------------------------------------------------
select
  date_trunc('hour', created_at) as hour_utc,
  action,
  count(*) as events
from audit.audit_log
where created_at >= now() - interval '48 hours'
group by 1, 2
order by 1 desc, 3 desc;

-- -----------------------------------------------------------------------------
-- 2. Échecs de connexion : empreintes d'IP les plus actives depuis :'since'
-- -----------------------------------------------------------------------------
select
  encode(ip_hash, 'hex') as ip_hash,
  count(*) filter (where action = 'sign_in_failed') as failed,
  count(*) filter (where action = 'sign_in_throttled') as throttled,
  count(*) filter (where action = 'sign_in_succeeded') as succeeded,
  min(created_at) as first_seen,
  max(created_at) as last_seen
from audit.audit_log
where created_at >= :'since'::timestamptz
  and action in ('sign_in_failed', 'sign_in_throttled', 'sign_in_succeeded')
  and ip_hash is not null
group by ip_hash
order by failed desc
limit 20;

-- -----------------------------------------------------------------------------
-- 3. Comptes vus depuis une empreinte d'IP (connexions réussies comprises) :
--    une IP d'essai de mots de passe qui finit par réussir désigne les comptes
--    à déconnecter (incident-confinement.sql).
-- -----------------------------------------------------------------------------
select
  actor_id,
  action,
  count(*) as events,
  min(created_at) as first_seen,
  max(created_at) as last_seen
from audit.audit_log
where ip_hash = decode(:'ip_hash', 'hex')
  and created_at >= :'since'::timestamptz
group by actor_id, action
order by last_seen desc;

-- -----------------------------------------------------------------------------
-- 4. Chronologie d'un compte depuis :'since' (ce qu'il a fait, ou ce qu'on a
--    fait avec lui) : mot de passe, email, MFA, appareils, sauvegarde des clés.
-- -----------------------------------------------------------------------------
select
  created_at,
  action,
  target_id,
  encode(ip_hash, 'hex') as ip_hash
from audit.audit_log
where (actor_id = :'account_id'::uuid or target_id = :'account_id'::uuid)
  and created_at >= :'since'::timestamptz
order by created_at;

-- -----------------------------------------------------------------------------
-- 5. Appareils d'un compte : vérifiés, révoqués, encore liés à une session
-- -----------------------------------------------------------------------------
select
  d.id as device_id,
  d.created_at,
  d.verified_at,
  d.revoked_at,
  d.session_id is not null as has_session,
  s.updated_at as session_last_refresh
from public.devices as d
left join auth.sessions as s on s.id = d.session_id
where d.user_id = :'account_id'::uuid
order by d.created_at;

-- -----------------------------------------------------------------------------
-- 6. Événements sensibles sur tous les comptes depuis :'since' : remises et
--    enregistrements de la sauvegarde des clés, nouveau jeu de clés, appareils
--    ajoutés, vérifiés ou évincés, passkeys, MFA ajoutée ou retirée,
--    changements d'email ou de mot de passe, inscriptions recommencées. Une
--    remise de clés à l'initiative d'un tiers = « clés exposées » (§ 2.1).
-- -----------------------------------------------------------------------------
select
  created_at,
  action,
  actor_id,
  target_id
from audit.audit_log
where created_at >= :'since'::timestamptz
  and action in (
    'key_backup_delivered',
    'key_backup_stored',
    'user_keys_published',
    'passkey_backup_delivered',
    'passkey_backup_registered',
    'passkey_backup_removed',
    'device_registered',
    'device_verified',
    'device_revoked',
    'mfa_factor_enrolled',
    'mfa_factor_removed',
    'mfa_recovery_code_used',
    'email_change_requested',
    'password_changed',
    'password_reset_requested',
    'signup_reset'
  )
order by created_at;

-- -----------------------------------------------------------------------------
-- 7. Compteurs verrouillés en ce moment, par opération (nombres seulement)
-- -----------------------------------------------------------------------------
select
  action,
  subject_kind,
  count(*) as locked,
  max(lockout_count) as max_lockouts
from private.auth_attempts
where locked_until > now()
group by action, subject_kind
order by locked desc;

-- -----------------------------------------------------------------------------
-- 8. Refus de livraison par tranche de 5 minutes (24 h ; depuis l'étape 8c-1,
--    ADR 0040) : refus avant la date, autre compte, item inconnu, sans
--    distinction ni compte.
-- -----------------------------------------------------------------------------
select bucket_start, signal, signal_count
from private.security_signal_counts
where bucket_start >= now() - interval '24 hours'
order by bucket_start desc;

-- -----------------------------------------------------------------------------
-- 9. Signaux de la dernière heure, comme les voit l'alerte (ADR 0040)
-- -----------------------------------------------------------------------------
select * from public.read_security_signals();
