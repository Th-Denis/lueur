-- =============================================================================
-- Migration 20261214090000_item_views
--
-- But (ADR 0038, décidé le 2026-12-05) : ENREGISTRER EN BASE qu'un
-- destinataire a déjà VU une case (photo ou vidéo affichée), pour que les
-- pastilles « à voir » soient identiques sur tous ses appareils. Remplace la
-- décision D3 de l'ADR 0019 (« déjà découverte » mémorisé sur l'appareil
-- seulement).
--   1. table public.item_views : une ligne par (item, spectateur), SANS date ;
--      RLS en lecture seule pour authenticated, sur SES lignes seulement,
--      depuis un appareil vérifié ;
--   2. écriture UNIQUEMENT par public.mark_items_seen (SECURITY DEFINER,
--      service_role : action serveur), qui ignore en silence tout item non
--      accessible (private.can_access_item) ou dont le compte est l'expéditeur ;
--   3. lecture agrégée public.received_unseen_calendars() (authenticated,
--      SECURITY INVOKER sur private.received_unseen_calendars, SECURITY
--      DEFINER STABLE) : calendriers reçus ayant au moins une case ouverte et
--      pas encore vue ;
--   4. retrait d'un destinataire : le trigger existant
--      private.calendar_recipients_remove_item_keys supprime aussi ses lignes
--      de vue sur les items du calendrier (CREATE OR REPLACE : même OID, même
--      trigger, commentaire mis à jour) ;
--   5. remplacement du média : trigger remove_views_on_replace de
--      public.items (AFTER UPDATE OF revision, révision changée seulement) :
--      le nouveau média est de nouveau « à voir » ;
--   0. (en tête de fichier) limite de débit dédiée : valeur item_view de
--      private.auth_attempt_action, règle par compte (600 appels par heure,
--      verrou de 15 min doublé à chaque récidive, plafonné à 1 h ; ligne par
--      IP déclarée aux mêmes valeurs) et couple ('item_view', 'identifier')
--      dans la liste fermée des enveloppes (relecture de sécurité ADR 0038,
--      N1, ASVS V11.1.4).
--
-- GARANTIE CENTRALE : AUCUN ACCUSÉ DE LECTURE. Ni l'expéditeur (propriétaire
-- du calendrier), ni un autre destinataire, ni anon ne lisent jamais ces
-- lignes ni n'en déduisent quoi que ce soit :
--   - une seule politique de lecture, viewer_id = auth.uid() (aucune politique
--     « expéditeur », contrairement à item_reactions) ;
--   - aucune fonction ne renvoie d'information sur les vues d'un autre compte :
--     mark_items_seen renvoie void, sans distinction entre items acceptés et
--     ignorés ; received_unseen_calendars ne parle que du compte de la requête ;
--   - les vues ne changent RIEN de ce que l'expéditeur observe : pas de gel
--     (le gel suit l'ouverture de la case, private.item_is_open_for_any_recipient,
--     et la première livraison, items.first_delivered_at, inchangés), pas de
--     journal, pas de notification, pas de compteur partagé ;
--   - aucune date : même la base ne sait pas QUAND une case a été vue.
--
-- Pourquoi aucune colonne de date (minimisation, ADR 0038) : la pastille n'a
-- besoin que de « vu / pas vu ». Une date créerait une trace comportementale
-- (heure de consultation) que le serveur n'a aucune raison de détenir, et qui
-- deviendrait un accusé de lecture horodaté au moindre accès indu (sauvegarde,
-- requête d'administration). Les conventions created_at / updated_at ne
-- s'appliquent pas : la ligne n'est jamais modifiée (immuable : insertion,
-- puis suppression en cascade), et sa création n'a pas à être datée. Le
-- garde-fou 000_schema_guards n'exige ces colonnes sur aucune table.
--
-- Pourquoi une clé primaire composite (item_id, viewer_id) plutôt qu'un UUID
-- v7 : table d'association pure, comme public.item_reactions et
-- public.item_keys ; la paire est l'invariant (une vue par compte et par
-- item, idempotence par ON CONFLICT). Un UUID v7 serait de surcroît une DATE
-- déguisée (ses 48 premiers bits sont l'horodatage de création) : il
-- réintroduirait précisément ce que la minimisation retire.
--
-- Pourquoi une fonction service_role (et non une politique d'insertion pour
-- authenticated) : même modèle que les réactions et les items. L'action
-- serveur tire p_user_id et p_session_id du JWT vérifié, valide l'entrée
-- (Zod), vérifie la session, puis consomme le compteur dédié item_view PAR
-- COMPTE (public.consume_auth_attempt('item_view', 'identifier', empreinte à
-- clé du compte), 600 appels par heure : section 0) avant d'appeler la
-- fonction ; la base revérifie l'appareil et l'accès à chaque item. Une
-- politique INSERT laisserait en outre un client écrire une vue sur un item
-- fermé.
--
-- Pourquoi aucun événement de journal (audit.audit_action) : une vue ne
-- change aucun droit ni aucune clé. La journaliser (journal en ajout seul,
-- horodaté, lu par les administrateurs) fabriquerait exactement l'accusé de
-- lecture horodaté que l'ADR 0038 interdit.
--
-- Nouvelle valeur d'enum (item_view) : Postgres ne sait pas la retirer ; le
-- retour arrière reconstruit private.auth_attempt_action à l'identique (18
-- valeurs) et REFUSE de s'exécuter s'il existe un compteur item_view (un
-- verrouillage peut-être actif ne doit pas être levé en silence). La valeur
-- n'est utilisée que dans private.auth_attempt_policy, créée sans analyse du
-- corps (comme en 5b, 6, 7b-1, 8a, 8b-1 et ADR 0032) : une valeur ajoutée ne
-- peut pas servir dans la transaction qui l'ajoute.
--
-- Codes d'erreur de public.mark_items_seen (messages neutres, sans écho) :
-- 22023 paramètres invalides (identifiant NULL, tableau NULL, vide, de plus de
-- 250 éléments, multidimensionnel ou contenant NULL) ; 42501 session sans
-- appareil vérifié du compte. Aucun autre : un item inconnu, en attente,
-- fermé, d'un calendrier supprimé, d'un calendrier dont le compte n'est pas
-- destinataire, ou dont il est l'expéditeur est IGNORÉ en silence (même
-- réponse, void, quel que soit le nombre d'items acceptés : aucun oracle).
--
-- Retour arrière : supabase/rollbacks/20261214090000_item_views.sql (sans
-- garde : perdre ces lignes ne fait que réafficher des pastilles « à voir »).
-- Tests : supabase/tests/049_item_views.test.sql (pgTAP) ; 008 (anon, liste
-- blanche des fonctions internes), 009 (isolation), 022 (listes fermées des
-- compteurs) et 032 (triggers des items) mis à jour ; 007 vérifie déjà qu'une
-- règle existe pour chaque couple (opération, sujet).
-- ADR : docs/adr/0038-cases-vues-et-pastilles.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Limite de débit : item_view (relecture de sécurité ADR 0038, N1)
-- -----------------------------------------------------------------------------

