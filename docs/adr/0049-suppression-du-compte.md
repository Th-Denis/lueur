# 0049. Suppression du compte depuis l'application

- Statut : accepté (demande de Thibaut du 2026-12-21 : « commence par la suppression du compte »,
  lot A de la grille ASVS ; détails décidés par Claude). Met en œuvre la promesse de
  `docs/legal/PRIVACY.md` et `docs/legal/TERMS.md` et l'exigence 14.2.4 de l'ASVS 5.0
  ([docs/securite/asvs.md](../securite/asvs.md)).
- Date : 2026-12-21

## Contexte

La politique de confidentialité promet qu'on peut « supprimer votre compte, directement dans
l'application », avec un effacement définitif des données et des photos chiffrées sous 30 jours,
sauvegardes comprises ; seuls les journaux de sécurité (sans email, pseudo ni contenu) restent
jusqu'à 12 mois, et le pseudo libéré reste réservé 30 jours. La revue ASVS de l'étape 8d-3 a
constaté qu'aucune page, action ni fonction ne le permettait : c'est un bloquant de la bêta.

Le schéma a été conçu pour cette suppression (ADR 0008, 0015, 0022) : toutes les tables du compte
dépendent de `auth.users` ou de `public.profiles` en `ON DELETE CASCADE` (clés, sauvegardes,
appareils, sessions, contacts et invitations, calendriers, items et leurs clés, réactions, vues,
abonnements push, MFA) ; le journal `audit.audit_log` et `private.released_pseudos` sont sans clé
étrangère, donc conservés ; les fichiers du bucket `item-media` d'items disparus sont désignés par
`public.list_orphan_media` et supprimés par la tâche de maintenance horaire, par l'API de stockage
(Supabase interdit leur suppression SQL).

Contraintes : la suppression est irréversible et détruit aussi ce que les proches ont reçu ; un
mot de passe volé ne doit pas suffire à détruire un compte (le même principe que la révocation
d'un autre appareil, ADR 0012) ; aucune énumération ni donnée sensible dans les journaux.

## Décision

### D1. Une fonction SQL décide et supprime

`public.delete_own_account()` (`SECURITY DEFINER`, `EXECUTE` à `authenticated` seul) est
appelée avec le jeton de l'utilisateur (client « utilisateur » du site, jamais `service_role`) :
la base ne croit pas le serveur sur parole et lit elle-même l'identité dans le JWT. Elle exige,
dans cet ordre :

1. un compte dans le JWT (`auth.uid()`), sinon `42501` ;
2. une session liée à un **appareil actif et vérifié** (`private.current_session_is_active_device`),
   sinon `42501` ;
3. une **authentification récente** (`private.request_is_recently_authenticated` : premier
   facteur de moins de 10 minutes, par le claim `amr` ou une preuve de réauthentification de la
   session ; `aal2` si le compte a un facteur MFA vérifié), sinon elle renvoie
   `reauthentication_required` sans rien changer.

Un verrou consultatif de transaction par compte est pris **avant** les contrôles 2 et 3 (juste
après le contrôle 1) : une seconde demande simultanée attend la première, puis refait les
contrôles sur l'état validé et reçoit `42501` (la session n'existe plus) au lieu d'écrire un
second événement. Puis, dans la même transaction : événement `account_deleted` dans le journal
(acteur et cible : le compte), effacement des lignes du compte dans le journal et les états de
connexion de GoTrue (`auth.audit_log_entries`, `auth.flow_state`, sans clé étrangère, qui
peuvent porter l'email), puis `DELETE FROM auth.users` du seul compte de la requête (défense en
profondeur : si exactement une ligne n'est pas supprimée, `42501` et tout est annulé) ; elle
renvoie `deleted`. Les cascades existantes font le reste ; le trigger `release_pseudo` gèle le
pseudo 30 jours.

Pourquoi un appareil vérifié : avec un mot de passe volé, un attaquant ouvre une session sur un
nouvel appareil, jamais vérifié faute de clés ; il ne doit pas pouvoir détruire le compte. Celui
qui a perdu toutes ses clés (ni appareil, ni phrase, ni kit, ni passkey) écrit à l'adresse de
contact : procédure manuelle (D5).

### D2. Parcours : confirmation tapée, mot de passe dans le même formulaire

Section « Supprimer mon compte » en bas de `/reglages/securite` :

- texte d'avertissement : suppression définitive ; les calendriers envoyés disparaissent aussi
  pour les proches, même les cases déjà ouvertes ; les photos reçues disparaissent ; rien ne peut
  être restauré ;
- champ de confirmation : taper `SUPPRIMER` (comparaison exacte, validée par Zod côté client et
  serveur) ;
- mot de passe actuel, et code de l'application d'authentification si la MFA est active.

L'action serveur enchaîne : contrôles communs (session vérifiée, étape MFA, Zod), lecture de
l'adresse email (pour l'alerte, D3), réauthentification par session de preuve
(`reauthenticateWithPassword`, ADR 0012 : compteurs `sign_in` et `mfa_verify`, anti-rejeu TOTP),
puis `delete_own_account`. Pourquoi redemander le mot de passe même après une connexion récente :
une action irréversible mérite une saisie explicite, et le formulaire reste le même pour tous.

