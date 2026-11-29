-- =============================================================================
-- Migration 20261129163213_mfa_recovery_codes
--
-- But (étape 3b-2) : MFA TOTP et codes de secours.
--   1. `private.mfa_enrollments` : un enrôlement TOTP « connu » par facteur,
--      c'est-à-dire enrôlé par NOTRE parcours (action serveur), au plus un par
--      utilisateur ;
--   2. `private.mfa_recovery_codes` : les 10 codes de secours de cet
--      enrôlement, sous forme d'empreintes à clé seulement, à usage unique ;
--   3. quatre enveloppes `public` SECURITY DEFINER réservées à service_role :
--      - `public.register_mfa_enrollment(uuid, uuid, bytea[])` ;
--      - `public.consume_mfa_recovery_code(uuid, bytea)` ;
--      - `public.unknown_verified_mfa_factors(uuid)` ;
--      - `public.remaining_mfa_recovery_codes(uuid)` ;
--   4. une valeur d'enum `audit.audit_action` : `mfa_recovery_code_used` ;
--   5. le retrait de `mfa_factor_enrolled` de la liste fermée de
--      public.record_auth_event ;
--   6. `private.mfa_totp_codes_used` et `public.claim_totp_code(uuid, bytea)` :
--      un code TOTP n'est présenté qu'une fois à GoTrue (ASVS V2.8.4).
--
-- Décisions de Thibaut (2026-11-29) :
--   - 10 codes de secours par enrôlement, d'au moins 50 bits chacun, générés
--     et hachés par le serveur Next.js (BLAKE2b à clé, 32 octets, clé
--     `mfa-recovery-code` dérivée du secret du serveur, ADR 0009) : la base ne
--     reçoit QUE les empreintes, jamais un code en clair ;
--   - un code sert une seule fois ; son usage retire le TOTP (le serveur
--     appelle ensuite l'API d'administration de GoTrue, qui supprime le
--     facteur : les codes restants disparaissent alors en cascade) ;
--   - le serveur ne reconnaît que les facteurs enrôlés par notre parcours :
--     tout facteur vérifié de auth.mfa_factors absent de private.mfa_enrollments
--     (enrôlé directement auprès de GoTrue, par exemple par une session volée
--     en aal1 avec `POST /factors`) est supprimé par le serveur à l'étape MFA
--     de la connexion (public.unknown_verified_mfa_factors).
--
-- Pourquoi des tables dans `private` sans aucun droit : les empreintes des
-- codes n'ont à être lues par aucun client, pas même par service_role
-- directement ; seules les quatre fonctions y accèdent.
--
-- Pourquoi des clés étrangères vers auth.mfa_factors et auth.users en
-- ON DELETE CASCADE : quelle que soit la route qui retire le facteur (API
-- d'administration, `DELETE /factors/{id}` d'une session, suppression du
-- compte), ses codes disparaissent avec lui. Aucun code ne peut survivre à son
-- facteur ni être rattaché au facteur suivant.
--
-- Pourquoi une nouvelle valeur d'enum (`ALTER TYPE … ADD VALUE`) malgré la
-- règle de l'étape 3a (toutes les valeurs créées d'emblée) : l'usage d'un code
-- de secours est un événement de sécurité distinct du retrait d'un facteur
-- (`mfa_factor_removed`, écrit ensuite par l'action serveur) ; le confondre
-- avec lui priverait une enquête de la seule trace qui distingue « le
-- titulaire a retiré sa MFA » de « quelqu'un a contourné la MFA avec un code ».
-- `ADD VALUE` est permis dans une transaction (Postgres ≥ 12) tant que la
-- valeur n'est pas UTILISÉE dans la même transaction : elle n'apparaît ici que
-- dans le corps PL/pgSQL de consume_mfa_recovery_code, résolu à l'exécution.
-- Retour arrière : Postgres ne sait pas retirer une valeur d'enum ; le script
-- de retour arrière reconstruit donc le type à l'identique (20 valeurs) et
-- REFUSE de s'exécuter si le journal contient déjà un événement
-- `mfa_recovery_code_used` (le journal est en ajout seul : on ne supprime pas
-- de trace pour revenir en arrière). Voir supabase/rollbacks/.
--
-- Liste fermée de public.record_auth_event (migration 20261129135755) :
-- `mfa_factor_enrolled` en est RETIRÉ (section 5), car il est désormais écrit
-- par la base (public.register_mfa_enrollment) : une action serveur ne doit
-- pas pouvoir le dupliquer ni fabriquer un faux enrôlement. Elle garde ce dont
-- l'action serveur a besoin en 3b-2 (`mfa_factor_removed`, `sign_out`,
-- `password_changed`) ; la nouvelle valeur `mfa_recovery_code_used`, écrite
-- par la base, n'y est PAS ajoutée. Les tests 022 et 023 vérifient que ces
-- deux valeurs sont refusées.
--
-- Décisions : ADR 0008 (« Reste pour 3b-2 ») et ADR 0009.
-- Retour arrière : supabase/rollbacks/20261129163213_mfa_recovery_codes.sql
-- Tests : supabase/tests/023_mfa_recovery_codes.test.sql (pgTAP) et
-- supabase/tests/000_schema_guards.test.sql (contrat avec GoTrue).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Journal : nouvel événement
-- -----------------------------------------------------------------------------

