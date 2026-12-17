-- =============================================================================
-- Migration 20261218090000_device_transfers
--
-- But (ADR 0047, PR A de 2 : base et RLS) : AJOUT D'UN NOUVEL APPAREIL PAR
-- QR CODE depuis un appareil déjà vérifié du même compte (façon Signal). Le
-- serveur ne fait que RELAYER des données chiffrées de bout en bout entre
-- deux appareils ; il ne voit jamais les clés privées ni de quoi les
-- déchiffrer.
--
-- Protocole (les fonctions de la section 4, dans l'ordre d'usage) :
--   1. le NOUVEL appareil (« cible » : session liée à un appareil du compte
--      NON vérifié, non révoqué) tire une paire éphémère X25519 (crypto_kx)
--      et ouvre un transfert (public.start_device_transfer) avec sa clé
--      publique éphémère ; le serveur renvoie (transfer_id, expires_at =
--      now() + 5 minutes) et supprime les transferts précédents de cet
--      appareil. Le QR code affiché contient transfer_id et la clé publique ;
--   2. l'ANCIEN appareil (« source » : session liée à un appareil VÉRIFIÉ du
--      même compte) scanne le QR code et rejoint le transfert
--      (public.join_device_transfer) avec la clé publique lue dans le QR code
--      (égale à celle enregistrée, sinon « introuvable ») et sa propre clé
--      publique éphémère ; une seule jonction ; il reçoit de quoi afficher
--      l'appareil cible (nom, plateforme, date d'ajout) ;
--   3. les deux écrans affichent un code de confirmation à 6 chiffres
--      calculé côté client à partir du secret de session crypto_kx et de
--      la transcription (ADR 0047, D2), jamais des seules clés publiques ; la cible
--      interroge le transfert (public.poll_device_transfer) pour obtenir la
--      clé publique source et savoir si l'enveloppe est déposée ;
--   4. après confirmation par l'utilisateur sur la source, la source dépose l'enveloppe
--      chiffrée (public.seal_device_transfer) : 169 octets exactement
--      (version 0x01, nonce 24, chiffré 128 + étiquette 16), pour le jeu de
--      clés ACTIF du compte, qu'elle désigne et que la base vérifie ;
--   5. après confirmation des codes par l'utilisateur SUR LA CIBLE (c'est
--      elle que le code protège, ADR 0047 D2 ; en cas de désaccord elle
--      annule sans relever), la cible relève l'enveloppe
--      (public.deliver_device_transfer) : remise
--      comptée dans le budget COMMUN des remises de sauvegarde
--      (key_backup_delivery, 5 par 24 h et par compte, avec
--      deliver_key_backup et deliver_passkey_backup), journalisée
--      (device_transfer_delivered, cible : l'appareil cible), puis
--      l'enveloppe est EFFACÉE de la ligne (usage unique) ;
--   6. annulation par la cible ou la source (public.cancel_device_transfer) :
--      la ligne est supprimée ;
--   7. purge des transferts expirés ou délivrés par la maintenance horaire
--      (private.purge_device_transfers, appelée par
--      public.run_maintenance_purges, qui gagne la colonne device_transfers).
--      Un transfert expiré n'est jamais lisible ni modifiable, même avant la
--      purge : chaque fonction filtre sur expires_at > now().
--
-- Contenu :
--   1. valeurs d'enum : device_transfer_delivered de audit.audit_action ;
--      device_transfer de private.auth_attempt_action (ouvertures et
--      jonctions : 10 par heure et par compte, tenu en base ; 30 par heure et
--      par IP, compté par l'action serveur), ses règles et son couple par IP
--      dans la liste fermée des enveloppes ;
--   2. clé candidate public.devices (user_id, id), cible des clés étrangères
--      composites ;
--   3. table public.device_transfers ; RLS activée, AUCUN droit pour les
--      rôles de l'API ;
--   4. six fonctions SECURITY DEFINER réservées à service_role (actions
--      serveur Next.js de la PR B : p_user_id et p_session_id tirés du JWT
--      vérifié, ADR 0008, N3) ;
--   5. purge et public.run_maintenance_purges ;
--   6. commentaires mis à jour des objets existants qui citent leurs
--      appelants ou le budget commun des remises.
--
-- Pourquoi la base ne vérifie rien de cryptographique : les clés publiques
-- éphémères et l'enveloppe sont opaques pour le serveur (règle 1 du
-- CLAUDE.md). La base impose QUI écrit (appareil cible non vérifié, source
-- vérifiée du même compte, résolus à partir de la session), QUOI (tailles
-- exactes), COMBIEN (compteurs), QUAND (5 minutes, une seule jonction, un
-- seul dépôt, une seule relève) ; packages/crypto fait le reste (règle 2).
-- Une enveloppe forgée par une source malveillante ne vaut que pour son
-- propre compte, et une source vérifiée détient déjà les clés privées.
--
-- Pourquoi l'égalité de la clé publique cible à la jonction : elle prouve
-- que la source a LU le QR code (transfer_id seul ne suffit pas) ; un
-- transfert d'un autre compte, inconnu, expiré, déjà rejoint ou dont la clé
-- ne correspond pas renvoie la MÊME erreur (P0002 « transfert introuvable ») :
-- aucune énumération. La protection contre un intermédiaire (serveur
-- compris) qui substituerait sa propre clé est le code de confirmation à
-- 6 chiffres comparé par l'utilisateur (ADR 0047), pas la base.
--
-- Pourquoi des fonctions service_role (et non des politiques RLS pour
-- authenticated) : même modèle que deliver_key_backup et
-- deliver_passkey_backup : l'action serveur valide (Zod), compte par IP,
-- envoie l'email d'alerte sans contenu après une remise, et la base
-- revérifie les appareils à partir de la session.
--
-- Nouvelles valeurs d'enum : Postgres ne sait pas les retirer ; le retour
-- arrière reconstruit les deux types à l'identique (38 et 19 valeurs) et
-- REFUSE de s'exécuter si le journal contient un événement
-- device_transfer_delivered ou s'il existe un compteur device_transfer. Les
-- valeurs ajoutées ne sont utilisées que dans private.auth_attempt_policy
-- (créée sans analyse du corps, comme en 5b, 6, 7b-1, 8a, 8b-1, ADR 0032 et
-- ADR 0038) et dans des corps plpgsql (résolus à l'exécution) : une valeur
-- ajoutée ne peut pas servir dans la transaction qui l'ajoute.
--
-- Codes d'erreur (messages neutres, sans écho des valeurs) :
--   22023 « paramètres invalides » : argument NULL, clé publique qui n'a pas
--         32 octets, clé source égale à la clé cible, enveloppe hors format ;
--   P0002 « appareil introuvable » : session inconnue, d'un autre compte,
--         échue, ou liée à un appareil révoqué ou détaché (fonctions de la
--         cible et annulation, appareil vérifié ou non) ;
--   42501 « opération non autorisée » : ouverture depuis un appareil déjà
--         vérifié ; jonction ou dépôt depuis une session sans appareil
--         vérifié du compte ;
--   P0002 « transfert introuvable » : transfert inconnu, d'un autre compte,
--         expiré, ou dans un état qui n'admet pas l'opération (déjà rejoint,
--         pas rejoint par cet appareil, déjà déposé, pas encore déposé, déjà
--         relevé), ou mauvaise clé cible à la jonction ;
--   40001 « jeu de clés périmé » : dépôt pour un jeu qui n'est pas le jeu
--         actif ; relève alors que le jeu enregistré a été remplacé (non
--         comptée) ;
--   23514 « trop de transferts d'appareil » : compteur device_transfer du
--         compte verrouillé (ouverture, jonction) ;
--   23514 « trop de remises de sauvegarde » : compteur key_backup_delivery du
--         compte verrouillé (relève), avant même la recherche du transfert.
--
-- Retour arrière : supabase/rollbacks/20261218090000_device_transfers.sql
-- Tests : supabase/tests/053_device_transfers.test.sql (pgTAP) ; 022 (listes
-- fermées des compteurs) et 052 (type de retour de run_maintenance_purges)
-- mis à jour ; 007 vérifie qu'une règle existe pour chaque couple.
-- ADR : docs/adr/0047-ajout-appareil-par-qr-code.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Valeurs d'enum, règles de limitation, liste fermée
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'device_transfer_delivered';

comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event. '
  'contact_invitation_sent : invitation créée (public.send_contact_invitation, cible : l''invitation). '
  'contact_invitation_accepted : invitation acceptée par l''invité, ou par une invitation réciproque par pseudo (cible : '
  'l''invitation). contact_invitation_declined : invitation refusée (cible : l''invitation). contact_removed : '
  'contact retiré par l''un des deux comptes (cible : l''autre compte). contact_verified : vérification signée '
  'des clés d''un contact enregistrée ou remplacée (public.set_contact_verification, cible : le contact). Les '
  'événements contact_* sont écrits par la base seulement, sans pseudo, email, clé ni signature. '
  'calendar_created, calendar_title_changed, calendar_deleted (cible : le calendrier), calendar_recipient_added, '
  'calendar_recipient_removed (cible : le destinataire), item_created, item_replaced, item_deleted (cible : '
  'l''item) : étape 5b, écrits par les fonctions des calendriers seulement, sans titre, date ni contenu. '
  'item_first_delivered (auteur : le destinataire, cible : l''item) : étape 6, première livraison d''un item à un '
  'autre compte que l''expéditeur, qui le gèle définitivement ; écrit une fois par item par '
  'public.authorize_item_delivery seulement. '
  'passkey_backup_registered (cible : la sauvegarde par passkey), passkey_backup_removed (cible : la sauvegarde '
  'par passkey retirée), passkey_backup_delivered (cible : l''appareil qui la reçoit) : ADR 0032, écrits par '
  'public.register_passkey_backup, public.remove_passkey_backup et public.deliver_passkey_backup seulement '
  '(refusés par public.record_auth_event), sans identifiant de passkey ni enveloppe. '
  'device_transfer_delivered (auteur : le compte, cible : l''appareil qui reçoit les clés) : ADR 0047, enveloppe '
  'd''un transfert entre appareils par QR code relevée, écrit par public.deliver_device_transfer seulement '
  '(refusé par public.record_auth_event), sans clé publique ni enveloppe.';

alter type private.auth_attempt_action add value 'device_transfer';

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
  'public.join_device_transfer, et par IP, compté par l''action serveur ; ADR 0047).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements, les fichiers déposés, les sauvegardes par passkey, le '
  'marquage des cases vues et les transferts entre appareils, ou couple compte et type d''alerte pour les '
  'alertes de sécurité) ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées,
-- version de la migration 20261214090000) :
--   - device_transfer, par compte : 10 ouvertures ou jonctions par fenêtre
--     d'1 h, puis verrou d'1 h doublé à chaque récidive, plafonné à 24 h (la
--     10e est permise et déclenche le verrou : private.consume_account_attempt).
--     Pourquoi 10 : un ajout d'appareil réussi coûte 2 (une ouverture, une
--     jonction) ; un QR code expiré ou mal scanné en coûte 2 de plus. Cinq
--     essais complets dans l'heure couvrent un usage légitime maladroit ;
--     au-delà, c'est une session (volée ou boguée) qui martèle. Pourquoi
--     doubler jusqu'à 24 h plutôt qu'un budget journalier d'emblée : une
--     personne qui s'y reprend à plusieurs fois ne doit pas être bloquée une
--     journée ; une récidive, si ;
--   - device_transfer, par IP : 30 par heure, même verrou, compté par l'action
--     serveur avant chaque ouverture et chaque jonction (une IP partagée par
--     un foyer qui équipe plusieurs appareils tient dans la limite).
-- Pourquoi en base pour le compte : la règle vaut quel que soit le client de
-- la fonction, comme passkey_backup_change.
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
      ('device_transfer', 'ip', 30, interval '1 hour', interval '1 hour', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('device_transfer', 'ip') en lecture et
-- comptage (l'action serveur, avant chaque ouverture et chaque jonction),
-- jamais en effacement. Le compteur par compte est tenu en base
-- (start_device_transfer et join_device_transfer) et n'y figure pas : une
-- action serveur ne peut ni l'effacer ni le gonfler. Version de la migration
-- 20261214090000, plus cette ligne.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email, passkey_backup_change, item_view ni
        -- device_transfer.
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
  'notification_settings, passkey_backup_change et device_transfer par IP seulement ; media_upload, '
  'security_email et item_view par compte seulement) ou pour l''effacement (p_for_clear = true ; '
  'device_verification par compte compris ; jamais media_upload, security_email, passkey_backup_change, '
  'item_view ni device_transfer). Jamais contact_invitation_email (retirée) ni item_upload. Faux pour toute '
  'valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Clé candidate de public.devices pour les clés étrangères composites
-- -----------------------------------------------------------------------------

-- (user_id, id) est unique puisque id l'est : la contrainte n'ajoute aucune
-- règle, elle est exigée par Postgres comme cible des clés étrangères
-- composites device_transfers_user_id_target_device_id_fkey et
-- device_transfers_user_id_source_device_id_fkey (« cet appareil appartient
-- à ce compte »), comme user_keys_user_id_id_key en 4c. user_id d'un appareil
-- ne change jamais : la contrainte ne sera pas mise à l'épreuve par une
-- modification. Coût : un index de plus sur une petite table (au plus
-- 20 appareils actifs par compte).
alter table public.devices
  add constraint devices_user_id_id_key unique (user_id, id);

comment on constraint devices_user_id_id_key on public.devices is
  'Clé candidate (user_id, id), redondante avec la clé primaire : cible des clés étrangères composites de '
  'public.device_transfers, qui imposent que les appareils cible et source appartiennent au compte du '
  'transfert (ADR 0047).';

-- -----------------------------------------------------------------------------
-- 3. Table : public.device_transfers
-- -----------------------------------------------------------------------------

-- Une ligne = « l'appareil target_device_id du compte user_id attend, pendant
-- 5 minutes, de recevoir les clés privées du compte depuis un appareil
-- vérifié ». Cycle de vie (états imposés par les CHECK ci-dessous) :
--   ouvert   : source_* et joined_at NULL ;
--   rejoint  : source_device_id, source_public_key, joined_at posés ;
--   déposé   : envelope, user_key_id, sealed_at posés ;
--   relevé   : delivered_at posé, envelope remise à NULL (usage unique) ;
--   expiré   : expires_at <= now(), quel que soit l'état : plus rien n'est
--              lisible ni modifiable, la purge horaire supprime la ligne.
-- Annulation : suppression de la ligne (voir public.cancel_device_transfer).
--
-- Dénormalisation assumée de user_id (déductible de target_device_id par
-- public.devices) : les clés étrangères COMPOSITES (user_id,
-- target_device_id), (user_id, source_device_id) et (user_id, user_key_id)
-- imposent EN BASE que l'appareil cible, l'appareil source et le jeu de clés
-- appartiennent au même compte, ce qu'aucune clé étrangère simple ne
-- garantirait ; et chaque fonction cherche le transfert par (id, user_id),
-- ce qui confine toute recherche au compte de la session.
--
-- Suppression : ON DELETE CASCADE depuis public.devices (appareil cible ou
-- source supprimé : le transfert n'a plus de sens) et depuis
-- public.user_keys (jeu de clés supprimé : l'enveloppe ne vaut plus rien) ;
-- la suppression du compte passe par profiles → devices et profiles →
-- user_keys. Pas de clé étrangère directe vers public.profiles : les
-- composites l'impliquent (devices.user_id → profiles), comme
-- user_key_passkey_backups. La révocation d'un appareil ne supprime pas sa
-- ligne de public.devices (historique) : un transfert dont la cible est
-- révoquée ne peut plus être relevé (session supprimée) et expire seul ; la
-- jonction et le dépôt vérifient en plus que la cible n'est pas révoquée.
--
-- Aucun droit pour les rôles de l'API : lecture et écriture par les
-- fonctions de la section 4 seulement.
create table public.device_transfers (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  target_device_id uuid not null,
  target_public_key bytea not null,
  source_device_id uuid,
  source_public_key bytea,
  joined_at timestamptz,
  user_key_id uuid,
  envelope bytea,
  sealed_at timestamptz,
  delivered_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint device_transfers_pkey primary key (id),
  constraint device_transfers_user_id_target_device_id_fkey foreign key (user_id, target_device_id)
    references public.devices (user_id, id) on delete cascade,
  constraint device_transfers_user_id_source_device_id_fkey foreign key (user_id, source_device_id)
    references public.devices (user_id, id) on delete cascade,
  constraint device_transfers_user_id_user_key_id_fkey foreign key (user_id, user_key_id)
    references public.user_keys (user_id, id) on delete cascade,
  -- Au plus un transfert par appareil cible : l'ouverture supprime les
  -- précédents (y compris relevés) avant d'insérer.
  constraint device_transfers_target_device_id_key unique (target_device_id),
  -- Clés publiques X25519 (crypto_kx_PUBLICKEYBYTES = 32).
  constraint device_transfers_target_public_key_check check (octet_length(target_public_key) = 32),
  constraint device_transfers_source_public_key_check check (
    source_public_key is null
    or (octet_length(source_public_key) = 32 and source_public_key <> target_public_key)
  ),
  -- Enveloppe v1 : version (1 octet, valeur 1), nonce XChaCha20-Poly1305
  -- (24), clés privées chiffrées (128 = 32 + 32 + 64), étiquette (16) =
  -- 169 octets. CASE : get_byte échouerait sur une valeur vide (même règle
  -- que user_key_backups_encrypted_private_key_backup_check).
  constraint device_transfers_envelope_check check (
    case
      when envelope is null then true
      when octet_length(envelope) = 169 then get_byte(envelope, 0) = 1
      else false
    end
  ),
  -- États : jonction complète ou absente.
  constraint device_transfers_joined_check check (
    (source_device_id is null) = (source_public_key is null)
    and (source_device_id is null) = (joined_at is null)
  ),
  -- La source n'est jamais la cible.
  constraint device_transfers_source_device_id_check check (source_device_id <> target_device_id),
  -- États : dépôt complet (jeu de clés et date) et seulement après la jonction.
  constraint device_transfers_sealed_check check (
    (sealed_at is null) = (user_key_id is null)
    and (sealed_at is null or joined_at is not null)
  ),
  -- États : l'enveloppe n'est présente qu'entre le dépôt et la relève.
  constraint device_transfers_envelope_state_check check (
    (envelope is not null) = (sealed_at is not null and delivered_at is null)
  ),
  -- États : relève seulement après le dépôt.
  constraint device_transfers_delivered_check check (delivered_at is null or sealed_at is not null),
  -- Ordre des dates.
  constraint device_transfers_joined_at_check check (joined_at is null or joined_at >= created_at),
  constraint device_transfers_sealed_at_check check (sealed_at is null or sealed_at >= joined_at),
  constraint device_transfers_delivered_at_check check (delivered_at is null or delivered_at >= sealed_at),
  -- Durée de vie : strictement positive, 5 minutes au plus.
  constraint device_transfers_expires_at_check check (
    expires_at > created_at and expires_at <= created_at + interval '5 minutes'
  ),
  constraint device_transfers_updated_at_check check (updated_at >= created_at)
);

comment on table public.device_transfers is
  'Transferts des clés privées d''un appareil vérifié vers un nouvel appareil du même compte par QR code '
  '(ADR 0047), relayés par le serveur sans jamais les voir : clés publiques éphémères X25519 des deux '
  'appareils, puis enveloppe chiffrée de bout en bout, effacée dès sa relève. Durée de vie de 5 minutes ; '
  'expiré, un transfert n''est plus ni lisible ni modifiable, puis il est supprimé par la maintenance horaire '
  '(private.purge_device_transfers). RLS activée, aucun droit pour anon, authenticated ni service_role : écrite '
  'et lue par public.start_device_transfer, join_device_transfer, poll_device_transfer, seal_device_transfer, '
  'deliver_device_transfer et cancel_device_transfer seulement.';
comment on column public.device_transfers.id is
  'Identifiant UUID v7 du transfert, affiché dans le QR code avec target_public_key. Pas un secret à lui seul : '
  'la jonction exige aussi la clé publique cible.';
comment on column public.device_transfers.user_id is
  'Compte du transfert. Dénormalisé (déductible de target_device_id) : porte les clés étrangères composites '
  'qui imposent que les appareils et le jeu de clés appartiennent à ce compte.';
comment on column public.device_transfers.target_device_id is
  'Appareil qui reçoit les clés (« cible ») : appareil non vérifié du compte, résolu à partir de la session à '
  'l''ouverture. Un seul transfert par appareil cible.';
comment on column public.device_transfers.target_public_key is
  'Clé publique éphémère X25519 de l''appareil cible (32 octets, crypto_kx), affichée dans le QR code. Opaque '
  'pour le serveur ; jamais journalisée.';
comment on column public.device_transfers.source_device_id is
  'Appareil vérifié du compte qui envoie les clés (« source »), résolu à partir de la session à la jonction ; '
  'NULL tant que le transfert n''est pas rejoint. Jamais égal à target_device_id.';
comment on column public.device_transfers.source_public_key is
  'Clé publique éphémère X25519 de l''appareil source (32 octets, distincte de la clé cible), NULL avant la '
  'jonction. Lue par la cible (public.poll_device_transfer) pour dériver la clé de session et le code de '
  'confirmation. Opaque pour le serveur ; jamais journalisée.';
comment on column public.device_transfers.joined_at is
  'Date de la jonction par l''appareil source (UTC, heure du serveur), NULL avant.';
comment on column public.device_transfers.user_key_id is
  'Jeu de clés dont l''enveloppe contient les clés privées, désigné par la source et vérifié ACTIF au dépôt '
  '(public.user_keys.id, du même compte) ; NULL avant le dépôt. La relève est refusée si ce jeu a été remplacé '
  'entre-temps.';
comment on column public.device_transfers.envelope is
  'Enveloppe chiffrée v1 (169 octets : version 1, nonce XChaCha20-Poly1305 de 24 octets, clés privées chiffrées, '
  'étiquette de 16 octets), chiffrée avec la clé de session crypto_kx des deux appareils. Présente seulement '
  'entre le dépôt et la relève : remise à NULL par public.deliver_device_transfer (usage unique). Jamais '
  'renvoyée ailleurs, jamais journalisée.';
comment on column public.device_transfers.sealed_at is
  'Date du dépôt de l''enveloppe par la source (UTC), NULL avant.';
comment on column public.device_transfers.delivered_at is
  'Date de la relève de l''enveloppe par la cible (UTC), NULL avant ; l''enveloppe est effacée au même moment.';
comment on column public.device_transfers.expires_at is
  'Fin de validité (UTC) : created_at + 5 minutes. Au-delà, le transfert n''est plus lisible ni modifiable par '
  'aucune fonction, puis il est supprimé par private.purge_device_transfers.';
comment on column public.device_transfers.created_at is
  'Date d''ouverture du transfert par l''appareil cible (UTC, heure du serveur).';
comment on column public.device_transfers.updated_at is
  'Date du dernier changement d''état (UTC), maintenue par le trigger set_updated_at.';

comment on constraint device_transfers_pkey on public.device_transfers is 'Clé primaire (UUID v7).';
comment on constraint device_transfers_user_id_target_device_id_fkey on public.device_transfers is
  'L''appareil cible appartient au compte (cible : devices_user_id_id_key) ; suppression en cascade avec lui.';
comment on constraint device_transfers_user_id_source_device_id_fkey on public.device_transfers is
  'L''appareil source, s''il est posé, appartient au compte (cible : devices_user_id_id_key) ; suppression en '
  'cascade avec lui.';
comment on constraint device_transfers_user_id_user_key_id_fkey on public.device_transfers is
  'Le jeu de clés, s''il est posé, appartient au compte (cible : user_keys_user_id_id_key) ; suppression en '
  'cascade avec lui.';
comment on constraint device_transfers_target_device_id_key on public.device_transfers is
  'Au plus un transfert par appareil cible : l''ouverture d''un transfert supprime les précédents.';
comment on constraint device_transfers_target_public_key_check on public.device_transfers is
  'Clé publique cible de 32 octets exactement (X25519).';
comment on constraint device_transfers_source_public_key_check on public.device_transfers is
  'Clé publique source de 32 octets exactement (X25519), différente de la clé cible.';
comment on constraint device_transfers_envelope_check on public.device_transfers is
  'Enveloppe de 169 octets exactement, premier octet (version du format) égal à 1.';
comment on constraint device_transfers_joined_check on public.device_transfers is
  'Jonction complète (appareil, clé publique et date de la source) ou absente.';
comment on constraint device_transfers_source_device_id_check on public.device_transfers is
  'L''appareil source n''est jamais l''appareil cible.';
comment on constraint device_transfers_sealed_check on public.device_transfers is
  'Dépôt complet (jeu de clés et date) ou absent, et seulement après la jonction.';
comment on constraint device_transfers_envelope_state_check on public.device_transfers is
  'L''enveloppe est présente exactement entre le dépôt et la relève (effacée à la relève).';
comment on constraint device_transfers_delivered_check on public.device_transfers is
  'Relève seulement après le dépôt.';
comment on constraint device_transfers_joined_at_check on public.device_transfers is
  'La jonction n''est pas antérieure à l''ouverture.';
comment on constraint device_transfers_sealed_at_check on public.device_transfers is
  'Le dépôt n''est pas antérieur à la jonction.';
comment on constraint device_transfers_delivered_at_check on public.device_transfers is
  'La relève n''est pas antérieure au dépôt.';
comment on constraint device_transfers_expires_at_check on public.device_transfers is
  'Durée de vie strictement positive et de 5 minutes au plus.';
comment on constraint device_transfers_updated_at_check on public.device_transfers is
  'Le dernier changement n''est pas antérieur à l''ouverture.';

-- Index :
--   - device_transfers_pkey (id) : `where t.id = $1 and t.user_id = $2` de
--     join, poll, seal, deliver et cancel_device_transfer ;
--   - device_transfers_target_device_id_key (target_device_id, unique) :
--     `delete ... where target_device_id = $1` de start_device_transfer, et
--     vérification de la clé étrangère composite (user_id, target_device_id)
--     à la suppression d'un appareil (en cascade avec le compte) ;
--   - device_transfers_source_device_id_idx ci-dessous : vérification de la
--     clé étrangère composite (user_id, source_device_id) à la suppression
--     d'un appareil ;
--   - device_transfers_user_id_user_key_id_idx ci-dessous : vérification de
--     la clé étrangère composite (user_id, user_key_id) à la suppression d'un
--     jeu de clés, et suppression en cascade avec le compte (user_id en tête).
-- Index partiels (NOT NULL) : seules les lignes rejointes ou déposées sont
-- concernées par ces clés étrangères (MATCH SIMPLE : une ligne dont la
-- colonne est NULL n'est jamais vérifiée).
-- Pourquoi aucun index sur expires_at : la purge horaire parcourt une table
-- minuscule (au plus un transfert par appareil cible, durée de vie de
-- 5 minutes, purge toutes les heures).
create index device_transfers_source_device_id_idx
  on public.device_transfers (source_device_id)
  where source_device_id is not null;

comment on index public.device_transfers_source_device_id_idx is
  'Clé étrangère (user_id, source_device_id) : suppression d''un appareil source en cascade.';

create index device_transfers_user_id_user_key_id_idx
  on public.device_transfers (user_id, user_key_id)
  where user_key_id is not null;

comment on index public.device_transfers_user_id_user_key_id_idx is
  'Clé étrangère (user_id, user_key_id) : suppression d''un jeu de clés en cascade.';

create trigger set_updated_at
  before update on public.device_transfers
  for each row execute function private.set_updated_at();

alter table public.device_transfers enable row level security;
revoke all on table public.device_transfers from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Fonctions (service_role)
-- -----------------------------------------------------------------------------

-- Résolution de l'appareil à partir de la session, commune à toutes les
-- fonctions (même règle que deliver_passkey_backup et
-- private.session_has_verified_device, N3) : session existante du compte, pas
-- échue (not_after), liée à un appareil du compte non révoqué. Vérifié ou non
-- selon le rôle : la cible n'est PAS vérifiée (elle cherche justement à
-- recevoir les clés), la source l'est. Requête écrite dans chaque fonction
-- (et non dans une fonction commune) pour pouvoir y poser le verrou adapté.
--
-- Ordre des verrous, identique partout (pas d'interblocage) : ligne de
-- l'appareil appelant, puis ligne du transfert, puis compteur
-- (private.auth_attempts). Pourquoi verrouiller l'appareil appelant : une
-- révocation concurrente (UPDATE de public.devices) attend la fin de
-- l'opération, qui est donc journalisée et visible AVANT la révocation.

-- 4.1 Ouverture : public.start_device_transfer
--
-- Appelée par l'action serveur « Ajouter cet appareil avec un autre
-- appareil » sur le NOUVEL appareil, après le contrôle Zod et le compteur
-- device_transfer par IP. Contrôles, dans cet ordre (chaque refus est une
-- exception : toute la transaction est annulée, compteur compris) :
--   1. 22023 : argument NULL ou clé publique qui n'a pas 32 octets ;
--   2. P0002 « appareil introuvable » : session sans appareil vivant du
--      compte ;
--   3. 42501 « opération non autorisée » : l'appareil est déjà vérifié (il
--      détient déjà les clés : rien à recevoir ; refuser ferme aussi la
--      possibilité d'écraser un transfert par un appareil de confiance) ;
--   4. 23514 « trop de transferts d'appareil » : compteur device_transfer du
--      compte verrouillé (10 ouvertures ou jonctions par heure).
-- Puis supprime les transferts précédents de CET appareil (quel que soit
-- leur état : un dépôt non relevé est effacé avec eux), insère le nouveau et
-- renvoie (transfer_id, expires_at). Aucun journal : rien n'a encore changé
-- de mains ; seule la relève est un événement de sécurité.
--
-- SECURITY DEFINER : lit auth.sessions et public.devices, écrit la table et
-- le compteur, sur lesquels service_role n'a aucun droit. VOLATILE.
create function public.start_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_target_public_key bytea
)
returns table (transfer_id uuid, expires_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_device_id uuid;
  v_verified boolean;
  v_transfer_id uuid;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_session_id is null or p_target_public_key is null
    or octet_length(p_target_public_key) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Verrou NO KEY UPDATE de l'appareil : deux ouvertures simultanées depuis le
  -- même appareil passent l'une après l'autre (la seconde supprime la
  -- première), et une révocation concurrente attend. Il ne bloque pas la
  -- clé étrangère de l'insertion ci-dessous (FOR KEY SHARE).
  select d.id, d.verified_at is not null
  into v_device_id, v_verified
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and (s.not_after is null or s.not_after > now())
  for no key update of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  if v_verified then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Un seul transfert par appareil cible : le nouveau QR code remplace
  -- l'ancien, qui devient introuvable pour une source qui l'aurait scanné.
  delete from public.device_transfers as t where t.target_device_id = v_device_id;

  -- Contrôle et comptage atomiques (verrou de ligne du compteur), en dernier.
  if not private.consume_account_attempt('device_transfer', p_user_id) then
    raise exception 'trop de transferts d''appareil' using errcode = 'check_violation';
  end if;

  insert into public.device_transfers as t (user_id, target_device_id, target_public_key, expires_at)
  values (p_user_id, v_device_id, p_target_public_key, now() + interval '5 minutes')
  returning t.id, t.expires_at into v_transfer_id, v_expires_at;

  return query select v_transfer_id, v_expires_at;
end;
$$;

comment on function public.start_device_transfer(uuid, uuid, bytea) is
  'Ouvre un transfert des clés vers l''appareil NON vérifié lié à la session p_session_id du compte p_user_id '
  '(action serveur, service_role seulement, RPC PostgREST ; ADR 0047), avec sa clé publique éphémère X25519 '
  'p_target_public_key (32 octets) : renvoie (transfer_id, expires_at = now() + 5 minutes), à afficher dans le '
  'QR code. Supprime les transferts précédents de cet appareil. Erreurs : 22023 argument NULL ou clé qui n''a pas '
  '32 octets ; P0002 « appareil introuvable » (session inconnue, d''un autre compte, échue, appareil révoqué ou '
  'détaché) ; 42501 appareil déjà vérifié ; 23514 compteur device_transfer du compte verrouillé (10 ouvertures '
  'ou jonctions par heure). Sans journal.';

revoke all on function public.start_device_transfer(uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.start_device_transfer(uuid, uuid, bytea) to service_role;

-- 4.2 Jonction : public.join_device_transfer
--
-- Appelée par l'action serveur de l'ANCIEN appareil après le scan du QR code
-- (contrôle Zod, compteur device_transfer par IP). Contrôles :
--   1. 22023 : argument NULL, clé qui n'a pas 32 octets, clé source égale à
--      la clé cible ;
--   2. 42501 « opération non autorisée » : session sans appareil VÉRIFIÉ du
--      compte (même règle que private.session_has_verified_device) ;
--   3. P0002 « transfert introuvable », UNE SEULE réponse pour : transfert
--      inconnu, d'un autre compte, expiré, déjà rejoint (par n'importe quel
--      appareil), clé publique cible différente de celle du QR code, appareil
--      cible révoqué, ou appareil cible égal à l'appelant (un appareil vérifié
--      depuis l'ouverture ne se rejoint pas lui-même) ;
--   4. 23514 « trop de transferts d'appareil » : compteur device_transfer du
--      compte verrouillé (même budget que l'ouverture).
-- Puis pose la source et renvoie de quoi afficher l'appareil cible sur
-- l'écran de confirmation (nom, plateforme, date d'ajout : données de
-- public.devices que le compte voit déjà dans sa liste d'appareils) et la
-- fin de validité.
--
-- Pourquoi refuser une seconde jonction, même de la même source : la paire
-- de clés éphémères est fixée à la première ; un second appareil qui
-- s'insérerait changerait le code de confirmation sous les yeux de
-- l'utilisateur. Une source qui a perdu la réponse (réseau) rescanne un
-- nouveau QR code.
--
-- Pourquoi l'appareil cible n'est pas verrouillé ici : l'ordre des verrous
-- (appareil appelant, puis transfert) éviterait mal un interblocage avec une
-- ouverture concurrente sur la cible ; sa révocation est vérifiée par
-- lecture, et une révocation concurrente rend de toute façon la relève
-- impossible (session supprimée).
--
-- SECURITY DEFINER : lit auth.sessions et public.devices, écrit la table et
-- le compteur. VOLATILE.
create function public.join_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_transfer_id uuid,
  p_target_public_key bytea,
  p_source_public_key bytea
)
returns table (
  target_device_name text,
  target_device_platform public.device_platform,
  target_device_created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_source_device_id uuid;
  v_transfer_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_transfer_id is null
    or p_target_public_key is null or p_source_public_key is null
    or octet_length(p_target_public_key) <> 32 or octet_length(p_source_public_key) <> 32
    or p_source_public_key = p_target_public_key then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Appareil source : vivant ET vérifié ; verrou FOR SHARE (une révocation
  -- concurrente attend, la clé étrangère de l'UPDATE ci-dessous n'est pas
  -- gênée).
  select d.id
  into v_source_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and d.verified_at is not null
    and (s.not_after is null or s.not_after > now())
  for share of d;

  if not found then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Toutes les conditions dans une seule recherche : un seul refus possible,
  -- donc rien n'est révélé sur la raison.
  select t.id
  into v_transfer_id
  from public.device_transfers as t
  join public.devices as d on d.id = t.target_device_id and d.user_id = t.user_id
  where t.id = p_transfer_id
    and t.user_id = p_user_id
    and t.expires_at > now()
    and t.source_device_id is null
    and t.target_public_key = p_target_public_key
    and t.target_device_id <> v_source_device_id
    and d.revoked_at is null
  for update of t;

  if not found then
    raise exception 'transfert introuvable' using errcode = 'no_data_found';
  end if;

  if not private.consume_account_attempt('device_transfer', p_user_id) then
    raise exception 'trop de transferts d''appareil' using errcode = 'check_violation';
  end if;

  update public.device_transfers as t
  set source_device_id = v_source_device_id,
      source_public_key = p_source_public_key,
      joined_at = now()
  where t.id = v_transfer_id;

  return query
  select d.name, d.platform, d.created_at, t.expires_at
  from public.device_transfers as t
  join public.devices as d on d.id = t.target_device_id and d.user_id = t.user_id
  where t.id = v_transfer_id;
end;
$$;

comment on function public.join_device_transfer(uuid, uuid, uuid, bytea, bytea) is
  'Rejoint le transfert p_transfer_id du compte p_user_id depuis l''appareil VÉRIFIÉ lié à la session p_session_id '
  '(action serveur, service_role seulement, RPC PostgREST ; ADR 0047), avec la clé publique cible lue dans le QR '
  'code p_target_public_key et la clé publique éphémère de la source p_source_public_key (32 octets chacune, '
  'différentes) : renvoie (target_device_name, target_device_platform, target_device_created_at, expires_at). '
  'Erreurs : 22023 argument NULL, clé qui n''a pas 32 octets ou clés égales ; 42501 session sans appareil actif '
  'et vérifié du compte ; P0002 « transfert introuvable » (inconnu, d''un autre compte, expiré, déjà rejoint, '
  'mauvaise clé cible, cible révoquée ou égale à l''appelant : même erreur) ; 23514 compteur device_transfer du '
  'compte verrouillé. Sans journal.';

revoke all on function public.join_device_transfer(uuid, uuid, uuid, bytea, bytea) from public, anon, authenticated;
grant execute on function public.join_device_transfer(uuid, uuid, uuid, bytea, bytea) to service_role;

-- 4.3 Interrogation : public.poll_device_transfer
--
-- Appelée à intervalles réguliers par l'action serveur de l'appareil cible
-- (clé publique source, enveloppe déposée ?) et, au besoin, par celle de la
-- source (transfert relevé ou annulé ?). Contrôles : 22023 argument NULL ;
-- P0002 « appareil introuvable » (session sans appareil vivant du compte,
-- vérifié ou non) ; P0002 « transfert introuvable » : inconnu, d'un autre
-- compte, expiré, ou dont l'appelant n'est ni la cible ni la source.
-- Renvoie (source_public_key, NULL avant la jonction ; sealed : enveloppe
-- déposée, relevée ou non ; delivered : enveloppe relevée ; expires_at).
-- JAMAIS l'enveloppe ni la clé publique cible (déjà connue des deux).
--
-- Pas de compteur en base : lecture seule, sans effet, appelée toutes les
-- deux ou trois secondes pendant 5 minutes au plus ; le martèlement est
-- borné par la limite par IP de l'action serveur (PR B).
--
-- SECURITY DEFINER : lit la table, auth.sessions et public.devices. STABLE :
-- lecture seule, aucun verrou (PostgREST l'exécute en transaction en lecture
-- seule).
create function public.poll_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_transfer_id uuid
)
returns table (
  source_public_key bytea,
  sealed boolean,
  delivered boolean,
  expires_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_device_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_transfer_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  select d.id
  into v_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and (s.not_after is null or s.not_after > now());

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  return query
  select t.source_public_key, t.sealed_at is not null, t.delivered_at is not null, t.expires_at
  from public.device_transfers as t
  where t.id = p_transfer_id
    and t.user_id = p_user_id
    and t.expires_at > now()
    and (t.target_device_id = v_device_id or t.source_device_id = v_device_id);

  if not found then
    raise exception 'transfert introuvable' using errcode = 'no_data_found';
  end if;
end;
$$;

comment on function public.poll_device_transfer(uuid, uuid, uuid) is
  'État du transfert p_transfer_id du compte p_user_id pour l''appareil cible ou source lié à la session '
  'p_session_id (action serveur, service_role seulement, RPC PostgREST ; ADR 0047) : renvoie (source_public_key, '
  'NULL avant la jonction ; sealed ; delivered ; expires_at), jamais l''enveloppe. Erreurs : 22023 argument NULL ; '
  'P0002 « appareil introuvable » (session sans appareil vivant du compte, vérifié ou non) ; P0002 « transfert '
  'introuvable » (inconnu, d''un autre compte, expiré, ou appelant ni cible ni source). Lecture seule, sans '
  'compteur ni journal.';

revoke all on function public.poll_device_transfer(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.poll_device_transfer(uuid, uuid, uuid) to service_role;

-- 4.4 Dépôt : public.seal_device_transfer
--
-- Appelée par l'action serveur de l'appareil SOURCE après que l'utilisateur a
-- confirmé que les deux codes à 6 chiffres sont identiques. Contrôles :
--   1. 22023 : argument NULL, enveloppe qui n'a pas 169 octets ou dont le
--      premier octet (version) n'est pas 1 ;
--   2. 42501 « opération non autorisée » : session sans appareil VÉRIFIÉ du
--      compte ;
--   3. P0002 « transfert introuvable » : inconnu, d'un autre compte, expiré,
--      pas rejoint par CET appareil, déjà déposé, ou appareil cible révoqué ;
--   4. 40001 « jeu de clés périmé » : p_user_key_id n'est pas le jeu ACTIF du
--      compte (rotation entre-temps, jeu d'un autre compte ou inconnu : même
--      erreur), comme register_passkey_backup.
-- Puis enregistre l'enveloppe, le jeu de clés et la date du dépôt.
--
-- Pourquoi la source désigne le jeu de clés (au lieu que la base prenne le
-- jeu actif à l'aveugle) : c'est elle qui sait quelles clés elle a chiffrées.
-- Si une rotation a eu lieu depuis le dernier chargement de ses clés, la base
-- refuse plutôt que d'étiqueter l'enveloppe avec un jeu qu'elle ne contient
-- pas. Le jeu enregistré est donc à la fois celui de l'enveloppe et le jeu
-- actif au moment du dépôt.
--
-- Concurrence : le jeu de clés actif est lu FOR SHARE : une rotation
-- concurrente attend la fin du dépôt, et la relève verra alors le jeu
-- remplacé (40001).
--
-- SECURITY DEFINER : lit auth.sessions, public.devices et public.user_keys,
-- écrit la table. VOLATILE.
create function public.seal_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_transfer_id uuid,
  p_envelope bytea,
  p_user_key_id uuid
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_source_device_id uuid;
  v_transfer_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_transfer_id is null
    or p_envelope is null or p_user_key_id is null
    or octet_length(p_envelope) <> 169 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;
  -- Séparé du test de longueur : get_byte n'est appelé que sur 169 octets.
  if pg_catalog.get_byte(p_envelope, 0) <> 1 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  select d.id
  into v_source_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and d.verified_at is not null
    and (s.not_after is null or s.not_after > now())
  for share of d;

  if not found then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select t.id
  into v_transfer_id
  from public.device_transfers as t
  join public.devices as d on d.id = t.target_device_id and d.user_id = t.user_id
  where t.id = p_transfer_id
    and t.user_id = p_user_id
    and t.expires_at > now()
    and t.source_device_id = v_source_device_id
    and t.sealed_at is null
    and d.revoked_at is null
  for update of t;

  if not found then
    raise exception 'transfert introuvable' using errcode = 'no_data_found';
  end if;

  perform 1
  from public.user_keys as k
  where k.id = p_user_key_id
    and k.user_id = p_user_id
    and k.superseded_at is null
  for share;

  if not found then
    raise exception 'jeu de clés périmé' using errcode = 'serialization_failure';
  end if;

  update public.device_transfers as t
  set envelope = p_envelope,
      user_key_id = p_user_key_id,
      sealed_at = now()
  where t.id = v_transfer_id;
end;
$$;

comment on function public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid) is
  'Dépose l''enveloppe chiffrée p_envelope (169 octets, version 1) des clés privées du jeu actif p_user_key_id dans '
  'le transfert p_transfer_id du compte p_user_id, depuis l''appareil source VÉRIFIÉ lié à la session p_session_id '
  'qui l''a rejoint (action serveur, service_role seulement, RPC PostgREST ; ADR 0047). Une seule fois. Erreurs : '
  '22023 argument NULL ou enveloppe hors format ; 42501 session sans appareil actif et vérifié du compte ; P0002 '
  '« transfert introuvable » (inconnu, d''un autre compte, expiré, pas rejoint par cet appareil, déjà déposé, '
  'cible révoquée : même erreur) ; 40001 p_user_key_id n''est pas le jeu actif du compte. Sans journal (la relève '
  'est journalisée).';

revoke all on function public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid) from public, anon, authenticated;
grant execute on function public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid) to service_role;

-- 4.5 Relève : public.deliver_device_transfer
--
-- Appelée par l'action serveur de l'appareil CIBLE quand poll_device_transfer
-- indique l'enveloppe déposée ; le client la déchiffre, signe le défi, et
-- l'action serveur appelle public.mark_device_verified (parcours de 3c,
-- inchangé). Conditions ALIGNÉES sur public.deliver_passkey_backup (même
-- ordre, même budget, mêmes erreurs quand elles ont le même sens) :
--   1. 22023 : argument NULL ;
--   2. P0002 « appareil introuvable » : session sans appareil vivant du
--      compte, vérifié OU NON ;
--   3. 23514 « trop de remises de sauvegarde » : compteur key_backup_delivery
--      du compte verrouillé, AVANT la recherche du transfert (rien n'est
--      révélé sur son existence), comme deliver_passkey_backup ;
--   4. P0002 « transfert introuvable » : inconnu, d'un autre compte, expiré,
--      dont l'appelant n'est pas la cible, pas encore déposé ou déjà relevé,
--      ou dont l'appareil SOURCE n'est plus actif et vérifié (révoqué depuis
--      le dépôt) ; non comptée ;
--   5. 40001 « jeu de clés périmé » : le jeu enregistré au dépôt a été
--      remplacé depuis (rotation) : l'enveloppe ne contient plus les clés
--      actives ; non comptée, distincte pour que le client recommence le
--      transfert au lieu de déchiffrer des clés retirées ;
--   6. comptage atomique key_backup_delivery (23514 si une remise
--      concurrente vient de poser le verrou), le MÊME budget que la phrase et
--      la passkey (5 par 24 h et par compte) : multiplier les moyens ne
--      multiplie pas les remises.
-- Puis journal device_transfer_delivered (auteur : le compte, cible :
-- l'appareil cible, comme passkey_backup_delivered), sans clé ni enveloppe ;
-- l'enveloppe est EFFACÉE de la ligne et delivered_at posé (usage unique) ;
-- renvoie (user_key_id, envelope).
--
-- Pourquoi c'est acceptable : l'enveloppe n'est déchiffrable qu'avec la clé
-- de session crypto_kx, dérivée de la clé privée éphémère de la cible, qui ne
-- quitte jamais sa mémoire ; la remettre à cet appareil ne donne rien à
-- quiconque d'autre, serveur compris. Contre une clé de source substituée en
-- chemin, la cible n'appelle cette fonction qu'APRÈS que l'utilisateur a
-- confirmé sur elle que les codes sont identiques (ADR 0047, D2) : la base ne
-- peut pas le vérifier, l'interface (PR B) l'impose et l'e2e le teste.
--
-- Pourquoi revérifier la source à la relève (relecture de sécurité ADR 0047,
-- N4) : révoquer un appareil, c'est lui retirer toute confiance. Une
-- enveloppe déposée par un appareil révoqué ensuite (volé, compromis) ne doit
-- plus installer les clés sur un nouvel appareil, même si elle est déjà en
-- base. Condition : revoked_at NULL et verified_at posé, la même règle de
-- vérification que join et seal. Pas d'exigence de session vivante pour la
-- source : une simple déconnexion après le dépôt (session détachée, appareil
-- non révoqué) n'est pas un retrait de confiance et ne doit pas faire échouer
-- un transfert confirmé. Même erreur que les autres cas (« transfert
-- introuvable »), non comptée : rien n'est révélé, le budget n'est pas
-- entamé. L'appareil source est lu sans verrou (ordre des verrous : appareil
-- appelant, puis transfert) ; une révocation concurrente qui gagnerait la
-- course ne change rien de plus que si elle était arrivée juste après la
-- relève, déjà journalisée.
--
-- SECURITY DEFINER : lit auth.sessions, public.devices et public.user_keys,
-- écrit la table, le compteur et le journal. VOLATILE.
create function public.deliver_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_transfer_id uuid
)
returns table (user_key_id uuid, envelope bytea)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_device_id uuid;
  v_transfer_id uuid;
  v_user_key_id uuid;
  v_envelope bytea;
  -- Sujet du compteur : SHA-256 de l'identifiant du compte (32 octets), le
  -- même que deliver_key_backup, deliver_passkey_backup et
  -- private.consume_account_attempt.
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
begin
  if p_user_id is null or p_session_id is null or p_transfer_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Même résolution que deliver_passkey_backup (N3), fin de vie de la session
  -- comprise ; verrou de l'appareil (révocation concurrente).
  select d.id
  into v_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and (s.not_after is null or s.not_after > now())
  for no key update of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  if private.auth_attempt_retry_after('key_backup_delivery', 'identifier', v_subject_hash) is not null then
    raise exception 'trop de remises de sauvegarde' using errcode = 'check_violation';
  end if;

  -- Source toujours active et vérifiée (N4) : jointure, donc même refus que
  -- les autres cas.
  select t.id, t.user_key_id, t.envelope
  into v_transfer_id, v_user_key_id, v_envelope
  from public.device_transfers as t
  join public.devices as src on src.id = t.source_device_id and src.user_id = t.user_id
  where t.id = p_transfer_id
    and t.user_id = p_user_id
    and t.target_device_id = v_device_id
    and t.expires_at > now()
    and t.sealed_at is not null
    and t.delivered_at is null
    and src.revoked_at is null
    and src.verified_at is not null
  for update of t;

  if not found then
    raise exception 'transfert introuvable' using errcode = 'no_data_found';
  end if;

  -- Jeu de clés enregistré au dépôt, toujours actif (FOR SHARE : une rotation
  -- concurrente attend la fin de la relève).
  perform 1
  from public.user_keys as k
  where k.id = v_user_key_id
    and k.user_id = p_user_id
    and k.superseded_at is null
  for share;

  if not found then
    raise exception 'jeu de clés périmé' using errcode = 'serialization_failure';
  end if;

  if not private.consume_account_attempt('key_backup_delivery', p_user_id) then
    raise exception 'trop de remises de sauvegarde' using errcode = 'check_violation';
  end if;

  perform private.record_audit_event('device_transfer_delivered', p_user_id, v_device_id);

  -- Usage unique : l'enveloppe quitte la base dans la même transaction que
  -- son effacement.
  update public.device_transfers as t
  set envelope = null,
      delivered_at = now()
  where t.id = v_transfer_id;

  -- Enveloppe renvoyée à l'action serveur seulement ; jamais journalisée.
  return query select v_user_key_id, v_envelope;
end;
$$;

comment on function public.deliver_device_transfer(uuid, uuid, uuid) is
  'Remet à l''appareil cible lié à la session p_session_id l''enveloppe déposée dans le transfert p_transfer_id du '
  'compte p_user_id, puis l''efface (usage unique) (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0047) : renvoie (user_key_id, envelope). Erreurs : 22023 argument NULL ; P0002 « appareil introuvable » '
  '(session inconnue, d''un autre compte, échue, appareil révoqué ou détaché ; appareil vérifié ou non) ; 23514 '
  'remises verrouillées (compteur key_backup_delivery du compte, commun avec public.deliver_key_backup et '
  'public.deliver_passkey_backup : 5 par 24 h), avant toute recherche ; P0002 « transfert introuvable » (inconnu, '
  'd''un autre compte, expiré, appelant non cible, pas encore déposé, déjà relevé, ou appareil source révoqué '
  'ou non vérifié depuis le dépôt ; non comptée) ; 40001 jeu '
  'de clés enregistré remplacé depuis le dépôt (non comptée). Journalise device_transfer_delivered (cible : '
  'l''appareil), sans contenu.';

revoke all on function public.deliver_device_transfer(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.deliver_device_transfer(uuid, uuid, uuid) to service_role;

-- 4.6 Annulation : public.cancel_device_transfer
--
-- Appelée par l'action serveur de la cible (« Annuler » sous le QR code) ou
-- de la source (« Les codes ne correspondent pas », « Annuler »).
-- Contrôles : 22023 argument NULL ; P0002 « appareil introuvable » (session
-- sans appareil vivant du compte, vérifié ou non). Puis SUPPRIME le transfert
-- s'il est du compte, non expiré, non relevé, et si l'appelant en est la
-- cible ou la source ; renvoie vrai si une ligne a été supprimée, faux sinon
-- (inconnu, d'un autre compte, expiré, déjà relevé, appelant étranger au
-- transfert : même réponse, rien n'est révélé). Sans compteur ni journal :
-- l'annulation ne fait que retirer ce que l'appelant a pu ouvrir ou
-- rejoindre.
--
-- Pourquoi supprimer plutôt que marquer « annulé » :
--   - rien n'est à conserver : ni secret (l'enveloppe éventuelle doit
--     disparaître au plus tôt), ni trace (aucun droit n'a changé de mains) ;
--   - l'autre appareil voit alors « transfert introuvable » à sa prochaine
--     interrogation, exactement comme à l'expiration : un seul état final
--     côté client, pas de colonne ni de CHECK de plus ;
--   - une annulation par la cible libère aussitôt l'appareil pour un nouveau
--     QR code (start_device_transfer supprimerait de toute façon l'ancien).
--
-- SECURITY DEFINER : lit auth.sessions et public.devices, écrit la table.
-- VOLATILE.
create function public.cancel_device_transfer(
  p_user_id uuid,
  p_session_id uuid,
  p_transfer_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_device_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_transfer_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  select d.id
  into v_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
    and (s.not_after is null or s.not_after > now())
  for share of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  delete from public.device_transfers as t
  where t.id = p_transfer_id
    and t.user_id = p_user_id
    and t.expires_at > now()
    and t.delivered_at is null
    and (t.target_device_id = v_device_id or t.source_device_id = v_device_id);

  return found;
end;
$$;

comment on function public.cancel_device_transfer(uuid, uuid, uuid) is
  'Annule (supprime) le transfert p_transfer_id du compte p_user_id depuis son appareil cible ou source lié à la '
  'session p_session_id (action serveur, service_role seulement, RPC PostgREST ; ADR 0047) : renvoie vrai si le '
  'transfert a été supprimé, faux s''il est inconnu, d''un autre compte, expiré, déjà relevé ou étranger à '
  'l''appelant (même réponse). Erreurs : 22023 argument NULL ; P0002 « appareil introuvable » (session sans '
  'appareil vivant du compte, vérifié ou non). Sans compteur ni journal.';

revoke all on function public.cancel_device_transfer(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.cancel_device_transfer(uuid, uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Purge : private.purge_device_transfers et public.run_maintenance_purges
-- -----------------------------------------------------------------------------

-- Supprime les transferts expirés (quel que soit leur état : une enveloppe
-- déposée et jamais relevée disparaît avec eux) et les transferts relevés
-- (plus d'enveloppe, seulement deux clés publiques éphémères sans usage).
-- Pourquoi pas d'attente pour les relevés : rien n'y est utile après la
-- relève ; la source qui interrogerait encore verrait « introuvable », que
-- l'interface traite comme « terminé ou expiré ».
-- Pourquoi la purge horaire suffit pour la confidentialité : un transfert
-- expiré n'est déjà plus lisible par aucune fonction (expires_at > now()
-- partout), et son enveloppe n'est déchiffrable qu'avec une clé privée
-- éphémère restée dans la mémoire de la cible.
create function private.purge_device_transfers()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from public.device_transfers as t
    where t.expires_at <= now()
       or t.delivered_at is not null
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_device_transfers() is
  'Supprime les transferts entre appareils expirés ou relevés (ADR 0047) et renvoie leur nombre. Idempotente. '
  'Interne : appelée par public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_device_transfers() from public, anon, authenticated;

-- Type de retour modifié (nouvelle colonne) : CREATE OR REPLACE est refusé
-- par Postgres, d'où DROP puis CREATE (droits et commentaire réécrits). Aucun
-- objet de la base ne dépend de cette fonction. La route de maintenance ne
-- lit que les colonnes qu'elle connaît (PURGE_COUNTERS) : la nouvelle
-- colonne, placée en dernier, ne la casse pas ; la PR B l'y ajoutera.
--
-- Corps identique à celui de la migration 20261217090000 (verrou
-- consultatif, ordre des purges), plus la purge des transferts en dernier
-- (aucune dépendance avec les autres purges).
drop function public.run_maintenance_purges() restrict;

create function public.run_maintenance_purges()
returns table (
  audit_events bigint,
  auth_attempts bigint,
  released_pseudos bigint,
  contact_invitations bigint,
  contact_invitation_cooldowns bigint,
  calendars bigint,
  pending_items bigint,
  security_signal_counts bigint,
  device_transfers bigint
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Second appel simultané : rien (sans attendre), aucune ligne.
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.run_maintenance_purges', 0)
  ) then
    return;
  end if;

  audit_events := private.purge_audit_log();
  auth_attempts := private.purge_auth_attempts();
  released_pseudos := private.purge_released_pseudos();
  contact_invitations := private.purge_contact_invitations();
  contact_invitation_cooldowns := private.purge_contact_invitation_cooldowns();
  calendars := private.purge_deleted_calendars();
  pending_items := private.purge_abandoned_items();
  -- ADR 0040, D2 : tranches de compteurs de signaux de plus de 7 jours.
  security_signal_counts := private.purge_security_signal_counts();
  -- ADR 0047 : transferts entre appareils expirés ou relevés.
  device_transfers := private.purge_device_transfers();
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus), items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus), tranches de compteurs de signaux de sécurité de '
  'plus de 7 jours (security_signal_counts, ADR 0040) et transferts entre appareils expirés ou relevés '
  '(device_transfers, ADR 0047). Renvoie une ligne : le nombre de lignes supprimées par catégorie (cascades non '
  'comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel simultané ne fait rien et ne '
  'renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

-- -----------------------------------------------------------------------------
-- 6. Commentaires mis à jour (objets existants)
-- -----------------------------------------------------------------------------

comment on function public.deliver_key_backup(uuid, uuid) is
  'Remet la sauvegarde chiffrée du jeu de clés actif à l''appareil lié à la session p_session_id du '
  'compte (action serveur, service_role seulement), pour l''ajout d''un appareil (3c). Appareil '
  'introuvable (session inconnue, d''un autre compte, appareil révoqué ou détaché) : P0002 ; '
  'au plus 5 remises par 24 h et par compte (23514), budget commun avec public.deliver_passkey_backup '
  'et public.deliver_device_transfer (compteur key_backup_delivery) ; journalise key_backup_delivered '
  '(sans contenu).';

comment on function public.deliver_passkey_backup(uuid, uuid, text) is
  'Remet l''enveloppe chiffrée de la passkey p_credential_id du compte p_user_id, pour son jeu de clés actif, '
  'à l''appareil lié à la session p_session_id (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0032, D3) : renvoie (user_key_id, envelope). Mêmes conditions que public.deliver_key_backup : 22023 '
  'argument NULL ; P0002 « appareil introuvable » (session inconnue, d''un autre compte, appareil révoqué ou '
  'détaché ; appareil vérifié ou non) ; 23514 remises verrouillées (compteur key_backup_delivery du compte, '
  'commun avec la phrase et le transfert entre appareils : 5 par 24 h) ; P0002 « sauvegarde introuvable » pour '
  'une passkey inconnue, d''un autre compte ou périmée (non comptée). Pose last_used_at ; journalise '
  'passkey_backup_delivered (cible : l''appareil), sans contenu.';

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation, '
  'public.create_item, public.replace_item_media, public.authorize_item_delivery, '
  'public.register_passkey_backup, public.remove_passkey_backup, public.deliver_passkey_backup, '
  'public.start_device_transfer, public.join_device_transfer et public.deliver_device_transfer (aucun '
  'EXECUTE).';
