-- =============================================================================
-- Migration 20261212090000_item_reactions
--
-- But (ADR 0036, D3) : RÉACTIONS D'UN DESTINATAIRE SUR UNE PHOTO REÇUE (un
-- emoji et un mot, chiffrés), lisibles de leur seul auteur et de l'expéditeur
-- de l'item.
--   1. domaine public.sealed_item_reaction : scellé crypto_box_seal d'un
--      contenu rempli à 2 048 octets fixes, soit 2 096 octets exactement
--      (comme SEALED_ITEM_REACTION_BYTES de packages/crypto) ;
--   2. table public.item_reactions : une ligne par (item, auteur), révision,
--      deux scellés (pour l'expéditeur, pour l'auteur ; tous deux NULL pour
--      une TOMBE), signature Ed25519 de l'auteur, dates ; trigger de règles
--      (révision + 1 exactement, colonnes d'identité immuables, tombe
--      seulement par modification) ; RLS en lecture seule pour authenticated
--      depuis un appareil vérifié (l'auteur lit les siennes, l'expéditeur
--      celles de ses items, tombes comprises) ;
--   3. écritures UNIQUEMENT par deux fonctions public SECURITY DEFINER
--      réservées à service_role (action serveur) : public.set_item_reaction
--      et public.delete_item_reaction (qui pose une tombe signée) ;
--   4. retrait d'un destinataire : le trigger existant
--      private.calendar_recipients_remove_item_keys supprime aussi ses
--      réactions sur les items du calendrier (CREATE OR REPLACE : même OID,
--      même trigger, commentaire mis à jour).
--   5. remplacement de la photo : trigger remove_reactions_on_replace de
--      public.items (AFTER UPDATE OF revision, révision changée seulement),
--      qui supprime les réactions de l'item (une nouvelle photo repart sans
--      réaction).
--
-- Pourquoi des fonctions service_role (et non des politiques d'écriture pour
-- authenticated) : même modèle que les écritures des calendriers et des items
-- (5b) ; l'action serveur valide l'entrée (Zod, palette d'emojis), consomme le
-- compteur par IP calendar_change (ADR 0036, D3 : une réaction est une
-- écriture sur un item ; aucun nouveau compteur), puis la base revérifie
-- l'appareil, l'accès à l'item (private.can_access_item) et la révision.
--
-- Pourquoi aucun événement de journal (audit.audit_action) : le journal est un
-- journal de SÉCURITÉ (authentification, appareils, clés, contacts, droits
-- d'accès aux calendriers et cycle de vie des items, qui changent ce qu'un
-- compte peut lire). Une réaction ne change aucun droit ni aucune clé : elle
-- n'est lisible que par deux comptes déjà autorisés, et sa ligne porte déjà
-- created_at et updated_at. La journaliser ajouterait au journal (conservé
-- plus longtemps que la donnée) une trace comportementale « tel compte a
-- réagi à tel item, à telle heure », que la suppression de la réaction ne
-- pourrait pas effacer (journal en ajout seul) : contraire à la minimisation.
-- Précédents : public.set_notification_preferences et les abonnements push
-- (7b) ne journalisent rien non plus. Et une valeur d'enum de plus imposerait
-- un retour arrière par reconstruction de audit.audit_action.
--
-- Codes d'erreur des fonctions d'écriture (messages neutres, sans écho), comme
-- en 5b : 22023 paramètres invalides ; 42501 session sans appareil vérifié ;
-- P0002 (no_data_found) « item introuvable » pour TOUT refus d'accès (item
-- inconnu, en attente, case encore fermée pour l'auteur, calendrier supprimé,
-- auteur non destinataire, auteur expéditeur de l'item) : aucune distinction,
-- donc aucun oracle ; 40001 (serialization_failure) « données périmées » si la
-- révision n'est pas exactement la suivante (écriture concurrente ou client
-- en retard : le client relit sa réaction puis recommence).
-- Pourquoi P0002 et non SQLSTATE 02000 : 02000 est une classe « pas de
-- donnée » (avertissement), pas une erreur ; tout le projet signale un objet
-- introuvable par P0002 (no_data_found), traduit en 404 par la couche web.
--
-- Pourquoi une TOMBE signée plutôt qu'un DELETE au retrait (relecture de
-- sécurité ADR 0036, B1) : les clients retiennent la plus haute révision vue
-- (plancher anti-rejeu). Si le retrait effaçait la ligne, la réaction recréée
-- repartirait en révision 1 et serait rejetée par ce plancher ; et le serveur
-- pourrait resservir une ancienne réaction signée en révision 1. Avec la
-- tombe, la révision ne fait que croître : retirer, c'est signer « plus de
-- réaction » à la révision suivante (domaine de signature distinct côté
-- packages/crypto), et réagir de nouveau continue la suite. Les suppressions
-- PHYSIQUES restent là où l'histoire de la réaction n'a plus d'objet : retrait
-- du destinataire, remplacement de la photo, suppression de l'item ou du
-- compte.
--
-- Aucune valeur d'enum ajoutée : le retour arrière est un simple DROP. Il
-- REFUSE de s'exécuter s'il reste une réaction (la supprimer en silence ferait
-- perdre des messages chiffrés à leurs auteurs).
--
-- Retour arrière : supabase/rollbacks/20261212090000_item_reactions.sql
-- Tests : supabase/tests/046_item_reactions.test.sql (pgTAP).
-- ADR : docs/adr/0036-reactions-sur-les-photos.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Domaine du scellé
-- -----------------------------------------------------------------------------

