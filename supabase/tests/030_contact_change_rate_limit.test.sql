-- =============================================================================
-- Tests de la limite de débit des changements de contacts (pgTAP), migration
-- 20261130110000_contact_change_rate_limit (étape 4b, relecture de sécurité
-- 4b, N1) :
--   - règle : par IP, 200 opérations par 24 h, verrou d'1 h doublé à chaque
--     récidive, plafonné à 24 h ; règle par identifiant déclarée (invariant du
--     test 007) mais inaccessible aux enveloppes ;
--   - enveloppes : consume_auth_attempt, record_auth_attempt et
--     auth_attempt_retry_after acceptent ('contact_change', 'ip') ;
--     clear_auth_attempts le refuse (un succès ne rouvre pas une limite par
--     IP) ; le sujet 'identifier' est refusé partout (22023, message neutre) ;
--   - séquence réelle : 199 opérations sans verrou, la 200e permise et
--     verrouillante (1 h), la 201e refusée sans comptage ; récidive : 2 h ;
--     plafond de 24 h ; compteurs distincts par IP ;
--   - droits : anon et authenticated ne peuvent pas consommer ce compteur.
--
-- Les listes fermées, vérifiées sur toutes les valeurs de l'enum, sont dans
-- 022 ; l'existence d'une règle pour chaque couple dans 007. Transaction
-- annulée.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(17);

-- Empreinte fictive d'IP n° p_n (32 octets).
create function pg_temp.ip(p_n integer)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_n), 2, '0'), 32), 'hex');
$$;
grant execute on function pg_temp.ip(integer) to anon, authenticated, service_role;

-- Consomme p_count tentatives pour l'IP n° p_n ; renvoie le nombre de refus
-- et la dernière fin de verrouillage renvoyée.
create function pg_temp.consume_many(p_n integer, p_count integer)
returns table (refused integer, last_locked_until timestamptz)
language plpgsql
as $$
declare
  v_row record;
begin
  refused := 0;
  for i in 1..p_count loop
    select * into v_row from public.consume_auth_attempt('contact_change', 'ip', pg_temp.ip(p_n));
    if not v_row.allowed then
      refused := refused + 1;
    end if;
    last_locked_until := v_row.locked_until;
  end loop;
  return next;
end;
$$;
grant execute on function pg_temp.consume_many(integer, integer) to service_role;

-- -----------------------------------------------------------------------------
-- Règle
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('contact_change', 'ip') $$,
  $$ values (200, interval '24 hours', interval '1 hour', interval '24 hours') $$,
  'contact_change par IP : 200 par 24 h, verrou d''1 h doublé, plafond 24 h'
);
select results_eq(
  $$ select max_attempts, window_length, base_lockout, max_lockout
     from private.auth_attempt_policy('contact_change', 'identifier') $$,
  $$ values (200, interval '24 hours', interval '1 hour', interval '24 hours') $$,
  'contact_change par identifiant : règle déclarée (invariant), mêmes valeurs'
);

-- -----------------------------------------------------------------------------
-- Droits : anon et authenticated
-- -----------------------------------------------------------------------------

set local role anon;
select throws_ok($$ select * from public.consume_auth_attempt('contact_change', 'ip', pg_temp.ip(1)) $$,
  '42501', null, 'anon ne peut pas consommer le compteur contact_change');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
select throws_ok($$ select * from public.consume_auth_attempt('contact_change', 'ip', pg_temp.ip(1)) $$,
  '42501', null, 'authenticated ne peut pas consommer le compteur contact_change');
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- Liste fermée (service_role)
-- -----------------------------------------------------------------------------

set local role service_role;
select is(public.auth_attempt_retry_after('contact_change', 'ip', pg_temp.ip(9)), null::timestamptz,
  'auth_attempt_retry_after accepte (contact_change, ip)');
select throws_ok($$ select * from public.consume_auth_attempt('contact_change', 'identifier', pg_temp.ip(9)) $$,
  '22023', 'paramètres invalides', 'consume_auth_attempt refuse (contact_change, identifier), message neutre');
select throws_ok($$ select public.record_auth_attempt('contact_change', 'identifier', pg_temp.ip(9)) $$,
  '22023', 'paramètres invalides', 'record_auth_attempt refuse (contact_change, identifier)');
select throws_ok($$ select public.clear_auth_attempts('contact_change', 'ip', pg_temp.ip(9)) $$,
  '22023', 'paramètres invalides', 'clear_auth_attempts refuse (contact_change, ip) : un succès ne rouvre pas la limite');
select throws_ok($$ select public.clear_auth_attempts('contact_change', 'identifier', pg_temp.ip(9)) $$,
  '22023', 'paramètres invalides', 'clear_auth_attempts refuse (contact_change, identifier)');

-- -----------------------------------------------------------------------------
-- Séquence réelle
-- -----------------------------------------------------------------------------

select results_eq('select * from pg_temp.consume_many(1, 199)',
  $$ values (0, null::timestamptz) $$,
  '199 opérations en 24 h : toutes permises, aucun verrou');
select results_eq($$ select allowed, locked_until from public.consume_auth_attempt('contact_change', 'ip', pg_temp.ip(1)) $$,
  $$ values (true, now() + interval '1 hour') $$,
  'la 200e est permise et verrouille l''IP 1 h');
select results_eq($$ select allowed, locked_until from public.consume_auth_attempt('contact_change', 'ip', pg_temp.ip(1)) $$,
  $$ values (false, now() + interval '1 hour') $$,
  'la 201e est refusée, sans allonger le verrou');
select is(public.auth_attempt_retry_after('contact_change', 'ip', pg_temp.ip(2)), null::timestamptz,
  'une autre IP n''est pas touchée');
reset role;

select is(
  (select attempt_count from private.auth_attempts
   where action = 'contact_change' and subject_kind = 'ip' and subject_hash = pg_temp.ip(1)),
  0, 'le refus n''a rien compté (compteur remis à zéro au verrouillage, inchangé ensuite)');

-- Récidive : verrou échu, 200 nouvelles opérations → 2 h.
update private.auth_attempts
set locked_until = now() - interval '1 second', last_attempt_at = now() - interval '1 hour'
where action = 'contact_change' and subject_hash = pg_temp.ip(1);
set local role service_role;
select results_eq('select * from pg_temp.consume_many(1, 200)',
  $$ values (0, now() + interval '2 hours') $$,
  'récidive : la 200e opération suivante verrouille 2 h (doublement)');
reset role;

-- Récidives nombreuses : plafond de 24 h.
update private.auth_attempts
set locked_until = now() - interval '1 second', last_attempt_at = now() - interval '1 hour', lockout_count = 10
where action = 'contact_change' and subject_hash = pg_temp.ip(1);
set local role service_role;
select results_eq('select * from pg_temp.consume_many(1, 200)',
  $$ values (0, now() + interval '24 hours') $$,
  'le verrou est plafonné à 24 h');
reset role;

select is(
  (select count(*) from private.auth_attempts where action = 'contact_change' and subject_kind = 'identifier'),
  0::bigint, 'aucun compteur contact_change par identifiant n''a pu être créé par une enveloppe');

select * from finish();

rollback;