-- Placée juste après mfa_factor_removed : l'ordre d'un enum ne sert ici qu'à
-- la lecture (aucun tri ni comparaison sur action).
alter type audit.audit_action add value 'mfa_recovery_code_used' after 'mfa_factor_removed';

comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event.';

-- -----------------------------------------------------------------------------
-- 2. Tables
-- -----------------------------------------------------------------------------

-- Pourquoi user_id alors qu'il se déduit de auth.mfa_factors.user_id
-- (dénormalisation assumée, documentée dans docs/DATA_MODEL.md) :
--   - l'invariant « au plus un enrôlement par utilisateur » ne peut être une
--     contrainte UNIQUE que sur une colonne de cette table ;
--   - les fonctions cherchent l'enrôlement par utilisateur sans lire la table
--     de GoTrue.
-- Cohérence : la ligne n'est écrite que par public.register_mfa_enrollment,
-- qui vérifie que le facteur appartient à p_user_id ; un facteur ne change
-- jamais de propriétaire dans GoTrue. Une clé étrangère composite vers
-- auth.mfa_factors (id, user_id) l'imposerait en base, mais exigerait une
-- contrainte UNIQUE (id, user_id) sur une table qui n'est pas à nous.
-- Pas d'updated_at : une ligne n'est jamais modifiée (un nouvel enrôlement
-- supprime l'ancien et en insère un neuf).
create table private.mfa_enrollments (
  factor_id uuid not null,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  constraint mfa_enrollments_pkey primary key (factor_id),
  constraint mfa_enrollments_factor_id_fkey foreign key (factor_id)
    references auth.mfa_factors (id) on delete cascade,
  constraint mfa_enrollments_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade,
  -- Sert aussi d'index à la clé étrangère user_id (cascade à la suppression
  -- du compte) et aux recherches par utilisateur des quatre fonctions.
  constraint mfa_enrollments_user_id_key unique (user_id)
);

comment on table private.mfa_enrollments is
  'Enrôlements TOTP connus : facteurs enrôlés par le parcours de Lueur (action serveur, '
  'public.register_mfa_enrollment), au plus un par utilisateur. Un facteur vérifié de auth.mfa_factors '
  'absent de cette table est inconnu et doit être supprimé par le serveur (public.unknown_verified_mfa_factors). '
  'Supprimé en cascade avec son facteur ou son compte, et avec lui ses codes de secours. Jamais exposé : '
  'aucun droit pour anon, authenticated ni service_role ; accès par les fonctions seulement. Pas '
  'd''updated_at : une ligne n''est jamais modifiée.';
comment on column private.mfa_enrollments.factor_id is
  'Facteur TOTP vérifié (auth.mfa_factors.id), clé primaire ; ON DELETE CASCADE : retirer le facteur par '
  'n''importe quelle route retire l''enrôlement et ses codes.';
comment on column private.mfa_enrollments.user_id is
  'Titulaire (auth.users.id), unique : au plus un enrôlement par utilisateur. Dénormalisation assumée de '
  'auth.mfa_factors.user_id (contrainte d''unicité impossible autrement) ; cohérence vérifiée par '
  'public.register_mfa_enrollment, seul point d''écriture.';
comment on column private.mfa_enrollments.created_at is 'Date de l''enrôlement (UTC, heure du serveur).';
comment on constraint mfa_enrollments_user_id_key on private.mfa_enrollments is
  'Au plus un enrôlement TOTP connu par utilisateur ; sert aussi d''index à la clé étrangère user_id.';

