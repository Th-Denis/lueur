-- =============================================================================
-- Migration 20261221090000_account_deletion
--
-- But (ADR 0049, D1 ; lot A de la grille ASVS, exigence 14.2.4) : permettre à
-- un utilisateur de SUPPRIMER SON COMPTE depuis l'application, comme le
-- promettent docs/legal/PRIVACY.md et docs/legal/TERMS.md. La revue ASVS de
-- l'étape 8d-3 a constaté qu'aucune fonction ne le permettait : bloquant de
-- la bêta.
--
-- Contenu :
--   1. valeur account_deleted de audit.audit_action (acteur et cible : le
--      compte supprimé) ;
--   2. fonction public.delete_own_account() : SECURITY DEFINER, EXECUTE pour
--      authenticated SEULEMENT (ni anon, ni service_role, ni PUBLIC). Elle lit
--      elle-même l'identité et la session dans le JWT de l'utilisateur (la
--      base ne croit pas le serveur sur parole, ADR 0008), puis supprime la
--      ligne auth.users du seul compte de la requête ; les cascades existantes
--      font le reste. Elle efface aussi, avant, les lignes du compte dans
--      auth.audit_log_entries et auth.flow_state (tables de GoTrue sans clé
--      étrangère, voir plus bas).
--
-- Contrôles, dans cet ordre (ADR 0049, D1) :
--   a. un compte dans le JWT (auth.uid()), sinon 42501 « opération non
--      autorisée » ;
--   b. verrou consultatif de transaction propre au compte (voir plus bas) ;
--   c. une session liée à un appareil ACTIF et VÉRIFIÉ du compte
--      (private.current_session_is_active_device), sinon 42501 (même
--      message) : un mot de passe volé ouvre une session sur un nouvel
--      appareil, jamais vérifié faute de clés, qui ne doit pas pouvoir
--      détruire le compte ;
--   d. une authentification RÉCENTE (private.request_is_recently_authenticated :
--      premier facteur de moins de 10 minutes, par le claim amr ou une preuve
--      de réauthentification de la session ; aal2 si le compte a un facteur
--      MFA vérifié), sinon la fonction renvoie 'reauthentication_required'
--      sans rien changer (ni journal, ni suppression). Pourquoi une valeur de
--      retour et non une erreur : c'est l'état attendu d'un parcours normal
--      (le site redemande le mot de passe), pas une attaque ; une erreur
--      serait journalisée par PostgREST comme un échec.
-- Puis, dans la même transaction : événement account_deleted dans le journal,
-- effacement des lignes du compte dans les deux tables de GoTrue SANS clé
-- étrangère vers auth.users (auth.audit_log_entries : email et IP du compte ;
-- auth.flow_state : états de connexion), DELETE FROM auth.users du compte de
-- la requête, renvoi de 'deleted'.
--
-- Pourquoi effacer auth.audit_log_entries : la politique de confidentialité
-- promet que seuls nos journaux de sécurité, sans email ni pseudo, restent
-- après la suppression. Or GoTrue écrit dans ce journal, pour chaque
-- inscription, connexion, déconnexion ou renouvellement, un payload json
-- portant l'identifiant (actor_id) et l'adresse email (actor_username) du
-- compte, et l'IP (ip_address) ; ni la cascade ni l'API d'administration ne
-- l'effacent. Repérage : actor_id ou traits.user_id égal au compte (auteur,
-- ou cible d'une action d'administration), actor_username ou
-- traits.user_email égal à son adresse (sans casse). Structure relevée sur
-- le GoTrue local (v2.198) ; le contrat est vérifié par le test 054.
--
-- Pourquoi le verrou AVANT les contrôles c et d (ADR 0049, D1) : deux
-- demandes simultanées du même compte se sérialisent ; la seconde, réveillée
-- après la validation de la première,
-- refait les contrôles sur l'état validé (chaque instruction plpgsql prend un
-- nouvel instantané en READ COMMITTED) : sa session n'existe plus, elle reçoit
-- 42501 sans écrire de second événement. Le verrou ne protège rien d'autre :
-- le prendre avant les contrôles ne donne aucun pouvoir à une session non
-- vérifiée (elle ne bloque que les demandes de son propre compte, le temps
-- d'une transaction courte).
--
-- Pourquoi l'appel à private.request_is_recently_authenticated est correct
-- alors qu'elle est SECURITY INVOKER sans EXECUTE pour authenticated : dans
-- une fonction SECURITY DEFINER, current_user est le propriétaire de la
-- fonction (postgres) pendant tout le corps ; l'appel imbriqué vérifie donc
-- l'EXECUTE de postgres (propriétaire de la fonction appelée) et lit
-- auth.mfa_factors et private.session_reauthentications avec ses droits.
-- auth.jwt() lit le paramètre request.jwt.claims, indépendant du rôle : ce
-- sont bien les claims de l'utilisateur. Même montage que le trigger
-- SECURITY DEFINER private.devices_apply_rules (migration 20261130090000).
--
-- Cascades vérifiées (aucune modification de trigger nécessaire ; tests
-- supabase/tests/054_account_deletion.test.sql) :
--   - auth.users → auth.sessions, auth.identities, auth.mfa_factors (et
--     auth.mfa_amr_claims, auth.refresh_tokens par les sessions),
--     public.profiles, private.mfa_enrollments (→ mfa_recovery_codes),
--     private.mfa_totp_codes_used, private.device_challenges,
--     private.session_reauthentications : ON DELETE CASCADE ;
--   - public.profiles → devices, user_keys (→ user_key_backups,
--     user_key_passkey_backups, device_transfers), contacts (les DEUX sens :
--     owner_id et contact_id), contact_invitations (les deux sens),
--     calendars (→ calendar_recipients, items → item_keys, item_reactions,
--     item_views), item_keys, item_reactions et item_views du compte sur les
--     items des AUTRES, private.notification_claims, push_subscriptions,
--     contact_invitation_cooldowns (les deux sens),
--     contact_invitation_email_state : ON DELETE CASCADE. La ligne de
--     destinataire du compte dans le calendrier d'un autre disparaît par la
--     clé composite vers contacts (owner, recipient) ; son trigger AFTER
--     DELETE remove_item_keys efface les clés, réactions et vues de CE
--     destinataire seulement : les données de l'autre compte restent ;
--   - trigger BEFORE DELETE items.apply_rules (gel : refuse de supprimer une
--     case ouverte) : il ne bloque pas la cascade, car
--     private.item_is_open_for_any_recipient exige un calendrier NON
--     supprimé (jointure sur public.calendars) et la cascade part de la
--     suppression du calendrier, déjà visible quand les items sont supprimés
--     (même mécanisme que private.purge_deleted_calendars, test 035) ;
--   - trigger BEFORE UPDATE devices.apply_rules : l'action ON DELETE SET NULL
--     de devices_session_id_fkey (si GoTrue supprime les sessions avant que
--     la cascade des profils ne supprime les appareils) est admise par la
--     branche « session désignée qui n'existe plus » ; les appareils
--     révoqués ont déjà session_id NULL, donc ne sont pas touchés ;
--   - clés étrangères NO ACTION user_keys_published_by_device_id_fkey et
--     contacts_contact_id_verified_key_id_fkey : vérifiées en fin
--     d'instruction, quand les lignes qui référencent (jeux de clés du
--     compte, contacts des autres comptes vers le compte) ont elles-mêmes été
--     supprimées par la même cascade ;
--   - trigger AFTER DELETE profiles.release_pseudo : le pseudo est gelé
--     30 jours dans private.released_pseudos (sans clé étrangère) ;
--   - audit.audit_log et private.released_pseudos sont sans clé étrangère :
--     conservés (journal purgé à 1 an, sans email, pseudo ni contenu) ;
--   - les fichiers chiffrés du bucket item-media des items disparus sont
--     désignés par public.list_orphan_media et supprimés par la tâche de
--     maintenance horaire (ADR 0049, D4) : Supabase interdit leur suppression
--     en SQL. Aucune clé étrangère de storage vers auth.users.
--
-- Droits du propriétaire : en local (image Supabase, identique à
-- l'auto-hébergement), postgres a SELECT et DELETE sur auth.users,
-- auth.audit_log_entries et auth.flow_state (droits accordés par l'image, pas
-- par ce dépôt) ; les actions des clés étrangères s'exécutent avec les droits
-- du propriétaire de chaque table référençante. HYPOTHÈSE pour Supabase Cloud :
-- mêmes droits (c'est ainsi que l'éditeur SQL supprime un utilisateur) ; à
-- vérifier en lecture seule AVANT le déploiement, sur le projet, par
-- `select has_table_privilege('postgres', t, 'delete')` pour ces trois tables.
-- Si un droit manquait, la fonction échouerait entièrement (42501, tout
-- annulé) : la suppression serait impossible, jamais partielle ni muette. Le
-- test 054 vérifie ces droits en local.
--
-- Nouvelle valeur d'enum : utilisée seulement dans le corps plpgsql de
-- public.delete_own_account (résolu à l'exécution) : une valeur ajoutée ne
-- peut pas servir dans la transaction qui l'ajoute, ce qui n'arrive pas ici.
-- Elle n'est pas dans la liste fermée private.server_audit_action_is_allowed :
-- public.record_auth_event la refuse (écrite par la base seulement). Postgres
-- ne sait pas la retirer : le retour arrière reconstruit le type à l'identique
-- (39 valeurs) et REFUSE de s'exécuter si le journal contient un événement
-- account_deleted.
--
-- Une politique RLS n'est PAS modifiée, mais une fonction SECURITY DEFINER
-- exposée à authenticated SUPPRIME des données : à signaler dans la PR
-- (règle 6 du CLAUDE.md). Première fonction SECURITY DEFINER de public
-- exécutable par authenticated (les autres sont réservées à service_role) :
-- c'est voulu (ADR 0049, D1 : la base décide, avec le jeton de
-- l'utilisateur, jamais service_role) ; le test 008 tient la liste blanche
-- des fonctions de public exécutables par authenticated.
--
-- Codes de retour et d'erreur (messages neutres) :
--   'deleted'                    : compte supprimé ;
--   'reauthentication_required'  : authentification trop ancienne, ou aal1
--                                  avec un facteur MFA vérifié ; rien changé ;
--   42501 « opération non autorisée » : pas de compte dans le JWT, session
--                                  inconnue, échue, d'un autre compte, sans
--                                  appareil, appareil non vérifié ou révoqué ;
--                                  rôle sans EXECUTE (anon, service_role).
--
-- Retour arrière : supabase/rollbacks/20261221090000_account_deletion.sql
-- Tests : supabase/tests/054_account_deletion.test.sql (pgTAP) ; 008 (liste
-- blanche des fonctions de public exécutables par authenticated) ; 022 refuse
-- déjà toute valeur hors liste fermée dans public.record_auth_event.
-- ADR : docs/adr/0049-suppression-du-compte.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Valeur d'enum
-- -----------------------------------------------------------------------------

alter type audit.audit_action add value 'account_deleted';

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
  'événements contact_* sont écrits par la base seulement, sans pseudo, email, clé ni signature. '
  'calendar_created, calendar_title_changed, calendar_deleted (cible : le calendrier), calendar_recipient_added, '
  'calendar_recipient_removed (cible : le destinataire), item_created, item_replaced, item_deleted (cible : '
  'l''item) : étape 5b, écrits par les fonctions des calendriers seulement, sans titre, date ni contenu. '
  'item_first_delivered (auteur : le destinataire, cible : l''item) : étape 6, première livraison d''un item à un '
  'autre compte que l''expéditeur, qui le gèle définitivement ; écrit une fois par item par '
  'public.authorize_item_delivery seulement. '
  'passkey_backup_registered (cible : la sauvegarde par passkey), passkey_backup_removed (cible : la sauvegarde '
  'par passkey retirée), passkey_backup_delivered (cible : l''appareil qui la reçoit) : ADR 0032, écrits par '
  'public.register_passkey_backup, public.remove_passkey_backup et public.deliver_passkey_backup seulement '
  '(refusés par public.record_auth_event), sans identifiant de passkey ni enveloppe. '
  'device_transfer_delivered (auteur : le compte, cible : l''appareil qui reçoit les clés) : ADR 0047, enveloppe '
  'd''un transfert entre appareils par QR code relevée, écrit par public.deliver_device_transfer seulement '
  '(refusé par public.record_auth_event), sans clé publique ni enveloppe. '
  'account_deleted (auteur et cible : le compte supprimé) : ADR 0049, suppression du compte par son titulaire, '
  'écrit par public.delete_own_account seulement (refusé par public.record_auth_event), juste avant la '
  'suppression ; conservé après elle (journal sans clé étrangère), sans email ni pseudo.';

-- -----------------------------------------------------------------------------
-- 2. Suppression du compte par son titulaire
-- -----------------------------------------------------------------------------

-- Pourquoi SECURITY DEFINER : authenticated n'a aucun droit sur auth.users,
-- auth.sessions, auth.mfa_factors, auth.audit_log_entries, auth.flow_state,
-- private.session_reauthentications ni audit.audit_log ; la fonction est le
-- seul chemin, et elle ne peut viser que le compte du JWT (aucun paramètre :
-- aucune référence directe d'objet à falsifier). Pourquoi VOLATILE : elle écrit. Pourquoi plpgsql : contrôles
-- successifs, verrou, et nombre de lignes supprimées vérifié.
create function public.delete_own_account()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  -- Compte lu dans le JWT vérifié par PostgREST (claim sub), jamais dans un
  -- paramètre.
  v_user_id uuid := (select auth.uid());
  v_email text;
  v_deleted integer;
begin
  -- a. Requête sans compte (aucun JWT, rôle de service sans sub) : refus.
  -- En pratique anon et service_role n'ont pas EXECUTE ; c'est une défense en
  -- profondeur pour le propriétaire et les appels internes.
  if v_user_id is null then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- b. Verrou propre au compte, pour la durée de la transaction : deux
  -- demandes simultanées du même compte se sérialisent (voir l'en-tête).
  -- Espace de noms « account_deletion: » : ne se confond pas avec les verrous
  -- de pseudos (private.lock_pseudos), qui hachent le pseudo seul.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('account_deletion:' || v_user_id::text, 0)
  );

  -- c. Session liée à un appareil actif et vérifié du compte (B1, N7).
  -- Après le verrou : une seconde demande concurrente voit ici la session
  -- supprimée par la première.
  if not private.current_session_is_active_device() then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- d. Authentification récente (et aal2 si MFA vérifiée) : sinon, rien
  -- n'est changé ; le site redemande le mot de passe (et le code TOTP) puis
  -- enregistre une preuve de réauthentification pour cette session
  -- (public.record_session_reauthentication) avant de rappeler.
  if not private.request_is_recently_authenticated() then
    return 'reauthentication_required';
  end if;

  -- Journal d'abord : l'événement survit à la suppression (journal sans clé
  -- étrangère, en ajout seul). Sans IP (écrit en base) ni autre donnée.
  perform private.record_audit_event('account_deleted', v_user_id, v_user_id);

  -- Adresse du compte, lue AVANT la suppression (ligne verrouillée : une
  -- modification concurrente de l'adresse par GoTrue attend la fin de la
  -- transaction). Sert seulement au repérage des entrées du journal de
  -- GoTrue ci-dessous ; jamais renvoyée ni journalisée.
  select u.email into v_email from auth.users as u where u.id = v_user_id for update;

  -- Journal de GoTrue (auth.audit_log_entries) : SANS clé étrangère, il n'est
  -- effacé ni par la cascade ni par l'API d'administration, et il contient
  -- l'adresse email (actor_username, traits.user_email) et l'IP (ip_address)
  -- du compte. La politique de confidentialité promet qu'il ne reste que
  -- notre journal, sans email : on efface donc les entrées du compte, comme
  -- auteur (actor_id, actor_username) ou comme cible d'une action
  -- d'administration (traits.user_id, traits.user_email). Structure relevée
  -- sur GoTrue v2.198 (payload json : action, actor_id, actor_username,
  -- actor_via_sso, log_type, traits). Comparaison de l'email sans casse :
  -- GoTrue normalise l'adresse en minuscules, une ancienne entrée pourrait ne
  -- pas l'être. Le repérage par email vise ce compte, un ancien compte
  -- supprimé de la même adresse, mais aussi un compte encore actif qui aurait
  -- porté cette adresse avant d'en changer (email unique dans auth.users à un
  -- instant donné seulement) : des entrées de ce journal technique de l'autre
  -- compte peuvent alors être effacées. Impact limité, accepté (ADR 0049,
  -- Conséquences, N7).
  delete from auth.audit_log_entries as e
  where e.payload ->> 'actor_id' = v_user_id::text
     or e.payload -> 'traits' ->> 'user_id' = v_user_id::text
     or (v_email is not null
         and (pg_catalog.lower(e.payload ->> 'actor_username') = pg_catalog.lower(v_email)
              or pg_catalog.lower(e.payload -> 'traits' ->> 'user_email') = pg_catalog.lower(v_email)));

  -- États de connexion PKCE ou OAuth de GoTrue (auth.flow_state) : user_id et
  -- linking_target_id SANS clé étrangère ; éphémères, mais rattachés au
  -- compte (et porteurs de jetons de fournisseur éventuels).
  delete from auth.flow_state as f
  where f.user_id = v_user_id or f.linking_target_id = v_user_id;

  -- Suppression du seul compte de la requête ; les cascades (en-tête)
  -- effacent toutes ses données dans la même instruction. Les vérifications
  -- des clés étrangères NO ACTION et les triggers AFTER s'exécutent avant la
  -- fin de l'instruction : une erreur annule tout, journal compris.
  delete from auth.users as u where u.id = v_user_id;
  get diagnostics v_deleted = row_count;

  -- Défense en profondeur : impossible après le contrôle c (la session
  -- appartient au compte, et le verrou empêche une suppression concurrente
  -- par cette fonction), mais une suppression hors de cette fonction (API
  -- d'administration) pourrait l'avoir précédée. Erreur : la transaction est
  -- annulée, aucun événement account_deleted orphelin n'est gardé.
  if v_deleted <> 1 then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  return 'deleted';
end;
$$;

comment on function public.delete_own_account() is
  'Supprime le compte de la requête (auth.uid() du JWT, aucun paramètre) et, par les cascades, toutes ses '
  'données : profil, clés et sauvegardes, appareils et sessions, contacts et invitations dans les deux sens, '
  'calendriers avec items (livrés et gelés compris), clés, réactions et vues, ses lignes de destinataire, '
  'réactions et vues dans les calendriers des autres, abonnements push, MFA, et ses entrées des tables de GoTrue '
  'sans clé étrangère (auth.audit_log_entries : auteur ou cible par identifiant ou email ; auth.flow_state) '
  '(ADR 0049, D1). Appelée par '
  'authenticated avec le jeton de l''utilisateur (RPC PostgREST), jamais service_role. Exige une session '
  'liée à un appareil actif et vérifié (sinon 42501 « opération non autorisée », comme sans compte dans le '
  'JWT) puis une authentification récente (private.request_is_recently_authenticated : premier facteur de '
  'moins de 10 minutes par amr ou preuve de réauthentification de la session, aal2 si MFA vérifiée), sinon '
  'renvoie ''reauthentication_required'' sans rien changer. Verrou consultatif de transaction par compte ; '
  'journalise account_deleted (auteur et cible : le compte, conservé après la suppression) ; le pseudo est '
  'gelé 30 jours (trigger release_pseudo) ; les fichiers chiffrés sont supprimés par la maintenance horaire '
  '(public.list_orphan_media). Renvoie ''deleted''.';

-- EXECUTE à authenticated SEULEMENT : anon n'a pas de compte ; service_role
-- n'en a pas besoin (ADR 0049, D1 : le serveur ne décide pas seul ; la
-- procédure manuelle est un bloc SQL exécuté par l'exploitant, D5,
-- docs/securite/demandes-rgpd.md).
revoke all on function public.delete_own_account() from public, anon, authenticated, service_role;
grant execute on function public.delete_own_account() to authenticated;
