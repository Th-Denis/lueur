-- =============================================================================
-- Tests de private.auth_attempts (pgTAP) : table inaccessible aux rôles de
-- l'API, fonctions réservées à service_role, verrouillage progressif,
-- nouvelle fenêtre, oubli après 24 h, effacement après succès et purge.
--
-- Le passage du temps est simulé en reculant les dates du compteur (écriture
-- directe du propriétaire de la table). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(16);

-- Empreintes fictives (32 octets) : un email et une adresse IP.
create temporary table subject as
  select decode(repeat('11', 32), 'hex') as email_hash, decode(repeat('22', 32), 'hex') as ip_hash;
grant select on subject to service_role;

-- Compte n échecs d'affilée et renvoie la fin de verrouillage la plus tardive.
-- Pourquoi une boucle : un appel dans une jointure latérale pourrait n'être
-- évalué qu'une fois.
create function pg_temp.record_failures(p_count integer, p_hash bytea)
returns timestamptz
language plpgsql
as $$
declare
  v_result timestamptz;
  v_latest timestamptz;
begin
  for i in 1..p_count loop
    v_result := private.record_auth_attempt('sign_in', 'identifier', p_hash);
    v_latest := greatest(v_latest, v_result);
  end loop;
  return v_latest;
end;
$$;

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------

select ok(
  not has_table_privilege('anon', 'private.auth_attempts', 'select')
    and not has_table_privilege('authenticated', 'private.auth_attempts', 'select')
    and not has_table_privilege('service_role', 'private.auth_attempts', 'select')
    and not has_table_privilege('service_role', 'private.auth_attempts', 'delete'),
  'aucun rôle de l''API n''accède directement aux compteurs'
);

select function_privs_are(
  'private', 'record_auth_attempt',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'authenticated', array[]::text[],
  'authenticated ne peut pas compter de tentative'
);

select function_privs_are(
  'private', 'record_auth_attempt',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'service_role', array['EXECUTE'],
  'service_role compte les tentatives'
);

select is(
  (select count(*) from unnest(enum_range(null::private.auth_attempt_action)) as a,
                        unnest(enum_range(null::private.auth_attempt_subject)) as s,
                        lateral private.auth_attempt_policy(a, s) as p
   where p.max_attempts > 0),
  (select count(*) from unnest(enum_range(null::private.auth_attempt_action)) as a,
                        unnest(enum_range(null::private.auth_attempt_subject)) as s),
  'chaque opération a une règle pour chaque nature de sujet'
);

-- -----------------------------------------------------------------------------
-- Verrouillage progressif (connexion, identifiant : 5 échecs par 15 min)
-- -----------------------------------------------------------------------------

set local role service_role;

select is(
  (select pg_temp.record_failures(4, email_hash) from subject),
  null,
  'les 4 premiers échecs ne verrouillent pas'
);

select is(
  (select private.record_auth_attempt('sign_in', 'identifier', email_hash) from subject),
  now() + interval '1 minute',
  'le 5e échec verrouille 1 minute'
);

select is(
  (select private.auth_attempt_retry_after('sign_in', 'identifier', email_hash) from subject),
  now() + interval '1 minute',
  'le verrouillage en cours est visible avant de tenter'
);

select is(
  (select private.record_auth_attempt('sign_in', 'identifier', email_hash) from subject),
  now() + interval '1 minute',
  'une tentative pendant le verrouillage n''est pas comptée et ne le prolonge pas'
);

select is(
  (select private.auth_attempt_retry_after('sign_in', 'identifier', ip_hash) from subject),
  null,
  'les compteurs d''identifiant et d''IP sont distincts'
);

reset role;
-- Fin du verrouillage.
update private.auth_attempts set locked_until = now() - interval '1 second', last_attempt_at = now() - interval '1 minute';
set local role service_role;

select is(
  (select pg_temp.record_failures(5, email_hash) from subject),
  now() + interval '2 minutes',
  'la récidive double la durée du verrouillage (2 minutes)'
);

reset role;
-- Récidives successives : le verrouillage est plafonné à 1 heure.
update private.auth_attempts set lockout_count = 10, locked_until = null;
set local role service_role;

select is(
  (select pg_temp.record_failures(5, email_hash) from subject),
  now() + interval '1 hour',
  'le verrouillage est plafonné à 1 heure'
);

reset role;
-- 24 h sans tentative ni verrouillage : l'historique est oublié.
update private.auth_attempts
set locked_until = now() - interval '24 hours', last_attempt_at = now() - interval '25 hours', attempt_count = 4;
set local role service_role;

select is(
  (select private.record_auth_attempt('sign_in', 'identifier', email_hash) from subject),
  null,
  '24 h après la dernière tentative et la fin du dernier verrouillage, les échecs et verrouillages passés sont oubliés'
);

select is(
  (select private.auth_attempt_retry_after('sign_in', 'identifier', email_hash) from subject),
  null,
  'aucun verrouillage après l''oubli'
);

-- -----------------------------------------------------------------------------
-- Effacement, validation et purge
-- -----------------------------------------------------------------------------

select lives_ok(
  $$ select private.clear_auth_attempts('sign_in', 'identifier', email_hash) from subject $$,
  'le compteur d''un identifiant s''efface après une connexion réussie'
);

select throws_ok(
  $$ select private.record_auth_attempt('sign_in', 'ip', '\x01'::bytea) $$,
  '22023', null,
  'une empreinte qui ne fait pas 32 octets est refusée'
);

select private.record_auth_attempt('sign_up', 'ip', ip_hash) from subject;
reset role;
update private.auth_attempts set last_attempt_at = now() - interval '25 hours';
set local role service_role;

select is(
  private.purge_auth_attempts(),
  1::bigint,
  'la purge supprime les compteurs inactifs depuis 24 h'
);

reset role;

select * from finish();

rollback;
