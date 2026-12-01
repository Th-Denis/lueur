-- =============================================================================
-- Migration 20261209090000_email_fallback_push
--
-- But (ADR 0030) : l'email du jour de révélation (« une case s'est ouverte »)
-- devient un SECOURS. Il ne part plus pour un compte qui a au moins un
-- abonnement web push (private.push_subscriptions) ; il reste réservé aux
-- comptes sans aucun appareil abonné. Les emails transactionnels
-- (invitations, sécurité, authentification) ne changent pas : ils ne passent
-- pas par cette fonction.
--   1. public.claim_due_notifications : même signature, même type de retour,
--      même corps que la migration 20261203090000 (section 7), à UNE
--      condition près, dans `eligible` : pour le canal email, aucun
--      abonnement pour ce compte ;
--   2. commentaires de la fonction et de l'index
--      push_subscriptions_user_id_idx, qui sert désormais aussi le canal
--      email.
--
-- Pourquoi : un compte abonné reçoit déjà la notification sur son appareil ;
-- lui envoyer en plus un email le même jour double l'information et habitue
-- à ignorer l'un des deux. L'email garde son rôle pour qui n'a installé
-- l'application nulle part (ou a refusé les notifications).
--
-- Pourquoi « au moins un abonnement », sans regarder s'il fonctionne : la
-- base ne sait pas si un appareil reçoit vraiment ; elle sait seulement qu'il
-- est enregistré. Un abonnement MORT est supprimé par le planificateur quand
-- le service de push répond 404 ou 410 (public.forget_push_endpoint). Le
-- planificateur (route /api/internal/notifications/dispatch) traite l'email
-- AVANT le push à chaque passage ; la réservation étant par compte, par jour
-- local ET par canal, un compte dont le dernier abonnement vient d'être
-- oublié redevient éligible à l'email au passage SUIVANT (environ 10 minutes
-- plus tard), le même jour local. Une simple panne passagère du service de
-- push (autre que 404/410) garde l'abonnement : pas d'email ce jour-là.
--
-- Réservation inchangée : une par compte, par jour local et par canal
-- (private.notification_claims). Un compte qui s'abonne APRÈS avoir reçu
-- l'email du jour reçoit aussi le push (réservation push distincte) : cas
-- rare, sans conséquence de sécurité.
--
-- Option email (profiles.notify_by_email) : inchangée, elle reste une
-- condition du canal email ; elle n'a aucun effet sur le push (ADR 0021, D4).
--
-- Plan d'exécution : la nouvelle condition est un `not exists` sur
-- private.push_subscriptions (user_id = candidat), servi par l'index
-- push_subscriptions_user_id_idx (au plus 10 lignes par compte), symétrique
-- de la condition push existante. Aucun nouvel index.
--
-- Droits : CREATE OR REPLACE conserve l'OID et les droits (EXECUTE pour
-- service_role seulement) ; database.types.ts ne change pas.
--
-- Retour arrière : supabase/rollbacks/20261209090000_email_fallback_push.sql
-- (définition et commentaires de la migration 20261203090000).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Index existant : commentaire mis à jour (il sert aussi le canal email)
-- -----------------------------------------------------------------------------

comment on index private.push_subscriptions_user_id_idx is
  'Abonnements d''un compte : cascade, plafond de 10, réservation push, exclusion de l''email de secours '
  '(ADR 0030) et adresses à notifier.';

-- -----------------------------------------------------------------------------
-- 2. public.claim_due_notifications : email en secours (ADR 0030)
-- -----------------------------------------------------------------------------

-- Corps identique à la migration 20261203090000 (voir ses commentaires et
-- ceux de 20261202090000), sauf la condition « ADR 0030 » dans `eligible`.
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
      -- ADR 0030 : l'email n'est qu'un secours, réservé aux comptes sans
      -- aucun abonnement web push (même index push_subscriptions_user_id_idx).
      and (p_channel <> 'email' or not exists (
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
  'service_role seulement, RPC PostgREST ; ADR 0020, D2, 0021, D4, et 0030) : destinataires actuels d''un '
  'calendrier non supprimé ayant au moins un item prêt, avec leur clé, déjà ouvert selon private.can_access_item '
  '(heure du serveur) et dont la date de révélation est AUJOURD''HUI dans leur fuseau effectif ; compte non '
  'supprimé ni banni ; pour email (canal de secours), notify_by_email vrai, adresse confirmée et AUCUN abonnement '
  'web push ; pour push, au moins un abonnement (private.push_subscriptions ; adresses par '
  'public.push_endpoints_for) ; un compte est donc notifié par push s''il a un abonnement, sinon par email ; '
  'aucune réservation ce jour local sur '
  'ce canal. Insère les réservations (private.notification_claims) dans la même transaction et renvoie '
  '(recipient_id, email ; email NULL pour push), au plus p_limit lignes par recipient_id croissant. Un appel '
  'simultané sur le même canal ne renvoie rien (verrou consultatif de transaction). Efface au passage les '
  'réservations de plus de 7 jours. 22023 pour un argument NULL ou p_limit hors de 1 à 500.';
