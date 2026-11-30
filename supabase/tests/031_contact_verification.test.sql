-- =============================================================================
-- Tests de la vérification signée des clés d'un contact (pgTAP), migration
-- 20261130120000_contact_verification (étape 4c) :
--   - structure : trois colonnes NULL de public.contacts, clé étrangère
--     composite (contact_id, verified_key_id) → user_keys (user_id, id) en
--     ON DELETE NO ACTION, clé candidate user_keys_user_id_id_key, trigger
--     apply_rules, fonction SECURITY DEFINER ;
--   - droits : EXECUTE pour service_role seul (déclaré, et appel réel refusé
--     à authenticated ; anon : 008) ; aucune écriture directe de la table
--     (authenticated, service_role) ; lecture des nouvelles colonnes par le
--     droit de table d'authenticated ;
--   - contraintes : signature de 63 ou 65 octets, vérification partielle,
--     jeu d'un autre compte (refusé par la clé étrangère) ; trigger : relation
--     immuable, verified_at imposé ;
--   - fonction : arguments (22023 neutre), appareil non vérifié ou session
--     d'un autre compte (42501 générique, rien écrit), succès (ligne, journal,
--     ligne inverse intacte), jeu remplacé, jeu d'un autre compte, jeu
--     inconnu et absence de relation (false, sans distinction, sans journal),
--     écrasement, verrou de la paire ; rotation des clés du contact ;
--   - RLS : le propriétaire lit sa vérification depuis un appareil vérifié ;
--     le contact ne la voit pas ; un appareil non vérifié ne voit rien ;
--   - suppression : un jeu vérifié n'est pas supprimable seul (23503) ;
--     retrait du contact ; suppression du compte du contact sans erreur de
--     clé étrangère.
--
-- Comptes fictifs : identifiant = md5('user:' || nom)::uuid, session =
-- md5('session:' || code)::uuid (comme 029). alice (propriétaire), bea et
-- chloe (contacts d'alice), dan (sans relation avec alice). Transaction
-- annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(84);

-- -----------------------------------------------------------------------------
-- Arrange (propriétaire de la base)
-- -----------------------------------------------------------------------------

create function pg_temp.u(p_name text)
returns uuid
language sql
immutable
as $$
  select md5('user:' || p_name)::uuid;
$$;
grant execute on function pg_temp.u(text) to authenticated, service_role;

create function pg_temp.s(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('session:' || p_code)::uuid;
$$;
grant execute on function pg_temp.s(text) to authenticated, service_role;

-- Jeu de clés fictif : identifiant lisible ('kb' → jeu actif de bea…).
create function pg_temp.k(p_code text)
returns uuid
language sql
immutable
as $$
  select md5('key:' || p_code)::uuid;
$$;
grant execute on function pg_temp.k(text) to authenticated, service_role;

-- Signature fictive de 64 octets (ou de la taille demandée), octet répété.
create function pg_temp.sig(p_byte integer, p_length integer default 64)
returns bytea
language sql
immutable
as $$
  select decode(repeat(lpad(to_hex(p_byte), 2, '0'), p_length), 'hex');
$$;
grant execute on function pg_temp.sig(integer, integer) to authenticated, service_role;

-- Session liée à un appareil (vérifié ou non) du compte.
create function pg_temp.add_session(p_name text, p_code text, p_verified boolean)
returns void
language plpgsql
as $$
begin
  insert into auth.sessions (id, user_id) values (pg_temp.s(p_code), pg_temp.u(p_name));
  perform set_config('request.jwt.claims', json_build_object('session_id', pg_temp.s(p_code))::text, true);
  insert into public.devices (user_id, name, platform, session_id)
  values (pg_temp.u(p_name), 'Appareil', 'web', pg_temp.s(p_code));
  perform set_config('request.jwt.claims', '', true);
  if p_verified then
    perform public.mark_device_verified(pg_temp.u(p_name), pg_temp.s(p_code));
  end if;
end;
$$;

create function pg_temp.act_as(p_name text, p_code text)
returns void
language sql
as $$
  select set_config(
    'request.jwt.claims',
    json_build_object('sub', pg_temp.u(p_name), 'role', 'authenticated', 'session_id', pg_temp.s(p_code))::text,
    true
  );
$$;

-- Jeu de clés : octets dérivés du code (uniques), remplacé ou non.
create function pg_temp.add_keys(p_name text, p_code text, p_superseded boolean)
returns void
language plpgsql
as $$
begin
  insert into public.user_keys (id, user_id, enc_public_key, sign_public_key)
  values (pg_temp.k(p_code), pg_temp.u(p_name),
          sha256(convert_to('enc:' || p_code, 'UTF8')), sha256(convert_to('sign:' || p_code, 'UTF8')));
  if p_superseded then
    update public.user_keys set superseded_at = now() where id = pg_temp.k(p_code);
  end if;
end;
$$;

-- État de vérification d'une ligne, lisible en une valeur.
create function pg_temp.verification(p_owner text, p_contact text)
returns text
language sql
stable
security definer
as $$
  select concat_ws(',', coalesce(c.verified_key_id::text, '-'),
                   coalesce(encode(c.verification_signature, 'hex'), '-'),
                   coalesce(c.verified_at::text, '-'))
  from public.contacts as c
  where c.owner_id = pg_temp.u(p_owner) and c.contact_id = pg_temp.u(p_contact);
$$;

-- Nombre d'événements contact_verified d'un couple (acteur, cible).
create function pg_temp.verified_events(p_owner text, p_contact text)
returns bigint
language sql
stable
security definer
as $$
  select count(*) from audit.audit_log as l
  where l.action::text = 'contact_verified'
    and l.actor_id = pg_temp.u(p_owner) and l.target_id = pg_temp.u(p_contact);
$$;

-- Verrou consultatif de la paire non orientée tenu par la session (clé
-- recalculée indépendamment de private.lock_contact_pair, comme 029).
create function pg_temp.pair_lock_held(p_a text, p_b text)
returns boolean
language sql
stable
as $$
  with k as (
    select hashtextextended(
      'contact_pair:' || least(pg_temp.u(p_a), pg_temp.u(p_b))::text
        || ':' || greatest(pg_temp.u(p_a), pg_temp.u(p_b))::text, 0) as key
  )
  select exists (
    select 1 from pg_locks as l, k
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid::text::bigint = ((k.key >> 32) & 4294967295)
      and l.objid::text::bigint = (k.key & 4294967295)
  );
$$;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.u(n), n || '@example.test', now()
from unnest(array['alice', 'bea', 'chloe', 'dan']) as n;
insert into public.profiles (user_id, pseudo, timezone)
select pg_temp.u(n), n, 'Europe/Paris'
from unnest(array['alice', 'bea', 'chloe', 'dan']) as n;

-- alice1 : appareil vérifié ; alice2 : appareil non vérifié.
select pg_temp.add_session('alice', 'alice1', true);
select pg_temp.add_session('alice', 'alice2', false);
select pg_temp.add_session(n, n || '1', true) from unnest(array['bea', 'chloe', 'dan']) as n;

-- Clés : bea a un jeu remplacé (kb0) et un jeu actif (kb) ; les autres un jeu actif.
select pg_temp.add_keys('alice', 'ka', false);
select pg_temp.add_keys('bea', 'kb0', true);
select pg_temp.add_keys('bea', 'kb', false);
select pg_temp.add_keys('chloe', 'kc', false);
select pg_temp.add_keys('dan', 'kd', false);

-- Relations : alice–bea et alice–chloe (dan n'est le contact de personne).
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('alice'), pg_temp.u('bea')), (pg_temp.u('bea'), pg_temp.u('alice')),
  (pg_temp.u('alice'), pg_temp.u('chloe')), (pg_temp.u('chloe'), pg_temp.u('alice'));

-- -----------------------------------------------------------------------------
-- 1. Structure
-- -----------------------------------------------------------------------------

select col_type_is('public', 'contacts', 'verified_key_id', 'uuid', 'contacts.verified_key_id est un uuid');
select col_type_is('public', 'contacts', 'verification_signature', 'bytea',
  'contacts.verification_signature est un bytea');
select col_type_is('public', 'contacts', 'verified_at', 'timestamp with time zone',
  'contacts.verified_at est un timestamptz');
select col_is_null('public', 'contacts', 'verified_key_id', 'contacts.verified_key_id accepte NULL (non vérifié)');
select col_is_null('public', 'contacts', 'verification_signature',
  'contacts.verification_signature accepte NULL (non vérifié)');
select col_is_null('public', 'contacts', 'verified_at', 'contacts.verified_at accepte NULL (non vérifié)');
select ok(
  exists (
    select 1 from pg_constraint as c
    where c.conname = 'contacts_contact_id_verified_key_id_fkey'
      and c.conrelid = 'public.contacts'::regclass
      and c.confrelid = 'public.user_keys'::regclass
      and c.contype = 'f'
      and c.confdeltype = 'a'
      and (select array_agg(a.attname::text order by k.ord)
           from unnest(c.conkey) with ordinality as k (attnum, ord)
           join pg_attribute as a on a.attrelid = c.conrelid and a.attnum = k.attnum)
          = array['contact_id', 'verified_key_id']
      and (select array_agg(a.attname::text order by k.ord)
           from unnest(c.confkey) with ordinality as k (attnum, ord)
           join pg_attribute as a on a.attrelid = c.confrelid and a.attnum = k.attnum)
          = array['user_id', 'id']
  ),
  'clé étrangère composite (contact_id, verified_key_id) → user_keys (user_id, id), ON DELETE NO ACTION'
);
select ok(
  exists (
    select 1 from pg_constraint as c
    where c.conname = 'user_keys_user_id_id_key' and c.conrelid = 'public.user_keys'::regclass and c.contype = 'u'
  ),
  'clé candidate user_keys_user_id_id_key (UNIQUE (user_id, id))'
);
select has_trigger('public', 'contacts', 'apply_rules', 'trigger apply_rules sur public.contacts');
select ok(
  (select p.prosecdef and p.provolatile = 'v' from pg_proc as p
   where p.oid = 'public.set_contact_verification(uuid, uuid, uuid, uuid, bytea)'::regprocedure),
  'set_contact_verification : SECURITY DEFINER et VOLATILE'
);
select is(
  (select format_type(p.prorettype, null) from pg_proc as p
   where p.oid = 'public.set_contact_verification(uuid, uuid, uuid, uuid, bytea)'::regprocedure),
  'boolean',
  'set_contact_verification renvoie un booléen'
);
select ok(
  'contact_verified' = any (enum_range(null::audit.audit_action)::text[]),
  'audit.audit_action contient contact_verified'
);

-- -----------------------------------------------------------------------------
-- 2. Droits
-- -----------------------------------------------------------------------------

select function_privs_are('public', 'set_contact_verification', array['uuid', 'uuid', 'uuid', 'uuid', 'bytea'],
  'anon', array[]::text[], 'anon n''a pas EXECUTE sur set_contact_verification');
select function_privs_are('public', 'set_contact_verification', array['uuid', 'uuid', 'uuid', 'uuid', 'bytea'],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur set_contact_verification');
select function_privs_are('public', 'set_contact_verification', array['uuid', 'uuid', 'uuid', 'uuid', 'bytea'],
  'service_role', array['EXECUTE'], 'service_role a EXECUTE sur set_contact_verification');
select function_privs_are('private', 'contacts_apply_rules', array[]::text[],
  'authenticated', array[]::text[], 'authenticated n''a pas EXECUTE sur private.contacts_apply_rules (trigger)');
select function_privs_are('private', 'contacts_apply_rules', array[]::text[],
  'service_role', array[]::text[], 'service_role n''a pas EXECUTE sur private.contacts_apply_rules (trigger)');
select ok(
  has_column_privilege('authenticated', 'public.contacts', 'verified_key_id', 'SELECT')
    and has_column_privilege('authenticated', 'public.contacts', 'verification_signature', 'SELECT')
    and has_column_privilege('authenticated', 'public.contacts', 'verified_at', 'SELECT'),
  'authenticated peut sélectionner les colonnes de vérification (droit de table, filtré par la RLS)'
);
select ok(
  not has_table_privilege('authenticated', 'public.contacts', 'update, insert, delete, truncate')
    and not has_any_column_privilege('authenticated', 'public.contacts', 'update, insert'),
  'authenticated n''écrit pas public.contacts (ni table ni colonne)'
);
select ok(
  not has_table_privilege('service_role', 'public.contacts', 'select, update, insert, delete, truncate')
    and not has_any_column_privilege('service_role', 'public.contacts', 'select, update, insert'),
  'service_role n''a aucun droit direct sur public.contacts (écriture par la fonction seulement)'
);
select is_empty(
  $$ select policyname from pg_policies
     where schemaname = 'public' and tablename = 'contacts' and cmd <> 'SELECT' $$,
  'aucune politique d''écriture sur public.contacts'
);

-- Appels réels refusés à authenticated (anon : test 008).
select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'),
       pg_temp.k('kb'), pg_temp.sig(1)) $$,
  '42501', null, 'authenticated ne peut pas appeler set_contact_verification');
select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('kb'), verification_signature = pg_temp.sig(1),
       verified_at = now() where owner_id = pg_temp.u('alice') $$,
  '42501', null, 'authenticated ne se déclare pas vérifié en écrivant la table');
