-- =============================================================================
-- Migration 20261210090000_passkey_backups
--
-- But (ADR 0032, D3 ; PR 1 de 3 : cryptographie, base et RLS) : SAUVEGARDE
-- DES CLÉS PAR PASSKEY (WebAuthn PRF), seconde sauvegarde des MÊMES clés
-- privées que la sauvegarde par phrase (public.user_key_backups, ADR 0007).
--   1. Valeurs d'enum : passkey_backup_registered, passkey_backup_removed et
--      passkey_backup_delivered de audit.audit_action ; passkey_backup_change
--      de private.auth_attempt_action (enregistrements et retraits : 10 par
--      24 h et par compte, tenu en base ; 30 par 24 h et par IP, compté par
--      l'action serveur), ses règles et son couple par IP dans la liste fermée
--      des enveloppes ;
--   2. domaines public.passkey_credential_id (identifiant de passkey en
--      base64url, 22 à 1364 caractères, comme CREDENTIAL_ID_PATTERN de
--      packages/crypto) et public.passkey_backup_envelope (enveloppe v1 de
--      169 octets, premier octet = 1, comme PASSKEY_BACKUP_ENVELOPE_BYTES) ;
--   3. table public.user_key_passkey_backups : compte, jeu de clés sauvegardé,
--      identifiant de passkey, enveloppe, dates ; au plus 5 par compte ; RLS
--      activée, AUCUN droit pour les rôles de l'API (tout passe par les
--      fonctions ci-dessous) ;
--   4. fonctions SECURITY DEFINER réservées à service_role (action serveur,
--      p_user_id et p_session_id tirés du JWT vérifié, ADR 0008, N3) :
--      - public.register_passkey_backup : enregistrement ou remplacement de
--        l'enveloppe d'une passkey, depuis un appareil vérifié ;
--      - public.remove_passkey_backup : retrait, depuis un appareil vérifié,
--        idempotent ;
--      - public.list_passkey_backups : écran de gestion (jamais l'enveloppe) ;
--      - public.deliver_passkey_backup : remise de l'enveloppe d'une passkey à
--        un nouvel appareil, aux MÊMES conditions que public.deliver_key_backup
--        (même compteur de remises), pour le jeu de clés actif seulement.
--
-- Pourquoi la base ne vérifie aucune assertion WebAuthn (ADR 0032, D2) : la
-- passkey n'est qu'une source de secret sur l'appareil (sortie PRF) ; elle ne
-- sert pas à se connecter. Une enveloppe forgée par un client malveillant
-- n'est déchiffrable par personne et ne vaut que pour son propre compte
-- (données associées : compte et passkey). La base impose qui écrit, quoi
-- (format), combien et quand ; packages/crypto fait le reste (règle 2).
--
-- Pourquoi des fonctions service_role (et non des politiques RLS pour
-- authenticated) : même modèle que deliver_key_backup, set_pseudo,
-- register_push_subscription… : l'action serveur valide (Zod), compte par IP,
-- envoie l'email d'alerte sans contenu après chaque ajout (ADR 0032, D3), et
-- la base revérifie l'appareil à partir de la session.
--
-- Pourquoi public.user_key_passkey_backups dans public sans aucun droit
-- (ADR 0032, D3) : à côté de public.user_key_backups, dont elle est la soeur ;
-- la RLS activée sans politique et l'absence de GRANT ferment tout accès
-- direct (vérifié par le test 044), comme private.push_subscriptions qui, elle,
-- est dans private.
--
-- Nouvelles valeurs d'enum : Postgres ne sait pas les retirer ; le retour
-- arrière reconstruit les deux types à l'identique (35 et 17 valeurs) et
-- REFUSE de s'exécuter si le journal contient un événement passkey_backup_*,
-- s'il existe un compteur passkey_backup_change ou une sauvegarde par passkey
-- (la supprimer en silence priverait un compte d'un moyen de récupération).
-- Les valeurs ajoutées ne sont utilisées que dans private.auth_attempt_policy
-- (créée sans analyse du corps, comme en 5b, 6, 7b-1, 8a et 8b-1) et dans des
-- corps plpgsql (résolus à l'exécution).
--
-- Retour arrière : supabase/rollbacks/20261210090000_passkey_backups.sql
-- Tests : supabase/tests/044_passkey_backups.test.sql (pgTAP), et listes
-- fermées dans 022.
-- ADR : docs/adr/0032-sauvegarde-des-cles-par-passkey.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Valeurs d'enum, règles de limitation, liste fermée
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'passkey_backup_registered';
alter type audit.audit_action add value 'passkey_backup_removed';
alter type audit.audit_action add value 'passkey_backup_delivered';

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
  '(refusés par public.record_auth_event), sans identifiant de passkey ni enveloppe.';

alter type private.auth_attempt_action add value 'passkey_backup_change';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil (par '
  'phrase ou par passkey, key_backup_delivery), '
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
  'passkey (passkey_backup_change, par compte, tenu en base, et par IP, compté par l''action serveur).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements, les fichiers déposés et les sauvegardes par passkey, ou '
  'couple compte et type d''alerte pour les alertes de sécurité) ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées) :
--   - passkey_backup_change, par compte : 10 enregistrements ou retraits par
--     24 h, puis verrou de 24 h (la 10e opération est permise et déclenche le
--     verrou : private.consume_account_attempt). Pourquoi 10 : au plus
--     5 passkeys par compte ; en ajouter 5 puis en retirer 5 tient dans la
--     journée. Au-delà, c'est une session (volée ou boguée) qui martèle les
--     sauvegardes et les emails d'alerte. Verrou de 24 h d'emblée : budget
--     journalier, comme pseudo_change et key_backup_delivery ;
--   - passkey_backup_change, par IP : 30 par 24 h, verrou d'1 h doublé
--     jusqu'à 24 h (une IP partagée par un foyer ne doit pas être bloquée une
--     journée d'emblée), compté par l'action serveur avant chaque appel.
-- Pourquoi en base pour le compte : la règle vaut quel que soit le client de
-- la fonction, comme set_pseudo et send_contact_invitation.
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
      ('passkey_backup_change', 'ip', 30, interval '24 hours', interval '1 hour', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('passkey_backup_change', 'ip') en lecture et
-- comptage (l'action serveur, avant chaque enregistrement ou retrait), jamais
-- en effacement. Le compteur par compte est tenu en base (register et remove)
-- et n'y figure pas : une action serveur ne peut ni l'effacer ni le gonfler.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email ni passkey_backup_change.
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
  'notification_settings et passkey_backup_change par IP seulement ; media_upload et security_email par '
  'compte seulement) ou pour l''effacement (p_for_clear = true ; device_verification par compte compris ; '
  'jamais media_upload, security_email ni passkey_backup_change). Jamais contact_invitation_email (retirée) '
  'ni item_upload. Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Domaines : identifiant de passkey, enveloppe v1
-- -----------------------------------------------------------------------------

-- Identifiant de passkey (rawId WebAuthn de 16 à 1023 octets) en base64url
-- sans remplissage : 22 à 1364 caractères de [A-Za-z0-9_-], la règle exacte de
-- CREDENTIAL_ID_PATTERN (packages/crypto/src/passkey-backup.ts).
-- Pourquoi la longueur à part : les expressions régulières de Postgres
-- refusent une borne de répétition supérieure à 255 (« invalid repetition
-- count(s) ») ; {22,1364} est donc écrit `+` et char_length. En Postgres, « $ »
-- ne tolère pas de saut de ligne final (même règle que public.pseudo).
-- Pourquoi un domaine : une seule définition pour la colonne et pour la
-- validation de l'argument de public.register_passkey_backup (cast dans un
-- bloc d'exception, 22023 neutre), comme public.pseudo et private.push_endpoint.
-- Pourquoi dans public : il type une colonne d'une table de public (comme
-- public.sealed_calendar_title) ; il n'ouvre aucun accès.
create domain public.passkey_credential_id as text
  constraint passkey_credential_id_length_check check (char_length(value) between 22 and 1364)
  constraint passkey_credential_id_format_check check (value ~ '^[A-Za-z0-9_-]+$');

comment on domain public.passkey_credential_id is
  'Identifiant d''une passkey (rawId WebAuthn, 16 à 1023 octets) en base64url sans remplissage : 22 à 1364 '
  'caractères de [A-Za-z0-9_-] (CREDENTIAL_ID_PATTERN de packages/crypto, ADR 0032).';
comment on constraint passkey_credential_id_length_check on domain public.passkey_credential_id is
  '22 à 1364 caractères (16 à 1023 octets en base64url).';
comment on constraint passkey_credential_id_format_check on domain public.passkey_credential_id is
  'Alphabet base64url seulement ([A-Za-z0-9_-]), sans remplissage ni espace.';

-- Enveloppe v1 (packages/crypto, createPasskeyKeyBackup) : version (1 octet,
-- valeur 1), nonce XChaCha20-Poly1305 (24), clés chiffrées (32 + 32 + 64),
-- étiquette (16) = 169 octets (PASSKEY_BACKUP_ENVELOPE_BYTES). La base refuse
-- ce que restorePasskeyKeyBackup refuserait d'emblée. CASE : get_byte
-- échouerait sur une valeur vide (même règle que
-- user_key_backups_encrypted_private_key_backup_check).
-- Pourquoi NULL renvoie NULL (accepté par le CHECK) : un domaine applique son
-- CHECK aux valeurs nulles aussi, et une variable plpgsql de ce type naît
-- NULL ; un `else false` la refuserait dès sa déclaration. La colonne, elle,
-- est NOT NULL.
create domain public.passkey_backup_envelope as bytea
  constraint passkey_backup_envelope_check check (
    case
      when value is null then null
      when octet_length(value) = 169 then get_byte(value, 0) = 1
      else false
    end
  );

comment on domain public.passkey_backup_envelope is
  'Enveloppe v1 d''une sauvegarde par passkey (ADR 0032) : 169 octets exactement (version = 1, nonce '
  'XChaCha20-Poly1305 de 24 octets, clés privées chiffrées, étiquette de 16 octets), comme '
  'PASSKEY_BACKUP_ENVELOPE_BYTES de packages/crypto.';
comment on constraint passkey_backup_envelope_check on domain public.passkey_backup_envelope is
  '169 octets exactement, premier octet (version du format) égal à 1.';

-- -----------------------------------------------------------------------------
-- 3. Table : public.user_key_passkey_backups
-- -----------------------------------------------------------------------------

-- Une ligne = « la passkey credential_id du compte user_id sait déchiffrer
-- les clés privées du jeu user_key_id ».
--
-- Dénormalisation assumée de user_id (déductible de user_key_id par
-- public.user_keys) : les deux invariants métier portent sur le COMPTE, quel
-- que soit le jeu de clés visé : une passkey n'a qu'une ligne par compte
-- (UNIQUE (user_id, credential_id)) et un compte en a au plus 5, y compris
-- celles périmées par une rotation. La clé étrangère COMPOSITE
-- (user_id, user_key_id) → user_keys (user_id, id) garantit que les deux
-- colonnes restent cohérentes (le jeu appartient au compte), comme
-- contacts_contact_id_verified_key_id_fkey (4c).
--
-- Suppression : ON DELETE CASCADE depuis user_keys, donc depuis la
-- suppression du compte (auth.users → profiles → user_keys), comme
-- user_key_backups. Après une rotation (superseded_at posé, ligne de
-- user_keys conservée), les lignes restent, PÉRIMÉES (ADR 0032, D3) : listées
-- comme telles, jamais remises, réenregistrables pour le jeu actif.
--
-- Pas de clé étrangère directe vers public.profiles : la composite l'implique
-- (user_keys.user_id → profiles), et la cascade passe par user_keys.
-- Aucun droit pour les rôles de l'API : lecture et écriture par les fonctions
-- de la section 4 seulement.
create table public.user_key_passkey_backups (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  user_key_id uuid not null,
  credential_id public.passkey_credential_id not null,
  envelope public.passkey_backup_envelope not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz,
  constraint user_key_passkey_backups_pkey primary key (id),
  constraint user_key_passkey_backups_user_id_user_key_id_fkey foreign key (user_id, user_key_id)
    references public.user_keys (user_id, id) on delete cascade,
  constraint user_key_passkey_backups_user_id_credential_id_key unique (user_id, credential_id),
  constraint user_key_passkey_backups_updated_at_check check (updated_at >= created_at),
  constraint user_key_passkey_backups_last_used_at_check check (last_used_at is null or last_used_at >= created_at)
);

comment on table public.user_key_passkey_backups is
  'Sauvegardes chiffrées des clés privées par passkey (ADR 0032, D3) : pour une passkey d''un compte, '
  'l''enveloppe des clés privées d''un jeu de clés, chiffrée avec une clé tirée de la sortie PRF de la passkey, '
  'jamais connue du serveur. Au plus 5 par compte ; seules celles du jeu de clés actif sont remises. RLS '
  'activée, aucun droit pour anon, authenticated ni service_role : écrite et lue par '
  'public.register_passkey_backup, remove_passkey_backup, list_passkey_backups et deliver_passkey_backup '
  'seulement.';
comment on column public.user_key_passkey_backups.id is 'Identifiant UUID v7 de la sauvegarde par passkey.';
comment on column public.user_key_passkey_backups.user_id is
  'Compte propriétaire (public.user_keys.user_id, par la clé étrangère composite). Dénormalisé : porte '
  'l''unicité d''une passkey par compte et le plafond de 5, qui valent quel que soit le jeu de clés visé.';
comment on column public.user_key_passkey_backups.user_key_id is
  'Jeu de clés dont l''enveloppe contient les clés privées (public.user_keys.id, du même compte). Valable '
  'seulement tant que ce jeu est actif (superseded_at NULL) : périmée après une rotation.';
comment on column public.user_key_passkey_backups.credential_id is
  'Identifiant de la passkey (rawId WebAuthn en base64url), donnée associée de l''enveloppe. Pas un secret, '
  'mais jamais journalisé (le journal ne garde que id).';
comment on column public.user_key_passkey_backups.envelope is
  'Enveloppe chiffrée v1 (169 octets) : version, nonce XChaCha20-Poly1305, clés privées chiffrées, étiquette. '
  'Données associées : lueur/passkey-backup/v1|<compte>|<passkey>. Jamais renvoyée ailleurs que par '
  'public.deliver_passkey_backup, jamais journalisée.';
comment on column public.user_key_passkey_backups.created_at is
  'Date du premier enregistrement de cette passkey pour ce compte (UTC, heure du serveur).';
comment on column public.user_key_passkey_backups.updated_at is
  'Date du dernier remplacement de l''enveloppe ou du jeu de clés (UTC), maintenue par le trigger set_updated_at '
  '(déclenché par ces seules colonnes : une remise, qui ne pose que last_used_at, ne la change pas).';
comment on column public.user_key_passkey_backups.last_used_at is
  'Date de la dernière remise de l''enveloppe à un appareil (UTC, public.deliver_passkey_backup), NULL si '
  'jamais utilisée. Conservée quand l''enveloppe est remplacée (dernier usage de la passkey).';
comment on constraint user_key_passkey_backups_pkey on public.user_key_passkey_backups is
  'Clé primaire (UUID v7).';
comment on constraint user_key_passkey_backups_user_id_user_key_id_fkey on public.user_key_passkey_backups is
  'Le jeu de clés appartient au compte (cible : user_keys_user_id_id_key) ; suppression en cascade avec le jeu '
  'de clés, donc avec le compte.';
comment on constraint user_key_passkey_backups_user_id_credential_id_key on public.user_key_passkey_backups is
  'Une passkey n''a qu''une sauvegarde par compte (réenregistrer remplace l''enveloppe).';
comment on constraint user_key_passkey_backups_updated_at_check on public.user_key_passkey_backups is
  'Le dernier remplacement n''est pas antérieur au premier enregistrement.';
comment on constraint user_key_passkey_backups_last_used_at_check on public.user_key_passkey_backups is
  'La dernière remise n''est pas antérieure au premier enregistrement.';

-- Requêtes servies par l'index unique user_key_passkey_backups_user_id_credential_id_key
-- (user_id en tête) :
--   - `where user_id = $1 and credential_id = $2` de register (`on conflict`),
--     remove et deliver_passkey_backup ;
--   - `where user_id = $1` : plafond de 5 (register) et liste
--     (list_passkey_backups) ;
--   - vérification de la clé étrangère composite (user_id, user_key_id) à la
--     suppression d'un jeu de clés (`where user_id = $1 and user_key_id = $2`) :
--     l'index trouve les lignes du compte (5 au plus), le filtre sur
--     user_key_id porte sur ces seules lignes.
-- Pourquoi aucun index de plus : le plafond de 5 lignes par compte rend un
-- index (user_id, user_key_id) sans gain mesurable, pour un coût d'écriture.

create trigger set_updated_at
  before update of envelope, user_key_id on public.user_key_passkey_backups
  for each row execute function private.set_updated_at();

alter table public.user_key_passkey_backups enable row level security;
revoke all on table public.user_key_passkey_backups from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Fonctions (service_role)
-- -----------------------------------------------------------------------------

-- 4.1 Enregistrement : public.register_passkey_backup
--
-- Appelée par l'action serveur « Ajouter une passkey » (Réglages → Sécurité,
-- et fin de l'inscription APRÈS public.mark_device_verified : l'appareil doit
-- être vérifié), après la cérémonie WebAuthn et createPasskeyKeyBackup sur
-- l'appareil, le contrôle Zod et le compteur passkey_backup_change par IP ;
-- elle envoie ensuite l'email d'alerte sans contenu (ADR 0032, D3).
--
-- Contrôles, dans cet ordre (chaque refus est une exception, toute la
-- transaction est annulée, compteur compris) :
--   1. 22023 « paramètres invalides » : argument NULL, identifiant hors de
--      public.passkey_credential_id, enveloppe hors de
--      public.passkey_backup_envelope (message neutre, sans écho) ;
--   2. 42501 « opération non autorisée » : p_session_id n'est pas une session
--      vivante du compte liée à un appareil actif ET vérifié
--      (private.session_has_verified_device) ;
--   3. 40001 « jeu de clés périmé » : p_user_key_id n'est pas le jeu de clés
--      ACTIF du compte (rotation entre-temps, jeu d'un autre compte ou
--      inconnu : même erreur, rien n'est révélé) ;
--   4. 23514 « nombre maximal de passkeys atteint », HINT
--      « lueur_passkey_backup_limit » : nouvelle passkey alors que le compte
--      en a déjà 5 (périmées comprises) ;
--   5. 23514 « trop de modifications des passkeys », sans HINT : compteur
--      passkey_backup_change du compte verrouillé (10 par 24 h).
--
-- Passkey déjà enregistrée pour ce compte : l'enveloppe et le jeu de clés
-- sont REMPLACÉS (upsert sur (user_id, credential_id)), created_at et
-- last_used_at conservés. Pourquoi permettre le remplacement plutôt que
-- refuser (23505) :
--   - c'est le chemin naturel après une rotation des clés : la passkey est
--     la même, seule l'enveloppe change ; un refus imposerait retrait puis
--     ajout, deux opérations comptées et deux événements pour un seul geste ;
--   - il n'ouvre rien de plus qu'un retrait suivi d'un ajout, permis aux
--     mêmes conditions (appareil vérifié, même compteur, journal, email
--     d'alerte) : une session qui écraserait une enveloppe par une enveloppe
--     inutilisable pourrait tout aussi bien la retirer ;
--   - un remplacement ne compte pas dans le plafond de 5 (même passkey).
-- Chaque appel accepté est compté et journalisé (passkey_backup_registered,
-- cible : la ligne), remplacement compris.
--
-- Concurrence : verrou du profil (FOR NO KEY UPDATE), pris avant le comptage
-- des passkeys : deux enregistrements simultanés du même compte ne dépassent
-- pas 5. Il ne bloque ni les clés étrangères des autres tables (FOR KEY
-- SHARE) ni les lectures. Puis le jeu de clés actif FOR SHARE : une rotation
-- concurrente (mise à la retraite du jeu) attend la fin de l'enregistrement,
-- dont la ligne apparaîtra alors périmée, jamais remise.
--
-- SECURITY DEFINER : écrit public.user_key_passkey_backups, private.auth_attempts
-- et le journal, sur lesquels service_role n'a aucun droit. VOLATILE.
create function public.register_passkey_backup(
  p_user_id uuid,
  p_session_id uuid,
  p_credential_id text,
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
  v_credential_id public.passkey_credential_id;
  v_envelope public.passkey_backup_envelope;
  v_backup_id uuid;
  v_count integer;
begin
  if p_user_id is null or p_session_id is null or p_credential_id is null
    or p_envelope is null or p_user_key_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Format par les domaines (une seule règle) : 22023 neutre plutôt que 23514
  -- avec le nom de la contrainte.
  begin
    v_credential_id := p_credential_id;
    v_envelope := p_envelope;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1 from public.profiles as p where p.user_id = p_user_id for no key update;

  perform 1
  from public.user_keys as k
  where k.id = p_user_key_id
    and k.user_id = p_user_id
    and k.superseded_at is null
  for share;
  if not found then
    raise exception 'jeu de clés périmé' using errcode = 'serialization_failure';
  end if;

  -- Ligne existante verrouillée AVANT le compteur : même ordre que
  -- remove_passkey_backup et deliver_passkey_backup (ligne, puis compteur),
  -- donc pas d'interblocage entre un remplacement et un retrait ou une
  -- remise simultanés (relecture de sécurité 0032, N5).
  select b.id
  into v_backup_id
  from public.user_key_passkey_backups as b
  where b.user_id = p_user_id
    and b.credential_id = v_credential_id
  for update;

  if v_backup_id is null then
    select count(*)
    into v_count
    from public.user_key_passkey_backups as b
    where b.user_id = p_user_id;

    if v_count >= 5 then
      raise exception 'nombre maximal de passkeys atteint'
        using errcode = 'check_violation', hint = 'lueur_passkey_backup_limit';
    end if;
  end if;

  -- Contrôle et comptage atomiques (verrou de ligne du compteur).
  if not private.consume_account_attempt('passkey_backup_change', p_user_id) then
    raise exception 'trop de modifications des passkeys' using errcode = 'check_violation';
  end if;

  insert into public.user_key_passkey_backups as b (user_id, user_key_id, credential_id, envelope)
  values (p_user_id, p_user_key_id, v_credential_id, v_envelope)
  on conflict on constraint user_key_passkey_backups_user_id_credential_id_key do update
    set user_key_id = excluded.user_key_id,
        envelope = excluded.envelope
  returning b.id into v_backup_id;

  -- Journal sans identifiant de passkey ni enveloppe.
  perform private.record_audit_event('passkey_backup_registered', p_user_id, v_backup_id);
end;
$$;

comment on function public.register_passkey_backup(uuid, uuid, text, bytea, uuid) is
  'Enregistre (ou remplace, pour une passkey déjà enregistrée) l''enveloppe chiffrée p_envelope de la passkey '
  'p_credential_id du compte p_user_id, pour son jeu de clés actif p_user_key_id (action serveur, service_role '
  'seulement, RPC PostgREST ; ADR 0032, D3), depuis la session p_session_id. Erreurs : 22023 argument NULL ou '
  'hors format ; 42501 session non liée à un appareil actif et vérifié du compte ; 40001 p_user_key_id n''est '
  'pas le jeu actif du compte ; 23514 HINT lueur_passkey_backup_limit : 5 passkeys déjà enregistrées ; 23514 '
  'sans HINT : 10 enregistrements ou retraits par 24 h atteints (passkey_backup_change). Remplacement : '
  'created_at et last_used_at conservés, sans effet sur le plafond. Journalise passkey_backup_registered.';

revoke all on function public.register_passkey_backup(uuid, uuid, text, bytea, uuid) from public, anon, authenticated;
grant execute on function public.register_passkey_backup(uuid, uuid, text, bytea, uuid) to service_role;

-- 4.2 Retrait : public.remove_passkey_backup
--
-- Appelée par l'action serveur « Retirer » de l'écran de gestion (Réglages →
-- Sécurité), après le compteur passkey_backup_change par IP. La passkey
-- elle-même reste dans le trousseau de l'utilisateur ; seule l'enveloppe
-- disparaît du serveur, et avec elle la récupération par cette passkey.
--
-- Contrôles : 22023 argument NULL ; 42501 appareil vérifié (même garde que
-- l'enregistrement). Idempotente : une passkey inconnue de ce compte (jamais
-- enregistrée, déjà retirée, ou identifiant mal formé, qui ne peut être en
-- table) ne fait rien, sans erreur, sans comptage ni journal. Sinon, 23514
-- « trop de modifications des passkeys » si le compteur passkey_backup_change
-- du compte est verrouillé ; puis retrait et journal
-- (passkey_backup_removed, cible : la ligne retirée).
-- Pourquoi ne compter que les retraits effectifs : un appel sans effet
-- n'écrit rien (ni ligne, ni journal, ni email) ; le martèlement de l'API est
-- borné par le compteur par IP de l'action serveur. Pourquoi un retrait
-- effectif est limité (ADR 0032, D3) : il déclenche une écriture et un
-- événement ; borné par les ajouts, il reste dans le même budget journalier.
--
-- SECURITY DEFINER : écrit la table, le compteur et le journal. VOLATILE.
create function public.remove_passkey_backup(
  p_user_id uuid,
  p_session_id uuid,
  p_credential_id text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_backup_id uuid;
begin
  if p_user_id is null or p_session_id is null or p_credential_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Verrou de la ligne : un retrait et un remplacement simultanés de la même
  -- passkey sont traités l'un après l'autre.
  select b.id
  into v_backup_id
  from public.user_key_passkey_backups as b
  where b.user_id = p_user_id
    and b.credential_id = p_credential_id
  for update;

  if not found then
    return;
  end if;

  if not private.consume_account_attempt('passkey_backup_change', p_user_id) then
    raise exception 'trop de modifications des passkeys' using errcode = 'check_violation';
  end if;

  delete from public.user_key_passkey_backups as b where b.id = v_backup_id;

  perform private.record_audit_event('passkey_backup_removed', p_user_id, v_backup_id);
end;
$$;

comment on function public.remove_passkey_backup(uuid, uuid, text) is
  'Retire la sauvegarde par passkey p_credential_id du compte p_user_id (action serveur, service_role seulement, '
  'RPC PostgREST ; ADR 0032, D3), depuis la session p_session_id. Erreurs : 22023 argument NULL ; 42501 '
  'session non liée à un appareil actif et vérifié du compte ; 23514 10 enregistrements ou retraits par 24 h '
  'atteints (passkey_backup_change). Idempotente : passkey inconnue de ce compte, sans erreur ni comptage ni '
  'journal ; ne touche jamais la sauvegarde d''un autre compte. Journalise passkey_backup_removed.';

revoke all on function public.remove_passkey_backup(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.remove_passkey_backup(uuid, uuid, text) to service_role;

-- 4.3 Liste : public.list_passkey_backups
--
-- Appelée par l'écran de gestion des passkeys (Réglages → Sécurité) depuis un
-- appareil vérifié : la gestion d'un moyen de récupération est une opération
-- sensible (42501 sinon, même garde que l'enregistrement). Renvoie, par date
-- d'enregistrement puis identifiant, chaque passkey du compte avec ses dates
-- et for_active_key_set : vrai si son enveloppe vise le jeu de clés actif,
-- faux si elle est périmée par une rotation (à réenregistrer ou retirer).
-- JAMAIS l'enveloppe : elle ne sert qu'à la remise (deliver_passkey_backup).
-- Le client fait correspondre credential_id aux passkeys de son trousseau
-- (nom affiché par le navigateur).
-- SECURITY DEFINER : lit la table, sans droit pour service_role. STABLE :
-- lecture seule (PostgREST l'exécute en transaction en lecture seule).
create function public.list_passkey_backups(p_user_id uuid, p_session_id uuid)
returns table (
  credential_id text,
  created_at timestamptz,
  last_used_at timestamptz,
  for_active_key_set boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  return query
  select b.credential_id::text,
         b.created_at,
         b.last_used_at,
         k.superseded_at is null
  from public.user_key_passkey_backups as b
  join public.user_keys as k on k.id = b.user_key_id and k.user_id = b.user_id
  where b.user_id = p_user_id
  order by b.created_at, b.credential_id;
end;
$$;

comment on function public.list_passkey_backups(uuid, uuid) is
  'Liste les sauvegardes par passkey du compte p_user_id (écran de gestion, action serveur, service_role '
  'seulement, RPC PostgREST ; ADR 0032, D3), depuis la session p_session_id : (credential_id, created_at, '
  'last_used_at, for_active_key_set), par created_at puis credential_id ; for_active_key_set est faux pour '
  'une enveloppe périmée par une rotation. Jamais l''enveloppe. Erreurs : 22023 argument NULL ; 42501 session '
  'non liée à un appareil actif et vérifié du compte.';

revoke all on function public.list_passkey_backups(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_passkey_backups(uuid, uuid) to service_role;

-- 4.4 Remise : public.deliver_passkey_backup
--
-- Nouvel appareil (ou application installée sur iPhone, ADR 0031) : « Retrouver
-- mes clés avec ma passkey ». Le client obtient d'une passkey découvrable
-- (sans liste d'identifiants) l'identifiant réellement utilisé et la sortie
-- PRF ; l'action serveur demande l'enveloppe de CETTE passkey, le client la
-- déchiffre, signe le défi, et l'action serveur appelle
-- public.mark_device_verified (parcours de 3c, inchangé).
--
-- Conditions IDENTIQUES à public.deliver_key_backup (ADR 0032, D3), dans le
-- même ordre et avec les mêmes erreurs :
--   - appelant : l'action serveur (service_role), après ses propres contrôles
--     (compteur key_backup_delivery par IP, email au titulaire) ;
--   - appareil résolu en base à partir de la session (N3) : session existante
--     du compte, liée à un appareil non révoqué, vérifié OU NON (c'est un
--     appareil qui cherche justement à prouver qu'il détient les clés) ;
--     sinon P0002 « appareil introuvable » (session inconnue, d'un autre
--     compte, appareil révoqué ou détaché : même erreur) ;
--   - limite de remises : le MÊME compteur que la phrase,
--     key_backup_delivery par compte (5 par 24 h) : alterner phrase et
--     passkey ne double pas le budget ; verrouillé : 23514 « trop de remises
--     de sauvegarde », que la passkey existe ou non ;
--   - absente : P0002 « sauvegarde introuvable », exactement la réponse de
--     deliver_key_backup sans sauvegarde, pour une passkey inconnue du
--     compte, d'un autre compte, mal formée, ou dont l'enveloppe vise un jeu
--     de clés remplacé (en plus de deliver_key_backup : seule l'enveloppe du
--     jeu ACTIF est remise) ; non comptée, comme deliver_key_backup.
-- En plus : last_used_at = now() sur la ligne remise ; journal
-- passkey_backup_delivered (auteur : le compte, cible : l'appareil, comme
-- key_backup_delivered), sans identifiant de passkey ni enveloppe.
--
-- Différence volontaire de mise en oeuvre, pas de règle : le comptage passe par
-- private.consume_account_attempt (contrôle et comptage atomiques sous verrou
-- de ligne) au lieu de record_auth_attempt après auth_attempt_retry_after, qui
-- laisserait passer une remise concurrente au moment où le verrou se pose.
-- Une remise refusée à ce moment-là renvoie la même erreur 23514.
--
-- Pourquoi c'est acceptable, comme pour la phrase : l'enveloppe n'est
-- déchiffrable qu'avec la sortie PRF de la passkey (256 bits), qui ne quitte
-- jamais l'authentificateur ; la remettre à un appareil enregistré par une
-- session authentifiée ne donne rien sans la passkey.
--
-- SECURITY DEFINER : lit la table et auth.sessions, écrit le compteur, le
-- journal et last_used_at. VOLATILE.
create function public.deliver_passkey_backup(
  p_user_id uuid,
  p_session_id uuid,
  p_credential_id text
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
  v_backup_id uuid;
  -- Sujet du compteur : SHA-256 de l'identifiant du compte (32 octets), le
  -- même que deliver_key_backup et private.consume_account_attempt.
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
begin
  if p_user_id is null or p_session_id is null or p_credential_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Même résolution que deliver_key_backup (N3).
  select d.id
  into v_device_id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
  for update of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  if private.auth_attempt_retry_after('key_backup_delivery', 'identifier', v_subject_hash) is not null then
    raise exception 'trop de remises de sauvegarde' using errcode = 'check_violation';
  end if;

  -- Enveloppe de cette passkey, pour le jeu de clés ACTIF du compte.
  select b.id
  into v_backup_id
  from public.user_key_passkey_backups as b
  join public.user_keys as k on k.id = b.user_key_id and k.user_id = b.user_id
  where b.user_id = p_user_id
    and b.credential_id = p_credential_id
    and k.superseded_at is null
  for update of b;

  if not found then
    raise exception 'sauvegarde introuvable' using errcode = 'no_data_found';
  end if;

  if not private.consume_account_attempt('key_backup_delivery', p_user_id) then
    raise exception 'trop de remises de sauvegarde' using errcode = 'check_violation';
  end if;

  perform private.record_audit_event('passkey_backup_delivered', p_user_id, v_device_id);

  -- Enveloppe renvoyée à l'action serveur seulement ; jamais journalisée.
  return query
  with used as (
    update public.user_key_passkey_backups as b
    set last_used_at = now()
    where b.id = v_backup_id
    returning b.user_key_id as used_user_key_id, b.envelope as used_envelope
  )
  select u.used_user_key_id, u.used_envelope::bytea
  from used as u;
end;
$$;

comment on function public.deliver_passkey_backup(uuid, uuid, text) is
  'Remet l''enveloppe chiffrée de la passkey p_credential_id du compte p_user_id, pour son jeu de clés actif, '
  'à l''appareil lié à la session p_session_id (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0032, D3) : renvoie (user_key_id, envelope). Mêmes conditions que public.deliver_key_backup : 22023 '
  'argument NULL ; P0002 « appareil introuvable » (session inconnue, d''un autre compte, appareil révoqué ou '
  'détaché ; appareil vérifié ou non) ; 23514 remises verrouillées (compteur key_backup_delivery du compte, '
  'commun avec la phrase : 5 par 24 h) ; P0002 « sauvegarde introuvable » pour une passkey inconnue, d''un '
  'autre compte ou périmée (non comptée). Pose last_used_at ; journalise passkey_backup_delivered (cible : '
  'l''appareil), sans contenu.';

revoke all on function public.deliver_passkey_backup(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.deliver_passkey_backup(uuid, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Commentaires mis à jour (objets existants)
-- -----------------------------------------------------------------------------

comment on function public.deliver_key_backup(uuid, uuid) is
  'Remet la sauvegarde chiffrée du jeu de clés actif à l''appareil lié à la session p_session_id du '
  'compte (action serveur, service_role seulement), pour l''ajout d''un appareil (3c). Appareil '
  'introuvable (session inconnue, d''un autre compte, appareil révoqué ou détaché) : P0002 ; '
  'au plus 5 remises par 24 h et par compte (23514), budget commun avec public.deliver_passkey_backup '
  '(compteur key_backup_delivery) ; journalise key_backup_delivered (sans contenu).';

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation, '
  'public.create_item, public.replace_item_media, public.authorize_item_delivery, '
  'public.register_passkey_backup, public.remove_passkey_backup et public.deliver_passkey_backup (aucun '
  'EXECUTE).';

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts, '
  'des calendriers et des items, par public.set_notification_preferences, '
  'public.register_push_subscription, public.remove_push_subscription, public.register_passkey_backup, '
  'public.remove_passkey_backup et public.list_passkey_backups (aucun EXECUTE).';
