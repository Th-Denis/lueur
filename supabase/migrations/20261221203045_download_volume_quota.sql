-- =============================================================================
-- Migration 20261221203045_download_volume_quota
--
-- But (lot C de la grille ASVS 5.0 niveau 2, exigences 2.4.1 et 15.2.2 ;
-- ADR 0051) : borner le VOLUME de fichiers chiffrés livrés à un compte, en
-- plus du NOMBRE de fichiers déjà borné par le compteur item_download
-- (2 000 par compte et 3 000 par IP sur 24 h, migration 20261201090000).
-- Avec les vidéos (ADR 0037, jusqu'à 50 Mio), 2 000 fichiers représentent
-- près de 100 Gio : un seul compte pourrait vider la sortie de données du
-- mois (docs/securite/capacite.md : 5 Go par mois sur le plan gratuit de
-- Supabase Cloud). Contenu :
--   1. constante private.download_volume_quota() : 1 Gio (1 073 741 824
--      octets) par compte et par 24 h glissantes ; tranche horaire
--      private.download_volume_bucket_start(timestamptz) et début de fenêtre
--      private.download_volume_window_start() (critère unique du quota, de la
--      purge et des signaux) ;
--   2. table private.download_volume_buckets : octets autorisés par compte et
--      par tranche d'une heure (RLS activée sans politique, aucun droit pour
--      les rôles de l'API) ;
--   3. private.download_volume_used(uuid) (lecture) et
--      private.consume_download_volume(uuid, bigint) (contrôle et ajout
--      atomiques, sous verrou consultatif propre au compte) ;
--   4. public.authorize_item_delivery redéfinie : corps de la migration
--      20261217090000, plus deux contrôles du volume (voir la section 4) ;
--   5. purge private.purge_download_volume_buckets (tranches sorties de la
--      fenêtre) et public.run_maintenance_purges, nouvelle colonne
--      download_volume_buckets en dernier (DROP puis CREATE) ;
--   6. public.read_security_signals : deux colonnes bigint en dernier,
--      delivered_bytes_24h (total livré sur 24 h glissantes) et
--      max_account_delivered_bytes_24h (plus gros volume d'un seul compte),
--      sans aucun identifiant (DROP puis CREATE) ;
--   7. catégorie d'alerte egress (private.security_alert_category) et
--      public.claim_security_alerts acceptant jusqu'à 4 catégories.
--
-- Pourquoi compter à l'AUTORISATION (taille annoncée et vérifiée) et non au
-- téléchargement effectif : la base ne voit pas le téléchargement (il passe
-- par l'API de stockage avec l'URL signée) ; la taille de l'item
-- (items.photo_size ou items.thumbnail_size, selon le rôle) est celle que
-- public.mark_item_uploaded a vérifiée contre les métadonnées du stockage
-- (taille exacte) avant de passer l'item en ready. Le volume compté est donc
-- celui du fichier réellement servi par l'URL signée.
--
-- Pourquoi seulement les livraisons AUTORISÉES : un refus (NULL ou
-- exception) ne crée aucune URL signée, donc ne fait sortir aucun octet ; le
-- compter pénaliserait un utilisateur légitime pour des courses (item
-- remplacé pendant l'affichage) sans rien protéger. Les refus restent bornés
-- par le compteur de fichiers item_download (comptés, transaction validée).
--
-- Limite connue (voir ADR 0051) : une URL signée de 60 s peut être utilisée
-- plusieurs fois pendant sa validité (jeton signé, pas à usage unique). Le
-- serveur web ne l'utilise qu'une fois et ne la transmet jamais (règle 11) ;
-- un appelant direct de l'Edge Function (mobile, ou utilisateur qui extrait
-- son jeton) pourrait télécharger plusieurs fois le même fichier pendant
-- 60 s, sans comptage supplémentaire. Le quota borne donc les AUTORISATIONS,
-- pas strictement les octets servis par le stockage.
--
-- Retour arrière : supabase/rollbacks/20261221203045_download_volume_quota.sql
-- (fonctions d'avant, catégorie egress retirée par reconstruction du type ;
-- les tranches de volume et l'éventuel état d'alerte egress sont perdus :
-- données d'exploitation sans valeur durable).
-- Tests : supabase/tests/057_download_volume.test.sql (pgTAP), et 052, 053,
-- 055 mis à jour (types de retour, catégories d'alerte).
-- ADR : docs/adr/0051-quota-de-volume.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Constantes et fenêtre
-- -----------------------------------------------------------------------------

-- Pourquoi 1 Gio par 24 h : un calendrier complet (200 photos de 25 Mio au
-- plus et leurs miniatures) pèse rarement plus de quelques centaines de Mio
-- (photos de téléphone de 2 à 8 Mio) ; consulter plusieurs calendriers dans
-- la journée reste sous le plafond, alors qu'un compte qui aspire des vidéos
-- s'arrête à 1 Gio, soit un cinquième de la sortie mensuelle du plan gratuit
-- (ADR 0051). Une seule définition, lue par le contrôle et par les tests
-- (même forme que private.max_items_per_day() et private.session_max_lifetime()).
create function private.download_volume_quota()
returns bigint
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 1073741824::bigint; -- 1 Gio = 1024 × 1024 × 1024 octets
$$;

comment on function private.download_volume_quota() is
  'Quota de volume de fichiers chiffrés livrés à un compte (ADR 0051, ASVS 2.4.1 et 15.2.2) : 1 073 741 824 octets '
  '(1 Gio) par 24 h glissantes (private.download_volume_window_start), en plus du compteur de fichiers '
  'item_download. Seule définition : lue par private.download_volume_used, private.consume_download_volume et '
  'public.authorize_item_delivery. IMMUTABLE. Interne (aucun EXECUTE).';

revoke all on function private.download_volume_quota() from public, anon, authenticated;

-- Tranche d'une heure contenant p_at, alignée sur l'heure UTC (date_bin est
-- IMMUTABLE pour un timestamptz : utilisable dans une contrainte CHECK). Une
-- seule façon de nommer une tranche, donc une seule ligne par compte et par
-- tranche. Pourquoi des tranches d'une heure (et non une ligne par
-- livraison) : au plus 25 lignes par compte actif, quel que soit le nombre de
-- livraisons ; la fenêtre glissante garde une précision d'une heure, assez
-- pour un quota journalier.
create function private.download_volume_bucket_start(p_at timestamptz)
returns timestamptz
language sql
immutable
parallel safe
set search_path = ''
as $$
  select pg_catalog.date_bin('1 hour', p_at, timestamptz '2000-01-01 00:00:00+00');
$$;

comment on function private.download_volume_bucket_start(timestamptz) is
  'Début de la tranche d''une heure (UTC, date_bin d''origine 2000-01-01 00:00:00+00) contenant p_at : nom unique '
  'd''une tranche de private.download_volume_buckets (contrainte download_volume_buckets_bucket_start_check, ajout '
  'par private.consume_download_volume). IMMUTABLE. Interne (aucun EXECUTE).';

revoke all on function private.download_volume_bucket_start(timestamptz) from public, anon, authenticated;

-- Début de la fenêtre glissante de 24 h : tranche en cours moins 24 heures.
-- La fenêtre compte la tranche en cours et les 24 précédentes, soit entre 24
-- et 25 heures d'historique : AUCUNE période de 24 h ne peut voir plus d'un
-- quota livré au même compte (sens prudent ; l'autre choix, 23 à 24 h,
-- laisserait passer jusqu'à un quota de plus sur une heure de recouvrement).
-- Critère unique du quota, des signaux et de la purge : la fenêtre n'avance
-- que dans le temps, une tranche qui en sort n'y revient jamais.
-- STABLE : lit now() (début de la transaction, comme le contrôle d'accès).
-- '24 hours' et non '1 day' : durée exacte quel que soit le réglage TimeZone.
create function private.download_volume_window_start()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select private.download_volume_bucket_start(now()) - interval '24 hours';
$$;

comment on function private.download_volume_window_start() is
  'Début de la fenêtre glissante du quota de volume (ADR 0051) : début de la tranche horaire en cours moins '
  '24 heures (fenêtre de 24 à 25 heures : aucune période de 24 h ne dépasse le quota). Critère unique de '
  'private.download_volume_used, public.read_security_signals (delivered_bytes_24h, '
  'max_account_delivered_bytes_24h) et private.purge_download_volume_buckets. STABLE (now()). Interne (aucun EXECUTE).';

revoke all on function private.download_volume_window_start() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Table private.download_volume_buckets
-- -----------------------------------------------------------------------------

-- Clé primaire naturelle (user_id, bucket_start), écart assumé à la règle
-- « UUID v7 » (comme private.security_signal_counts et private.auth_attempts) :
-- une ligne n'a pas d'identité propre, elle EST le volume d'un compte pour une
-- tranche ; la clé naturelle porte l'invariant (une ligne par compte et par
-- tranche, ajout par `on conflict`) et un identifiant de plus ne servirait
-- aucune requête.
--
-- Pourquoi l'identifiant du compte en clair (et non une empreinte comme
-- private.auth_attempts) : la clé étrangère vers auth.users, ON DELETE
-- CASCADE, efface les tranches avec le compte (ADR 0049, suppression du
-- compte) ; une empreinte ne le permettrait pas. La table n'est lisible par
-- aucun rôle de l'API et ne contient ni item, ni calendrier, ni IP : seulement
-- un nombre d'octets par heure.
--
-- 3NF : byte_count dépend de la clé entière (compte, tranche) ; ce n'est pas
-- une donnée dérivée (aucune autre table ne garde les livraisons).
create table private.download_volume_buckets (
  user_id uuid not null,
  bucket_start timestamptz not null,
  byte_count bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint download_volume_buckets_pkey primary key (user_id, bucket_start),
  constraint download_volume_buckets_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade,
  -- Une tranche n'existe que si au moins un fichier (41 octets au moins,
  -- domaine public.media_envelope_size) a été autorisé.
  constraint download_volume_buckets_byte_count_check check (byte_count > 0),
  constraint download_volume_buckets_bucket_start_check check (
    bucket_start = private.download_volume_bucket_start(bucket_start)
  )
);

comment on table private.download_volume_buckets is
  'Volume de fichiers chiffrés autorisés par compte et par tranche d''une heure (ADR 0051, quota de volume) : '
  'somme des tailles vérifiées (items.photo_size ou items.thumbnail_size) des livraisons accordées par '
  'public.authorize_item_delivery. Écrite par private.consume_download_volume seule, lue par '
  'private.download_volume_used et public.read_security_signals (nombres seulement), purgée dès qu''une tranche '
  'sort de la fenêtre de 24 h (private.purge_download_volume_buckets, maintenance horaire), effacée avec le compte '
  '(cascade). Ni item, ni calendrier, ni IP. Jamais exposée : aucun droit pour anon, authenticated ni service_role ; '
  'RLS activée sans politique. Clé primaire naturelle (user_id, bucket_start) plutôt qu''un UUID v7 : la ligne est '
  'le compteur d''une tranche, sans identité propre.';
comment on column private.download_volume_buckets.user_id is
  'Compte destinataire de la livraison (ou expéditeur pour son aperçu) ; supprimé avec le compte (auth.users, '
  'ON DELETE CASCADE).';
comment on column private.download_volume_buckets.bucket_start is
  'Début de la tranche d''une heure (UTC), private.download_volume_bucket_start(now()) de la livraison '
  '(contrainte download_volume_buckets_bucket_start_check).';
comment on column private.download_volume_buckets.byte_count is
  'Octets autorisés dans la tranche pour ce compte (strictement positif) : somme des tailles des fichiers livrés.';
comment on column private.download_volume_buckets.created_at is
  'Date de création de la ligne (UTC) : première livraison de la tranche.';
comment on column private.download_volume_buckets.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger : dernière livraison comptée dans la tranche.';

comment on constraint download_volume_buckets_user_id_fkey on private.download_volume_buckets is
  'Compte de la livraison ; ses tranches disparaissent avec lui (suppression du compte, ADR 0049).';
comment on constraint download_volume_buckets_byte_count_check on private.download_volume_buckets is
  'Une tranche porte au moins un octet (une ligne n''existe qu''après une livraison accordée).';
comment on constraint download_volume_buckets_bucket_start_check on private.download_volume_buckets is
  'Tranche alignée sur l''heure UTC (private.download_volume_bucket_start) : une seule ligne par compte et par heure.';

-- Index : la clé primaire suffit.
--   - Somme par compte `where user_id = $1 and bucket_start >= fenêtre`
--     (private.download_volume_used, à chaque livraison) : parcours de plage
--     sur la clé primaire (user_id en tête), au plus 25 lignes.
--   - Suppression en cascade d'un compte `where user_id = $1` : même index.
--   - Purge `where bucket_start < fenêtre` et signaux (somme et maximum de
--     toute la table, une fois par heure) : parcours séquentiel. La table
--     compte au plus 25 lignes par compte actif dans la journée (quelques
--     milliers en bêta) ; un index sur bucket_start ne servirait que ces deux
--     lectures horaires et coûterait à chaque nouvelle tranche.
create trigger set_updated_at
  before update on private.download_volume_buckets
  for each row execute function private.set_updated_at();

alter table private.download_volume_buckets enable row level security;
revoke all on table private.download_volume_buckets from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Lecture et consommation du volume
-- -----------------------------------------------------------------------------

-- Volume autorisé au compte dans la fenêtre glissante en cours.
-- SECURITY INVOKER : appelée seulement par des fonctions SECURITY DEFINER
-- (propriétaire postgres) ; aucun EXECUTE pour les rôles de l'API. STABLE.
create function private.download_volume_used(p_user_id uuid)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(v.byte_count), 0)::bigint
  from private.download_volume_buckets as v
  where v.user_id = p_user_id
    and v.bucket_start >= private.download_volume_window_start();
$$;

comment on function private.download_volume_used(uuid) is
  'Octets autorisés au compte p_user_id dans la fenêtre glissante du quota (tranches commençant à '
  'private.download_volume_window_start() ou après), 0 si aucun (ADR 0051). STABLE. Interne : appelée par '
  'private.consume_download_volume et public.authorize_item_delivery (aucun EXECUTE).';

revoke all on function private.download_volume_used(uuid) from public, anon, authenticated;

-- Contrôle et ajout ATOMIQUES : renvoie false sans rien écrire si p_bytes
-- ferait dépasser le quota au compte (volume de la fenêtre + p_bytes >
-- quota : atteindre le quota pile est permis), sinon ajoute p_bytes à la
-- tranche en cours et renvoie true.
--
-- Concurrence : verrou consultatif de TRANSACTION propre au compte
-- (hashtextextended('lueur.download_volume:' || compte, 0)), pris avant la
-- lecture. Deux livraisons simultanées du même compte se sérialisent : la
-- seconde, réveillée après la validation de la première, relit le volume
-- (chaque instruction d'une fonction VOLATILE prend un nouvel instantané en
-- READ COMMITTED) et ne peut pas dépasser le quota. Pourquoi un verrou
-- consultatif plutôt que le verrou de la ligne de la tranche : à un
-- changement d'heure, deux livraisons écriraient deux tranches différentes
-- sans s'attendre. (Le verrou de ligne item_download pris par
-- private.consume_account_attempt sérialise déjà les livraisons d'un compte ;
-- la fonction ne s'appuie pas sur ce détail d'un autre code.)
-- Ordre des verrous dans authorize_item_delivery : compteur item_download,
-- puis ligne de l'item (destinataire), puis ce verrou, toujours dans cet
-- ordre : aucun interblocage.
--
-- SECURITY INVOKER (appelée par public.authorize_item_delivery, SECURITY
-- DEFINER) ; aucun EXECUTE pour les rôles de l'API. VOLATILE : écrit.
create function private.consume_download_volume(p_user_id uuid, p_bytes bigint)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
begin
  if p_user_id is null or p_bytes is null or p_bytes <= 0 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.download_volume:' || p_user_id::text, 0)
  );

  if private.download_volume_used(p_user_id) + p_bytes > private.download_volume_quota() then
    return false;
  end if;

  insert into private.download_volume_buckets as v (user_id, bucket_start, byte_count)
  values (p_user_id, private.download_volume_bucket_start(now()), p_bytes)
  on conflict on constraint download_volume_buckets_pkey
  do update set byte_count = v.byte_count + excluded.byte_count;

  return true;
