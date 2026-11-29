-- =============================================================================
-- Tests complémentaires de private.auth_attempts (pgTAP) :
--   - fonctions refusées à authenticated et anon (droits et appel réel) ;
--   - inscription et réinitialisation : 3 tentatives par heure et par
--     identifiant, 10 par IP, verrouillage d'1 h doublé à chaque récidive et
--     plafonné à 24 h (inscription) ou 1 h (réinitialisation, N2) ;
--   - lien magique : plafond de 1 h par identifiant (un tiers ne retarde pas
--     plus la connexion d'un compte), 24 h par IP ;
--   - oubli d'un compteur seulement 24 h après sa dernière tentative ET la fin
--     de son dernier verrouillage (un verrou de 24 h ne s'annule pas lui-même) ;
--   - IP, identifiant et opération comptés indépendamment ;
--   - bornes exactes de la fenêtre de comptage et de la fin du verrouillage ;
--   - purge sans effet sur un compteur encore verrouillé ou actif depuis
--     moins de 24 h ; effacement limité au sujet visé.
--
-- Le passage du temps est simulé en reculant les dates du compteur (écriture
-- directe du propriétaire de la table). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(42);

-- Empreinte fictive n° p_n : 32 octets identiques.
create function pg_temp.h(p_n integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), 32), 'hex');
$$;

-- Compte p_count tentatives d'affilée et renvoie la fin de verrouillage la
-- plus tardive. Pourquoi une boucle : un appel dans une jointure latérale
-- pourrait n'être évalué qu'une fois.
create function pg_temp.record_attempts(
  p_action private.auth_attempt_action,
  p_kind private.auth_attempt_subject,
  p_hash bytea,
  p_count integer
)
returns timestamptz
language plpgsql
as $$
declare
  v_latest timestamptz;
begin
  for i in 1..p_count loop
    v_latest := greatest(v_latest, private.record_auth_attempt(p_action, p_kind, p_hash));
  end loop;
  return v_latest;
end;
$$;

-- Simule la fin d'un verrouillage (en tant que propriétaire de la table) :
-- verrou expiré il y a une seconde, dernière tentative il y a p_ago.
create function pg_temp.expire_lock(
  p_action private.auth_attempt_action,
  p_kind private.auth_attempt_subject,
  p_hash bytea,
  p_ago interval
)
returns void
language sql
as $$
  update private.auth_attempts
  set locked_until = now() - interval '1 second', last_attempt_at = now() - p_ago
  where action = p_action and subject_kind = p_kind and subject_hash = p_hash;
$$;

-- -----------------------------------------------------------------------------
-- Droits : authenticated et anon
-- -----------------------------------------------------------------------------

select function_privs_are('private', 'auth_attempt_retry_after',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'authenticated', array[]::text[], 'authenticated ne consulte pas un verrouillage');
select function_privs_are('private', 'auth_attempt_retry_after',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'anon', array[]::text[], 'anon ne consulte pas un verrouillage');
select function_privs_are('private', 'record_auth_attempt',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'anon', array[]::text[], 'anon ne compte pas de tentative');
select function_privs_are('private', 'clear_auth_attempts',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''efface pas un compteur');
select function_privs_are('private', 'clear_auth_attempts',
  array['private.auth_attempt_action', 'private.auth_attempt_subject', 'bytea'],
  'anon', array[]::text[], 'anon n''efface pas un compteur');
select function_privs_are('private', 'purge_auth_attempts', array[]::text[],
  'authenticated', array[]::text[], 'authenticated ne purge pas les compteurs');
select function_privs_are('private', 'purge_auth_attempts', array[]::text[],
  'anon', array[]::text[], 'anon ne purge pas les compteurs');

-- Appels réels par un utilisateur connecté (qui a USAGE sur private) : un
-- compte malveillant ne peut ni effacer son propre verrouillage ni bloquer
-- un tiers. (anon : voir 008_anon_access, appel de chaque fonction.)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok(
  $$ select private.auth_attempt_retry_after('sign_in', 'identifier', pg_temp.h(1)) $$,
  '42501', null, 'authenticated ne peut pas appeler auth_attempt_retry_after');
select throws_ok(
  $$ select private.record_auth_attempt('sign_in', 'identifier', pg_temp.h(1)) $$,
  '42501', null, 'authenticated ne peut pas appeler record_auth_attempt');
select throws_ok(
  $$ select private.clear_auth_attempts('sign_in', 'identifier', pg_temp.h(1)) $$,
  '42501', null, 'authenticated ne peut pas appeler clear_auth_attempts');
select throws_ok(
  $$ select private.purge_auth_attempts() $$,
  '42501', null, 'authenticated ne peut pas appeler purge_auth_attempts');
reset role;

-- -----------------------------------------------------------------------------
-- Inscription, identifiant : 3 par heure, 1 h doublée, plafond 24 h
-- -----------------------------------------------------------------------------

set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(1), 2), null,
  'inscription : les 2 premières tentatives pour un identifiant ne verrouillent pas');