reset role;
select set_config('request.jwt.claims', '', true);

select is(pg_temp.verification('alice', 'bea'), '-,-,-', 'les refus n''ont rien écrit');

-- -----------------------------------------------------------------------------
-- 3. Contraintes et trigger (propriétaire de la base)
-- -----------------------------------------------------------------------------

select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('kb'), verification_signature = pg_temp.sig(1, 63)
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23514', null, 'signature de 63 octets refusée');
select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('kb'), verification_signature = pg_temp.sig(1, 65)
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23514', null, 'signature de 65 octets refusée');
select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('kb')
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23514', null, 'vérification partielle refusée : jeu sans signature');
select throws_ok(
  $$ update public.contacts set verification_signature = pg_temp.sig(1)
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23514', null, 'vérification partielle refusée : signature sans jeu');
-- À l'insertion (pas de trigger) : date seule.
select throws_ok(
  $$ insert into public.contacts (owner_id, contact_id, verified_at) values
       (pg_temp.u('bea'), pg_temp.u('chloe'), now()), (pg_temp.u('chloe'), pg_temp.u('bea'), null) $$,
  '23514', null, 'vérification partielle refusée à l''insertion : date sans jeu ni signature');
select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('kd'), verification_signature = pg_temp.sig(1)
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23503', null, 'jeu d''un autre compte (dan) refusé par la clé étrangère composite');
select throws_ok(
  $$ update public.contacts set verified_key_id = pg_temp.k('ka'), verification_signature = pg_temp.sig(1)
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '23503', null, 'jeu du propriétaire lui-même refusé : le jeu vérifié est celui du contact');
select throws_ok(
  $$ update public.contacts set created_at = created_at - interval '1 day'
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea') $$,
  '42501', null, 'trigger : la date de la relation ne change pas');
select throws_ok(
  $$ update public.contacts set contact_id = pg_temp.u('dan')
     where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('chloe') $$,
  '42501', null, 'trigger : une relation n''est pas réaffectée à un autre compte');

-- verified_at fourni (antidaté) : remplacé par l'heure du serveur.
update public.contacts
set verified_key_id = pg_temp.k('kb0'), verification_signature = pg_temp.sig(9), verified_at = now() - interval '1 year'
where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea');
select is(
  (select verified_at from public.contacts where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea')),
  now(),
  'trigger : verified_at est toujours l''heure du serveur (valeur antidatée remplacée)'
);
-- Effacement complet : verified_at remis à NULL par le trigger.
update public.contacts
set verified_key_id = null, verification_signature = null, verified_at = now()
where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea');
select is(pg_temp.verification('alice', 'bea'), '-,-,-',
  'trigger : sans vérification, verified_at est NULL (valeur fournie ignorée)');

-- -----------------------------------------------------------------------------
-- 4. Fonction : arguments, appareil, session
-- -----------------------------------------------------------------------------

set local role service_role;

select throws_ok(
  $$ select public.set_contact_verification(null, pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(1)) $$,
  '22023', 'paramètres invalides', 'p_user_id NULL : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), null, pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(1)) $$,
  '22023', 'paramètres invalides', 'p_session_id NULL : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), null, pg_temp.k('kb'), pg_temp.sig(1)) $$,
  '22023', 'paramètres invalides', 'p_contact_id NULL : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), null, pg_temp.sig(1)) $$,
  '22023', 'paramètres invalides', 'p_key_id NULL : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'), null) $$,
  '22023', 'paramètres invalides', 'p_signature NULL : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'),
       pg_temp.sig(1, 63)) $$,
  '22023', 'paramètres invalides', 'signature de 63 octets : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'),
       pg_temp.sig(1, 65)) $$,
  '22023', 'paramètres invalides', 'signature de 65 octets : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'),
       ''::bytea) $$,
  '22023', 'paramètres invalides', 'signature vide : 22023 neutre');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice2'), pg_temp.u('bea'), pg_temp.k('kb'),
       pg_temp.sig(1)) $$,
  '42501', 'opération non autorisée', 'appareil non vérifié : 42501 générique');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('bea1'), pg_temp.u('bea'), pg_temp.k('kb'),
       pg_temp.sig(1)) $$,
  '42501', 'opération non autorisée', 'session d''un autre compte : 42501 générique');
