-- =============================================================================
-- Migration 20261204090000_data_hygiene
--
-- But (étape 8a, ADR 0022, D2 à D4) : HYGIÈNE DES DONNÉES, décidée en base et
-- exécutée par la route interne de maintenance (POST /api/internal/maintenance,
-- une fois par heure, ADR 0022, D1) avec le client service_role.
--   1. Limites : opération media_upload de private.auth_attempt_action (par
--      compte : 800 fichiers déposés par 24 h, verrou de 24 h), avec ses règles
--      et le couple ('media_upload', 'identifier') dans la liste fermée des
--      enveloppes, en comptage seulement (public.consume_auth_attempt, appelée
--      par la route de dépôt avant l'écriture) ;
--   2. index partiels des deux nouvelles purges : calendars_deleted_at_idx
--      (calendriers supprimés logiquement) et items_pending_updated_at_idx
--      (items en attente) ;
--   3. private.purge_deleted_calendars et private.purge_abandoned_items :
--      suppression définitive, par lots bornés, des calendriers supprimés
--      depuis plus de 24 h (cascade : destinataires, items, clés) et des items
--      restés en attente plus de 24 h (cascade : clés) ;
--   4. public.run_maintenance_purges (service_role) : toutes les purges de
--      lignes, sous un verrou consultatif de transaction, avec un compte par
--      catégorie ;
--   5. private.item_media_object_item_id et public.list_orphan_media
--      (service_role) : les fichiers du bucket item-media qui ne
--      correspondent à la révision actuelle d'aucun item existant, créés
--      depuis plus d'une heure, par lots de 500 au plus. Le serveur les
--      supprime ensuite par l'API de stockage (ADR 0022, D3).
--
-- Pourquoi la suppression des fichiers n'est pas faite ici : seule l'API de
-- stockage efface le fichier sur le disque du service de stockage (Supabase
-- interdit d'ailleurs la suppression SQL dans storage.objects, trigger
-- storage.protect_delete). La base DÉSIGNE les orphelins ; rien n'est
-- supprimé sans qu'elle l'ait désigné.
--
-- Gel définitif (ADR 0018, N1) et suppression d'un calendrier (ADR 0015, N7) :
-- la cascade passe. Le trigger private.items_apply_rules refuse la
-- suppression d'un item si private.item_is_open_for_any_recipient est vraie ;
-- cette règle exige un calendrier EXISTANT et non supprimé (jointure à
-- calendars, `c.deleted_at is null`), y compris pour un item déjà livré
-- (first_delivered_at posée). Pendant la cascade, la ligne du calendrier a
-- déjà disparu et la règle renvoie false ; et un calendrier supprimé
-- logiquement ne gèle déjà plus rien. Les clés étrangères des enfants sont
-- toutes en ON DELETE CASCADE (calendar_recipients, items, item_keys) ;
-- aucune autre table ne référence calendars ni items (notifications et
-- abonnements push référencent profiles). Les items en attente ne sont
-- jamais gelés (la règle exige status = 'ready', et un item livré ne repasse
-- jamais en attente : items_first_delivered_at_status_check).
--
-- Nouvelle valeur d'enum : Postgres ne sait pas la retirer ; le retour arrière
-- reconstruit private.auth_attempt_action à l'identique (15 valeurs) et
-- REFUSE de s'exécuter s'il existe un compteur media_upload (un verrouillage
-- peut-être actif ne doit pas être levé en silence). La valeur ajoutée n'est
-- utilisée que dans private.auth_attempt_policy, créée sans analyse du corps
-- (comme en 5b, 6 et 7b-1).
--
-- Retour arrière : supabase/rollbacks/20261204090000_data_hygiene.sql
-- Tests : supabase/tests/039_data_hygiene.test.sql (pgTAP), et complément
-- dans 022 (listes fermées).
-- ADR : docs/adr/0022-hygiene-des-donnees.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Limites de débit : media_upload
-- -----------------------------------------------------------------------------

alter type private.auth_attempt_action add value 'media_upload';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web), réglages des notifications, '
  'enregistrement et suppression d''un abonnement web push compris (notification_settings, par IP, compté par '
  'l''action serveur), fichiers chiffrés déposés (media_upload, par compte, compté par la route de dépôt '
  'avant l''écriture).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'emails d''invitation reçus, les items créés ou remplacés, les téléchargements et les fichiers déposés) '
  'ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées) :
