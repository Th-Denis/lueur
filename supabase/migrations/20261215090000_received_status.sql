-- =============================================================================
-- Migration 20261215090000_received_status
--
-- But (ADR 0038, D3, PR 2) : servir en UNE lecture légère l'état des
-- calendriers REÇUS par le compte de la requête, pour la pastille de l'onglet
-- « Reçus » et l'actualisation en arrière-plan. Quand l'app est visible, le
-- client interroge cet état toutes les 60 secondes, au retour dans l'app et
-- juste après l'ouverture de la prochaine case ; il ne recharge la page
-- (router.refresh) que si l'état a changé.
--   1. private.received_status() (SECURITY DEFINER, STABLE) : une ligne
--      (unseen_calendar_ids, open_item_count, ready_item_count,
--      next_reveal_in_seconds) ;
--   2. public.received_status() : enveloppe RPC SECURITY INVOKER (PostgREST
--      n'expose que public), EXECUTE pour authenticated seulement.
--
-- Pourquoi une seule fonction (et non received_unseen_calendars plus une
-- lecture de calendar_item_slots par calendrier) : le client interroge
-- souvent ; une seule requête, bornée et agrégée, coûte un aller-retour et
-- ne transporte que quatre valeurs. Aucune liste d'items, aucune date.
--
-- Pourquoi EXACTEMENT une ligne (agrégats sans GROUP BY) : le client compare
-- deux états successifs ; une ligne toujours présente évite un cas « vide »
-- à interpréter. Hors garde (anon exclu par l'absence d'EXECUTE ; session
-- sans appareil vérifié) : même comportement que received_unseen_calendars,
-- aucune erreur et RIEN de révélé ; la ligne vaut alors ('{}', 0, 0, NULL),
-- indiscernable de celle d'un compte vérifié qui n'a reçu aucun calendrier.
--
-- Périmètre : uniquement les calendriers NON SUPPRIMÉS dont le compte de la
-- requête (auth.uid()) est destinataire, et leurs items PRÊTS dont il n'est
-- pas l'expéditeur (comme received_unseen_calendars et calendar_item_slots).
-- Jamais les calendriers dont il est propriétaire.
--
-- Signification des colonnes :
--   - unseen_calendar_ids : exactement le résultat de
--     private.received_unseen_calendars(), appelée telle quelle (aucune
--     logique dupliquée, comportement inchangé), en tableau trié ; '{}' et
--     non NULL s'il n'y en a aucun ;
--   - open_item_count : items reçus ouverts pour lui, décidés item par item
--     par private.can_access_item (LA règle d'accès, CLAUDE.md « Données » :
--     aucune copie de la règle, même pour un compteur) ;
--   - ready_item_count : items prêts des calendriers reçus, ouverts ou non ;
--   - next_reveal_in_seconds : secondes (arrondi au supérieur, au moins 1)
--     jusqu'à la prochaine ouverture d'un item reçu encore fermé : instant =
--     reveal_local AT TIME ZONE fuseau effectif du destinataire, comparé à
--     now(), heure du serveur ; NULL si aucune ouverture dans l'heure qui
--     vient. Simple INDICE de réveil, jamais une décision d'accès (il ne
--     sert qu'à choisir quand redemander, voir les garanties).
-- Les deux compteurs ne servent qu'à DÉTECTER UN CHANGEMENT (case ouverte,
-- item ajouté, retiré ou remplacé en attente, calendrier reçu ou retiré).
--
-- GARANTIES (minimisation, specs 7 bis ; ADR 0038, D1) :
--   - rien sur un autre compte : ni ses vues (item_views n'est lue qu'à
--     travers received_unseen_calendars, filtrée sur auth.uid()), ni ses
--     réactions (item_reactions n'est pas lue), ni son fuseau ;
--   - rien pour l'expéditeur : ses propres calendriers sont exclus, et la
--     fonction ne lui dit rien de ce que voient ou ont vu ses destinataires ;
--   - aucune information nouvelle pour le destinataire : il voit déjà, par
--     calendar_item_slots, chaque case prête de ses calendriers reçus, sa
--     date et son état ; les compteurs et le délai s'en déduisent ;
--   - le délai n'est qu'un INDICE pour choisir QUAND redemander : la décision
--     d'ouverture reste private.can_access_item à chaque lecture et à chaque
--     livraison (Edge Function de révélation, CLAUDE.md règle 3). Plafonné à
--     une heure (NULL au-delà) : le client n'a besoin que du prochain réveil
--     proche, la vérification par minute couvre le reste.
--
-- Performance (alpha : ≤ 50 calendriers reçus, ≤ 200 items chacun) : voir le
-- commentaire de private.received_status et docs/DATA_MODEL.md.
--
-- Aucune table, aucun index, aucune valeur d'enum : migration purement
-- additive (deux fonctions).
-- Retour arrière : supabase/rollbacks/20261215090000_received_status.sql.
-- Tests : supabase/tests/050_received_status.test.sql (pgTAP) ; 008 (anon,
-- liste blanche des fonctions internes exécutables par authenticated) mis à
-- jour.
-- ADR : docs/adr/0038-cases-vues-et-pastilles.md (D3).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. private.received_status
-- -----------------------------------------------------------------------------

-- SECURITY DEFINER : appelle private.can_access_item et
-- private.received_unseen_calendars (aucun EXECUTE pour authenticated sur la
-- première) et lit items, calendars, calendar_recipients et profiles au-delà de la
-- RLS, mais seulement pour auth.uid() (CTE viewer) : elle ne dit rien d'un
-- autre compte.
--
-- Garde : même condition que received_unseen_calendars et
-- calendar_item_slots (auth.uid(), appareil vérifié de la session :
-- private.current_session_is_active_device) ; sans elle, CTE viewer vide,
-- aucune ligne de received_items, donc des agrégats vides et une seule ligne
-- ('{}', 0, 0, NULL). Le profil est lu dans la même CTE pour calculer le
-- fuseau effectif une seule fois.
--
-- Pourquoi `i.sender_id <> v.user_id` : en V1 l'expéditeur est le
-- propriétaire et n'est jamais destinataire ; la condition, reprise de
-- received_unseen_calendars, garantit que ses propres items ne comptent
-- jamais, même si cela changeait.
--
-- open_item_count : private.can_access_item appelée pour chaque item reçu
-- qui PEUT être ouvert (préfiltre ci-dessous), jamais une copie de la règle
-- (CLAUDE.md : l'accès à un item passe uniquement par can_access_item).
-- Coût accepté : mesuré en local à environ 176 ms dans le pire cas alpha
-- (50 calendriers reçus de 200 items, 100 passés et 100 futurs, soit 5 050
-- appels : chaque appel d'une fonction SECURITY DEFINER à search_path fixé
-- sauvegarde et restaure des réglages) ; lecture faite en arrière-plan et
-- sous Suspense par le client, une fois par minute au plus.
--
-- Performance (alpha : ≤ 50 calendriers reçus, ≤ 200 items chacun) :
--   - calendriers reçus : calendar_recipients_recipient_id_owner_id_idx
--     (préfixe recipient_id) ; calendrier : sa clé primaire ; items d'un
--     calendrier : items_calendar_id_reveal_local_idx ; profil : sa clé
--     primaire (item_keys n'est lue qu'au travers de can_access_item) ;
--   - open_item_count : PRÉFILTRE `reveal_local <= (now() at time zone 'UTC')
--     + 1 jour` (condition NÉCESSAIRE de l'ouverture, jamais suffisante :
--     aucun décalage IANA n'atteint + 24 h, le plus grand est + 14 h) dans un
--     CASE (ordre d'évaluation garanti) : private.can_access_item n'est
--     appelée que pour les items qui peuvent être ouverts, jamais pour les
--     cases futures (la majorité d'un calendrier de l'Avent en cours) ; la
--     décision reste can_access_item ;
--   - next_reveal_in_seconds : PRÉFILTRE `reveal_local` entre
--     (now() at time zone 'UTC') - 1 jour et (now() at time zone 'UTC') +
--     1 jour + 1 heure (même raisonnement : décalages IANA entre - 12 h et
--     + 14 h), puis instant exact dans le fuseau effectif. Toute case prête
--     compte, que la clé du destinataire existe ou non : filtrer sur sa clé
--     lui apprendrait, avant l'ouverture, si l'expéditeur l'a déjà enveloppée
--     pour lui, ce que calendar_item_slots ne montre pas (relecture de
--     sécurité ADR 0038 PR 2, N1). Au pire, un réveil inutile. Ce calcul n'est PAS une décision
--     d'accès, seulement l'indice du prochain réveil : s'il se trompe, le
--     client redemande trop tôt ou trop tard, et l'ouverture est de toute
--     façon décidée par can_access_item (lecture des cases, livraison).
-- Mesuré en local : voir docs/DATA_MODEL.md.
--
-- Pourquoi le fuseau effectif est évalué à now() (et non à l'instant
-- d'ouverture) : comme can_access_item. Si un changement de fuseau en
-- attente prend effet avant l'ouverture, l'indice est approximatif ; ce n'est
-- qu'un indice (la vérification par minute rattrape), jamais une décision.
create function private.received_status()
returns table (
  unseen_calendar_ids uuid[],
  open_item_count integer,
  ready_item_count integer,
  next_reveal_in_seconds integer
)
language sql
stable
security definer
set search_path = ''
as $$
  with viewer as (
    select p.user_id,
           private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at) as timezone
    from public.profiles as p
    where p.user_id = (select auth.uid())
      and (select private.current_session_is_active_device())
  ),
  received_items as (
    select i.id,
           v.user_id,
           i.reveal_local,
           (i.reveal_local at time zone v.timezone) as reveal_at
    from viewer as v
    join public.calendar_recipients as r on r.recipient_id = v.user_id
    join public.calendars as c on c.id = r.calendar_id and c.deleted_at is null
    join public.items as i on i.calendar_id = c.id
    where i.status = 'ready'
      and i.sender_id <> v.user_id
  ),
  counts as (
    select count(*)::integer as ready_item_count,
           count(*) filter (
             where case
                     when x.reveal_local <= (now() at time zone 'UTC') + interval '1 day'
                       then private.can_access_item(x.user_id, x.id)
                     else false
                   end
           )::integer as open_item_count
    from received_items as x
  ),
  next_reveal as (
    select min(x.reveal_at) as reveal_at
    from received_items as x
    where x.reveal_local >= (now() at time zone 'UTC') - interval '1 day'
      and x.reveal_local <= (now() at time zone 'UTC') + interval '1 day' + interval '1 hour'
      and x.reveal_at > now()
      and x.reveal_at <= now() + interval '1 hour'
  )
  select coalesce(
           (select array_agg(u.calendar_id order by u.calendar_id) from private.received_unseen_calendars() as u),
           '{}'::uuid[]
         ),
         n.open_item_count,
         n.ready_item_count,
         -- CASE indispensable : greatest() IGNORE les NULL (greatest(1, NULL)
         -- vaut 1), il transformerait « aucune ouverture dans l'heure » en
         -- « ouverture dans 1 s ».
         (select case
                   when r.reveal_at is not null
                     then greatest(1, ceil(extract(epoch from (r.reveal_at - now()))))::integer
                 end
          from next_reveal as r)
  from counts as n;
$$;

comment on function private.received_status() is
  'État des calendriers reçus par le compte de la requête (ADR 0038, D3), en EXACTEMENT une ligne : '
  'unseen_calendar_ids (résultat de private.received_unseen_calendars, trié, ''{}'' si aucun), open_item_count '
  '(items prêts reçus ouverts pour lui, private.can_access_item item par item), ready_item_count (items prêts '
  'des calendriers reçus), next_reveal_in_seconds (secondes, arrondi au supérieur, au moins 1, jusqu''à la '
  'prochaine ouverture d''un item reçu encore fermé dans son fuseau effectif, NULL si aucune dans l''heure). '
  'Calendriers non supprimés dont il est destinataire seulement, expéditeur exclu. Sans appareil vérifié : '
  '(''{}'', 0, 0, NULL), sans erreur. Les compteurs ne servent qu''à détecter un changement ; le délai n''est '
  'qu''un indice pour choisir quand redemander, jamais une décision d''accès : l''ouverture reste décidée par '
  'private.can_access_item. Ne dit rien d''un autre compte (ni vues, ni réactions, ni fuseau). SECURITY '
  'DEFINER, STABLE ; exposée par public.received_status.';

revoke all on function private.received_status() from public, anon;
grant execute on function private.received_status() to authenticated;

-- -----------------------------------------------------------------------------
-- 2. public.received_status (enveloppe RPC)
-- -----------------------------------------------------------------------------

-- Enveloppe SECURITY INVOKER : la fonction privilégiée reste dans private
-- (comme received_unseen_calendars et calendar_item_slots). PostgREST renvoie
-- un tableau d'un objet : [{ unseen_calendar_ids, open_item_count,
-- ready_item_count, next_reveal_in_seconds }].
create function public.received_status()
returns table (
  unseen_calendar_ids uuid[],
  open_item_count integer,
  ready_item_count integer,
  next_reveal_in_seconds integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.unseen_calendar_ids, s.open_item_count, s.ready_item_count, s.next_reveal_in_seconds
  from private.received_status() as s;
$$;

comment on function public.received_status() is
  'État léger des calendriers reçus par le compte de la requête (RPC, authenticated ; ADR 0038, D3) pour la '
  'pastille de l''onglet « Reçus » et l''actualisation en arrière-plan : une seule ligne (unseen_calendar_ids, '
  'open_item_count, ready_item_count, next_reveal_in_seconds), appareil vérifié exigé (sinon ''{}'', 0, 0, '
  'NULL). next_reveal_in_seconds n''est qu''un indice de réveil : l''ouverture reste décidée par '
  'private.can_access_item. SECURITY INVOKER sur private.received_status.';

revoke all on function public.received_status() from public, anon;
grant execute on function public.received_status() to authenticated;