select throws_ok(
  $$ select public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('inconnue'), pg_temp.u('bea'), pg_temp.k('kb'),
       pg_temp.sig(1)) $$,
  '42501', 'opération non autorisée', 'session inexistante : 42501 générique');

reset role;

select results_eq(
  $$ select pg_temp.verification('alice', 'bea'), pg_temp.verified_events('alice', 'bea') $$,
  $$ values ('-,-,-', 0::bigint) $$,
  'arguments invalides et sessions refusées : rien écrit, rien journalisé'
);

-- -----------------------------------------------------------------------------
-- 5. Fonction : succès, refus silencieux, écrasement
-- -----------------------------------------------------------------------------

select ok(not pg_temp.pair_lock_held('alice', 'dan'), 'verrou de la paire {alice, dan} non tenu avant l''appel');

set local role service_role;
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(1)),
  true, 'succès : jeu actif du contact, true');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb0'), pg_temp.sig(2)),
  false, 'jeu remplacé du contact : false');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kc'), pg_temp.sig(2)),
  false, 'jeu actif d''un autre contact (chloe) : false');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('inconnu'), pg_temp.sig(2)),
  false, 'jeu inconnu : false');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('dan'), pg_temp.k('kd'), pg_temp.sig(2)),
  false, 'pas de relation (dan, jeu actif) : false, même réponse qu''un jeu non actif');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('alice'), pg_temp.k('ka'), pg_temp.sig(2)),
  false, 'soi-même : false');
