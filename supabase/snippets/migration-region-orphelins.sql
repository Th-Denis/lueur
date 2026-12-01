-- Références orphelines après le déménagement vers la région Paris
-- (docs/deploiement/migration-region-paris.md, étape 5).
--
-- Pourquoi : la restauration se fait avec `session_replication_role =
-- replica`, qui coupe aussi la vérification des clés étrangères (elles
-- reposent sur des triggers internes). Des lignes de Lueur pourraient donc
-- pointer vers une ligne absente sans qu'aucune erreur ne soit levée (par
-- exemple vers une table d'Auth exclue de l'export).
--
-- À exécuter sur le NOUVEAU projet, après la purge des sessions : chaque
-- ligne donne une clé étrangère de `public`, `private` ou `audit` et son
-- nombre de lignes orphelines ; toutes doivent valoir 0. Aucune donnée n'est
-- lue : seulement des nombres.

with foreign_keys as (
  select
    c.conname,
    c.conrelid::regclass as child,
    c.confrelid::regclass as parent,
    (
      select string_agg(
        format('c.%I = p.%I', ca.attname, pa.attname), ' and ' order by k.ordinality
      )
      from unnest(c.conkey, c.confkey) with ordinality as k(child_column, parent_column, ordinality)
      join pg_attribute as ca on ca.attrelid = c.conrelid and ca.attnum = k.child_column
      join pg_attribute as pa on pa.attrelid = c.confrelid and pa.attnum = k.parent_column
    ) as join_condition,
    (
      select string_agg(format('c.%I is not null', ca.attname), ' and ')
      from unnest(c.conkey) as k(child_column)
      join pg_attribute as ca on ca.attrelid = c.conrelid and ca.attnum = k.child_column
    ) as not_null_condition
  from pg_constraint as c
  join pg_namespace as n on n.oid = c.connamespace
  where c.contype = 'f'
    and n.nspname in ('public', 'private', 'audit')
)
select
  child::text || ' → ' || parent::text || ' (' || conname || ')' as foreign_key,
  (xpath(
    '/row/n/text()',
    query_to_xml(
      format(
        'select count(*) as n from %s as c where %s and not exists (select 1 from %s as p where %s)',
        child, not_null_condition, parent, join_condition
      ),
      false, true, ''
    )
  ))[1]::text::bigint as orphan_rows
from foreign_keys
order by 1;