select is(private.record_auth_attempt('sign_up', 'identifier', pg_temp.h(1)), now() + interval '1 hour',
  'inscription : la 3e tentative dans l''heure verrouille l''identifiant 1 h');
select is(private.auth_attempt_retry_after('sign_up', 'identifier', pg_temp.h(1)), now() + interval '1 hour',
  'inscription : le verrouillage est visible avant de tenter');
reset role;

select pg_temp.expire_lock('sign_up', 'identifier', pg_temp.h(1), interval '1 hour');
set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(1), 3), now() + interval '2 hours',
  'inscription : la première récidive verrouille 2 h (doublement)');
reset role;

select pg_temp.expire_lock('sign_up', 'identifier', pg_temp.h(1), interval '2 hours');
set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(1), 3), now() + interval '4 hours',
  'inscription : la deuxième récidive verrouille 4 h');
reset role;

-- 6e verrouillage : 1 h × 2^5 = 32 h, plafonné à 24 h.
select pg_temp.expire_lock('sign_up', 'identifier', pg_temp.h(1), interval '4 hours');
update private.auth_attempts set lockout_count = 5
where action = 'sign_up' and subject_kind = 'identifier' and subject_hash = pg_temp.h(1);
set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(1), 3), now() + interval '24 hours',
  'inscription : le verrouillage est plafonné à 24 h (32 h calculées)');
reset role;

-- Récidive très ancienne en nombre : l'exposant borné n'entraîne aucun débordement.
select pg_temp.expire_lock('sign_up', 'identifier', pg_temp.h(1), interval '1 hour');
update private.auth_attempts set lockout_count = 1000000
where action = 'sign_up' and subject_kind = 'identifier' and subject_hash = pg_temp.h(1);
set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(1), 3), now() + interval '24 hours',
  'inscription : un très grand nombre de récidives reste plafonné à 24 h, sans débordement');

-- -----------------------------------------------------------------------------
-- Réinitialisation du mot de passe et IP
-- -----------------------------------------------------------------------------

select is(pg_temp.record_attempts('password_reset', 'identifier', pg_temp.h(2), 2), null,
  'réinitialisation : 2 demandes pour un identifiant ne verrouillent pas');
select is(private.record_auth_attempt('password_reset', 'identifier', pg_temp.h(2)), now() + interval '1 hour',
  'réinitialisation : la 3e demande dans l''heure verrouille l''identifiant 1 h');
reset role;
select pg_temp.expire_lock('password_reset', 'identifier', pg_temp.h(2), interval '1 hour');
set local role service_role;
select is(pg_temp.record_attempts('password_reset', 'identifier', pg_temp.h(2), 3), now() + interval '1 hour',
  'réinitialisation : la récidive reste à 1 h (2 h calculées, plafond de 1 h : un tiers ne retarde pas plus)');
reset role;
select pg_temp.expire_lock('password_reset', 'identifier', pg_temp.h(2), interval '1 hour');
update private.auth_attempts set lockout_count = 10
where action = 'password_reset' and subject_kind = 'identifier' and subject_hash = pg_temp.h(2);
set local role service_role;
select is(pg_temp.record_attempts('password_reset', 'identifier', pg_temp.h(2), 3), now() + interval '1 hour',
  'réinitialisation : le verrouillage par identifiant est plafonné à 1 h, même après de nombreuses récidives');