reset role;

select ok(pg_temp.pair_lock_held('alice', 'dan'), 'verrou de la paire {alice, dan} pris, même sans relation');
select is(
  pg_temp.verification('alice', 'bea'),
  concat_ws(',', pg_temp.k('kb')::text, encode(pg_temp.sig(1), 'hex'), now()::text),
  'succès : jeu, signature et verified_at = now() enregistrés ; les refus suivants n''ont rien changé'
);
select is(pg_temp.verification('bea', 'alice'), '-,-,-', 'la ligne inverse (bea → alice) reste non vérifiée');
select is(pg_temp.verification('alice', 'chloe'), '-,-,-', 'les autres relations d''alice restent non vérifiées');
select results_eq(
  $$ select l.actor_id, l.target_id, l.ip_hash from audit.audit_log as l where l.action::text = 'contact_verified' $$,
  $$ values (pg_temp.u('alice'), pg_temp.u('bea'), null::bytea) $$,
  'journal : un seul contact_verified (acteur alice, cible bea), aucun pour les refus'
);
select is(
  (select count(*) from audit.audit_log
   where action::text like 'contact_%' and (actor_id = pg_temp.u('dan') or target_id = pg_temp.u('dan'))),
  0::bigint, 'aucun événement contact_* ne concerne dan (pas de relation)');