alter table private.mfa_enrollments enable row level security;
revoke all on table private.mfa_enrollments from public, anon, authenticated, service_role;

-- Pourquoi garder la ligne d'un code utilisé (used_at) plutôt que la
-- supprimer : l'usage unique reste vérifiable si le retrait du facteur par
-- l'API de GoTrue échoue après la consommation (le code ne redevient pas
-- valable), et le compteur de codes restants reste exact.
-- Pas d'updated_at : la seule modification possible est used_at, de NULL à
-- une date, qui en tient lieu.
create table private.mfa_recovery_codes (
  id uuid not null default private.uuid_generate_v7(),
  factor_id uuid not null,
  code_hash bytea not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  constraint mfa_recovery_codes_pkey primary key (id),
  constraint mfa_recovery_codes_factor_id_fkey foreign key (factor_id)
    references private.mfa_enrollments (factor_id) on delete cascade,
  constraint mfa_recovery_codes_code_hash_check check (octet_length(code_hash) = 32),
  constraint mfa_recovery_codes_used_at_check check (used_at is null or used_at >= created_at),
  -- Requête servie : `where factor_id = … and code_hash = … and used_at is
  -- null` (public.consume_mfa_recovery_code) ; colonne de tête factor_id :
  -- sert aussi la cascade depuis mfa_enrollments et le compte des codes
  -- restants (public.remaining_mfa_recovery_codes).
  constraint mfa_recovery_codes_factor_id_code_hash_key unique (factor_id, code_hash)
);

comment on table private.mfa_recovery_codes is
  'Codes de secours MFA, 10 par enrôlement, à usage unique, sous forme d''empreintes à clé seulement '
  '(jamais le code en clair). Supprimés en cascade avec leur enrôlement, donc avec leur facteur TOTP. '
  'Jamais exposé : aucun droit pour anon, authenticated ni service_role ; accès par les fonctions seulement.';
comment on column private.mfa_recovery_codes.id is 'Identifiant UUID v7 du code.';
comment on column private.mfa_recovery_codes.factor_id is
  'Enrôlement auquel le code appartient (private.mfa_enrollments.factor_id), ON DELETE CASCADE.';
comment on column private.mfa_recovery_codes.code_hash is
  'Empreinte du code (32 octets) : BLAKE2b-256 à clé secrète du serveur applicatif (clé mfa-recovery-code, '
  'packages/crypto, ADR 0009), calculée sur le code normalisé. Unique par enrôlement. Jamais le code en clair.';
comment on column private.mfa_recovery_codes.used_at is
  'Date d''usage du code (UTC, heure du serveur) ; NULL tant qu''il n''a pas servi. Un code utilisé ne '
  'sert plus jamais.';
comment on column private.mfa_recovery_codes.created_at is 'Date de création du code (UTC, heure du serveur).';
comment on constraint mfa_recovery_codes_factor_id_code_hash_key on private.mfa_recovery_codes is
  'Empreintes distinctes au sein d''un enrôlement ; sert la recherche d''un code et la cascade depuis '
  'private.mfa_enrollments.';

alter table private.mfa_recovery_codes enable row level security;
revoke all on table private.mfa_recovery_codes from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Règle à un seul endroit
-- -----------------------------------------------------------------------------

create function private.mfa_recovery_code_count()
returns integer
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 10;
$$;

comment on function private.mfa_recovery_code_count() is
  'Nombre de codes de secours par enrôlement TOTP (10, décision de Thibaut du 2026-11-29). Interne '
  '(aucun EXECUTE).';

revoke all on function private.mfa_recovery_code_count() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. Enveloppes des actions serveur
-- -----------------------------------------------------------------------------

