-- =============================================================================
-- Migration 20261213091000_video_media_sizes
--
-- But (vidéos courtes, ADR 0037, D1 et D3, seconde partie) : accepter les
-- vidéos de 50 Mio au plus, chiffrées en un seul bloc comme les photos, et
-- permettre au remplacement de changer le type (photo ↔ vidéo).
--   1. Tailles : le domaine public.media_envelope_size monte à la borne
--      vidéo (50 Mio + 41 = 52 428 841) ; la borne PAR TYPE est portée par
--      private.item_media_sizes_are_valid (photo et toute miniature : 25 Mio
--      + 41 = 26 214 441 au plus ; fichier principal d'une vidéo : 52 428 841
--      au plus), utilisée par la contrainte items_media_sizes_check et par
--      les deux fonctions d'écriture (22023 neutre plutôt qu'un 23514 brut) ;
--   2. bucket item-media : file_size_limit = 52 428 841 (type MIME inchangé,
--      application/octet-stream : fichier opaque) ;
--   3. trigger private.items_apply_rules : media_type n'est plus immuable
--      lors d'un REMPLACEMENT (révision + 1, en pending, hors gel) ; il le
--      reste dans tous les autres cas (confirmation, pose de
--      first_delivered_at, toute autre modification : 42501) ;
--   4. public.create_item : même signature ; tailles vérifiées selon le type ;
--   5. public.replace_item_media : nouveau paramètre p_media_type (signé par
--      l'expéditeur pour la nouvelle révision), tailles vérifiées selon le
--      type ; rejeu (révision = actuelle + 1), ensemble exact des clés, gel et
--      compteur item_upload inchangés ;
--   6. commentaires de la table et des colonnes concernées.
--
-- Pourquoi la borne par type dans une fonction IMMUTABLE plutôt que des
-- littéraux : une seule définition (3NF des règles) partagée par la
-- contrainte et par les deux fonctions ; elles ne peuvent pas diverger. Les
-- bornes égalent MAX_MEDIA_ENVELOPE_BYTES et MAX_VIDEO_ENVELOPE_BYTES de
-- @lueur/core (packages/core/src/items/schemas.ts).
--
-- Pourquoi un remplacement peut changer le type (ADR 0037, D3) : le type est
-- signé à chaque révision, avec le chiffré ; le destinataire vérifie la
-- signature et déchiffre selon le type signé. Rien ne justifie de forcer un
-- expéditeur à retirer puis recréer un item pour passer d'une photo à une
-- vidéo. La base ne distingue pas l'appelant d'un UPDATE (voir la migration
-- 20261201090000) : le changement de type est donc lié au CHEMIN du
-- remplacement (révision + 1, pending, gel vérifié), que seule
-- public.replace_item_media emprunte (aucun rôle de l'API n'écrit items).
--
-- replace_item_media change de signature (paramètre ajouté, obligatoire) :
-- DROP puis CREATE. Pourquoi sans valeur par défaut ni ancienne surcharge :
-- le type d'une révision est une donnée signée ; le déduire (« photo » par
-- défaut, ou le type précédent) ferait accepter au serveur un type que
-- l'expéditeur n'a pas déclaré. Le serveur web passe p_media_type dans le
-- même déploiement.
--
-- Retour arrière : supabase/rollbacks/20261213091000_video_media_sizes.sql
-- (refusé si un item est une vidéo).
-- Tests : supabase/tests/047_videos.test.sql (pgTAP) ; appels de
-- replace_item_media mis à jour dans 008, 032 à 036, 042 et 046.
-- ADR : docs/adr/0037-videos-courtes.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tailles des enveloppes
-- -----------------------------------------------------------------------------

-- Enveloppe de média v1 (packages/crypto/src/media.ts) : 1 octet de version,
-- 24 de nonce, le contenu et 16 d'étiquette. Le domaine porte la borne
-- GLOBALE (la plus grande, celle d'une vidéo : 50 × 1024 × 1024 + 41 =
-- 52 428 841) ; la borne par type est dans private.item_media_sizes_are_valid.
-- Même nom de contrainte qu'avant (le retour arrière la rétablit à
-- l'identique). ADD CONSTRAINT revalide les colonnes existantes, toutes sous
-- l'ancienne borne.
alter domain public.media_envelope_size drop constraint media_envelope_size_check;
alter domain public.media_envelope_size
  add constraint media_envelope_size_check check (value between 41 and 52428841);

