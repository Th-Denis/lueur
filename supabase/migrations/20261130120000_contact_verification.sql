-- =============================================================================
-- Migration 20261130120000_contact_verification
--
-- But (étape 4c) : enregistrer, par sens de relation, la vérification SIGNÉE
-- des clés d'un contact. Le propriétaire compare le numéro de sécurité en
-- personne, puis signe sur son appareil (Ed25519, domaine
-- « lueur/contact-verification/v1 », packages/crypto) le message (son
-- user_id, user_id du contact, clé X25519 et clé Ed25519 du contact). Le
-- serveur ne fait que STOCKER cette signature.
--   1. valeur 'contact_verified' de audit.audit_action ;
--   2. trois colonnes de public.contacts, toutes NULL ou toutes renseignées :
--      verified_key_id (jeu de clés DU CONTACT vérifié), verification_signature
--      (64 octets) et verified_at ;
--   3. intégrité en base : le jeu vérifié appartient au contact, par une clé
--      étrangère composite (contact_id, verified_key_id) →
--      public.user_keys (user_id, id), qui exige la contrainte UNIQUE
--      user_keys_user_id_id_key ;
--   4. trigger des contacts : seules les colonnes de vérification changent,
--      verified_at est toujours l'heure du serveur (pour tous les rôles) ;
--   5. écriture UNIQUEMENT par public.set_contact_verification (SECURITY
--      DEFINER, service_role seul, appelée par l'action serveur de 4c qui
--      consomme d'abord le compteur par IP existant 'contact_change').
--
-- Pourquoi une signature plutôt qu'un booléen ou une empreinte en texte
-- (écart nommé avec `verified_fingerprint` des specs, section 6) :
--   - un état « vérifié » écrit par le serveur pourrait être falsifié par
--     lui (ou par quiconque contrôle la base) : c'est précisément l'attaque
--     que la vérification doit déjouer (substitution de clé par le serveur).
--     La signature du propriétaire, revérifiée À CHAQUE AFFICHAGE par son
--     client avec la clé publique de signature lue dans son coffre local
--     (jamais avec une clé fournie par le serveur), rend cet état
--     infalsifiable pour les clés actuelles : le serveur peut l'effacer
--     (« non vérifié ») ; il ne peut pas fabriquer un « vérifié » pour une
--     clé que le propriétaire n'a pas signée. Limite (relecture 4c, N1) : il
--     pourrait ré-exposer comme actif un ANCIEN jeu du contact avec son
--     ancienne signature ; sans fonction de rotation, ce cas n'existe pas
--     encore, et la parade sera exigée par l'étape qui l'introduira
--     (ADR 0013) ;
--   - une empreinte recopiée en texte serait une seconde source de vérité des
--     clés du contact (3NF) : elle se calcule à partir de user_keys ;
--   - la référence au JEU de clés (et non aux octets) permet de détecter une
--     rotation (verified_key_id ≠ jeu actif du contact) et d'afficher
--     l'ancienne empreinte à côté de la nouvelle (les jeux remplacés restent
--     lisibles par les contacts, politique user_keys_select_contacts).
-- La base ne vérifie PAS la signature (aucune primitive cryptographique hors
-- packages/crypto, CLAUDE.md règle 2) ; elle impose sa taille, le
-- propriétaire de la ligne, et que le jeu soit celui du contact et actif au
-- moment de l'écriture.
--
-- Pourquoi ON DELETE NO ACTION sur la nouvelle clé étrangère (et non
-- CASCADE, SET NULL ou RESTRICT) : un jeu de clés n'est jamais supprimé, sauf
--   - par la cascade de la suppression du compte du contact, qui supprime
--     aussi, dans la même instruction, les lignes de contacts qui le
--     référencent (contacts_contact_id_fkey, ON DELETE CASCADE). NO ACTION
--     n'est vérifié qu'à la fin de l'instruction, quand les deux cascades
--     sont faites : aucune erreur, quel que soit l'ordre des cascades (même
--     raisonnement que user_keys_published_by_device_id_fkey). RESTRICT, lui,
--     pourrait échouer selon cet ordre ;
--   - par public.reset_abandoned_signup, qui ne s'applique qu'à un compte
--     n'ayant JAMAIS vérifié d'appareil, donc sans aucun contact (accepter ou
--     inviter exige un appareil vérifié) : la contrainte ne s'y oppose jamais
--     en pratique, et refuserait à juste titre d'effacer en silence un jeu
--     vérifié par quelqu'un.
-- CASCADE supprimerait la RELATION (et sa ligne inverse) avec le jeu : effet
-- disproportionné. SET NULL mettrait contact_id à NULL (clé composite) ;
-- SET NULL (verified_key_id) violerait le trio (signature sans jeu).
--
-- Index : aucun nouveau. La vérification de la clé étrangère à la
-- suppression d'un jeu (`where contact_id = $1 and verified_key_id = $2`) est
-- servie par contacts_contact_id_idx (quelques dizaines de lignes au plus par
-- compte) ; la mise à jour par public.set_contact_verification, par la clé
-- primaire. La contrainte UNIQUE (user_id, id) de user_keys crée son propre
-- index, exigé par Postgres pour la clé étrangère.
--
-- Valeur d'enum : comme les précédentes (20261130100000, 20261130110000),
-- Postgres ne sait pas la retirer ; le retour arrière reconstruit
-- audit.audit_action à l'identique (25 valeurs) et REFUSE de s'exécuter si le
-- journal contient un événement contact_verified. La valeur n'est utilisée que
-- dans le corps de public.set_contact_verification, résolu à l'exécution.
--
-- Retour arrière : supabase/rollbacks/20261130120000_contact_verification.sql
-- Tests : supabase/tests/031_contact_verification.test.sql (pgTAP), et
-- compléments dans 008 et 009.
-- ADR : docs/adr/0013-contacts-et-invitations.md (section 4c).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Journal et commentaire du compteur réutilisé
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'contact_verified';

comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event. '
  'contact_invitation_sent : invitation créée (public.send_contact_invitation, cible : l''invitation). '
  'contact_invitation_accepted : invitation acceptée par l''invité, ou par une invitation réciproque par pseudo (cible : '
  'l''invitation). contact_invitation_declined : invitation refusée (cible : l''invitation). contact_removed : '
  'contact retiré par l''un des deux comptes (cible : l''autre compte). contact_verified : vérification signée '
  'des clés d''un contact enregistrée ou remplacée (public.set_contact_verification, cible : le contact). Les '
  'événements contact_* sont écrits par la base seulement, sans pseudo, email, clé ni signature.';

-- Le compteur par IP 'contact_change' (migration 20261130110000) couvre
-- désormais aussi l'enregistrement d'une vérification : l'action serveur le
-- consomme avant public.set_contact_verification. Pas de nouveau compteur :
-- l'opération porte, comme les trois autres, sur les propres contacts du
-- compte, et la limite vise le martèlement de l'API.
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP).';

-- -----------------------------------------------------------------------------
-- 2. Clé candidate de user_keys pour la clé étrangère composite
-- -----------------------------------------------------------------------------

-- (user_id, id) est unique puisque id l'est : la contrainte n'ajoute aucune
-- règle, elle est exigée par Postgres comme cible de la clé étrangère
-- contacts_contact_id_verified_key_id_fkey (« ce jeu appartient à ce compte »).
-- Table immuable hors superseded_at (trigger prevent_changes) : la contrainte
-- ne sera jamais mise à l'épreuve par une modification.
alter table public.user_keys
  add constraint user_keys_user_id_id_key unique (user_id, id);

comment on constraint user_keys_user_id_id_key on public.user_keys is
  'Clé candidate (user_id, id), redondante avec la clé primaire : cible de la clé étrangère composite '
  'contacts_contact_id_verified_key_id_fkey, qui impose que le jeu vérifié appartienne au contact (étape 4c).';

-- -----------------------------------------------------------------------------
-- 3. Colonnes de vérification des contacts
-- -----------------------------------------------------------------------------

-- Colonnes NULL : une relation n'est pas vérifiée à sa création. Ajout sans
-- valeur par défaut : aucune réécriture de la table.
alter table public.contacts
  add column verified_key_id uuid,
  add column verification_signature bytea,
  add column verified_at timestamptz,
  add constraint contacts_verification_signature_check
    check (octet_length(verification_signature) = 64),
  add constraint contacts_verification_check check (
    (verified_key_id is null and verification_signature is null and verified_at is null)
    or (verified_key_id is not null and verification_signature is not null and verified_at is not null)
  ),
  -- MATCH SIMPLE (défaut) : une ligne non vérifiée (verified_key_id NULL)
  -- n'est pas contrôlée. ON DELETE NO ACTION : voir l'en-tête.
  add constraint contacts_contact_id_verified_key_id_fkey foreign key (contact_id, verified_key_id)
    references public.user_keys (user_id, id) on delete no action;