end;
$$;

comment on function private.consume_download_volume(uuid, bigint) is
  'Contrôle et ajout atomiques du quota de volume (ADR 0051), sous verrou consultatif de transaction propre au compte : '
  'false sans rien écrire si private.download_volume_used(p_user_id) + p_bytes dépasse '
  'private.download_volume_quota() (atteindre le quota pile est permis), sinon ajoute p_bytes à la tranche '
  'horaire en cours de private.download_volume_buckets et renvoie true. 22023 si un argument est NULL ou p_bytes <= 0. '
  'Interne : appelée par public.authorize_item_delivery (aucun EXECUTE).';

revoke all on function private.consume_download_volume(uuid, bigint) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. public.authorize_item_delivery : quota de volume
-- -----------------------------------------------------------------------------

-- Corps IDENTIQUE à celui de la migration 20261217090000 (ordre des
-- contrôles, compteur item_download avant l'accès, verrou, gel, journal,
-- refus comptés anonymement), à trois changements près :
--   a. PRÉ-CONTRÔLE du volume juste après le compteur item_download, AVANT le
--      contrôle d'accès : un compte dont le volume de la fenêtre a déjà
--      atteint le quota reçoit 23514 quel que soit l'item visé (connu ou non,
--      ouvert ou non), exactement comme un compte verrouillé par le compteur
--      de fichiers (raison donnée en 20261201090000 : placé après l'accès, un
--      compte épuisé apprendrait par la différence 23514 / NULL si un item lui
--      est ouvert, et ses sondes ne seraient plus comptées). Ce n'est pas une
--      règle de plus : tout fichier fait au moins 41 octets, donc un volume
--      >= quota fait forcément refuser l'ajout du point c ;
--   b. les deux lectures de l'item lisent aussi photo_size et thumbnail_size
--      (de la même révision que le chemin renvoyé ; sous verrou pour un
--      destinataire). first_delivered_at reste la dernière colonne de la
--      lecture verrouillée ;
--   c. AJOUT du volume (private.consume_download_volume) une fois l'accès
--      accordé (après le second contrôle sous verrou pour un destinataire),
--      AVANT la pose du gel : si la taille du fichier ferait dépasser le
--      quota, 23514 et rien n'est posé ni journalisé. La pose du gel quitte
--      donc la branche du destinataire et suit l'ajout, sous la même
--      condition (destinataire, gel pas encore posé).
--
-- Pourquoi compter l'expéditeur aussi : son aperçu fait sortir les mêmes
-- octets du stockage.
--
-- Pourquoi le même code 23514 et le même message que le compteur de
-- fichiers : le site affiche le message existant (« trop de
-- téléchargements »), sans dire quel plafond est atteint ni combien il reste
-- (aucun détail, règle 5).
--
-- Oracle au point c : un compte sous le quota mais près de lui reçoit 23514
-- pour un item qui lui est ouvert et assez gros, NULL pour un item fermé.
-- Il n'apprend rien de plus qu'avec une livraison accordée (chemin / NULL) ;
-- et les refus d'accès (NULL) restent comptés par item_download.
--
-- Effet des exceptions 23514 du volume : la transaction est annulée, donc la
-- tentative item_download de cet appel n'est pas comptée (comme pour un
-- compte verrouillé, qui n'est pas compté non plus). Un compte épuisé ne
-- peut rien obtenir ni apprendre en insistant : toutes ses demandes
-- reçoivent 23514 (point a). Conséquence acceptée (relecture de sécurité
-- du lot C, N3) : un compte proche du quota peut répéter sans limite la
-- question « cet item m'est-il ouvert ? » (23514 non compté, sans gel) ;
-- il n'apprend que ce qu'une livraison lui aurait donné, et les sondes
-- sur des items fermés ou inconnus (NULL) restent comptées.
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
  v_photo_size bigint;
  v_thumbnail_size bigint;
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

  -- ADR 0051 : volume déjà épuisé, 23514 quel que soit l'item (avant l'accès).
  if private.download_volume_used(p_user_id) >= private.download_volume_quota() then
    raise exception 'trop de téléchargements' using errcode = 'check_violation';
  end if;

  -- Refus d'accès : NULL, sans exception (la tentative reste comptée).
  if not private.can_access_item(p_user_id, p_item_id) then
    -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
    perform private.count_security_signal('item_access_refused');
    return null;
  end if;

  select i.calendar_id, i.revision, i.sender_id, i.photo_size, i.thumbnail_size
  into v_calendar_id, v_revision, v_sender_id, v_photo_size, v_thumbnail_size
  from public.items as i
  where i.id = p_item_id;

  -- v_sender_id NULL (item retiré entre-temps) : branche du destinataire, qui
  -- ne trouve plus la ligne et répond NULL.
  if v_sender_id is distinct from p_user_id then
    select i.calendar_id, i.revision, i.photo_size, i.thumbnail_size, i.first_delivered_at
    into v_calendar_id, v_revision, v_photo_size, v_thumbnail_size, v_first_delivered_at
    from public.items as i
    where i.id = p_item_id
    for no key update;

    -- Second contrôle sous verrou : même réponse NULL, rien n'est posé.
    if not found or not private.can_access_item(p_user_id, p_item_id) then
      -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
      perform private.count_security_signal('item_access_refused');
      return null;
    end if;
  end if;

  -- ADR 0051 : taille vérifiée du fichier demandé, ajoutée au volume du
  -- compte ; 23514 (rien n'est posé ni journalisé) si elle ferait dépasser
  -- le quota.
  if not private.consume_download_volume(
    p_user_id,
    case p_part when 'photo' then v_photo_size else v_thumbnail_size end
  ) then
    raise exception 'trop de téléchargements' using errcode = 'check_violation';
  end if;

  -- Gel à la première livraison à un destinataire (sous le verrou pris plus
  -- haut) ; l'expéditeur ne gèle rien.
  if v_sender_id is distinct from p_user_id and v_first_delivered_at is null then
    -- Date imposée par le trigger apply_rules (clock_timestamp()).
    update public.items as i
    set first_delivered_at = pg_catalog.clock_timestamp()
    where i.id = p_item_id;

    perform private.record_audit_event('item_first_delivered', p_user_id, p_item_id);
  end if;

  return private.item_media_object_name(v_calendar_id, p_item_id, v_revision, p_part);
end;
$$;

comment on function public.authorize_item_delivery(uuid, uuid, uuid, text) is
  'Décide la livraison du fichier p_part (photo ou thumbnail) de l''item p_item_id au compte p_user_id (Edge '
  'Function de révélation, service_role seulement, RPC PostgREST ; ADR 0018, D2), depuis la session p_session_id '
  '(appareil actif et vérifié, et aal2 si le compte a un facteur MFA vérifié, exigés : 42501). Compte un téléchargement item_download par compte (2000 par 24 h, '
  '23514 au-delà, avant tout contrôle d''accès). Quota de volume (ADR 0051) : 23514 avant tout contrôle d''accès si '
  'le compte a déjà atteint private.download_volume_quota() (1 Gio) sur 24 h glissantes ; une fois l''accès '
  'accordé, la taille vérifiée du fichier (items.photo_size ou items.thumbnail_size) est ajoutée au volume du '
  'compte (private.consume_download_volume), 23514 si elle le ferait dépasser (rien n''est alors posé ni '
  'journalisé) ; un refus d''accès n''ajoute aucun octet. Exige private.can_access_item ; tout refus (item inconnu, en '
  'attente, pas encore ouvert, calendrier supprimé, destinataire retiré ou sans clé, autre compte) renvoie NULL, '
  'sans exception ni distinction, et reste compté (l''Edge Function répond 404). Chaque refus d''accès (premier '
  'contrôle, ou second sous verrou) ajoute aussi 1 au compteur anonyme item_access_refused de la tranche de '
  '5 minutes en cours (private.count_security_signal, ADR 0040, D2 : sans compte ni item) ; une livraison '
  'accordée ne compte rien. Pour un destinataire, sous verrou de ligne : pose first_delivered_at (gel '
  'définitif) et journalise item_first_delivered, une seule fois par item ; l''expéditeur ne gèle rien. Renvoie '
  'le chemin du fichier dans le bucket item-media pour la révision actuelle ({calendar_id}/{item_id}/{revision}/'
  '{p_part}). Exceptions : 22023 pour un argument NULL ou un rôle de fichier inconnu, 42501, 23514 (fichiers ou '
  'volume, même message).';

-- Droits inchangés (CREATE OR REPLACE les conserve) ; réaffirmés par prudence.
revoke all on function public.authorize_item_delivery(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.authorize_item_delivery(uuid, uuid, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Purge des tranches sorties de la fenêtre
-- -----------------------------------------------------------------------------

-- Supprime les tranches commencées avant le début de la fenêtre
-- (private.download_volume_window_start : même critère que le quota). Elles
-- ne peuvent plus jamais compter (la fenêtre n'avance que dans le temps) :
-- rien n'est gardé plus de 25 heures (minimisation).
-- SECURITY INVOKER : appelée par public.run_maintenance_purges (SECURITY
-- DEFINER) ; aucun EXECUTE pour les rôles de l'API. VOLATILE : écrit.
create function private.purge_download_volume_buckets()
returns bigint
language sql
volatile
set search_path = ''
as $$
  with purged as (
    delete from private.download_volume_buckets as v
    where v.bucket_start < private.download_volume_window_start()
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_download_volume_buckets() is
  'Supprime les tranches de volume livré commencées avant private.download_volume_window_start() (sorties de la '
  'fenêtre de 24 h du quota, ADR 0051) et renvoie leur nombre (minimisation). Idempotente. Interne : appelée par '
  'public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_download_volume_buckets() from public, anon, authenticated;

-- Type de retour modifié (nouvelle colonne) : CREATE OR REPLACE est refusé
-- par Postgres, d'où DROP puis CREATE (droits et commentaire réécrits). Aucun
-- objet de la base ne dépend de cette fonction. La route de maintenance ne
-- lit que les colonnes qu'elle connaît : la nouvelle colonne, placée en
-- dernier, ne la casse pas.
--
-- Corps identique à celui de la migration 20261221100000 (verrou
-- consultatif, ordre des purges, purge des sessions isolée), plus la purge
-- des tranches de volume en dernier (aucune dépendance avec les autres
-- purges ; placée après le bloc isolé des sessions, elle est faite même si
-- celui-ci échoue).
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
  device_transfers bigint,
  expired_sessions bigint,
  download_volume_buckets bigint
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
  -- ADR 0050 : sessions au-delà de 90 jours ou inactives depuis 30 jours
  -- (marge de 2 heures), 1 000 par appel au plus ; isolée (voir ci-dessus).
  begin
    expired_sessions := private.purge_expired_sessions();
  exception
    when others then
      -- Aucun détail d'erreur journalisé ni renvoyé (règle 5).
      expired_sessions := null;
  end;
  -- ADR 0051 : tranches de volume livré sorties de la fenêtre de 24 h.
  download_volume_buckets := private.purge_download_volume_buckets();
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
  'plus de 7 jours (security_signal_counts, ADR 0040), transferts entre appareils expirés ou relevés '
  '(device_transfers, ADR 0047), sessions Supabase Auth expirées ou à moins de 2 heures de leur fin de vie '
  '(expired_sessions, 1 000 par appel au plus, ADR 0050 ; purge isolée : si elle échoue, ses suppressions sont '
  'défaites, les autres purges sont conservées et expired_sessions vaut NULL, sans détail d''erreur) et tranches '
  'de volume livré sorties de la fenêtre de 24 h du quota (download_volume_buckets, ADR 0051). Renvoie une ligne : '
  'le nombre de lignes supprimées par catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif '
  'de transaction : un appel simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

-- -----------------------------------------------------------------------------
-- 6. public.read_security_signals : volume livré sur 24 h
-- -----------------------------------------------------------------------------

-- Type de retour modifié (deux colonnes) : DROP puis CREATE (droits et
-- commentaire réécrits). Aucun objet de la base n'en dépend ; le serveur lit
-- ses colonnes par leur nom, les nouvelles sont en dernier.
--
-- Corps identique à celui de la migration 20261217090000 pour les six
-- premières colonnes (fenêtre de la DERNIÈRE HEURE), plus deux bigint sur la
-- fenêtre glissante de 24 h du quota (private.download_volume_window_start,
-- 24 à 25 heures) — et non sur la dernière heure, à la différence des autres :
--   - delivered_bytes_24h : octets autorisés à tous les comptes (somme de
--     toutes les tranches de la fenêtre) ;
--   - max_account_delivered_bytes_24h : le plus gros volume d'un seul compte
--     sur la même fenêtre (0 si aucune livraison). Le compte lui-même n'est
--     jamais renvoyé : l'enquête se fait ensuite, par le propriétaire de la
--     base (ADR 0040, D1).
-- bigint : un quota de 1 Gio dépasse déjà la borne d'un integer pour
-- quelques comptes.
-- Coût : parcours séquentiel de private.download_volume_buckets (au plus
-- 25 lignes par compte actif), une fois par heure ; voir la section 2.
drop function public.read_security_signals() restrict;

create function public.read_security_signals()
returns table (
  sign_in_failed_count integer,
  sign_in_throttled_count integer,
  sign_in_locked_count integer,
  download_heavy_count integer,
  download_locked_count integer,
  access_refused_count integer,
  delivered_bytes_24h bigint,
  max_account_delivered_bytes_24h bigint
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
       and s.bucket_start > now() - interval '1 hour')::integer,
    (select coalesce(sum(v.byte_count), 0) from private.download_volume_buckets as v
     where v.bucket_start >= private.download_volume_window_start())::bigint,
    (select coalesce(max(t.account_bytes), 0)
     from (
       select sum(v.byte_count) as account_bytes
       from private.download_volume_buckets as v
       where v.bucket_start >= private.download_volume_window_start()
       group by v.user_id
     ) as t)::bigint;
$$;

comment on function public.read_security_signals() is
  'Signaux de sécurité pour les alertes d''exploitation (route interne de maintenance, service_role seulement, '
  'RPC PostgREST ; ADR 0040, D1, et ADR 0051). Exactement une ligne. Six entiers sur la DERNIÈRE HEURE : '
  'sign_in_failed_count et sign_in_throttled_count (événements du journal de sécurité de moins d''1 h), '
  'sign_in_locked_count (compteurs sign_in, identifiant ou IP, verrouillés maintenant), download_heavy_count '
  '(comptes à au moins 1 000 téléchargements item_download dans leur fenêtre, actifs depuis moins d''1 h), '
  'download_locked_count (compteurs item_download, compte ou IP, verrouillés maintenant), access_refused_count '
  '(refus de livraison des tranches de 5 minutes commencées depuis moins d''1 h). Deux bigint sur les 24 H '
  'GLISSANTES du quota de volume (private.download_volume_window_start, fenêtre de 24 à 25 heures) : '
  'delivered_bytes_24h (octets autorisés à tous les comptes) et max_account_delivered_bytes_24h (plus gros volume '
  'd''un seul compte, 0 si aucun). Aucun identifiant ni empreinte. SECURITY DEFINER, STABLE.';

revoke all on function public.read_security_signals() from public, anon, authenticated;
grant execute on function public.read_security_signals() to service_role;

-- -----------------------------------------------------------------------------
-- 7. Catégorie d'alerte egress
-- -----------------------------------------------------------------------------

-- Nouvelle catégorie (ADR 0051) : volume livré anormal (seuils dans le code
-- du serveur, ADR 0040, D3). Valeur d'enum : Postgres ne sait pas la
-- retirer ; le retour arrière reconstruit le type. Ajoutée en dernier :
-- l'ordre des autres valeurs ne change pas. Elle n'est utilisée dans cette
-- migration que dans un corps plpgsql (résolu à l'exécution), jamais comme
-- littéral : ADD VALUE est donc permis dans la transaction de la migration.
alter type private.security_alert_category add value 'egress';

comment on type private.security_alert_category is
  'Catégorie d''alerte d''exploitation (ADR 0040, D3 et D4) : sign_in (échecs, blocages et verrous de connexion), '
  'downloads (comptes proches du plafond de téléchargements, verrous de téléchargement), access_refused (refus '
  'de livraison), egress (volume livré anormal sur 24 h glissantes, ADR 0051). Au plus un email par catégorie '
  'toutes les 6 heures (private.security_alert_state).';

-- Corps identique à celui de la migration 20261217090000, sauf la borne du
-- nombre d'éléments : 4 (le nombre de catégories) au lieu de 3. Toujours une
-- liste fermée : enum_range du type, lu à l'exécution, inclut egress.
create or replace function public.claim_security_alerts(p_categories text[])
returns setof text
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_categories is null
    or pg_catalog.cardinality(p_categories) = 0
    or pg_catalog.cardinality(p_categories) > 4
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
  'sont pas renvoyées. Doublons absorbés. 22023 pour un tableau NULL, vide, de plus de 4 éléments, '
  'multidimensionnel, avec un NULL ou une catégorie inconnue (sign_in, downloads, access_refused, egress). '
  'SECURITY DEFINER, VOLATILE.';

-- Droits inchangés (CREATE OR REPLACE les conserve) ; réaffirmés par prudence.
revoke all on function public.claim_security_alerts(text[]) from public, anon, authenticated;
grant execute on function public.claim_security_alerts(text[]) to service_role;
