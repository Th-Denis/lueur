-- =============================================================================
-- Retour arrière de la migration 20261213090000_media_type_video
--
-- Annule exactement ce que fait la migration. Vérifié en CI par
-- `pnpm db:check-rollbacks` : après ce script, la structure doit être
-- identique à celle d'avant la migration (état après 20261212090000).
--
-- Valeur d'enum : Postgres ne sait pas retirer une valeur d'un enum.
-- public.media_type est donc reconstruit à l'identique de son état après la
-- migration 20261130130000 (une valeur, photo ; même commentaire), la colonne
-- public.items.media_type convertie, et les deux fonctions dont la signature
-- en dépend (type de retour) recréées à l'identique (version 20261130130000,
-- corps, commentaires et droits dans le même ordre) :
-- private.calendar_item_slots(uuid) et public.calendar_item_slots(uuid).
--
-- Garde : REFUSE de s'exécuter si un item est une vidéo (la conversion
-- échouerait de toute façon ; le message est explicite). Il faut alors
-- retirer ces items ou écrire une migration corrective.
--
-- À exécuter après le retour arrière de 20261213091000 (qui retire la
-- contrainte et la fonction dépendant de la valeur `video`).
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

-- 1. Fonctions dont la signature dépend du type (recréées plus bas).
drop function public.calendar_item_slots(uuid) restrict;
drop function private.calendar_item_slots(uuid) restrict;

-- 2. Type reconstruit, colonne convertie.
alter type public.media_type rename to media_type_before_rollback;

create type public.media_type as enum ('photo');

comment on type public.media_type is
  'Type de média d''un item (specs, section 5) : photo seulement en V1 (JPEG ou WebP après traitement sur '
  'l''appareil). Valeur signée par l''expéditeur (ADR 0007). Vidéo et message vocal viendront avec un format '
  'chiffré v2 (secretstream).';

alter table public.items
  alter column media_type type public.media_type using media_type::text::public.media_type;

drop type public.media_type_before_rollback restrict;

-- 3. Fonctions de la migration 20261130130000, à l'identique.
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
