-- =============================================================================
-- Migration 20261201090000_item_delivery
--
-- But (étape 6, ADR 0018, D1, D2 et D6) : DÉCISION EN BASE de la livraison
-- d'un fichier chiffré et GEL DÉFINITIF à la première livraison (condition
-- bloquante N1 de l'ADR 0015). L'Edge Function de révélation (reveal-item)
-- appelle public.authorize_item_delivery avec le client service_role, puis crée
-- une URL signée de 60 s pour le chemin renvoyé.
--   1. Journal et limites : événement item_first_delivered de
--      audit.audit_action ; opération item_download de
--      private.auth_attempt_action (par compte, tenue en base : 2000 par 24 h ;
--      par IP, comptée par la route web : 3000 par 24 h), avec ses règles et
--      le couple ('item_download', 'ip') dans la liste fermée des enveloppes ;
--   2. colonne public.items.first_delivered_at : date de la première
--      livraison à un autre compte que l'expéditeur, posée une fois, jamais
--      modifiée ni effacée (trigger), illisible par les clients (droits par
--      colonne), sans effet sur updated_at ;
--   3. private.item_is_open_for_any_recipient : vraie aussi dès que
--      first_delivered_at est posée (gel définitif ; signature inchangée) ;
--      remplacement, retrait (fonctions et trigger) et calendar_item_slots
--      s'appuient déjà sur elle ;
--   4. private.session_satisfies_mfa (étape MFA d'une session donnée, aal2
--      si le compte a un facteur vérifié) et public.authorize_item_delivery :
--      session liée à un appareil vérifié et à l'étape MFA, compteur
--      item_download, private.can_access_item, pose du gel et
--      journal pour un destinataire, chemin du fichier de la révision actuelle.
--
-- Pourquoi la pose du gel se fait ici et pas dans l'Edge Function : elle doit
-- être ATOMIQUE avec la décision d'accès (même transaction, même verrou de
-- ligne) ; et la règle d'accès reste unique, en base (ADR 0018, alternatives).
--
-- Réponses de authorize_item_delivery (messages neutres, sans écho) :
-- exceptions 22023 paramètres invalides, 42501 session sans appareil vérifié
-- ou sans l'étape MFA (aal2 exigé si le compte a un facteur vérifié),
-- 23514 compteur item_download épuisé ; NULL (sans exception) pour TOUT refus
-- d'accès (item inconnu, d'un autre calendrier, en attente, pas encore ouvert,
-- calendrier supprimé, destinataire retiré ou sans clé) : aucun oracle, et la
-- tentative refusée reste comptée (la transaction est validée). L'Edge
-- Function traduit NULL en 404.
--
-- Nouvelles valeurs d'enum : Postgres ne sait pas les retirer ; le retour
-- arrière reconstruit les deux types à l'identique et REFUSE de s'exécuter si
-- le journal contient un événement item_first_delivered, s'il existe un
-- compteur item_download, ou si un item porte une date de première livraison.
-- Les valeurs ajoutées ne sont utilisées que dans des corps plpgsql (résolus à
-- l'exécution) et dans private.auth_attempt_policy, créée sans analyse du
-- corps (comme en 5b).
--
-- Retour arrière : supabase/rollbacks/20261201090000_item_delivery.sql
-- Tests : supabase/tests/036_item_delivery.test.sql (pgTAP), et compléments
-- dans 022 (listes fermées) et 032 (droits par colonne).
-- ADR : docs/adr/0018-revelation-et-urls-signees.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Journal et limites de débit
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'item_first_delivered';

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
  'public.authorize_item_delivery seulement.';

alter type private.auth_attempt_action add value 'item_download';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'emails d''invitation reçus, les items créés ou remplacés et les téléchargements) ou ip.';

-- Règles de la nouvelle opération (les autres lignes sont inchangées) :
--   - item_download, par compte : 2000 téléchargements autorisés par 24 h,
--     puis verrou de 24 h (ADR 0018, D6). Pourquoi 2000 : un calendrier compte
--     au plus 200 photos et 200 miniatures ; une consultation complète, répétée
--     plusieurs fois par jour, reste loin du plafond ; au-delà, l'usage
--     ressemble à une aspiration. Pourquoi un verrou de 24 h d'emblée (comme
--     item_upload et contact_invitation) plutôt qu'1 h doublé (comme
--     calendar_change) : avec 1 h doublé, un script reprendrait 2000
--     téléchargements après 1 h, puis 2 h, puis 4 h… soit 4 à 5 fois le
--     plafond dans la première journée ; le verrou de 24 h fait respecter le
--     budget « 2000 par 24 h » tel quel, et le plafond laisse cinq fois la
--     marge d'un usage normal (un faux positif est très improbable). Compté
--     EN BASE par public.authorize_item_delivery (comme item_upload) : une
--     action serveur ne peut ni l'effacer ni le gonfler ;
--   - item_download, par IP : 3000 par 24 h, verrou de 24 h, compté par la
--     route web GET /api/item-reveal/… (ADR 0018, D4) par
--     public.consume_auth_attempt avant l'appel de l'Edge Function. Pourquoi
--     3000 (et non 2000) : plusieurs membres d'un foyer partagent une IP ; une
--     consultation complète en coûte au plus 400. Même verrou de 24 h, pour la
--     même raison que par compte (budget journalier, pas de reprise par paliers).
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
      ('item_download', 'ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes : ('item_download', 'ip') en lecture et
-- comptage (route web de l'ADR 0018, D4), jamais en effacement. Le compteur
-- par compte n'y figure pas : il est tenu en base par
-- public.authorize_item_delivery.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change ni item_download.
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
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change et item_download par IP seulement) '
  'ou pour l''effacement (p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation, '
  'public.create_item, public.replace_item_media et public.authorize_item_delivery (aucun EXECUTE).';

-- -----------------------------------------------------------------------------
-- 2. Colonne first_delivered_at (gel définitif, ADR 0018, D1)
-- -----------------------------------------------------------------------------

-- Date de la PREMIÈRE livraison de l'item à un autre compte que son
-- expéditeur (URL signée accordée, pas téléchargement effectif : un gel un peu
-- tôt est sans risque, un gel manqué ne l'est pas). NULL tant que personne
-- d'autre que l'expéditeur ne l'a reçu.
-- Pourquoi une colonne de items (et non une table des livraisons) : seul le
-- FAIT de la première livraison sert une règle (le gel) ; une ligne par
-- livraison et par destinataire serait un journal de lecture que rien
-- n'exige (le journal de sécurité garde l'événement item_first_delivered).
-- Dépend de l'item seul (3NF) ; ce n'est pas une donnée dérivée : aucune autre
-- colonne ne permet de la recalculer (un destinataire retiré ou parti vers
-- l'ouest ne « voit » plus la case, l'item reste pourtant gelé).
-- Ajout d'une colonne NULL sans défaut : aucune réécriture de la table.
alter table public.items
  add column first_delivered_at timestamptz;

-- Un item livré est forcément prêt (un item en attente n'a jamais été lisible),
-- et livré après sa création. Les deux contraintes s'ajoutent sur des lignes
-- toutes à NULL : validation immédiate et sans risque.
alter table public.items
  add constraint items_first_delivered_at_check check (first_delivered_at >= created_at),
  add constraint items_first_delivered_at_status_check check (first_delivered_at is null or status = 'ready');

comment on column public.items.first_delivered_at is
  'Date (UTC, heure du serveur, clock_timestamp() imposée par trigger) de la première livraison de l''item à un '
  'autre compte que son expéditeur (URL signée accordée par public.authorize_item_delivery), NULL avant. Posée '
  'une fois, jamais modifiée ni effacée (trigger apply_rules) ; dès qu''elle est posée, l''item est gelé '
  'DÉFINITIVEMENT (private.item_is_open_for_any_recipient). Illisible par les clients (droits par colonne : '
  'aucun accusé de lecture entre destinataires ni vers l''expéditeur) ; ne change pas updated_at.';
comment on constraint items_first_delivered_at_check on public.items is
  'Une première livraison est postérieure à la création de l''item.';
comment on constraint items_first_delivered_at_status_check on public.items is
  'Seul un item prêt (ready) peut avoir été livré ; un remplacement (retour en pending) est donc impossible '
  'après une livraison (gel).';

-- Pas d'index : first_delivered_at n'est lue que sur la ligne d'un item déjà
-- trouvé par sa clé primaire (gel, livraison) ; aucune requête ne liste les
-- items livrés.

-- Droits par colonne : first_delivered_at n'est lisible par AUCUN client.
-- Pourquoi : la RLS filtre des lignes, pas des colonnes ; un destinataire qui
-- lit un item ouvert chez lui apprendrait sinon la date à laquelle un AUTRE
-- destinataire l'a reçu (les destinataires ne se voient pas entre eux), et
-- l'expéditeur recevrait un accusé de lecture que les specs ne prévoient pas.
-- L'état utile à l'expéditeur (case gelée) reste lisible par
-- public.calendar_item_slots (is_open). Les autres colonnes restent lisibles
-- comme avant (le site web nomme toujours ses colonnes, jamais `*`).
revoke select on table public.items from authenticated;
grant select (
  id, calendar_id, sender_id, revision, reveal_local, media_type, audience_type, status,
  photo_hash, thumbnail_hash, photo_size, thumbnail_size, created_at, updated_at
) on table public.items to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Gel définitif
-- -----------------------------------------------------------------------------

-- LA règle du gel, étendue (ADR 0018, D1 ; condition N1 de l'ADR 0015) : vraie
-- dès que first_delivered_at est posée, quels que soient les destinataires
-- actuels et leurs fuseaux (une photo vue ne change plus, même si son seul
-- destinataire est retiré ou part vers l'ouest) ; sinon, comme en 5b, dès que
-- la case est ouverte pour au moins un destinataire ACTUEL.
-- Conditions communes inchangées : item prêt, calendrier existant et non
-- supprimé. Pourquoi garder la jointure au calendrier même pour un item livré :
-- pendant la suppression en cascade d'un calendrier ou d'un compte, la ligne
-- du calendrier a déjà disparu, la fonction renvoie false et la cascade passe
-- (le calendrier entier reste supprimable, ADR 0015, N7) ; un calendrier
-- supprimé logiquement n'accepte de toute façon plus aucune écriture (P0002).
-- Pourquoi la sous-requête des destinataires est devenue un EXISTS (et non
-- une jointure) : un item livré dont plus aucun destinataire n'existe doit
-- rester gelé ; une jointure interne n'aurait renvoyé aucune ligne.
-- Signature, VOLATILE, SECURITY DEFINER et droits inchangés (`create or
-- replace` garde l'OID et l'absence d'EXECUTE) : remplacement et retrait
-- (fonctions et trigger apply_rules) et calendar_item_slots l'appellent déjà.
create or replace function private.item_is_open_for_any_recipient(p_item_id uuid)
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
    where i.id = p_item_id
      and i.status = 'ready'
      and c.deleted_at is null
      and (
        -- Gel définitif : livré au moins une fois à un destinataire.
        i.first_delivered_at is not null
        or exists (
          select 1
          from public.calendar_recipients as r
          join public.profiles as p on p.user_id = r.recipient_id
          where r.calendar_id = i.calendar_id
            -- clock_timestamp() et non now() (relecture 5b, N2) : now() est l'heure du
            -- début de la transaction ; une écriture qui a attendu un verrou pendant
            -- que la date passait verrait encore la case fermée. Pour le gel, le sens
            -- prudent est « gelé plus tôt ». can_access_item garde now() : une erreur
            -- y va dans le sens du refus.
            -- Instants comparés, comme dans can_access_item (heure d'hiver).
            and pg_catalog.clock_timestamp() >= (i.reveal_local at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))
        )
      )
  );
$$;

comment on function private.item_is_open_for_any_recipient(uuid) is
  'Règle du gel (specs 5, ADR 0015 et 0018) : vrai si l''item est ready, son calendrier existant et non supprimé, et '
  'soit l''item a déjà été livré à un destinataire (first_delivered_at posée : gel DÉFINITIF, quels que soient les '
  'destinataires actuels et leurs fuseaux), soit clock_timestamp() atteint l''instant reveal_local AT TIME ZONE le '
  'fuseau effectif d''au moins un destinataire actuel (fuseau le plus en avance). Ne dépend pas des clés (sinon '
  'supprimer les clés contournerait le gel). SECURITY DEFINER, VOLATILE (clock_timestamp(), relecture 5b, N2). '
  'Interne (aucun EXECUTE).';

-- Règles des items, étendues à first_delivered_at (tous rôles, défense en
-- profondeur : seules les fonctions SECURITY DEFINER écrivent la table) :
--   - insertion : first_delivered_at NULL imposée (en plus des règles 5b) ;
--   - POSE (NULL → valeur) : seule, une fois, sur un item prêt, sans aucun
--     autre changement ; datée par le serveur (clock_timestamp(), comme le gel
--     qui la lit) ; created_at et updated_at conservés (le trigger
--     set_updated_at ne se déclenche pas pour la pose, voir plus bas) ;
--   - toute autre modification ou tout effacement d'une valeur posée : 42501 ;
--   - remplacement (révision + 1) ou suppression d'un item livré : 55000 (gel,
--     par private.item_is_open_for_any_recipient, et explicitement pour le
--     remplacement : même sans calendrier actif, un item livré ne repasse
--     jamais en pending).
-- Qui peut poser : la base ne sait pas distinguer proprement l'appelant d'un
-- UPDATE. Toutes les fonctions SECURITY DEFINER s'exécutent sous le même
-- propriétaire (postgres), et un drapeau de session (set_config) serait
-- positionnable par n'importe quelle session : ce serait un faux contrôle. La
-- garantie repose donc sur les droits, vérifiés par les tests : aucun rôle de
-- l'API (anon, authenticated, service_role) n'a INSERT, UPDATE ni DELETE sur
-- items, aucune politique RLS n'ouvre d'écriture, et seule
-- public.authorize_item_delivery, parmi les fonctions, écrit cette colonne. Le
-- trigger garantit le reste pour tous, propriétaire compris : une pose ne peut
-- être ni antidatée, ni répétée, ni annulée, ni combinée à un autre changement.
-- Corps 5b repris à l'identique pour le reste.
create or replace function private.items_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.status := 'pending';
    new.first_delivered_at := null;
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

  if new.first_delivered_at is distinct from old.first_delivered_at then
    -- Seule la pose est permise : NULL → valeur, une fois, item prêt, rien
    -- d'autre ne change (ni révision, ni état, ni empreintes, ni tailles).
    if old.first_delivered_at is not null
      or new.first_delivered_at is null
      or old.status <> 'ready'
      or new.status is distinct from old.status
      or new.revision is distinct from old.revision
      or new.photo_hash is distinct from old.photo_hash
      or new.thumbnail_hash is distinct from old.thumbnail_hash
      or new.photo_size is distinct from old.photo_size
      or new.thumbnail_size is distinct from old.thumbnail_size then
      raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
    end if;
    -- Date du serveur, quelle que soit la valeur fournie ; created_at et
    -- updated_at conservés (la pose n'est pas une modification du contenu, et
    -- un updated_at changé dirait à un autre destinataire quand l'item a été
    -- reçu).
    new.first_delivered_at := pg_catalog.clock_timestamp();
    new.created_at := old.created_at;
    new.updated_at := old.updated_at;
    return new;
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

  -- Gel : un item livré n'est jamais remplacé (définitif), une case ouverte
  -- pour un destinataire actuel non plus.
  if old.first_delivered_at is not null or private.item_is_open_for_any_recipient(old.id) then
    raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end;
$$;

comment on function private.items_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE OR DELETE de public.items (tous les rôles) : insertion en révision 1, '
  'pending, non livrée, dates du serveur ; colonnes signées immuables ; first_delivered_at posée une seule fois '
  '(NULL vers valeur, item prêt, sans autre changement, datée par clock_timestamp(), created_at et updated_at '
  'conservés), jamais modifiée ni effacée ; à révision égale, seulement pending → ready ; remplacement par '
  'révision + 1 en pending ; remplacement et suppression refusés (55000) si l''item a été livré ou si la case est '
  'ouverte pour un destinataire actuel (private.item_is_open_for_any_recipient) ; 42501 sinon. La cascade '
  'd''un calendrier ou d''un compte supprimé passe.';

-- updated_at n'est pas touchée par la pose de first_delivered_at (voir
-- items_apply_rules) : le trigger générique private.set_updated_at() la
-- remettrait à now() ; il est recréé avec une condition WHEN. Pourquoi
-- WHEN plutôt qu'une exception dans private.set_updated_at() : cette fonction
-- sert toutes les tables, elle reste générique. Le trigger garde le même nom
-- et la même fonction (contrôle 000 « updated_at maintenu par trigger »).
-- Dans un trigger BEFORE, WHEN est évalué juste avant l'appel, sur la ligne
-- déjà passée par apply_rules (ordre alphabétique des triggers).
drop trigger set_updated_at on public.items;

create trigger set_updated_at
  before update on public.items
  for each row
  when (old.first_delivered_at is not distinct from new.first_delivered_at)
  execute function private.set_updated_at();

comment on trigger set_updated_at on public.items is
  'Maintient updated_at (private.set_updated_at) à chaque modification, sauf la pose de first_delivered_at '
  '(qui n''est pas une modification du contenu et ne doit rien révéler aux autres destinataires).';

comment on table public.items is
  'Items (étape 5b, ADR 0015) : une photo programmée d''un calendrier. Le serveur ne connaît que des '
  'identifiants, une date flottante, des empreintes et des tailles : photo et miniature sont chiffrées sur '
  'l''appareil et stockées dans le bucket item-media ({calendar_id}/{item_id}/{revision}/photo et /thumbnail). '
  'Écrits uniquement par les fonctions service_role (create_item, mark_item_uploaded, replace_item_media, '
  'delete_item, et authorize_item_delivery pour first_delivered_at). Lisibles par l''expéditeur ; par un '
  'destinataire seulement si private.can_access_item (item prêt, case ouverte dans son fuseau effectif), depuis '
  'un appareil vérifié ; first_delivered_at n''est lisible par aucun client. Les cases fermées se lisent par '
  'public.calendar_item_slots (identifiant, date, type, état). Gel : remplacement et retrait refusés dès que la '
  'case est ouverte pour un destinataire actuel, et définitivement dès la première livraison (trigger apply_rules, '
  'ADR 0018).';

comment on function private.can_access_item(uuid, uuid) is
  'Seule règle d''accès au contenu d''un item (specs 5 et 8 ter, ADR 0015) : vrai si l''item est ready, son '
  'calendrier non supprimé, et p_user_id est l''expéditeur, ou un destinataire actuel du calendrier qui possède '
  'sa clé et pour qui now() (heure du serveur) atteint l''instant reveal_local AT TIME ZONE son fuseau effectif '
  '(private.effective_timezone ; heure répétée : seconde occurrence). SECURITY DEFINER, STABLE. Aucun EXECUTE pour '
  'les clients (oracle sur le fuseau d''autrui) : la RLS passe par private.current_user_can_access_item, '
  'l''Edge Function de révélation par public.authorize_item_delivery (service_role, étape 6).';

-- -----------------------------------------------------------------------------
-- 4. Décision de livraison : public.authorize_item_delivery
-- -----------------------------------------------------------------------------

-- Étape MFA d'une session DONNÉE (relecture de sécurité 6, N3) : vrai si le
-- compte n'a aucun facteur MFA vérifié, ou si la session p_session_id, de ce
-- compte, est en aal2 (auth.sessions.aal, posé par GoTrue après le code
-- TOTP). Pourquoi un nouvel utilitaire : les règles MFA existantes en base
-- (private.request_is_recently_authenticated, 3a et 3d ;
-- record_session_reauthentication, 3d) lisent l'aal du JWT de la requête
-- (auth.jwt()) ou exigent un TOTP récent ; aucune ne vaut pour une session
-- passée en paramètre par un appel service_role. Même règle que le web
-- (checkSecondFactor : aal2, ou aucun facteur vérifié) et que la base (« un
-- facteur vérifié dans auth.mfa_factors exige aal2 »). Écart assumé, prudent :
-- le web ne compte que les facteurs vérifiés CONNUS du registre
-- (private.mfa_enrollments) et retire les inconnus à la connexion ; ici, tout
-- facteur vérifié exige aal2 (comme request_is_recently_authenticated). Un
-- facteur non vérifié (enrôlement inachevé) ne compte pas, comme au web.
-- SECURITY INVOKER : appelée par des fonctions SECURITY DEFINER (propriétaire
-- postgres, qui lit le schéma auth) ; aucun EXECUTE pour les rôles de l'API.
-- STABLE : lecture seule, aucun appel à l'horloge.
create function private.session_satisfies_mfa(p_user_id uuid, p_session_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not exists (
      select 1 from auth.mfa_factors as f
      where f.user_id = p_user_id and f.status = 'verified'
    )
    or exists (
      select 1 from auth.sessions as s
      where s.id = p_session_id and s.user_id = p_user_id and s.aal = 'aal2'
    );
$$;

comment on function private.session_satisfies_mfa(uuid, uuid) is
  'Étape MFA d''une session donnée (relecture 6, N3) : vrai si p_user_id n''a aucun facteur MFA vérifié '
  '(auth.mfa_factors), ou si la session p_session_id de ce compte est en aal2 (auth.sessions.aal). Tout facteur '
  'vérifié compte (plus strict que le web, qui retire les facteurs inconnus du registre à la connexion) ; un '
  'facteur non vérifié ne compte pas. Interne : appelée par public.authorize_item_delivery (aucun EXECUTE).';

revoke all on function private.session_satisfies_mfa(uuid, uuid) from public, anon, authenticated;

-- Appelée par l'Edge Function reveal-item (ADR 0018, D3) avec le client
-- service_role, juste avant de créer une URL signée de 60 s pour le chemin
-- renvoyé. p_user_id et p_session_id viennent du JWT vérifié de l'utilisateur
-- (jamais du corps de la requête) ; p_part est le rôle du fichier.
--
-- Ordre des contrôles, et pourquoi :
--   1. paramètres (22023) : aucune lecture pour une requête mal formée ;
--   2. session liée à un appareil actif et vérifié (42501), puis étape MFA
--      (private.session_satisfies_mfa : aal2 si le compte a un facteur
--      vérifié ; même 42501). Pourquoi en base et pas seulement au web
--      (requireCalendarSession) : le mobile appellera l'Edge Function
--      directement (relecture 6, N3). Avant le compteur : une session sans
--      l'étape MFA ne consomme rien ;
--   3. compteur par compte item_download (23514), AVANT le contrôle d'accès :
--      un compte verrouillé reçoit 23514 quel que soit l'item visé (connu ou
--      non, ouvert ou non) ; placé après, un compte verrouillé apprendrait par
--      la différence 23514 / NULL si un item lui est ouvert ;
--   4. private.can_access_item(p_user_id, p_item_id), LA règle d'accès
--      (now() : heure du début de la transaction ; une erreur de quelques
--      millisecondes ne peut aller que dans le sens du refus, ADR 0015, N2).
--      Toute autre situation : NULL, sans distinction et SANS exception.
--      Pourquoi NULL plutôt qu'une exception P0002 : une exception annulerait
--      la transaction, donc le comptage de la tentative refusée ; avec NULL,
--      chaque refus consomme le compteur par compte. C'est la seule borne de
--      l'énumération qui vaille pour tous les clients : l'Edge Function,
--      appelée par le serveur web, ne voit pas l'IP de l'utilisateur, et le
--      mobile l'appellera directement. Rien n'est écrit d'autre qu'un compteur
--      pour un refus (aucun gel, aucun événement) ;
--   5. destinataire (p_user_id n'est pas l'expéditeur) : verrou de la ligne de
--      l'item (FOR NO KEY UPDATE), NOUVEAU contrôle d'accès (un remplacement
--      ou un retrait validé entre-temps est vu : chaque instruction d'une
--      fonction VOLATILE prend un nouvel instantané en READ COMMITTED), puis
--      pose de first_delivered_at si elle est vide, avec l'événement
--      item_first_delivered à cette pose seulement ;
--   6. chemin du fichier de la révision lue (sous le verrou pour un
--      destinataire).
--
-- Concurrence : deux livraisons simultanées du même item se sérialisent sur le
-- verrou de ligne ; la seconde relit la ligne à jour (première livraison déjà
-- posée) et ne journalise rien : un seul événement par item. Un remplacement
-- ou un retrait concurrent (verrou FOR UPDATE de l'item dans replace_item_media
-- et delete_item) attend la fin de la livraison et voit alors le gel (55000) ;
-- passé avant, il est vu par le second contrôle d'accès (NULL). Aucun
-- interblocage : la livraison ne prend que le verrou de l'item.
-- Pourquoi le premier contrôle d'accès avant le verrou : un compte sans accès
-- ne doit pas pouvoir verrouiller, même brièvement, l'item d'un autre.
-- Pourquoi l'expéditeur ne gèle rien (D1) : son aperçu (étape 7) n'est pas une
-- livraison à un destinataire ; il ne prend donc aucun verrou.
create function public.authorize_item_delivery(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_part text
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_calendar_id uuid;
  v_revision integer;
  v_sender_id uuid;
  v_first_delivered_at timestamptz;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_part is null
    or p_part not in ('photo', 'thumbnail') then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Étape MFA (relecture 6, N3) : même réponse que l'appareil non vérifié.
  if not private.session_satisfies_mfa(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  if not private.consume_account_attempt('item_download', p_user_id) then
    raise exception 'trop de téléchargements' using errcode = 'check_violation';
  end if;

  -- Refus d'accès : NULL, sans exception (la tentative reste comptée).
  if not private.can_access_item(p_user_id, p_item_id) then
    return null;
  end if;

  select i.calendar_id, i.revision, i.sender_id
  into v_calendar_id, v_revision, v_sender_id
  from public.items as i
  where i.id = p_item_id;

  -- v_sender_id NULL (item retiré entre-temps) : branche du destinataire, qui
  -- ne trouve plus la ligne et répond NULL.
  if v_sender_id is distinct from p_user_id then
    select i.calendar_id, i.revision, i.first_delivered_at
    into v_calendar_id, v_revision, v_first_delivered_at
    from public.items as i
    where i.id = p_item_id
    for no key update;

    -- Second contrôle sous verrou : même réponse NULL, rien n'est posé.
    if not found or not private.can_access_item(p_user_id, p_item_id) then
      return null;
    end if;

    if v_first_delivered_at is null then
      -- Date imposée par le trigger apply_rules (clock_timestamp()).
      update public.items as i
      set first_delivered_at = pg_catalog.clock_timestamp()
      where i.id = p_item_id;

      perform private.record_audit_event('item_first_delivered', p_user_id, p_item_id);
    end if;
  end if;

  return private.item_media_object_name(v_calendar_id, p_item_id, v_revision, p_part);
end;
$$;

comment on function public.authorize_item_delivery(uuid, uuid, uuid, text) is
  'Décide la livraison du fichier p_part (photo ou thumbnail) de l''item p_item_id au compte p_user_id (Edge '
  'Function de révélation, service_role seulement, RPC PostgREST ; ADR 0018, D2), depuis la session p_session_id '
  '(appareil actif et vérifié, et aal2 si le compte a un facteur MFA vérifié, exigés : 42501). Compte un téléchargement item_download par compte (2000 par 24 h, '
  '23514 au-delà, avant tout contrôle d''accès). Exige private.can_access_item ; tout refus (item inconnu, en '
  'attente, pas encore ouvert, calendrier supprimé, destinataire retiré ou sans clé, autre compte) renvoie NULL, '
  'sans exception ni distinction, et reste compté (l''Edge Function répond 404). Pour un destinataire, sous verrou de ligne : pose first_delivered_at (gel '
  'définitif) et journalise item_first_delivered, une seule fois par item ; l''expéditeur ne gèle rien. Renvoie '
  'le chemin du fichier dans le bucket item-media pour la révision actuelle ({calendar_id}/{item_id}/{revision}/'
  '{p_part}). Exceptions : 22023 pour un argument NULL ou un rôle de fichier inconnu, 42501, 23514.';

revoke all on function public.authorize_item_delivery(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.authorize_item_delivery(uuid, uuid, uuid, text) to service_role;
