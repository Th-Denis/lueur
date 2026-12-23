-- Références orphelines après une restauration (ADR 0055), une ligne par clé
-- étrangère : toutes doivent valoir 0. La restauration coupe la vérification des
-- clés étrangères (session_replication_role = replica) ; ceci la remplace.
-- Seulement des nombres, aucune donnée lue.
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
