-- =============================================================================
-- Retour arrière de la migration 20261213091000_video_media_sizes
--
-- Annule exactement ce que fait la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261213090000).
--
-- Rétablit, à l'identique :
--   - les commentaires de public.items et de ses colonnes media_type,
--     photo_hash, photo_size, thumbnail_size (migrations 20261130130000 et
--     20261201090000) ;
--   - public.replace_item_media dans sa signature et sa version de la
--     migration 20261130130000 (sans p_media_type ; corps, commentaire,
--     droits : EXECUTE pour service_role seulement) ; DROP puis CREATE, la
--     signature change ;
--   - public.create_item (version 20261208090000, sans borne par type) ;
--   - private.items_apply_rules (version 20261201090000 : media_type toujours
--     immuable) ;
--   - la limite du bucket item-media (26 214 441) ;
--   - le domaine public.media_envelope_size (26 214 441 au plus) ;
-- et supprime la contrainte items_media_sizes_check puis
-- private.item_media_sizes_are_valid.
--
-- Garde : REFUSE de s'exécuter si un item est une vidéo (son fichier
-- principal peut dépasser la borne rétablie, et le serveur web d'avant ne
-- saurait pas le servir). Il faut alors retirer ces items ou écrire une
-- migration corrective. Les photos et miniatures respectent déjà la borne
-- rétablie (contrainte items_media_sizes_check).
--
-- À n'exécuter qu'avec un serveur web qui appelle replace_item_media SANS
-- p_media_type. Les fichiers déjà déposés dans le stockage ne sont pas
-- touchés.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from public.items as i where i.media_type::text = 'video') then
    raise exception 'retour arrière impossible : des items sont des vidéos'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 6. Commentaires d'avant.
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
comment on column public.items.media_type is 'Type de média (public.media_type), signé ; immuable.';
comment on column public.items.photo_hash is
  'Empreinte BLAKE2b-256 de la photo chiffrée (32 octets), signée ; vérifiée par le destinataire avant de '
  'déchiffrer, non recalculée par le serveur.';
comment on column public.items.photo_size is
  'Taille annoncée de la photo chiffrée (octets), vérifiée dans le stockage à la confirmation de l''envoi.';
comment on column public.items.thumbnail_size is
  'Taille annoncée de la miniature chiffrée (octets), vérifiée dans le stockage à la confirmation de l''envoi.';

-- 5. public.replace_item_media, version de la migration 20261130130000.
drop function public.replace_item_media(uuid, uuid, uuid, integer, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[])
  restrict;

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

-- 4. public.create_item, version de la migration 20261208090000.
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
  'pending, révision 1, date flottante à la seconde, type, empreintes (32 octets), tailles des enveloppes, et '
  'les clés (80 octets) et signatures (64) de l''ensemble EXACT {expéditeur} ∪ destinataires actuels. 22023 '
  'pour un argument NULL ou mal formé ou un identifiant déjà pris ; P0002 « calendrier introuvable » ; 40001 si '
  'l''ensemble des clés ne correspond pas ; 23514 « trop d''items » au-delà de 200 items par calendrier, '
  '« trop de photos ce jour-là » au-delà de 5 items le même jour (reveal_local::date) dans le calendrier, en '
  'attente compris (ADR 0026, D4), « trop d''envois » au-delà de 300 items créés ou remplacés par 24 h '
  '(item_upload). Journalise item_created.';

-- 3. Règles des items, version de la migration 20261201090000.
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

-- 2. Bucket item-media : limite d'avant (aucun fichier vidéo, voir la garde).
update storage.buckets
set file_size_limit = 26214441
where id = 'item-media';

-- 1. Borne par type, puis domaine d'avant (ADD CONSTRAINT revalide les
-- colonnes : toutes sous 26 214 441, voir la garde).
alter table public.items drop constraint items_media_sizes_check;

drop function private.item_media_sizes_are_valid(public.media_type, bigint, bigint) restrict;

alter domain public.media_envelope_size drop constraint media_envelope_size_check;
alter domain public.media_envelope_size
  add constraint media_envelope_size_check check (value between 41 and 26214441);

comment on domain public.media_envelope_size is
  'Taille en octets d''une enveloppe de média chiffrée v1 : 41 (contenu vide : version, nonce de 24 octets, '
  'étiquette de 16) à 26 214 441 (25 Mio de contenu + 41), comme MAX_MEDIA_ENVELOPE_BYTES de @lueur/crypto '
  'et la limite du bucket item-media.';
