-- =============================================================================
-- Tests de audit.audit_log (pgTAP) : aucun accès pour les rôles de l'API,
-- écriture par private.record_audit_event uniquement, ajout seul (UPDATE,
-- DELETE et TRUNCATE refusés, même au propriétaire), purge des seules lignes
-- arrivées au terme de leur conservation, date imposée par le serveur (trigger
-- set_created_at, même pour le propriétaire).
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(13);

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------

select ok(
  not has_table_privilege('anon', 'audit.audit_log', 'select')
    and not has_table_privilege('authenticated', 'audit.audit_log', 'select')
    and not has_table_privilege('authenticated', 'audit.audit_log', 'insert')
    and not has_table_privilege('service_role', 'audit.audit_log', 'select')
    and not has_table_privilege('service_role', 'audit.audit_log', 'insert'),
  'aucun rôle de l''API ne lit ni n''écrit directement le journal'
);

select function_privs_are(
  'private', 'record_audit_event', array['audit.audit_action', 'uuid', 'uuid', 'bytea'],
  'authenticated', array[]::text[],
  'authenticated ne peut pas écrire dans le journal'
);

select function_privs_are(
  'private', 'record_audit_event', array['audit.audit_action', 'uuid', 'uuid', 'bytea'],
  'service_role', array['EXECUTE'],
  'service_role écrit dans le journal par la fonction dédiée'
);

-- -----------------------------------------------------------------------------
-- Écriture par service_role
-- -----------------------------------------------------------------------------

set local role service_role;
select isnt(
  private.record_audit_event('sign_in_failed', null, null, decode(repeat('ab', 32), 'hex')),
  null,
  'service_role journalise un échec de connexion (IP hachée, sans acteur)'
);
select throws_ok(
  'select * from audit.audit_log',
  '42501', null,
  'service_role ne peut pas relire le journal'
);
select throws_ok(
  $$ select private.record_audit_event('sign_in_failed', null, null, '\x01'::bytea) $$,
  '23514', null,
  'une empreinte d''IP qui ne fait pas 32 octets est refusée'
);
reset role;

-- -----------------------------------------------------------------------------
-- Ajout seul
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ update audit.audit_log set action = 'sign_in_succeeded' $$,
  '42501', null,
  'UPDATE est refusé, même au propriétaire de la table'
);

select throws_ok(
  'delete from audit.audit_log',
  '42501', null,
  'DELETE d''une ligne récente est refusé, même au propriétaire de la table'
);

select throws_ok(
  'truncate audit.audit_log',
  '42501', null,
  'TRUNCATE est refusé, même au propriétaire de la table'
);

-- -----------------------------------------------------------------------------
-- Purge
-- -----------------------------------------------------------------------------

-- Même le propriétaire de la table ne choisit pas la date d'un événement.
insert into audit.audit_log (id, action, created_at)
values ('0e000000-0000-7000-8000-0000000000aa', 'sign_out', now() - interval '2 years');
select is(
  (select created_at from audit.audit_log where id = '0e000000-0000-7000-8000-0000000000aa'),
  now(),
  'une date fournie à l''insertion est remplacée par l''heure du serveur, même pour le propriétaire'
);

-- Une ligne ancienne est insérée par le propriétaire de la table, trigger
-- set_created_at désactivé le temps de l'arrange (transaction annulée), pour
-- simuler le passage du temps.
alter table audit.audit_log disable trigger set_created_at;
insert into audit.audit_log (action, created_at)
values ('sign_out', now() - private.audit_retention() - interval '1 day');
alter table audit.audit_log enable trigger set_created_at;

set local role service_role;
select is(
  private.purge_audit_log(),
  1::bigint,
  'la purge supprime les seules lignes plus anciennes que la conservation'
);
select is(
  private.purge_audit_log(),
  0::bigint,
  'la purge est idempotente'
);
reset role;

select is(
  (select count(*) from audit.audit_log where action = 'sign_in_failed'),
  1::bigint,
  'les lignes récentes sont conservées'
);

select * from finish();

rollback;
