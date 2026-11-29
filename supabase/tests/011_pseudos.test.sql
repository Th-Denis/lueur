-- =============================================================================
-- Tests du pseudo (pgTAP), domaine public.pseudo et unicité :
-- ASCII minuscule, chiffres, « _ » et « - », 3 à 30 caractères, commençant et
-- finissant par une lettre ou un chiffre (ADR 0008). Pourquoi si strict : le
-- pseudo sert à inviter un proche (étape 4) ; un sosie Unicode ou une variante
-- de casse permettrait d'usurper son identité.
--
-- Les cas sont testés par public.set_pseudo, seul chemin d'écriture du pseudo,
-- appelée par l'action serveur (service_role) : premier choix, puis
-- modification. Droits, gel et limitation de débit : 018_set_pseudo.
-- Utilisateurs fictifs : A (aaaa…) et B (bbbb…). Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(22);

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b@example.test');
-- Profils sans pseudo, comme à la fin de l'inscription.
insert into public.profiles (user_id, timezone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Europe/Paris');

-- Tente de donner ce pseudo à A, puis annule (sous-transaction) pour que
-- chaque cas accepté laisse la place au suivant, compteur de débit compris.
-- Renvoie NULL si le pseudo est accepté, sinon le code SQLSTATE.
create function pg_temp.try_pseudo(p_pseudo text)
returns text
language plpgsql
as $$
begin
  begin
    perform public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', p_pseudo);
    raise exception using errcode = 'P0001', message = 'accepté';
  exception
    when sqlstate 'P0001' then return null;
    when others then return sqlstate;
  end;
end;
$$;
grant execute on function pg_temp.try_pseudo(text) to service_role;

set local role service_role;

-- -----------------------------------------------------------------------------
-- Longueur
-- -----------------------------------------------------------------------------

select is(pg_temp.try_pseudo('ab'), '23514', 'un pseudo de 2 caractères est refusé');
select is(pg_temp.try_pseudo('abc'), null, 'un pseudo de 3 caractères est accepté');
select is(pg_temp.try_pseudo(repeat('a', 30)), null, 'un pseudo de 30 caractères est accepté');
select is(pg_temp.try_pseudo(repeat('a', 31)), '23514', 'un pseudo de 31 caractères est refusé');
select is(pg_temp.try_pseudo(''), '23514', 'un pseudo vide est refusé');

-- -----------------------------------------------------------------------------
-- Tiret et tiret bas : permis à l'intérieur, interdits en bordure
-- -----------------------------------------------------------------------------

select is(pg_temp.try_pseudo('a-b'), null, 'un tiret à l''intérieur est accepté');
select is(pg_temp.try_pseudo('a_b'), null, 'un tiret bas à l''intérieur est accepté');
select is(pg_temp.try_pseudo('-abc'), '23514', 'un pseudo commençant par un tiret est refusé');
select is(pg_temp.try_pseudo('abc-'), '23514', 'un pseudo finissant par un tiret est refusé');
select is(pg_temp.try_pseudo('_abc'), '23514', 'un pseudo commençant par un tiret bas est refusé');
select is(pg_temp.try_pseudo('abc_'), '23514', 'un pseudo finissant par un tiret bas est refusé');
select is(pg_temp.try_pseudo('007'), null, 'un pseudo fait de chiffres est accepté');

-- -----------------------------------------------------------------------------
-- Caractères hors de l'alphabet permis
-- -----------------------------------------------------------------------------

select is(pg_temp.try_pseudo('élodie'), '23514', 'un pseudo accentué (élodie) est refusé');
-- « аlice » commence par U+0430 (a cyrillique), visuellement identique à « alice ».
select is(pg_temp.try_pseudo(U&'\0430lice'), '23514', 'un homoglyphe cyrillique (а de аlice) est refusé');
select is(pg_temp.try_pseudo(U&'b\0435a'), '23514', 'un homoglyphe cyrillique au milieu (е de bеa) est refusé');
select is(pg_temp.try_pseudo('Alice'), '23514', 'une majuscule est refusée');
select is(pg_temp.try_pseudo('a b'), '23514', 'une espace est refusée');
select is(pg_temp.try_pseudo('a.b'), '23514', 'un point est refusé');
-- Piège classique des expressions régulières : « $ » qui accepterait un saut
-- de ligne final.
select is(pg_temp.try_pseudo(E'alice\n'), '23514', 'un saut de ligne final est refusé');

-- -----------------------------------------------------------------------------
-- Unicité et modification
-- -----------------------------------------------------------------------------

select public.set_pseudo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'alice');

select throws_ok(
  $$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice') $$,
  '23505', null,
  'un pseudo déjà pris par un autre compte est refusé au premier choix'
);
select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bea');

-- Changer un pseudo déjà choisi exige un appareil vérifié (voir 018) : B en
-- reçoit un, enregistré et vérifié par le propriétaire de la base.
reset role;
insert into auth.sessions (id, user_id) values
  ('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
select set_config('request.jwt.claims', '{"session_id":"b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Ordinateur de B', 'web',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
select set_config('request.jwt.claims', '', true);
select public.mark_device_verified('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
set local role service_role;

select throws_ok(
  $$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'alice', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  '23505', null,
  'prendre le pseudo d''un autre compte par modification est refusé'
);
select throws_ok(
  $$ select public.set_pseudo('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', U&'\0430lice', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1') $$,
  '23514', null,
  'la règle du pseudo s''applique aussi à la modification'
);

reset role;

select * from finish();

rollback;