comment on table public.contacts is
  'Relations de contact acceptées (étape 4a), une ligne par sens : (A, B) et (B, A), créées ensemble à '
  'l''acceptation et supprimées ensemble (clé étrangère de la table sur elle-même). Écrites uniquement par '
  'public.send_contact_invitation (invitation réciproque), accept_contact_invitation, remove_contact et '
  'set_contact_verification (service_role). Chaque compte lit ses propres lignes, depuis un appareil vérifié. '
  'Étape 4c : chaque sens porte la vérification SIGNÉE par owner_id des clés de contact_id (verified_key_id, '
  'verification_signature, verified_at), à la place de verified_fingerprint des specs : la signature, '
  'revérifiée par le client avec la clé de signature de son coffre local, rend l''état « vérifié » '
  'infalsifiable par le serveur, et la référence au jeu de clés évite une seconde copie des clés (3NF) tout '
  'en signalant une rotation. Pas d''updated_at : seule la vérification change, datée par verified_at.';
comment on column public.contacts.verified_key_id is
  'Jeu de clés DU CONTACT (public.user_keys.id, appartenant à contact_id : clé étrangère composite) que '
  'owner_id a vérifié en personne, ou NULL si non vérifié. Différent du jeu actif du contact : ses clés ont '
  'changé depuis la vérification (alerte côté client).';
comment on column public.contacts.verification_signature is
  'Signature Ed25519 (64 octets) par owner_id, domaine « lueur/contact-verification/v1 » (packages/crypto), '
  'du message (owner_id, contact_id, clé X25519 et clé Ed25519 du jeu verified_key_id). Stockée seulement : '
  'la base ne la vérifie pas ; le client la revérifie avec la clé publique de signature de son coffre local '
  'avant d''afficher « vérifié ». NULL si non vérifié.';
comment on column public.contacts.verified_at is
  'Date de la dernière vérification (UTC, heure du serveur, imposée par trigger), NULL si non vérifié. Tient '
  'lieu d''updated_at : la vérification est la seule modification possible d''une ligne.';
comment on constraint contacts_verification_signature_check on public.contacts is
  'Une signature Ed25519 fait exactement 64 octets.';
comment on constraint contacts_verification_check on public.contacts is
  'Vérification complète ou absente : verified_key_id, verification_signature et verified_at tous NULL ou '
  'tous renseignés.';
comment on constraint contacts_contact_id_verified_key_id_fkey on public.contacts is
  'Le jeu vérifié appartient au contact : (contact_id, verified_key_id) → user_keys (user_id, id). ON DELETE '
  'NO ACTION, vérifié en fin d''instruction : la suppression du compte du contact supprime dans la même '
  'instruction ses jeux et les lignes qui les référencent ; toute autre suppression d''un jeu vérifié est '
  'refusée.';

-- -----------------------------------------------------------------------------
-- 4. Règles des modifications (tous les rôles)
-- -----------------------------------------------------------------------------

-- Défense en profondeur : seule public.set_contact_verification modifie une
-- ligne, mais la règle vaut pour tous les rôles, propriétaire de la base
-- compris (comme private.contact_invitations_apply_rules) :
--   - la relation (owner_id, contact_id) et sa date ne changent jamais ; on
--     retire un contact (suppression), on ne le réaffecte pas ;
--   - verified_at est toujours l'heure du serveur : now() si une
--     vérification est présente, NULL sinon ; une valeur fournie est
--     remplacée (pas de vérification antidatée ou postdatée).
-- Pas de SECURITY DEFINER : le trigger n'écrit que la ligne en cours.
create function private.contacts_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.owner_id is distinct from old.owner_id
    or new.contact_id is distinct from old.contact_id
    or new.created_at is distinct from old.created_at then
    raise exception 'une relation de contact ne change que par sa vérification'
      using errcode = 'insufficient_privilege';
  end if;

  new.verified_at := case when new.verified_key_id is null then null else now() end;
  return new;
end;
$$;

comment on function private.contacts_apply_rules() is
  'Trigger BEFORE UPDATE de public.contacts : refuse toute modification de owner_id, contact_id et '
  'created_at (42501), et impose verified_at = now() si une vérification est présente, NULL sinon, pour '
  'tous les rôles.';

revoke all on function private.contacts_apply_rules() from public, anon, authenticated;

create trigger apply_rules
  before update on public.contacts
  for each row execute function private.contacts_apply_rules();