Après `deleted` : cookies de session et d'appareil expirés (la session n'existe plus), puis
renvoi vers `/compte-supprime`, page publique fixe. Avant l'appel au serveur, rien n'est effacé ;
après le succès, le navigateur efface le coffre local des clés du compte et ses traces locales
(épingles de clés, révisions, cases vues, réactions) et se désabonne du web push : un appareil
partagé ne garde rien du compte supprimé.

### D3. Email de confirmation sans contenu

Une alerte `account_deleted` (texte fixe : le compte Lueur associé à cette adresse a été
supprimé ; si ce n'est pas vous, écrivez-nous) part après la suppression, vers l'adresse lue
**avant** (le compte n'existe plus ensuite), hors plafond des alertes (un seul envoi possible par
compte). Règle 10 respectée : ni pseudo, ni nombre de photos, ni lien de connexion.

### D4. Effacement des fichiers et délais

- Lignes : effacées immédiatement par la cascade, dans la transaction de la suppression.
- Fichiers chiffrés : supprimés par la tâche de maintenance horaire (`list_orphan_media`, 500 par
  passage) ; un compte très fourni peut demander quelques passages. Le délai reste très en deçà
  des 30 jours promis.
- Sauvegardes de l'hébergeur : elles expirent selon leur rétention (à vérifier sur Supabase
  Cloud, point déjà listé dans la grille ASVS) ; c'est ce que couvre la mention « sous 30 jours,
  sauvegardes comprises ».
- Conservé : le journal de sécurité (sans email, pseudo ni contenu, purgé à 1 an), le pseudo
  gelé 30 jours, les compteurs de limitation (empreintes à clé, purgés à 24 h).

### D5. Export et procédure manuelle

L'**export** des données reste « sur demande par email » pendant la bêta privée : le serveur ne
détient que des données chiffrées, et l'export utile (photos en clair) ne peut se faire que sur
l'appareil ; il fera l'objet d'une décision séparée. `PRIVACY.md` est corrigé en conséquence. La
procédure manuelle (perte de toutes les clés, ou demande par email) est écrite dans
[docs/securite/demandes-rgpd.md](../securite/demandes-rgpd.md) : vérification de la demande
depuis l'adresse du compte, puis journal `account_deleted` (acteur NULL) et suppression de la
ligne `auth.users` dans une même transaction (mêmes cascades) ; l'export « sur demande » y est
décrit (données que le serveur détient en clair).

## Alternatives écartées

- **Suppression par l'API d'administration de GoTrue depuis le serveur (`service_role`)** : le
  serveur seul déciderait de la fraîcheur de l'authentification ; le choix du projet est que la
  base décide (ADR 0008, 0012). Le `DELETE` SQL de `auth.users` produit les mêmes cascades,
  `auth.sessions` comprises.
