-- =============================================================================
-- Retour arrière de la migration 20261203090000_push_subscriptions
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261202090000).
--
-- À n'exécuter qu'avec une route web qui n'appelle plus
-- public.register_push_subscription, public.remove_push_subscription,
-- public.forget_push_endpoint ni public.push_endpoints_for.
--
-- Garde : REFUSE de s'exécuter s'il reste un abonnement dans
-- private.push_subscriptions. Les effacer en silence couperait les
-- notifications de comptes qui les ont demandées, sans que leur navigateur le
-- sache (il se croit toujours abonné) ; vider la table est un acte délibéré, à
-- faire explicitement avant ce script.
-- Les réservations du canal push (private.notification_claims) restent : elles
-- appartiennent à la migration 20261202090000 et s'effacent d'elles-mêmes
-- après 7 jours.
-- Aucune valeur d'enum n'a été ajoutée (compteur notification_settings
-- réutilisé) : rien à reconstruire.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from private.push_subscriptions) then
    raise exception 'retour arrière impossible : private.push_subscriptions contient des abonnements'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 8. Commentaires de la migration 20261202090000.
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web), réglages des notifications '
  '(notification_settings, par IP, compté par l''action serveur).';

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts, '
  'des calendriers et des items, et par public.set_notification_preferences (aucun EXECUTE).';

-- 7. public.claim_due_notifications, version de la migration 20261202090000
-- (corps et commentaire identiques ; `create or replace` garde l'OID et les
-- droits), avant la suppression de la table que la version 7b-2 lit.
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
      -- Fenêtre de l'index items_reveal_local_ready_idx (voir plus haut).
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
  'service_role seulement, RPC PostgREST ; ADR 0020, D2) : destinataires actuels d''un calendrier non supprimé '
  'ayant au moins un item prêt, avec leur clé, déjà ouvert selon private.can_access_item (heure du serveur) et '
  'dont la date de révélation est AUJOURD''HUI dans leur fuseau effectif ; compte non supprimé ni banni ; pour '
  'email, notify_by_email vrai et adresse confirmée ; aucune réservation ce jour local sur ce canal. Insère les '
  'réservations (private.notification_claims) dans la même transaction et renvoie (recipient_id, email ; email '
  'NULL pour push), au plus p_limit lignes par recipient_id croissant. Un appel simultané sur le même canal ne '
  'renvoie rien (verrou consultatif de transaction). Efface au passage les réservations de plus de 7 jours. '
  '22023 pour un argument NULL ou p_limit hors de 1 à 500.';

-- 6 à 3. Fonctions.
drop function public.push_endpoints_for(uuid[]) restrict;
drop function public.forget_push_endpoint(text) restrict;
drop function public.remove_push_subscription(uuid, uuid, text) restrict;
drop function public.register_push_subscription(uuid, uuid, text) restrict;

-- 2. Abonnements (vides : garde 0) ; l'index part avec la table.
drop table private.push_subscriptions restrict;

-- 1. Domaine de l'adresse.
drop domain private.push_endpoint restrict;