alter type private.auth_attempt_action add value 'item_view';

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
  'passkey (passkey_backup_change, par compte, tenu en base, et par IP, compté par l''action serveur), '
  'marquage des cases vues (item_view, par compte, compté par l''action serveur avant '
  'public.mark_items_seen ; ADR 0038).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements, les fichiers déposés, les sauvegardes par passkey et le '
  'marquage des cases vues, ou couple compte et type d''alerte pour les alertes de sécurité) ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées,
-- version de la migration 20261210090000) :
--   - item_view, par compte : 600 appels par fenêtre d'1 h, puis verrou de
--     15 min doublé à chaque récidive, plafonné à 1 h. Pourquoi 600 : un
--     appel par case affichée (ou par lot de cases d'une grille), soit dix
--     par minute pendant une heure : un usage légitime, même en parcourant
--     tous ses calendriers, reste loin en dessous ; au-delà, c'est une
--     session (volée ou boguée) qui martèle la base. Pourquoi un verrou court
--     et non un budget journalier (comme media_upload) : le marquage n'écrit
--     qu'une ligne minuscule par item et ne consomme aucun stockage notable ;
--     un verrou trop long priverait seulement le destinataire de pastilles
--     justes, sans gain de sécurité ;
--   - item_view, par IP : règle déclarée aux mêmes valeurs (invariant du test
--     007 : private.record_auth_attempt lit la règle en `into strict`), hors
--     liste fermée, donc jamais atteinte (comme item_upload et media_upload).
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
      ('item_view', 'ip', 600, interval '1 hour', interval '15 minutes', interval '1 hour')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('item_view', 'identifier') en lecture et
-- comptage (l'action serveur, avant chaque appel de public.mark_items_seen),
-- jamais en effacement (un marquage réussi ne rend pas de budget). Le couple
-- par IP n'y figure pas. Pourquoi compté par l'action serveur et non en base
-- par mark_items_seen (comme item_upload) : comme media_upload, la limite
-- protège aussi le serveur web en amont (validation, appel RPC), et une
-- action serveur boguée ne pourrait que gonfler ce compteur (pas l'effacer),
-- donc se bloquer elle-même. Version de la migration 20261210090000, plus
-- cette ligne.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email, passkey_backup_change ni item_view.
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
  'notification_settings et passkey_backup_change par IP seulement ; media_upload, security_email et '
  'item_view par compte seulement) ou pour l''effacement (p_for_clear = true ; device_verification par '
  'compte compris ; jamais media_upload, security_email, passkey_backup_change ni item_view). Jamais '
  'contact_invitation_email (retirée) ni item_upload. Faux pour toute valeur inconnue ou NULL. Interne '
  '(aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 1. Table public.item_views
-- -----------------------------------------------------------------------------

-- 3NF : ni calendrier ni expéditeur recopiés (ils se déduisent de l'item).
-- Pourquoi la clé étrangère vers profiles (et non vers calendar_recipients) :
-- même raison que item_reactions : « le spectateur est un destinataire actuel
-- du calendrier » ne s'écrit pas en clé étrangère sans recopier calendar_id ;
-- la règle est imposée par public.mark_items_seen (private.can_access_item,
-- sous verrou de la ligne du destinataire), et le retrait d'un destinataire
-- supprime ses vues (trigger private.calendar_recipients_remove_item_keys).
create table public.item_views (
  item_id uuid not null,
  viewer_id uuid not null,
  constraint item_views_pkey primary key (item_id, viewer_id),
  -- Retrait ou purge de l'item : ses vues disparaissent avec lui.
  constraint item_views_item_id_fkey foreign key (item_id)
    references public.items (id) on delete cascade,
  -- Suppression du compte du spectateur : ses vues disparaissent.
  constraint item_views_viewer_id_fkey foreign key (viewer_id)
    references public.profiles (user_id) on delete cascade
);

comment on table public.item_views is
  'Cases déjà vues par un destinataire (ADR 0038) : une ligne par (item, spectateur) dès que la photo ou la vidéo '
  'a été affichée, pour des pastilles « à voir » identiques sur tous ses appareils. AUCUN accusé de lecture : '
  'lisible par le seul spectateur (ses lignes, appareil vérifié), jamais par l''expéditeur, un autre destinataire '
  'ni anon ; aucune date (minimisation) ; sans effet sur le gel, le journal ou les notifications. Écrite '
  'uniquement par public.mark_items_seen (service_role) ; supprimée avec l''item, avec le compte, au '
  'remplacement du média (trigger remove_views_on_replace des items) ou au retrait du spectateur des '
  'destinataires (trigger remove_item_keys). Ligne immuable.';
comment on column public.item_views.item_id is
  'Item vu (public.items.id), ON DELETE CASCADE. Calendrier et expéditeur s''en déduisent (non recopiés).';
comment on column public.item_views.viewer_id is
  'Compte qui a vu l''item (public.profiles.user_id, ON DELETE CASCADE) : un destinataire pour qui '
  'private.can_access_item était vrai à l''écriture, jamais l''expéditeur de l''item.';

-- Requêtes servies par la clé primaire (item_id, viewer_id) : idempotence de
-- public.mark_items_seen (ON CONFLICT), l'anti-jointure « item pas encore vu
-- par ce compte » de private.received_unseen_calendars (`where w.item_id =
-- i.id and w.viewer_id = $1`), la lecture des vues de quelques items par le
-- client (`where item_id in (…)`, la RLS ajoutant viewer_id), et la clé
-- étrangère item_id (suppression en cascade de l'item, remplacement du média,
-- par le préfixe).
-- Index ci-dessous, requêtes servies : les vues d'un compte (politique
-- item_views_select_own, `where viewer_id = auth.uid()`), la clé étrangère
-- viewer_id (suppression du compte, en cascade) et la suppression des vues
-- d'un destinataire retiré (`where viewer_id = $1 and item_id in (items du
-- calendrier)`).
create index item_views_viewer_id_idx on public.item_views (viewer_id);

comment on index public.item_views_viewer_id_idx is
  'Vues d''un compte (RLS), clé étrangère viewer_id (cascade), vues d''un destinataire retiré d''un calendrier.';

-- -----------------------------------------------------------------------------
-- 2. Lecture (RLS) : authenticated, SES lignes, appareil vérifié, SELECT seul
-- -----------------------------------------------------------------------------

alter table public.item_views enable row level security;

-- Lecture seule pour les clients ; aucune écriture (fonction service_role).
-- Aucun droit pour anon ni service_role (qui passe par la fonction).
grant select on table public.item_views to authenticated;

-- Pourquoi sans private.current_user_can_access_item : la ligne ne dit rien
-- d'autre que « j'ai vu cet item », une information sur le seul appelant ;
-- elle ne donne ni clé ni contenu. Ne pas appeler la règle d'accès par ligne
-- garde la lecture bon marché (un appel de fonction par ligne évité).
create policy item_views_select_own on public.item_views
  for select to authenticated
  using (
    viewer_id = (select auth.uid())
    and (select private.current_session_is_active_device())
  );

comment on policy item_views_select_own on public.item_views is
  'Le spectateur lit SES vues seulement, depuis un appareil vérifié. Aucune autre politique : ni l''expéditeur, '
  'ni un autre destinataire ne lisent jamais une vue (aucun accusé de lecture, ADR 0038).';

-- -----------------------------------------------------------------------------
-- 3. Écriture, par l'action serveur seulement : public.mark_items_seen
-- -----------------------------------------------------------------------------

-- Marque comme vus, pour p_user_id, les items de p_item_ids (1 à 250
-- identifiants : une grille de calendrier compte au plus 200 items, ADR 0026,
-- D4 ; la borne protège la base d'un tableau démesuré).
--
-- Ordre : paramètres (22023), appareil vérifié (42501), verrous, insertion.
--
-- Verrous : les lignes de p_user_id dans calendar_recipients des calendriers
-- concernés sont verrouillées en partage (FOR KEY SHARE, ordre de
-- calendar_id) AVANT l'insertion. Pourquoi : le retrait du destinataire (ou
-- de son contact, en cascade) supprime ses vues par le trigger AFTER DELETE de
-- calendar_recipients ; ce trigger ne voit pas une vue encore non validée.
-- Avec le verrou, un retrait concurrent attend la fin de l'écriture puis
-- supprime la vue (même raisonnement que public.set_item_reaction). L'item
-- est verrouillé en FOR KEY SHARE par la clé étrangère elle-même.
--
-- Insertion : uniquement les items pour lesquels private.can_access_item
-- (LA règle d'accès : item prêt, calendrier non supprimé, destinataire actuel
-- avec sa clé, case ouverte dans son fuseau effectif, heure du serveur) est
-- vraie, évaluée dans l'instruction suivant le verrou (nouvel instantané), et
-- dont p_user_id n'est pas l'expéditeur (en V1 il n'est jamais destinataire,
-- mais can_access_item est vraie pour l'expéditeur : la condition est
-- indispensable). ON CONFLICT DO NOTHING : idempotente (un item déjà vu ne
-- change rien, deux appels simultanés n'échouent pas). Les doublons du
-- tableau sont absorbés (chaque item n'apparaît qu'une fois dans la jointure).
--
-- Pourquoi void et aucun refus pour un item inaccessible : renvoyer le nombre
-- accepté, ou refuser un item fermé, dirait à l'appelant si une case est
-- ouverte ou si un item existe (oracle). Le client n'en a pas besoin : il ne
-- marque que ce qu'il vient d'afficher.
create function public.mark_items_seen(
  p_user_id uuid,
  p_session_id uuid,
  p_item_ids uuid[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_session_id is null or p_item_ids is null
    or coalesce(array_ndims(p_item_ids), 0) <> 1
    or cardinality(p_item_ids) not between 1 and 250
    or array_position(p_item_ids, null) is not null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1
  from public.calendar_recipients as r
  where r.recipient_id = p_user_id
    and r.calendar_id in (select i.calendar_id from public.items as i where i.id = any (p_item_ids))
  order by r.calendar_id
  for key share of r;

  insert into public.item_views (item_id, viewer_id)
  select i.id, p_user_id
  from public.items as i
  where i.id = any (p_item_ids)
    and i.sender_id <> p_user_id
    and private.can_access_item(p_user_id, i.id)
  on conflict on constraint item_views_pkey do nothing;
end;
$$;

comment on function public.mark_items_seen(uuid, uuid, uuid[]) is
  'Marque comme vus par p_user_id les items p_item_ids (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0038), depuis la session p_session_id (appareil vérifié exigé : 42501). Tableau à une dimension de 1 à '
  '250 identifiants non NULL (22023 sinon, comme pour un identifiant NULL). N''insère que les items pour '
  'lesquels private.can_access_item(p_user_id, item) est vrai et dont p_user_id n''est pas l''expéditeur ; les '
  'autres sont ignorés en silence. Idempotente (ON CONFLICT DO NOTHING). Renvoie void quel que soit le nombre '
  'd''items acceptés (aucun oracle). Verrou : lignes du destinataire (FOR KEY SHARE). Sans journal.';

revoke all on function public.mark_items_seen(uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.mark_items_seen(uuid, uuid, uuid[]) to service_role;

-- -----------------------------------------------------------------------------
-- 4. Lecture agrégée : calendriers reçus avec au moins une case à voir
-- -----------------------------------------------------------------------------

-- Calendriers non supprimés dont le compte de la requête est destinataire
-- (appareil vérifié), qui ont au moins un item PRÊT, ouvert pour lui
-- (private.can_access_item) et sans ligne item_views pour lui. Expéditeur
-- exclu. Aucune ligne pour anon (pas d'EXECUTE), sans appareil vérifié ou
-- sans calendrier concerné, sans distinction. Sert les pastilles par
-- calendrier, la pastille de l'onglet « Reçus » et l'actualisation en
-- arrière-plan (ADR 0038).
--
-- SECURITY DEFINER : appelle private.can_access_item (aucun EXECUTE pour
-- authenticated) et lit items, calendars, calendar_recipients au-delà de la
-- RLS, mais seulement pour auth.uid() : elle ne dit rien d'un autre compte.
-- Pourquoi ne rien renvoyer pour une case fermée : elle n'est pas « à voir »,
-- et le dire révélerait avant reveal_local qu'un item attend (verrouillage
-- temporel).
--
-- Performance (alpha : ≤ 50 calendriers reçus, ≤ 200 items chacun) :
--   - calendriers reçus : calendar_recipients_recipient_id_owner_id_idx
--     (préfixe recipient_id) ; calendrier : sa clé primaire ;
--   - items d'un calendrier : items_calendar_id_reveal_local_idx, en plage
--     sur reveal_local grâce au PRÉFILTRE ci-dessous ;
--   - « pas encore vu » : anti-jointure par la clé primaire de item_views ;
--   - EXISTS s'arrête au premier item qui convient : un calendrier « à voir »
--     coûte en général un seul appel de private.can_access_item.
-- Le PRÉFILTRE `reveal_local <= (now() at time zone 'UTC') + 1 jour` n'est
-- qu'une condition NÉCESSAIRE de l'ouverture, jamais suffisante : une case
-- s'ouvre quand now() atteint reveal_local lu dans le fuseau effectif, soit
-- reveal_local (heure UTC murale) ≤ now() + décalage du fuseau, et aucun
-- décalage IANA n'atteint + 24 h (le plus grand est + 14 h). Il évite
-- d'appeler private.can_access_item sur les cases futures (la majorité d'un
-- calendrier de l'Avent en cours) ; LA décision reste private.can_access_item.
-- La sous-requête `offset 0` (barrière d'optimisation : Postgres ne la remonte
-- pas dans la requête englobante) garantit que le préfiltre et
-- l'anti-jointure, bon marché, sont évalués AVANT private.can_access_item
-- (coût élevé), et EXISTS arrête l'évaluation au premier item ouvert.
-- Mesuré en local (50 calendriers de 200 items, 100 passés et 100 futurs
-- chacun) : voir docs/DATA_MODEL.md.
create function private.received_unseen_calendars()
returns table (calendar_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with viewer as (
    select (select auth.uid()) as user_id
    where (select private.current_session_is_active_device())
  )
  select c.id
  from viewer as v
  join public.calendar_recipients as r on r.recipient_id = v.user_id
  join public.calendars as c on c.id = r.calendar_id and c.deleted_at is null
  where exists (
    select 1
    from (
      select i.id
      from public.items as i
      where i.calendar_id = c.id
        and i.status = 'ready'
        and i.sender_id <> v.user_id
        and i.reveal_local <= (now() at time zone 'UTC') + interval '1 day'
        and not exists (
          select 1 from public.item_views as w
          where w.item_id = i.id and w.viewer_id = v.user_id
        )
      offset 0
    ) as k
    where private.can_access_item(v.user_id, k.id)
  )
  order by c.id;
$$;

comment on function private.received_unseen_calendars() is
  'Identifiants des calendriers non supprimés dont le compte de la requête est destinataire (appareil vérifié) '
  'ayant au moins un item prêt, ouvert pour lui (private.can_access_item) et sans ligne public.item_views pour '
  'lui ; expéditeur exclu ; aucune ligne sinon (ADR 0038). Ne dit rien d''un autre compte ni d''une case '
  'fermée. SECURITY DEFINER, STABLE ; exposée par public.received_unseen_calendars.';

revoke all on function private.received_unseen_calendars() from public, anon;
grant execute on function private.received_unseen_calendars() to authenticated;

-- Enveloppe RPC (PostgREST n'expose que public) SECURITY INVOKER : la
-- fonction privilégiée reste dans private (comme calendar_item_slots).
create function public.received_unseen_calendars()
returns table (calendar_id uuid)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.calendar_id
  from private.received_unseen_calendars() as s;
$$;

comment on function public.received_unseen_calendars() is
  'Calendriers reçus ayant au moins une case ouverte et pas encore vue par le compte de la requête (RPC, '
  'authenticated ; ADR 0038) : une ligne (calendar_id) par calendrier non supprimé, appareil vérifié exigé ; '
  'aucune ligne sinon. SECURITY INVOKER sur private.received_unseen_calendars.';

revoke all on function public.received_unseen_calendars() from public, anon;
grant execute on function public.received_unseen_calendars() to authenticated;

-- -----------------------------------------------------------------------------
-- 5. Retrait d'un destinataire : ses vues disparaissent avec ses clés
-- -----------------------------------------------------------------------------

-- Version de la migration 20261212090000, étendue aux vues (ADR 0038).
-- Pourquoi supprimer les vues : l'ex-destinataire n'a plus accès aux items,
-- garder « tel compte a vu tel item » n'a plus d'objet (minimisation) ;
-- réajouté plus tard, il retrouve ses cases « à voir ». Retrait direct,
-- retrait du contact ou suppression d'un compte, en cascade. Seules les vues
-- de CE destinataire sur les items de CE calendrier sont touchées.
-- CREATE OR REPLACE : même OID, le trigger remove_item_keys et les droits
-- (aucun EXECUTE) sont conservés.
create or replace function private.calendar_recipients_remove_item_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_views as w
  using public.items as i
  where i.calendar_id = old.calendar_id
    and w.item_id = i.id
    and w.viewer_id = old.recipient_id;

  delete from public.item_reactions as x
  using public.items as i
  where i.calendar_id = old.calendar_id
    and x.item_id = i.id
    and x.author_id = old.recipient_id;

  delete from public.item_keys as k
  using public.items as i
  where i.calendar_id = old.calendar_id
    and k.item_id = i.id
    and k.recipient_id = old.recipient_id;
  return null;
end;
$$;

comment on function private.calendar_recipients_remove_item_keys() is
  'Trigger AFTER DELETE de public.calendar_recipients : supprime les clés, les réactions (ADR 0036) et les vues '
  '(ADR 0038) du destinataire retiré pour les items de ce calendrier (retrait direct, retrait d''un contact ou '
  'suppression d''un compte, en cascade).';

-- -----------------------------------------------------------------------------
-- 6. Remplacement du média : il redevient « à voir »
-- -----------------------------------------------------------------------------

-- Une vue porte sur UN média : après un remplacement, le destinataire n'a pas
-- vu la nouvelle photo ou vidéo. En pratique, un item vu est ouvert, donc gelé
-- (remplacement refusé, 55000) ; le cas ne se produit que si la case s'est
-- refermée pour tous les destinataires actuels (changement de fuseau vers
-- l'ouest, destinataire retiré) avant toute livraison, comme pour les
-- réactions. Trigger distinct de remove_reactions_on_replace (chacun retire
-- sa donnée ; le retour arrière de l'un ne touche pas l'autre). Mêmes choix :
-- AFTER (l'UPDATE a réussi), WHEN (new.revision <> old.revision) (la
-- confirmation d'un envoi et la pose de first_delivered_at ne touchent pas
-- les vues), sans SECURITY DEFINER (seuls des fonctions SECURITY DEFINER ou
-- le propriétaire de la base écrivent items).
create function private.items_remove_views_on_replace()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_views as w
  where w.item_id = new.id;
  return null;
end;
$$;

comment on function private.items_remove_views_on_replace() is
  'Trigger AFTER UPDATE OF revision de public.items (WHEN new.revision <> old.revision) : supprime les vues de '
  'l''item remplacé (ADR 0038) ; le nouveau média est de nouveau « à voir ». La confirmation d''un envoi et la '
  'pose de first_delivered_at (même révision) ne les touchent pas. Interne (aucun EXECUTE).';

revoke all on function private.items_remove_views_on_replace() from public, anon, authenticated;

create trigger remove_views_on_replace
  after update of revision on public.items
  for each row
  when (new.revision <> old.revision)
  execute function private.items_remove_views_on_replace();