-- Écrasement : une nouvelle vérification remplace la précédente.
set local role service_role;
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(3)),
  true, 'nouvelle vérification du même jeu : true');
reset role;
select is(
  pg_temp.verification('alice', 'bea'),
  concat_ws(',', pg_temp.k('kb')::text, encode(pg_temp.sig(3), 'hex'), now()::text),
  'écrasement : la nouvelle signature remplace la précédente');
select is(pg_temp.verified_events('alice', 'bea'), 2::bigint, 'écrasement : un événement contact_verified par succès');

-- Vérification dans l'autre sens, indépendante.
set local role service_role;
select is(
  public.set_contact_verification(pg_temp.u('bea'), pg_temp.s('bea1'), pg_temp.u('alice'), pg_temp.k('ka'), pg_temp.sig(4)),
  true, 'bea vérifie alice : true (état propre à chaque sens)');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('chloe'), pg_temp.k('kc'), pg_temp.sig(5)),
  true, 'alice vérifie chloe : true');
reset role;
select is(
  pg_temp.verification('alice', 'bea'),
  concat_ws(',', pg_temp.k('kb')::text, encode(pg_temp.sig(3), 'hex'), now()::text),
  'la vérification de bea par alice est inchangée par celle d''alice par bea');

-- -----------------------------------------------------------------------------
-- 6. Lecture sous RLS
-- -----------------------------------------------------------------------------

