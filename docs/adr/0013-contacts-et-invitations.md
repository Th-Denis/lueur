# 0013. Contacts et invitations

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30

## Contexte

L'étape 4 des specs ajoute les contacts, les invitations et la vérification des empreintes. Un
calendrier (étape 5) ne pourra viser que des contacts : il faut donc une relation entre comptes,
établie par une invitation acceptée, et la lecture des clés publiques d'un contact.

Contraintes des specs et de CLAUDE.md :

- invitation « par email ou pseudo » de destinataires ayant un compte ;
- **aucune énumération de comptes** : réponses identiques que le compte existe ou non (section
  7 bis, règle 12) ;
- limitation de débit sur les invitations (règle 13) ;
- emails sans contenu (règle 10) ;
- l'[ADR 0008](0008-schema-comptes-cles-appareils.md) a reporté à l'étape 4 la lecture du profil et
  des clés publiques par les autres comptes, « par des politiques additives ».

L'étape est découpée en trois PR : 4a schéma, 4b invitations côté web, 4c empreintes et
vérification signée. Cet ADR les couvre toutes les trois, section par section.

## Décision

### Tables

- `public.contact_invitations` : invitant, invité, statut (`pending`, `accepted`, `declined`,
  `cancelled`), expiration fixée par la base à 30 jours (720 heures, pour ne pas dépendre du fuseau
  de la session), au plus une invitation en attente par couple orienté. `cancelled` est réservé :
  une valeur d'enum ne se retire pas par un retour arrière.
- `public.contacts` : relation symétrique, une ligne par sens. Une clé étrangère de la table sur
  elle-même, `(contact_id, owner_id) → (owner_id, contact_id)` en cascade, impose en base que la
  ligne inverse existe et disparaisse avec elle.
- `private.contact_invitation_cooldowns` : délais de 30 jours, orientés (« `inviter_id` ne peut pas
  inviter `invitee_id` »), une seule règle pour deux causes : un refus retient l'invitant refusé
  envers l'invité, un retrait de B par A retient B envers A. Effacés dans les deux sens à la
  création d'une relation, purgés une fois échus. Aucun rôle de l'API n'y a accès, `service_role`
  compris : personne ne peut savoir qui a refusé ou retiré qui.

Écart aux specs (section 6) : pas de colonne `contacts.status`, l'attente étant portée par les
invitations ; `verified_fingerprint` est remplacé en 4c par la référence au jeu vérifié et la
signature du propriétaire (voir la section 4c).

### Écritures par le serveur seulement