-- Lecture : aucune modification. La politique contacts_select_own (owner_id =
-- auth.uid(), appareil vérifié) et le GRANT SELECT de TABLE à authenticated
-- (qui vaut pour toutes les colonnes, présentes et futures) couvrent les
-- nouvelles colonnes : chaque compte lit l'état de vérification de SES lignes
-- seulement ; le contact ne sait pas s'il a été vérifié. Aucune politique ni
-- aucun droit UPDATE : ni authenticated ni service_role n'écrivent la table
-- directement.

-- -----------------------------------------------------------------------------
-- 5. Écriture, par l'action serveur seulement
-- -----------------------------------------------------------------------------

-- Enregistre la vérification par p_user_id des clés de son contact
-- p_contact_id (action serveur de 4c, service_role seulement, RPC PostgREST).
-- L'action serveur tire p_user_id et p_session_id du JWT vérifié (jamais du
-- corps de la requête), valide l'entrée par Zod, consomme le compteur par IP
-- 'contact_change' (public.consume_auth_attempt), puis appelle cette
-- fonction. p_signature arrive en bytea, au format texte `\x…` de PostgREST,
-- comme les autres bytea des actions serveur (empreintes des codes MFA,
-- empreintes d'IP).
--
-- Déroulé :
--   1. argument NULL ou signature d'une autre taille que 64 octets : 22023
--      « paramètres invalides » (message neutre, sans écho) ;
--   2. session non liée à un appareil actif et vérifié du compte : 42501
--      générique ;
--   3. verrou de la paire (private.lock_contact_pair) : sérialisé avec un
--      retrait ou une acceptation concurrents du même couple, et les deux
--      profils verrouillés contre une suppression de compte concurrente ;
--   4. mise à jour de la ligne (p_user_id, p_contact_id) seulement si
--      p_key_id est le jeu ACTIF du contact (superseded_at NULL) ; une
--      nouvelle vérification écrase la précédente ;
--   5. true et journal contact_verified (cible : le contact) si la ligne a
--      été mise à jour ; false sinon, SANS distinguer « pas de relation » de
--      « jeu inconnu, d'un autre compte ou remplacé » (aucun oracle sur les
--      clés d'un compte qui n'est pas un contact), et sans journal.
--
-- Rotation concurrente du jeu du contact (fonction à venir) : si elle est
-- validée entre la lecture du jeu actif et la fin de cette transaction, la
-- vérification désigne un jeu devenu remplacé. C'est l'état exact (le
-- propriétaire a vérifié l'ancien jeu) et le client l'affiche comme « clés
-- changées » : aucun verrou supplémentaire n'est nécessaire.
create function public.set_contact_verification(
  p_user_id uuid,
  p_session_id uuid,
  p_contact_id uuid,
  p_key_id uuid,
  p_signature bytea
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_user_id is null
    or p_session_id is null
    or p_contact_id is null
    or p_key_id is null
    or p_signature is null
    or pg_catalog.octet_length(p_signature) <> 64 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  perform private.lock_contact_pair(p_user_id, p_contact_id);

  -- verified_at est aussi imposé par le trigger apply_rules.
  update public.contacts as c
  set verified_key_id = p_key_id,
      verification_signature = p_signature,
      verified_at = now()
  where c.owner_id = p_user_id
    and c.contact_id = p_contact_id
    and exists (
      select 1
      from public.user_keys as k
      where k.id = p_key_id
        and k.user_id = p_contact_id
        and k.superseded_at is null
    );

  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    return false;
  end if;

  perform private.record_audit_event('contact_verified', p_user_id, p_contact_id);
  return true;
end;
$$;

comment on function public.set_contact_verification(uuid, uuid, uuid, uuid, bytea) is
  'Enregistre (ou remplace) la vérification signée par p_user_id des clés de son contact p_contact_id (action '
  'serveur, service_role seulement, RPC PostgREST ; compteur par IP contact_change consommé avant), depuis la '
  'session p_session_id (appareil vérifié exigé : 42501 générique) : jeu p_key_id et signature Ed25519 '
  'p_signature (64 octets, non vérifiée par la base, revérifiée par le client). Renvoie true si la ligne a été '
  'mise à jour ; false, sans distinction, s''il n''y a pas de relation ou si p_key_id n''est pas le jeu actif du '
  'contact. 22023 « paramètres invalides » pour un argument NULL ou une signature d''une autre taille. '
  'Journalise contact_verified (cible : le contact) en cas de succès seulement.';

revoke all on function public.set_contact_verification(uuid, uuid, uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.set_contact_verification(uuid, uuid, uuid, uuid, bytea) to service_role;