- **Suppression différée (délai de grâce de 7 ou 30 jours)** : plus protecteur contre un vol de
  session, mais demande un état « suppression demandée » dans toutes les règles d'accès et une
  tâche planifiée ; l'appareil vérifié et la réauthentification couvrent déjà le vol de mot de
  passe. À reconsidérer pour l'ouverture publique.
- **Code envoyé par email** (`reauthenticate` de GoTrue) : prouve l'accès à la boîte mail, pas la
  connaissance du mot de passe (même raison que l'ADR 0012).
- **Supprimer les fichiers tout de suite depuis l'action serveur** : la liste des fichiers devrait
  être lue avant la suppression puis effacée après, avec un état intermédiaire à gérer en cas
  d'échec ; la tâche horaire, déjà testée, fait la même chose sans nouveau code.

## Conséquences

- **Relecture de sécurité (B1, bloquant, corrigé)** : la procédure manuelle supprimait sur la foi
  d'un email « venu de l'adresse du compte », falsifiable. Elle exige désormais une confirmation
  envoyée à notre initiative à l'adresse lue dans Supabase Auth, aucun appareil vérifié actif, un
  délai de 7 jours, et un bloc SQL qui s'annule s'il ne supprime pas exactement un compte.
- **Appareil vérifié contrôlé avant le mot de passe (N4)** : le cas d'usage lit l'appareil de la
  session sous RLS avant la réauthentification ; un appareil sans clés n'essaie pas le mot de
  passe et ne consomme pas de tentative. La base refait le contrôle.
- **Fonction `SECURITY DEFINER` dans `public` (N3)** : gardée telle quelle, sans enveloppe
  `INVOKER` : aucun paramètre, `search_path` vide, `EXECUTE` à `authenticated` seul, et liste
  blanche du test pgTAP 008 qui la désigne comme la seule fonction de ce genre ; une enveloppe
  n'ajouterait aucune protection.
- **Autres appareils (N6)** : seul le navigateur où la suppression a lieu est effacé. Sur les
  autres, le coffre local reste, inutilisable (le compte n'existe plus, aucune donnée ne se
  déchiffre plus faute de fichiers) ; la page `/compte-supprime` conseille d'y effacer les
  données du site.
- **Journal de GoTrue (N1, N2, N7)** : `auth.audit_log_entries` garde, pour tous les comptes
  actifs, l'email et l'IP en clair sans purge, ce que la politique de confidentialité ne dit pas ;
  et son parcours complet à chaque suppression s'allongera avec lui (délai de 8 s). Suite
  décidée : purge du journal de GoTrue par la tâche de maintenance, durée alignée sur la
  politique, dans une PR séparée (constat antérieur à cette fonctionnalité). Le repérage par
  email peut effacer des entrées d'un autre compte qui aurait porté la même adresse avant d'en
  changer : impact limité à ce journal technique, accepté.

- **Délai d'exécution** : la cascade s'exécute en une seule instruction, soumise au
  `statement_timeout` du rôle `authenticated` (8 s, migration `20261216090000`). Un compte très
  fourni qui le dépasserait verrait sa suppression annulée sans dommage (tout ou rien) ; repli par
  la procédure manuelle (D5). À mesurer sur un compte de l'alpha bien rempli.

- Nouvelle valeur `account_deleted` de `audit.audit_action` et de l'alerte de sécurité.
- Une politique RLS n'est pas modifiée, mais une nouvelle fonction `SECURITY DEFINER` exposée à
  `authenticated` supprime des données : à signaler dans la PR (règle 6), avec ses tests de
  sécurité (sans session, appareil non vérifié, authentification ancienne, `aal1` avec MFA, autre
  compte inchangé, cascades complètes).
- Les proches perdent les calendriers du compte supprimé sans être prévenus : un avis de
  disparition aux destinataires est hors périmètre (il révélerait une information sur un tiers par
  email ; à étudier avec les notifications mobiles).
- L'application mobile (étape 10) devra offrir la même suppression (exigence des stores).