comment on domain public.media_envelope_size is
  'Taille en octets d''une enveloppe de média chiffrée v1 : 41 (contenu vide : version, nonce de 24 octets, '
  'étiquette de 16) à 52 428 841 (50 Mio de contenu + 41, la plus grande : une vidéo), comme '
  'MAX_VIDEO_ENVELOPE_BYTES de @lueur/core et la limite du bucket item-media. La borne par type (26 214 441 '
  'pour une photo et toute miniature) est private.item_media_sizes_are_valid.';

-- Borne par type (ADR 0037, D1) : le fichier principal d'une vidéo peut
-- atteindre 50 Mio + 41 ; celui d'une photo, et la miniature de tout item
-- (une image, même pour une vidéo), 25 Mio + 41. Le minimum (41) et le
-- maximum global restent ceux du domaine.
-- IMMUTABLE : ne dépend que de ses arguments (contrainte CHECK possible).
-- Pourquoi pas SECURITY DEFINER : aucun accès aux données. Interne : aucun
-- EXECUTE pour les rôles de l'API ; la contrainte est évaluée sous le rôle de
-- l'auteur de l'écriture, toujours une fonction SECURITY DEFINER ou le
-- propriétaire de la base (aucun rôle de l'API n'écrit items).
create function private.item_media_sizes_are_valid(
  p_media_type public.media_type,
  p_photo_size bigint,
  p_thumbnail_size bigint
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_thumbnail_size <= 26214441
    and (p_media_type = 'video'::public.media_type or p_photo_size <= 26214441);
$$;

comment on function private.item_media_sizes_are_valid(public.media_type, bigint, bigint) is
  'Borne de taille par type (ADR 0037, D1) : vrai si la miniature fait au plus 26 214 441 octets (25 Mio + 41) '
  'et le fichier principal au plus 26 214 441 pour une photo (52 428 841 pour une vidéo, borne du domaine '
  'public.media_envelope_size). Seule définition de cette règle : contrainte items_media_sizes_check, '
  'public.create_item et public.replace_item_media. IMMUTABLE. Interne (aucun EXECUTE).';

revoke all on function private.item_media_sizes_are_valid(public.media_type, bigint, bigint)
  from public, anon, authenticated;

alter table public.items
  add constraint items_media_sizes_check
  check (private.item_media_sizes_are_valid(media_type, photo_size, thumbnail_size));

comment on constraint items_media_sizes_check on public.items is
  'Borne de taille par type (private.item_media_sizes_are_valid, ADR 0037) : photo et miniature 26 214 441 '
  'octets au plus, fichier principal d''une vidéo 52 428 841 (domaine public.media_envelope_size).';

-- -----------------------------------------------------------------------------
-- 2. Bucket item-media
-- -----------------------------------------------------------------------------

-- Taille maximale d'un fichier = la plus grande enveloppe acceptée par le
-- domaine (vidéo). Le stockage ne connaît pas le type d'un item : la borne
-- par type est vérifiée par la route d'envoi (taille annoncée dans l'item) et
-- par public.mark_item_uploaded (taille exacte). Type MIME inchangé.
-- Seule file_size_limit change (les colonnes lifecycle_* protégées par les
-- triggers de storage ne sont pas touchées).
update storage.buckets
set file_size_limit = 52428841
where id = 'item-media';

-- -----------------------------------------------------------------------------
-- 3. Règles des items : type changeable par un remplacement seulement
-- -----------------------------------------------------------------------------

-- Corps de la migration 20261201090000 repris à l'identique, sauf
-- media_type : il quitte la liste des colonnes toujours immuables et n'est
-- permis à changer que si la révision change. Le reste de la fonction impose
-- alors le chemin du remplacement : révision + 1 exactement, pending, gel
-- (55000) ; sinon 42501. À révision égale (confirmation d'un envoi, pose de
-- first_delivered_at, toute autre modification), un type changé est refusé
-- (42501) avant toute autre règle.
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
    or new.audience_type is distinct from old.audience_type
    -- Type de média (ADR 0037, D3) : seulement avec une nouvelle révision.
    or (new.media_type is distinct from old.media_type and new.revision is not distinct from old.revision) then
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
  'pending, non livrée, dates du serveur ; colonnes signées immuables, sauf media_type qui peut changer avec un '
  'remplacement (ADR 0037) ; first_delivered_at posée une seule fois (NULL vers valeur, item prêt, sans autre '
  'changement, datée par clock_timestamp(), created_at et updated_at conservés), jamais modifiée ni effacée ; à '
  'révision égale, seulement pending → ready ; remplacement par révision + 1 en pending ; remplacement et '
  'suppression refusés (55000) si l''item a été livré ou si la case est ouverte pour un destinataire actuel '
  '(private.item_is_open_for_any_recipient) ; 42501 sinon. La cascade d''un calendrier ou d''un compte '
  'supprimé passe.';

