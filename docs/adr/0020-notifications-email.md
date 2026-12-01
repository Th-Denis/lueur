# 0020. Notifications du jour de révélation, par email (étape 7b-1)

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici). Complété par l'ADR 0030 :
  l'email du jour de révélation n'est plus envoyé qu'aux comptes sans abonnement web push (il
  devient un secours) ; les emails transactionnels ne changent pas.
- Date : 2026-11-30

## Contexte

Specs, section 2 : « notifications push et email le jour d'une révélation » ; section 5 :
« notifications planifiées par destinataire selon son fuseau » ; règle 10 du CLAUDE.md :
« notifications et emails sans aucun contenu ni aperçu ». Aucune fonctionnalité propre à Supabase
Cloud (specs, section 3) : la planification doit marcher à l'identique une fois Supabase
auto-hébergé sur Scaleway.

Acquis : le serveur web envoie déjà des emails par SMTP, à textes fixes et sans lien
(`security-mailer.ts`, ADR 0010 et 0013) ; `private.can_access_item` est la seule règle
d'ouverture (heure du serveur, fuseau effectif).

## Décision

L'étape 7b est découpée : **7b-1** (cette décision) : planification et email ; **7b-2** : web push
(service worker, clés VAPID, abonnements), dans un ADR à part, qui réutilise la planification.

### D1. Déclenchement : une route interne appelée par un planificateur externe

- `POST /api/internal/notifications/dispatch`, protégée par un secret
  (`Authorization: Bearer <LUEUR_NOTIFICATION_DISPATCH_SECRET>`, forme imposée ci-dessous),
  comparé en temps constant par `@lueur/crypto/server` (règle 2). Sans la variable, la route
  répond 404 : elle est désactivée. Tout refus est un 404 vide, identique.
- Appelée toutes les 10 minutes par un déclencheur cron de Scaleway Serverless Containers
  (Terraform, étape 9) ; en local et en e2e, directement.
- Pourquoi pas pg_cron et pg_net : ils feraient appeler le site par la base, avec le secret
  stocké en base, et dépendraient d'extensions à reproduire à l'auto-hébergement.
- La route ne renvoie que des compteurs (`{ sent, failed }`), jamais une adresse.
- Le secret est en base64url, de 43 à 512 caractères (256 bits au moins), refusé au démarrage
  sinon (relecture de sécurité, N3). Chaque refus est signalé par un code technique anonyme (N5).
  Le 404 vide d'un refus diffère du 404 HTML d'une adresse inconnue : l'existence de la route se
  devine, sans rien apprendre du secret (N4, limite assumée).
- **À confirmer avant l'étape 9** (relecture, question 1) : que le déclencheur cron de Scaleway
  peut envoyer l'en-tête `Authorization`. Sinon, revoir le mode de transmission du secret (corps
  de la requête, ou conteneur privé), sans jamais affaiblir la comparaison.

### D2. Décision en base : qui notifier, une fois par jour

- `public.claim_due_notifications(p_channel, p_limit)`, `service_role` seulement : renvoie les
  destinataires qui ont, aujourd'hui dans leur fuseau effectif, au moins une case **déjà
  ouverte** (`can_access_item`, heure du serveur), dont l'option email est active et qui n'ont
  pas encore été notifiés ce jour-là sur ce canal ; elle enregistre ces envois dans la même
  transaction (« réservation »). Un seul email par destinataire et par jour local, quel que soit
  le nombre de cases ou de calendriers.
- Pourquoi réserver avant d'envoyer (au plus une fois) : une panne SMTP fait perdre une
  notification ; un envoi répété, lui, serait du harcèlement. Les échecs sont comptés par un code
  technique anonyme.
- Deux appels simultanés ne notifient pas deux fois (clé primaire et verrou consultatif).
- Réservations par lots de 25, 8 lots au plus et 4 minutes au plus par passage : un passage ne
  chevauche pas le suivant, et un SMTP lent ne fait perdre que le lot en cours ; le reste,
  toujours dû, part au passage suivant.
- Les envois enregistrés ne gardent que le compte, le jour local et le canal, et sont effacés
  après 7 jours : la base n'apprend rien de plus que ce qu'elle sait déjà (l'ouverture d'une case
  à une date).

### D3. Contenu : aucun

Texte fixe, choisi dans la liste fermée du mailer : « Une case de l'un de vos calendriers s'est
ouverte aujourd'hui sur Lueur. » Ni titre, ni expéditeur, ni nombre de cases, ni lien (comme les
emails de sécurité : un email sans lien ne sert pas de modèle d'hameçonnage), avec le rappel de
taper soi-même l'adresse du site et la façon de couper ces emails.

### D4. Préférence par compte

- `profiles.notify_by_email`, vrai par défaut : la notification est la raison d'être d'un
  calendrier offert ; elle se coupe en un clic dans « Réglages > Notifications ».
- Écrite par une fonction `service_role` appelée par une action serveur (Zod, session, MFA,
  compteur par IP), comme les autres réglages.
- Pourquoi vrai par défaut malgré l'exposition au fournisseur de messagerie (relecture,
  question 3) : un calendrier offert à des grands-parents n'a de sens que s'ils savent qu'une case
  s'est ouverte ; l'email ne dit rien d'autre que « Lueur » et une date d'envoi.
- Limite assumée pour la bêta (relecture, question 2) : couper les emails exige un appareil
  vérifié. Une personne qui a perdu tous ses appareils et sa phrase ne peut plus les couper
  qu'en supprimant son compte. L'en-tête `List-Unsubscribe`, attendu par les grands fournisseurs
  pour les envois en volume, sera traité avec Scaleway TEM à l'étape 9 (sa forme `mailto:`
  respecte la règle « aucun lien »).

## Conséquences

- Variable nouvelle : `LUEUR_NOTIFICATION_DISPATCH_SECRET` (facultative ; à générer pour la bêta).
- 7b-2 ajoutera le canal `push` à la même réservation.
- Le délai de notification est d'au plus 10 minutes après l'ouverture.
- Limite assumée : une case qui s'ouvre dans les 10 dernières minutes d'une journée locale peut ne
  pas être notifiée, le passage suivant tombant le lendemain. Une période de grâce rendrait
  possibles deux emails autour de minuit ; la règle « au plus un par jour » prime.
- Un compte banni ou supprimé n'est jamais notifié ; une adresse non confirmée non plus.

## Alternatives écartées

- **pg_cron + pg_net** : secret stocké en base, extensions propres à l'hébergement.
- **File d'attente pgmq** (prévue par la section 8 bis des specs, relecture, question 4) : la
  table des réservations en tient lieu (une ligne par envoi, posée avant l'envoi) ; une file
  ajouterait une extension et un consommateur sans rien garantir de plus pour un envoi « au plus
  une fois ». À reconsidérer si les notifications deviennent nombreuses (publications publiques).
- **Une notification par case ou par calendrier** : plus de messages, plus de métadonnées, et
  rien de plus pour le destinataire, qui ouvre de toute façon l'application.
- **Envoi au moins une fois (réessai)** : risque de doublons ; la notification est un confort.
- **Lien vers le calendrier dans l'email** : identifiant dans un email, modèle d'hameçonnage.
