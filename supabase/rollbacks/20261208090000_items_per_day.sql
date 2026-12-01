-- =============================================================================
-- Retour arrière de la migration 20261208090000_items_per_day
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261206090000).
--
-- Rétablit, à l'identique (corps et commentaires de la migration
-- 20261130130000) :
--   - le commentaire de l'index items_calendar_id_reveal_local_idx ;
--   - public.create_item, sans plafond par jour (seuls restent 200 items par
--     calendrier et le compteur item_upload) ;
-- puis supprime private.max_items_per_day, qui n'est plus appelée
-- (RESTRICT : échoue si autre chose en dépend encore).
-- Les droits ne changent pas (CREATE OR REPLACE).
--
-- Après ce retour arrière, un jour peut de nouveau recevoir plus de 5 photos
-- (jusqu'au plafond de 200 du calendrier) ; les données existantes ne sont
-- pas touchées.
-- =============================================================================

comment on index public.items_calendar_id_reveal_local_idx is
  'Cases d''un calendrier par date, plafond d''items, clés d''un destinataire retiré, clé étrangère composite '
  'vers calendars (cascade).';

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

drop function private.max_items_per_day();
