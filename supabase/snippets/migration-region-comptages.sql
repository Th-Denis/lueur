-- Comptages de contrôle du déménagement vers la région Paris
-- (docs/deploiement/migration-region-paris.md).
--
-- À exécuter sur l'ANCIEN puis sur le NOUVEAU projet (psql ou SQL Editor) :
-- les deux résultats doivent être identiques, ligne pour ligne. Une ligne
-- par table de Lueur, plus les tables de Supabase Auth et Storage dont Lueur
-- dépend. Aucune donnée n'est lue : seulement des nombres.
--
-- Pourquoi une requête générée (`query_to_xml`) : la liste des tables de
-- `public`, `private` et `audit` suit les migrations sans avoir à la tenir à
-- jour ici.

with tables as (
  select table_schema, table_name
  from information_schema.tables
  where table_type = 'BASE TABLE'
    and (
      table_schema in ('public', 'private', 'audit')
      or (table_schema, table_name) in (
        ('auth', 'users'),
        ('auth', 'identities'),
        ('auth', 'mfa_factors'),
        ('auth', 'sessions'),
        ('auth', 'refresh_tokens'),
        ('storage', 'objects')
      )
    )
)
select
  table_schema || '.' || table_name as table_name,
  (xpath(
    '/row/n/text()',
    query_to_xml(format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')
  ))[1]::text::bigint as row_count
from tables
order by 1;