-- Contenu rempli à 2 048 octets fixes (version, emoji, mot, zéros : ADR 0036,
-- D2) + 48 octets de crypto_box_seal (clé publique éphémère de 32 octets et
-- étiquette de 16) = 2 096 octets. Taille EXACTE et non bornée : un scellé de
-- taille variable révélerait au serveur la longueur du mot. La base refuse ce
-- que @lueur/crypto refuserait de toute façon (comme
-- public.sealed_calendar_title en 5b).
create domain public.sealed_item_reaction as bytea
  constraint sealed_item_reaction_check check (octet_length(value) = 2096);

comment on domain public.sealed_item_reaction is
  'Réaction scellée pour un compte (crypto_box_seal) : 2 048 octets de contenu rempli (version, emoji, mot, '
  'zéros) + 48 octets de scellé = 2 096 octets exactement. Le serveur n''apprend ni l''emoji, ni le mot, ni sa '
  'longueur (ADR 0036, D2).';

-- -----------------------------------------------------------------------------
-- 2. Table public.item_reactions
-- -----------------------------------------------------------------------------

-- Une ligne par (item, auteur) : au plus une réaction par destinataire et par
-- photo (ADR 0036, D1), d'où la clé primaire composite (une table
-- d'association : pas d'identifiant propre ; un fil de discussion futur
-- ajoutera un identifiant par migration additive).
-- 3NF : ni calendrier ni expéditeur recopiés, ils se déduisent de l'item ; la
-- révision est celle de la RÉACTION (signée par l'auteur), pas celle de
-- l'item. La révision de la photo, elle aussi signée, n'est pas recopiée :
-- le client la lit sur l'item (items.revision), et toute ligne d'une
-- ancienne révision est supprimée au remplacement (section 6).
-- Pourquoi la clé étrangère vers profiles (et non vers calendar_recipients) :
-- « l'auteur est un destinataire actuel du calendrier » ne peut pas s'écrire
-- en clé étrangère sans recopier calendar_id (dénormalisation) ; la règle est
-- imposée par public.set_item_reaction (private.can_access_item, sous verrou
-- de la ligne du destinataire), et le retrait d'un destinataire supprime ses
-- réactions (trigger private.calendar_recipients_remove_item_keys).
-- revision en integer (1 à 2 147 483 647) alors que le format signe un entier
-- non signé de 32 bits : même choix que items.revision et
-- calendars.title_revision (la moitié positive suffit, une révision par appel
-- sous limite de débit).
create table public.item_reactions (
  item_id uuid not null,
  author_id uuid not null,
  revision integer not null default 1,
  sealed_for_sender public.sealed_item_reaction,
  sealed_for_author public.sealed_item_reaction,
  author_signature public.ed25519_signature not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint item_reactions_pkey primary key (item_id, author_id),
  -- Retrait ou purge de l'item : ses réactions disparaissent avec lui.
  constraint item_reactions_item_id_fkey foreign key (item_id)
    references public.items (id) on delete cascade,
  -- Suppression du compte de l'auteur : ses réactions disparaissent.
  constraint item_reactions_author_id_fkey foreign key (author_id)
    references public.profiles (user_id) on delete cascade,
  constraint item_reactions_revision_check check (revision >= 1),
  -- Réaction (deux scellés) ou tombe (aucun) : jamais un seul des deux.
  constraint item_reactions_sealed_check check ((sealed_for_sender is null) = (sealed_for_author is null))
);

comment on table public.item_reactions is
  'Réactions des destinataires sur les photos reçues (ADR 0036) : au plus une par (item, auteur), un emoji et un '
  'mot chiffrés deux fois (pour l''expéditeur de l''item, pour l''auteur) et signés par l''auteur ; ou une TOMBE '
  '(scellés NULL) signée par l''auteur quand il a retiré sa réaction, pour que la révision ne fasse que croître. '
  'Écrites '
  'uniquement par public.set_item_reaction et public.delete_item_reaction (service_role) ; supprimées avec '
  'l''item, avec le compte de l''auteur, au remplacement de la photo (trigger remove_reactions_on_replace des '
  'items) ou au retrait de l''auteur des destinataires du calendrier (trigger remove_item_keys). '
  'Lisibles par leur auteur (tant qu''il a accès à l''item) et par l''expéditeur de l''item, depuis un appareil '
  'vérifié ; un destinataire ne lit jamais les réactions des autres. Aucun contenu en clair côté serveur.';
comment on column public.item_reactions.item_id is
  'Item (public.items.id) auquel l''auteur réagit, ON DELETE CASCADE. Calendrier et expéditeur s''en déduisent '
  '(non recopiés).';
comment on column public.item_reactions.author_id is
  'Auteur de la réaction (public.profiles.user_id, ON DELETE CASCADE) : un destinataire actuel du calendrier '
  'pour qui private.can_access_item est vrai au moment de l''écriture, jamais l''expéditeur de l''item.';
comment on column public.item_reactions.revision is
  'Révision de la ligne, signée par l''auteur : 1 à la création, + 1 exactement à chaque modification, retrait '
  '(tombe) ou nouvelle réaction après un retrait (public.set_item_reaction, public.delete_item_reaction, '
  'trigger). Ne décroît jamais tant que la ligne existe. Le client vérifie la révision signée à l''ouverture et '
  'retient la plus haute vue.';
comment on column public.item_reactions.sealed_for_sender is
  'Réaction scellée pour la clé publique X25519 de l''expéditeur de l''item (2 096 octets, domaine '
  'public.sealed_item_reaction) ; NULL pour une tombe (réaction retirée), en même temps que sealed_for_author '
  '(item_reactions_sealed_check).';
comment on column public.item_reactions.sealed_for_author is
  'Réaction scellée pour la clé publique X25519 de l''auteur lui-même (2 096 octets) : il la relit et la modifie '
  'depuis n''importe lequel de ses appareils ; NULL pour une tombe. Illisible pour l''expéditeur, qui voit aussi '
  'la colonne (la RLS filtre des lignes, pas des colonnes).';
comment on column public.item_reactions.author_signature is
  'Signature Ed25519 de l''auteur, vérifiée par le client avant toute ouverture, jamais par la base : pour une '
  'réaction, sur item, révision de la photo (non stockée ici : celle de l''item vu), expéditeur, auteur, révision '
  'et empreintes BLAKE2b-256 des deux scellés ; pour une tombe, sur item, révision de la photo, expéditeur, '
  'auteur et révision, dans un domaine de signature distinct (packages/crypto).';
comment on constraint item_reactions_sealed_check on public.item_reactions is
  'Réaction (deux scellés) ou tombe (aucun scellé) : jamais un seul des deux.';
comment on column public.item_reactions.created_at is
  'Date de la première réaction (UTC, heure du serveur, imposée par trigger).';
comment on column public.item_reactions.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger.';

-- Requêtes servies par la clé primaire (item_id, author_id) : la réaction de
-- l'auteur sur un item (public.set_item_reaction, verrou de ligne ;
-- public.delete_item_reaction), les réactions d'un ou de plusieurs items lues
-- par l'expéditeur (`where item_id = $1` ou `item_id in (…)`, ou jointure
-- depuis les items d'un calendrier, par le préfixe item_id) et la clé
-- étrangère item_id (suppression en cascade de l'item, par le préfixe).
-- Pourquoi pas d'index par calendrier : il faudrait recopier calendar_id
-- (3NF) ; la vue du mois de l'expéditeur part des items du calendrier
-- (items_calendar_id_reveal_local_idx), puis trouve leurs réactions par la clé
-- primaire, au plus 200 items par calendrier.
-- Index ci-dessous, requêtes servies : les réactions d'un auteur (politique
-- item_reactions_select_author, `where author_id = auth.uid()`), la clé
-- étrangère author_id (suppression du compte, en cascade) et la suppression
-- des réactions d'un destinataire retiré (`where author_id = $1 and item_id in
-- (items du calendrier)`).
create index item_reactions_author_id_idx on public.item_reactions (author_id);

comment on index public.item_reactions_author_id_idx is
  'Réactions d''un auteur (RLS), clé étrangère author_id (cascade), réactions d''un destinataire retiré d''un '
  'calendrier.';

-- Règles imposées à tous les rôles, propriétaire de la base compris (défense
-- en profondeur : seules les fonctions SECURITY DEFINER écrivent la table) :
--   - insertion : révision 1 exactement (une première réaction signée avec une
--     autre révision est refusée, pas corrigée : la signature la couvre), et
--     jamais une tombe (une tombe ne naît que d'un retrait, par modification :
--     sans réaction préalable, il n'y a rien à retirer), dates du serveur ;
--   - modification : item_id et author_id immuables ; révision + 1
--     exactement (jamais de retour à une version antérieure), qu'elle pose une
--     tombe, modifie une réaction ou en recrée une après une tombe. created_at
--     est conservé par private.set_updated_at (trigger suivant), comme partout.
-- Pas de SECURITY DEFINER : le trigger n'écrit que la ligne en cours.
create function private.item_reactions_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.revision is distinct from 1 or new.sealed_for_sender is null or new.sealed_for_author is null then
      raise exception 'réaction non permise' using errcode = 'insufficient_privilege';
    end if;
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if new.item_id is distinct from old.item_id
    or new.author_id is distinct from old.author_id
    or new.revision::bigint is distinct from old.revision::bigint + 1 then
    raise exception 'modification de la réaction non permise' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function private.item_reactions_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.item_reactions (tous les rôles) : insertion d''une réaction (deux '
  'scellés) en révision 1 seulement, jamais d''une tombe, dates du serveur ; ensuite item_id et author_id '
  'immuables et révision + 1 exactement, pour une modification, une tombe ou une nouvelle réaction (42501 sinon).';

revoke all on function private.item_reactions_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.item_reactions
  for each row execute function private.item_reactions_apply_rules();

create trigger set_updated_at
  before update on public.item_reactions
  for each row execute function private.set_updated_at();

-- -----------------------------------------------------------------------------
-- 3. Lecture (RLS) : authenticated, depuis un appareil vérifié, SELECT seul
-- -----------------------------------------------------------------------------

alter table public.item_reactions enable row level security;

-- Lecture seule pour les clients ; aucune écriture (fonctions service_role).
-- Aucun droit pour anon ni service_role (qui passe par les fonctions).
grant select on table public.item_reactions to authenticated;

-- L'auteur relit SA réaction (sa copie scellée) tant qu'il a accès à l'item :
-- même règle que la lecture de l'item lui-même (items_select_recipient), par
-- private.current_user_can_access_item. Un calendrier supprimé, ou une case
-- refermée par un changement de fuseau, masque aussi la réaction.
create policy item_reactions_select_author on public.item_reactions
  for select to authenticated
  using (
    author_id = (select auth.uid())
    and (select private.current_session_is_active_device())
    and private.current_user_can_access_item(item_id)
  );

comment on policy item_reactions_select_author on public.item_reactions is
  'L''auteur lit SES réactions (tombes comprises), seulement si private.can_access_item (item prêt, calendrier non supprimé, sa clé, '
  'case ouverte dans son fuseau effectif), depuis un appareil vérifié.';

-- L'expéditeur lit les réactions de SES items. Pourquoi une sous-requête sur
-- items (et non une fonction SECURITY DEFINER) : l'expéditeur lit déjà ses
-- items par items_select_sender (mêmes conditions : sender_id = auth.uid(),
-- appareil vérifié), et la politique des items ne lit pas item_reactions :
-- aucune récursion. id et sender_id sont dans le SELECT par colonne de
-- authenticated sur items (étape 6). Pas de condition sur la suppression du
-- calendrier : l'expéditeur lit aussi ses items d'un calendrier supprimé.
create policy item_reactions_select_sender on public.item_reactions
  for select to authenticated
  using (
    (select private.current_session_is_active_device())
    and exists (
      select 1 from public.items as i
      where i.id = item_reactions.item_id
        and i.sender_id = (select auth.uid())
    )
  );

comment on policy item_reactions_select_sender on public.item_reactions is
  'L''expéditeur d''un item lit toutes les réactions de cet item, tombes comprises (sa copie scellée sealed_for_sender ; celle de '
  'l''auteur lui est illisible), depuis un appareil vérifié. Un destinataire ne lit jamais les réactions des '
  'autres destinataires.';

-- -----------------------------------------------------------------------------
-- 4. Écritures, par les actions serveur seulement
-- -----------------------------------------------------------------------------

-- Commun aux deux fonctions (action serveur, service_role seulement, RPC
-- PostgREST) : l'action serveur tire p_user_id et p_session_id du JWT vérifié
-- (jamais du corps de la requête), valide l'entrée par Zod, consomme le
-- compteur par IP calendar_change (public.consume_auth_attempt), puis appelle
-- la fonction. Les bytea arrivent en texte `\x…`. Chaque fonction exige une
-- session liée à un appareil actif et vérifié du compte
-- (private.session_has_verified_device, 42501 générique).

-- Création ou modification de la réaction de p_user_id sur p_item_id.
--
-- Accès : la ligne de l'auteur dans calendar_recipients et la ligne de l'item
-- sont verrouillées en partage (FOR KEY SHARE) AVANT la décision d'accès.
-- Pourquoi : le retrait d'un destinataire (ou de son contact, en cascade)
-- supprime ses réactions par le trigger AFTER DELETE de calendar_recipients ;
-- ce trigger ne voit pas une réaction encore non validée. Avec le verrou, un
-- retrait concurrent attend la fin de l'écriture, puis supprime la réaction
-- (même raisonnement que private.lock_calendar_recipient_contacts, relecture
-- 5b, N4) ; si le retrait est passé avant, la jointure ne trouve plus la
-- ligne. Le verrou de l'item fait de même pour un retrait ou un remplacement
-- concurrent (clé (id, revision)). Aucun verrou du calendrier : rien ici ne
-- dépend de l'ensemble des destinataires, et les écritures des calendriers ne
-- sont pas bloquées.
-- Puis private.can_access_item(p_user_id, p_item_id), LA règle d'accès (item
-- prêt, calendrier non supprimé, destinataire actuel avec sa clé, case ouverte
-- dans son fuseau effectif, heure du serveur), évaluée dans une instruction
-- suivante (nouvel instantané après l'attente éventuelle). L'expéditeur est
-- exclu explicitement (pas de réaction sur ses propres photos, ADR 0036) :
-- en V1 il n'est jamais destinataire (CHECK de calendar_recipients), la
-- jointure l'exclut déjà ; la condition reste pour le jour où il pourrait
-- l'être. Tout refus : P0002 « item introuvable », sans distinction.
--
-- Révision : la ligne existante est verrouillée (FOR UPDATE) ; p_revision doit
-- valoir 1 s'il n'y en a pas, sinon exactement la révision actuelle + 1, que
-- la ligne soit une réaction (modification) ou une tombe (nouvelle réaction
-- après un retrait : la révision continue, ADR 0036, B1) ; comparaison en
-- bigint (pas de débordement à 2 147 483 647). Sinon 40001.
-- Deux premières réactions simultanées : la seconde attend la première sur la
-- clé primaire (`on conflict do nothing`), puis n'insère rien → 40001.
create function public.set_item_reaction(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_revision integer,
  p_sealed_for_sender bytea,
  p_sealed_for_author bytea,
  p_author_signature bytea
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_sender_id uuid;
  v_current_revision integer;
  v_written integer;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_revision is null
    or p_sealed_for_sender is null or p_sealed_for_author is null or p_author_signature is null
    or p_revision < 1 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_sealed_for_sender::public.sealed_item_reaction,
            p_sealed_for_author::public.sealed_item_reaction,
            p_author_signature::public.ed25519_signature;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select i.sender_id into v_sender_id
  from public.items as i
  join public.calendar_recipients as r
    on r.calendar_id = i.calendar_id and r.recipient_id = p_user_id
  where i.id = p_item_id
  for key share of i, r;

  if v_sender_id is null
    or v_sender_id = p_user_id
    or not private.can_access_item(p_user_id, p_item_id) then
    raise exception 'item introuvable' using errcode = 'no_data_found';
  end if;

  select x.revision into v_current_revision
  from public.item_reactions as x
  where x.item_id = p_item_id and x.author_id = p_user_id
  for update;

  if v_current_revision is null then
    if p_revision <> 1 then
      raise exception 'données périmées' using errcode = 'serialization_failure';
    end if;

    -- created_at et updated_at imposés par le trigger apply_rules.
    insert into public.item_reactions (
      item_id, author_id, revision, sealed_for_sender, sealed_for_author, author_signature
    )
    values (
      p_item_id, p_user_id, 1, p_sealed_for_sender, p_sealed_for_author, p_author_signature
    )
    on conflict on constraint item_reactions_pkey do nothing;

    get diagnostics v_written = row_count;
    if v_written = 0 then
      raise exception 'données périmées' using errcode = 'serialization_failure';
    end if;
    return;
  end if;

  if p_revision::bigint <> v_current_revision::bigint + 1 then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  update public.item_reactions as x
  set revision = p_revision,
      sealed_for_sender = p_sealed_for_sender,
      sealed_for_author = p_sealed_for_author,
      author_signature = p_author_signature
  where x.item_id = p_item_id and x.author_id = p_user_id;
end;
$$;

comment on function public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea) is
  'Crée ou modifie la réaction de p_user_id sur l''item p_item_id (action serveur, service_role seulement, RPC '
  'PostgREST ; ADR 0036, D3), depuis la session p_session_id (appareil vérifié exigé : 42501) : révision '
  'p_revision (1 sans ligne, sinon actuelle + 1, la ligne fût-elle une tombe), scellés pour l''expéditeur et pour l''auteur '
  '(2 096 octets chacun), signature de l''auteur (64). 22023 « paramètres invalides » pour un argument NULL ou '
  'mal formé ; P0002 « item introuvable » si private.can_access_item est faux pour l''auteur ou s''il est '
  'l''expéditeur (aucune distinction) ; 40001 « données périmées » si la révision n''est pas la suivante. '
  'Verrous : ligne du destinataire et item (FOR KEY SHARE), réaction (FOR UPDATE). Sans journal.';

revoke all on function public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea)
  from public, anon, authenticated;
grant execute on function public.set_item_reaction(uuid, uuid, uuid, integer, bytea, bytea, bytea)
  to service_role;

-- Retrait de la réaction de p_user_id sur p_item_id : la ligne devient une
-- TOMBE signée par l'auteur (scellés NULL, révision p_revision, signature
-- p_author_signature), et non un DELETE (voir l'en-tête : la révision ne doit
-- jamais redescendre, ADR 0036, B1).
-- Ordre : paramètres (22023 ; p_revision ≥ 2, une tombe suit toujours au moins
-- une réaction en révision 1), appareil vérifié (42501), verrou de la ligne de
-- l'auteur (FOR UPDATE : un retrait et une modification simultanés sont
-- sérialisés). Aucune ligne, ou ligne déjà tombe : rien n'est fait, sans
-- erreur (idempotente ; l'auteur ne questionne que sa propre ligne, aucun
-- oracle sur les autres). Sinon p_revision doit valoir exactement la révision
-- actuelle + 1 (40001 sinon, comme set_item_reaction), puis la tombe est
-- posée.
-- Pourquoi sans contrôle d'accès à l'item : le retrait ne touche que la
-- propre ligne de l'auteur, et l'auteur doit pouvoir retirer sa réaction même
-- si la case s'est refermée (changement de fuseau). Pourquoi void (et non un
-- booléen comme public.remove_passkey_backup) : aucune action ne dépend de
-- l'effet (pas d'email d'alerte), et ne rien renvoyer évite tout oracle.
create function public.delete_item_reaction(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_revision integer,
  p_author_signature bytea
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_current_revision integer;
  v_is_tombstone boolean;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_revision is null
    or p_author_signature is null or p_revision < 2 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  begin
    perform p_author_signature::public.ed25519_signature;
  exception
    when check_violation then
      raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  select x.revision, x.sealed_for_sender is null
  into v_current_revision, v_is_tombstone
  from public.item_reactions as x
  where x.item_id = p_item_id and x.author_id = p_user_id
  for update;

  if v_current_revision is null or v_is_tombstone then
    return;
  end if;

  if p_revision::bigint <> v_current_revision::bigint + 1 then
    raise exception 'données périmées' using errcode = 'serialization_failure';
  end if;

  update public.item_reactions as x
  set revision = p_revision,
      sealed_for_sender = null,
      sealed_for_author = null,
      author_signature = p_author_signature
  where x.item_id = p_item_id and x.author_id = p_user_id;
end;
$$;

comment on function public.delete_item_reaction(uuid, uuid, uuid, integer, bytea) is
  'Retire la réaction de p_user_id sur l''item p_item_id (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0036, D3 et B1), depuis la session p_session_id (appareil vérifié exigé : 42501) : la ligne devient une '
  'tombe (scellés NULL) à la révision p_revision (= actuelle + 1, 40001 sinon), signée par l''auteur '
  '(p_author_signature, 64 octets). Aucune ligne ou déjà une tombe : rien, sans erreur (idempotente, aucun '
  'oracle) ; ne touche jamais la ligne d''un autre compte ; aucun contrôle d''accès à l''item. 22023 pour un '
  'argument NULL, une révision < 2 ou une signature mal formée. Sans journal.';

revoke all on function public.delete_item_reaction(uuid, uuid, uuid, integer, bytea) from public, anon, authenticated;
grant execute on function public.delete_item_reaction(uuid, uuid, uuid, integer, bytea) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Retrait d'un destinataire : ses réactions disparaissent avec ses clés
-- -----------------------------------------------------------------------------

-- Version de la migration 20261130130000, étendue aux réactions (ADR 0036,
-- D3). Pourquoi supprimer les réactions : l'ex-destinataire ne peut plus les
-- relire ni les retirer (private.can_access_item est faux pour lui), et
-- l'expéditeur ne doit pas garder un message d'un compte qu'il a retiré ;
-- réajouté plus tard, il repart de zéro (révision 1). Retrait direct, retrait
-- du contact ou suppression d'un compte, en cascade. Seules les réactions de
-- CE destinataire sur les items de CE calendrier sont touchées.
-- CREATE OR REPLACE : même OID, le trigger remove_item_keys et les droits
-- (aucun EXECUTE) sont conservés ; nom inchangé pour ne pas recréer le trigger.
create or replace function private.calendar_recipients_remove_item_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_reactions as x
  using public.items as i
  where i.calendar_id = old.calendar_id
    and x.item_id = i.id
    and x.author_id = old.recipient_id;

  delete from public.item_keys as k
  using public.items as i
  where i.calendar_id = old.calendar_id
    and k.item_id = i.id
    and k.recipient_id = old.recipient_id;
  return null;
end;
$$;

comment on function private.calendar_recipients_remove_item_keys() is
  'Trigger AFTER DELETE de public.calendar_recipients : supprime les clés ET les réactions (ADR 0036) du '
  'destinataire retiré pour les items de ce calendrier (retrait direct, retrait d''un contact ou suppression '
  'd''un compte, en cascade).';

-- -----------------------------------------------------------------------------
-- 6. Remplacement de la photo : ses réactions disparaissent
-- -----------------------------------------------------------------------------

-- Une réaction commente UNE photo ; sa signature porte sur l'item ET sur la
-- révision de la photo vue (ADR 0036, D2, relecture N1) : après un
-- remplacement, le client refuse déjà une ancienne réaction. La suppression
-- physique ici est la défense côté serveur : garder la ligne l'attacherait,
-- pour la base, à une photo que son auteur n'a pas vue (illisible pour lui
-- comme pour l'expéditeur). La nouvelle photo repart donc sans réaction, en
-- révision 1 (décision de relecture de l'ADR 0036). En pratique, un item auquel on a réagi est ouvert, donc gelé
-- (remplacement refusé, 55000) ; le cas ne se produit que si la case s'est
-- refermée pour tous les destinataires actuels (changement de fuseau vers
-- l'ouest, destinataire retiré) avant toute livraison.
-- Pourquoi un trigger (et non une ligne dans public.replace_item_media) : la
-- règle vaut pour toute modification de la révision, quel que soit l'auteur
-- de l'UPDATE (fonction, propriétaire de la base), comme les autres règles des
-- items. AFTER : la révision n'a changé que si l'UPDATE a réussi (règles et gel
-- du trigger apply_rules passés). WHEN (new.revision <> old.revision) : la
-- confirmation d'un envoi (pending → ready, même révision) et la pose de
-- first_delivered_at ne touchent pas les réactions.
-- Pas de SECURITY DEFINER : le trigger s'exécute avec les droits de l'auteur de
-- l'UPDATE, qui est toujours une fonction SECURITY DEFINER ou le propriétaire
-- de la base (aucun rôle de l'API n'écrit items).
create function private.items_remove_reactions_on_replace()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_reactions as x
  where x.item_id = new.id;
  return null;
end;
$$;

comment on function private.items_remove_reactions_on_replace() is
  'Trigger AFTER UPDATE OF revision de public.items (WHEN new.revision <> old.revision) : supprime les réactions '
  'de l''item remplacé (ADR 0036) ; une nouvelle photo repart sans réaction. La confirmation d''un envoi et la '
  'pose de first_delivered_at (même révision) ne les touchent pas. Interne (aucun EXECUTE).';

revoke all on function private.items_remove_reactions_on_replace() from public, anon, authenticated;

create trigger remove_reactions_on_replace
  after update of revision on public.items
  for each row
  when (new.revision <> old.revision)
  execute function private.items_remove_reactions_on_replace();
