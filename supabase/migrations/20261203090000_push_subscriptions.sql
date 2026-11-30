-- =============================================================================
-- Migration 20261203090000_push_subscriptions
--
-- But (étape 7b-2, ADR 0021, D2 à D4) : ABONNEMENTS WEB PUSH, sans contenu,
-- et canal push de la réservation des notifications du jour de révélation.
--   1. domaine private.push_endpoint : adresse d'abonnement bornée (2048),
--      ASCII visible seulement, en https sur un service de push connu (liste
--      fermée de l'ADR 0021, D3), ou sur le faux service local des e2e
--      (http://127.0.0.1) ;
--   2. table private.push_subscriptions : compte, adresse, dates, rien
--      d'autre (ni p256dh, ni auth : aucun contenu à chiffrer, ADR 0021, D2) ;
--      au plus 10 par compte ; aucun droit pour les rôles de l'API ;
--   3. public.register_push_subscription (service_role) : enregistrement
--      depuis une session liée à un appareil vérifié ; idempotent ; transfert
--      d'une adresse déjà connue d'un autre compte ; au-delà de 10, l'abonnement
--      le moins récemment utilisé du compte est remplacé ;
--   4. public.remove_push_subscription (service_role) : « Désactiver sur cet
--      appareil », pour le seul compte appelant ;
--   5. public.forget_push_endpoint (service_role) : abonnement expiré (le
--      service de push a répondu 404 ou 410) ;
--   6. public.push_endpoints_for (service_role) : adresses des comptes que la
--      route vient de réserver, avec mise à jour de last_used_at ;
--   7. public.claim_due_notifications remplacée (signature et type de retour
--      inchangés) : le canal push exige au moins un abonnement.
--
-- Limites : l'enregistrement et la suppression d'un abonnement sont comptés
-- par l'action serveur sur l'opération notification_settings, par IP
-- (migration 20261202090000 : 50 par 24 h, 1 h doublé, plafond 24 h), déjà
-- dans la liste fermée des enveloppes. Même domaine (réglages des
-- notifications), même risque (martèlement de l'API) : aucune valeur d'enum
-- nouvelle, donc aucune reconstruction de type au retour arrière.
--
-- Pourquoi les abonnements sont en base et lus par des fonctions (et non par
-- la route avec un accès direct) : comme private.notification_claims, la
-- table n'a aucun lecteur client ; hors de public, PostgREST ne la décrit même
-- pas, et une erreur de GRANT future ne l'ouvrirait pas.
--
-- Retour arrière : supabase/rollbacks/20261203090000_push_subscriptions.sql
-- (refusé s'il reste un abonnement : les effacer en silence couperait les
-- notifications de comptes qui les ont demandées, sans que le navigateur le
-- sache).
-- Tests : supabase/tests/038_push_subscriptions.test.sql (pgTAP), et le canal
-- push de 037 (exige désormais un abonnement).
-- ADR : docs/adr/0021-notifications-web-push.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Adresse d'abonnement : private.push_endpoint
-- -----------------------------------------------------------------------------

-- Pourquoi un domaine (et non deux CHECK sur la colonne) : une seule définition
-- pour la colonne et pour la validation de l'argument de
-- public.register_push_subscription (cast dans un bloc d'exception, 22023
-- neutre, comme public.pseudo et les domaines du format v1).
-- Pourquoi dans private : seule la table private.push_subscriptions et les
-- fonctions de cette migration l'utilisent ; les arguments publics sont en
-- text.
--
-- Longueur : 2048 caractères au plus (les adresses réelles font de 150 à
-- 500 caractères ; MAX_PUSH_ENDPOINT_LENGTH de @lueur/core, même borne).
--
-- Forme, en défense en profondeur de la liste fermée du serveur web (ADR 0021,
-- D3, isKnownPushServiceUrl de @lueur/core), vérifiée à l'enregistrement ET à
-- l'envoi par le serveur. La base accepte exactement :
--   - https://fcm.googleapis.com, https://updates.push.services.mozilla.com,
--     https://<sous-domaine>.push.apple.com (dont web.push.apple.com) et
--     https://<sous-domaine>.notify.windows.com ; étiquettes en minuscules
--     ASCII (lettres, chiffres, tirets intérieurs), sans port ni identifiants ;
--   - http://127.0.0.1, port facultatif : le faux service de push des e2e
--     (ADR 0021, D3). Pourquoi la base l'accepte même en production : elle ne
--     sait pas dans quel environnement elle tourne ; c'est le serveur web qui
--     le refuse hors e2e (et à l'envoi). La base ferme tout le reste : un hôte
--     arbitraire, une adresse interne autre que 127.0.0.1 (169.254.169.254,
--     10.0.0.0/8…), un nom de machine, un autre schéma ;
--   - puis un chemin facultatif commençant par « / », en ASCII visible
--     (0x21 à 0x7E) : ni espace, ni caractère de contrôle, ni caractère non
--     ASCII (donc ni caractère invisible ni bidi).
-- Pourquoi la forme suffit à fermer les contournements classiques :
-- l'expression est ancrée (^…$) et l'hôte est suivi soit de la fin, soit de
-- « / » (ou de « :port » pour le bouclage seulement) : « https://fcm.googleapis.com@evil.test/ »
-- (identifiants), « https://fcm.googleapis.com.evil.test/ » (suffixe) et
-- « https://evil.test/fcm.googleapis.com » (chemin) sont refusés.
-- Pourquoi ce n'est qu'une défense en profondeur : une expression régulière ne
-- remplace pas l'analyse de l'URL par le serveur, ni le refus des
-- redirections au moment de l'envoi.
-- Ajouter un service de push exige une migration (le domaine) et une
-- modification de @lueur/core (la liste) : les deux listes doivent rester
-- identiques, la base au moins aussi permissive que le serveur.
create domain private.push_endpoint as text
  constraint push_endpoint_length_check check (char_length(value) <= 2048)
  constraint push_endpoint_format_check check (
    value ~ '^(https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+(push\.apple\.com|notify\.windows\.com))|http://127\.0\.0\.1(:[0-9]{1,5})?)(/[!-~]*)?$'
  );

comment on domain private.push_endpoint is
  'Adresse d''un abonnement web push (ADR 0021, D3) : 2048 caractères au plus ; https sur un service de push '
  'connu (fcm.googleapis.com, updates.push.services.mozilla.com, sous-domaines de push.apple.com et de '
  'notify.windows.com ; minuscules, sans port ni identifiants) ou http://127.0.0.1 (faux service des e2e, refusé '
  'par le serveur web hors e2e) ; chemin facultatif en ASCII visible (ni espace, ni caractère de contrôle, ni '
  'caractère non ASCII). Défense en profondeur de la liste fermée du serveur (isKnownPushServiceUrl).';
comment on constraint push_endpoint_length_check on domain private.push_endpoint is
  'Adresse de 2048 caractères au plus (MAX_PUSH_ENDPOINT_LENGTH de @lueur/core).';
comment on constraint push_endpoint_format_check on domain private.push_endpoint is
  'https sur un service de push connu, ou http://127.0.0.1 (e2e) ; chemin facultatif en ASCII visible.';

-- -----------------------------------------------------------------------------
-- 2. Abonnements : private.push_subscriptions
-- -----------------------------------------------------------------------------

-- Une ligne = « ce navigateur (son adresse de push) notifie ce compte ».
-- Pourquoi endpoint unique GLOBALEMENT (et non par compte) : une adresse
-- identifie un abonnement d'un navigateur ; elle ne doit notifier qu'UN compte,
-- le dernier qui l'a enregistrée (navigateur partagé qui change de compte :
-- voir public.register_push_subscription).
-- Minimisation (ADR 0021, D2 et D3) : ni p256dh, ni auth (aucun contenu), ni
-- appareil, ni agent utilisateur ; l'adresse est un secret porteur (elle
-- permet d'envoyer des push au navigateur) : jamais renvoyée au client,
-- jamais journalisée.
-- Pourquoi pas d'updated_at : la seule colonne modifiée en place est
-- last_used_at, qui EST la date de cette modification ; un updated_at en serait
-- la copie exacte (redondance). Le transfert à un autre compte remet
-- created_at à la date du transfert (c'est l'enregistrement pour ce compte) et
-- last_used_at à NULL.
-- Clé étrangère vers public.profiles (comme private.notification_claims) : la
-- suppression du compte (auth.users → profiles en cascade) efface ses
-- abonnements.
create table private.push_subscriptions (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  endpoint private.push_endpoint not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  constraint push_subscriptions_pkey primary key (id),
  constraint push_subscriptions_user_id_fkey foreign key (user_id)
    references public.profiles (user_id) on delete cascade,
  constraint push_subscriptions_endpoint_key unique (endpoint),
  -- Un envoi n'est jamais antérieur à l'enregistrement pour ce compte.
  constraint push_subscriptions_last_used_at_check check (last_used_at is null or last_used_at >= created_at)
);

comment on table private.push_subscriptions is
  'Abonnements web push (étape 7b-2, ADR 0021, D3) : une adresse de service de push par navigateur, rattachée à '
  'un seul compte (le dernier qui l''a enregistrée), au plus 10 par compte. Ni clés p256dh/auth (push sans '
  'contenu, D2), ni appareil. Écrite et lue par public.register_push_subscription, remove_push_subscription, '
  'forget_push_endpoint, push_endpoints_for et claim_due_notifications seulement. Jamais exposée : aucun droit '
  'pour anon, authenticated ni service_role.';
comment on column private.push_subscriptions.id is
  'Identifiant de l''abonnement (UUID v7).';
comment on column private.push_subscriptions.user_id is
  'Compte notifié par cette adresse (public.profiles.user_id), ON DELETE CASCADE.';
comment on column private.push_subscriptions.endpoint is
  'Adresse de l''abonnement fournie par le navigateur (private.push_endpoint), unique : secret porteur, jamais '
  'renvoyé au client ni journalisé.';
comment on column private.push_subscriptions.created_at is
  'Date d''enregistrement pour ce compte (UTC) ; remise à la date du transfert si l''adresse change de compte.';
comment on column private.push_subscriptions.last_used_at is
  'Date du dernier envoi demandé à cette adresse (UTC, public.push_endpoints_for), NULL si aucun ; sert, avec '
  'created_at, à choisir l''abonnement remplacé au-delà de 10.';
comment on constraint push_subscriptions_pkey on private.push_subscriptions is
  'Clé primaire (UUID v7).';
comment on constraint push_subscriptions_user_id_fkey on private.push_subscriptions is
  'Compte de l''abonnement ; la suppression du compte efface ses abonnements.';
comment on constraint push_subscriptions_endpoint_key on private.push_subscriptions is
  'Une adresse ne notifie qu''un compte (transfert au dernier compte qui l''enregistre).';
comment on constraint push_subscriptions_last_used_at_check on private.push_subscriptions is
  'Dernier envoi postérieur ou égal à l''enregistrement pour ce compte.';

-- Requêtes servies par l'index unique push_subscriptions_endpoint_key :
-- recherche par adresse de register_push_subscription (`on conflict`),
-- remove_push_subscription et forget_push_endpoint.
-- Index ci-dessous, (user_id) : clé étrangère (cascade à la suppression du
-- compte), comptage et choix du remplacé de register_push_subscription
-- (`where user_id = $1`, 10 lignes au plus), `exists (... where user_id = x)`
-- de claim_due_notifications (canal push) et `where user_id = any($1)` de
-- push_endpoints_for.
create index push_subscriptions_user_id_idx on private.push_subscriptions (user_id);

comment on index private.push_subscriptions_user_id_idx is
  'Abonnements d''un compte : cascade, plafond de 10, réservation push et adresses à notifier.';

alter table private.push_subscriptions enable row level security;
revoke all on table private.push_subscriptions from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Enregistrement : public.register_push_subscription (ADR 0021, D3 et D4)
-- -----------------------------------------------------------------------------

-- Appelée par l'action serveur « Activer sur cet appareil » (Zod et liste
-- fermée des hôtes, session, MFA, compteur notification_settings par IP) avec
-- le client service_role. p_user_id et p_session_id viennent du JWT vérifié.
-- Contrôles : paramètres (22023, adresse hors private.push_endpoint
-- comprise), puis session liée à un appareil actif et vérifié du compte
-- (private.session_has_verified_device, 42501), comme
-- public.set_notification_preferences.
--
-- Cas :
--   - adresse déjà à ce compte : rien (ni created_at ni last_used_at ne
--     bougent ; aucun remplacement) : un navigateur qui se réabonne au
--     chargement de la page ne fait aucune écriture ;
--   - adresse à un AUTRE compte : TRANSFERT à ce compte (created_at remis,
--     last_used_at à NULL). Pourquoi c'est le choix le plus sûr : un même
--     navigateur ne produit qu'une adresse ; s'il change de compte, garder
--     l'ancien rattachement ferait notifier sur ce navigateur l'ancien compte,
--     dont la nouvelle personne verrait les notifications (fuite de
--     l'existence d'une activité), et refuser (23505) laisserait la nouvelle
--     personne sans notification sur son propre navigateur. Le transfert
--     suppose de connaître l'adresse, un secret que seul le navigateur
--     détient : un tiers qui la volerait ne pourrait que faire envoyer au
--     navigateur volé des notifications vides de SON compte. Aucun événement de
--     journal : rien n'y est sensible, et le compte précédent n'apprend rien ;
--   - adresse nouvelle et déjà 10 abonnements : l'abonnement le MOINS
--     RÉCEMMENT UTILISÉ du compte (coalesce(last_used_at, created_at), puis
--     created_at, puis id) est supprimé avant l'ajout. Pourquoi remplacer
--     plutôt que refuser (23514) : il n'existe aucun écran listant les
--     abonnements des autres appareils (ADR 0021, D4 : « sur cet appareil »
--     seulement) ; un refus serait une impasse pour qui a changé de
--     navigateur plus de 10 fois, alors que les abonnements les plus anciens
--     sont presque toujours morts (navigateur effacé, sans réponse 410 faute
--     d'envoi). Le plafond borne quand même les envois par compte et la taille
--     de la table.
--
-- Concurrence : verrou consultatif de transaction par compte (bloquant), pris
-- avant le comptage : deux enregistrements simultanés du même compte ne
-- dépassent pas 10. Seul l'enregistrement par ce compte ajoute des lignes à ce
-- compte (un transfert vers un autre compte, une suppression ou un oubli ne
-- font qu'en retirer) : le verrou du seul compte appelant suffit. Clé :
-- hashtextextended('lueur.push_subscriptions:' || compte), dans l'espace des
-- verrous à une clé (une collision ne ferait qu'attendre). Puis le profil
-- FOR KEY SHARE (comme private.lock_contact_pair) : une suppression de compte
-- concurrente attend, au lieu de faire échouer l'insertion en 23503.
-- L'insertion est un `on conflict` sur l'adresse : deux comptes qui
-- enregistrent la même adresse au même instant aboutissent au transfert au
-- second, sans erreur.
--
-- SECURITY DEFINER : écrit private.push_subscriptions (aucun droit pour
-- service_role). VOLATILE.
create function public.register_push_subscription(
  p_user_id uuid,
  p_session_id uuid,
  p_endpoint text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_endpoint private.push_endpoint;
  v_owner_id uuid;
  v_count integer;
begin
  if p_user_id is null or p_session_id is null or p_endpoint is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Adresse hors du domaine : 22023 neutre (le détail de la contrainte n'est
  -- pas renvoyé).
  begin
    v_endpoint := p_endpoint;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.push_subscriptions:' || p_user_id::text, 0)
  );
  perform 1 from public.profiles as p where p.user_id = p_user_id for key share;

  select s.user_id
  into v_owner_id
  from private.push_subscriptions as s
  where s.endpoint = v_endpoint;

  -- Déjà à ce compte : idempotent, rien n'est écrit.
  if v_owner_id = p_user_id then
    return;
  end if;

  -- Plafond : au plus 10 par compte, le moins récemment utilisé est remplacé.
  select count(*)
  into v_count
  from private.push_subscriptions as s
  where s.user_id = p_user_id;

  if v_count >= 10 then
    delete from private.push_subscriptions as s
    where s.id in (
      select o.id
      from private.push_subscriptions as o
      where o.user_id = p_user_id
      order by coalesce(o.last_used_at, o.created_at), o.created_at, o.id
      limit v_count - 9
    );
  end if;

  -- Nouvelle adresse, ou transfert depuis un autre compte.
  insert into private.push_subscriptions as s (user_id, endpoint)
  values (p_user_id, v_endpoint)
  on conflict on constraint push_subscriptions_endpoint_key do update
    set user_id = excluded.user_id,
        created_at = excluded.created_at,
        last_used_at = null
    where s.user_id is distinct from excluded.user_id;
end;
$$;

comment on function public.register_push_subscription(uuid, uuid, text) is
  'Enregistre l''adresse web push p_endpoint pour le compte p_user_id (action serveur « Activer sur cet '
  'appareil », service_role seulement, RPC PostgREST ; ADR 0021, D3 et D4), depuis la session p_session_id '
  '(appareil actif et vérifié exigé : 42501). Idempotente pour une adresse déjà à ce compte (aucune écriture) ; '
  'une adresse d''un autre compte lui est transférée ; au-delà de 10 abonnements, le moins récemment utilisé du '
  'compte est remplacé. 22023 pour un argument NULL ou une adresse hors de private.push_endpoint. Sans compteur '
  'par compte ni journal ; le compteur notification_settings par IP est tenu par l''action serveur.';

revoke all on function public.register_push_subscription(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.register_push_subscription(uuid, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 4. Suppression par le compte : public.remove_push_subscription (ADR 0021, D4)
-- -----------------------------------------------------------------------------

-- Appelée par l'action serveur « Désactiver sur cet appareil » (après le
-- désabonnement du navigateur, qui suffit déjà à rendre l'adresse morte).
-- Même contrôle que l'enregistrement (appareil vérifié, 42501) : la
-- suppression ne touche que les lignes du compte appelant (une adresse d'un
-- autre compte reste en place), et ne fait rien, sans erreur, si l'adresse
-- n'est pas (ou plus) à ce compte : la réponse ne dit pas si l'adresse existe
-- ailleurs. Pourquoi pas de validation de forme : une adresse invalide ne peut
-- être dans la table, elle ne supprime simplement rien.
-- SECURITY DEFINER : écrit private.push_subscriptions. VOLATILE.
create function public.remove_push_subscription(
  p_user_id uuid,
  p_session_id uuid,
  p_endpoint text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_session_id is null or p_endpoint is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  delete from private.push_subscriptions as s
  where s.endpoint = p_endpoint
    and s.user_id = p_user_id;
end;
$$;

comment on function public.remove_push_subscription(uuid, uuid, text) is
  'Supprime l''abonnement web push d''adresse p_endpoint du compte p_user_id (action serveur « Désactiver sur '
  'cet appareil », service_role seulement, RPC PostgREST ; ADR 0021, D4), depuis la session p_session_id '
  '(appareil actif et vérifié exigé : 42501). Ne touche jamais l''abonnement d''un autre compte ; sans erreur si '
  'l''adresse n''est pas à ce compte. 22023 pour un argument NULL.';

revoke all on function public.remove_push_subscription(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.remove_push_subscription(uuid, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Abonnement expiré : public.forget_push_endpoint (ADR 0021, D3)
-- -----------------------------------------------------------------------------

-- Appelée par la route de planification quand le service de push répond 404
-- ou 410 pour cette adresse : l'abonnement n'existe plus chez le service
-- (navigateur désabonné, données effacées) ; quel que soit le compte, il ne
-- sert plus à rien. Sans erreur si l'adresse est inconnue (déjà oubliée par
-- un envoi concurrent). Pas de session : c'est la route interne, sans
-- utilisateur ; l'adresse, secret porteur, ne vient que de
-- public.push_endpoints_for.
-- SECURITY DEFINER : écrit private.push_subscriptions. VOLATILE.
create function public.forget_push_endpoint(p_endpoint text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_endpoint is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  delete from private.push_subscriptions as s
  where s.endpoint = p_endpoint;
end;
$$;

comment on function public.forget_push_endpoint(text) is
  'Supprime l''abonnement web push d''adresse p_endpoint, quel que soit son compte (route de planification, '
  'service_role seulement, RPC PostgREST ; ADR 0021, D3), quand le service de push a répondu 404 ou 410. Sans '
  'erreur si l''adresse est inconnue. 22023 pour un argument NULL.';

revoke all on function public.forget_push_endpoint(text) from public, anon, authenticated;
grant execute on function public.forget_push_endpoint(text) to service_role;

-- -----------------------------------------------------------------------------
-- 6. Adresses à notifier : public.push_endpoints_for (ADR 0021, D3)
-- -----------------------------------------------------------------------------

-- Appelée par la route de planification juste après
-- claim_due_notifications('push', n), avec les comptes réservés : renvoie
-- toutes leurs adresses (une notification par navigateur abonné) et pose
-- last_used_at = now() sur chacune (dernier envoi demandé, pour le choix du
-- remplacé au-delà de 10).
-- Pourquoi une fonction à part plutôt que les adresses dans
-- claim_due_notifications : son type de retour (recipient_id, email) est celui
-- de 7b-1, partagé par les deux canaux ; un compte a jusqu'à 10 adresses, ce
-- qui changerait la granularité des lignes renvoyées.
-- Borne : 500 comptes au plus (comme p_limit de claim_due_notifications),
-- 22023 sinon ; éléments NULL ignorés. Un compte sans abonnement (supprimé
-- entre la réservation et cet appel) ne renvoie rien : sa notification est
-- perdue, conformément au « au plus une fois » (ADR 0020, D2).
-- Ordre : par user_id puis endpoint.
-- SECURITY DEFINER : lit et écrit private.push_subscriptions. VOLATILE.
create function public.push_endpoints_for(p_user_ids uuid[])
returns table (user_id uuid, endpoint text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_user_ids is null or coalesce(pg_catalog.cardinality(p_user_ids), 0) > 500 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return query
  with used as (
    update private.push_subscriptions as s
    set last_used_at = now()
    where s.user_id = any (p_user_ids)
    returning s.user_id as used_user_id, s.endpoint::text as used_endpoint
  )
  select u.used_user_id, u.used_endpoint
  from used as u
  order by u.used_user_id, u.used_endpoint;
end;
$$;

comment on function public.push_endpoints_for(uuid[]) is
  'Renvoie (user_id, endpoint) de tous les abonnements web push des comptes p_user_ids (route de planification, '
  'service_role seulement, RPC PostgREST, juste après claim_due_notifications(''push'', …) ; ADR 0021, D3) et '
  'pose last_used_at = now() sur chacun. Par user_id puis endpoint ; éléments NULL ignorés. 22023 pour un '
  'tableau NULL ou de plus de 500 éléments. Les adresses sont des secrets porteurs : jamais journalisées.';

revoke all on function public.push_endpoints_for(uuid[]) from public, anon, authenticated;
grant execute on function public.push_endpoints_for(uuid[]) to service_role;

-- -----------------------------------------------------------------------------
-- 7. Canal push de public.claim_due_notifications (ADR 0021, D4)
-- -----------------------------------------------------------------------------

-- Même signature, même type de retour, même corps que la migration
-- 20261202090000 (voir son commentaire détaillé), à UNE condition près, dans
-- `eligible` : pour push, le compte a au moins un abonnement
-- (private.push_subscriptions, index push_subscriptions_user_id_idx). Le canal
-- push ne dépend toujours pas de l'option email ni de la confirmation de
-- l'adresse (ADR 0021, D4). `create or replace` garde l'OID et les droits
-- (EXECUTE pour service_role seulement) ; le commentaire est remplacé.
-- Un abonnement ajouté après la réservation du jour ne déclenche pas de second
-- envoi : la réservation est par compte et par jour, quel que soit le nombre
-- d'abonnements.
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

-- -----------------------------------------------------------------------------
-- 8. Commentaires mis à jour (objets existants)
-- -----------------------------------------------------------------------------

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web), réglages des notifications, '
  'enregistrement et suppression d''un abonnement web push compris (notification_settings, par IP, compté par '
  'l''action serveur).';

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts, '
  'des calendriers et des items, par public.set_notification_preferences, '
  'public.register_push_subscription et public.remove_push_subscription (aucun EXECUTE).';
