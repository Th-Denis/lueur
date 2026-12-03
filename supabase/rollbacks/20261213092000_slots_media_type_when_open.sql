-- =============================================================================
-- Retour arrière de la migration 20261213092000_slots_media_type_when_open
--
-- Annule exactement ce que fait la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261213091000).
--
-- Rétablit, à l'identique :
--   - le commentaire de public.items (migration 20261213091000) ;
--   - le commentaire de public.calendar_item_slots (migration 20261130130000) ;
--   - private.calendar_item_slots (corps et commentaire de la migration
--     20261130130000 : media_type renvoyé pour toute case, ouverte ou non).
--
-- Aucune garde : aucune donnée n'est touchée. ATTENTION : après ce retour
-- arrière, le type d'une case fermée redevient lisible par ses
-- destinataires (constat N4 de la relecture de sécurité) ; ne l'exécuter que
-- si aucun item n'est une vidéo, ou en connaissance de cause.
-- =============================================================================

-- 3. Commentaire d'avant de public.items.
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

-- 2. Commentaire d'avant de public.calendar_item_slots.
comment on function public.calendar_item_slots(uuid) is
  'Cases d''un calendrier (RPC, authenticated) : item_id, reveal_local, media_type et is_open des items prêts, '
  'pour son propriétaire ou un de ses destinataires, calendrier non supprimé, appareil vérifié ; aucune ligne '
  'sinon. SECURITY INVOKER sur private.calendar_item_slots.';

-- 1. private.calendar_item_slots d'avant (même signature : CREATE OR
-- REPLACE, droits conservés).
create or replace function private.calendar_item_slots(p_calendar_id uuid)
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
