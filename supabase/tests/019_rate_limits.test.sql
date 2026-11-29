-- =============================================================================
-- Tests des limites de fréquence N4 (pgTAP) :
--   - au plus 10 NOUVEAUX appareils par 24 h glissantes et par compte, en plus
--     du plafond de 20 actifs : les révoqués comptent, les appareils créés
--     il y a plus de 24 h non ; bornes exactes ;
--   - verrou du profil avant comptage, contre deux insertions concurrentes
--     (garde-fou sur la définition : pgTAP ne joue qu'une session) ;
--   - au plus une nouvelle demande de fuseau par heure : annuler ou revenir au
--     fuseau en vigueur reste libre, redemander la même valeur reste sans
--     effet, annuler ne remet pas le compteur à zéro ; bornes exactes.
--
-- Utilisateurs fictifs : D (dddd…) avec 13 sessions, A (aaaa…) pour le fuseau.
-- Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(16);

insert into auth.users (id, email) values
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd@example.test'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test');
insert into public.profiles (user_id, timezone) values
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Europe/Paris'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris');

-- Session n° p_n de D : 0d000000-0000-4000-8000-0000000000nn.
create function pg_temp.session_of_d(p_n integer)
returns uuid
language sql
immutable
as $$
  select ('0d000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
$$;
grant execute on function pg_temp.session_of_d(integer) to authenticated;

insert into auth.sessions (id, user_id)
select pg_temp.session_of_d(n), 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' from generate_series(1, 13) as n;

-- D enregistre, sur sa session n° p_n, l'appareil « D<p_n> ».
create function pg_temp.register_device_of_d(p_n integer)
returns void
language plpgsql
as $$
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'role', 'authenticated',
                      'session_id', pg_temp.session_of_d(p_n))::text,
    true
  );
  insert into public.devices (user_id, name, platform, session_id)
  values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'D' || p_n, 'web', pg_temp.session_of_d(p_n));
end;
$$;
grant execute on function pg_temp.register_device_of_d(integer) to authenticated;

-- -----------------------------------------------------------------------------
-- Nouveaux appareils : 10 par 24 h glissantes
-- -----------------------------------------------------------------------------

set local role authenticated;
select lives_ok($$ select pg_temp.register_device_of_d(n) from generate_series(1, 10) as n $$,
  '10 nouveaux appareils en 24 h sont acceptés');
select throws_ok($$ select pg_temp.register_device_of_d(11) $$, '23514', null,
  'le 11e nouvel appareil en 24 h est refusé, bien que le plafond de 20 actifs ne soit pas atteint');

-- Révoquer un appareil ne libère pas de place : la limite compte les
-- créations, pas les appareils actifs.
select set_config(
  'request.jwt.claims',
  json_build_object('sub', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'role', 'authenticated',
                    'session_id', pg_temp.session_of_d(10))::text,
  true
);
update public.devices set revoked_at = now() where name = 'D10';
select throws_ok($$ select pg_temp.register_device_of_d(11) $$, '23514', null,
  'révoquer un appareil ne permet pas d''en créer un 11e dans les 24 h (les révoqués comptent)');
reset role;

-- Le temps passe (propriétaire de la base, triggers désactivés : created_at
-- est immuable par set_updated_at) : D1 date de 24 h et 1 s, D2 d'exactement
-- 24 h moins 1 s.
alter table public.devices disable trigger apply_rules;
alter table public.devices disable trigger set_updated_at;
update public.devices set created_at = now() - interval '24 hours 1 second' where name = 'D1';
update public.devices set created_at = now() - interval '24 hours' + interval '1 second' where name = 'D2';
alter table public.devices enable trigger set_updated_at;
alter table public.devices enable trigger apply_rules;

set local role authenticated;
select lives_ok($$ select pg_temp.register_device_of_d(11) $$,
  'un appareil créé il y a plus de 24 h ne compte plus : un nouvel appareil est accepté');
select throws_ok($$ select pg_temp.register_device_of_d(12) $$, '23514', null,
  'un appareil créé il y a 24 h moins 1 s compte encore');
reset role;

select is(
  (select count(*) from audit.audit_log
   where action = 'device_registered' and actor_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
  11::bigint,
  'seuls les appareils acceptés sont journalisés'
);

-- Garde-fou sur la définition du trigger : le comptage est précédé d'un verrou
-- de ligne sur le profil (deux transactions simultanées ne peuvent pas compter
-- 19 appareils chacune et en créer 21). La concurrence elle-même ne se teste
-- pas dans une seule session pgTAP.
select ok(
  pg_get_functiondef('private.devices_apply_rules()'::regprocedure)
    ~ 'from public\.profiles as p where p\.user_id = new\.user_id for no key update',
  'le trigger des appareils verrouille le profil (FOR NO KEY UPDATE) avant de compter'
);

-- -----------------------------------------------------------------------------
-- Fuseau : une nouvelle demande par heure
-- -----------------------------------------------------------------------------

-- Recule de p_ago la dernière demande de A (et son échéance, liée par CHECK).
create function pg_temp.age_request_of_a(p_ago interval)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles
  set timezone_requested_at = timezone_requested_at - p_ago,
      timezone_effective_at = timezone_effective_at - p_ago
  where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

-- Appareil vérifié de A : modifier son profil l'exige (N3).
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);

select lives_ok($$ update public.profiles set timezone_pending = 'Asia/Tokyo' $$,
  'une première demande de changement de fuseau est acceptée');
select throws_ok($$ update public.profiles set timezone_pending = 'America/New_York' $$, '23514', null,
  'une 2e demande (autre fuseau) dans l''heure est refusée');
select lives_ok($$ update public.profiles set timezone_pending = 'Asia/Tokyo' $$,
  'redemander la même valeur dans l''heure reste sans effet et sans erreur');
select lives_ok($$ update public.profiles set timezone_pending = 'Europe/Paris' $$,
  'revenir au fuseau en vigueur (annulation) reste libre dans l''heure');
select throws_ok($$ update public.profiles set timezone_pending = 'America/New_York' $$, '23514', null,
  'annuler puis redemander dans l''heure est refusé (la date de demande survit à l''annulation)');

-- Une heure moins une seconde, puis une heure exactement.
select set_config('request.jwt.claims', '', true);
reset role;
select pg_temp.age_request_of_a(interval '1 hour' - interval '1 second');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
select throws_ok($$ update public.profiles set timezone_pending = 'America/New_York' $$, '23514', null,
  'une heure moins une seconde après la dernière demande, une nouvelle demande est encore refusée');
reset role;
select pg_temp.age_request_of_a(interval '1 second');
set local role authenticated;
select lives_ok($$ update public.profiles set timezone_pending = 'America/New_York' $$,
  'une heure exactement après la dernière demande, une nouvelle demande est acceptée');
select lives_ok($$ update public.profiles set timezone_pending = null $$,
  'annuler juste après une demande reste libre');
reset role;

select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_requested' and target_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  2::bigint,
  'seules les demandes acceptées sont journalisées'
);

select * from finish();

rollback;
