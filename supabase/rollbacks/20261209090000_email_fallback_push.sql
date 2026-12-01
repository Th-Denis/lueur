-- =============================================================================
-- Retour arrière de la migration 20261209090000_email_fallback_push
--
-- Annule exactement ce que fait la migration. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261208090000).
--
-- Rétablit, à l'identique (corps et commentaires de la migration
-- 20261203090000) :
--   - le commentaire de l'index push_subscriptions_user_id_idx ;
--   - public.claim_due_notifications, sans la condition « aucun abonnement »
--     du canal email, et son commentaire.
-- Les droits ne changent pas (CREATE OR REPLACE : EXECUTE pour service_role
-- seulement).
--
-- Après ce retour arrière, un compte abonné au web push reçoit de nouveau
-- aussi l'email du jour de révélation (s'il a gardé l'option et confirmé son
-- adresse). Aucune donnée n'est touchée : les réservations déjà posées
-- (private.notification_claims) restent valables.
-- =============================================================================

comment on index private.push_subscriptions_user_id_idx is
  'Abonnements d''un compte : cascade, plafond de 10, réservation push et adresses à notifier.';

create or replace function public.claim_due_notifications(
  p_channel public.notification_channel,
  p_limit integer
)
returns table (recipient_id uuid, email text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_utc_now timestamp;
begin
  if p_channel is null or p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Second appel simultané sur ce canal : rien (sans attendre).
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.claim_due_notifications:' || p_channel::text, 0)
  ) then
    return;
  end if;

  -- Purge des réservations de plus de 7 jours (index created_at).
  delete from private.notification_claims as n
  where n.created_at < now() - interval '7 days';

  v_utc_now := now() at time zone 'UTC';

  return query
  with candidates as (
    select distinct r.recipient_id as candidate_id, d.local_date
    from public.items as i
    join public.calendars as c on c.id = i.calendar_id
    join public.calendar_recipients as r on r.calendar_id = i.calendar_id
    join public.profiles as p on p.user_id = r.recipient_id
    cross join lateral (
      select (now() at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))::date
        as local_date
    ) as d
    where i.status = 'ready'
      -- Fenêtre de l'index items_reveal_local_ready_idx (voir 20261202090000).
      and i.reveal_local >= pg_catalog.date_trunc('day', v_utc_now) - interval '2 days'
      and i.reveal_local < v_utc_now + interval '1 day'
      and c.deleted_at is null
      -- Case du jour local du destinataire.
      and i.reveal_local >= d.local_date
      and i.reveal_local < d.local_date + 1
      and (p_channel <> 'email' or p.notify_by_email)
      -- Déjà ouverte pour lui : LA règle d'accès (clé, destinataire actuel,
      -- item prêt, calendrier actif, instant atteint dans son fuseau effectif).
      and private.can_access_item(r.recipient_id, i.id)
  ),
  eligible as materialized (
    select x.candidate_id, x.local_date, u.email
    from candidates as x
    join auth.users as u on u.id = x.candidate_id
    where u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and (p_channel <> 'email' or (u.email is not null and u.email_confirmed_at is not null))
      -- 7b-2 : push exige au moins un abonnement.
      and (p_channel <> 'push' or exists (
        select 1 from private.push_subscriptions as s
        where s.user_id = x.candidate_id
      ))
      and not exists (
        select 1 from private.notification_claims as n
        where n.recipient_id = x.candidate_id
          and n.local_date = x.local_date
          and n.channel = p_channel
      )
    order by x.candidate_id
    limit p_limit
  ),
  claimed as (
    insert into private.notification_claims as n (recipient_id, local_date, channel)
    select e.candidate_id, e.local_date, p_channel
    from eligible as e
    on conflict on constraint notification_claims_pkey do nothing
    returning n.recipient_id as claimed_id
  )
  select e.candidate_id,
         case when p_channel = 'email' then e.email::text end
  from claimed as k
  join eligible as e on e.candidate_id = k.claimed_id
  order by e.candidate_id;
end;
$$;

comment on function public.claim_due_notifications(public.notification_channel, integer) is
  'Réserve et renvoie les comptes à notifier maintenant sur p_channel (route interne de planification, '
  'service_role seulement, RPC PostgREST ; ADR 0020, D2, et 0021, D4) : destinataires actuels d''un calendrier '
  'non supprimé ayant au moins un item prêt, avec leur clé, déjà ouvert selon private.can_access_item (heure du '
  'serveur) et dont la date de révélation est AUJOURD''HUI dans leur fuseau effectif ; compte non supprimé ni '
  'banni ; pour email, notify_by_email vrai et adresse confirmée ; pour push, au moins un abonnement '
  '(private.push_subscriptions ; adresses par public.push_endpoints_for) ; aucune réservation ce jour local sur '
  'ce canal. Insère les réservations (private.notification_claims) dans la même transaction et renvoie '
  '(recipient_id, email ; email NULL pour push), au plus p_limit lignes par recipient_id croissant. Un appel '
  'simultané sur le même canal ne renvoie rien (verrou consultatif de transaction). Efface au passage les '
  'réservations de plus de 7 jours. 22023 pour un argument NULL ou p_limit hors de 1 à 500.';
