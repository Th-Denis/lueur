-- =============================================================================
-- Retour arrière de la migration 20261212090000_item_reactions
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261211090000).
--
-- À n'exécuter qu'avec un serveur web qui n'appelle plus
-- public.set_item_reaction ni public.delete_item_reaction, et ne lit plus
-- public.item_reactions.
--
-- Garde : REFUSE de s'exécuter s'il reste une ligne, réaction ou tombe (la
-- supprimer en silence ferait perdre des messages chiffrés à leurs auteurs et
-- à l'expéditeur, ou ferait redescendre une révision que les clients ont
-- retenue). Il faut alors une migration corrective (ajout), ou retirer les
-- lignes délibérément avant.
--
-- Aucune valeur d'enum à reconstruire (la migration n'en ajoute aucune).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from public.item_reactions) then
    raise exception 'retour arrière impossible : public.item_reactions contient des réactions'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 6. Trigger du remplacement de la photo (items), puis sa fonction.
drop trigger remove_reactions_on_replace on public.items restrict;
drop function private.items_remove_reactions_on_replace() restrict;

-- 5. Trigger du retrait d'un destinataire : version de la migration
-- 20261130130000 (corps et commentaire à l'identique). CREATE OR REPLACE
-- d'abord : l'ancienne version ne référence plus public.item_reactions, que
-- l'on peut ensuite supprimer.
create or replace function private.calendar_recipients_remove_item_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_keys as k
  using public.items as i
  where i.calendar_id = old.calendar_id
    and k.item_id = i.id
    and k.recipient_id = old.recipient_id;
  return null;
end;
$$;

comment on function private.calendar_recipients_remove_item_keys() is
  'Trigger AFTER DELETE de public.calendar_recipients : supprime les clés du destinataire retiré pour les items '
  'de ce calendrier (retrait direct, retrait d''un contact ou suppression d''un compte, en cascade).';

-- 4. Fonctions d'écriture.
drop function public.delete_item_reaction(uuid, uuid, uuid, integer, bytea) restrict;
drop function public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea) restrict;

-- 2 et 3. Table (politiques, triggers, contraintes et index avec elle), puis
-- fonction de son trigger de règles.
drop table public.item_reactions restrict;
drop function private.item_reactions_apply_rules() restrict;

-- 1. Domaine.
drop domain public.sealed_item_reaction restrict;
