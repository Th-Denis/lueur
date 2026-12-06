-- =============================================================================
-- Tests des délais d'exécution des rôles de l'API (pgTAP), migration
-- 20261216090000_api_role_timeouts (ADR 0039, D2 ; constat N2 de la
-- relecture de la PR 2 de l'ADR 0038) :
--   1. pg_roles.rolconfig : statement_timeout = 3s pour anon, 8s pour
--      authenticated (une seule valeur, pas de doublon) ;
--   2. réglage posé pour TOUTES les bases (pg_db_role_setting.setdatabase =
--      0), donc indépendant du nom de la base auto-hébergée ;
--   3. aucun idle_in_transaction_session_timeout sur ces rôles (choix de la
--      migration, voir son en-tête).
--
-- Ce qui n'est PAS testé ici, et pourquoi : l'annulation effective d'une
-- requête trop longue (57014). anon et authenticated sont NOLOGIN ; un
-- `SET [LOCAL] ROLE` (ou set_config('role', …)) ne charge pas leurs réglages
-- de rôle, seul l'ouverture d'une session le ferait. C'est PostgREST qui lit
-- ces réglages et les applique par transaction. Un test pgTAP devrait donc
-- poser lui-même statement_timeout avant pg_sleep : il vérifierait Postgres,
-- pas la migration (tautologie). Le comportement réel relève d'un test
-- d'intégration à travers PostgREST.
--
-- Retour arrière : vérifié par lecture (pg_dump --schema-only, utilisé par
-- `pnpm db:check-rollbacks`, n'exporte pas les réglages de rôle).
-- Transaction annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(6);

-- Réglages d'un rôle, au format « nom=valeur », lus depuis pg_roles.rolconfig.
create function pg_temp.role_settings(p_role name, p_setting text)
returns text[]
language sql
stable
as $$
  select coalesce(array_agg(c order by c), '{}')
  from pg_catalog.pg_roles r
  cross join lateral unnest(coalesce(r.rolconfig, '{}')) as c
  where r.rolname = p_role
    and c like p_setting || '=%';
$$;

-- 1. Valeurs attendues (exactement une occurrence chacune).
select is(
  pg_temp.role_settings('anon', 'statement_timeout'),
  array['statement_timeout=3s'],
  'anon : statement_timeout = 3s dans pg_roles.rolconfig');

select is(
  pg_temp.role_settings('authenticated', 'statement_timeout'),
  array['statement_timeout=8s'],
  'authenticated : statement_timeout = 8s dans pg_roles.rolconfig');

-- 2. Posé pour toutes les bases (setdatabase = 0), pas pour une base nommée.
select ok(
  exists (
    select 1
    from pg_catalog.pg_db_role_setting s
    join pg_catalog.pg_roles r on r.oid = s.setrole
    where r.rolname = 'anon'
      and s.setdatabase = 0
      and 'statement_timeout=3s' = any (s.setconfig)),
  'anon : réglage valable pour toutes les bases');

select ok(
  exists (
    select 1
    from pg_catalog.pg_db_role_setting s
    join pg_catalog.pg_roles r on r.oid = s.setrole
    where r.rolname = 'authenticated'
      and s.setdatabase = 0
      and 'statement_timeout=8s' = any (s.setconfig)),
  'authenticated : réglage valable pour toutes les bases');

-- 3. Pas de délai d'inactivité en transaction (voir l'en-tête de la migration).
select is(
  pg_temp.role_settings('anon', 'idle_in_transaction_session_timeout'),
  '{}'::text[],
  'anon : aucun idle_in_transaction_session_timeout');

select is(
  pg_temp.role_settings('authenticated', 'idle_in_transaction_session_timeout'),
  '{}'::text[],
  'authenticated : aucun idle_in_transaction_session_timeout');

select * from finish();
rollback;
