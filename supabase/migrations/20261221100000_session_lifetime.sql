-- =============================================================================
-- Migration 20261221100000_session_lifetime
--
-- But (lot B de la grille ASVS 5.0 niveau 2, exigences 7.1.1, 7.3.1 et
-- 7.3.2 ; ADR 0050) : donner une fin de vie aux sessions Supabase Auth.
-- Jusqu'ici, une session ne mourait jamais : le refresh token tournant la
-- renouvelait indéfiniment. Désormais :
--   - durée maximale : 90 jours depuis l'ouverture de la session ;
--   - inactivité : 30 jours sans renouvellement de jeton.
-- Contenu :
--   1. constantes (fonctions IMMUTABLE, une seule définition chacune) :
--      private.session_max_lifetime() (90 jours),
--      private.session_inactivity_timeout() (30 jours),
--      private.session_purge_margin() (2 heures) ;
--   2. private.session_expires_at(created_at, updated_at, refreshed_at) :
--      LE critère unique, partagé par le contrôle d'accès et la purge ;
--   3. private.current_session_is_active_device() (RLS de toutes les données
--      sensibles) et private.session_has_verified_device(uuid, uuid)
--      (actions serveur et Edge Function de révélation) redéfinies À
--      L'IDENTIQUE, plus la condition `private.session_expires_at(...) >
--      now()` ; droits inchangés ; commentaires mis à jour ;
--   4. private.purge_expired_sessions() : supprime de auth.sessions, par lots
--      de 1 000, les sessions qui expirent dans moins de 2 heures (marge) ;
--   5. public.run_maintenance_purges() : nouvelle colonne expired_sessions,
--      en dernier (DROP puis CREATE : le type de retour change) ; la purge
--      des sessions y est isolée (un échec ne défait pas les autres purges,
--      expired_sessions vaut alors NULL).
--
-- Pourquoi en base et pas dans GoTrue : le réglage `sessions` de GoTrue
-- (timebox, inactivity_timeout) est une option payante de Supabase Cloud, et
-- CLAUDE.md interdit toute fonctionnalité propre au cloud (la cible est
-- Supabase auto-hébergé). Le bloc `sessions` de supabase/config.jsonc reste
-- donc commenté : la règle vit ici, identique partout.
--
-- Pourquoi deux mécanismes (contrôle d'accès ET purge) :
--   - le contrôle d'accès seul ne suffit pas : GoTrue ignore notre règle et
--     continuerait à renouveler les jetons d'une session « expirée » ; un
--     renouvellement remet refreshed_at à maintenant, ce qui la rendrait de
--     nouveau « active » au sens de l'inactivité. Seule la SUPPRESSION de la
--     session dans auth.sessions empêche GoTrue de la renouveler (cascade
--     GoTrue : refresh_tokens et mfa_amr_claims disparaissent, le prochain
--     renouvellement échoue, l'utilisateur est déconnecté) ;
--   - la purge seule ne suffit pas : elle ne passe qu'une fois par heure et
--     peut être en panne ; le contrôle d'accès garantit que la règle tient
--     à la seconde près, même sans purge.
--
-- Pourquoi une marge (purge AVANT le seuil du contrôle d'accès) : le site ne
-- renvoie vers la page de connexion que si GoTrue refuse la session (appel
-- /user). Si la RLS refusait une session que GoTrue garde encore (en
-- attendant la purge suivante), l'utilisateur verrait une erreur au lieu de
-- la page de connexion ; pire, une session inactive non encore purgée peut
-- être « ressuscitée » par un renouvellement (refreshed_at remis à
-- maintenant). La purge supprime donc les sessions qui atteindront leur fin
-- de vie dans moins de 2 heures : quand la RLS commence à refuser, une purge
-- précédente a déjà supprimé la session dans GoTrue, et le renvoi vers la
-- connexion se fait proprement.
-- Pourquoi 2 heures et non 1 (l'intervalle nominal de la tâche) : deux
-- passages peuvent être espacés de plus d'une heure (minuteur systemd
-- OnCalendar=*:17 avec AccuracySec de 1 minute, durée variable des purges
-- précédentes dans le même appel, arriéré de plus de 1 000 sessions reporté
-- au passage suivant) ; une heure de plus absorbe ces écarts. Coût : une
-- session peut perdre au plus deux heures de vie (89 j 22 h au lieu de 90 j,
-- 29 j 22 h d'inactivité au lieu de 30 j).
--
-- Droits de `postgres` sur auth.sessions (purge SECURITY DEFINER) : en local
-- (image Supabase), postgres a DELETE sur auth.sessions, auth.refresh_tokens
-- et auth.mfa_amr_claims (droits accordés par l'image, pas par ce dépôt) ; les
-- actions des clés étrangères s'exécutent avec les droits du propriétaire de
-- chaque table référençante. HYPOTHÈSE pour Supabase Cloud : mêmes droits.
-- Elle est déjà vérifiée en pratique : la révocation d'un appareil
-- (private.devices_revoke_session, migration 20261128214349) supprime une
-- ligne de auth.sessions avec ces mêmes droits et fonctionne en production.
-- À revérifier en lecture seule avant le déploiement, sur le projet, par
-- `select has_table_privilege('postgres', 'auth.sessions', 'delete')`. Si le
-- droit manquait, la purge des sessions échouerait entièrement (42501, rien
-- supprimé) ; isolée dans run_maintenance_purges, elle ne défait pas les
-- autres purges et renvoie expired_sessions NULL, que la route de maintenance
-- signale comme une panne ; le contrôle d'accès, lui, continuerait de refuser
-- les sessions expirées. Le test 055 vérifie ce droit en local.
--
-- Lecture de auth.sessions.refreshed_at : colonne `timestamp without time
-- zone` (les autres dates de la table sont des timestamptz). Constat sur
-- GoTrue v2.199 local : un renouvellement écrit dans refreshed_at l'heure
-- UTC « murale » (identique à updated_at, au fuseau près). Elle est donc
-- convertie par `at time zone 'UTC'`, qui l'interprète comme une heure UTC
-- quel que soit le réglage TimeZone de la session Postgres. Hypothèse : le
-- processus GoTrue tourne en UTC (image officielle, TZ non défini ; Supabase
-- Cloud de même). Garde-fou : 000_schema_guards vérifie le type des trois
-- colonnes lues.
--
-- Journalisation : aucun événement d'audit par session purgée. Une
-- expiration n'est pas un événement de sécurité (rien n'a été tenté) ; le
-- journal grossirait d'une ligne par session sans aide à l'enquête. Seul le
-- nombre est renvoyé (colonne expired_sessions), comme pour les autres
-- purges ; la route de maintenance n'en garde que la somme.
--
-- Retour arrière : supabase/rollbacks/20261221100000_session_lifetime.sql
-- (fonctions et commentaires d'avant ; les sessions purgées ne reviennent
-- évidemment pas, ce qui est sans conséquence : leurs titulaires se
-- reconnectent).
-- Tests : supabase/tests/055_session_lifetime.test.sql (pgTAP : critère,
-- frontières, marge, purge, isolement de son échec),
-- supabase/tests/056_session_lifetime_actions.test.sql (pgTAP : actions
-- serveur et livraison des fichiers pour une session expirée),
-- apps/web/e2e/session-lifetime.spec.ts (Playwright : purge par la route de
-- maintenance puis renvoi vers la connexion), et 000, 016, 052, 053 mis à
-- jour.
-- ADR : docs/adr/0050-duree-des-sessions.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Constantes
-- -----------------------------------------------------------------------------

-- Pourquoi des fonctions IMMUTABLE plutôt que des littéraux : une seule
-- définition, lue par le contrôle d'accès, la purge et les tests (même forme
-- que private.max_items_per_day()). Internes : aucun EXECUTE (appelées
-- depuis des fonctions SECURITY DEFINER, avec les droits de leur
-- propriétaire).
--
-- Pourquoi des heures (2 160 h, 720 h) et non '90 days', '30 days' : ajouter
-- des JOURS à un timestamptz dépend du réglage TimeZone de la session
-- Postgres (un jour de changement d'heure dure 23 ou 25 h). En heures, la
-- durée est exacte et identique quel que soit le fuseau de la connexion
-- (PostgREST, tâche de maintenance, tests).
create function private.session_max_lifetime()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '2160 hours'; -- 90 jours de 24 h
$$;

comment on function private.session_max_lifetime() is
  'Durée de vie maximale d''une session Supabase Auth depuis son ouverture (auth.sessions.created_at) : 90 jours '
  'de 24 h, soit 2 160 heures (ADR 0050, ASVS 7.3.2). Lue par private.session_expires_at. Interne (aucun EXECUTE).';

revoke all on function private.session_max_lifetime() from public, anon, authenticated;

create function private.session_inactivity_timeout()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '720 hours'; -- 30 jours de 24 h
$$;

comment on function private.session_inactivity_timeout() is
  'Délai d''inactivité d''une session Supabase Auth : 30 jours de 24 h (720 heures) sans renouvellement de '
  'jeton (ADR 0050, ASVS 7.3.1). Lue par private.session_expires_at. Interne (aucun EXECUTE).';

revoke all on function private.session_inactivity_timeout() from public, anon, authenticated;

-- Pourquoi 2 heures : l'intervalle nominal de la tâche de maintenance
-- horaire (ADR 0022), plus une heure pour les écarts entre deux passages
-- (minuteur, durée des purges, arriéré au-delà de 1 000). Voir l'en-tête : la
-- purge doit avoir supprimé la session dans GoTrue avant que la RLS ne la
-- refuse.
create function private.session_purge_margin()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '2 hours';
$$;

comment on function private.session_purge_margin() is
  'Avance de la purge des sessions sur leur fin de vie : 2 heures, l''intervalle de la tâche de maintenance plus '
  'une heure pour les écarts entre deux passages (ADR 0050). private.purge_expired_sessions supprime les sessions '
  'qui expirent dans moins de ce délai, pour que GoTrue les refuse (renvoi propre vers la connexion) avant que la '
  'RLS ne les refuse. Interne (aucun EXECUTE).';

revoke all on function private.session_purge_margin() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Critère unique : private.session_expires_at
-- -----------------------------------------------------------------------------

-- Fin de vie d'une session selon Lueur : la plus proche de
--   - created_at + 90 jours (durée maximale) ;
--   - dernière activité + 30 jours (inactivité), la dernière activité étant
--     refreshed_at (dernier renouvellement, converti depuis l'UTC), à défaut
--     updated_at, à défaut created_at.
-- Pourquoi refreshed_at d'abord : c'est la date que GoTrue pose à chaque
-- renouvellement ; une session jamais renouvelée l'a à NULL (repli sur
-- updated_at, puis created_at, colonnes facultatives chez GoTrue).
-- Dates NULL : les trois colonnes sont facultatives chez GoTrue (sans valeur
-- par défaut), mais GoTrue les renseigne toujours : created_at et updated_at
-- à l'ouverture, refreshed_at et updated_at à chaque renouvellement (constat
-- sur GoTrue v2.199 local). Replis croisés, du plus fiable au moins fiable :
--   - ouverture : created_at, à défaut updated_at, à défaut refreshed_at
--     (la plus ancienne date connue d'une session est au plus tard son
--     ouverture : l'échéance n'en est que plus proche ou égale) ;
--   - dernière activité : refreshed_at, à défaut updated_at, à défaut
--     created_at.
-- Aucune date du tout : 'infinity' (aucune échéance calculable). Ce cas ne
-- vient jamais de GoTrue : seulement d'une ligne écrite à la main par le
-- propriétaire de la base (les tests pgTAP insèrent ainsi leurs sessions).
-- Pourquoi pas « expirée » par prudence : la règle ne protège rien de plus
-- (seul GoTrue et le propriétaire de la base écrivent dans auth.sessions), et
-- elle casserait toutes les sessions de test. Même réponse pour le contrôle
-- d'accès et la purge : jamais de session refusée mais jamais purgée.
-- STABLE et non IMMUTABLE : l'opérateur timestamptz + interval est déclaré
-- STABLE par Postgres (il lit TimeZone pour les jours et les mois), même si
-- les constantes, en heures, rendent le résultat indépendant du fuseau.
-- `p_refreshed_at at time zone 'UTC'` (timezone(text, timestamp), fuseau
-- littéral) est, lui, IMMUTABLE et indépendant de TimeZone.
-- Non STRICT : les arguments NULL ont un sens (replis ci-dessus).
create function private.session_expires_at(
  p_created_at timestamptz,
  p_updated_at timestamptz,
  p_refreshed_at timestamp
)
returns timestamptz
language sql
stable
parallel safe
set search_path = ''
as $$
  -- least ignore les NULL ; les deux termes sont NULL ensemble (aucune date).
  select coalesce(
    least(
      coalesce(p_created_at, p_updated_at, p_refreshed_at at time zone 'UTC')
        + private.session_max_lifetime(),
      coalesce(p_refreshed_at at time zone 'UTC', p_updated_at, p_created_at)
        + private.session_inactivity_timeout()
    ),
    'infinity'::timestamptz
  );
$$;

comment on function private.session_expires_at(timestamptz, timestamptz, timestamp) is
  'Fin de vie d''une session Supabase Auth selon Lueur (ADR 0050), à partir de ses colonnes created_at, '
  'updated_at et refreshed_at (timestamp sans fuseau écrit en UTC par GoTrue, converti par at time zone ''UTC'') : '
  'la plus proche de l''ouverture (created_at, à défaut updated_at, à défaut refreshed_at) + '
  'private.session_max_lifetime() (90 jours) et de la dernière activité (refreshed_at, à défaut updated_at, à '
  'défaut created_at) + private.session_inactivity_timeout() (30 jours). infinity si les trois dates sont NULL '
  '(jamais le cas d''une session écrite par GoTrue). Critère unique du contrôle d''accès '
  '(private.current_session_is_active_device, private.session_has_verified_device : session refusée dès que '
  'now() atteint cette date) et de private.purge_expired_sessions (avec une marge de 2 heures). STABLE. '
  'Interne (aucun EXECUTE).';

revoke all on function private.session_expires_at(timestamptz, timestamptz, timestamp)
  from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Contrôle d'accès : les deux fonctions qui valident une session
-- -----------------------------------------------------------------------------

-- CHANGEMENT DE SÉCURITÉ À SIGNALER EN PR (CLAUDE.md, règle 6) : cette
-- fonction sert la RLS de toutes les données sensibles. Corps IDENTIQUE à
-- celui de la migration 20261128214349 (seule définition jusqu'ici), plus la
-- dernière condition. Même signature, même SECURITY DEFINER, même STABLE,
-- mêmes droits (CREATE OR REPLACE les conserve ; réaffirmés plus bas). Les
-- commentaires de conception de la migration 20261128214349 restent valables,
-- sauf la limite N4 (durée maximale et inactivité non reproduites), levée ici.
-- Frontière : la session est refusée dès que now() atteint sa fin de vie
-- (`>` strict) ; une session de 90 jours exactement est refusée.
create or replace function private.current_session_is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.sessions as s
    join public.devices as d on d.session_id = s.id
    where s.id = private.request_session_id()
      and s.user_id = (select auth.uid())
      and d.user_id = s.user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
      -- ADR 0050 : durée maximale (90 j) et inactivité (30 j).
      and private.session_expires_at(s.created_at, s.updated_at, s.refreshed_at) > now()
  );
$$;

comment on function private.current_session_is_active_device() is
  'Vrai si la session de la requête (claim session_id) existe dans auth.sessions, appartient à '
  'auth.uid(), n''a pas dépassé sa fin de vie (not_after posé par GoTrue, et durée de vie de Lueur, ADR 0050 : '
  'private.session_expires_at, 90 jours au plus depuis son ouverture et 30 jours au plus sans renouvellement) '
  'et est liée à un appareil non révoqué ET vérifié (verified_at) du même compte. Exigée par la RLS de toute '
  'donnée sensible : user_key_backups, devices (lecture, modification), écriture de user_keys, modification du '
  'profil, puis les tables de photos (étapes 5 et 6).';

-- Droits inchangés (CREATE OR REPLACE les conserve) ; réaffirmés par prudence.
revoke all on function private.current_session_is_active_device() from public, anon;
grant execute on function private.current_session_is_active_device() to authenticated;

-- Jumelle de la précédente pour les actions serveur (session tirée du JWT
-- vérifié par le serveur, client service_role) : contacts, calendriers,
-- items, livraison des fichiers (public.authorize_item_delivery), réglages
-- des notifications, sauvegardes par passkey. Sans la même condition, une
-- session expirée mais pas encore purgée pourrait encore obtenir un fichier
-- chiffré par l'Edge Function de révélation tant que son JWT vit. Corps
-- IDENTIQUE à celui de la migration 20261130100000 (seule définition), plus
-- la dernière condition ; SECURITY INVOKER, STABLE, aucun EXECUTE, inchangés.
create or replace function private.session_has_verified_device(p_user_id uuid, p_session_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.devices as d
    join auth.sessions as s on s.id = d.session_id
    where d.session_id = p_session_id
      and d.user_id = p_user_id
      and s.user_id = p_user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
      -- ADR 0050 : durée maximale (90 j) et inactivité (30 j).
      and private.session_expires_at(s.created_at, s.updated_at, s.refreshed_at) > now()
  );
$$;

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie (not_after '
  'posé par GoTrue, et durée de vie de Lueur, ADR 0050 : private.session_expires_at, 90 jours au plus depuis son '
  'ouverture et 30 jours au plus sans renouvellement) et est liée à un appareil non révoqué et vérifié du compte. '
  'Interne : appelée par les fonctions des contacts, des calendriers et des items, par '
  'public.set_notification_preferences, public.register_push_subscription, public.remove_push_subscription, '
  'public.register_passkey_backup, public.remove_passkey_backup et public.list_passkey_backups (aucun EXECUTE).';

revoke all on function private.session_has_verified_device(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. Purge : private.purge_expired_sessions
-- -----------------------------------------------------------------------------

-- Supprime de auth.sessions au plus 1 000 sessions dont la fin de vie
-- (private.session_expires_at) tombe avant now() + 2 heures (marge, voir
-- l'en-tête), et renvoie leur nombre.
--
-- Effets en cascade (clés étrangères, non comptés) :
--   - auth.refresh_tokens, auth.mfa_amr_claims (GoTrue, ON DELETE CASCADE) :
--     le prochain renouvellement échoue, l'utilisateur est déconnecté ;
--   - private.device_challenges, private.session_reauthentications
--     (ON DELETE CASCADE) : défis et preuves de la session, sans objet ;
--   - public.devices.session_id passe à NULL (ON DELETE SET NULL) : l'appareil
--     est « détaché », exactement comme après une déconnexion ; le trigger
--     private.devices_apply_rules l'admet (la session n'existe plus, ADR 0008).
--     La ligne reste dans « Mes appareils » (non révoquée), ne compte plus
--     dans le plafond des appareils actifs et ne peut plus jamais servir.
--
-- Pourquoi des lots de 1 000 : borner la durée de l'appel horaire (chaque
-- session entraîne ses cascades) ; le reste part au passage suivant, et la
-- RLS refuse déjà les sessions expirées en attendant. Même borne que
-- private.purge_abandoned_items.
--
-- Concurrence avec GoTrue : la condition est répétée sur la ligne supprimée.
-- Si GoTrue renouvelle la session au même moment (verrou de ligne), le DELETE
-- attend puis réévalue la condition sur la nouvelle version de la ligne
-- (refreshed_at à jour) : une session redevenue active n'est pas supprimée.
-- Une session expirée par sa durée maximale l'est quoi qu'il arrive. Pas de
-- `for update skip locked` : il exigerait le droit UPDATE sur auth.sessions,
-- dont la purge n'a pas besoin autrement.
--
-- Index : aucun. La condition porte sur une expression de trois colonnes de
-- auth.sessions ; l'index adapté devrait être créé dans le schéma auth, qui
-- appartient à GoTrue (supabase_auth_admin) et que ce dépôt ne modifie pas.
-- Parcours séquentiel horaire : la table compte une ligne par session vivante
-- (quelques par compte), soit quelques milliers de lignes en bêta ; coût de
-- quelques millisecondes.
--
-- SECURITY DEFINER : aucun rôle de l'API n'a de droit sur auth.sessions.
-- VOLATILE : écrit. Aucun EXECUTE : appelée par public.run_maintenance_purges.
create function private.purge_expired_sessions()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from auth.sessions as s
    where s.id in (
        select c.id
        from auth.sessions as c
        where private.session_expires_at(c.created_at, c.updated_at, c.refreshed_at)
          <= now() + private.session_purge_margin()
        limit 1000
      )
      -- Répétée sur la ligne supprimée : réévaluée après une attente de verrou.
      and private.session_expires_at(s.created_at, s.updated_at, s.refreshed_at)
        <= now() + private.session_purge_margin()
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_expired_sessions() is
  'Supprime de auth.sessions au plus 1 000 sessions dont la fin de vie (private.session_expires_at : 90 jours '
  'depuis l''ouverture ou 30 jours sans renouvellement) tombe avant now() + private.session_purge_margin() '
  '(2 heures), et renvoie leur nombre (ADR 0050). Cascades : refresh tokens et claims amr (déconnexion au prochain '
  'renouvellement), défis et réauthentifications de la session ; public.devices.session_id passe à NULL '
  '(appareil détaché). Aucun journal par session. Idempotente. Interne : appelée par '
  'public.run_maintenance_purges (aucun EXECUTE).';

revoke all on function private.purge_expired_sessions() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 5. public.run_maintenance_purges : colonne expired_sessions
-- -----------------------------------------------------------------------------

-- Type de retour modifié (nouvelle colonne) : CREATE OR REPLACE est refusé
-- par Postgres, d'où DROP puis CREATE (droits et commentaire réécrits). Aucun
-- objet de la base ne dépend de cette fonction. La route de maintenance ne
-- lit que les colonnes qu'elle connaît : la nouvelle colonne, placée en
-- dernier, ne la casse pas.
--
-- Corps identique à celui de la migration 20261218090000 (verrou
-- consultatif, ordre des purges), plus la purge des sessions en dernier
-- (aucune dépendance avec les autres purges).
--
-- Pourquoi la purge des sessions est isolée (bloc BEGIN … EXCEPTION, donc
-- sous-transaction) : c'est la seule qui écrit dans une table de GoTrue. Elle
-- peut échouer pour des raisons étrangères à Lueur : droit DELETE absent sur
-- Supabase Cloud (42501), interblocage avec un renouvellement GoTrue (qui
-- verrouille le refresh token puis la session, alors que la cascade de la
-- purge prend la session puis les refresh tokens : 40P01), délai de verrou.
-- Sans isolement, cet échec annulerait aussi toutes les purges précédentes
-- de l'appel. Avec lui, seules les suppressions de sessions de l'appel sont
-- défaites ; expired_sessions vaut NULL, que la route de maintenance traite
-- comme une panne (compteur non entier : l'échec est signalé). Le contrôle
-- d'accès continue de refuser les sessions expirées en attendant.
-- Rien n'est journalisé ni renvoyé de l'erreur (CLAUDE.md, règle 5) : ni
-- RAISE NOTICE/WARNING, ni SQLERRM. WHEN OTHERS n'attrape pas
-- query_canceled (statement_timeout, annulation) : ces cas annulent
-- l'appel entier, comme avant.
drop function public.run_maintenance_purges() restrict;

create function public.run_maintenance_purges()
returns table (
  audit_events bigint,
  auth_attempts bigint,
  released_pseudos bigint,
  contact_invitations bigint,
  contact_invitation_cooldowns bigint,
  calendars bigint,
  pending_items bigint,
  security_signal_counts bigint,
  device_transfers bigint,
  expired_sessions bigint
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Second appel simultané : rien (sans attendre), aucune ligne.
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.run_maintenance_purges', 0)
  ) then
    return;
  end if;

  audit_events := private.purge_audit_log();
  auth_attempts := private.purge_auth_attempts();
  released_pseudos := private.purge_released_pseudos();
  contact_invitations := private.purge_contact_invitations();
  contact_invitation_cooldowns := private.purge_contact_invitation_cooldowns();
  calendars := private.purge_deleted_calendars();
  pending_items := private.purge_abandoned_items();
  -- ADR 0040, D2 : tranches de compteurs de signaux de plus de 7 jours.
  security_signal_counts := private.purge_security_signal_counts();
  -- ADR 0047 : transferts entre appareils expirés ou relevés.
  device_transfers := private.purge_device_transfers();
  -- ADR 0050 : sessions au-delà de 90 jours ou inactives depuis 30 jours
  -- (marge de 2 heures), 1 000 par appel au plus ; isolée (voir ci-dessus).
  begin
    expired_sessions := private.purge_expired_sessions();
  exception
    when others then
      -- Aucun détail d'erreur journalisé ni renvoyé (règle 5).
      expired_sessions := null;
  end;
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus), items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus), tranches de compteurs de signaux de sécurité de '
  'plus de 7 jours (security_signal_counts, ADR 0040), transferts entre appareils expirés ou relevés '
  '(device_transfers, ADR 0047) et sessions Supabase Auth expirées ou à moins de 2 heures de leur fin de vie '
  '(expired_sessions, 1 000 par appel au plus, ADR 0050 ; purge isolée : si elle échoue, ses suppressions sont '
  'défaites, les autres purges sont conservées et expired_sessions vaut NULL, sans détail d''erreur). Renvoie une ligne : le nombre de lignes supprimées par '
  'catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;