select is(pg_temp.record_attempts('password_reset', 'ip', pg_temp.h(13), 10), now() + interval '1 hour',
  'réinitialisation : le verrouillage par IP est aussi plafonné à 1 h');

select is(pg_temp.record_attempts('sign_up', 'ip', pg_temp.h(3), 9), null,
  'inscription : 9 tentatives depuis une IP ne verrouillent pas');
select is(private.record_auth_attempt('sign_up', 'ip', pg_temp.h(3)), now() + interval '1 hour',
  'inscription : la 10e tentative depuis une IP la verrouille 1 h');

-- -----------------------------------------------------------------------------
-- Indépendance des compteurs (même empreinte pour l'IP et l'identifiant)
-- -----------------------------------------------------------------------------

select is(pg_temp.record_attempts('password_reset', 'ip', pg_temp.h(4), 9), null,
  'indépendance : 9 demandes depuis l''IP n° 4');
select is(pg_temp.record_attempts('password_reset', 'identifier', pg_temp.h(4), 2), null,
  'indépendance : les tentatives de l''IP ne comptent pas pour l''identifiant de même empreinte');
select is(private.record_auth_attempt('password_reset', 'identifier', pg_temp.h(4)), now() + interval '1 hour',
  'indépendance : l''identifiant se verrouille à sa propre 3e tentative');
select is(private.auth_attempt_retry_after('password_reset', 'ip', pg_temp.h(4)), null,
  'indépendance : le verrouillage de l''identifiant ne verrouille pas l''IP');
select is(private.auth_attempt_retry_after('sign_up', 'identifier', pg_temp.h(4)), null,
  'indépendance : le verrouillage d''une opération ne s''étend pas aux autres');

-- -----------------------------------------------------------------------------
-- Bornes exactes
-- -----------------------------------------------------------------------------

select pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(5), 2);
select pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(6), 2);
reset role;
-- h(5) : fenêtre ouverte il y a 1 h moins 1 s (encore en cours) ;
-- h(6) : fenêtre ouverte il y a exactement 1 h (échue).
update private.auth_attempts set window_started_at = now() - interval '1 hour' + interval '1 second'
where action = 'sign_up' and subject_hash = pg_temp.h(5);
update private.auth_attempts set window_started_at = now() - interval '1 hour'
where action = 'sign_up' and subject_hash = pg_temp.h(6);
set local role service_role;
select is(private.record_auth_attempt('sign_up', 'identifier', pg_temp.h(5)), now() + interval '1 hour',
  'fenêtre : une seconde avant sa fin, les tentatives précédentes comptent encore');
select is(private.record_auth_attempt('sign_up', 'identifier', pg_temp.h(6)), null,
  'fenêtre : à sa fin exacte, une nouvelle fenêtre commence');
reset role;

-- h(5) : verrou qui expire exactement maintenant.
update private.auth_attempts set locked_until = now()
where action = 'sign_up' and subject_hash = pg_temp.h(5);
set local role service_role;
select is(private.auth_attempt_retry_after('sign_up', 'identifier', pg_temp.h(5)), null,
  'verrouillage : à son échéance exacte, le sujet n''est plus verrouillé');

-- -----------------------------------------------------------------------------
-- Effacement et purge
-- -----------------------------------------------------------------------------

select private.clear_auth_attempts('password_reset', 'identifier', pg_temp.h(4));
reset role;
select results_eq(
  $$ select action::text, subject_kind::text from private.auth_attempts where subject_hash = pg_temp.h(4) $$,
  $$ values ('password_reset', 'ip') $$,
  'l''effacement ne touche que le sujet visé (le compteur de l''IP de même empreinte reste)'
);

