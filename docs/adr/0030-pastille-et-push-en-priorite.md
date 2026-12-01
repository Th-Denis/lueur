# 0030. Pastille sur l'icône et notifications de l'app en priorité

- Statut : accepté (demande de Thibaut du 2026-12-01 ; détails décidés par Claude). Complète les
  ADR 0020 (email du jour de révélation) et 0021 (web push).
- Date : 2026-12-01

## Contexte

Depuis l'ADR 0029, Lueur s'installe sur l'écran d'accueil. Cela ouvre deux possibilités :

- sur iPhone, les notifications web push ne sont permises qu'aux sites installés (iOS 16.4 et
  plus) : l'installation les rend enfin possibles ;
- l'API de pastille (`navigator.setAppBadge`) pose une pastille sur l'icône de l'application
  installée : iOS et iPadOS (notifications acceptées), macOS, Windows (Chrome, Edge). Chrome sur
  Android ne la gère pas, mais le système y affiche déjà un point tant qu'une notification n'est
  pas lue.

Thibaut veut garder les emails pour le transactionnel de base et faire passer l'annonce « une case
s'est ouverte » par l'application.

## Décision

### D1. Pastille sans chiffre

- À chaque push du jour de révélation (vide, règle 10), le service worker affiche la notification
  au texte fixe ET pose une pastille **sans chiffre** (`setAppBadge()` sans argument).
- Pourquoi sans chiffre : le nombre de cases ouvertes serait déjà une information sur le contenu
  des calendriers ; un point dit seulement « il y a du nouveau », comme la notification elle-même.
- Elle est retirée au clic sur la notification et à l'ouverture des calendriers reçus (`/recus`).
- Un clic sur la notification mène désormais aux calendriers reçus (`/recus`) au lieu de « Mes
  calendriers » : c'est là que la case s'ouvre.

### D2. Email du jour de révélation en secours seulement

- `public.claim_due_notifications('email', …)` ne réserve plus un compte qui a au moins un
  abonnement web push : l'email n'est envoyé qu'aux comptes sans appareil abonné (et qui ont
  gardé l'option email).
- Un abonnement mort (réponse 410 du service de push) est supprimé au premier envoi ; comme le
  planificateur traite l'email avant le push à chaque passage, l'email part au passage suivant,
  le jour même. La réservation reste unique par compte, par jour et par canal.
- Les emails transactionnels (inscription, connexion, alertes de sécurité, invitations) ne
  changent pas.
- Page « Notifications » : l'activation sur cet appareil passe en premier ; l'option email est
  présentée comme un secours.

## Alternatives écartées

- **Pastille avec le nombre de cases** : plus parlante, mais fuite d'information sur le contenu
  des calendriers (règle 10).
- **Supprimer l'email du jour de révélation** : un compte sans appareil abonné (ordinateur partagé,
  navigateur sans push) ne serait plus jamais prévenu.
- **Envoyer l'email ET le push** : doublon que Thibaut veut éviter.

## Conséquences

- Migration `20261209090000_email_fallback_push` (corps de `claim_due_notifications` inchangé à
  une condition près), avec son retour arrière et ses tests pgTAP.
- Limites assumées : un compte abonné n'est prévenu que par push. Si le service de push est en
  panne passagère (autre réponse que 404 ou 410), l'abonnement est gardé et aucun email ne part ce
  jour-là. Si les clés VAPID du serveur sont absentes ou invalides, la route saute le canal push et
  ces comptes ne sont prévenus par aucun canal : les clés VAPID sont donc une configuration
  obligatoire dès qu'un abonnement existe.
- `/sw.js` modifié (pastille, cible du clic) : relecture de sécurité, comme toute modification du
  service worker (ADR 0029).
