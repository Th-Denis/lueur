-- =============================================================================
-- Tests des fuseaux horaires (pgTAP), specs section 5 « Fuseaux horaires » :
--   - fuseaux extrêmes UTC+14 (Pacific/Kiritimati) et UTC−12 (Etc/GMT+12) ;
--   - fuseau effectif avant et après l'échéance de 24 h, à la microseconde ;
--   - délai de 24 h réelles, y compris quand un changement d'heure tombe dans
--     ces 24 h (le délai ne doit pas devenir 23 h ou 25 h) ;
--   - passage à l'heure d'été et d'hiver d'Europe/Paris (derniers dimanches
--     de mars et d'octobre) tel que l'interprète la base tzdata du serveur ;
--   - nouvelle demande pendant un délai (le délai repart), même valeur
--     redemandée (pas de relance), retour au fuseau en vigueur (annulation) ;
--   - écriture directe de timezone ou timezone_effective_at ignorée, y compris
--     pour le propriétaire de la base.
--
-- Le passage du temps est simulé en déplaçant timezone_effective_at et
-- timezone_requested_at par rapport à now() (trigger désactivé le temps de
-- l'écriture), car now() est fixé au début de la transaction. Les demandes
-- successives sont espacées d'au moins une heure simulée : la limite d'une
-- demande par heure est testée dans 019_rate_limits. Aucune dépendance à l'heure réelle : tous
-- les résultats attendus sont exprimés par rapport à now() ou à des instants
-- UTC fixes. Transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(29);

-- Arrange : comptes fictifs.
--   A (aaaa…) : Europe/Paris, demandes successives ;
--   K (kkkk…) : Pacific/Kiritimati ; M (mmmm…) : Etc/GMT+12.
insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a@example.test'),
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'k@example.test'),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'm@example.test');

-- Ramène l'échéance de la demande en cours de A à now() + p_remaining
-- (valeur négative : échéance passée), et la date de demande 24 h plus tôt
-- (liées par CHECK). Simule le temps écoulé.
create function pg_temp.set_remaining_delay(p_remaining interval)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles
  set timezone_effective_at = now() + p_remaining,
      timezone_requested_at = now() + p_remaining - interval '24 hours'
  where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

-- Sans demande en cours : recule la date de la dernière demande de A de p_ago.
create function pg_temp.age_last_request(p_ago interval)
returns void
language plpgsql
as $$
begin
  alter table public.profiles disable trigger apply_timezone_rules;
  update public.profiles set timezone_requested_at = now() - p_ago
  where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  alter table public.profiles enable trigger apply_timezone_rules;
end;
$$;

-- Fuseau effectif actuel de A, par la fonction qui fait foi.
create function pg_temp.effective_timezone_of_a()
returns text
language sql
as $$
  select private.effective_timezone(timezone, timezone_pending, timezone_effective_at)
  from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
$$;

-- -----------------------------------------------------------------------------
-- Fuseaux extrêmes
-- -----------------------------------------------------------------------------

set local role authenticated;

select set_config('request.jwt.claims', '{"sub":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","role":"authenticated"}', true);
select lives_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Pacific/Kiritimati') $$,
  'UTC+14 (Pacific/Kiritimati) est accepté comme premier fuseau'
);

select set_config('request.jwt.claims', '{"sub":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","role":"authenticated"}', true);
select lives_ok(
  $$ insert into public.profiles (user_id, timezone)
     values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Etc/GMT+12') $$,
  'UTC−12 (Etc/GMT+12) est accepté comme premier fuseau'
);

select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
insert into public.profiles (user_id, timezone)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Europe/Paris');