-- Erreurs, comme les autres fonctions réservées à service_role :
--   - 22023 (invalid_parameter_value), message neutre « paramètres invalides »,
--     sans écho de la valeur : argument NULL, empreinte qui n'a pas 32 octets,
--     tableau qui n'a pas exactement 10 empreintes distinctes ;
--   - P0002 (no_data_found), message neutre « facteur introuvable » : facteur
--     inconnu, d'un autre utilisateur, non vérifié ou qui n'est pas un TOTP
--     (un seul message pour tous ces cas : l'erreur ne dit pas lequel).
--
-- Pourquoi un verrou consultatif par utilisateur : deux enrôlements
-- simultanés du même compte supprimeraient chacun « l'ancien » sans voir
-- l'autre, puis le second échouerait sur la contrainte UNIQUE (23505, avec le
-- nom de la contrainte). Le verrou les sérialise : le second remplace le
-- premier. Préfixe `mfa_enrollment:` : aucun pseudo ne contient « : »
-- (domaine public.pseudo), donc aucune clé partagée avec private.lock_pseudos
-- hors collision de hachage, qui ne ferait que sérialiser inutilement.
create function public.register_mfa_enrollment(
  p_user_id uuid,
  p_factor_id uuid,
  p_code_hashes bytea[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Forme des arguments. array_ndims vaut NULL pour un tableau vide, d'où
  -- `is distinct from`. Le compte distinct ignore les NULL, d'où le contrôle
  -- séparé des éléments NULL.
  if p_user_id is null
    or p_factor_id is null
    or p_code_hashes is null
    or pg_catalog.array_ndims(p_code_hashes) is distinct from 1
    or pg_catalog.cardinality(p_code_hashes) <> private.mfa_recovery_code_count()
    or exists (
      select 1 from pg_catalog.unnest(p_code_hashes) as h (code_hash)
      where h.code_hash is null or pg_catalog.octet_length(h.code_hash) <> 32
    )
    or (select pg_catalog.count(distinct h.code_hash) from pg_catalog.unnest(p_code_hashes) as h (code_hash))
      <> private.mfa_recovery_code_count() then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('mfa_enrollment:' || p_user_id::text, 0)
  );

  -- Le facteur doit être un TOTP vérifié de cet utilisateur : on n'enregistre
  -- jamais un facteur d'un autre compte, ni un facteur dont le titulaire n'a
  -- pas encore prouvé la possession (code TOTP vérifié par GoTrue).
  if not exists (
    select 1
    from auth.mfa_factors as f
    where f.id = p_factor_id
      and f.user_id = p_user_id
      and f.factor_type = 'totp'
      and f.status = 'verified'
  ) then
    raise exception 'facteur introuvable' using errcode = 'no_data_found';
  end if;

  -- Remplacement : l'enrôlement précédent (et ses codes, en cascade) est
  -- supprimé, qu'il porte sur le même facteur (nouveaux codes) ou sur un autre
  -- (ce dernier devient inconnu : à l'action serveur de le retirer de GoTrue).
  delete from private.mfa_enrollments as e
  where e.user_id = p_user_id;

  insert into private.mfa_enrollments (factor_id, user_id)
  values (p_factor_id, p_user_id);

  insert into private.mfa_recovery_codes (factor_id, code_hash)
  select p_factor_id, h.code_hash
  from pg_catalog.unnest(p_code_hashes) as h (code_hash);

  perform private.record_audit_event('mfa_factor_enrolled', p_user_id, p_factor_id);
end;
$$;

comment on function public.register_mfa_enrollment(uuid, uuid, bytea[]) is
  'Enregistre l''enrôlement TOTP de p_user_id (action serveur, service_role seulement, RPC PostgREST) : '
  'le facteur p_factor_id doit être un TOTP vérifié de cet utilisateur (P0002 « facteur introuvable » '
  'sinon, même message dans tous les cas) ; p_code_hashes : exactement 10 empreintes distinctes de 32 '
  'octets (22023 « paramètres invalides » sinon, comme pour un argument NULL). Remplace l''enrôlement '
  'précédent de l''utilisateur et tous ses codes. Journalise mfa_factor_enrolled (cible : le facteur) : '
  'l''action serveur ne doit pas le journaliser une seconde fois.';

revoke all on function public.register_mfa_enrollment(uuid, uuid, bytea[]) from public, anon, authenticated;
grant execute on function public.register_mfa_enrollment(uuid, uuid, bytea[]) to service_role;

-- Atomicité de l'usage unique : un seul UPDATE … WHERE used_at IS NULL. Il
-- prend le verrou de la ligne du code ; une requête concurrente sur le même
-- code attend la fin de la transaction, puis réévalue la condition sur la
-- version validée (READ COMMITTED) : used_at n'est plus NULL, elle ne
-- modifie rien et renvoie NULL. Un code ne peut donc servir qu'une fois, même
-- en parallèle.
--
-- Pourquoi une égalité bytea en SQL et non une comparaison à temps constant :
-- l'empreinte est un BLAKE2b à clé secrète du serveur. Un attaquant choisit
-- le code, pas l'empreinte : sans la clé, il ne peut ni viser des octets
-- d'empreinte ni tirer parti d'une différence de temps de la comparaison ou
-- de l'index (l'information obtenue porterait sur une empreinte qu'il ne sait
-- pas relier à un code). Les essais sont en outre limités par l'action
-- serveur (consume_auth_attempt, opération mfa_verify) et chaque code a au
-- moins 50 bits.
--
-- Pourquoi NULL plutôt qu'une erreur quand rien ne correspond : un code
-- inconnu, déjà utilisé, d'un autre utilisateur ou un compte sans enrôlement
-- donnent la même réponse ; l'action serveur n'a rien à distinguer.
create function public.consume_mfa_recovery_code(
  p_user_id uuid,
  p_code_hash bytea
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_factor_id uuid;
begin
  if p_user_id is null
    or p_code_hash is null
    or pg_catalog.octet_length(p_code_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Au plus une ligne : un enrôlement par utilisateur, empreintes uniques
  -- par enrôlement.
  update private.mfa_recovery_codes as c
  set used_at = now()
  from private.mfa_enrollments as e
  where e.user_id = p_user_id
    and c.factor_id = e.factor_id
    and c.code_hash = p_code_hash
    and c.used_at is null
  returning c.factor_id
  into v_factor_id;

  if v_factor_id is not null then
    perform private.record_audit_event('mfa_recovery_code_used', p_user_id, v_factor_id);
  end if;

  return v_factor_id;
end;
$$;

comment on function public.consume_mfa_recovery_code(uuid, bytea) is
  'Consomme un code de secours de p_user_id (action serveur, service_role seulement, RPC PostgREST) : si '
  'un code non utilisé de son enrôlement a l''empreinte p_code_hash (32 octets), le marque utilisé '
  '(atomiquement : un code ne sert qu''une fois, même en parallèle), journalise mfa_recovery_code_used et '
  'renvoie le facteur TOTP, que l''action serveur retire ensuite de GoTrue. Sinon NULL, sans distinguer '
  'code inconnu, déjà utilisé, d''un autre compte ou absence d''enrôlement. 22023 (message neutre) pour un '
  'argument NULL ou une empreinte qui n''a pas 32 octets.';

revoke all on function public.consume_mfa_recovery_code(uuid, bytea) from public, anon, authenticated;
grant execute on function public.consume_mfa_recovery_code(uuid, bytea) to service_role;

-- Pourquoi tous les types de facteur, et pas seulement totp : Lueur n'enrôle
-- que des TOTP ; tout autre facteur vérifié (téléphone, WebAuthn, ou un futur
-- type de GoTrue) a donc forcément été enrôlé hors de notre parcours, et
-- donnerait aal2 aussi bien qu'un TOTP. Les facteurs non vérifiés ne sont
-- pas listés : ils ne donnent pas aal2 (GoTrue les purge lui-même).
-- STABLE : PostgREST l'exécute en lecture seule.
create function public.unknown_verified_mfa_factors(p_user_id uuid)
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Requête servie par les index de GoTrue (mfa_factors_user_id_idx) et par
  -- la clé primaire de private.mfa_enrollments.
  return query
    select f.id
    from auth.mfa_factors as f
    where f.user_id = p_user_id
      and f.status = 'verified'
      and not exists (
        select 1 from private.mfa_enrollments as e
        where e.factor_id = f.id
      )
    order by f.created_at, f.id;
end;
$$;

comment on function public.unknown_verified_mfa_factors(uuid) is
  'Facteurs MFA vérifiés de p_user_id (auth.mfa_factors, tout type) absents de private.mfa_enrollments, '
  'du plus ancien au plus récent (action serveur, service_role seulement, RPC PostgREST) : enrôlés hors '
  'du parcours de Lueur (par exemple par une session volée directement auprès de GoTrue), ils doivent '
  'être supprimés par le serveur à l''étape MFA de la connexion. Ensemble vide si aucun. 22023 (message '
  'neutre) si p_user_id est NULL.';

revoke all on function public.unknown_verified_mfa_factors(uuid) from public, anon, authenticated;
grant execute on function public.unknown_verified_mfa_factors(uuid) to service_role;

-- STABLE : PostgREST l'exécute en lecture seule (page des réglages).
create function public.remaining_mfa_recovery_codes(p_user_id uuid)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return (
    select pg_catalog.count(*)::integer
    from private.mfa_enrollments as e
    join private.mfa_recovery_codes as c on c.factor_id = e.factor_id
    where e.user_id = p_user_id
      and c.used_at is null
  );
end;
$$;

comment on function public.remaining_mfa_recovery_codes(uuid) is
  'Nombre de codes de secours non utilisés de l''enrôlement TOTP de p_user_id (page des réglages ; action '
  'serveur, service_role seulement, RPC PostgREST) ; 0 si l''utilisateur n''a pas d''enrôlement. 22023 '
  '(message neutre) si p_user_id est NULL.';

revoke all on function public.remaining_mfa_recovery_codes(uuid) from public, anon, authenticated;
grant execute on function public.remaining_mfa_recovery_codes(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Liste fermée du journal des actions serveur : retrait de mfa_factor_enrolled
-- -----------------------------------------------------------------------------

-- Pourquoi : depuis cette migration, mfa_factor_enrolled est écrit par
-- public.register_mfa_enrollment, dans la même transaction que l'enrôlement.
-- Le laisser ouvert à public.record_auth_event permettrait à une action
-- serveur boguée ou détournée de journaliser un enrôlement qui n'a pas eu lieu,
-- ou de le journaliser deux fois. `create or replace` garde l'OID et les droits
-- (aucun EXECUTE) ; le retour arrière restaure la version à dix événements.
create or replace function private.server_audit_action_is_allowed(p_action text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from (
      values
        ('sign_up'),
        ('sign_in_succeeded'),
        ('sign_in_failed'),
        ('sign_in_throttled'),
        ('sign_out'),
        ('password_changed'),
        ('password_reset_requested'),
        ('email_change_requested'),
        ('mfa_factor_removed')
    ) as l (action)
    where l.action = p_action
  );
$$;

comment on function private.server_audit_action_is_allowed(text) is
  'Liste fermée des événements que public.record_auth_event (actions serveur) peut journaliser : les '
  'neuf événements d''authentification qu''aucune fonction de la base n''écrit. Faux pour les événements '
  'écrits par la base (device_*, key_*, signup_reset, user_keys_published, timezone_*, pseudo_changed, '
  'mfa_factor_enrolled, mfa_recovery_code_used), pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

comment on function public.record_auth_event(text, uuid, uuid, bytea) is
  'Enveloppe de private.record_audit_event pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : journalise un événement d''authentification (sign_up, sign_in_succeeded, '
  'sign_in_failed, sign_in_throttled, sign_out, password_changed, password_reset_requested, '
  'email_change_requested, mfa_factor_removed) et renvoie son identifiant. Les événements écrits par '
  'la base sont refusés (dont mfa_factor_enrolled, écrit par public.register_mfa_enrollment, et '
  'mfa_recovery_code_used) ; ip_hash NULL ou 32 octets. 22023 (message neutre) sinon. Date toujours '
  'celle du serveur.';

-- -----------------------------------------------------------------------------
-- 6. Codes TOTP déjà présentés (OWASP ASVS V2.8.4)
-- -----------------------------------------------------------------------------

-- Pourquoi : un test e2e montre que GoTrue v2.198 accepte deux fois le même
-- code TOTP dans sa fenêtre de validité. Un code observé (épaule, hameçonnage
-- en temps réel, journal d'un proxy) resterait donc rejouable. L'action
-- serveur réserve chaque code ICI, avant de le transmettre à GoTrue : un code
-- n'est présenté qu'une fois par compte, même faux (un code faux réservé ne
-- coûte rien au titulaire, qui attend le suivant ; ne réserver qu'après succès
-- laisserait deux requêtes parallèles passer).
--
-- Durée de rétention, à un seul endroit : GoTrue tolère ±1 pas de 30 s, soit
-- un code valable au plus 90 s ; 3 minutes laissent une marge pour le
-- décalage d'horloge entre GoTrue et Postgres.
create function private.totp_code_reuse_window()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '3 minutes';
$$;

comment on function private.totp_code_reuse_window() is
  'Durée pendant laquelle un code TOTP présenté reste réservé à son compte (3 minutes : fenêtre de '
  'GoTrue de ±1 pas de 30 s, soit 90 s, plus une marge). Interne (aucun EXECUTE).';

revoke all on function private.totp_code_reuse_window() from public, anon, authenticated;

-- Pas de created_at ni d'updated_at : used_at est la date de création, et une
-- ligne n'est jamais modifiée (supprimée à l'échéance, puis éventuellement
-- réinsérée).
create table private.mfa_totp_codes_used (
  user_id uuid not null,
  code_hash bytea not null,
  used_at timestamptz not null default now(),
  -- Requêtes servies : l'insertion `on conflict do nothing` (unicité) et la
  -- purge `where user_id = … and used_at < …` de public.claim_totp_code
  -- (colonne de tête user_id) ; sert aussi la cascade depuis auth.users.
  constraint mfa_totp_codes_used_pkey primary key (user_id, code_hash),
  constraint mfa_totp_codes_used_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade,
  constraint mfa_totp_codes_used_code_hash_check check (octet_length(code_hash) = 32)
);

comment on table private.mfa_totp_codes_used is
  'Codes TOTP déjà présentés, par compte, pendant private.totp_code_reuse_window() (3 minutes) : un '
  'code n''est transmis à GoTrue qu''une fois (ASVS V2.8.4 ; GoTrue v2.198 accepte sinon deux fois le '
  'même code dans sa fenêtre). Écrit par public.claim_totp_code seulement, avant la vérification par '
  'GoTrue, même pour un code faux. Jamais exposé : aucun droit pour anon, authenticated ni '
  'service_role. Empreintes à clé seulement, jamais le code.';
comment on column private.mfa_totp_codes_used.user_id is
  'Compte (auth.users.id) ; ON DELETE CASCADE.';
comment on column private.mfa_totp_codes_used.code_hash is
  'Empreinte du code TOTP (32 octets) : BLAKE2b-256 à clé secrète du serveur applicatif, dans un domaine '
  'propre (packages/crypto). Jamais le code en clair : 10^6 valeurs seulement, une empreinte sans clé '
  'serait inversée aussitôt.';
comment on column private.mfa_totp_codes_used.used_at is
  'Date de présentation du code (UTC, heure du serveur) ; la ligne est purgée par public.claim_totp_code '
  'quand elle dépasse private.totp_code_reuse_window().';

alter table private.mfa_totp_codes_used enable row level security;
revoke all on table private.mfa_totp_codes_used from public, anon, authenticated, service_role;

-- Atomicité : `insert … on conflict do nothing`. Deux requêtes simultanées
-- avec le même code pour le même compte : la seconde attend la fin de la
-- première (insertion spéculative sur la clé primaire), puis ne fait rien et
-- renvoie false. Un seul des deux codes part chez GoTrue.
--
-- Pourquoi purger les lignes du compte à chaque appel : la table reste bornée
-- par compte actif sans tâche planifiée ; un code redevenu présentable après
-- 3 minutes est de toute façon hors de la fenêtre de GoTrue.
--
-- Égalité bytea : même raisonnement que consume_mfa_recovery_code
-- (empreinte à clé, l'attaquant ne choisit pas les octets comparés).
create function public.claim_totp_code(
  p_user_id uuid,
  p_code_hash bytea
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_inserted integer;
begin
  if p_user_id is null
    or p_code_hash is null
    or pg_catalog.octet_length(p_code_hash) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  delete from private.mfa_totp_codes_used as u
  where u.user_id = p_user_id
    and u.used_at < now() - private.totp_code_reuse_window();

  insert into private.mfa_totp_codes_used (user_id, code_hash, used_at)
  values (p_user_id, p_code_hash, now())
  on conflict on constraint mfa_totp_codes_used_pkey do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted = 1;
end;
$$;

comment on function public.claim_totp_code(uuid, bytea) is
  'Réserve un code TOTP de p_user_id avant sa transmission à GoTrue (action serveur, service_role '
  'seulement, RPC PostgREST ; ASVS V2.8.4) : purge d''abord les codes de ce compte présentés il y a plus '
  'de private.totp_code_reuse_window() (3 minutes), puis insère l''empreinte. Renvoie true si le code '
  'n''avait pas été présenté (à transmettre à GoTrue), false s''il l''a déjà été (refus, sans appeler '
  'GoTrue). Atomique face aux requêtes simultanées. Un compte inconnu lève 23503. 22023 (message '
  'neutre) pour un argument NULL ou une empreinte qui n''a pas 32 octets.';

revoke all on function public.claim_totp_code(uuid, bytea) from public, anon, authenticated;
grant execute on function public.claim_totp_code(uuid, bytea) to service_role;
