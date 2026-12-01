-- =============================================================================
-- Migration 20261208090000_items_per_day
--
-- But (vue reçue unifiée, ADR 0026, D4) : au plus 5 photos PAR JOUR et par
-- calendrier, garanti en base. Le propriétaire peut sélectionner jusqu'à 5
-- photos d'un coup pour un même jour ; chacune reste un item (ses propres
-- clés et signatures, rien ne change au chiffrement). La base refuse la 6e.
--   1. private.max_items_per_day() : constante 5, écrite une seule fois, sur
--      le modèle de private.max_calendar_items() (200) ;
--   2. public.create_item : même signature, mêmes contrôles, plus un
--      comptage des items du calendrier dont reveal_local tombe le même jour
--      que p_reveal_local ; au-delà de 5 : 23514 « trop de photos ce
--      jour-là » (message distinct de « trop d'items », le plafond de 200) ;
--   3. commentaire de l'index items_calendar_id_reveal_local_idx : il sert
--      aussi ce comptage.
--
-- Le jour : reveal_local est une date FLOTTANTE (sans fuseau, seconde
-- entière, domaine public.reveal_local_timestamp) ; « le jour » d'une photo
-- est reveal_local::date, le même pour tous les destinataires quel que soit
-- leur fuseau. Aucune conversion de fuseau ici.
--
-- Pourquoi une PLAGE et non un cast : la requête de comptage s'écrit
-- `reveal_local >= début du jour and reveal_local < début du lendemain`
-- (bornes calculées une fois depuis p_reveal_local). Un prédicat
-- `reveal_local::date = p_reveal_local::date` ne pourrait pas utiliser
-- l'index (calendar_id, reveal_local) sur sa seconde colonne ; la plage, si :
-- Index Only Scan borné sur les deux colonnes (vérifié par EXPLAIN, test
-- 042). Aucun nouvel index.
--
-- Pourquoi sous le verrou du calendrier : create_item prend déjà le
-- calendrier en FOR NO KEY UPDATE avant tout comptage ; deux créations
-- concurrentes sur le même calendrier s'exécutent donc l'une après l'autre
-- et la seconde voit la première (READ COMMITTED : chaque instruction voit
-- les validations faites avant elle). Sans ce verrou, deux envois simultanés
-- pourraient tous deux voir 4 photos et en écrire 6.
--
-- Pourquoi TOUS les items comptent, en attente (pending) compris : un item
-- en attente est un envoi en cours ; ne pas le compter laisserait deux
-- sélections parallèles dépasser 5 avant leurs confirmations. Un envoi
-- ABANDONNÉ (jamais confirmé) occupe donc sa place jusqu'à sa purge par la
-- maintenance (private.purge_abandoned_items, migration 20261204090000 :
-- items pending depuis plus de 24 h, passage horaire), soit au plus environ
-- 25 h ; le propriétaire peut aussi le retirer lui-même (delete_item). Même
-- règle que le plafond de 200 (« en attente compris »).
--
-- Ordre des contrôles : le plafond de 200 d'abord (inchangé), puis celui du
-- jour, tous deux AVANT le compteur item_upload (une création refusée n'est
-- pas comptée), comme jusqu'ici.
--
-- Remplacement (public.replace_item_media) : inchangé. Il ne crée pas
-- d'item et reveal_local est immuable (trigger private.items_apply_rules :
-- 42501 si elle change) ; un remplacement ne peut donc ni ajouter une photo
-- à un jour ni en déplacer une (test 042).
-- Retrait (public.delete_item) : libère la place aussitôt (test 042).
-- Seul public.create_item insère dans public.items (aucun rôle de l'API n'a
-- INSERT) : le plafond n'a pas besoin d'un trigger.
--
-- Aucune signature publique ne change : CREATE OR REPLACE conserve les
-- droits de create_item (service_role seulement) ; database.types.ts ne
-- change pas.
--
-- Retour arrière : supabase/rollbacks/20261208090000_items_per_day.sql
-- (définition et commentaires d'avant, constante supprimée).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Constante : 5 photos par jour et par calendrier
-- -----------------------------------------------------------------------------

-- Pourquoi une fonction IMMUTABLE plutôt qu'un littéral dans create_item :
-- même forme que private.max_calendar_items() et max_calendar_recipients(),
-- une seule définition lisible par les tests. Interne : aucun EXECUTE.
create function private.max_items_per_day()
returns integer
language sql
immutable
parallel safe
set search_path = ''
as $$
  select 5;
$$;

comment on function private.max_items_per_day() is
  'Nombre maximal d''items par jour (reveal_local::date) et par calendrier, en attente compris : 5 (ADR 0026, '
  'D4). Interne (aucun EXECUTE).';

revoke all on function private.max_items_per_day() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. public.create_item : plafond par jour
-- -----------------------------------------------------------------------------

-- Création d'un item (envoi en deux temps, ADR 0015, temps 1) : l'item est
-- écrit en pending avec ses empreintes, ses tailles et TOUTES ses clés
-- (l'expéditeur et chaque destinataire actuel, ensemble exact), en une
-- transaction ; les deux fichiers chiffrés sont ensuite déposés par la route
-- du site PUT /api/item-media (ADR 0017), aux chemins exacts
-- (private.item_media_object_name, révision 1).
-- Identifiant fourni par le client (UUID v7, lié au chiffré et signé) ; déjà
-- pris : 22023. Plafonds : 200 items par calendrier, en attente compris
-- (23514 « trop d'items ») ; 5 items par jour (reveal_local::date) et par
-- calendrier, en attente compris (23514 « trop de photos ce jour-là », ADR
-- 0026, D4) ; 300 items créés ou remplacés par 24 h et par compte (compteur
-- item_upload, 23514), consommé juste avant l'écriture (une création refusée
-- plus tôt n'est pas comptée ; une erreur après annulerait le comptage avec
-- la transaction). reveal_local peut être passée : la case s'ouvre dès
-- l'envoi confirmé.
create or replace function public.create_item(
  p_user_id uuid,
  p_session_id uuid,
  p_calendar_id uuid,
  p_item_id uuid,
  p_reveal_local timestamp without time zone,
  p_media_type text,
  p_photo_hash bytea,
  p_thumbnail_hash bytea,
  p_photo_size bigint,
  p_thumbnail_size bigint,
  p_key_recipient_ids uuid[],
  p_wrapped_keys bytea[],
  p_key_signatures bytea[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  -- Bornes du jour de p_reveal_local, [00:00:00, 00:00:00 du lendemain) :
  -- calculées après la validation des arguments (p_reveal_local non NULL).
  v_day_start timestamp without time zone;
  v_day_end timestamp without time zone;
begin
  if p_user_id is null or p_session_id is null or p_calendar_id is null or p_item_id is null
    or p_reveal_local is null or p_media_type is null
    or p_photo_hash is null or p_thumbnail_hash is null or p_photo_size is null or p_thumbnail_size is null
    or not private.is_uuid_v7(p_item_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_reveal_local::public.reveal_local_timestamp,
            p_media_type::public.media_type,
            p_photo_hash::public.blake2b_256_digest,
            p_thumbnail_hash::public.blake2b_256_digest,
            p_photo_size::public.media_envelope_size,
            p_thumbnail_size::public.media_envelope_size;
  exception
    when check_violation or invalid_text_representation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  perform private.assert_item_key_arrays(
    p_key_recipient_ids, p_wrapped_keys, p_key_signatures, private.max_calendar_recipients() + 1
  );

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform 1
  from public.calendars as c
  where c.id = p_calendar_id and c.owner_id = p_user_id and c.deleted_at is null
  for no key update;

  if not found then
    raise exception 'calendrier introuvable' using errcode = 'no_data_found';
  end if;

  perform private.lock_calendar_recipient_contacts(p_calendar_id, p_user_id);

  if exists (select 1 from public.items as i where i.id = p_item_id) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if (select count(*) from public.items as i where i.calendar_id = p_calendar_id)
    >= private.max_calendar_items() then
    raise exception 'trop d''items' using errcode = 'check_violation';
  end if;

  -- Plafond par jour (ADR 0026, D4), sous le verrou du calendrier pris plus
  -- haut : les créations concurrentes du même calendrier sont sérialisées.
  -- Plage et non cast (reveal_local::date) : l'index
  -- items_calendar_id_reveal_local_idx est parcouru sur ses deux colonnes.
  -- date_trunc sur un timestamp sans fuseau : aucun fuseau en jeu.
  v_day_start := pg_catalog.date_trunc('day', p_reveal_local);
  v_day_end := v_day_start + interval '1 day';

  if (select count(*) from public.items as i
      where i.calendar_id = p_calendar_id
        and i.reveal_local >= v_day_start
        and i.reveal_local < v_day_end)
    >= private.max_items_per_day() then
    -- HINT stable et sans donnée : le serveur web distingue ce plafond des
    -- deux autres 23514 sans dépendre du texte du message.
    raise exception 'trop de photos ce jour-là'
      using errcode = 'check_violation', hint = 'lueur_day_full';
  end if;

  if not private.item_key_recipients_are_exact(p_calendar_id, p_user_id, p_key_recipient_ids) then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  if not private.consume_account_attempt('item_upload', p_user_id) then
    raise exception 'trop d''envois' using errcode = 'check_violation';
  end if;

  -- revision, status et dates imposés par le trigger apply_rules.
  insert into public.items (
    id, calendar_id, sender_id, reveal_local, media_type,
    photo_hash, thumbnail_hash, photo_size, thumbnail_size
  )
  values (
    p_item_id, p_calendar_id, p_user_id, p_reveal_local, p_media_type::public.media_type,
    p_photo_hash, p_thumbnail_hash, p_photo_size, p_thumbnail_size
  );

  insert into public.item_keys (item_id, item_revision, recipient_id, wrapped_key, signature)
  select p_item_id, 1, k.recipient_id, k.wrapped_key, k.signature
  from unnest(p_key_recipient_ids, p_wrapped_keys, p_key_signatures) as k (recipient_id, wrapped_key, signature);

  perform private.record_audit_event('item_created', p_user_id, p_item_id);
end;
$$;

comment on function public.create_item(uuid, uuid, uuid, uuid, timestamp without time zone, text, bytea, bytea, bigint, bigint, uuid[], bytea[], bytea[]) is
  'Crée l''item p_item_id (UUID v7 fourni par le client) dans le calendrier p_calendar_id de p_user_id (action '
  'serveur, service_role seulement, RPC PostgREST), depuis la session p_session_id (appareil vérifié : 42501) : '
  'pending, révision 1, date flottante à la seconde, type, empreintes (32 octets), tailles des enveloppes, et '
  'les clés (80 octets) et signatures (64) de l''ensemble EXACT {expéditeur} ∪ destinataires actuels. 22023 '
  'pour un argument NULL ou mal formé ou un identifiant déjà pris ; P0002 « calendrier introuvable » ; 40001 si '
  'l''ensemble des clés ne correspond pas ; 23514 « trop d''items » au-delà de 200 items par calendrier, '
  '« trop de photos ce jour-là » au-delà de 5 items le même jour (reveal_local::date) dans le calendrier, en '
  'attente compris (ADR 0026, D4), « trop d''envois » au-delà de 300 items créés ou remplacés par 24 h '
  '(item_upload). Journalise item_created.';

-- -----------------------------------------------------------------------------
-- 3. Index : il sert aussi le plafond par jour
-- -----------------------------------------------------------------------------

-- Requête ajoutée : public.create_item, `count(*) where calendar_id = $1 and
-- reveal_local >= $2 and reveal_local < $3` (plage sur la seconde colonne).
comment on index public.items_calendar_id_reveal_local_idx is
  'Cases d''un calendrier par date, plafond d''items, plafond d''items par jour (plage sur reveal_local), clés '
  'd''un destinataire retiré, clé étrangère composite vers calendars (cascade).';