-- Appareil vérifié de A : modifier son profil l'exige (N3).
reset role;
insert into auth.sessions (id, user_id) values
  ('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select set_config('request.jwt.claims', '{"session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}', true);
insert into public.devices (id, user_id, name, platform, session_id) values
  ('d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Ordinateur de A', 'web',
   'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
select public.mark_device_verified('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated","session_id":"a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"}',
  true
);

-- Un décalage fixe ignorerait l'heure d'été : seuls les noms IANA sont admis.
select throws_ok(
  $$ update public.profiles set timezone_pending = '+14:00' $$,
  '23514', null,
  'un décalage fixe (+14:00) est refusé : seul un nom IANA est admis'
);
select throws_ok(
  $$ update public.profiles set timezone_pending = 'UTC+14' $$,
  '23514', null,
  'une notation UTC+14 hors tzdata est refusée'
);

select lives_ok(
  $$ update public.profiles set timezone_pending = 'Pacific/Kiritimati' $$,
  'UTC+14 est accepté comme fuseau demandé'
);
-- Une heure plus tard (simulée), nouvelle demande.
reset role;
select pg_temp.set_remaining_delay(interval '23 hours');
set local role authenticated;
select lives_ok(
  $$ update public.profiles set timezone_pending = 'Etc/GMT+12' $$,
  'UTC−12 est accepté comme fuseau demandé'
);

reset role;

-- La base tzdata du serveur donne bien +14 h et −12 h (Etc/GMT+12 est UTC−12 :
-- le signe POSIX est inversé, piège classique).
select is(
  timezone('Pacific/Kiritimati', '2026-11-30 10:00:00+00'::timestamptz),
  '2026-12-01 00:00:00'::timestamp,
  'à 10:00 UTC le 30 novembre, il est déjà minuit le 1er décembre à Kiritimati (UTC+14)'
);
select is(
  timezone('Etc/GMT+12', '2026-12-01 12:00:00+00'::timestamptz),
  '2026-12-01 00:00:00'::timestamp,
  'à 12:00 UTC le 1er décembre, il n''est que minuit le 1er décembre en Etc/GMT+12 (UTC−12)'
);
select is(
  timezone('Pacific/Kiritimati', '2026-12-01 10:00:00+00'::timestamptz)
    - timezone('Etc/GMT+12', '2026-12-01 10:00:00+00'::timestamptz),
  interval '26 hours',
  'un même instant est vu avec 26 h d''écart entre UTC+14 et UTC−12'
);

-- -----------------------------------------------------------------------------
-- Échéance de 24 h, à la microseconde (A : Europe/Paris → Etc/GMT+12 demandé)
-- -----------------------------------------------------------------------------

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Europe/Paris', 'Etc/GMT+12', now() + interval '24 hours') $$,
  'la dernière demande court pour 24 h à partir de l''heure du serveur'
);

select pg_temp.set_remaining_delay(interval '1 microsecond');
select is(pg_temp.effective_timezone_of_a(), 'Europe/Paris',
  'une microseconde avant l''échéance (24 h moins 1 µs écoulées), l''ancien fuseau s''applique');

select pg_temp.set_remaining_delay(interval '0');
select is(pg_temp.effective_timezone_of_a(), 'Etc/GMT+12',
  'à l''échéance exacte (24 h écoulées), le nouveau fuseau s''applique');

select pg_temp.set_remaining_delay(interval '-1 day');
select is(pg_temp.effective_timezone_of_a(), 'Etc/GMT+12',
  'bien après l''échéance, le nouveau fuseau s''applique toujours');

-- La fonction ne lit que ses arguments et now() : vérification directe des bornes.
select is(private.effective_timezone('Europe/Paris', 'Asia/Tokyo', now() + interval '1 microsecond'),
  'Europe/Paris', 'effective_timezone : échéance future, fuseau en vigueur');
select is(private.effective_timezone('Europe/Paris', 'Asia/Tokyo', now()),
  'Asia/Tokyo', 'effective_timezone : échéance égale à now(), fuseau demandé');
select is(private.effective_timezone('Europe/Paris', null, null),
  'Europe/Paris', 'effective_timezone : sans demande, fuseau en vigueur');

-- -----------------------------------------------------------------------------
-- Nouvelle demande, même valeur, annulation
-- -----------------------------------------------------------------------------

-- Repart d'une demande non échue : Etc/GMT+12, échéance dans 1 h (23 h écoulées).
select pg_temp.set_remaining_delay(interval '1 hour');

set local role authenticated;
-- Même valeur redemandée : ni relance du délai ni nouvel événement.
update public.profiles set timezone_pending = 'Etc/GMT+12';
reset role;

select is(
  (select timezone_effective_at from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  now() + interval '1 hour',
  'redemander le fuseau déjà en attente ne relance pas le délai'
);
select is(
  (select count(*) from audit.audit_log
   where action = 'timezone_change_requested' and target_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  2::bigint,
  'redemander le fuseau déjà en attente n''est pas journalisé comme une nouvelle demande'
);

set local role authenticated;
-- Autre fuseau pendant le délai : le délai repart de zéro.
update public.profiles set timezone_pending = 'Asia/Tokyo';
reset role;

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Europe/Paris', 'Asia/Tokyo', now() + interval '24 hours') $$,
  'une nouvelle demande pendant un délai en cours fait repartir le délai de 24 h'
);
select is(pg_temp.effective_timezone_of_a(), 'Europe/Paris',
  'la nouvelle demande ne rend pas effectif le fuseau précédemment demandé');

set local role authenticated;
-- Retour au fuseau en vigueur : équivaut à une annulation.
update public.profiles set timezone_pending = 'Europe/Paris';
reset role;

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Europe/Paris', null::text, null::timestamptz) $$,
  'redemander le fuseau en vigueur annule la demande en cours'
);

-- Demande échue mais pas encore intégrée, puis nouvelle demande : le fuseau
-- échu devient le fuseau en vigueur et le nouveau délai court.
select pg_temp.age_last_request(interval '1 hour');
set local role authenticated;
update public.profiles set timezone_pending = 'Asia/Tokyo';
reset role;
select pg_temp.set_remaining_delay(interval '-1 second');
set local role authenticated;
update public.profiles set timezone_pending = 'Pacific/Kiritimati';
reset role;

select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at
     from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' $$,
  $$ values ('Asia/Tokyo', 'Pacific/Kiritimati', now() + interval '24 hours') $$,
  'après l''échéance, une nouvelle demande intègre le fuseau échu et ouvre un nouveau délai'
);

-- -----------------------------------------------------------------------------
-- Écriture directe ignorée après le premier réglage
-- -----------------------------------------------------------------------------

-- Même le propriétaire de la base (et donc toute fonction serveur future) ne
-- peut pas contourner le délai en écrivant timezone ou l'échéance.
update public.profiles set timezone = 'Etc/GMT+12'
where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
select is(
  (select timezone::text from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'Asia/Tokyo',
  'une écriture directe de timezone est ignorée, même par le propriétaire de la base'
);

update public.profiles set timezone_effective_at = now() - interval '1 day'
where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
select is(
  (select timezone_effective_at from public.profiles where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  now() + interval '24 hours',
  'avancer l''échéance à la main est ignoré, même par le propriétaire de la base'
);

-- À la création, une demande fournie d'emblée est ignorée (premier réglage seul).
insert into auth.users (id, email) values ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'e@example.test');
insert into public.profiles (user_id, timezone, timezone_pending, timezone_effective_at, timezone_requested_at)
values ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Europe/Paris', 'Asia/Tokyo', now() - interval '1 day',
        now() - interval '2 days');
select results_eq(
  $$ select timezone::text, timezone_pending::text, timezone_effective_at, timezone_requested_at
     from public.profiles where user_id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' $$,
  $$ values ('Europe/Paris', null::text, null::timestamptz, null::timestamptz) $$,
  'à la création, une demande, une échéance et une date de demande fournies sont ignorées'
);

-- -----------------------------------------------------------------------------
-- Changement d'heure : le délai est de 24 h réelles
-- -----------------------------------------------------------------------------

-- Europe/Paris, tzdata du serveur : heure d'été le dernier dimanche de mars
-- (28 mars 2027, 01:00 UTC : 02:00 → 03:00), heure d'hiver le dernier
-- dimanche d'octobre (31 octobre 2027, 01:00 UTC : 03:00 → 02:00).
select is(
  timezone('Europe/Paris', '2027-03-28 01:00:00+00'::timestamptz)
    - timezone('Europe/Paris', '2027-03-28 00:59:59+00'::timestamptz),
  interval '1 hour 1 second',
  'Europe/Paris passe à l''heure d''été le 28 mars 2027 à 01:00 UTC (02:00 → 03:00)'
);
select is(
  timezone('Europe/Paris', '2027-10-31 01:00:00+00'::timestamptz),
  '2027-10-31 02:00:00'::timestamp,
  'Europe/Paris passe à l''heure d''hiver le 31 octobre 2027 à 01:00 UTC (03:00 → 02:00)'
);

-- Le délai ne doit pas dépendre du fuseau de la session Postgres. Pour qu'un
-- changement d'heure tombe à coup sûr dans les 24 h qui suivent now(), quelle
-- que soit la date d'exécution, la session prend un fuseau POSIX construit à
-- la volée : heure standard UTC+0, heure d'été UTC+1 commençant dans 12 h.
-- Avec « + interval '1 day' » (jour civil) au lieu de « + 24 hours », le
-- délai ne durerait que 23 h dans ce fuseau.
select set_config(
  'timezone',
  format(
    'LST0LDT,%s/%s,%s/%s',
    extract(doy from (now() + interval '12 hours') at time zone 'UTC')::int - 1,
    to_char((now() + interval '12 hours') at time zone 'UTC', 'HH24:MI:SS'),
    (extract(doy from (now() + interval '12 hours') at time zone 'UTC')::int - 1 + 100) % 365,
    to_char((now() + interval '12 hours') at time zone 'UTC', 'HH24:MI:SS')
  ),
  true
);

select is(
  extract(epoch from (now() + interval '1 day')) - extract(epoch from now()),
  82800::numeric,
  'garde-fou du test : dans ce fuseau de session, un jour civil à partir de now() ne dure que 23 h'
);

-- La demande précédente (Kiritimati) a été faite « il y a » une heure.
select pg_temp.set_remaining_delay(interval '23 hours');
set local role authenticated;
update public.profiles set timezone_pending = 'Europe/Paris';
reset role;

select is(
  extract(epoch from (select timezone_effective_at from public.profiles
                      where user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))
    - extract(epoch from now()),
  86400::numeric,
  'une demande faite juste avant un changement d''heure prend effet 24 h réelles plus tard (ni 23 h ni 25 h)'
);

select * from finish();

rollback;