-- -----------------------------------------------------------------------------
-- 4. public.create_item : tailles selon le type
-- -----------------------------------------------------------------------------

-- Corps de la migration 20261208090000 repris à l'identique, plus la borne
-- par type juste après la validation des arguments (22023, comme toute
-- taille hors domaine ; sans elle, la contrainte items_media_sizes_check
-- répondrait 23514, code qui signifie ici « plafond atteint »).
create or replace function public.create_item(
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
declare
  -- Bornes du jour de p_reveal_local, [00:00:00, 00:00:00 du lendemain) :
  -- calculées après la validation des arguments (p_reveal_local non NULL).
  v_day_start timestamp without time zone;
  v_day_end timestamp without time zone;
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

  -- Borne par type (ADR 0037, D1) : photo et miniature 25 Mio + 41.
  if not private.item_media_sizes_are_valid(p_media_type::public.media_type, p_photo_size, p_thumbnail_size) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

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

  -- Plafond par jour (ADR 0026, D4), sous le verrou du calendrier pris plus
  -- haut : les créations concurrentes du même calendrier sont sérialisées.
  -- Plage et non cast (reveal_local::date) : l'index
  -- items_calendar_id_reveal_local_idx est parcouru sur ses deux colonnes.
  -- date_trunc sur un timestamp sans fuseau : aucun fuseau en jeu.
  v_day_start := pg_catalog.date_trunc('day', p_reveal_local);
  v_day_end := v_day_start + interval '1 day';

  if (select count(*) from public.items as i
      where i.calendar_id = p_calendar_id
        and i.reveal_local >= v_day_start
        and i.reveal_local < v_day_end)
    >= private.max_items_per_day() then
    -- HINT stable et sans donnée : le serveur web distingue ce plafond des
    -- deux autres 23514 sans dépendre du texte du message.
    raise exception 'trop de photos ce jour-là'
      using errcode = 'check_violation', hint = 'lueur_day_full';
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
  'pending, révision 1, date flottante à la seconde, type (photo ou video), empreintes (32 octets), tailles des '
  'enveloppes (miniature et photo : 26 214 441 octets au plus ; vidéo : 52 428 841, ADR 0037), et les clés (80 '
  'octets) et signatures (64) de l''ensemble EXACT {expéditeur} ∪ destinataires actuels. 22023 pour un argument '
  'NULL ou mal formé, une taille hors borne ou un identifiant déjà pris ; P0002 « calendrier introuvable » ; '
  '40001 si l''ensemble des clés ne correspond pas ; 23514 « trop d''items » au-delà de 200 items par '
  'calendrier, « trop de photos ce jour-là » au-delà de 5 items le même jour (reveal_local::date) dans le '
  'calendrier, en attente compris (ADR 0026, D4), « trop d''envois » au-delà de 300 items créés ou remplacés '
  'par 24 h (item_upload). Journalise item_created.';

-- -----------------------------------------------------------------------------
-- 5. public.replace_item_media : type de la nouvelle révision
-- -----------------------------------------------------------------------------

-- Ancienne signature supprimée (voir l'en-tête) ; RESTRICT : échoue si un
-- objet en dépend.
drop function public.replace_item_media(uuid, uuid, uuid, integer, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  restrict;

-- Remplacement du média (specs section 5, ADR 0037, D3) : refusé si la case
-- est ouverte pour un destinataire actuel ou si l'item a été livré (55000,
-- gel ; le trigger le refuse aussi). Révision suivante (p_revision =
-- actuelle + 1, signée : 40001 sinon ; la révision 1 est refusée, 22023), en
-- pending, nouveau type (photo ou video, signé ; peut différer de l'ancien),
-- nouvelles empreintes, tailles (borne selon le nouveau type) et clés
-- (ensemble exact, 40001 sinon) ; les clés de l'ancienne révision sont
-- supprimées AVANT la modification de l'item (clé étrangère en ON UPDATE
-- RESTRICT). Compte pour item_upload (23514). Renvoie l'ancienne révision :
-- l'action serveur purge ses fichiers par l'API de stockage une fois la
-- nouvelle confirmée. Corps de la migration 20261130130000 repris à
-- l'identique, plus p_media_type (validation, borne par type, écriture).
create function public.replace_item_media(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_revision integer,
  p_media_type text,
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
    or p_media_type is null
    or p_photo_hash is null or p_thumbnail_hash is null or p_photo_size is null or p_thumbnail_size is null
    or p_revision < 2 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_media_type::public.media_type,
            p_photo_hash::public.blake2b_256_digest,
            p_thumbnail_hash::public.blake2b_256_digest,
            p_photo_size::public.media_envelope_size,
            p_thumbnail_size::public.media_envelope_size;
  exception
    when check_violation or invalid_text_representation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  -- Borne par type (ADR 0037, D1), selon le type de la NOUVELLE révision.
  if not private.item_media_sizes_are_valid(p_media_type::public.media_type, p_photo_size, p_thumbnail_size) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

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

  -- status = pending exigé par le trigger apply_rules pour une nouvelle
  -- révision ; media_type ne peut changer qu'avec elle (même trigger).
  update public.items as i
  set revision = p_revision,
      status = 'pending',
      media_type = p_media_type::public.media_type,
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

comment on function public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[]) is
  'Remplace le média de l''item p_item_id de p_user_id (action serveur, service_role seulement, RPC PostgREST), '
  'depuis la session p_session_id (appareil vérifié : 42501) : révision p_revision (= actuelle + 1) en pending, '
  'type p_media_type (photo ou video, signé ; peut changer, ADR 0037), nouvelles empreintes, tailles (miniature '
  'et photo : 26 214 441 octets au plus ; vidéo : 52 428 841), clés et signatures (ensemble exact), anciennes '
  'clés supprimées. Renvoie l''ancienne révision (fichiers à purger par l''API de stockage). 22023 pour un '
  'argument NULL ou mal formé ou une taille hors borne ; P0002 « item introuvable » ; 40001 si la révision ou '
  'l''ensemble des clés ne correspond pas ; 55000 « case déjà ouverte » (gel) ; 23514 au-delà de 300 items créés '
  'ou remplacés par 24 h. Journalise item_replaced.';

revoke all on function public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  from public, anon, authenticated;
grant execute on function public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  to service_role;

-- -----------------------------------------------------------------------------
-- 6. Commentaires
-- -----------------------------------------------------------------------------

comment on table public.items is
  'Items (étape 5b, ADR 0015 ; vidéos : ADR 0037) : une photo ou une vidéo programmée d''un calendrier. Le '
  'serveur ne connaît que des identifiants, une date flottante, un type, des empreintes et des tailles : le '
  'média (nom de stockage photo, quel que soit le type) et la miniature sont chiffrés sur l''appareil et stockés '
  'dans le bucket item-media ({calendar_id}/{item_id}/{revision}/photo et /thumbnail). '
  'Écrits uniquement par les fonctions service_role (create_item, mark_item_uploaded, replace_item_media, '
  'delete_item, et authorize_item_delivery pour first_delivered_at). Lisibles par l''expéditeur ; par un '
  'destinataire seulement si private.can_access_item (item prêt, case ouverte dans son fuseau effectif), depuis '
  'un appareil vérifié ; first_delivered_at n''est lisible par aucun client. Les cases fermées se lisent par '
  'public.calendar_item_slots (identifiant, date, type, état). Gel : remplacement et retrait refusés dès que la '
  'case est ouverte pour un destinataire actuel, et définitivement dès la première livraison (trigger apply_rules, '
  'ADR 0018).';
comment on column public.items.media_type is
  'Type de média (public.media_type : photo ou video), signé ; changé seulement par un remplacement (nouvelle '
  'révision, public.replace_item_media, ADR 0037), immuable sinon.';
comment on column public.items.photo_hash is
  'Empreinte BLAKE2b-256 du média chiffré (32 octets ; nom de stockage photo, photo ou vidéo), signée ; '
  'vérifiée par le destinataire avant de déchiffrer, non recalculée par le serveur.';
comment on column public.items.photo_size is
  'Taille annoncée du média chiffré (octets ; nom de stockage photo, photo ou vidéo), vérifiée dans le stockage '
  'à la confirmation de l''envoi : 26 214 441 au plus pour une photo, 52 428 841 pour une vidéo '
  '(items_media_sizes_check).';
comment on column public.items.thumbnail_size is
  'Taille annoncée de la miniature chiffrée (octets, 26 214 441 au plus quel que soit le type, '
  'items_media_sizes_check), vérifiée dans le stockage à la confirmation de l''envoi.';
