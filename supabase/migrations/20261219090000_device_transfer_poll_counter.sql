-- =============================================================================
-- Migration 20261219090000_device_transfer_poll_counter
--
-- But (ADR 0047, PR B : interface de l'ajout d'un appareil par QR code) :
-- LIMITER PAR IP les interrogations (public.poll_device_transfer), les
-- dépôts (public.seal_device_transfer, un par transfert) et les annulations
-- (public.cancel_device_transfer) d'un transfert entre appareils, appelés par
-- les actions serveur Next.js (règle 13 du CLAUDE.md ; condition
-- posée par la relecture de sécurité de la PR B).
--
-- Pourquoi un compteur DÉDIÉ plutôt que device_transfer : le nouvel appareil
-- interroge le transfert toutes les 2 s pendant au plus 5 minutes, soit
-- environ 150 appels par transfert ; le compteur device_transfer (30 par
-- heure et par IP, ouvertures et jonctions) serait épuisé dès le premier
-- transfert, et le relever affaiblirait la limite des ouvertures, qui créent
-- des lignes et consomment le budget du compte.
--
-- Contenu :
--   1. valeur device_transfer_poll de private.auth_attempt_action ;
--   2. règles de private.auth_attempt_policy (redéfinie en entier, version de
--      la migration 20261218090000 plus deux lignes) :
--        - par IP : 600 appels par fenêtre d'1 h, verrou de 15 minutes doublé
--          à chaque récidive, plafonné à 1 h. Pourquoi 600 : quatre transferts
--          complets dans l'heure (environ 150 interrogations chacun) depuis la
--          même IP, ou un foyer qui équipe plusieurs appareils derrière une
--          même box ; au-delà, c'est un client qui martèle. Pourquoi un verrou
--          court plafonné à 1 h et non 24 h : interroger ne crée rien et ne lit
--          que l'état d'un transfert de son propre compte (jamais
--          l'enveloppe) ; un budget journalier priverait seulement
--          l'utilisateur de son ajout d'appareil. Mêmes valeurs que item_view
--          (ADR 0038), pour la même raison ;
--        - par compte : déclarée aux mêmes valeurs pour l'invariant du test
--          007 (une règle pour chaque couple), mais hors liste fermée et
--          consommée par aucune fonction de la base : jamais atteinte. Le
--          volume par compte est déjà borné par device_transfer (10 ouvertures
--          ou jonctions par heure, chacune vivant 5 minutes) ;
--   3. couple ('device_transfer_poll', 'ip') dans la liste fermée des
--      enveloppes (private.server_auth_attempt_is_allowed, redéfinie en
--      entier, version de la migration 20261218090000 plus cette ligne), en
--      lecture et comptage seulement, JAMAIS en effacement : un succès ne
--      rouvre pas la limite par IP ;
--   4. commentaires mis à jour : type, liste fermée, poll_device_transfer et
--      cancel_device_transfer.
--
-- Nouvelle valeur d'enum : elle n'est utilisée que dans
-- private.auth_attempt_policy (créée sans analyse du corps, comme dans les
-- migrations 20261214090000 et 20261218090000) et dans des listes en texte :
-- une valeur ajoutée ne peut pas servir dans la transaction qui l'ajoute.
-- Postgres ne sait pas la retirer : le retour arrière reconstruit le type à
-- l'identique (20 valeurs) et REFUSE de s'exécuter s'il existe un compteur
-- device_transfer_poll.
--
-- Aucune table, aucune politique RLS, aucun droit modifié.
--
-- Retour arrière : supabase/rollbacks/20261219090000_device_transfer_poll_counter.sql
-- Tests : supabase/tests/022_auth_server_wrappers.test.sql (listes fermées) et
-- supabase/tests/053_device_transfers.test.sql (règle et liste fermée de
-- device_transfer_poll) ; 007 vérifie qu'une règle existe pour chaque couple.
-- ADR : docs/adr/0047-ajout-appareil-par-qr-code.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Valeur d'enum
-- -----------------------------------------------------------------------------

alter type private.auth_attempt_action add value 'device_transfer_poll';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil (par '
  'phrase, par passkey ou par transfert depuis un autre appareil, key_backup_delivery), '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP), contact_invitation_email '
  '(RETIRÉE depuis 8b-1, ADR 0023 : plus consommée, l''email d''invitation est réservé par '
  'public.claim_due_invitation_emails ; valeur et règles gardées, une valeur d''enum ne se retire pas), '
  'acceptation, refus et retrait d''un contact, et enregistrement de la vérification de ses clés '
  '(contact_change, par IP), items créés ou remplacés (item_upload, par compte, tenu en base), écritures des '
  'calendriers et des items (calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, '
  'par compte, tenu en base par public.authorize_item_delivery, et par IP, compté par la route web), réglages '
  'des notifications, enregistrement et suppression d''un abonnement web push compris (notification_settings, '
  'par IP, compté par l''action serveur), fichiers chiffrés déposés (media_upload, par compte, compté par la '
  'route de dépôt avant l''écriture), alertes de sécurité envoyées par email (security_email, par compte et '
  'par type d''alerte, compté par le serveur avant l''envoi), enregistrements et retraits d''une sauvegarde par '
  'passkey (passkey_backup_change, par compte, tenu en base, et par IP, compté par l''action serveur), '
  'marquage des cases vues (item_view, par compte, compté par l''action serveur avant '
  'public.mark_items_seen ; ADR 0038), ouvertures et jonctions d''un transfert entre appareils par QR code '
  '(device_transfer, par compte, tenu en base par public.start_device_transfer et '
  'public.join_device_transfer, et par IP, compté par l''action serveur ; ADR 0047), interrogations et '
  'annulations d''un transfert entre appareils (device_transfer_poll, par IP seulement, compté par l''action '
  'serveur avant public.poll_device_transfer et public.cancel_device_transfer ; ADR 0047).';

-- private.auth_attempt_subject : commentaire inchangé (device_transfer_poll
-- n'est compté que par IP).

-- -----------------------------------------------------------------------------
-- 2. Règles de limitation (redéfinition complète, version de la migration
--    20261218090000 plus les deux lignes device_transfer_poll)
-- -----------------------------------------------------------------------------

set local check_function_bodies = off;

create or replace function private.auth_attempt_policy(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  out max_attempts integer,
  out window_length interval,
  out base_lockout interval,
  out max_lockout interval
)
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
  from (
    values
      ('sign_in'::private.auth_attempt_action, 'identifier'::private.auth_attempt_subject,
        5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('sign_in', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('mfa_verify', 'identifier', 5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('mfa_verify', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('sign_up', 'identifier', 3, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('sign_up', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('password_reset', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('password_reset', 'ip', 10, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('pseudo_change', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('pseudo_change', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('device_verification', 'identifier', 10, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('device_verification', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('contact_invitation', 'identifier', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation', 'ip', 50, interval '24 hours', interval '24 hours', interval '24 hours'),
      -- Retirée (8b-1, ADR 0023, D2) : plus consommée, gardée pour
      -- l'invariant du test 007 et le retour arrière.
      ('contact_invitation_email', 'identifier', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation_email', 'ip', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_change', 'identifier', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('contact_change', 'ip', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_upload', 'identifier', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_upload', 'ip', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('calendar_change', 'identifier', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_download', 'identifier', 2000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_download', 'ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('notification_settings', 'identifier', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('notification_settings', 'ip', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('media_upload', 'identifier', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('media_upload', 'ip', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'ip', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('passkey_backup_change', 'identifier', 10, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('passkey_backup_change', 'ip', 30, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_view', 'identifier', 600, interval '1 hour', interval '15 minutes', interval '1 hour'),
      ('item_view', 'ip', 600, interval '1 hour', interval '15 minutes', interval '1 hour'),
      ('device_transfer', 'identifier', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('device_transfer', 'ip', 30, interval '1 hour', interval '1 hour', interval '24 hours'),
      -- Règle par compte déclarée aux mêmes valeurs (invariant du test 007),
      -- hors liste fermée et jamais consommée en base : jamais atteinte.
      ('device_transfer_poll', 'identifier', 600, interval '1 hour', interval '15 minutes', interval '1 hour'),
      ('device_transfer_poll', 'ip', 600, interval '1 hour', interval '15 minutes', interval '1 hour')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- -----------------------------------------------------------------------------
-- 3. Liste fermée des enveloppes : ('device_transfer_poll', 'ip') en lecture
--    et comptage, jamais en effacement. Version de la migration
--    20261218090000, plus cette ligne.
-- -----------------------------------------------------------------------------

create or replace function private.server_auth_attempt_is_allowed(
  p_action text,
  p_subject_kind text,
  p_for_clear boolean
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from (
      values
        -- Lecture et comptage (p_for_clear = false).
        ('sign_in', 'identifier', false),
        ('sign_in', 'ip', false),
        ('sign_up', 'identifier', false),
        ('sign_up', 'ip', false),
        ('password_reset', 'identifier', false),
        ('password_reset', 'ip', false),
        ('magic_link', 'identifier', false),
        ('magic_link', 'ip', false),
        ('mfa_verify', 'identifier', false),
        ('mfa_verify', 'ip', false),
        ('device_verification', 'identifier', false),
        ('device_verification', 'ip', false),
        -- Compteur par compte tenu en base (set_pseudo, deliver_key_backup,
        -- send_contact_invitation) : seule l'IP est confiée à l'action serveur.
        ('pseudo_change', 'ip', false),
        ('key_backup_delivery', 'ip', false),
        ('contact_invitation', 'ip', false),
        -- Acceptation, refus et retrait d'un contact (4b) : par IP seulement.
        ('contact_change', 'ip', false),
        -- Écritures des calendriers et des items (5b) : par IP seulement ;
        -- item_upload (par compte) est tenu en base.
        ('calendar_change', 'ip', false),
        -- Téléchargements (étape 6) : par IP seulement ; item_download par
        -- compte est tenu en base (public.authorize_item_delivery).
        ('item_download', 'ip', false),
        -- Réglages des notifications (7b-1) : par IP seulement.
        ('notification_settings', 'ip', false),
        -- Fichiers déposés (8a) : par compte seulement, compté par la route
        -- de dépôt (aucune fonction de la base ne fait le dépôt).
        ('media_upload', 'identifier', false),
        -- Alertes de sécurité (8b-1) : par compte et par type d'alerte
        -- seulement, compté par le serveur avant l'envoi.
        ('security_email', 'identifier', false),
        -- Sauvegardes par passkey (ADR 0032) : par IP seulement ; le compteur
        -- par compte est tenu en base (register et remove_passkey_backup).
        ('passkey_backup_change', 'ip', false),
        -- Cases vues (ADR 0038) : par compte seulement, compté par l'action
        -- serveur avant public.mark_items_seen.
        ('item_view', 'identifier', false),
        -- Transferts entre appareils (ADR 0047) : par IP seulement ; le
        -- compteur par compte est tenu en base (start et join_device_transfer).
        ('device_transfer', 'ip', false),
        -- Interrogations et annulations d'un transfert (ADR 0047, PR B) : par
        -- IP seulement, compté par l'action serveur avant poll_device_transfer
        -- et cancel_device_transfer ; aucun compteur par compte.
        ('device_transfer_poll', 'ip', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email, passkey_backup_change, item_view,
        -- device_transfer ni device_transfer_poll.
        ('sign_in', 'identifier', true),
        ('mfa_verify', 'identifier', true),
        ('password_reset', 'identifier', true),
        ('magic_link', 'identifier', true),
        ('device_verification', 'identifier', true)
    ) as l (action, subject_kind, for_clear)
    where l.action = p_action
      and l.subject_kind = p_subject_kind
      and l.for_clear = p_for_clear
  );
$$;

comment on function private.server_auth_attempt_is_allowed(text, text, boolean) is
  'Liste fermée des compteurs accessibles aux enveloppes public.*auth_attempt* (actions serveur) : '
  'vrai si le couple (opération, nature du sujet) est permis pour la lecture et le comptage '
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change, item_download, '
  'notification_settings, passkey_backup_change, device_transfer et device_transfer_poll par IP seulement ; '
  'media_upload, security_email et item_view par compte seulement) ou pour l''effacement (p_for_clear = true ; '
  'device_verification par compte compris ; jamais media_upload, security_email, passkey_backup_change, '
  'item_view, device_transfer ni device_transfer_poll). Jamais contact_invitation_email (retirée) ni '
  'item_upload. Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 4. Commentaires des fonctions désormais limitées par IP (corps inchangés)
-- -----------------------------------------------------------------------------

comment on function public.poll_device_transfer(uuid, uuid, uuid) is
  'État du transfert p_transfer_id du compte p_user_id pour l''appareil cible ou source lié à la session '
  'p_session_id (action serveur, service_role seulement, RPC PostgREST ; ADR 0047) : renvoie (source_public_key, '
  'NULL avant la jonction ; sealed ; delivered ; expires_at), jamais l''enveloppe. Erreurs : 22023 argument NULL ; '
  'P0002 « appareil introuvable » (session sans appareil vivant du compte, vérifié ou non) ; P0002 « transfert '
  'introuvable » (inconnu, d''un autre compte, expiré, ou appelant ni cible ni source). Lecture seule, sans '
  'compteur en base ni journal ; limitée par IP par l''action serveur avant l''appel (compteur '
  'device_transfer_poll : 600 par heure, migration 20261219090000).';

comment on function public.cancel_device_transfer(uuid, uuid, uuid) is
  'Annule (supprime) le transfert p_transfer_id du compte p_user_id depuis son appareil cible ou source lié à la '
  'session p_session_id (action serveur, service_role seulement, RPC PostgREST ; ADR 0047) : renvoie vrai si le '
  'transfert a été supprimé, faux s''il est inconnu, d''un autre compte, expiré, déjà relevé ou étranger à '
  'l''appelant (même réponse). Erreurs : 22023 argument NULL ; P0002 « appareil introuvable » (session sans '
  'appareil vivant du compte, vérifié ou non). Sans compteur en base ni journal ; limitée par IP par l''action '
  'serveur avant l''appel (compteur device_transfer_poll, commun avec les interrogations, migration '
  '20261219090000).';
