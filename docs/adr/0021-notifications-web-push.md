# 0021. Notifications web push sans contenu (étape 7b-2)

- Statut : accepté. L'exception à la règle 2 (VAPID par `node:crypto`) a été validée par Thibaut le
  2026-11-30 ; les autres décisions ont été prises en autonomie par Claude le même jour, selon sa
  consigne du 2026-11-29 (options recommandées, consignées ici). Complété par l'ADR 0029 :
  `/sw.js` est désormais enregistré sur toutes les pages dès le chargement (la permission et
  l'abonnement restent soumis au clic « Activer », D4) et reçoit un écouteur `fetch` limité aux
  navigations, sans cache, pour la page hors ligne et l'installation. Complété par l'ADR 0030 :
  chaque push pose aussi une pastille sans chiffre sur l'icône de l'application installée, et un
  clic sur la notification ouvre les calendriers reçus (`/recus`) au lieu de « Mes calendriers »
  (D2) ; le push devient le canal principal, l'email un secours.
- Date : 2026-11-30

## Contexte

Specs, section 2 : « notifications push et email le jour d'une révélation » ; règle 10 : aucun
contenu ni aperçu. L'étape 7b-1 (ADR 0020) a posé la planification, la réservation « au plus une
fois » par jour local et par canal (`email`, `push`) et la route interne du planificateur.

Le Web Push (RFC 8030) exige que le serveur s'authentifie auprès du service de push du navigateur
par VAPID (RFC 8292) : un jeton JWT signé **ECDSA P-256 (ES256)**. libsodium ne fournit pas P-256
(seulement Ed25519, X25519). Or la règle 2 réserve toute la cryptographie à libsodium. Le
chiffrement d'un contenu (RFC 8291 : ECDH P-256, HKDF, AES-128-GCM) poserait le même problème.

## Décision

### D1. Exception à la règle 2, limitée à la signature VAPID

- **Validée par Thibaut le 2026-11-30.** La signature ES256 du jeton VAPID est faite par
  `node:crypto` (implémentation standard de Node, OpenSSL), dans `packages/crypto/src/server`
  seulement : aucune primitive maison, aucune nouvelle dépendance, et la cryptographie reste dans
  `packages/crypto`.
- Rien d'autre : la clé VAPID ne protège aucune donnée d'utilisateur ; elle prouve seulement au
  service de push que l'envoi vient de Lueur. Sa compromission permettrait d'envoyer des
  notifications vides aux abonnés, sans rien lire.

### D2. Aucun contenu : un push sans corps

- Le serveur envoie un push **vide** (`Content-Length: 0`) : il n'y a donc rien à chiffrer
  (RFC 8291 évité) et rien qui puisse fuiter vers le service de push (Google, Mozilla, Apple,
  Microsoft).
- Le service worker affiche un texte fixe, embarqué dans le site : « Une case de l'un de vos
  calendriers s'est ouverte aujourd'hui. » Un clic ouvre « Mes calendriers ».
- Les clés `p256dh` et `auth` de l'abonnement, inutiles sans contenu, **ne sont pas stockées**.

### D3. Abonnements : une adresse par appareil, validée

- Table d'abonnements : compte, adresse (`endpoint`) et dates, rien d'autre ; au plus 10 par
  compte ; écrite et lue par des fonctions `service_role` seulement.
- L'adresse est une URL fournie par le navigateur : le serveur y envoie une requête. Pour fermer
  toute SSRF, elle doit être en `https` sur un service de push connu (liste fermée :
  `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com` et
  `*.push.apple.com`, `*.notify.windows.com`), vérifiée à l'enregistrement **et** à l'envoi ;
  redirections refusées, délai borné. Les tests e2e ajoutent un faux service de push local, permis
  seulement sur `http://127.0.0.1[:port]` (`LUEUR_PUSH_TEST_ORIGIN`) ; les e2e tournant sur un
  build de production (`next start`), la variable n'est pas liée à `NODE_ENV`, mais ne doit
  jamais être posée sur l'hébergeur (elle ne peut joindre que la machine elle-même).
- Un service qui répond 404 ou 410 (abonnement expiré) fait supprimer l'abonnement.

### D4. Opt-in par appareil

- Rien n'est demandé au navigateur sans un clic sur « Activer sur cet appareil » dans la page
  « Notifications » : permission du navigateur, enregistrement du service worker, abonnement avec
  la clé publique VAPID, puis enregistrement de l'adresse par une action serveur (Zod, session,
  MFA, compteur par IP, appareil vérifié).
- « Désactiver sur cet appareil » désabonne le navigateur et supprime l'adresse.
- Le canal push ne dépend pas de l'option email : la réservation `push` exige seulement au moins
  un abonnement.

### D5. Configuration

`LUEUR_VAPID_PUBLIC_KEY` (point P-256 non compressé, base64url), `LUEUR_VAPID_PRIVATE_KEY`
(scalaire de 32 octets, base64url), `LUEUR_VAPID_SUBJECT` (`mailto:` ou `https:`) : facultatives
ensemble ; absentes, le push est désactivé et la page n'en parle pas.

## Conséquences

- Le service de push apprend qu'un appareil reçoit une notification Lueur, et quand ; jamais
  pourquoi.
- Le service worker est un script de notre origine (`/sw.js`), sans aucune ressource tierce.
- La rotation des clés VAPID invalide tous les abonnements : à éviter, sauf compromission.
- **La déconnexion coupe le push de l'appareil** (relecture de sécurité, N2) : sur un navigateur
  partagé, la personne suivante ne reçoit pas les notifications du compte précédent.
- **Écart avec la section 6 des specs**, qui prévoit `devices.push_token` : les abonnements sont
  dans une table à part. Pourquoi : un appareil vérifié est une paire de clés dans un navigateur,
  un abonnement est une adresse donnée par son service de push, qui change sans lui ; et un
  appareil peut ne jamais activer le push. Le lien ne manquerait qu'à la révocation à distance
  (limite ci-dessous).
- Un abonnement n'est rattaché à aucun appareil vérifié : révoquer un appareil ne coupe pas ses
  notifications push. Limite assumée : elles sont vides (texte fixe) et s'arrêtent au premier 404
  ou 410 du service de push ; la désactivation ne se fait que depuis l'appareil lui-même. À
  reprendre si une liste des abonnements apparaît dans les réglages.
- Un même navigateur qui change de compte transfère son abonnement au nouveau compte ; au-delà de
  10 abonnements, le moins récemment utilisé est remplacé (choix de data-architect, consignés dans
  `docs/DATA_MODEL.md`).
- Le faux service de push des tests e2e est permis seulement sur `http://127.0.0.1[:port]`, seule
  adresse de bouclage que la base accepte.

## Alternatives écartées

- **Bibliothèque `web-push`** : une dépendance et son graphe pour une signature que Node fait
  seul ; son intérêt (le chiffrement du contenu) est inutile sans contenu.
- **Pas de web push en bêta** : la notification sur le téléphone est attendue par les
  grands-parents ; l'email seul arrive moins vite à leur attention.
- **Contenu chiffré** (RFC 8291) : la règle 10 interdit tout contenu ; un texte fixe suffit.
