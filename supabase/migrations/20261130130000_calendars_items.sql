-- =============================================================================
-- Migration 20261130130000_calendars_items
--
-- But (étape 5b, ADR 0015) : SCHÉMA des calendriers, des items (photos
-- programmées), de leurs clés enveloppées et du bucket de stockage des
-- fichiers chiffrés. Les écrans et les actions serveur viennent en 5c, la
-- révélation (Edge Function, URL signée de 60 s) à l'étape 6.
--   1. Journal et limites : huit événements de audit.audit_action
--      (calendar_created, calendar_title_changed, calendar_deleted,
--      calendar_recipient_added, calendar_recipient_removed, item_created,
--      item_replaced, item_deleted) et deux opérations de
--      private.auth_attempt_action : item_upload (par compte, tenu en base,
--      300 items créés ou remplacés par 24 h) et calendar_change (par IP,
--      compté par les actions serveur de 5c avant chaque écriture), avec
--      leurs règles et la liste fermée des enveloppes ;
--   2. types : enums media_type, audience_type, calendar_visibility,
--      item_status ; domaines des valeurs du format cryptographique v1
--      (titre scellé de 304 octets, signature de 64, empreinte de 32, clé
--      enveloppée de 80, taille d'enveloppe de média, reveal_local à la
--      seconde entière) ;
--   3. tables public.calendars, public.calendar_recipients, public.items,
--      public.item_keys, avec leurs triggers de règles (gel compris) ;
--   4. accès : private.can_access_item (LA règle d'accès au contenu d'un
--      item), private.item_is_open_for_any_recipient (LA règle du gel), RLS
--      en lecture seule pour authenticated depuis un appareil vérifié, et
--      public.calendar_item_slots (cases d'un calendrier, ouvertes ou non) ;
--   5. écritures UNIQUEMENT par dix fonctions public SECURITY DEFINER
--      réservées à service_role (actions serveur de 5c) ;
--   6. bucket privé « item-media » (aucune politique sur storage.objects).
--
-- Écarts à l'ADR 0015, choisis ici et consignés dans docs/DATA_MODEL.md :
--   - les identifiants du calendrier et de l'item sont FOURNIS par le client
--     (UUID v7 vérifié en base) : le client signe le titre avec l'identifiant
--     du calendrier, et lie le chiffré et la signature d'un item à son
--     identifiant (ADR 0007) AVANT d'appeler le serveur ;
--   - item_keys porte item_revision, avec une clé étrangère composite vers
--     items (id, revision) en ON UPDATE RESTRICT : une clé enveloppée d'une
--     révision remplacée ne peut pas survivre au remplacement (la base
--     l'impose, pas seulement la fonction) ;
--   - le gel ne dépend PAS de la présence des clés d'un destinataire (voir
--     private.item_is_open_for_any_recipient) : sinon supprimer les clés
--     avant de modifier l'item suffirait à contourner le trigger ;
--   - public.calendar_item_slots est une enveloppe SECURITY INVOKER d'une
--     fonction SECURITY DEFINER de private (règle « SECURITY DEFINER dans
--     private » pour toute fonction exécutable par authenticated, comme la
--     vue contact_profiles en 4a) ;
--   - calendar_recipients a un updated_at : ses lignes changent à chaque
--     renommage (nouvelle copie scellée du titre).
--
-- Codes d'erreur des fonctions d'écriture (messages neutres, sans écho) :
-- 22023 paramètres invalides ; 42501 session sans appareil vérifié ; P0002
-- objet introuvable (inconnu, d'un autre compte ou supprimé : même message) ;
-- 23514 plafond ou compteur ; 40001 données périmées (révision ou ensemble
-- des destinataires changés depuis la lecture du client : recharger et
-- recommencer) ; 55000 case déjà ouverte (gel) ou envoi incomplet
-- (mark_item_uploaded).
--
-- Nouvelles valeurs d'enum : comme les précédentes (20261130100000 à
-- 20261130120000), Postgres ne sait pas les retirer ; le retour arrière
-- reconstruit les deux types à l'identique et REFUSE de s'exécuter si le
-- journal contient un des huit événements, s'il existe un compteur item_upload
-- ou calendar_change, ou si le bucket contient un fichier. Les valeurs ajoutées
-- ne sont utilisées que dans des corps plpgsql (résolus à l'exécution) et dans
-- private.auth_attempt_policy, créée sans analyse du corps.
--
-- Retour arrière : supabase/rollbacks/20261130130000_calendars_items.sql
-- Tests : supabase/tests/032_calendars_items.test.sql,
-- 033_calendars_items_access.test.sql, 034_item_media_storage.test.sql et
-- 035_calendars_items_security.test.sql (pgTAP), et compléments dans 008,
-- 009 et 022.
-- ADR : docs/adr/0015-calendriers-items-stockage.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Journal et limites de débit
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'calendar_created';
alter type audit.audit_action add value 'calendar_title_changed';
alter type audit.audit_action add value 'calendar_deleted';
alter type audit.audit_action add value 'calendar_recipient_added';
alter type audit.audit_action add value 'calendar_recipient_removed';
alter type audit.audit_action add value 'item_created';
alter type audit.audit_action add value 'item_replaced';
alter type audit.audit_action add value 'item_deleted';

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
  'l''item) : étape 5b, écrits par les fonctions des calendriers seulement, sans titre, date ni contenu.';

alter type private.auth_attempt_action add value 'item_upload';
alter type private.auth_attempt_action add value 'calendar_change';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'emails d''invitation reçus et les items créés ou remplacés) ou ip.';

-- Règles des nouvelles opérations (les autres lignes sont inchangées) :
--   - item_upload, par compte : 300 items créés ou remplacés par 24 h, puis
--     verrou de 24 h (ADR 0015). Pourquoi 300 : un calendrier de l'Avent
--     compte 24 cases ; une personne qui en prépare plusieurs pour sa famille,
--     et remplace quelques photos, reste loin de 300. Au-delà, l'usage
--     ressemble à un remplissage du stockage. Comptée EN BASE par
--     public.create_item et public.replace_item_media (comme pseudo_change) :
--     une action serveur ne peut ni l'effacer ni la gonfler. Une création
--     refusée plus loin (transaction annulée) n'est pas comptée ;
--   - item_upload, par IP : aucune enveloppe ne l'atteint (hors liste fermée) ;
--     règle déclarée aux mêmes valeurs parce que private.record_auth_attempt
--     lit la règle en `into strict` (le test 007 vérifie chaque couple) ;
--   - calendar_change, par IP : 1000 écritures par 24 h, verrou d'1 h doublé
--     à chaque récidive, plafonné à 24 h (comme contact_change). Compté par
--     l'action serveur (public.consume_auth_attempt) avant CHACUNE des dix
--     fonctions d'écriture. Pourquoi 1000 : 300 items par 24 h coûtent 600
--     appels (création et confirmation de l'envoi), plus quelques dizaines
--     pour les calendriers et les destinataires ; la marge couvre un foyer
--     derrière une même IP. La limite vise le martèlement de l'API ;
--   - calendar_change, par compte : règle déclarée (invariant), jamais
--     atteinte (hors liste fermée).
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
      ('contact_invitation_email', 'identifier', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation_email', 'ip', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_change', 'identifier', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('contact_change', 'ip', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_upload', 'identifier', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_upload', 'ip', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('calendar_change', 'identifier', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('calendar_change', 'ip') en lecture et
-- comptage, jamais en effacement. item_upload n'y figure pas : il est tenu en
-- base par create_item et replace_item_media.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload ni
        -- calendar_change.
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
  '(p_for_clear = false ; contact_invitation, contact_change et calendar_change par IP seulement) ou pour '
  'l''effacement (p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation, '
  'public.create_item et public.replace_item_media (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Types
-- -----------------------------------------------------------------------------

-- Une seule valeur pour media_type, audience_type et calendar_visibility
-- (ADR 0015) : les valeurs futures (vidéo, abonnés, public…) s'ajouteront par
-- ALTER TYPE ADD VALUE sans rien casser, et ne pas les déclarer maintenant
-- évite qu'une ligne les utilise avant que leurs règles d'accès existent.
create type public.media_type as enum ('photo');

comment on type public.media_type is
  'Type de média d''un item (specs, section 5) : photo seulement en V1 (JPEG ou WebP après traitement sur '
  'l''appareil). Valeur signée par l''expéditeur (ADR 0007). Vidéo et message vocal viendront avec un format '
  'chiffré v2 (secretstream).';

create type public.audience_type as enum ('direct');

comment on type public.audience_type is
  'Audience d''un item (specs, 8 ter) : direct seulement en V1 (les destinataires du calendrier, chacun avec '
  'sa clé enveloppée). Abonnés, acheteurs et public viendront avec la monétisation, par private.can_access_item.';

create type public.calendar_visibility as enum ('private');

comment on type public.calendar_visibility is
  'Visibilité d''un calendrier (specs, section 6 et 8 ter) : private seulement en V1 (propriétaire et '
  'destinataires). public est réservé aux publications futures.';

-- pending : l'item est déclaré (empreintes, tailles, clés), ses fichiers ne
-- sont pas encore confirmés dans le stockage ; visible de son expéditeur
-- seulement. ready : fichiers présents aux tailles annoncées.
create type public.item_status as enum ('pending', 'ready');

comment on type public.item_status is
  'État d''envoi d''un item : pending (déclaré, fichiers non confirmés ; visible de l''expéditeur seul, jamais '
  'accessible à un destinataire) ou ready (fichiers présents dans le stockage aux tailles annoncées, '
  'public.mark_item_uploaded). Un remplacement repasse l''item en pending.';

-- Domaines des valeurs du format cryptographique v1 (ADR 0007, ADR 0015,
-- DATA_MODEL.md « Contraintes du format cryptographique ») : la base refuse ce
-- que @lueur/crypto refuserait de toute façon. Pourquoi des domaines plutôt
-- que des CHECK par colonne : une seule définition pour plusieurs colonnes et
-- pour la validation des arguments des fonctions (cast dans un bloc
-- d'exception, 22023 neutre, comme public.pseudo dans les contacts).
create domain public.sealed_calendar_title as bytea
  constraint sealed_calendar_title_check check (octet_length(value) = 304);

comment on domain public.sealed_calendar_title is
  'Titre de calendrier scellé pour un membre (crypto_box_seal) : 256 octets de titre rempli (2 octets de '
  'longueur, UTF-8, zéros) + 48 octets de scellé = 304 octets exactement. Le serveur n''apprend pas la longueur '
  'du titre (ADR 0015).';

create domain public.ed25519_signature as bytea
  constraint ed25519_signature_check check (octet_length(value) = 64);

comment on domain public.ed25519_signature is
  'Signature Ed25519 : 64 octets exactement. Stockée, jamais vérifiée par la base (aucune primitive '
  'cryptographique hors packages/crypto) ; vérifiée par le client avant tout usage.';

create domain public.blake2b_256_digest as bytea
  constraint blake2b_256_digest_check check (octet_length(value) = 32);

comment on domain public.blake2b_256_digest is
  'Empreinte BLAKE2b-256 d''un fichier chiffré : 32 octets exactement (ADR 0007). Signée par l''expéditeur ; '
  'vérifiée par le destinataire avant de déchiffrer ; non recalculée par le serveur.';

create domain public.wrapped_item_key as bytea
  constraint wrapped_item_key_check check (octet_length(value) = 80);

comment on domain public.wrapped_item_key is
  'Clé de contenu d''un item enveloppée pour un destinataire (crypto_box_seal d''une clé de 32 octets) : '
  '80 octets exactement (ADR 0007).';

-- Enveloppe de média v1 (packages/crypto/src/media.ts) : 1 octet de version,
-- 24 de nonce, le contenu (0 à 25 Mio : le chiffrement accepte un contenu vide)
-- et 16 d'étiquette. Minimum 41, maximum 25 × 1024 × 1024 + 41 = 26 214 441.
-- La même borne est la taille maximale d'un fichier du bucket item-media.
create domain public.media_envelope_size as bigint
  constraint media_envelope_size_check check (value between 41 and 26214441);

comment on domain public.media_envelope_size is
  'Taille en octets d''une enveloppe de média chiffrée v1 : 41 (contenu vide : version, nonce de 24 octets, '
  'étiquette de 16) à 26 214 441 (25 Mio de contenu + 41), comme MAX_MEDIA_ENVELOPE_BYTES de @lueur/crypto '
  'et la limite du bucket item-media.';

-- reveal_local est signé sous la forme AAAA-MM-JJTHH:MM:SS : une fraction de
-- seconde ne pourrait pas être reconstruite par le client pour vérifier la
-- signature. Plage plausible : 2020 inclus à 2101 exclu (ADR 0015).
create domain public.reveal_local_timestamp as timestamp without time zone
  constraint reveal_local_timestamp_check check (
    value = date_trunc('second', value)
    and value >= timestamp '2020-01-01 00:00:00'
    and value < timestamp '2101-01-01 00:00:00'
  );

comment on domain public.reveal_local_timestamp is
  'Date de révélation flottante (sans fuseau), à la seconde entière (forme signée AAAA-MM-JJTHH:MM:SS), de '
  '2020-01-01 inclus à 2101-01-01 exclu. Interprétée dans le fuseau effectif de chaque destinataire '
  '(private.can_access_item).';

-- -----------------------------------------------------------------------------
-- 3. Règles à un seul endroit
-- -----------------------------------------------------------------------------

-- Identifiants fournis par le client (calendrier, item) : UUID v7 canonique
-- (version 7, variante RFC 9562), comme ceux de private.uuid_generate_v7().
-- Pourquoi le client les fournit : il signe le titre avec l'identifiant du
-- calendrier, et lie le chiffré et la signature d'un item à son identifiant
-- (ADR 0007), avant le premier appel au serveur.
create function private.is_uuid_v7(p_id uuid)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
$$;

comment on function private.is_uuid_v7(uuid) is
  'Vrai si l''identifiant est un UUID de version 7 et de variante RFC 9562. Utilisée par les contraintes '
  'calendars_id_check et items_id_check et par les fonctions qui reçoivent un identifiant du client. '
  'Interne (aucun EXECUTE).';

revoke all on function private.is_uuid_v7(uuid) from public, anon, authenticated;

-- Plafonds anti-abus (ADR 0015), à un seul endroit (fonctions et tests).
create function private.max_active_calendars()
returns integer
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 50;
$$;

comment on function private.max_active_calendars() is
  'Nombre maximal de calendriers actifs (non supprimés) par compte : 50. Interne (aucun EXECUTE).';

revoke all on function private.max_active_calendars() from public, anon, authenticated;

create function private.max_calendar_recipients()
returns integer
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 30;
$$;

comment on function private.max_calendar_recipients() is
  'Nombre maximal de destinataires par calendrier : 30. Interne (aucun EXECUTE).';

revoke all on function private.max_calendar_recipients() from public, anon, authenticated;

create function private.max_calendar_items()
returns integer
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 200;
$$;

comment on function private.max_calendar_items() is
  'Nombre maximal d''items par calendrier (en attente compris) : 200. Interne (aucun EXECUTE).';

revoke all on function private.max_calendar_items() from public, anon, authenticated;

-- Nom du bucket et chemin d'un fichier : écrits une seule fois, ici. Pas de
-- colonne storage_path (ADR 0015, 3NF) : le chemin se déduit de
-- l'identifiant, de la révision et du rôle. La révision dans le chemin fait
-- qu'un remplacement n'écrase jamais l'ancien fichier (purgé ensuite).
-- uuid::text renvoie la forme canonique en minuscules.
create function private.item_media_bucket()
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 'item-media'::text;
$$;

comment on function private.item_media_bucket() is
  'Identifiant du bucket privé des fichiers chiffrés des items : item-media. Interne (aucun EXECUTE).';

revoke all on function private.item_media_bucket() from public, anon, authenticated;

create function private.item_media_object_name(
  p_calendar_id uuid,
  p_item_id uuid,
  p_revision integer,
  p_part text
)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_part in ('photo', 'thumbnail')
      then p_calendar_id::text || '/' || p_item_id::text || '/' || p_revision::text || '/' || p_part
  end;
$$;

comment on function private.item_media_object_name(uuid, uuid, integer, text) is
  'Chemin d''un fichier chiffré dans le bucket item-media : {calendar_id}/{item_id}/{revision}/photo ou '
  '.../thumbnail (UUID en minuscules) ; NULL pour un autre rôle. Aucun nom ni métadonnée lisible. Les actions '
  'serveur de 5c construisent le même chemin. Interne (aucun EXECUTE).';

revoke all on function private.item_media_object_name(uuid, uuid, integer, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. Calendriers
-- -----------------------------------------------------------------------------

-- Titre scellé PAR MEMBRE (ADR 0015) : la copie du propriétaire est ici, celle
-- de chaque destinataire dans sa ligne de calendar_recipients ; chaque copie
-- dépend du seul couple (calendrier, membre) (3NF). title_revision est commun
-- à toutes les copies : il est signé dans chacune.
-- Pourquoi title_revision en integer (1 à 2 147 483 647) alors que le format
-- signe un entier non signé de 32 bits : la moitié positive suffit largement
-- (un renommage par appel, sous limite de débit), sans type plus large.
-- Suppression LOGIQUE (deleted_at, specs 8 bis) : le calendrier disparaît
-- pour ses destinataires, ses items deviennent inaccessibles ; la purge
-- définitive (lignes et fichiers) viendra à l'étape 8.
create table public.calendars (
  id uuid not null default private.uuid_generate_v7(),
  owner_id uuid not null,
  owner_sealed_title public.sealed_calendar_title not null,
  owner_title_signature public.ed25519_signature not null,
  title_revision integer not null default 1,
  visibility public.calendar_visibility not null default 'private',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint calendars_pkey primary key (id),
  -- Suppression du compte : ses calendriers disparaissent (avec destinataires,
  -- items et clés, en cascade).
  constraint calendars_owner_id_fkey foreign key (owner_id)
    references public.profiles (user_id) on delete cascade,
  -- Clé candidate redondante avec la clé primaire, exigée comme cible des clés
  -- étrangères composites de calendar_recipients et items (« ce calendrier
  -- appartient à ce compte »).
  constraint calendars_id_owner_id_key unique (id, owner_id),
  constraint calendars_id_check check (private.is_uuid_v7(id)),
  constraint calendars_title_revision_check check (title_revision >= 1),
  constraint calendars_deleted_at_check check (deleted_at is null or deleted_at >= created_at)
);

comment on table public.calendars is
  'Calendriers (étape 5b, ADR 0015) : propriétaire, titre scellé pour le propriétaire et sa signature, '
  'révision du titre, visibilité, suppression logique. Écrits uniquement par les fonctions service_role '
  '(public.create_calendar, set_calendar_title, delete_calendar). Lisibles par le propriétaire, et par les '
  'destinataires tant que le calendrier n''est pas supprimé, depuis un appareil vérifié. Le titre en clair '
  'n''existe jamais côté serveur.';
comment on column public.calendars.id is
  'Identifiant UUID v7 du calendrier, fourni par le client (il le signe avec le titre) et vérifié '
  '(calendars_id_check) ; défaut private.uuid_generate_v7().';
comment on column public.calendars.owner_id is
  'Propriétaire (public.profiles.user_id), ON DELETE CASCADE. Seul expéditeur des items en V1.';
comment on column public.calendars.owner_sealed_title is
  'Copie du titre scellée pour le propriétaire (304 octets, domaine public.sealed_calendar_title).';
comment on column public.calendars.owner_title_signature is
  'Signature Ed25519 du propriétaire sur sa copie (domaine lueur/calendar-title/v1 : calendrier, propriétaire, '
  'révision du titre, membre, empreinte BLAKE2b-256 du scellé), vérifiée par le client avant d''ouvrir le scellé.';
comment on column public.calendars.title_revision is
  'Révision du titre, commune à toutes les copies et signée dans chacune : 1 à la création, + 1 à chaque '
  'renommage (trigger). Le client retient la plus haute révision vue.';
comment on column public.calendars.visibility is
  'Visibilité (public.calendar_visibility) : private en V1 ; immuable (trigger).';
comment on column public.calendars.created_at is 'Date de création (UTC, heure du serveur, imposée par trigger).';
comment on column public.calendars.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';
comment on column public.calendars.deleted_at is
  'Suppression logique (UTC, heure du serveur, imposée par trigger), NULL si actif. Définitive : un calendrier '
  'supprimé ne change plus ; purge à l''étape 8.';
comment on constraint calendars_id_owner_id_key on public.calendars is
  'Clé candidate (id, owner_id), redondante avec la clé primaire : cible des clés étrangères composites '
  'calendar_recipients_calendar_id_owner_id_fkey et items_calendar_id_sender_id_fkey.';

-- Requêtes servies : la liste des calendriers d'un compte (RLS
-- calendars_select_owner, `where owner_id = auth.uid()`), le plafond des
-- calendriers actifs (public.create_calendar, `where owner_id = $1 and
-- deleted_at is null`) et la clé étrangère owner_id (cascade).
create index calendars_owner_id_idx on public.calendars (owner_id);

comment on index public.calendars_owner_id_idx is
  'Liste et plafond des calendriers d''un compte, clé étrangère owner_id (suppression en cascade).';

-- Règles imposées à tous les rôles, propriétaire de la base compris :
--   - insertion : révision 1, non supprimé, dates du serveur ;
--   - un calendrier supprimé ne change plus ;
--   - id, owner_id, visibility immuables ;
--   - suppression logique : seule deleted_at change, datée par le serveur ;
--   - renommage : les deux colonnes du titre et la révision changent
--     ensemble, révision + 1 exactement ; sans nouvelle révision, le titre ne
--     change pas.
-- Pas de SECURITY DEFINER : le trigger n'écrit que la ligne en cours.
create function private.calendars_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.title_revision := 1;
    new.deleted_at := null;
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if old.deleted_at is not null
    or new.id is distinct from old.id
    or new.owner_id is distinct from old.owner_id
    or new.visibility is distinct from old.visibility then
    raise exception 'modification du calendrier non permise' using errcode = 'insufficient_privilege';
  end if;

  if new.deleted_at is not null then
    if new.title_revision is distinct from old.title_revision
      or new.owner_sealed_title is distinct from old.owner_sealed_title
      or new.owner_title_signature is distinct from old.owner_title_signature then
      raise exception 'modification du calendrier non permise' using errcode = 'insufficient_privilege';
    end if;
    new.deleted_at := now();
    return new;
  end if;

  if new.title_revision = old.title_revision then
    if new.owner_sealed_title is distinct from old.owner_sealed_title
      or new.owner_title_signature is distinct from old.owner_title_signature then
      raise exception 'modification du calendrier non permise' using errcode = 'insufficient_privilege';
    end if;
  elsif new.title_revision is distinct from old.title_revision + 1 then
    raise exception 'modification du calendrier non permise' using errcode = 'insufficient_privilege';
  end if;

  return new;
end;
$$;

comment on function private.calendars_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.calendars (tous les rôles) : à l''insertion, révision 1, non '
  'supprimé, dates du serveur ; ensuite id, owner_id et visibility immuables, calendrier supprimé figé, '
  'suppression logique datée par le serveur sans autre changement, renommage par révision + 1 exactement '
  '(42501 sinon).';

revoke all on function private.calendars_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.calendars
  for each row execute function private.calendars_apply_rules();

create trigger set_updated_at
  before update on public.calendars
  for each row execute function private.set_updated_at();

-- -----------------------------------------------------------------------------
-- 5. Destinataires des calendriers
-- -----------------------------------------------------------------------------

-- Destinataire = contact, imposé EN BASE (ADR 0015) par deux clés étrangères
-- composites, d'où la duplication assumée d'owner_id (même raisonnement que
-- contacts en 4c : c'est elle qui permet la contrainte) :
--   - (calendar_id, owner_id) → calendars (id, owner_id) : owner_id est bien
--     le propriétaire du calendrier ;
--   - (owner_id, recipient_id) → contacts (owner_id, contact_id) en CASCADE :
--     retirer un contact (dans un sens ou l'autre : les deux lignes de
--     contacts disparaissent ensemble) le retire des calendriers de l'autre,
--     et ses clés d'items disparaissent avec lui (trigger ci-dessous).
-- recipient_id référence donc profiles par contacts.contact_id (suppression du
-- compte en cascade) : pas de clé étrangère directe, redondante.
create table public.calendar_recipients (
  calendar_id uuid not null,
  owner_id uuid not null,
  recipient_id uuid not null,
  sealed_title public.sealed_calendar_title not null,
  title_signature public.ed25519_signature not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint calendar_recipients_pkey primary key (calendar_id, recipient_id),
  constraint calendar_recipients_calendar_id_owner_id_fkey foreign key (calendar_id, owner_id)
    references public.calendars (id, owner_id) on delete cascade,
  constraint calendar_recipients_owner_id_recipient_id_fkey foreign key (owner_id, recipient_id)
    references public.contacts (owner_id, contact_id) on delete cascade,
  constraint calendar_recipients_recipient_id_owner_id_check check (recipient_id <> owner_id)
);

comment on table public.calendar_recipients is
  'Destinataires d''un calendrier (étape 5b, ADR 0015), forcément des contacts du propriétaire (clé étrangère '
  'composite vers contacts, en cascade), avec leur copie scellée du titre et la signature du propriétaire. '
  'Écrits uniquement par public.add_calendar_recipient, remove_calendar_recipient et set_calendar_title '
  '(service_role). Le propriétaire lit toutes les lignes de ses calendriers ; un destinataire SA seule ligne '
  '(les destinataires ne se voient pas entre eux), d''un calendrier non supprimé, depuis un appareil vérifié.';
comment on column public.calendar_recipients.calendar_id is
  'Calendrier (public.calendars.id) ; avec owner_id, clé étrangère composite ON DELETE CASCADE.';
comment on column public.calendar_recipients.owner_id is
  'Propriétaire du calendrier. Duplication assumée de calendars.owner_id : elle porte les deux clés étrangères '
  'composites (propriétaire réel du calendrier, destinataire contact de ce propriétaire).';
comment on column public.calendar_recipients.recipient_id is
  'Destinataire : contact du propriétaire (contacts.contact_id, ON DELETE CASCADE), différent du propriétaire.';
comment on column public.calendar_recipients.sealed_title is
  'Copie du titre scellée pour ce destinataire, à la révision calendars.title_revision (304 octets).';
comment on column public.calendar_recipients.title_signature is
  'Signature Ed25519 du propriétaire sur la copie de ce destinataire (domaine lueur/calendar-title/v1).';
comment on column public.calendar_recipients.created_at is
  'Date d''ajout du destinataire (UTC, heure du serveur, imposée par trigger).';
comment on column public.calendar_recipients.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger : nouvelle copie du titre à chaque renommage.';
comment on constraint calendar_recipients_owner_id_recipient_id_fkey on public.calendar_recipients is
  'Destinataire = contact du propriétaire. ON DELETE CASCADE : retirer le contact (ou supprimer un des deux '
  'comptes) retire le destinataire, et ses clés d''items par trigger.';

-- Requêtes servies par la clé primaire (calendar_id, recipient_id) : la liste
-- et le nombre des destinataires d'un calendrier, « ce compte est-il
-- destinataire ? » (private.current_user_is_calendar_recipient, fonctions),
-- et la clé étrangère composite vers calendars (cascade, `where calendar_id =
-- $1 and owner_id = $2`, par le préfixe). Index ci-dessous, requêtes servies :
-- les calendriers reçus (RLS calendar_recipients_select_self, `where
-- recipient_id = auth.uid()`) et la clé étrangère composite vers contacts
-- (retrait d'un contact, `where owner_id = $1 and recipient_id = $2`).
create index calendar_recipients_recipient_id_owner_id_idx
  on public.calendar_recipients (recipient_id, owner_id);

comment on index public.calendar_recipients_recipient_id_owner_id_idx is
  'Calendriers reçus par un compte, clé étrangère composite vers contacts (retrait d''un contact, cascade).';

-- Règles imposées à tous les rôles : dates du serveur à l'insertion ; ensuite
-- seule la copie du titre (et sa signature) change.
create function private.calendar_recipients_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if new.calendar_id is distinct from old.calendar_id
    or new.owner_id is distinct from old.owner_id
    or new.recipient_id is distinct from old.recipient_id then
    raise exception 'un destinataire ne change que par sa copie du titre' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function private.calendar_recipients_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.calendar_recipients (tous les rôles) : dates du serveur à '
  'l''insertion ; ensuite calendar_id, owner_id et recipient_id immuables (42501).';

revoke all on function private.calendar_recipients_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.calendar_recipients
  for each row execute function private.calendar_recipients_apply_rules();

create trigger set_updated_at
  before update on public.calendar_recipients
  for each row execute function private.set_updated_at();

-- -----------------------------------------------------------------------------
-- 6. Items
-- -----------------------------------------------------------------------------

-- Une photo programmée. Écarts aux specs (section 6) : pas de storage_path
-- (chemin déduit, private.item_media_object_name), pas de signature (une par
-- destinataire dans item_keys, ADR 0007) ; deux fichiers (photo et miniature
-- chiffrées à part), d'où deux empreintes et deux tailles ; status pour
-- l'envoi en deux temps (ADR 0015).
-- Expéditeur = propriétaire en V1 : clé étrangère composite (calendar_id,
-- sender_id) → calendars (id, owner_id). Des expéditeurs multiples relâcheront
-- cette contrainte par une migration additive.
create table public.items (
  id uuid not null default private.uuid_generate_v7(),
  calendar_id uuid not null,
  sender_id uuid not null,
  revision integer not null default 1,
  reveal_local public.reveal_local_timestamp not null,
  media_type public.media_type not null,
  audience_type public.audience_type not null default 'direct',
  status public.item_status not null default 'pending',
  photo_hash public.blake2b_256_digest not null,
  thumbnail_hash public.blake2b_256_digest not null,
  photo_size public.media_envelope_size not null,
  thumbnail_size public.media_envelope_size not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint items_pkey primary key (id),
  constraint items_calendar_id_sender_id_fkey foreign key (calendar_id, sender_id)
    references public.calendars (id, owner_id) on delete cascade,
  -- Clé candidate redondante avec la clé primaire, cible de la clé étrangère
  -- item_keys_item_id_item_revision_fkey (« cette clé est celle de la
  -- révision actuelle »).
  constraint items_id_revision_key unique (id, revision),
  constraint items_id_check check (private.is_uuid_v7(id)),
  constraint items_revision_check check (revision >= 1)
);

comment on table public.items is
  'Items (étape 5b, ADR 0015) : une photo programmée d''un calendrier. Le serveur ne connaît que des '
  'identifiants, une date flottante, des empreintes et des tailles : photo et miniature sont chiffrées sur '
  'l''appareil et stockées dans le bucket item-media ({calendar_id}/{item_id}/{revision}/photo et /thumbnail). '
  'Écrits uniquement par les fonctions service_role (create_item, mark_item_uploaded, replace_item_media, '
  'delete_item). Lisibles par l''expéditeur ; par un destinataire seulement si private.can_access_item '
  '(item prêt, case ouverte dans son fuseau effectif), depuis un appareil vérifié. Les cases fermées se lisent '
  'par public.calendar_item_slots (identifiant, date, type, état). Gel : remplacement et retrait refusés dès que '
  'la case est ouverte pour un destinataire actuel (trigger apply_rules).';
comment on column public.items.id is
  'Identifiant UUID v7 de l''item, fourni par le client (lié au chiffré et signé, ADR 0007) et vérifié '
  '(items_id_check) ; défaut private.uuid_generate_v7().';
comment on column public.items.calendar_id is
  'Calendrier (public.calendars.id) ; avec sender_id, clé étrangère composite ON DELETE CASCADE.';
comment on column public.items.sender_id is
  'Expéditeur : en V1, le propriétaire du calendrier (clé étrangère composite vers calendars (id, owner_id)).';
comment on column public.items.revision is
  'Révision du contenu : 1 à la création, + 1 à chaque remplacement (trigger) ; signée et liée au chiffré. '
  'Le client retient la plus haute révision vue et refuse une révision plus ancienne.';
comment on column public.items.reveal_local is
  'Date de révélation flottante (sans fuseau, à la seconde, domaine public.reveal_local_timestamp), signée ; '
  'interprétée dans le fuseau effectif de chaque destinataire, avec l''heure du serveur. Immuable.';
comment on column public.items.media_type is 'Type de média (public.media_type), signé ; immuable.';
comment on column public.items.audience_type is
  'Audience (public.audience_type) : direct en V1 (les destinataires du calendrier) ; immuable.';
comment on column public.items.status is
  'État d''envoi (public.item_status) : pending à la création et après un remplacement, ready après la '
  'confirmation des fichiers (public.mark_item_uploaded).';
comment on column public.items.photo_hash is
  'Empreinte BLAKE2b-256 de la photo chiffrée (32 octets), signée ; vérifiée par le destinataire avant de '
  'déchiffrer, non recalculée par le serveur.';
comment on column public.items.thumbnail_hash is
  'Empreinte BLAKE2b-256 de la miniature chiffrée (32 octets), signée.';
comment on column public.items.photo_size is
  'Taille annoncée de la photo chiffrée (octets), vérifiée dans le stockage à la confirmation de l''envoi.';
comment on column public.items.thumbnail_size is
  'Taille annoncée de la miniature chiffrée (octets), vérifiée dans le stockage à la confirmation de l''envoi.';
comment on column public.items.created_at is 'Date de création (UTC, heure du serveur, imposée par trigger).';
comment on column public.items.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';
comment on constraint items_id_revision_key on public.items is
  'Clé candidate (id, revision), redondante avec la clé primaire : cible de la clé étrangère '
  'item_keys_item_id_item_revision_fkey.';

-- Requêtes servies : les cases d'un calendrier dans l'ordre des dates
-- (private.calendar_item_slots, `where calendar_id = $1 order by
-- reveal_local`), le plafond d'items par calendrier (`count(*) where
-- calendar_id = $1`), la suppression des clés d'un destinataire retiré
-- (`where calendar_id = $1`) et la clé étrangère composite vers calendars
-- (cascade, `where calendar_id = $1 and sender_id = $2`, par le préfixe ;
-- sender_id est unique par calendrier en V1). Pas d'index sur sender_id seul :
-- aucune requête ne liste les items d'un expéditeur hors d'un calendrier.
create index items_calendar_id_reveal_local_idx on public.items (calendar_id, reveal_local);

comment on index public.items_calendar_id_reveal_local_idx is
  'Cases d''un calendrier par date, plafond d''items, clés d''un destinataire retiré, clé étrangère composite '
  'vers calendars (cascade).';

-- -----------------------------------------------------------------------------
-- 7. Clés d'items
-- -----------------------------------------------------------------------------

-- Une ligne par destinataire et une pour l'expéditeur (ADR 0007) : clé de
-- contenu enveloppée et signature de l'expéditeur POUR CE DESTINATAIRE
-- (item, révision, date, empreintes, clé enveloppée de ce destinataire). Un
-- destinataire n'a besoin que de sa propre ligne.
-- item_revision (écart à l'ADR 0015, choisi ici) : duplication assumée de
-- items.revision, qui porte la clé étrangère composite (item_id,
-- item_revision) → items (id, revision). ON UPDATE RESTRICT : la révision d'un
-- item ne peut changer que si les clés de l'ancienne révision ont été
-- supprimées ; une clé d'une révision remplacée ne peut donc jamais être
-- servie avec la nouvelle (la base l'impose, pas seulement la fonction).
create table public.item_keys (
  item_id uuid not null,
  item_revision integer not null,
  recipient_id uuid not null,
  wrapped_key public.wrapped_item_key not null,
  signature public.ed25519_signature not null,
  created_at timestamptz not null default now(),
  constraint item_keys_pkey primary key (item_id, recipient_id),
  constraint item_keys_item_id_item_revision_fkey foreign key (item_id, item_revision)
    references public.items (id, revision) on update restrict on delete cascade,
  -- Suppression du compte du destinataire : ses clés disparaissent.
  constraint item_keys_recipient_id_fkey foreign key (recipient_id)
    references public.profiles (user_id) on delete cascade
);

comment on table public.item_keys is
  'Clés de contenu enveloppées et signées (étape 5b, ADR 0007 et 0015) : une ligne par destinataire actuel du '
  'calendrier et une pour l''expéditeur, pour la révision actuelle de l''item. Écrites uniquement par '
  'public.create_item, replace_item_media et add_item_keys (service_role) ; supprimées avec l''item, au '
  'remplacement, au retrait du destinataire (trigger) ou à la suppression de son compte. Chacun lit SA ligne, '
  'seulement si private.can_access_item, depuis un appareil vérifié. Immuables.';
comment on column public.item_keys.item_id is
  'Item (public.items.id) ; avec item_revision, clé étrangère composite ON DELETE CASCADE.';
comment on column public.item_keys.item_revision is
  'Révision de l''item pour laquelle la clé a été enveloppée et signée. Duplication assumée de items.revision : '
  'elle porte la clé étrangère composite en ON UPDATE RESTRICT (aucune clé d''une révision remplacée).';
comment on column public.item_keys.recipient_id is
  'Destinataire de la clé (public.profiles.user_id, ON DELETE CASCADE) : l''expéditeur de l''item ou un '
  'destinataire actuel du calendrier (trigger).';
comment on column public.item_keys.wrapped_key is
  'Clé de contenu enveloppée pour ce destinataire (crypto_box_seal, 80 octets).';
comment on column public.item_keys.signature is
  'Signature Ed25519 de l''expéditeur pour ce destinataire (item, révision, calendrier, expéditeur, date, type, '
  'empreintes, clé enveloppée), vérifiée par le client avant tout déchiffrement.';
comment on column public.item_keys.created_at is 'Date de création (UTC, heure du serveur, imposée par trigger).';
comment on constraint item_keys_item_id_item_revision_fkey on public.item_keys is
  'La clé est celle de la révision actuelle : (item_id, item_revision) → items (id, revision). ON UPDATE '
  'RESTRICT : changer la révision exige d''avoir supprimé les clés de l''ancienne ; ON DELETE CASCADE avec l''item.';

-- Requêtes servies par la clé primaire (item_id, recipient_id) : « la clé de
-- ce destinataire pour cet item » (private.can_access_item, RLS), les clés
-- d'un item (remplacement, clé étrangère composite vers items par le préfixe
-- item_id). Index ci-dessous, requêtes servies : les clés d'un compte (RLS
-- item_keys_select_own, `where recipient_id = auth.uid()`), la clé étrangère
-- recipient_id (suppression du compte) et la suppression des clés d'un
-- destinataire retiré d'un calendrier.
create index item_keys_recipient_id_idx on public.item_keys (recipient_id);

comment on index public.item_keys_recipient_id_idx is
  'Clés d''un compte, clé étrangère recipient_id (cascade), clés d''un destinataire retiré d''un calendrier.';

-- -----------------------------------------------------------------------------
-- 8. Accès : can_access_item et gel
-- -----------------------------------------------------------------------------

-- LA règle d'accès au contenu d'un item (clés enveloppées, empreintes,
-- révision), specs section 5 et 8 ter, ADR 0015. Vraie si l'item est prêt,
-- son calendrier n'est pas supprimé, et :
--   - p_user_id est l'expéditeur ; ou
--   - p_user_id est destinataire ACTUEL du calendrier, possède sa ligne
--     item_keys, et l'heure du serveur (now()) atteint l'INSTANT
--     reveal_local lu dans SON fuseau effectif (private.effective_timezone :
--     règle des 24 h).
-- Jamais l'heure de l'appareil. Demain : abonnement actif ou achat, ici
-- seulement. L'Edge Function de révélation (étape 6) l'appellera aussi.
-- SECURITY DEFINER : lit profiles (fuseau d'un autre compte), calendar_recipients
-- et item_keys au-delà de la RLS. AUCUN EXECUTE pour les clients : avec un
-- p_user_id quelconque, elle dirait si un autre compte a ouvert une case (et
-- donc son fuseau). La RLS passe par private.current_user_can_access_item.
create function private.can_access_item(p_user_id uuid, p_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.items as i
    join public.calendars as c on c.id = i.calendar_id
    where i.id = p_item_id
      and i.status = 'ready'
      and c.deleted_at is null
      and (
        i.sender_id = p_user_id
        or exists (
          select 1
          from public.calendar_recipients as r
          join public.item_keys as k on k.item_id = i.id and k.recipient_id = r.recipient_id
          join public.profiles as p on p.user_id = r.recipient_id
          where r.calendar_id = i.calendar_id
            and r.recipient_id = p_user_id
            -- Instants comparés, et non heures murales (passage à l'heure
            -- d'hiver) : reveal_local est converti UNE fois en instant dans le
            -- fuseau effectif. Une heure répétée prend sa seconde occurrence ;
            -- une heure inexistante (heure d'été) prend le décalage d'avant le
            -- changement (02:30 à Paris devient 03:30 CEST) ; l'ouverture est
            -- ainsi un instant unique, et une case ouverte ne se referme jamais
            -- pendant l'heure répétée (comparer `now() AT TIME ZONE fuseau` à
            -- reveal_local la refermait 30 minutes, test 035).
            and now() >= (i.reveal_local at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))
        )
      )
  );
$$;

comment on function private.can_access_item(uuid, uuid) is
  'Seule règle d''accès au contenu d''un item (specs 5 et 8 ter, ADR 0015) : vrai si l''item est ready, son '
  'calendrier non supprimé, et p_user_id est l''expéditeur, ou un destinataire actuel du calendrier qui possède '
  'sa clé et pour qui now() (heure du serveur) atteint l''instant reveal_local AT TIME ZONE son fuseau effectif '
  '(private.effective_timezone ; heure répétée : seconde occurrence). SECURITY DEFINER, STABLE. Aucun EXECUTE pour les clients (oracle sur le fuseau d''autrui) : '
  'la RLS passe par private.current_user_can_access_item ; l''étape 6 l''exposera à service_role.';

revoke all on function private.can_access_item(uuid, uuid) from public, anon, authenticated;

-- Version de la règle pour la RLS : le compte de la requête seulement.
-- SECURITY DEFINER pour pouvoir appeler private.can_access_item (sans EXECUTE
-- pour authenticated). Ne révèle que l'accès de l'appelant lui-même ; false
-- sans distinction pour un item inconnu ou inaccessible.
create function private.current_user_can_access_item(p_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.can_access_item((select auth.uid()), p_item_id);
$$;

comment on function private.current_user_can_access_item(uuid) is
  'private.can_access_item pour le compte de la requête (auth.uid()) : utilisée par la RLS de items et '
  'item_keys. False sans distinction pour un item inconnu ou inaccessible. SECURITY DEFINER, STABLE.';

revoke all on function private.current_user_can_access_item(uuid) from public, anon;
grant execute on function private.current_user_can_access_item(uuid) to authenticated;

-- LA règle du gel (specs section 5, « Modification et retrait d'une photo ») :
-- vrai dès que la case est ouverte pour au moins un destinataire ACTUEL du
-- calendrier, c'est-à-dire pour le fuseau effectif le plus en avance parmi
-- eux. L'item doit être prêt (un item en attente n'a jamais été lisible par
-- personne) et son calendrier non supprimé (et existant : pendant la
-- suppression en cascade d'un calendrier ou d'un compte, la ligne du
-- calendrier a déjà disparu, la fonction renvoie false et la cascade passe).
-- Pourquoi elle ne demande PAS que le destinataire ait sa clé (différence
-- assumée avec can_access_item) : le trigger de gel s'évalue au moment de la
-- modification ; si la règle dépendait des clés, supprimer d'abord les clés
-- suffirait à le contourner. Conséquence, prudente : un destinataire ajouté
-- dont les clés ne sont pas encore déposées compte déjà pour le gel.
-- Un destinataire retiré ne compte plus (« destinataire actuel », ADR 0015).
-- SECURITY DEFINER (fuseaux des destinataires) ; aucun EXECUTE : appelée par
-- les fonctions d'écriture, le trigger des items et calendar_item_slots.
-- VOLATILE et non STABLE : clock_timestamp() change pendant la requête ;
-- déclarer la fonction STABLE autoriserait le planificateur à réutiliser un
-- résultat calculé plus tôt.
create function private.item_is_open_for_any_recipient(p_item_id uuid)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.items as i
    join public.calendars as c on c.id = i.calendar_id
    join public.calendar_recipients as r on r.calendar_id = i.calendar_id
    join public.profiles as p on p.user_id = r.recipient_id
    where i.id = p_item_id
      and i.status = 'ready'
      and c.deleted_at is null
      -- clock_timestamp() et non now() (relecture 5b, N2) : now() est l'heure du
      -- début de la transaction ; une écriture qui a attendu un verrou pendant
      -- que la date passait verrait encore la case fermée. Pour le gel, le sens
      -- prudent est « gelé plus tôt ». can_access_item garde now() : une erreur
      -- y va dans le sens du refus.
      -- Instants comparés, comme dans can_access_item (heure d'hiver).
      and pg_catalog.clock_timestamp() >= (i.reveal_local at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))
  );
$$;

comment on function private.item_is_open_for_any_recipient(uuid) is
  'Règle du gel (specs 5, ADR 0015) : vrai si l''item est ready, son calendrier non supprimé, et clock_timestamp() atteint '
  'l''instant reveal_local AT TIME ZONE le fuseau effectif d''au moins un destinataire actuel (fuseau le plus '
  'en avance). Ne '
  'dépend pas des clés (sinon supprimer les clés contournerait le gel). SECURITY DEFINER, VOLATILE '
  '(clock_timestamp(), relecture 5b, N2). Interne (aucun EXECUTE).';

revoke all on function private.item_is_open_for_any_recipient(uuid) from public, anon, authenticated;

-- Le compte de la requête est-il destinataire de ce calendrier ? Sert la
-- politique calendars_select_recipient. Pourquoi une fonction SECURITY
-- DEFINER plutôt qu'une sous-requête : la politique des destinataires lit
-- calendars (calendrier non supprimé) ; une sous-requête sur
-- calendar_recipients dans la politique de calendars ferait boucler
-- l'expansion des politiques (« infinite recursion detected in policy »).
-- Ne répond que pour auth.uid().
create function private.current_user_is_calendar_recipient(p_calendar_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.calendar_recipients as r
    where r.calendar_id = p_calendar_id
      and r.recipient_id = (select auth.uid())
  );
$$;

comment on function private.current_user_is_calendar_recipient(uuid) is
  'Vrai si le compte de la requête (auth.uid()) est destinataire du calendrier. Utilisée par la politique '
  'calendars_select_recipient (SECURITY DEFINER : évite la récursion entre les politiques de calendars et '
  'calendar_recipients). STABLE.';

revoke all on function private.current_user_is_calendar_recipient(uuid) from public, anon;
grant execute on function private.current_user_is_calendar_recipient(uuid) to authenticated;

-- Règles des items, pour tous les rôles (défense en profondeur : seules les
-- fonctions SECURITY DEFINER écrivent la table) :
--   - insertion : révision 1, en attente, dates du serveur ;
--   - id, calendar_id, sender_id, reveal_local, media_type, audience_type
--     immuables (tous signés, ou liés au chemin des fichiers) ;
--   - même révision : seule la confirmation de l'envoi (pending → ready, sans
--     autre changement) est permise ;
--   - révision + 1 exactement : remplacement du contenu (empreintes, tailles),
--     repassé en pending, REFUSÉ si la case est ouverte (55000) ;
--   - suppression REFUSÉE si la case est ouverte (55000). La suppression en
--     cascade d'un calendrier ou d'un compte passe : le calendrier a déjà
--     disparu, private.item_is_open_for_any_recipient renvoie false.
-- Pas de SECURITY DEFINER : le trigger lit le gel par une fonction qui l'est.
create function private.items_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.status := 'pending';
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if tg_op = 'DELETE' then
    if private.item_is_open_for_any_recipient(old.id) then
      raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
    end if;
    return old;
  end if;

  if new.id is distinct from old.id
    or new.calendar_id is distinct from old.calendar_id
    or new.sender_id is distinct from old.sender_id
    or new.reveal_local is distinct from old.reveal_local
    or new.media_type is distinct from old.media_type
    or new.audience_type is distinct from old.audience_type then
    raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
  end if;

  if new.revision = old.revision then
    -- Confirmation de l'envoi seulement.
    if not (old.status = 'pending' and new.status = 'ready')
      or new.photo_hash is distinct from old.photo_hash
      or new.thumbnail_hash is distinct from old.thumbnail_hash
      or new.photo_size is distinct from old.photo_size
      or new.thumbnail_size is distinct from old.thumbnail_size then
      raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;

  if new.revision is distinct from old.revision + 1 or new.status <> 'pending' then
    raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
  end if;

  if private.item_is_open_for_any_recipient(old.id) then
    raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end;
$$;

comment on function private.items_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE OR DELETE de public.items (tous les rôles) : insertion en révision 1, '
  'pending, dates du serveur ; colonnes signées immuables ; à révision égale, seulement pending → ready ; '
  'remplacement par révision + 1 en pending ; remplacement et suppression refusés (55000) si la case est '
  'ouverte pour un destinataire actuel (private.item_is_open_for_any_recipient) ; 42501 sinon. La cascade '
  'd''un calendrier ou d''un compte supprimé passe.';

revoke all on function private.items_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update or delete on public.items
  for each row execute function private.items_apply_rules();

create trigger set_updated_at
  before update on public.items
  for each row execute function private.set_updated_at();

-- Règles des clés, pour tous les rôles : date du serveur ; le destinataire
-- est l'expéditeur de l'item ou un destinataire ACTUEL de son calendrier ;
-- une clé ne se modifie jamais (on la supprime et on en dépose une autre).
create function private.item_keys_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'une clé d''item est immuable' using errcode = 'insufficient_privilege';
  end if;

  if not exists (
    select 1
    from public.items as i
    where i.id = new.item_id
      and (
        i.sender_id = new.recipient_id
        or exists (
          select 1 from public.calendar_recipients as r
          where r.calendar_id = i.calendar_id and r.recipient_id = new.recipient_id
        )
      )
  ) then
    raise exception 'destinataire de clé non permis' using errcode = 'insufficient_privilege';
  end if;

  new.created_at := now();
  return new;
end;
$$;

comment on function private.item_keys_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.item_keys (tous les rôles) : le destinataire de la clé est '
  'l''expéditeur de l''item ou un destinataire actuel de son calendrier, created_at = now() ; toute '
  'modification est refusée (42501).';

revoke all on function private.item_keys_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.item_keys
  for each row execute function private.item_keys_apply_rules();

-- Retrait d'un destinataire (par public.remove_calendar_recipient, ou en
-- cascade du retrait d'un contact ou de la suppression d'un compte) : ses
-- clés des items de ce calendrier disparaissent avec lui. Les clés de
-- l'expéditeur ne sont jamais touchées (recipient_id <> owner_id).
create function private.calendar_recipients_remove_item_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_keys as k
  using public.items as i
  where i.calendar_id = old.calendar_id
    and k.item_id = i.id
    and k.recipient_id = old.recipient_id;
  return null;
end;
$$;

comment on function private.calendar_recipients_remove_item_keys() is
  'Trigger AFTER DELETE de public.calendar_recipients : supprime les clés du destinataire retiré pour les items '
  'de ce calendrier (retrait direct, retrait d''un contact ou suppression d''un compte, en cascade).';

revoke all on function private.calendar_recipients_remove_item_keys() from public, anon, authenticated;

create trigger remove_item_keys
  after delete on public.calendar_recipients
  for each row execute function private.calendar_recipients_remove_item_keys();

-- -----------------------------------------------------------------------------
-- 9. Lecture (RLS) : authenticated, depuis un appareil vérifié, SELECT seul
-- -----------------------------------------------------------------------------

alter table public.calendars enable row level security;
alter table public.calendar_recipients enable row level security;
alter table public.items enable row level security;
alter table public.item_keys enable row level security;

-- Lecture seule pour les clients ; aucune écriture (fonctions service_role).
-- Aucun droit pour anon ni service_role (qui passe par les fonctions).
grant select on table public.calendars to authenticated;
grant select on table public.calendar_recipients to authenticated;
grant select on table public.items to authenticated;
grant select on table public.item_keys to authenticated;

create policy calendars_select_owner on public.calendars
  for select to authenticated
  using (owner_id = (select auth.uid()) and (select private.current_session_is_active_device()));

comment on policy calendars_select_owner on public.calendars is
  'Le propriétaire lit ses calendriers (supprimés compris), depuis un appareil vérifié.';

-- Le destinataire voit aussi owner_sealed_title (la RLS filtre des lignes, pas
-- des colonnes) : c'est un scellé pour la clé du propriétaire, illisible pour
-- lui ; aucune information de plus que l'existence du calendrier.
create policy calendars_select_recipient on public.calendars
  for select to authenticated
  using (
    deleted_at is null
    and (select private.current_session_is_active_device())
    and private.current_user_is_calendar_recipient(id)
  );

comment on policy calendars_select_recipient on public.calendars is
  'Un destinataire lit un calendrier non supprimé dont il est destinataire, depuis un appareil vérifié (la '
  'copie scellée du propriétaire lui est illisible ; sa copie est dans calendar_recipients).';

create policy calendar_recipients_select_owner on public.calendar_recipients
  for select to authenticated
  using (owner_id = (select auth.uid()) and (select private.current_session_is_active_device()));

comment on policy calendar_recipients_select_owner on public.calendar_recipients is
  'Le propriétaire lit toutes les lignes de destinataires de ses calendriers, depuis un appareil vérifié.';

create policy calendar_recipients_select_self on public.calendar_recipients
  for select to authenticated
  using (
    recipient_id = (select auth.uid())
    and (select private.current_session_is_active_device())
    and exists (
      select 1 from public.calendars as c
      where c.id = calendar_recipients.calendar_id and c.deleted_at is null
    )
  );

comment on policy calendar_recipients_select_self on public.calendar_recipients is
  'Un destinataire lit SA seule ligne (sa copie du titre), d''un calendrier non supprimé, depuis un appareil '
  'vérifié : les destinataires ne se voient pas entre eux.';

create policy items_select_sender on public.items
  for select to authenticated
  using (sender_id = (select auth.uid()) and (select private.current_session_is_active_device()));

comment on policy items_select_sender on public.items is
  'L''expéditeur lit ses items (en attente compris), depuis un appareil vérifié.';

create policy items_select_recipient on public.items
  for select to authenticated
  using (
    (select private.current_session_is_active_device())
    and private.current_user_can_access_item(id)
  );

comment on policy items_select_recipient on public.items is
  'Un destinataire lit un item complet seulement si private.can_access_item (item prêt, calendrier non '
  'supprimé, sa clé, case ouverte dans son fuseau effectif, heure du serveur), depuis un appareil vérifié. Les '
  'cases fermées se lisent par public.calendar_item_slots.';

create policy item_keys_select_own on public.item_keys
  for select to authenticated
  using (
    recipient_id = (select auth.uid())
    and (select private.current_session_is_active_device())
    and private.current_user_can_access_item(item_id)
  );

comment on policy item_keys_select_own on public.item_keys is
  'Chacun lit SA ligne de clé (jamais celles des autres destinataires), seulement si private.can_access_item, '
  'depuis un appareil vérifié.';

-- Cases d'un calendrier, ouvertes ou non (ADR 0015) : la RLS filtre des lignes,
-- pas des colonnes ; un destinataire voit donc les cases fermées par cette
-- fonction, qui ne renvoie que l'identifiant, la date, le type et l'état,
-- jamais les empreintes, les tailles ni la révision. Pour le propriétaire ou
-- un destinataire d'un calendrier non supprimé, depuis un appareil vérifié ;
-- items prêts seulement. is_open : pour un destinataire, private.can_access_item
-- (sa case) ; pour le propriétaire, la case est ouverte pour au moins un
-- destinataire (gel). Rien (aucune ligne) dans tous les autres cas, sans
-- distinction.
create function private.calendar_item_slots(p_calendar_id uuid)
returns table (item_id uuid, reveal_local timestamp without time zone, media_type public.media_type, is_open boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with viewer as (
    select (select auth.uid()) as user_id
    where (select private.current_session_is_active_device())
  ),
  visible_calendar as (
    select c.id, (c.owner_id = v.user_id) as viewer_is_owner, v.user_id
    from public.calendars as c
    join viewer as v on true
    where c.id = p_calendar_id
      and c.deleted_at is null
      and (
        c.owner_id = v.user_id
        or exists (
          select 1 from public.calendar_recipients as r
          where r.calendar_id = c.id and r.recipient_id = v.user_id
        )
      )
  )
  select i.id,
         i.reveal_local::timestamp without time zone,
         i.media_type,
         case
           when k.viewer_is_owner then private.item_is_open_for_any_recipient(i.id)
           else private.can_access_item(k.user_id, i.id)
         end
  from public.items as i
  join visible_calendar as k on k.id = i.calendar_id
  where i.status = 'ready'
  order by i.reveal_local, i.id;
$$;

comment on function private.calendar_item_slots(uuid) is
  'Cases prêtes d''un calendrier non supprimé pour le compte de la requête (propriétaire ou destinataire, '
  'appareil vérifié) : item_id, reveal_local, media_type, is_open (destinataire : private.can_access_item ; '
  'propriétaire : ouverte pour au moins un destinataire). Jamais empreintes, tailles ni révision. Aucune ligne '
  'sinon. SECURITY DEFINER, STABLE ; exposée par public.calendar_item_slots.';

revoke all on function private.calendar_item_slots(uuid) from public, anon;
grant execute on function private.calendar_item_slots(uuid) to authenticated;

-- Enveloppe RPC (PostgREST n'expose que public) SECURITY INVOKER : la
-- fonction privilégiée reste dans private (comme la vue contact_profiles).
create function public.calendar_item_slots(p_calendar_id uuid)
returns table (item_id uuid, reveal_local timestamp without time zone, media_type public.media_type, is_open boolean)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.item_id, s.reveal_local, s.media_type, s.is_open
  from private.calendar_item_slots(p_calendar_id) as s;
$$;

comment on function public.calendar_item_slots(uuid) is
  'Cases d''un calendrier (RPC, authenticated) : item_id, reveal_local, media_type et is_open des items prêts, '
  'pour son propriétaire ou un de ses destinataires, calendrier non supprimé, appareil vérifié ; aucune ligne '
  'sinon. SECURITY INVOKER sur private.calendar_item_slots.';

revoke all on function public.calendar_item_slots(uuid) from public, anon;
grant execute on function public.calendar_item_slots(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 10. Validation partagée des écritures
-- -----------------------------------------------------------------------------

-- Tableaux parallèles des clés d'un item (destinataire, clé enveloppée,
-- signature) : une dimension, même longueur (1 à p_max), aucun NULL, aucun
-- destinataire en double, tailles du format v1. 22023 neutre sinon.
-- Pourquoi des tableaux parallèles (et non du jsonb) : un bytea[] transite par
-- PostgREST en texte `\x…` comme les autres bytea des RPC (précédent :
-- public.register_mfa_enrollment), sans décodage maison.
-- SECURITY INVOKER, aucun EXECUTE.
create function private.assert_item_key_arrays(
  p_recipient_ids uuid[],
  p_wrapped_keys bytea[],
  p_signatures bytea[],
  p_max integer
)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_recipient_ids is null or p_wrapped_keys is null or p_signatures is null
    or pg_catalog.cardinality(p_recipient_ids) not between 1 and p_max
    or pg_catalog.array_ndims(p_recipient_ids) <> 1
    or pg_catalog.array_ndims(p_wrapped_keys) is distinct from 1
    or pg_catalog.array_ndims(p_signatures) is distinct from 1
    or pg_catalog.cardinality(p_wrapped_keys) <> pg_catalog.cardinality(p_recipient_ids)
    or pg_catalog.cardinality(p_signatures) <> pg_catalog.cardinality(p_recipient_ids)
    or pg_catalog.array_position(p_recipient_ids, null) is not null
    or pg_catalog.array_position(p_wrapped_keys, null) is not null
    or pg_catalog.array_position(p_signatures, null) is not null
    or (select count(distinct x) from unnest(p_recipient_ids) as x) <> pg_catalog.cardinality(p_recipient_ids) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_wrapped_keys::public.wrapped_item_key[], p_signatures::public.ed25519_signature[];
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;
end;
$$;

comment on function private.assert_item_key_arrays(uuid[], bytea[], bytea[], integer) is
  'Valide les tableaux parallèles des clés d''un item : une dimension, même longueur de 1 à p_max, aucun NULL, '
  'destinataires distincts, clés de 80 octets, signatures de 64 ; 22023 « paramètres invalides » sinon. '
  'Interne (aucun EXECUTE).';

revoke all on function private.assert_item_key_arrays(uuid[], bytea[], bytea[], integer) from public, anon, authenticated;

-- Ensemble EXACT des destinataires des clés d'un item : l'expéditeur et
-- chaque destinataire actuel du calendrier, ni plus ni moins (ADR 0015). Les
-- identifiants sont déjà distincts (private.assert_item_key_arrays). Appelée
-- sous le verrou du calendrier : l'ensemble ne change pas avant l'écriture.
create function private.item_key_recipients_are_exact(
  p_calendar_id uuid,
  p_sender_id uuid,
  p_recipient_ids uuid[]
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select (select array_agg(x order by x) from unnest(p_recipient_ids) as x)
       = (
           select array_agg(m.member_id order by m.member_id)
           from (
             select p_sender_id as member_id
             union
             select r.recipient_id from public.calendar_recipients as r where r.calendar_id = p_calendar_id
           ) as m
         );
$$;

comment on function private.item_key_recipients_are_exact(uuid, uuid, uuid[]) is
  'Vrai si p_recipient_ids (distincts) est exactement l''ensemble {expéditeur} ∪ destinataires actuels du '
  'calendrier. Interne (aucun EXECUTE).';

revoke all on function private.item_key_recipients_are_exact(uuid, uuid, uuid[]) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 11. Écritures des calendriers, par les actions serveur seulement
-- -----------------------------------------------------------------------------

-- Commun aux dix fonctions d'écriture (action serveur de 5c, service_role
-- seulement, RPC PostgREST) : l'action serveur tire p_user_id et p_session_id
-- du JWT vérifié (jamais du corps de la requête), valide l'entrée par Zod,
-- consomme le compteur par IP calendar_change (public.consume_auth_attempt),
-- puis appelle la fonction. Les bytea arrivent en texte `\x…`. Chaque fonction
-- exige une session liée à un appareil actif et vérifié du compte
-- (private.session_has_verified_device, 42501 générique), et prend le verrou
-- du calendrier (FOR NO KEY UPDATE) avant ses contrôles : toutes les écritures
-- d'un même calendrier sont sérialisées (ensemble exact des destinataires,
-- plafonds, révisions), sans bloquer les vérifications de clés étrangères
-- (FOR KEY SHARE) ni les lectures.

-- Création d'un calendrier par son propriétaire, avec sa copie scellée du
-- titre. Identifiant fourni par le client (UUID v7, signé dans le titre) ;
-- déjà pris : 22023, comme un argument invalide (aucune distinction).
-- Plafond : 50 calendriers actifs, compté sous le verrou du compte (profil FOR
-- NO KEY UPDATE, comme la publication des clés) : deux créations simultanées
-- ne dépassent pas le plafond.
create function public.create_calendar(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_owner_sealed_title bytea,
  p_owner_title_signature bytea
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null
    or p_owner_sealed_title is null or p_owner_title_signature is null
    or not private.is_uuid_v7(p_calendar_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_owner_sealed_title::public.sealed_calendar_title, p_owner_title_signature::public.ed25519_signature;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1 from public.profiles as p where p.user_id = p_user_id for no key update;

  if exists (select 1 from public.calendars as c where c.id = p_calendar_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if (select count(*) from public.calendars as c where c.owner_id = p_user_id and c.deleted_at is null)
    >= private.max_active_calendars() then
    raise exception 'trop de calendriers' using errcode = 'check_violation';
  end if;

  insert into public.calendars (id, owner_id, owner_sealed_title, owner_title_signature)
  values (p_calendar_id, p_user_id, p_owner_sealed_title, p_owner_title_signature);

  perform private.record_audit_event('calendar_created', p_user_id, p_calendar_id);
end;
$$;

comment on function public.create_calendar(uuid, uuid, uuid, bytea, bytea) is
  'Crée le calendrier p_calendar_id (UUID v7 fourni par le client) de p_user_id (action serveur, service_role '
  'seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié exigé : 42501 générique), avec la '
  'copie scellée du titre du propriétaire (304 octets) et sa signature (64), révision 1. 22023 « paramètres '
  'invalides » pour un argument NULL ou mal formé, ou un identifiant déjà pris ; 23514 au-delà de 50 '
  'calendriers actifs. Journalise calendar_created.';

revoke all on function public.create_calendar(uuid, uuid, uuid, bytea, bytea) from public, anon, authenticated;
grant execute on function public.create_calendar(uuid, uuid, uuid, bytea, bytea) to service_role;

-- Renommage : nouvelle révision du titre, rescellé pour TOUS les membres dans
-- la même transaction (ADR 0015). Reçoit la copie du propriétaire et
-- l'ensemble EXACT des copies des destinataires actuels (tableaux parallèles,
-- vides si aucun destinataire). p_title_revision est la révision signée par le
-- client : elle doit valoir la révision actuelle + 1. Révision différente ou
-- ensemble des destinataires différent (un ajout ou un retrait concurrent) :
-- 40001, le client relit et recommence.
create function public.set_calendar_title(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_title_revision integer,
  p_owner_sealed_title bytea,
  p_owner_title_signature bytea,
  p_recipient_ids uuid[],
  p_recipient_sealed_titles bytea[],
  p_recipient_title_signatures bytea[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_title_revision integer;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_title_revision is null
    or p_owner_sealed_title is null or p_owner_title_signature is null
    or p_recipient_ids is null or p_recipient_sealed_titles is null or p_recipient_title_signatures is null
    or p_title_revision < 2
    or pg_catalog.cardinality(p_recipient_ids) > private.max_calendar_recipients()
    or coalesce(pg_catalog.array_ndims(p_recipient_ids), 1) <> 1
    or coalesce(pg_catalog.array_ndims(p_recipient_sealed_titles), 1) <> 1
    or coalesce(pg_catalog.array_ndims(p_recipient_title_signatures), 1) <> 1
    or pg_catalog.cardinality(p_recipient_sealed_titles) <> pg_catalog.cardinality(p_recipient_ids)
    or pg_catalog.cardinality(p_recipient_title_signatures) <> pg_catalog.cardinality(p_recipient_ids)
    or pg_catalog.array_position(p_recipient_ids, null) is not null
    or pg_catalog.array_position(p_recipient_sealed_titles, null) is not null
    or pg_catalog.array_position(p_recipient_title_signatures, null) is not null
    or (select count(distinct x) from unnest(p_recipient_ids) as x) <> pg_catalog.cardinality(p_recipient_ids) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_owner_sealed_title::public.sealed_calendar_title,
            p_owner_title_signature::public.ed25519_signature,
            p_recipient_sealed_titles::public.sealed_calendar_title[],
            p_recipient_title_signatures::public.ed25519_signature[];
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select c.title_revision into v_title_revision
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if v_title_revision is null then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  if p_title_revision <> v_title_revision + 1
    or (select coalesce(array_agg(x order by x), '{}') from unnest(p_recipient_ids) as x)
       <> (select coalesce(array_agg(r.recipient_id order by r.recipient_id), '{}')
           from public.calendar_recipients as r where r.calendar_id = p_calendar_id) then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  update public.calendars as c
  set owner_sealed_title = p_owner_sealed_title,
      owner_title_signature = p_owner_title_signature,
      title_revision = p_title_revision
  where c.id = p_calendar_id;

  update public.calendar_recipients as r
  set sealed_title = t.sealed_title,
      title_signature = t.title_signature
  from unnest(p_recipient_ids, p_recipient_sealed_titles, p_recipient_title_signatures)
    as t (recipient_id, sealed_title, title_signature)
  where r.calendar_id = p_calendar_id and r.recipient_id = t.recipient_id;

  perform private.record_audit_event('calendar_title_changed', p_user_id, p_calendar_id);
end;
$$;

comment on function public.set_calendar_title(uuid, uuid, uuid, integer, bytea, bytea, uuid[], bytea[], bytea[]) is
  'Renomme le calendrier p_calendar_id de p_user_id (action serveur, service_role seulement, RPC PostgREST), '
  'depuis la session p_session_id (appareil vérifié : 42501) : nouvelle révision p_title_revision (= actuelle '
  '+ 1), copie et signature du propriétaire, et copies et signatures de l''ensemble EXACT des destinataires '
  'actuels (tableaux parallèles, vides sans destinataire), en une transaction. 22023 pour un argument NULL ou '
  'mal formé ; P0002 « calendrier introuvable » (inconnu, d''un autre compte ou supprimé) ; 40001 « données '
  'périmées » si la révision ou l''ensemble des destinataires ne correspond pas. Journalise '
  'calendar_title_changed.';

revoke all on function public.set_calendar_title(uuid, uuid, uuid, integer, bytea, bytea, uuid[], bytea[], bytea[])
  from public, anon, authenticated;
grant execute on function public.set_calendar_title(uuid, uuid, uuid, integer, bytea, bytea, uuid[], bytea[], bytea[])
  to service_role;

-- Suppression logique par le propriétaire : le calendrier disparaît pour ses
-- destinataires, ses items deviennent inaccessibles (can_access_item) et ne
-- se modifient plus ; lignes et fichiers seront purgés à l'étape 8.
-- Idempotente : false (sans journal) si le calendrier est inconnu, d'un autre
-- compte ou déjà supprimé, sans distinction.
create function public.delete_calendar(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- deleted_at est imposé à now() par le trigger apply_rules.
  update public.calendars as c
  set deleted_at = now()
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null;

  get diagnostics v_deleted = row_count;
  if v_deleted = 0 then
    return false;
  end if;

  perform private.record_audit_event('calendar_deleted', p_user_id, p_calendar_id);
  return true;
end;
$$;

comment on function public.delete_calendar(uuid, uuid, uuid) is
  'Supprime logiquement (deleted_at) le calendrier p_calendar_id de p_user_id (action serveur, service_role '
  'seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501). true si supprimé, false '
  'sans distinction s''il est inconnu, d''un autre compte ou déjà supprimé (idempotente). 22023 pour un argument '
  'NULL. Journalise calendar_deleted.';

revoke all on function public.delete_calendar(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_calendar(uuid, uuid, uuid) to service_role;

-- Ajout d'un destinataire : forcément un contact du propriétaire (P0002
-- sinon, même message que pour un compte inconnu : aucun oracle sur les
-- comptes qui ne sont pas des contacts). Reçoit sa copie scellée du titre à
-- la révision ACTUELLE (p_title_revision, signée : 40001 si elle a changé).
-- La ligne de contacts est verrouillée en partage (FOR KEY SHARE) : un
-- retrait concurrent du contact attend la fin de la transaction, puis retire
-- le destinataire par la cascade. Plafond : 30 destinataires (23514).
-- Déjà destinataire : false, sans rien changer ni journaliser (idempotente).
-- Les clés des items existants sont déposées ensuite par
-- public.add_item_keys (le client les enveloppe pour le nouveau destinataire).
create function public.add_calendar_recipient(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_recipient_id uuid,
  p_title_revision integer,
  p_sealed_title bytea,
  p_title_signature bytea
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_title_revision integer;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_recipient_id is null
    or p_title_revision is null or p_sealed_title is null or p_title_signature is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_sealed_title::public.sealed_calendar_title, p_title_signature::public.ed25519_signature;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select c.title_revision into v_title_revision
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if v_title_revision is null then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  perform 1
  from public.contacts as k
  where k.owner_id = p_user_id and k.contact_id = p_recipient_id
  for key share;

  if not found then
    raise exception 'contact introuvable' using errcode = 'no_data_found';
  end if;

  if exists (
    select 1 from public.calendar_recipients as r
    where r.calendar_id = p_calendar_id and r.recipient_id = p_recipient_id
  ) then
    return false;
  end if;

  if p_title_revision <> v_title_revision then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if (select count(*) from public.calendar_recipients as r where r.calendar_id = p_calendar_id)
    >= private.max_calendar_recipients() then
    raise exception 'trop de destinataires' using errcode = 'check_violation';
  end if;

  insert into public.calendar_recipients (calendar_id, owner_id, recipient_id, sealed_title, title_signature)
  values (p_calendar_id, p_user_id, p_recipient_id, p_sealed_title, p_title_signature);

  perform private.record_audit_event('calendar_recipient_added', p_user_id, p_recipient_id);
  return true;
end;
$$;

comment on function public.add_calendar_recipient(uuid, uuid, uuid, uuid, integer, bytea, bytea) is
  'Ajoute le contact p_recipient_id aux destinataires du calendrier p_calendar_id de p_user_id (action serveur, '
  'service_role seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501), avec sa '
  'copie scellée du titre et sa signature à la révision actuelle p_title_revision. true si ajouté, false s''il '
  'l''était déjà. 22023 pour un argument NULL ou mal formé ; P0002 « calendrier introuvable » ou « contact '
  'introuvable » ; 40001 si la révision du titre a changé ; 23514 au-delà de 30 destinataires. Journalise '
  'calendar_recipient_added (cible : le destinataire).';

revoke all on function public.add_calendar_recipient(uuid, uuid, uuid, uuid, integer, bytea, bytea)
  from public, anon, authenticated;
grant execute on function public.add_calendar_recipient(uuid, uuid, uuid, uuid, integer, bytea, bytea)
  to service_role;

-- Retrait d'un destinataire par le propriétaire : sa ligne disparaît, ses
-- clés d'items aussi (trigger remove_item_keys). Ce destinataire ne compte
-- plus pour le gel. Calendrier inconnu, d'un autre compte ou supprimé :
-- P0002. Pas destinataire : false (idempotente, sans journal).
create function public.remove_calendar_recipient(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_recipient_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_removed integer;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_recipient_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if not found then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  delete from public.calendar_recipients as r
  where r.calendar_id = p_calendar_id and r.recipient_id = p_recipient_id;

  get diagnostics v_removed = row_count;
  if v_removed = 0 then
    return false;
  end if;

  perform private.record_audit_event('calendar_recipient_removed', p_user_id, p_recipient_id);
  return true;
end;
$$;

comment on function public.remove_calendar_recipient(uuid, uuid, uuid, uuid) is
  'Retire p_recipient_id des destinataires du calendrier p_calendar_id de p_user_id (action serveur, '
  'service_role seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501) ; ses clés '
  'd''items sont supprimées. true si retiré, false s''il ne l''était pas. 22023 pour un argument NULL ; P0002 '
  '« calendrier introuvable ». Journalise calendar_recipient_removed (cible : le destinataire).';

revoke all on function public.remove_calendar_recipient(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_calendar_recipient(uuid, uuid, uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 12. Écritures des items, par les actions serveur seulement
-- -----------------------------------------------------------------------------

-- Verrou des liens de contact des destinataires (relecture de sécurité 5b, N4).
-- Pourquoi : le retrait d'un contact supprime ses lignes de calendar_recipients
-- par cascade, sans prendre le verrou du calendrier. Sans ce verrou, un retrait
-- concurrent pendant create_item ou replace_item_media laisserait une clé à un
-- ex-destinataire : le trigger AFTER DELETE des destinataires ne voit pas les
-- clés encore non validées. FOR KEY SHARE sur les contacts fait attendre le
-- retrait jusqu'à la fin de l'écriture (son trigger voit alors les clés et les
-- supprime) ; si le retrait est passé avant, l'ensemble exact relu ensuite ne
-- contient plus ce destinataire.
-- Ordre des verrous : calendrier, puis contacts ; le retrait d'un contact ne
-- prend pas le verrou du calendrier : aucun interblocage.
create function private.lock_calendar_recipient_contacts(p_calendar_id uuid, p_owner_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1
  from public.calendar_recipients as r
  join public.contacts as k
    on k.owner_id = r.owner_id and k.contact_id = r.recipient_id
  where r.calendar_id = p_calendar_id and r.owner_id = p_owner_id
  for key share of k;
end;
$$;

comment on function private.lock_calendar_recipient_contacts(uuid, uuid) is
  'Verrouille (FOR KEY SHARE) les liens de contact des destinataires actuels d''un calendrier avant la '
  'lecture de l''ensemble exact des clés : un retrait de contact concurrent attend la fin de l''écriture '
  '(relecture 5b, N4). Interne : aucun EXECUTE pour les rôles de l''API.';

revoke all on function private.lock_calendar_recipient_contacts(uuid, uuid) from public, anon, authenticated;

-- Création d'un item (envoi en deux temps, ADR 0015, temps 1) : l'item est
-- écrit en pending avec ses empreintes, ses tailles et TOUTES ses clés
-- (l'expéditeur et chaque destinataire actuel, ensemble exact), en une
-- transaction ; l'action serveur délivre ensuite deux URL d'envoi signées
-- vers les chemins exacts (private.item_media_object_name, révision 1).
-- Identifiant fourni par le client (UUID v7, lié au chiffré et signé) ; déjà
-- pris : 22023. Plafonds : 200 items par calendrier, en attente compris
-- (23514) ; 300 items créés ou remplacés par 24 h et par compte (compteur
-- item_upload, 23514), consommé juste avant l'écriture (une création refusée
-- plus tôt n'est pas comptée ; une erreur après annulerait le comptage avec
-- la transaction). reveal_local peut être passée : la case s'ouvre dès
-- l'envoi confirmé.
create function public.create_item(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_item_id uuid,
  p_reveal_local timestamp without time zone,
  p_media_type text,
  p_photo_hash bytea,
  p_thumbnail_hash bytea,
  p_photo_size bigint,
  p_thumbnail_size bigint,
  p_key_recipient_ids uuid[],
  p_wrapped_keys bytea[],
  p_key_signatures bytea[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_item_id is null
    or p_reveal_local is null or p_media_type is null
    or p_photo_hash is null or p_thumbnail_hash is null or p_photo_size is null or p_thumbnail_size is null
    or not private.is_uuid_v7(p_item_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_reveal_local::public.reveal_local_timestamp,
            p_media_type::public.media_type,
            p_photo_hash::public.blake2b_256_digest,
            p_thumbnail_hash::public.blake2b_256_digest,
            p_photo_size::public.media_envelope_size,
            p_thumbnail_size::public.media_envelope_size;
  exception
    when check_violation or invalid_text_representation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  perform private.assert_item_key_arrays(
    p_key_recipient_ids, p_wrapped_keys, p_key_signatures, private.max_calendar_recipients() + 1
  );

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if not found then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  perform private.lock_calendar_recipient_contacts(p_calendar_id, p_user_id);

  if exists (select 1 from public.items as i where i.id = p_item_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if (select count(*) from public.items as i where i.calendar_id = p_calendar_id)
    >= private.max_calendar_items() then
    raise exception 'trop d''items' using errcode = 'check_violation';
  end if;

  if not private.item_key_recipients_are_exact(p_calendar_id, p_user_id, p_key_recipient_ids) then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if not private.consume_account_attempt('item_upload', p_user_id) then
    raise exception 'trop d''envois' using errcode = 'check_violation';
  end if;

  -- revision, status et dates imposés par le trigger apply_rules.
  insert into public.items (
    id, calendar_id, sender_id, reveal_local, media_type,
    photo_hash, thumbnail_hash, photo_size, thumbnail_size
  )
  values (
    p_item_id, p_calendar_id, p_user_id, p_reveal_local, p_media_type::public.media_type,
    p_photo_hash, p_thumbnail_hash, p_photo_size, p_thumbnail_size
  );

  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select p_item_id, 1, k.recipient_id, k.wrapped_key, k.signature
  from unnest(p_key_recipient_ids, p_wrapped_keys, p_key_signatures) as k (recipient_id, wrapped_key, signature);

  perform private.record_audit_event('item_created', p_user_id, p_item_id);
end;
$$;

comment on function public.create_item(uuid, uuid, uuid, uuid, timestamp without time zone, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[]) is
  'Crée l''item p_item_id (UUID v7 fourni par le client) dans le calendrier p_calendar_id de p_user_id (action '
  'serveur, service_role seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501) : '
  'pending, révision 1, date flottante à la seconde, type, empreintes (32 octets), tailles des enveloppes, et '
  'les clés (80 octets) et signatures (64) de l''ensemble EXACT {expéditeur} ∪ destinataires actuels. 22023 '
  'pour un argument NULL ou mal formé ou un identifiant déjà pris ; P0002 « calendrier introuvable » ; 40001 si '
  'l''ensemble des clés ne correspond pas ; 23514 au-delà de 200 items par calendrier ou de 300 items créés ou '
  'remplacés par 24 h (item_upload). Journalise item_created.';

revoke all on function public.create_item(uuid, uuid, uuid, uuid, timestamp without time zone, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  from public, anon, authenticated;
grant execute on function public.create_item(uuid, uuid, uuid, uuid, timestamp without time zone, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  to service_role;

-- Confirmation de l'envoi (temps 3) : les deux fichiers de la révision
-- p_revision existent dans le bucket item-media, aux tailles annoncées
-- (metadata->>'size', écrite par l'API de stockage) ; l'item passe en ready.
-- Les empreintes ne sont pas recalculées (le destinataire les vérifie avant
-- de déchiffrer, ADR 0007). Révision différente (remplacement concurrent) :
-- 40001. Fichier absent ou de taille différente : 55000 « envoi incomplet »,
-- l'item reste en pending (le client peut redéposer puis reconfirmer).
-- Idempotente : false si l'item est déjà ready à cette révision.
-- Pourquoi seulement bucket_id, name et metadata de storage.objects : ces
-- colonnes existent dans toutes les versions de l'API de stockage (Cloud et
-- auto-hébergé) ; « collate "C" » pour l'index (bucket_id, name COLLATE "C").
-- La lecture de storage.objects passe par les droits du propriétaire de la
-- fonction (postgres, qui contourne la RLS de storage).
create function public.mark_item_uploaded(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_revision integer
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_calendar_id uuid;
  v_revision integer;
  v_status public.item_status;
  v_photo_size bigint;
  v_thumbnail_size bigint;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_revision is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select i.calendar_id, i.revision, i.status, i.photo_size, i.thumbnail_size
  into v_calendar_id, v_revision, v_status, v_photo_size, v_thumbnail_size
  from public.items as i
  join public.calendars as c on c.id = i.calendar_id
  where i.id = p_item_id and i.sender_id = p_user_id and c.deleted_at is null
  for update of i;

  if v_calendar_id is null then
    raise exception 'item introuvable' using errcode = 'no_data_found';
  end if;

  if v_revision <> p_revision then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if v_status = 'ready' then
    return false;
  end if;

  if not exists (
      select 1 from storage.objects as o
      where o.bucket_id = private.item_media_bucket()
        and o.name collate "C" = private.item_media_object_name(v_calendar_id, p_item_id, v_revision, 'photo')
        and o.metadata ->> 'size' = v_photo_size::text
    )
    or not exists (
      select 1 from storage.objects as o
      where o.bucket_id = private.item_media_bucket()
        and o.name collate "C" = private.item_media_object_name(v_calendar_id, p_item_id, v_revision, 'thumbnail')
        and o.metadata ->> 'size' = v_thumbnail_size::text
    ) then
    raise exception 'envoi incomplet' using errcode = 'object_not_in_prerequisite_state';
  end if;

  update public.items as i set status = 'ready' where i.id = p_item_id;
  return true;
end;
$$;

comment on function public.mark_item_uploaded(uuid, uuid, uuid, integer) is
  'Confirme l''envoi de la révision p_revision de l''item p_item_id de p_user_id (action serveur, service_role '
  'seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501) : vérifie dans '
  'storage.objects (bucket item-media) que {calendar_id}/{item_id}/{revision}/photo et /thumbnail existent aux '
  'tailles annoncées, puis passe l''item en ready. true si confirmé, false s''il l''était déjà (idempotente). '
  '22023 pour un argument NULL ; P0002 « item introuvable » (inconnu, d''un autre expéditeur, calendrier '
  'supprimé) ; 40001 si la révision a changé ; 55000 « envoi incomplet » si un fichier manque ou n''a pas la '
  'taille annoncée.';

revoke all on function public.mark_item_uploaded(uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.mark_item_uploaded(uuid, uuid, uuid, integer) to service_role;

-- Remplacement de la photo (specs section 5) : refusé si la case est ouverte
-- pour un destinataire actuel (55000, gel ; le trigger le refuse aussi).
-- Révision suivante (p_revision = actuelle + 1, signée : 40001 sinon), en
-- pending, nouvelles empreintes, tailles et clés (ensemble exact, 40001
-- sinon) ; les clés de l'ancienne révision sont supprimées AVANT la
-- modification de l'item (clé étrangère en ON UPDATE RESTRICT). Compte pour
-- item_upload (23514). Renvoie l'ancienne révision : l'action serveur purge
-- ses fichiers par l'API de stockage une fois la nouvelle confirmée (SQL ne
-- peut pas supprimer un fichier) ; les orphelins seront rattrapés par la
-- réconciliation de l'étape 8.
create function public.replace_item_media(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_revision integer,
  p_photo_hash bytea,
  p_thumbnail_hash bytea,
  p_photo_size bigint,
  p_thumbnail_size bigint,
  p_key_recipient_ids uuid[],
  p_wrapped_keys bytea[],
  p_key_signatures bytea[]
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_calendar_id uuid;
  v_revision integer;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_revision is null
    or p_photo_hash is null or p_thumbnail_hash is null or p_photo_size is null or p_thumbnail_size is null
    or p_revision < 2 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_photo_hash::public.blake2b_256_digest,
            p_thumbnail_hash::public.blake2b_256_digest,
            p_photo_size::public.media_envelope_size,
            p_thumbnail_size::public.media_envelope_size;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  perform private.assert_item_key_arrays(
    p_key_recipient_ids, p_wrapped_keys, p_key_signatures, private.max_calendar_recipients() + 1
  );

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Verrou du calendrier d'abord (ordre commun à toutes les écritures), puis
  -- de l'item ; la condition deleted_at est réévaluée après l'attente.
  select c.id into v_calendar_id
  from public.calendars as c
  join public.items as i on i.calendar_id = c.id
  where i.id = p_item_id and i.sender_id = p_user_id and c.deleted_at is null
  for no key update of c;

  if v_calendar_id is null then
    raise exception 'item introuvable' using errcode = 'no_data_found';
  end if;

  select i.revision into v_revision from public.items as i where i.id = p_item_id for update;

  perform private.lock_calendar_recipient_contacts(v_calendar_id, p_user_id);

  if p_revision <> v_revision + 1 then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if private.item_is_open_for_any_recipient(p_item_id) then
    raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
  end if;

  if not private.item_key_recipients_are_exact(v_calendar_id, p_user_id, p_key_recipient_ids) then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if not private.consume_account_attempt('item_upload', p_user_id) then
    raise exception 'trop d''envois' using errcode = 'check_violation';
  end if;

  delete from public.item_keys as k where k.item_id = p_item_id;

  -- status = pending exigé par le trigger apply_rules pour une nouvelle révision.
  update public.items as i
  set revision = p_revision,
      status = 'pending',
      photo_hash = p_photo_hash,
      thumbnail_hash = p_thumbnail_hash,
      photo_size = p_photo_size,
      thumbnail_size = p_thumbnail_size
  where i.id = p_item_id;

  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select p_item_id, p_revision, k.recipient_id, k.wrapped_key, k.signature
  from unnest(p_key_recipient_ids, p_wrapped_keys, p_key_signatures) as k (recipient_id, wrapped_key, signature);

  perform private.record_audit_event('item_replaced', p_user_id, p_item_id);
  return v_revision;
end;
$$;

comment on function public.replace_item_media(uuid, uuid, uuid, integer, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[]) is
  'Remplace la photo de l''item p_item_id de p_user_id (action serveur, service_role seulement, RPC PostgREST), '
  'depuis la session p_session_id (appareil vérifié : 42501) : révision p_revision (= actuelle + 1) en pending, '
  'nouvelles empreintes, tailles, clés et signatures (ensemble exact), anciennes clés supprimées. Renvoie '
  'l''ancienne révision (fichiers à purger par l''API de stockage). 22023 pour un argument NULL ou mal formé ; '
  'P0002 « item introuvable » ; 40001 si la révision ou l''ensemble des clés ne correspond pas ; 55000 « case '
  'déjà ouverte » (gel) ; 23514 au-delà de 300 items créés ou remplacés par 24 h. Journalise item_replaced.';

revoke all on function public.replace_item_media(uuid, uuid, uuid, integer, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  from public, anon, authenticated;
grant execute on function public.replace_item_media(uuid, uuid, uuid, integer, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  to service_role;

-- Retrait d'un item par son expéditeur : refusé si la case est ouverte pour
-- un destinataire actuel (55000, gel ; le trigger le refuse aussi). Les clés
-- disparaissent en cascade. Renvoie la révision retirée : l'action serveur
-- purge les fichiers du préfixe {calendar_id}/{item_id}/ par l'API de stockage.
create function public.delete_item(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_calendar_id uuid;
  v_revision integer;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select c.id into v_calendar_id
  from public.calendars as c
  join public.items as i on i.calendar_id = c.id
  where i.id = p_item_id and i.sender_id = p_user_id and c.deleted_at is null
  for no key update of c;

  if v_calendar_id is null then
    raise exception 'item introuvable' using errcode = 'no_data_found';
  end if;

  select i.revision into v_revision from public.items as i where i.id = p_item_id for update;

  if private.item_is_open_for_any_recipient(p_item_id) then
    raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
  end if;

  delete from public.items as i where i.id = p_item_id;

  perform private.record_audit_event('item_deleted', p_user_id, p_item_id);
  return v_revision;
end;
$$;

comment on function public.delete_item(uuid, uuid, uuid) is
  'Retire l''item p_item_id de p_user_id (action serveur, service_role seulement, RPC PostgREST), depuis la '
  'session p_session_id (appareil vérifié : 42501), avec ses clés. Renvoie la révision retirée (fichiers à '
  'purger par l''API de stockage). 22023 pour un argument NULL ; P0002 « item introuvable » (inconnu, d''un autre '
  'expéditeur, calendrier supprimé) ; 55000 « case déjà ouverte » (gel). Journalise item_deleted.';

revoke all on function public.delete_item(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_item(uuid, uuid, uuid) to service_role;

-- Clés d'un destinataire ajouté pour les items EXISTANTS de l'expéditeur
-- (après public.add_calendar_recipient) : tableaux parallèles (item, révision
-- signée, clé, signature), 1 à 200 items distincts. Chaque item doit être du
-- calendrier, de l'expéditeur, à la révision donnée (40001 sinon : il a été
-- remplacé ou retiré entre-temps). Le destinataire doit être un destinataire
-- actuel (P0002). Une clé déjà déposée est laissée telle quelle (reprise
-- après une erreur réseau). Renvoie le nombre de clés déposées. Pas de gel :
-- une clé ajoutée ne modifie pas le contenu, et donne au nouveau destinataire
-- l'accès aux cases déjà ouvertes chez lui. Pas de journal propre :
-- calendar_recipient_added l'a précédé.
create function public.add_item_keys(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_recipient_id uuid,
  p_item_ids uuid[],
  p_item_revisions integer[],
  p_wrapped_keys bytea[],
  p_signatures bytea[]
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_inserted integer;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_recipient_id is null
    or p_item_ids is null or p_item_revisions is null or p_wrapped_keys is null or p_signatures is null
    or pg_catalog.cardinality(p_item_ids) not between 1 and private.max_calendar_items()
    or pg_catalog.array_ndims(p_item_ids) <> 1
    or pg_catalog.array_ndims(p_item_revisions) is distinct from 1
    or pg_catalog.cardinality(p_item_revisions) <> pg_catalog.cardinality(p_item_ids)
    or pg_catalog.array_position(p_item_ids, null) is not null
    or pg_catalog.array_position(p_item_revisions, null) is not null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Mêmes règles que les clés d'un item, les items jouant le rôle des
  -- destinataires (distincts, clés de 80 octets, signatures de 64).
  perform private.assert_item_key_arrays(p_item_ids, p_wrapped_keys, p_signatures, private.max_calendar_items());

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if not found then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  -- Relecture 5b, N4 : lien de contact verrouillé avant la lecture du
  -- destinataire (voir private.lock_calendar_recipient_contacts).
  perform 1
  from public.contacts as k
  where k.owner_id = p_user_id and k.contact_id = p_recipient_id
  for key share;

  if not exists (
    select 1 from public.calendar_recipients as r
    where r.calendar_id = p_calendar_id and r.recipient_id = p_recipient_id
  ) then
    raise exception 'destinataire introuvable' using errcode = 'no_data_found';
  end if;

  if (
    select count(*)
    from unnest(p_item_ids, p_item_revisions) as t (item_id, item_revision)
    join public.items as i on i.id = t.item_id and i.revision = t.item_revision
    where i.calendar_id = p_calendar_id and i.sender_id = p_user_id
  ) <> pg_catalog.cardinality(p_item_ids) then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select t.item_id, t.item_revision, p_recipient_id, t.wrapped_key, t.signature
  from unnest(p_item_ids, p_item_revisions, p_wrapped_keys, p_signatures)
    as t (item_id, item_revision, wrapped_key, signature)
  on conflict on constraint item_keys_pkey do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;

comment on function public.add_item_keys(uuid, uuid, uuid, uuid, uuid[], integer[], bytea[], bytea[]) is
  'Dépose les clés du destinataire actuel p_recipient_id pour des items existants du calendrier p_calendar_id '
  'de p_user_id (action serveur, service_role seulement, RPC PostgREST), depuis la session p_session_id '
  '(appareil vérifié : 42501) : tableaux parallèles (item, révision actuelle, clé de 80 octets, signature de 64), '
  '1 à 200 items distincts. Renvoie le nombre de clés déposées (une clé déjà présente est laissée). 22023 pour un '
  'argument NULL ou mal formé ; P0002 « calendrier introuvable » ou « destinataire introuvable » ; 40001 si un '
  'item n''est pas du calendrier ou n''est plus à cette révision.';

revoke all on function public.add_item_keys(uuid, uuid, uuid, uuid, uuid[], integer[], bytea[], bytea[])
  from public, anon, authenticated;
grant execute on function public.add_item_keys(uuid, uuid, uuid, uuid, uuid[], integer[], bytea[], bytea[])
  to service_role;

-- -----------------------------------------------------------------------------
-- 13. Bucket de stockage des fichiers chiffrés
-- -----------------------------------------------------------------------------

-- Bucket PRIVÉ (specs section 5) : aucun accès public, aucune politique sur
-- storage.objects pour anon et authenticated (la RLS de storage, activée sans
-- politique, refuse tout) ; seul le serveur y accède, par URL signées (envoi :
-- 5c ; téléchargement de 60 s : étape 6). Taille maximale d'un fichier :
-- l'enveloppe maximale (public.media_envelope_size) ; type unique
-- application/octet-stream (les fichiers sont chiffrés, aucun type réel ne
-- doit transparaître). Insertion SQL plutôt que config.jsonc : la même
-- migration crée le bucket en local, sur Supabase Cloud et en auto-hébergé.
-- Pas de `on conflict` : un bucket homonyme créé à la main ferait échouer la
-- migration au lieu d'être adopté avec des réglages inconnus, et le retour
-- arrière ne supprime ainsi que ce que la migration a créé.
-- Colonnes lifecycle_* laissées NULL (trigger protect_bucket_control_insert
-- de storage : seules les valeurs NULL sont permises hors service de stockage).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('item-media', 'item-media', false, 26214441, array['application/octet-stream']);