-- h(7) : inactif depuis 25 h mais encore verrouillé (cas défensif) ;
-- h(8) : dernière tentative il y a exactement 24 h, jamais verrouillé ;
-- h(9) : inactif depuis 25 h et non verrouillé ;
-- h(12) : inactif depuis 30 h, verrou terminé il y a 1 h seulement.
set local role service_role;
select private.record_auth_attempt('magic_link', 'identifier', pg_temp.h(n)) from generate_series(7, 9) as n;
select private.record_auth_attempt('magic_link', 'identifier', pg_temp.h(12));
reset role;
update private.auth_attempts set last_attempt_at = now() - interval '25 hours', locked_until = now() + interval '1 hour'
where subject_hash = pg_temp.h(7);
update private.auth_attempts set last_attempt_at = now() - interval '24 hours'
where subject_hash = pg_temp.h(8);
update private.auth_attempts set last_attempt_at = now() - interval '25 hours'
where subject_hash = pg_temp.h(9);
update private.auth_attempts set last_attempt_at = now() - interval '30 hours', locked_until = now() - interval '1 hour'
where subject_hash = pg_temp.h(12);

set local role service_role;
select is(private.purge_auth_attempts(), 2::bigint,
  'la purge supprime les compteurs dont la dernière tentative et le dernier verrou datent de 24 h ou plus');
select is(private.auth_attempt_retry_after('magic_link', 'identifier', pg_temp.h(7)), now() + interval '1 hour',
  'la purge est sans effet sur un compteur encore verrouillé');
reset role;
select results_eq(
  $$ select subject_hash from private.auth_attempts where subject_hash in (pg_temp.h(7), pg_temp.h(8), pg_temp.h(9))
     order by subject_hash $$,
  $$ values (pg_temp.h(7)) $$,
  'après la purge, le compteur encore verrouillé reste ; celui inactif depuis exactement 24 h est purgé'
);

select ok(
  exists (select 1 from private.auth_attempts where subject_hash = pg_temp.h(12)),
  'la purge épargne un compteur dont le verrou a pris fin il y a moins de 24 h, même sans tentative depuis 30 h'
);

-- -----------------------------------------------------------------------------
-- Oubli : dernière tentative ET fin du dernier verrouillage
-- -----------------------------------------------------------------------------

-- h(10) : 6e verrouillage de 24 h (plafond de sign_up) qui vient de finir ;
-- dernière tentative il y a 24 h et 1 s. Avant la correction, l'historique
-- était oublié et la récidive repartait d'1 h.
insert into private.auth_attempts (action, subject_kind, subject_hash, lockout_count, locked_until, last_attempt_at)
values ('sign_up', 'identifier', pg_temp.h(10), 6, now() - interval '1 second', now() - interval '24 hours 1 second');
-- h(11) : même historique, mais verrou terminé depuis exactement 24 h.
insert into private.auth_attempts (action, subject_kind, subject_hash, lockout_count, locked_until, last_attempt_at)
values ('sign_up', 'identifier', pg_temp.h(11), 6, now() - interval '24 hours', now() - interval '48 hours');

set local role service_role;
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(10), 3), now() + interval '24 hours',
  'oubli : un verrou de 24 h qui vient de finir n''efface pas l''historique, la récidive reste à 24 h');
select is(pg_temp.record_attempts('sign_up', 'identifier', pg_temp.h(11), 3), now() + interval '1 hour',
  'oubli : 24 h après la fin du dernier verrou, l''historique est oublié et le verrou repart d''1 h');
reset role;

-- -----------------------------------------------------------------------------
-- Lien magique : 1 h par identifiant, 24 h par IP
-- -----------------------------------------------------------------------------

-- Nombreuses récidives passées, dernier verrou terminé à l'instant.
insert into private.auth_attempts (action, subject_kind, subject_hash, lockout_count, locked_until, last_attempt_at)
values ('magic_link', 'identifier', pg_temp.h(14), 10, now() - interval '1 second', now() - interval '1 hour'),
       ('magic_link', 'ip', pg_temp.h(15), 10, now() - interval '1 second', now() - interval '1 hour');
set local role service_role;
select is(pg_temp.record_attempts('magic_link', 'identifier', pg_temp.h(14), 3), now() + interval '1 hour',
  'lien magique : le verrouillage par identifiant est plafonné à 1 h, même après de nombreuses récidives');
select is(pg_temp.record_attempts('magic_link', 'ip', pg_temp.h(15), 10), now() + interval '24 hours',
  'lien magique : le verrouillage par IP reste plafonné à 24 h');
reset role;

select * from finish();

rollback;
