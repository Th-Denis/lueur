-- =============================================================================
-- Migration 20261213092000_slots_media_type_when_open
--
-- But (vidéos courtes, ADR 0037 ; relecture de sécurité, constat N4) : les
-- cases d'un calendrier (private.calendar_item_slots et son enveloppe
-- public.calendar_item_slots) ne renvoient plus media_type que pour une case
-- OUVERTE (is_open vrai) ; NULL pour une case fermée, pour tout appelant,
-- propriétaire compris.
--   1. private.calendar_item_slots : media_type = CASE WHEN is_open THEN
--      media_type END ; is_open calculé une seule fois (LATERAL) pour que les
--      deux colonnes ne puissent pas diverger ;
--   2. public.calendar_item_slots : corps inchangé, commentaire à jour ;
--   3. commentaire de public.items (renvoi vers calendar_item_slots).
--
-- Pourquoi : depuis les vidéos, le type n'est plus une constante. Le
-- renvoyer pour une case fermée apprendrait à un destinataire, avant
-- reveal_local, qu'une vidéo l'attend tel jour : une fuite du contenu
-- (sa nature) avant l'heure, contraire au verrouillage temporel (section
-- 7 bis des specs, CLAUDE.md règle 3). Une fois la case ouverte, le
-- destinataire lit de toute façon la ligne complète d'items
-- (items_select_recipient), type compris.
--
-- Pourquoi aussi pour le propriétaire : il lit le type de ses items
-- directement dans public.items (items_select_sender) ; le web n'utilise
-- pas cette colonne. Une règle unique, indépendante de l'appelant, est plus
-- simple à vérifier et ne dépend pas de la branche propriétaire/destinataire.
-- Pour le propriétaire, « ouverte » reste « ouverte pour au moins un
-- destinataire » (gel), comme is_open.
--
-- Signature et type de retour inchangés (media_type devient seulement
-- nullable en pratique ; RETURNS TABLE n'exprime pas la nullabilité) :
-- CREATE OR REPLACE suffit, droits conservés ; database.types.ts inchangé.
--
-- Retour arrière : supabase/rollbacks/20261213092000_slots_media_type_when_open.sql
-- Tests : supabase/tests/048_slots_media_type.test.sql (pgTAP) ; 033 mis à
-- jour (type NULL pour une case fermée).
-- ADR : docs/adr/0037-videos-courtes.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. private.calendar_item_slots
-- -----------------------------------------------------------------------------

-- Cases d'un calendrier, ouvertes ou non (ADR 0015, ADR 0037) : la RLS filtre
-- des lignes, pas des colonnes ; un destinataire voit donc les cases fermées
-- par cette fonction, qui ne renvoie que l'identifiant, la date, l'état et,
-- pour une case OUVERTE seulement, le type ; jamais les empreintes, les
-- tailles ni la révision. Pour le propriétaire ou un destinataire d'un
-- calendrier non supprimé, depuis un appareil vérifié ; items prêts
-- seulement. is_open : pour un destinataire, private.can_access_item (sa
-- case) ; pour le propriétaire, la case est ouverte pour au moins un
-- destinataire (gel). Rien (aucune ligne) dans tous les autres cas, sans
-- distinction.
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
         -- Type seulement pour une case ouverte (N4) : NULL sinon, pour tout
         -- appelant.
         case when o.is_open then i.media_type end,
         o.is_open
  from public.items as i
  join visible_calendar as k on k.id = i.calendar_id
  cross join lateral (
    select case
             when k.viewer_is_owner then private.item_is_open_for_any_recipient(i.id)
             else private.can_access_item(k.user_id, i.id)
           end as is_open
  ) as o
  where i.status = 'ready'
  order by i.reveal_local, i.id;
$$;

comment on function private.calendar_item_slots(uuid) is
  'Cases prêtes d''un calendrier non supprimé pour le compte de la requête (propriétaire ou destinataire, '
  'appareil vérifié) : item_id, reveal_local, is_open (destinataire : private.can_access_item ; propriétaire : '
  'ouverte pour au moins un destinataire) et media_type, renvoyé seulement si is_open (NULL pour une case '
  'fermée, pour tout appelant : ADR 0037, N4). Jamais empreintes, tailles ni révision. Aucune ligne sinon. '
  'SECURITY DEFINER, STABLE ; exposée par public.calendar_item_slots.';

-- -----------------------------------------------------------------------------
-- 2. public.calendar_item_slots (corps inchangé)
-- -----------------------------------------------------------------------------

comment on function public.calendar_item_slots(uuid) is
  'Cases d''un calendrier (RPC, authenticated) : item_id, reveal_local et is_open des items prêts, et media_type '
  'pour une case ouverte seulement (NULL sinon, propriétaire compris), pour son propriétaire ou un de ses '
  'destinataires, calendrier non supprimé, appareil vérifié ; aucune ligne sinon. SECURITY INVOKER sur '
  'private.calendar_item_slots.';

-- -----------------------------------------------------------------------------
-- 3. Commentaire de public.items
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
  'public.calendar_item_slots (identifiant, date, état ; type seulement une fois la case ouverte). Gel : '
  'remplacement et retrait refusés dès que la case est ouverte pour un destinataire actuel, et définitivement '
  'dès la première livraison (trigger apply_rules, ADR 0018).';