select pg_temp.act_as('alice', 'alice1');
set local role authenticated;
select set_eq(
  $$ select contact_id, verified_key_id, verification_signature from public.contacts $$,
  $$ values (pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(3)), (pg_temp.u('chloe'), pg_temp.k('kc'), pg_temp.sig(5)) $$,
  'alice (appareil vérifié) lit ses propres vérifications'
);
reset role;

select pg_temp.act_as('bea', 'bea1');
set local role authenticated;
select set_eq(
  $$ select owner_id, contact_id, verified_key_id, verification_signature from public.contacts $$,
  $$ values (pg_temp.u('bea'), pg_temp.u('alice'), pg_temp.k('ka'), pg_temp.sig(4)) $$,
  'bea ne voit que sa propre ligne : rien de la vérification d''alice, même sans filtre'
);
select is_empty(
  $$ select 1 from public.contacts where owner_id = pg_temp.u('alice') $$,
  'bea ne lit pas la ligne d''alice, même en la visant'
);
reset role;

select pg_temp.act_as('alice', 'alice2');
set local role authenticated;
select is_empty(
  $$ select verified_key_id, verification_signature, verified_at from public.contacts $$,
  'appareil non vérifié : aucune ligne de contacts, donc aucune vérification'
);
reset role;

select pg_temp.act_as('dan', 'dan1');
set local role authenticated;
select is_empty(
  $$ select 1 from public.contacts $$,
  'un compte sans relation ne voit aucune vérification'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- -----------------------------------------------------------------------------
-- 7. Rotation des clés du contact
-- -----------------------------------------------------------------------------

-- bea remplace son jeu kb par kb2 (écriture directe du propriétaire de la
-- base, en attendant la fonction de rotation).
update public.user_keys set superseded_at = now() where id = pg_temp.k('kb');
select pg_temp.add_keys('bea', 'kb2', false);

select is(
  (select verified_key_id from public.contacts where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea')),
  pg_temp.k('kb'),
  'rotation : la vérification désigne toujours l''ancien jeu (le client voit « clés changées »)');

set local role service_role;
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb'), pg_temp.sig(6)),
  false, 'rotation : le jeu désormais remplacé n''est plus vérifiable (false)');
select is(
  public.set_contact_verification(pg_temp.u('alice'), pg_temp.s('alice1'), pg_temp.u('bea'), pg_temp.k('kb2'), pg_temp.sig(7)),
  true, 'rotation : le nouveau jeu actif est vérifiable (true)');
reset role;
select is(
  (select verified_key_id from public.contacts where owner_id = pg_temp.u('alice') and contact_id = pg_temp.u('bea')),
  pg_temp.k('kb2'), 'rotation : la vérification désigne le nouveau jeu');

-- -----------------------------------------------------------------------------
-- 8. Suppressions
-- -----------------------------------------------------------------------------

-- Un jeu vérifié ne disparaît pas seul (hors suppression du compte).
select throws_ok(
  $$ delete from public.user_keys where id = pg_temp.k('kc') $$,
  '23503', null, 'un jeu vérifié par un contact n''est pas supprimable seul (ON DELETE NO ACTION)');
select lives_ok(
  $$ delete from public.user_keys where id = pg_temp.k('kb') $$,
  'un jeu remplacé qui n''est plus vérifié reste supprimable');

-- Retrait du contact vérifié : les deux lignes disparaissent avec la vérification.
set local role service_role;
select is(
  public.remove_contact(pg_temp.u('chloe'), pg_temp.s('chloe1'), pg_temp.u('alice')),
  true, 'retrait d''un contact vérifié : true');
reset role;
select is(
  (select count(*) from public.contacts where pg_temp.u('chloe') in (owner_id, contact_id)),
  0::bigint, 'retrait : les deux lignes (et la vérification) ont disparu');
select lives_ok(
  $$ delete from public.user_keys where id = pg_temp.k('kc') $$,
  'après le retrait, le jeu de chloe n''est plus référencé');

-- Suppression du compte du contact (bea) dont le jeu actif est vérifié par
-- alice : les cascades (jeux de bea, lignes de contacts) sont faites dans la
-- même instruction, la clé étrangère NO ACTION est vérifiée à la fin.
select lives_ok(
  $$ delete from auth.users where id = pg_temp.u('bea') $$,
  'suppression du compte du contact vérifié : aucune erreur de clé étrangère');
select results_eq(
  $$ select (select count(*) from public.contacts where pg_temp.u('bea') in (owner_id, contact_id)),
            (select count(*) from public.user_keys where user_id = pg_temp.u('bea')),
            pg_temp.verified_events('alice', 'bea') $$,
  $$ values (0::bigint, 0::bigint, 3::bigint) $$,
  'suppression du compte : lignes de contacts et jeux de bea supprimés, le journal survit'
);

-- Suppression du compte du PROPRIÉTAIRE d'une vérification (dan vérifie
-- alice) : sa ligne disparaît par owner_id.
insert into public.contacts (owner_id, contact_id) values
  (pg_temp.u('dan'), pg_temp.u('alice')), (pg_temp.u('alice'), pg_temp.u('dan'));
set local role service_role;
select is(
  public.set_contact_verification(pg_temp.u('dan'), pg_temp.s('dan1'), pg_temp.u('alice'), pg_temp.k('ka'), pg_temp.sig(8)),
  true, 'dan vérifie alice : true');
reset role;
select lives_ok(
  $$ delete from auth.users where id = pg_temp.u('dan') $$,
  'suppression du compte du propriétaire d''une vérification : aucune erreur');

select * from finish();
rollback;