Quatre fonctions `public` `SECURITY DEFINER`, exécutables par `service_role` seul et appelées par
des actions serveur (qui ajoutent Zod, le compteur par IP, le plancher de durée et l'email) :
`send_contact_invitation`, `accept_contact_invitation`, `decline_contact_invitation`,
`remove_contact`. Chacune reçoit la session et exige un appareil vérifié ; inviter et accepter
exigent un pseudo choisi.

- **Envoi** par email confirmé (`auth.users`) ou par pseudo. La fonction renvoie le compte à
  prévenir par email, ou NULL. Tous les cas silencieux renvoient NULL et sont **comptés** :
  compte inexistant, sans profil ou non invitable, soi-même, déjà contact, invitation déjà en
  attente, invitation réciproque visée par email, délai de réinvitation en cours. Sinon, le moment
  du verrouillage révélerait combien de comptes existent. Une invitation créée renvoie NULL elle
  aussi si l'email de synthèse de l'invité a déjà été attribué dans les 24 h.
- **Invitation réciproque** : si l'invité avait déjà invité l'invitant, l'envoi **par pseudo** vaut
  acceptation (l'invitant voit déjà ce pseudo). **Par email**, c'est un cas silencieux comme les
  autres et l'invitation de l'autre reste en attente : sinon l'invitant pourrait essayer des
  adresses jusqu'à voir le contact apparaître, et apprendre l'adresse de l'auteur de l'invitation
  (relecture de sécurité 4a, B1). Il accepte l'invitation reçue depuis sa liste, ou invite par
  pseudo. L'invitation réciproque est examinée **avant** le délai de réinvitation : un compte qui
  avait refusé ou retiré, puis invite lui-même, a changé d'avis.
- **Même éligibilité par les deux voies** : `private.account_is_invitable` (email confirmé, non
  supprimé, non anonyme, hors SSO, non banni), sans quoi la voie pseudo dirait qu'un compte non
  invitable existe sous ce pseudo (relecture 4a, N3).
- **Refus silencieux** : l'invitant n'est jamais informé, et ne peut pas réinviter pendant
  30 jours ; l'invité, lui, peut inviter l'invitant à tout moment.
- **Retrait** par l'un ou l'autre : les deux sens disparaissent. Celui qui est retiré ne peut pas
  réinviter pendant 30 jours ; celui qui a retiré le peut aussitôt.
- **L'invitant ne voit pas ses invitations envoyées** : sinon la liste révélerait quelles adresses
  ont un compte. Il voit le contact apparaître à l'acceptation.
- **Concurrence** : envoi, acceptation, refus et retrait appellent, avant tout contrôle de l'état
  du couple, `private.lock_contact_pair`, qui prend un verrou consultatif de transaction sur la paire non
  orientée, puis verrouille les deux profils `FOR KEY SHARE` dans l'ordre des `user_id`. Deux
  invitations croisées simultanées par pseudo donnent une acceptation (par email, la seconde est
  silencieuse) ; une double acceptation échoue proprement (P0002) ; une suppression de compte
  concurrente attend, sans interblocage ni échec de clé étrangère.

### Limites

- Par invitant : 20 invitations par 24 h, comptées en base sous verrou de ligne.
- Par IP : 50 par 24 h, comptées par le serveur comme les autres limites.
- Par invité : **un seul email de synthèse par 24 h** (« vous avez de nouvelles invitations »,
  texte fixe sans pseudo, règle 10), compté en base, au lieu d'un email par invitation : plusieurs
  comptes ne peuvent pas inonder une adresse, un email par invitation dirait combien de personnes
  invitent, et des invitations hostiles n'empêchent pas une invitation légitime d'être vue
  (relecture 4a, N2). Les invitations suivantes de la fenêtre sont créées et visibles dans
  l'application, sans email.
- La règle `('contact_invitation_email', 'ip')` existe aux mêmes valeurs bien qu'aucune enveloppe
  ne l'atteigne : `private.record_auth_attempt` lit la règle en `into strict`, et le test 007
  exige une règle pour chaque couple (opération, sujet).

### Lecture

- L'invité voit ses invitations reçues, en attente et non expirées ; chaque compte voit ses lignes
  de contacts. Toujours depuis un appareil vérifié, comme les autres données sensibles.
- **Profils des autres comptes** : la RLS filtrant des lignes et non des colonnes, une politique sur
  `profiles` exposerait le fuseau. Une vue `public.contact_profiles` (`security_invoker`) s'appuie
  sur `private.visible_contact_profiles()` (`SECURITY DEFINER`, `STABLE`) et ne renvoie que
  `user_id` et `pseudo`, pour les contacts et les invitants d'une invitation reçue en attente.
- **Clés publiques** : politique additive `user_keys_select_contacts`, jeux actifs **et
  remplacés** (vérification de signatures antérieures à une rotation ; 4c ne lit que les jeux
  actifs et affiche l'alerte « clé changée », sans l'ancienne empreinte). `published_by_device_id` est retiré de la lecture par un droit par
  colonne, pour qu'aucun contact ne voie l'identifiant d'un appareil d'un autre compte.
  `user_key_backups` reste au propriétaire seul.

### Journal

`contact_invitation_sent`, `contact_invitation_accepted`, `contact_invitation_declined` (cible :
l'invitation) et `contact_removed` (cible : l'autre compte), sans pseudo ni email. Aucun email
n'est envoyé à l'acceptation.

### Côté web (4b)

- **Page `/contacts`** : session et étape MFA, pseudo choisi, appareil vérifié. Un seul champ
  « email ou pseudo » (un « @ » décide de la voie) ; la confirmation est la même que le compte
  existe ou non. Le navigateur ne reçoit que des pseudos et les identifiants nécessaires aux
  actions.
- **Durée de réponse constante** : l'envoi d'une invitation répond toujours en 1 s au moins, quelle
  que soit l'issue (exception comprise), et l'email de synthèse part **après** la réponse
  (`after()` de Next.js), adresse lue dans Supabase Auth (relecture 4a, N1). Sans cookie posé par
  cet envoi, `after()` convient ici, contrairement au lien magique (ADR 0009).
- **Compteurs par IP** : `contact_invitation` pour l'envoi, `contact_change` pour accepter, refuser
  et retirer (relecture 4b, N1 ; règle 13 ; 200 par 24 h, verrou d'1 h doublé, plafond 24 h,
  migration `20261130110000`), consommés avant la base.
- **Validation Zod côté client aussi** avant chaque action, et revalidation par le serveur
  (relecture 4b, N3).

### Vérification des clés d'un contact (4c)

Les specs (section 4) demandent une empreinte comparable en personne, « pour empêcher un serveur
malveillant de substituer une clé publique ».

- **Numéro de sécurité** : `computeSafetyNumber` (étape 2) donne 60 chiffres, identiques sur les
  deux appareils, affichés en trois lignes de quatre groupes. Le code QR est reporté au mobile
  (étape 10) : sur le web, il faudrait une caméra et une bibliothèque de lecture.
- **Vérification SIGNÉE par le propriétaire** : après comparaison, l'appareil signe avec la clé
  Ed25519 du compte le message `lueur/contact-verification/v1`, identifiant du propriétaire,
  identifiant du contact, clé X25519 et clé Ed25519 du contact (champs préfixés de leur longueur,
  `packages/crypto/src/contact-verification.ts`, règle 6). Le serveur ne fait que stocker la
  signature et la référence au jeu de clés vérifié.
- **L'appareil décide, pas le serveur** : à chaque affichage, le navigateur revérifie la signature
  avec la clé publique de signature de son **coffre local**, sur les clés **actuelles** du
  contact. Un serveur qui substituerait une clé ou réécrirait la vérification ne peut pas produire
  de signature valide sans la clé privée du propriétaire : le contact apparaît « clé changée ».
  Seule exception, consignée dans les conséquences : la ré-exposition d'un **ancien** jeu du
  contact avec son ancienne signature (relecture 4c, N1).
- **On ne signe jamais sans avoir comparé** : la confirmation n'est proposée que si le numéro est
  affiché, et la signature porte sur les clés figées à l'ouverture de la comparaison (relecture
  4c, N2 et N4). Signer sa propre vérification est refusé par `packages/crypto` (N3).
- **Alerte de changement de clé** : une vérification qui ne vaut plus pour les clés actuelles
  (rotation du contact, rotation de ses propres clés, ou donnée altérée) donne l'état « clé
  changée : à vérifier de nouveau » et une alerte en tête de la liste. Toute donnée inattendue
  donne « non vérifié » ou « clé changée », jamais « vérifié » (échec fermé).
- **Base** (migration `20261130120000`) : colonnes `verified_key_id`, `verification_signature`
  (64 octets) et `verified_at` de `public.contacts`, toutes nulles ou toutes renseignées ; clé
  étrangère composite qui impose que le jeu vérifié appartienne au contact. Écriture par
  `public.set_contact_verification` (`service_role`, appareil vérifié, jeu **actif** du contact
  seulement, journalisée `contact_verified`) ; la lecture reste réservée au propriétaire
  (`contacts_select_own`). La base ne vérifie pas la signature (pas d'Ed25519 en SQL), et ce n'est
  pas nécessaire : elle n'est pas juge.
- **Écart aux specs** (section 6, `verified_fingerprint`) : une empreinte en texte stockée par le
  serveur serait aussi falsifiable que la clé qu'elle décrit ; la référence au jeu de clés et la
  signature du propriétaire la remplacent.
- **Débit** : la vérification consomme le compteur par IP `contact_change`, comme les autres
  opérations sur ses propres contacts.

## Alternatives écartées

- **Une seule table `contacts` avec un statut** (specs) : mélange la demande et la relation, et
  rend la symétrie plus difficile à imposer.
- **Montrer les invitations envoyées à l'invitant**, avec annulation : énumération des comptes.
- **Politique SELECT sur `profiles`** pour les contacts : expose le fuseau et les autres colonnes.
- **Table de profils publics** : recopie le pseudo. **Vue `SECURITY DEFINER`** : signalée par le
  linter, et contraire à la règle « `SECURITY DEFINER` dans `private` ».
- **Relire les invitations refusées pour le délai** : un retrait n'a pas d'invitation ; une table
  unique de délais sert les deux causes.
- **Booléen « vérifié » ou empreinte stockés par le serveur** (4c) : un serveur malveillant les
  réécrirait après avoir substitué une clé.
- **Vérification gardée seulement dans le navigateur** (IndexedDB) : perdue avec l'appareil, et
  absente des autres appareils du compte ; la signature stockée sur le serveur reste vérifiable
  partout où le compte a ses clés.
- **Vérification par le serveur de la signature** (4c) : n'ajoute aucune garantie, le serveur
  n'étant pas digne de confiance sur ce point ; seule la vérification par l'appareil compte.
- **Email à l'invité pour un compte inexistant** (« créez un compte ») : ferait de Lueur un relais
  de spam ; la V1 ne vise que des comptes existants.

## Conséquences

- **Email de synthèse émis à la première invitation** (2e relecture 4a, N3) : les invitations des
  24 h suivantes n'en déclenchent pas, et un compte malveillant peut consommer d'avance l'email
  quotidien d'une cible (disponibilité seulement : les invitations restent visibles dans
  l'application). Un envoi différé et regroupé par tâche planifiée est prévu à l'étape 8, avec
  les autres tâches planifiées.
- **Compte non invitable inerte** (2e relecture 4a, N1) : un compte banni ou supprimé ne peut ni
  inviter ni être accepté, et ses invitations en attente deviennent invisibles.
- **Email perdu si le processus s'arrête juste après la réponse** (relecture 4b, N2) : le
  compteur d'emails est consommé en base avant l'envoi ; si l'hébergement arrête le conteneur
  avant la fin de la tâche `after()`, l'invité n'a pas d'email pendant 24 h (ses invitations
  restent visibles). L'envoi différé et regroupé de l'étape 8 corrige ce point.
- **Pas de blocage durable** : un compte refusé ou retiré peut réinviter tous les 30 jours. Accepté
  pour la bêta entre amis (consigné dans SECURITY.md) ; une fonction « bloquer ce compte » sera
  ajoutée avant toute ouverture publique (relecture 4a, N4).
- Le temps de réponse diffère selon les cas en base : 4b impose une durée de réponse constante et
  envoie l'email hors du chemin de la réponse (relecture 4a, N1).
- `select *` sur `user_keys` renvoie désormais 42501 (droit par colonne) : le code nomme ses
  colonnes.
- Purges `private.purge_contact_invitations()` et `private.purge_contact_invitation_cooldowns()`
  fournies, planifiées à l'étape 8 avec les autres.
- Un contact voit les dates de rotation des clés de ses contacts.
- **Vérification liée aux clés du propriétaire** (4c) : une rotation de ses propres clés rend
  toutes ses vérifications « à refaire ». Accepté : la rotation est rare et l'alerte invite à
  comparer de nouveau. La vérification n'est pas réciproque : chacun vérifie de son côté.
- **Un serveur peut effacer une vérification** (4c) : le contact apparaît alors « non vérifié »,
  jamais « vérifié » à tort. Une alerte en cas de disparition demanderait un état local ; reporté.
- **Retour à un ancien jeu de clés** (relecture 4c, N1) : le message signé ne dit pas quel jeu
  est le plus récent. Un serveur malveillant pourrait présenter comme actif un jeu remplacé du
  contact (par exemple celui d'un appareil volé), avec l'ancienne signature : le contact
  apparaîtrait « vérifié ». Sans fonction de rotation des clés (« à venir »), ce cas n'existe pas
  encore. **Condition bloquante de l'étape qui introduira la rotation** : une parade (déclaration
  de transition signée par l'ancienne clé, ou numéro de séquence signé avec un plafond mémorisé
  sur l'appareil).