--   - media_upload, par compte : 800 fichiers déposés par 24 h, puis verrou
--     de 24 h (ADR 0022, D4 ; relecture 5c-2, N2 ; relecture 8a, N3).
--     Pourquoi 800 : un item compte deux fichiers (photo et miniature) et
--     item_upload plafonne déjà les items créés ou remplacés à 300 par 24 h,
--     soit 600 fichiers pour un usage légitime complet ; les 200 de marge
--     couvrent les reprises, car les dépôts refusés (409 d'un fichier déjà en
--     place, taille fausse, item absent) sont comptés eux aussi, contre le
--     sondage et la relance automatisée. Pourquoi un verrou de 24 h d'emblée
--     (comme item_upload et item_download) : le compteur fait respecter un
--     BUDGET journalier de stockage écrit ; un verrou d'1 h doublé laisserait
--     reprendre 800 dépôts par paliers ;
--   - media_upload, par IP : règle déclarée aux mêmes valeurs (invariant du
--     test 007 : private.record_auth_attempt lit la règle en `into strict`),
--     jamais atteinte (hors liste fermée) : la route de dépôt compte déjà
--     l'IP par calendar_change.
-- Pourquoi compté par la route (public.consume_auth_attempt) et non en base
-- par une fonction d'écriture (comme item_upload) : le dépôt n'appelle
-- aucune fonction de la base, il écrit directement dans le stockage par
-- l'API (ADR 0017, D3). Le sujet est l'empreinte à clé du compte calculée par
-- le serveur (même empreinte que mfa_verify par compte), jamais une donnée
-- du client.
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
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_download', 'identifier', 2000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_download', 'ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('notification_settings', 'identifier', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('notification_settings', 'ip', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('media_upload', 'identifier', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('media_upload', 'ip', 800, interval '24 hours', interval '24 hours', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('media_upload', 'identifier') en lecture et
-- comptage (route de dépôt), jamais en effacement : un dépôt réussi ne rend
-- pas de budget. Le couple par IP n'y figure pas (l'IP de la route de dépôt
-- est comptée par calendar_change).
-- Pourquoi par compte dans la liste fermée, alors que les autres compteurs
-- par compte (item_upload, item_download…) n'y sont pas : ceux-là sont tenus
-- par une fonction de la base qui fait l'opération ; le dépôt, lui, n'en
-- appelle aucune (voir plus haut). Une action serveur boguée pourrait
-- gonfler ce compteur (pas l'effacer) : elle ne ferait que se bloquer
-- elle-même.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings ni
        -- media_upload.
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
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change, item_download et '
  'notification_settings par IP seulement ; media_upload par compte seulement) ou pour l''effacement '
  '(p_for_clear = true ; device_verification par compte compris ; jamais media_upload). Faux pour toute '
  'valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Index des nouvelles purges
-- -----------------------------------------------------------------------------

-- Requête servie : private.purge_deleted_calendars, `where deleted_at <=
-- now() - interval '24 hours' order by deleted_at limit 50`, une fois par
-- heure. Partiel : seuls les calendriers supprimés (une minorité, et chacun
-- au plus 25 h) y figurent ; le prédicat `deleted_at <= …` implique `deleted_at
-- is not null`, le planificateur l'utilise donc. Sans lui, chaque passage
-- lirait toute la table.
create index calendars_deleted_at_idx on public.calendars (deleted_at) where deleted_at is not null;

comment on index public.calendars_deleted_at_idx is
  'Partiel (calendriers supprimés logiquement) : purge définitive 24 h après la suppression '
  '(private.purge_deleted_calendars).';

-- Requête servie : private.purge_abandoned_items, `where status = 'pending'
-- and updated_at <= now() - interval '24 hours' order by updated_at limit
-- 1000`, une fois par heure. Partiel : les items en attente sont rares (un
-- envoi dure quelques secondes) ; sans lui, chaque passage lirait tous les
-- items. Pourquoi updated_at et non created_at : voir
-- private.purge_abandoned_items.
create index items_pending_updated_at_idx on public.items (updated_at) where status = 'pending';

comment on index public.items_pending_updated_at_idx is
  'Partiel (items en attente) : purge des envois abandonnés depuis plus de 24 h '
  '(private.purge_abandoned_items).';

-- -----------------------------------------------------------------------------
-- 3. Purges définitives des calendriers supprimés et des envois abandonnés
-- -----------------------------------------------------------------------------

-- Calendriers supprimés logiquement depuis plus de 24 h (ADR 0022, D2) :
-- suppression DÉFINITIVE de la ligne ; destinataires, items et clés partent
-- en cascade (clés étrangères ON DELETE CASCADE ; le trigger de gel laisse
-- passer, voir l'en-tête). Il n'existe aucune restauration.
--
-- Lots : 50 calendriers au plus par appel, les plus anciens d'abord. Pourquoi
-- borner : un calendrier peut porter 200 items, 30 destinataires et donc
-- jusqu'à 200 × 31 clés ; 50 calendriers pleins font environ 300 000 lignes
-- dans une seule transaction, ce qui reste raisonnable, alors qu'un arriéré
-- non borné (panne du planificateur, suppressions en masse) pourrait en
-- faire bien plus et tenir des verrous longtemps. 50 par heure, soit 1 200
-- par jour : bien au-delà des suppressions attendues ; un arriéré se résorbe
-- sur les passages suivants (les lignes restent inaccessibles en attendant).
-- `for update skip locked` : un calendrier tenu par une autre transaction
-- est laissé au passage suivant plutôt que d'attendre.
-- Aucun événement de journal : la suppression a déjà été journalisée
-- (calendar_deleted) ; la purge n'est pas un acte d'un utilisateur.
-- SECURITY DEFINER : aucun rôle de l'API n'a le droit de supprimer dans
-- calendars. Interne : appelée par public.run_maintenance_purges seulement.
create function private.purge_deleted_calendars()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with doomed as (
    select c.id
    from public.calendars as c
    where c.deleted_at <= now() - interval '24 hours'
    order by c.deleted_at
    limit 50
    for update skip locked
  ),
  purged as (
    delete from public.calendars as c
    using doomed as d
    where c.id = d.id
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_deleted_calendars() is
  'Supprime définitivement les calendriers supprimés logiquement depuis plus de 24 h (deleted_at), par lots de '
  '50 au plus (les plus anciens d''abord, lignes verrouillées ailleurs laissées au passage suivant), avec leurs '
  'destinataires, items (livrés compris) et clés en cascade ; renvoie le nombre de calendriers supprimés. '
  'Idempotente. Interne : appelée par public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_deleted_calendars() from public, anon, authenticated;

-- Items restés en attente plus de 24 h (ADR 0022, D2) : envoi abandonné
-- (création ou remplacement jamais confirmé), suppression de la ligne ; ses
-- clés partent en cascade. Un envoi réel dure quelques secondes.
--
-- Pourquoi updated_at et non created_at (précision de l'ADR 0022, D2, qui dit
-- « créés ») : un REMPLACEMENT repasse un item ancien en attente sans changer
-- created_at. Avec created_at, un remplacement en cours d'un item créé il y a
-- une semaine serait supprimé à la minute. updated_at est la date d'entrée
-- dans l'état d'attente : en attente, une ligne ne change que par la
-- confirmation (qui la fait sortir de l'état) ou par un nouveau remplacement
-- (qui repart de zéro) ; la pose de first_delivered_at, seul changement qui
-- ne touche pas updated_at, est impossible en attente.
-- Pourquoi supprimer aussi un item remplacé puis abandonné : ses clés de
-- l'ancienne révision ont été supprimées au remplacement et il n'est plus
-- lisible par personne (status pending) ; la ligne n'a plus d'usage. Il n'est
-- jamais gelé : un remplacement est refusé dès que la case est ouverte ou
-- l'item livré.
--
-- Lots : 1 000 items au plus par appel (chacun au plus 31 clés) ; 24 000 par
-- jour, bien au-delà des 300 créations ou remplacements par compte et par
-- 24 h d'un usage réel. `for update skip locked` : un item tenu par une
-- confirmation concurrente (mark_item_uploaded, `for update`) est laissé ; si
-- la confirmation passe, il n'est plus en attente.
-- Aucun événement de journal (comme ci-dessus). SECURITY DEFINER : aucun rôle
-- de l'API n'a le droit de supprimer dans items. Interne.
create function private.purge_abandoned_items()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with doomed as (
    select i.id
    from public.items as i
    where i.status = 'pending'
      and i.updated_at <= now() - interval '24 hours'
    order by i.updated_at
    limit 1000
    for update skip locked
  ),
  purged as (
    delete from public.items as i
    using doomed as d
    where i.id = d.id
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_abandoned_items() is
  'Supprime les items restés en attente (pending) depuis plus de 24 h, comptés depuis l''entrée dans l''état '
  'd''attente (updated_at : création ou dernier remplacement), par lots de 1 000 au plus (les plus anciens '
  'd''abord, lignes verrouillées ailleurs laissées au passage suivant), avec leurs clés en cascade ; renvoie '
  'le nombre d''items supprimés. Un item en attente n''est jamais gelé. Idempotente. Interne : appelée par '
  'public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_abandoned_items() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. Point d'entrée des purges de lignes : public.run_maintenance_purges
-- -----------------------------------------------------------------------------

-- Appelée par la route interne de maintenance (ADR 0022, D1) avec le client
-- service_role, une fois par heure. Exécute, dans l'ordre, les purges
-- existantes puis les deux nouvelles : calendriers d'abord (leurs items en
-- attente partent avec eux), puis items en attente.
--
-- Réponse : une ligne, un compte par catégorie (aucun identifiant, aucune
-- date) ; la route n'en garde que la somme (`rows`). Les lignes supprimées en
-- cascade (destinataires, items et clés d'un calendrier, clés d'un item) ne
-- sont pas comptées. Pourquoi un détail plutôt qu'un total : il coûte
-- autant, sert la supervision (8c) et les tests, et ne dit rien de
-- personne.
--
-- Concurrence : verrou consultatif de TRANSACTION (pg_try_advisory_xact_lock),
-- comme public.claim_due_notifications : un second appel simultané ne fait
-- RIEN et ne renvoie AUCUNE ligne (il n'attend pas ; le passage suivant, une
-- heure plus tard, reprendra). Pourquoi en plus de `skip locked` : sans le
-- verrou, deux appels feraient le même travail en parallèle sur les purges
-- existantes, qui ne sautent pas les lignes verrouillées et attendraient
-- l'une l'autre. Clé : hashtextextended('lueur.run_maintenance_purges', 0),
-- dans l'espace des verrous consultatifs à une clé ; une collision ne ferait
-- que sauter un passage.
--
-- Pourquoi les purges existantes ne sont pas découpées en lots : elles
-- touchent des lignes petites et sans cascade (journal, compteurs,
-- réservations de pseudo, invitations, délais), servies par leurs index de
-- purge, et l'appel horaire en borne le volume à une heure d'activité ; le
-- premier passage après la mise en production rattrape, une seule fois, ce
-- qui s'est accumulé depuis les étapes 3 et 4 (quelques milliers de lignes
-- en bêta).
--
-- SECURITY DEFINER : les purges appelées sont internes (aucun EXECUTE pour
-- les rôles de l'API, sauf les cinq anciennes, ouvertes à service_role).
-- VOLATILE : écrit.
create function public.run_maintenance_purges()
returns table (
  audit_events bigint,
  auth_attempts bigint,
  released_pseudos bigint,
  contact_invitations bigint,
  contact_invitation_cooldowns bigint,
  calendars bigint,
  pending_items bigint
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
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus) et items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus). Renvoie une ligne : le nombre de lignes supprimées '
  'par catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

-- -----------------------------------------------------------------------------
-- 5. Fichiers orphelins du bucket item-media
-- -----------------------------------------------------------------------------

-- Item d'un chemin du bucket : l'identifiant de l'item si le nom a EXACTEMENT
-- la forme écrite par private.item_media_object_name
-- ({calendar_id}/{item_id}/{revision}/photo|thumbnail, UUID canoniques en
-- minuscules, révision entière positive sans zéro de tête), NULL sinon.
-- Pourquoi une fonction : la jointure des orphelins doit atteindre l'item par
-- sa clé primaire (index items_pkey) à partir du nom du fichier, et la
-- conversion en uuid ne doit JAMAIS échouer sur un nom inattendu (fichier
-- déposé à la main, ancien format) : le CASE garantit que la conversion n'est
-- évaluée qu'après la vérification de la forme, ce qu'un AND dans un WHERE ne
-- garantit pas. « collate "C" » : classes de caractères indépendantes de la
-- langue de la base.
create function private.item_media_object_item_id(p_name text)
returns uuid
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_name collate "C" ~ ('^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/'
                                || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/'
                                || '[1-9][0-9]{0,9}/(photo|thumbnail)$')
      then pg_catalog.split_part(p_name, '/', 2)::uuid
  end;
$$;

comment on function private.item_media_object_item_id(text) is
  'Identifiant de l''item d''un chemin du bucket item-media de la forme exacte '
  '{calendar_id}/{item_id}/{revision}/photo|thumbnail (UUID en minuscules, révision entière positive), NULL pour '
  'tout autre nom (jamais d''erreur de conversion). Sert la jointure de public.list_orphan_media par la clé '
  'primaire de items. Interne (aucun EXECUTE).';

revoke all on function private.item_media_object_item_id(text) from public, anon, authenticated;

-- Orphelins (ADR 0022, D3) : objets du bucket item-media dont le nom n'est
-- ni la photo ni la miniature de la RÉVISION ACTUELLE d'un item EXISTANT
-- (révision remplacée, item retiré ou purgé, calendrier purgé, chemin
-- inconnu), et créés depuis plus d'une heure (marge pour un dépôt ou un
-- remplacement en cours). Un item d'un calendrier supprimé logiquement mais
-- pas encore purgé existe encore : ses fichiers attendent la purge de la
-- ligne (au plus 25 h), puis deviennent orphelins.
-- Le serveur supprime les noms renvoyés par l'API de stockage (service_role),
-- qui retire aussi leur ligne de storage.objects ; une erreur laisse le
-- fichier pour le passage suivant. Aucun nom n'est journalisé, ni ici ni par
-- la route (ADR 0022, D1 : compteurs seulement).
--
-- Colonnes lues de storage.objects : bucket_id, name, created_at seulement,
-- présentes dans toutes les versions de l'API de stockage (Cloud et
-- auto-hébergé) ; les colonnes de versionnement (archived_at,
-- is_delete_marker…) ne le sont pas, et le bucket n'est pas versionné. Un
-- created_at NULL (jamais écrit par l'API) n'est jamais désigné : la base ne
-- désigne que ce qu'elle sait dater.
-- Lecture de storage.objects : par les droits du propriétaire de la fonction
-- (postgres, qui a SELECT et contourne la RLS de storage), comme
-- public.mark_item_uploaded.
--
-- Efficacité : la jointure porte sur l'égalité items.id =
-- private.item_media_object_item_id(o.name), puis sur le nom exact. Le
-- planificateur en fait une anti-jointure par hachage (plan relevé en local
-- sur 20 000 objets : un parcours des objets du bucket, un parcours de
-- items, sans tri) ou une boucle imbriquée sur la clé primaire items_pkey
-- selon les volumes ; dans les deux cas le coût est linéaire en nombre de
-- fichiers et d'items, une fois par heure, et la lecture s'arrête dès
-- p_limit orphelins trouvés. Une comparaison du nom aux chemins calculés de
-- TOUS les items (sans extraire l'identifiant) serait quadratique. Pourquoi pas un index sur
-- storage.objects (created_at) : le schéma storage appartient au service de
-- stockage, la migration n'y crée rien. Évolution si le bucket devient très
-- grand : un curseur (nom à partir duquel reprendre) en paramètre.
-- Limite connue : un objet déjà désigné dont la suppression échoue à chaque
-- passage reste en tête des lots ; plus de 500 échecs permanents
-- bloqueraient le reste (signalé par le compteur `failed` de la route).
--
-- p_limit : 1 à 500 (22023 sinon, message neutre), comme
-- claim_due_notifications. STABLE : lecture seule (PostgREST l'exécute en
-- transaction en lecture seule). SECURITY DEFINER : service_role n'a aucun
-- droit sur items.
create function public.list_orphan_media(p_limit integer)
returns table (name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return query
  select o.name
  from storage.objects as o
  where o.bucket_id = private.item_media_bucket()
    and o.created_at < now() - interval '1 hour'
    and not exists (
      select 1
      from public.items as i
      where i.id = private.item_media_object_item_id(o.name)
        and o.name collate "C" in (
          private.item_media_object_name(i.calendar_id, i.id, i.revision, 'photo'),
          private.item_media_object_name(i.calendar_id, i.id, i.revision, 'thumbnail')
        )
    )
  limit p_limit;
end;
$$;

comment on function public.list_orphan_media(integer) is
  'Fichiers orphelins du bucket item-media (tâche de maintenance, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D3) : noms des objets créés depuis plus d''une heure qui ne sont ni la photo ni la miniature de la '
  'révision actuelle d''un item existant (révision remplacée, item retiré ou purgé, calendrier purgé, chemin '
  'inconnu), au plus p_limit (1 à 500, 22023 sinon), sans ordre garanti. Le serveur les supprime par l''API de '
  'stockage ; aucun nom n''est journalisé. Lit bucket_id, name et created_at de storage.objects seulement. '
  'SECURITY DEFINER, STABLE.';

revoke all on function public.list_orphan_media(integer) from public, anon, authenticated;
grant execute on function public.list_orphan_media(integer) to service_role;

-- -----------------------------------------------------------------------------
-- 6. Commentaires mis à jour (objets existants)
-- -----------------------------------------------------------------------------

comment on column public.calendars.deleted_at is
  'Suppression logique (UTC, heure du serveur, imposée par trigger), NULL si actif. Définitive : un calendrier '
  'supprimé ne change plus ; sa ligne est supprimée définitivement 24 h après, avec ses destinataires, items et '
  'clés (private.purge_deleted_calendars, ADR 0022).';
