-- =============================================================================
-- Migration 20261217090000_security_signals
--
-- But (étape 8c-1, specs § 7 « Infrastructure », ADR 0040) : fournir au seul
-- serveur (service_role) les NOMBRES dont il a besoin pour alerter sur des
-- comportements anormaux (pics d'échecs de connexion, de téléchargements, de
-- refus d'accès avant la date), et l'état qui plafonne les emails d'alerte.
--   1. Compteur anonyme des refus de livraison : enum private.security_signal
--      (une valeur, item_access_refused, prévue pour d'autres), table
--      private.security_signal_counts (un nombre par signal et par tranche de
--      5 minutes, sans compte, sans item, sans IP) et fonction interne
--      private.count_security_signal (ajout de 1 à la tranche en cours) ;
--   2. public.authorize_item_delivery redéfinie À L'IDENTIQUE (corps de la
--      migration 20261201090000), plus un appel à
--      private.count_security_signal('item_access_refused') juste avant
--      chacun des deux `return null` de refus d'accès ; commentaire mis à
--      jour ;
--   3. purge : private.purge_security_signal_counts (tranches de plus de
--      7 jours), appelée par public.run_maintenance_purges, qui gagne la
--      colonne security_signal_counts (DROP puis CREATE : le type de retour
--      change) ;
--   4. public.read_security_signals() (service_role) : une ligne de six
--      entiers sur la dernière heure, lus dans audit.audit_log,
--      private.auth_attempts et private.security_signal_counts ;
--   5. état des alertes envoyées : enum private.security_alert_category,
--      table private.security_alert_state et public.claim_security_alerts
--      (service_role) : réservation atomique, AVANT l'envoi, d'au plus un
--      email par catégorie toutes les 6 heures.
--
-- Pourquoi des nombres et jamais des personnes (ADR 0040, D1) : l'alerte dit
-- « quelque chose d'anormal se passe » ; l'enquête se fait ensuite dans le
-- journal de sécurité. Aucun identifiant, aucune empreinte d'email ou d'IP ne
-- sort de ces fonctions, et le nouveau compteur n'en stocke aucun.
--
-- Pourquoi compter TOUS les refus de livraison, et pas seulement ceux
-- « avant la date » (ADR 0040, D2) : distinguer les cas exigerait une seconde
-- règle d'accès à côté de private.can_access_item, ce que CLAUDE.md interdit
-- (« l'accès à un item passe uniquement par can_access_item »). L'interface
-- ne demande jamais le fichier d'une case fermée : tout refus est donc
-- anormal, à part de rares courses (item remplacé ou retiré pendant
-- l'affichage), absorbées par le seuil côté serveur.
--
-- Pourquoi la réponse de authorize_item_delivery ne change pas : le compteur
-- est écrit dans la même transaction que le compteur item_download, déjà
-- validée pour un refus (NULL sans exception) ; rien n'est renvoyé de plus,
-- aucun oracle n'apparaît.
--
-- Seuils : PAS en base. La décision « alerter ou non » est prise par le
-- serveur (code testé unitairement) ; la base ne fournit que des nombres et
-- la réservation des envois (ADR 0040, D3 et D4).
--
-- Retour arrière : supabase/rollbacks/20261217090000_security_signals.sql
-- (restaure authorize_item_delivery et run_maintenance_purges de la
-- migration précédente, puis supprime les objets créés ; les compteurs et
-- l'état des alertes sont perdus : données d'exploitation sans valeur
-- durable).
-- Tests : supabase/tests/052_security_signals.test.sql (pgTAP).
-- ADR : docs/adr/0040-alertes-comportements-anormaux.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Compteur anonyme des signaux de sécurité
-- -----------------------------------------------------------------------------

-- Enum plutôt que texte libre : un signal inconnu est refusé par le type ;
-- une valeur ajoutée plus tard (ALTER TYPE ... ADD VALUE) ne pourra pas être
-- retirée par un retour arrière, d'où une seule valeur aujourd'hui.
create type private.security_signal as enum ('item_access_refused');

comment on type private.security_signal is
  'Signal de sécurité compté anonymement (ADR 0040, D2) dans private.security_signal_counts. '
  'item_access_refused : refus de livraison d''un fichier chiffré par public.authorize_item_delivery (tout '
  'refus d''accès : case pas encore ouverte, item inconnu, autre compte, calendrier supprimé, destinataire '
  'retiré ou sans clé, item remplacé ou retiré entre-temps). D''autres valeurs pourront s''ajouter.';

-- Clé primaire naturelle (signal, bucket_start), écart assumé à la règle
-- « UUID v7 » (comme private.auth_attempts) : une ligne n'a pas d'identité
-- propre, elle EST le compteur d'un signal pour une tranche ; la clé naturelle
-- porte l'invariant (une seule ligne par tranche, ajout de 1 par
-- `on conflict`) et un identifiant de plus ne servirait aucune requête.
create table private.security_signal_counts (
  signal private.security_signal not null,
  bucket_start timestamptz not null,
  signal_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint security_signal_counts_pkey primary key (signal, bucket_start),
  constraint security_signal_counts_signal_count_check check (signal_count >= 0),
  -- Tranche alignée sur 5 minutes UTC (date_bin est IMMUTABLE) : une seule
  -- façon de nommer une tranche, donc une seule ligne par tranche.
  constraint security_signal_counts_bucket_start_check check (
    bucket_start = date_bin('5 minutes', bucket_start, timestamptz '2000-01-01 00:00:00+00')
  )
);

comment on table private.security_signal_counts is
  'Compteurs anonymes des signaux de sécurité (ADR 0040, D2) : un nombre par signal et par tranche de 5 minutes, '
  'sans compte, sans item, sans IP, sans empreinte. Écrit par private.count_security_signal seule, lu par '
  'public.read_security_signals, purgé après 7 jours par private.purge_security_signal_counts (maintenance '
  'horaire). Jamais exposé : aucun droit pour anon, authenticated ni service_role ; RLS activée sans politique. '
  'Clé primaire naturelle (signal, bucket_start) plutôt qu''un UUID v7, comme private.auth_attempts : la ligne '
  'est le compteur d''une tranche, sans identité propre.';
comment on column private.security_signal_counts.signal is 'Signal compté (private.security_signal).';
comment on column private.security_signal_counts.bucket_start is
  'Début de la tranche de 5 minutes (UTC), alignée par date_bin(''5 minutes'', now(), ''2000-01-01 00:00:00+00'') '
  '(contrainte security_signal_counts_bucket_start_check).';
comment on column private.security_signal_counts.signal_count is
  'Nombre de signaux comptés dans la tranche (positif ou nul).';
comment on column private.security_signal_counts.created_at is
  'Date de création de la ligne (UTC) : premier signal de la tranche.';
comment on column private.security_signal_counts.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger : dernier signal compté dans la tranche.';

-- Index : la clé primaire suffit.
--   - Lecture `where signal = 'item_access_refused' and bucket_start > now() - 1 h`
--     (public.read_security_signals) : parcours de plage sur la clé primaire.
--   - Purge `where bucket_start < now() - 7 jours` (sans signal) : la table
--     compte au plus 288 tranches par jour et par signal, soit 2 016 lignes
--     par signal sur 7 jours ; un parcours séquentiel horaire de cette taille
--     coûte moins qu'un index de plus à maintenir à chaque refus.
create trigger set_updated_at
  before update on private.security_signal_counts
  for each row execute function private.set_updated_at();

alter table private.security_signal_counts enable row level security;
revoke all on table private.security_signal_counts from public, anon, authenticated, service_role;

-- Ajoute 1 au compteur de p_signal pour la tranche de 5 minutes en cours.
-- now() : heure du début de la transaction (la tranche d'un refus est celle
-- de sa décision, cohérente avec le contrôle d'accès qui lit aussi now()).
--
-- Contention : tous les refus d'une tranche mettent à jour la même ligne et
-- en tiennent le verrou jusqu'à la fin de leur transaction (une RPC courte).
-- Aucun interblocage : la fonction ne prend que ce verrou, et
-- authorize_item_delivery ne prend aucun autre verrou APRÈS l'avoir appelée
-- (elle renvoie NULL aussitôt) ; le seul ordre possible est « ligne de l'item,
-- puis compteur » (second contrôle), jamais l'inverse.
--
-- Débordement : un integer de plus de 2 milliards de refus en 5 minutes est
-- hors d'atteinte (chaque compte est en outre plafonné à 2 000
-- téléchargements par 24 h, refus compris).
--
-- SECURITY DEFINER : seul point d'écriture de la table, sur laquelle aucun
-- rôle de l'API n'a de droit ; aucun EXECUTE pour les rôles de l'API (appelée
-- par public.authorize_item_delivery). VOLATILE : écrit.
create function private.count_security_signal(p_signal private.security_signal)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_signal is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  insert into private.security_signal_counts as s (signal, bucket_start, signal_count)
  values (
    p_signal,
    pg_catalog.date_bin('5 minutes', now(), timestamptz '2000-01-01 00:00:00+00'),
    1
  )
  on conflict on constraint security_signal_counts_pkey
  do update set signal_count = s.signal_count + 1;
end;
$$;

comment on function private.count_security_signal(private.security_signal) is
  'Ajoute 1 au compteur anonyme du signal p_signal pour la tranche de 5 minutes en cours (date_bin de now(), '
  'origine 2000-01-01 UTC), par insertion ou mise à jour atomique (on conflict). N''enregistre ni compte, ni '
  'item, ni IP. 22023 si p_signal est NULL. Interne : appelée par public.authorize_item_delivery (aucun EXECUTE).';

revoke all on function private.count_security_signal(private.security_signal) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. public.authorize_item_delivery : refus comptés
-- -----------------------------------------------------------------------------

-- Corps IDENTIQUE à celui de la migration 20261201090000 (ordre des
-- contrôles, compteur item_download avant l'accès, verrou, gel, journal),
-- à deux lignes près : `perform private.count_security_signal(...)` juste
-- avant chacun des deux `return null` de refus d'accès. Les commentaires de
-- conception de la migration 20261201090000 restent valables.
--
-- Pourquoi juste avant le `return null` (et non à un autre endroit) : seuls
-- les refus d'ACCÈS sont comptés. Les exceptions (22023 paramètres, 42501
-- session, 23514 compteur épuisé) annulent la transaction : un compteur écrit
-- avant elles serait de toute façon perdu, et ces cas ne sont pas des refus
-- d'accès à un item. Une livraison accordée ne compte rien.
--
-- Second refus (sous verrou) : `not found` (item retiré entre-temps) ou accès
-- perdu (remplacement, retrait du destinataire) : compté aussi, sans
-- distinction (ce sont les « courses rares » absorbées par le seuil).
create or replace function public.authorize_item_delivery(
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
    -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
    perform private.count_security_signal('item_access_refused');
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
      -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
      perform private.count_security_signal('item_access_refused');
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
  'sans exception ni distinction, et reste compté (l''Edge Function répond 404). Chaque refus d''accès (premier '
  'contrôle, ou second sous verrou) ajoute aussi 1 au compteur anonyme item_access_refused de la tranche de '
  '5 minutes en cours (private.count_security_signal, ADR 0040, D2 : sans compte ni item) ; une livraison '
  'accordée ne compte rien. Pour un destinataire, sous verrou de ligne : pose first_delivered_at (gel '
  'définitif) et journalise item_first_delivered, une seule fois par item ; l''expéditeur ne gèle rien. Renvoie '
  'le chemin du fichier dans le bucket item-media pour la révision actuelle ({calendar_id}/{item_id}/{revision}/'
  '{p_part}). Exceptions : 22023 pour un argument NULL ou un rôle de fichier inconnu, 42501, 23514.';

-- Droits inchangés (CREATE OR REPLACE les conserve) ; réaffirmés par prudence.
revoke all on function public.authorize_item_delivery(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.authorize_item_delivery(uuid, uuid, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 3. Purge des tranches de plus de 7 jours
-- -----------------------------------------------------------------------------

-- Pourquoi 7 jours : la lecture ne porte que sur la dernière heure ; une
-- semaine laisse le temps de comparer un pic à la normale lors d'une enquête
-- (lecture manuelle, par le propriétaire de la base), puis rien n'est gardé
-- plus longtemps (minimisation, même si les lignes sont anonymes). Même durée
-- que private.notification_claims.
create function private.purge_security_signal_counts()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from private.security_signal_counts as s
    where s.bucket_start < now() - interval '7 days'
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_security_signal_counts() is
  'Supprime les tranches de compteurs de signaux de sécurité commencées il y a plus de 7 jours et renvoie leur '
  'nombre (minimisation). Idempotente. Interne : appelée par public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_security_signal_counts() from public, anon, authenticated;

-- Type de retour modifié (nouvelle colonne) : CREATE OR REPLACE est refusé
-- par Postgres, d'où DROP puis CREATE (droits et commentaire réécrits). Aucun
-- objet de la base ne dépend de cette fonction. La route de maintenance ne
-- lit que les colonnes qu'elle connaît : la nouvelle colonne, placée en
-- dernier, ne la casse pas.
--
-- Corps identique à celui de la migration 20261204090000 (verrou
-- consultatif, ordre des purges), plus la purge des signaux en dernier
-- (aucune dépendance avec les autres purges). Les commentaires de conception
-- de la migration 20261204090000 restent valables.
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
  security_signal_counts bigint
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
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus), items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus) et tranches de compteurs de signaux de sécurité de '
  'plus de 7 jours (security_signal_counts, ADR 0040). Renvoie une ligne : le nombre de lignes supprimées '
  'par catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

-- -----------------------------------------------------------------------------
-- 4. Lecture des signaux : public.read_security_signals
-- -----------------------------------------------------------------------------

-- Appelée par la route interne de maintenance (service_role), après les
-- purges, une fois par heure (ADR 0040, D3). Exactement une ligne de six
-- entiers, fenêtre de la dernière heure (now() : début de la transaction) :
--   - sign_in_failed_count, sign_in_throttled_count : événements
--     sign_in_failed et sign_in_throttled du journal de sécurité de moins
--     d'1 h ;
--   - sign_in_locked_count : compteurs sign_in (identifiant OU IP)
--     verrouillés en ce moment (locked_until > now()) ;
--   - download_heavy_count : comptes (item_download par identifiant) ayant
--     fait au moins 1 000 téléchargements dans leur fenêtre de 24 h, la
--     moitié du plafond de 2 000, et actifs dans la dernière heure
--     (last_attempt_at). Un compte verrouillé a son compte remis à 0 et
--     relève de download_locked_count ;
--   - download_locked_count : compteurs item_download (compte OU IP)
--     verrouillés en ce moment ;
--   - access_refused_count : somme des tranches item_access_refused
--     commencées depuis moins d'1 h (tranches de 5 minutes : la fenêtre
--     réelle va de 55 à 60 minutes selon l'heure de lecture).
--
-- Aucun identifiant, aucune empreinte ne sort : seulement des nombres
-- (ADR 0040, D1). Entiers 32 bits : un dépassement exigerait plus de
-- 2 milliards d'événements en une heure.
--
-- Index et coût :
--   - audit.audit_log : plage `created_at > now() - 1 h` sur
--     audit_log_created_at_idx (index de la purge), puis filtre sur action.
--     Une heure de journal est petite (quelques centaines de lignes en bêta,
--     quelques dizaines de milliers sous attaque) ; un index (action,
--     created_at) ne servirait que cette lecture horaire et coûterait à chaque
--     écriture du journal. Pas de nouvel index ;
--   - private.auth_attempts : parcours séquentiel (aucun index sur
--     locked_until ni last_attempt_at). Acceptable : la table ne garde que les
--     sujets actifs ou verrouillés depuis moins de 24 h (purge horaire,
--     private.purge_auth_attempts) ; une lecture par heure d'au plus quelques
--     dizaines de milliers de lignes coûte quelques millisecondes, moins qu'un
--     index maintenu à chaque tentative de connexion ou téléchargement ;
--   - private.security_signal_counts : plage sur la clé primaire (au plus
--     12 lignes).
--
-- SECURITY DEFINER : service_role n'a aucun droit sur ces trois tables (et
-- n'en reçoit pas) ; la fonction est le seul accès, limité à des nombres.
-- STABLE : lecture seule.
create function public.read_security_signals()
returns table (
  sign_in_failed_count integer,
  sign_in_throttled_count integer,
  sign_in_locked_count integer,
  download_heavy_count integer,
  download_locked_count integer,
  access_refused_count integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*) from audit.audit_log as l
     where l.created_at > now() - interval '1 hour'
       and l.action = 'sign_in_failed')::integer,
    (select count(*) from audit.audit_log as l
     where l.created_at > now() - interval '1 hour'
       and l.action = 'sign_in_throttled')::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'sign_in'
       and a.locked_until > now())::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'item_download'
       and a.subject_kind = 'identifier'
       and a.attempt_count >= 1000
       and a.last_attempt_at > now() - interval '1 hour')::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'item_download'
       and a.locked_until > now())::integer,
    (select coalesce(sum(s.signal_count), 0) from private.security_signal_counts as s
     where s.signal = 'item_access_refused'
       and s.bucket_start > now() - interval '1 hour')::integer;
$$;

comment on function public.read_security_signals() is
  'Signaux de sécurité de la dernière heure pour les alertes d''exploitation (route interne de maintenance, '
  'service_role seulement, RPC PostgREST ; ADR 0040, D1). Exactement une ligne de six entiers : '
  'sign_in_failed_count et sign_in_throttled_count (événements du journal de sécurité de moins d''1 h), '
  'sign_in_locked_count (compteurs sign_in, identifiant ou IP, verrouillés maintenant), download_heavy_count '
  '(comptes à au moins 1 000 téléchargements item_download dans leur fenêtre, actifs depuis moins d''1 h), '
  'download_locked_count (compteurs item_download, compte ou IP, verrouillés maintenant), access_refused_count '
  '(refus de livraison des tranches de 5 minutes commencées depuis moins d''1 h). Aucun identifiant ni '
  'empreinte. SECURITY DEFINER, STABLE.';

revoke all on function public.read_security_signals() from public, anon, authenticated;
grant execute on function public.read_security_signals() to service_role;

-- -----------------------------------------------------------------------------
-- 5. État des alertes envoyées : public.claim_security_alerts
-- -----------------------------------------------------------------------------

-- Catégories d'alerte (ADR 0040, D3) : sign_in (échecs, blocages, verrous de
-- connexion), downloads (comptes proches du plafond, verrous de
-- téléchargement), access_refused (refus de livraison). Enum : une valeur
-- inconnue est refusée ; ajoutées plus tard, des valeurs ne pourraient pas
-- être retirées par un retour arrière.
create type private.security_alert_category as enum ('sign_in', 'downloads', 'access_refused');

comment on type private.security_alert_category is
  'Catégorie d''alerte d''exploitation (ADR 0040, D3 et D4) : sign_in (échecs, blocages et verrous de connexion), '
  'downloads (comptes proches du plafond de téléchargements, verrous de téléchargement), access_refused (refus '
  'de livraison). Au plus un email par catégorie toutes les 6 heures (private.security_alert_state).';

-- Clé primaire naturelle `category` (pas d'UUID v7) : au plus une ligne par
-- catégorie, celle de son dernier email réservé ; la catégorie EST l'identité
-- de la ligne (comme private.contact_invitation_email_state par invité).
create table private.security_alert_state (
  category private.security_alert_category not null,
  last_sent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint security_alert_state_pkey primary key (category),
  constraint security_alert_state_last_sent_at_check check (last_sent_at >= created_at)
);

comment on table private.security_alert_state is
  'État des alertes d''exploitation (ADR 0040, D4) : une ligne par catégorie, celle de son dernier email RÉSERVÉ '
  '(avant l''envoi : une panne d''envoi perd l''alerte jusqu''au créneau suivant, jamais de rafale). Écrite par '
  'public.claim_security_alerts seule. Aucune donnée personnelle (ni destinataire, ni compte, ni nombre). Jamais '
  'exposée : aucun droit pour anon, authenticated ni service_role ; RLS activée sans politique. Clé primaire '
  'naturelle (category) plutôt qu''un UUID v7 : la catégorie est l''identité de la ligne.';
comment on column private.security_alert_state.category is 'Catégorie d''alerte (private.security_alert_category).';
comment on column private.security_alert_state.last_sent_at is
  'Réservation du dernier email de cette catégorie (UTC, now() de la réservation) ; aucun autre avant 6 heures.';
comment on column private.security_alert_state.created_at is
  'Date de création de la ligne (UTC) : premier email réservé pour cette catégorie.';
comment on column private.security_alert_state.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger.';

-- Index : la clé primaire sert l'unique accès (on conflict par catégorie) ;
-- au plus trois lignes.
create trigger set_updated_at
  before update on private.security_alert_state
  for each row execute function private.set_updated_at();

alter table private.security_alert_state enable row level security;
revoke all on table private.security_alert_state from public, anon, authenticated, service_role;

-- Appelée par la route interne de maintenance (service_role) avec les
-- catégories DÉCLENCHÉES par les seuils du serveur, AVANT tout envoi.
-- Renvoie celles que l'appelant peut alerter maintenant : jamais alertées,
-- ou dont la dernière réservation date de 6 heures ou plus ; leur
-- last_sent_at passe à now(). Les autres ne sont pas renvoyées.
--
-- Validation (22023, message neutre) : tableau NULL, vide, de plus de
-- 3 éléments, multidimensionnel, avec un NULL ou une valeur inconnue. Les
-- doublons sont absorbés (une catégorie renvoyée au plus une fois).
--
-- Concurrence : `insert ... on conflict do update ... where` est atomique.
-- Deux passages simultanés se sérialisent sur la ligne de la catégorie (ou
-- sur l'index unique pour une première insertion) ; le second réévalue la
-- condition sur la ligne déjà mise à jour (last_sent_at récent), ne la
-- modifie pas, et ne renvoie donc pas la catégorie : au plus un email par
-- catégorie toutes les 6 heures, même si deux passages se chevauchent.
--
-- Pourquoi 6 heures : une alerte toutes les heures pendant une attaque
-- noierait l'information ; 6 heures laissent le temps d'enquêter et de
-- recevoir un rappel si le problème dure (ADR 0040, D4).
--
-- Tri : par nom de catégorie (ordre alphabétique du texte), pour une réponse
-- stable. SECURITY DEFINER : aucun rôle de l'API n'a de droit sur la table.
-- VOLATILE : écrit.
create function public.claim_security_alerts(p_categories text[])
returns setof text
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_categories is null
    or pg_catalog.cardinality(p_categories) = 0
    or pg_catalog.cardinality(p_categories) > 3
    or pg_catalog.array_ndims(p_categories) <> 1
    or exists (
      select 1 from pg_catalog.unnest(p_categories) as c (category)
      where c.category is null
        or not (c.category = any (pg_catalog.enum_range(null::private.security_alert_category)::text[]))
    ) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return query
    with requested as (
      select distinct c.category::private.security_alert_category as category
      from pg_catalog.unnest(p_categories) as c (category)
    ),
    claimed as (
      insert into private.security_alert_state as s (category, last_sent_at)
      select r.category, now() from requested as r
      on conflict on constraint security_alert_state_pkey
      do update set last_sent_at = excluded.last_sent_at
      where s.last_sent_at <= now() - interval '6 hours'
      returning s.category
    )
    select k.category::text
    from claimed as k
    order by k.category::text;
end;
$$;

comment on function public.claim_security_alerts(text[]) is
  'Réserve, AVANT l''envoi, les emails d''alerte d''exploitation des catégories p_categories déclenchées (route '
  'interne de maintenance, service_role seulement, RPC PostgREST ; ADR 0040, D4) : renvoie, triées par nom, les '
  'catégories jamais alertées ou dont la dernière réservation date de 6 heures ou plus, et pose leur '
  'last_sent_at à now() (insertion ou mise à jour atomique, sans course entre deux passages) ; les autres ne '
  'sont pas renvoyées. Doublons absorbés. 22023 pour un tableau NULL, vide, de plus de 3 éléments, '
  'multidimensionnel, avec un NULL ou une catégorie inconnue (sign_in, downloads, access_refused). '
  'SECURITY DEFINER, VOLATILE.';

revoke all on function public.claim_security_alerts(text[]) from public, anon, authenticated;
grant execute on function public.claim_security_alerts(text[]) to service_role;
