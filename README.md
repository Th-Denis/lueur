# Lueur

Calendrier de photos programmées (par exemple un calendrier de l'Avent), chiffrées de bout en bout :
ni le serveur ni l'équipe technique ne peuvent voir les photos.

> Projet en cours de construction. **Alpha** (un ami proche, avant la bêta) : image du site et installation sur
> l'instance Scaleway existante ([docs/deploiement/alpha.md](docs/deploiement/alpha.md),
> [ADR 0025](docs/adr/0025-hebergement-alpha.md)) ; les points propres à la bêta (8c, 8d,
> juridique) viennent après. En cours : interface « application mobile » (navigation
> persistante, boutons-icônes, logo, installation sur l'écran d'accueil ;
> [ADR 0028](docs/adr/0028-interface-app-mobile.md)). Terminés : ajout d'un appareil par QR code
> depuis un appareil déjà vérifié ([ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md) ;
> PR A : cryptographie et base, PR B : interface web et actions serveur ; web seulement, le
> mobile attend que `react-native-libsodium` expose `crypto_kx`), kit de secours
> obligatoire à l'inscription, qui remplace le « Plus tard » (PR #70,
> [ADR 0046](docs/adr/0046-kit-de-secours.md)), après la passkey proposée par défaut (PR #69,
> [ADR 0045](docs/adr/0045-passkey-par-defaut.md)).
> Terminée (PR #31) : phrase de récupération
> expliquée et notable « plus tard » (gardée chiffrée dans le coffre local jusqu'à ce qu'elle soit
> notée, bandeau de rappel, page `/espace/phrase` ;
> [ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md) ; « Plus tard » retiré par
> l'ADR 0046). Terminée
> (PR #28) : vue unifiée des calendriers reçus (`/recus`, grille du
> mois, filtres, visionneuse avec intercalaires) et grille du mois pour ses propres calendriers,
> 5 photos par jour au plus, plafond imposé par la base
> ([ADR 0026](docs/adr/0026-vue-recue-unifiee.md)). Étape 8b terminée (PR #25, #26) : 8b-2, récupération (la preuve par
> email, lien magique ou code de moins de 10 minutes, permet de reprendre une inscription même
> pendant l'heure de mise en place des clés, et la connexion par lien n'est plus bloquée par la
> limite des nouveaux appareils ; [ADR 0024](docs/adr/0024-recuperation-preuve-email.md)) ;
> 8b-1, emails (plafond commun des alertes de
> sécurité, 5 par 24 h par compte et par type ; email d'invitation différé et regroupé par le
> planificateur ; [ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md)). Étape 8a
> terminée : hygiène des données (route interne de
> maintenance appelée chaque heure : purges des données échues, des calendriers supprimés et des
> envois abandonnés, nettoyage des fichiers chiffrés orphelins ; compteur par compte des dépôts ;
> [ADR 0022](docs/adr/0022-hygiene-des-donnees.md)). Étape 7b-2 terminée : notifications web push
> sans contenu, activées appareil par appareil dans « Réglages > Notifications » (texte fixe
> affiché par le service worker du site ; [ADR 0021](docs/adr/0021-notifications-web-push.md)). Étape 7b-1
> terminée : notifications du jour de révélation par email (au plus un email par jour local, sans
> contenu ni lien ; [ADR 0020](docs/adr/0020-notifications-email.md)). Étape 7a terminée : vue destinataire, ouverture et déchiffrement des photos dans le
> navigateur, animation d'ouverture et aperçu de l'expéditeur
> ([ADR 0019](docs/adr/0019-vue-destinataire-web.md)). Étape 6 terminée : révélation des fichiers chiffrés par l'Edge Function `reveal-item` et une
> URL signée de 60 s, gel définitif d'une photo à sa première livraison
> ([ADR 0018](docs/adr/0018-revelation-et-urls-signees.md)). Étape 5 terminée
> (création de calendriers et envoi de photos : design system de la piste A « Chaleureux et
> nostalgique », 5a ; base de données des calendriers et des photos, stockage chiffré et titres
> chiffrés, 5b ; pages web des calendriers et de leurs destinataires, 5c-1 ; envoi des photos
> chiffrées depuis le web, 5c-2). Étapes 1 à 4 terminées : fondations, bibliothèque cryptographique, authentification et
> appareils (schéma de la base, authentification web, MFA TOTP, clés générées dans le navigateur
> avec vérification de l'appareil et restauration par la phrase, gestion des appareils
> connectés), puis contacts et invitations (schéma, page `/contacts`, vérification signée des clés
> des contacts par le numéro de sécurité). Les spécifications complètes sont dans
> [docs/SPECS.md](docs/SPECS.md).

## Prérequis

- Node.js 26 LTS (version exacte dans [.nvmrc](.nvmrc))
- pnpm 12 (version exacte dans le champ `packageManager` de [package.json](package.json))
- Docker, pour la base Supabase locale, pour le scan OWASP ZAP et pour les tests de charge k6
  (images officielles épinglées, téléchargées au premier lancement). La CLI Supabase est installée par `pnpm install`, en
  version figée : rien d'autre à installer.

## Démarrage

```sh
pnpm install
pnpm dev          # Supabase local, puis web (http://127.0.0.1:3000) et mobile (Expo)
```

Studio Supabase (interface de la base locale) : http://127.0.0.1:54323. Les emails envoyés en
local, par Supabase Auth comme par le serveur web, sont captés par Mailpit et visibles sur
http://127.0.0.1:54324. Le serveur web les dépose sur le port SMTP 54325 de Mailpit ; la CLI
Supabase ouvre ce port sur toutes les interfaces (`0.0.0.0`) : évitez de lancer la pile locale
sur un réseau partagé non fiable.

Pages principales du site en local : `/inscription`, `/connexion`, `/connexion/verification`
(étape de validation en deux étapes), `/bienvenue` (choix du pseudo), `/bienvenue/cles`
(création des clés, passkey, kit de secours ou phrase de récupération, vérification de
l'appareil, ou restauration par la passkey, le kit ou la phrase sur un nouvel appareil),
`/bienvenue/reprise` (reprise d'une inscription abandonnée, par le lien reçu par email),
`/espace`, `/espace/phrase` (phrase de récupération gardée « plus tard » par un compte créé
avant l'ADR 0046, ADR 0027), `/reglages/securite` (validation en deux étapes, codes de
secours, mot de passe, déconnexion de tous les appareils et, depuis l'ADR 0049, suppression du
compte : taper `SUPPRIMER`, mot de passe et code TOTP si la validation en deux étapes est active,
depuis un appareil vérifié ; email « compte supprimé » dans Mailpit, puis page publique
`/compte-supprime`), `/reglages/notifications` (activer
les notifications web push de cet appareil, en premier depuis l'ADR 0030, puis recevoir ou non
l'email de secours du jour où une case s'ouvre, depuis un appareil vérifié) et `/reglages/appareils` (appareils
connectés au compte, déconnexion d'un autre appareil, suivie d'un email « appareil déconnecté »
dans Mailpit ; le mot de passe, plus le code TOTP si la validation en deux étapes est active, est
redemandé si la dernière authentification par mot de passe ou lien email a plus de 10 minutes,
sans ouvrir de nouvelle session), `/contacts` (invitations, contacts et vérification de leurs
clés), `/calendriers` (mes calendriers et création, puis la section « Calendriers reçus » ;
titres chiffrés et ouverts dans le navigateur), `/calendriers/<identifiant>` (renommer, ajouter
ou retirer des destinataires parmi les contacts, supprimer ; grille du mois de ses photos, où un
tap sur un jour ouvre son édition : ajouter jusqu'à 5 photos JPEG, PNG ou HEIC par jour avec leur
heure d'ouverture, remplacer ou retirer une photo tant qu'elle n'est ouverte pour personne, la
partager avec un destinataire ajouté, en voir l'aperçu) et `/recus` (tous les calendriers reçus
dans une grille du mois, avec un filtre par calendrier et une visionneuse du jour ;
`/recus/<identifiant>` y renvoie, filtré sur ce calendrier). La photo est préparée
(sans EXIF) et chiffrée dans le navigateur ; les fichiers chiffrés partent par la route
`PUT /api/item-media/…` du site. Le HEIC n'est lu que par Safari. Les vidéos courtes
([ADR 0037](docs/adr/0037-videos-courtes.md) : MP4 ou MOV, 30 s et 50 Mio au plus, chiffrées en
un bloc comme les photos) se choisissent depuis l'édition d'un jour, par le même bouton que les
photos, sans retouche possible ; leurs métadonnées sont neutralisées et leur miniature tirée
dans le navigateur, avant le chiffrement. Elles se lisent dans la visionneuse et dans l'aperçu
par le lecteur vidéo du navigateur, sans son au départ ; une vidéo HEVC (iPhone) ne se lit que
sur les navigateurs qui décodent ce format, comme Safari. Depuis l'étape 6, les fichiers
chiffrés se téléchargent par la route `GET /api/item-reveal/<item>/<photo|thumbnail>` du site,
qui passe par l'Edge Function `reveal-item` (servie en local par la pile Supabase,
`edge-runtime`).

Navigation ([ADR 0028](docs/adr/0028-interface-app-mobile.md)) : une fois connecté, une barre
d'onglets en bas de l'écran sur téléphone (en haut à partir de 768 px) mène à **Reçus**
(`/recus`), **Mes calendriers** (`/calendriers`), **Contacts** (`/contacts`) et **Réglages**
(`/espace` : compte, notifications, sécurité, appareils, déconnexion). Chaque page a son retour en
haut à gauche et ses actions en icônes. Le site s'installe sur l'écran d'accueil (manifeste
`/manifest.webmanifest`, ouverture sur `/recus`) depuis la ligne « Installer l'application » de
`/espace` : bouton direct sur Chrome et Edge, consignes sur iPhone (Partager → « Sur l'écran
d'accueil ») et ailleurs ([ADR 0029](docs/adr/0029-service-worker-installation-hors-ligne.md)).
Le service worker `/sw.js`, enregistré sur toutes les pages, affiche une page « Pas de
connexion » quand le réseau manque ; il ne met rien en cache. Depuis
l'[ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md), chaque notification du jour de
révélation pose aussi une pastille **sans chiffre** sur l'icône de l'application installée (iOS et
iPadOS, macOS, Windows ; Android affiche déjà son propre point), retirée au clic sur la
notification et à l'ouverture de `/recus`.

### Calendriers reçus (étape 7a, vue unifiée de l'ADR 0026)

Sur `/calendriers`, la section « Calendriers reçus » liste les calendriers dont le compte est
destinataire, avec le pseudo de l'expéditeur ; chacun mène à `/recus?calendrier=<identifiant>`.
La page `/recus` (onglet « Reçus » de la navigation) réunit tous les calendriers reçus dans
une grille du mois : une puce de filtre par calendrier (« Tous » par défaut, filtre gardé dans
l'adresse), un point par calendrier dans chaque case qui a une photo (plein si une photo est
ouverte, cadenas sinon), flèches, « Aujourd'hui » et balayage horizontal sur téléphone. Un tap sur
un jour ouvre la visionneuse plein écran : si plusieurs calendriers ont des photos ce jour-là,
chacun est précédé d'un intercalaire « {titre} · {pseudo} — N photos » (« Ouvrir » ou
« Passer ») ; sinon les photos s'ouvrent directement, une à une (balayage, flèches, croix ou
Échap pour fermer). Une photo fermée montre son jour, un cadenas et sa date
d'ouverture (heure de chez vous) ; rien n'est téléchargé pour elle. Une photo ouverte montre
« Ouvrir » : au clic, elle est téléchargée, vérifiée (signature de l'expéditeur, case, révision,
empreinte) et déchiffrée dans le navigateur, puis la porte pivote et la photo apparaît en
Polaroid (un simple fondu si le système demande moins d'animations). Une photo déjà vue, sur
n'importe quel appareil du compte, affiche sa miniature (25 au plus par affichage de la page).
Depuis l'[ADR 0038](docs/adr/0038-cases-vues-et-pastilles.md), une pastille « à voir » (un point,
sans chiffre) marque les cases du mois qui ont une photo ouverte pas encore vue, la puce de filtre
de son calendrier et ce calendrier dans la liste de `/calendriers` ; l'état « vu » est enregistré
en base, lisible du seul destinataire (l'expéditeur n'en sait rien). Une même pastille marque
l'onglet « Reçus » tant qu'une photo reste à voir ; quand l'app est ouverte et visible, elle
vérifie l'état chaque minute (et dès qu'une photo s'ouvre) et met la page à jour d'elle-même si
quelque chose a changé. Si la clé de
l'expéditeur a changé, rien ne s'ouvre tant qu'il n'a pas été revérifié en personne sur
`/contacts`. L'expéditeur, lui, voit un bouton « Aperçu » sur chaque photo prête dans l'édition
d'un jour de `/calendriers/<identifiant>`, sans rien figer.

Côté expéditeur, `/calendriers/<identifiant>` montre ses photos dans une grille du mois (ouverte
sur le mois de la prochaine photo, avec un champ « Aller au mois ») : une photo par jour montre
sa miniature, plusieurs donnent des cartes empilées avec « ×N », une photo figée porte un
cadenas. Un tap ouvre l'édition du jour (feuille du bas sur téléphone, panneau latéral sur
PC) ; les photos d'une
sélection partent l'une après l'autre, à la même heure d'ouverture (minuit par défaut). La base
refuse une 6e photo le même jour d'un même calendrier, envois inachevés compris.

Réactions ([ADR 0036](docs/adr/0036-reactions-sur-les-photos.md)) : sous une photo ouverte, le
destinataire choisit un emoji de la palette ou ajoute un mot (500 caractères au plus) ; il peut les
modifier ou les retirer. Tout est chiffré dans son navigateur, pour l'expéditeur et pour lui
seulement : les autres destinataires ne voient rien. Côté expéditeur, une pastille marque les
jours dont une photo a reçu une réaction, et l'édition du jour les liste (pseudo, emoji, mot).
Remplacer une photo efface ses réactions. Pas de notification en V1.

Pour essayer en local : deux comptes contacts l'un de l'autre, un calendrier du premier avec le
second pour destinataire et une photo à une date passée ; le second la voit ouverte sur `/recus`.

### Notifications du jour de révélation (étape 7b-1)

Le jour où une case s'ouvre, le destinataire reçoit un seul email « Lueur : une case s'est
ouverte », sans titre, sans expéditeur, sans nombre et sans lien ; il le coupe sur
`/reglages/notifications` (lien « Notifications » de `/espace`). Depuis
l'[ADR 0030](docs/adr/0030-pastille-et-push-en-priorite.md), cet email est un **secours** : il
n'est envoyé qu'aux comptes sans aucun abonnement web push (voir la section suivante) ; les
emails transactionnels (inscription, connexion, sécurité, invitations) ne changent pas. Les
emails partent quand la route interne `POST /api/internal/notifications/dispatch` est appelée :
en bêta, par un déclencheur cron de l'hébergeur toutes les 10 minutes (étape 9) ; en local, à la
main. La route n'existe que si
`LUEUR_NOTIFICATION_DISPATCH_SECRET` est définie (sinon, et pour tout appel refusé, elle répond un
404 vide) ; `pnpm dev` ne la définit pas.

Depuis l'étape 8b-1, la même route envoie aussi les **emails d'invitation** (« Lueur : nouvelle
invitation », sans pseudo ni nombre) : l'invitation sur `/contacts` n'envoie plus rien
elle-même, l'invité est prévenu au passage suivant de la route (au plus 10 minutes en bêta), au
plus une fois par 24 h ([ADR 0023](docs/adr/0023-emails-plafond-et-invitations-differees.md)).
Sans la variable, aucun email d'invitation ne part en local.

Pour essayer en local : générer un secret, lancer le site avec, puis appeler la route avec ce
secret. La réponse ne contient que des compteurs cumulés (`{"sent":1,"failed":0}`), l'email
arrive dans Mailpit. Un second appel le même jour n'envoie rien pour le même destinataire (ni,
pendant 24 h, de nouvel email d'invitation au même invité).

```sh
export LUEUR_NOTIFICATION_DISPATCH_SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
pnpm dev
# dans un autre terminal, avec la même valeur :
curl -i -X POST -H "Authorization: Bearer $LUEUR_NOTIFICATION_DISPATCH_SECRET" \
  http://127.0.0.1:3000/api/internal/notifications/dispatch
```

Sous PowerShell : `$env:LUEUR_NOTIFICATION_DISPATCH_SECRET = '<valeur>'` avant `pnpm dev`, puis
`curl.exe` avec le même en-tête. Les tests e2e (`apps/web/e2e/notifications.spec.ts`) utilisent
leur propre secret de test, assemblé à l'exécution dans `apps/web/e2e/support/local-stack.ts` et
passé au serveur testé par `apps/web/playwright.config.ts` ; il n'est jamais écrit d'un seul
tenant dans le dépôt (gitleaks). Ne réutilisez jamais un secret de test ailleurs qu'en local.

### Notifications web push (étape 7b-2)

Sur `/reglages/notifications`, le bloc **« Sur cet appareil »** propose « Activer sur cet
appareil » : rien n'est demandé au navigateur avant ce clic. Le clic demande la permission des
notifications, enregistre le service worker `/sw.js` (fichier `apps/web/public/sw.js`, de notre
origine ; déjà enregistré au chargement de chaque page depuis l'ADR 0029, sans permission), abonne le navigateur auprès de son service de push avec la clé publique VAPID du
serveur, puis enregistre la seule adresse de l'abonnement. « Désactiver sur cet appareil » la
supprime côté serveur, puis désabonne le navigateur. Le bloc n'apparaît que si le serveur a des
clés VAPID valides ; il affiche « Ce navigateur ne permet pas les notifications de Lueur » sur un
navigateur sans Push API (sur iPhone et iPad, seul un site ajouté à l'écran d'accueil la reçoit).

Le jour où une case s'ouvre, le passage du planificateur (même route interne que l'email) envoie
à chaque appareil abonné un push **vide** ; le service worker affiche le texte fixe « Une case de
l'un de vos calendriers s'est ouverte aujourd'hui. », pose une pastille sans chiffre sur l'icône
de l'application installée, et un clic ouvre les calendriers reçus (`/recus`, ADR 0030). Au plus
une notification par jour local et par appareil, indépendamment de l'option email. Un compte qui
a au moins un appareil abonné ne reçoit plus l'email du jour (ADR 0030) ; si son dernier
abonnement est refusé par le service de push (404 ou 410), il est oublié et l'email part au
passage suivant, le jour même.

Variables du serveur, **facultatives ensemble** : les trois, ou aucune (sinon la configuration est
refusée au démarrage). Absentes, le push est désactivé et la page n'en parle pas ; `pnpm dev` ne
les définit pas.

- `LUEUR_VAPID_PUBLIC_KEY` : clé publique, point P-256 non compressé de 65 octets en base64url
  (87 caractères) ; pas un secret, elle est donnée au navigateur ;
- `LUEUR_VAPID_PRIVATE_KEY` : clé privée, scalaire de 32 octets en base64url (43 caractères) ;
  **secret**, à poser seulement dans l'hébergeur, jamais dans un fichier ni dans les logs ;
- `LUEUR_VAPID_SUBJECT` : contact de l'émetteur exigé par les services de push, `mailto:…` ou
  `https://…`.

Une valeur de mauvaise longueur ou hors de l'alphabet base64url fait refuser la configuration au
démarrage ; des clés de bonne forme mais invalides ou non appariées ne bloquent pas le site : le
push seul est coupé et le code technique `server_configuration_invalid` est émis.

Générer une paire : la fonction de référence est `generateVapidKeys` de `@lueur/crypto/server`
(`packages/crypto/src/server/vapid.ts`). Le paquet étant consommé en TypeScript source, Node ne
peut pas l'importer seul et le dépôt n'a pas encore de script dédié ; la commande suivante fait
exactement les mêmes appels à `node:crypto` (P-256, scalaire complété à 32 octets) :

```sh
node --input-type=module -e "import { createECDH } from 'node:crypto'; const ecdh = createECDH('prime256v1'); ecdh.generateKeys(); const scalar = Buffer.alloc(32); const raw = ecdh.getPrivateKey(); raw.copy(scalar, 32 - raw.length); console.log('LUEUR_VAPID_PUBLIC_KEY=' + ecdh.getPublicKey().toString('base64url')); console.log('LUEUR_VAPID_PRIVATE_KEY=' + scalar.toString('base64url'));"
```

Une paire par environnement, jamais réutilisée ailleurs ; changer de paire invalide tous les
abonnements existants (voir la rotation dans [SECURITY.md](SECURITY.md)). Ne collez la clé privée
que dans le gestionnaire de secrets de l'hébergeur, et effacez-la de l'historique du terminal.

`LUEUR_PUSH_TEST_ORIGIN` est **réservée aux tests e2e** : elle permet, en plus de la liste fermée
des services de push, un faux service local, et n'accepte que `http://127.0.0.1[:port]`. Les e2e
tournant sur un build de production, elle n'est pas liée à `NODE_ENV` : **ne la posez jamais sur
l'hébergeur**.

Tests e2e (`apps/web/e2e/push.spec.ts`) : Chromium sans tête ne joint pas les vrais services de
push. Playwright lance donc un **faux service de push** local
(`apps/web/e2e/support/push-stub.mjs`, port 3198), qui enregistre la méthode, les en-têtes et la
taille du corps de chaque envoi et répond 201, ou 410 pour une adresse en `/push/gone-…`. Le
serveur testé reçoit `LUEUR_PUSH_TEST_ORIGIN` vers ce faux service et des clés VAPID tirées à
l'exécution par `generateVapidKeys` (`apps/web/e2e/support/push-service.ts`), jamais écrites dans
le dépôt ; le `PushManager` du navigateur est remplacé pour renvoyer une adresse de ce faux
service.

### Maintenance planifiée (étape 8a)

La route interne `POST /api/internal/maintenance` exécute un passage d'hygiène des données : purge
du journal de sécurité de plus d'un an, des compteurs de tentatives, des pseudos gelés et des
invitations échus, des calendriers supprimés depuis plus de 24 h et des envois de photos
abandonnés depuis plus de 24 h, puis suppression des fichiers chiffrés orphelins du bucket
`item-media` (désignés par la base, supprimés par l'API de stockage). En bêta, un déclencheur cron
de l'hébergeur l'appelle **une fois par heure** (étape 9) ; en local, à la main. Elle est protégée
**par le même secret que la route des notifications** : `LUEUR_NOTIFICATION_DISPATCH_SECRET`
protège les deux routes internes (absente : les deux sont désactivées et répondent un 404 vide).

Pour essayer en local, avec le site lancé comme pour les notifications (variable exportée avant
`pnpm dev`) :

```sh
curl -i -X POST -H "Authorization: Bearer $LUEUR_NOTIFICATION_DISPATCH_SECRET" \
  http://127.0.0.1:3000/api/internal/maintenance
```

La réponse ne contient que des compteurs (`{"rows":0,"files":0,"failed":0,"alerts":0}`) : lignes
purgées, fichiers supprimés, fichiers dont la suppression a échoué (repris au passage suivant) et,
depuis 8c-1, emails d'alerte d'exploitation envoyés (0 ou 1, voir plus bas). Un fichier
n'est désigné qu'une heure après son dépôt, et un calendrier supprimé qu'au bout de 24 h : un
essai immédiat ne supprime donc rien. Les dépôts de fichiers sont aussi limités par compte depuis
8a (`media_upload`, 800 par 24 h).

Depuis 8c-1 ([ADR 0040](docs/adr/0040-alertes-comportements-anormaux.md)), chaque passage
contrôle aussi des signaux de sécurité de la dernière heure (échecs de connexion, téléchargements
massifs, refus de livraison) et, au-delà des seuils, envoie un email sans aucune donnée de compte
à l'adresse d'exploitation `LUEUR_OPS_ALERT_EMAIL` (facultative ; absente, seul le journal
technique signale l'alerte ; présente, elle doit être une adresse valide, une valeur vide fait
refuser la configuration). `pnpm dev` ne la définit pas ; les tests e2e
(`apps/web/e2e/maintenance.spec.ts`) utilisent une adresse factice lue dans Mailpit.

Parcours d'une inscription : `/inscription` → lien de confirmation reçu par email (dans Mailpit)
→ `/bienvenue` (pseudo) → `/bienvenue/cles` (passkey proposée si l'appareil la gère,
[ADR 0045](docs/adr/0045-passkey-par-defaut.md) ; puis **kit de secours obligatoire**, PDF des
12 mots et d'un QR code créé dans le navigateur et téléchargé sur un ordinateur, ou bien 12 mots
notés à la main et 3 à ressaisir ; [ADR 0046](docs/adr/0046-kit-de-secours.md)) → `/espace`. Il
n'y a plus de « Plus tard » : la phrase n'est jamais gardée sur l'appareil ni envoyée au serveur.
La page `/espace/phrase` et le bandeau « Notez votre phrase de récupération »
([ADR 0027](docs/adr/0027-phrase-de-recuperation-plus-tard.md)) ne servent plus qu'aux comptes
créés avant l'ADR 0046 dont la phrase attend encore dans le coffre local. Les clés privées
restent dans le navigateur (IndexedDB) ; dans un autre navigateur, `/bienvenue/cles` propose la
passkey, « Scanner mon kit » (QR code lu par la caméra, sans rien envoyer), la saisie des
12 mots, ou « Utiliser un appareil déjà connecté » (QR code à scanner depuis Réglages, Appareils
connectés, « Ajouter un appareil » d'un navigateur déjà vérifié, puis comparaison d'un code à
6 chiffres sur les deux écrans ; [ADR 0047](docs/adr/0047-ajout-appareil-par-qr-code.md)), et y
restaure les clés (un email « nouvel appareil » part alors dans Mailpit). Passé une heure après
la confirmation de l'email sans avoir créé ses clés, ou si des
clés inconnues ont été publiées (bouton « Je n'ai jamais créé de phrase »), la page propose un
lien de reprise envoyé par email, qui mène à `/bienvenue/reprise` ; depuis 8b-2, la reprise
fonctionne aussi pendant cette heure, tant qu'aucun appareil n'a été vérifié. La génération et la
restauration des clés utilisent Argon2id (64 Mio) et prennent quelques secondes.

Le site web s'ouvre sur **http://127.0.0.1:3000** (et non `localhost`) : les cookies sont propres
à un nom d'hôte, et un lien reçu par email ne s'ouvre que dans le navigateur, et sur l'adresse,
qui l'a demandé.

Configuration du serveur web, sans aucun fichier de secrets : `pnpm dev` lance
`apps/web/scripts/local-supabase-config.mjs`, qui lit `supabase status` (URL et clés de
développement de la pile locale) et fournit un secret de serveur de développement fixe et public,
réservé au local. La liste des variables d'environnement du serveur, et le rôle de chacune, est
dans [apps/web/src/server/config/environment.ts](apps/web/src/server/config/environment.ts) ; en
bêta et en production, l'hébergeur les fournit. Les variables SMTP des emails de sécurité
(`LUEUR_SMTP_HOST`, `LUEUR_SMTP_PORT`, `LUEUR_SMTP_TLS`, `LUEUR_SMTP_USER`,
`LUEUR_SMTP_PASSWORD`, `LUEUR_MAIL_FROM`) sont remplies en local pour Mailpit ; en production,
`LUEUR_SMTP_TLS` doit valoir `implicit` ou `starttls`. Elles servent aussi aux notifications du
jour de révélation (7b-1) et aux emails d'invitation (envoyés par la route des notifications
depuis 8b-1 ; aucune nouvelle variable).

`LUEUR_REVEAL_CALLER_SECRET` (ADR 0052) : secret partagé entre le serveur du site et l'Edge
Function de révélation `reveal-item`, envoyé par le site dans l'en-tête `X-Lueur-Reveal-Secret` ;
la fonction refuse tout autre appelant (403, avant même de vérifier le jeton). En local, aucune
action : `pnpm dev` et les tests e2e reçoivent la valeur de développement fixe et publique de
`local-supabase-config.mjs`, et la fonction locale reçoit la même par le bloc
`edge_runtime.secrets` de `supabase/config.jsonc` (après un changement de ce bloc :
`pnpm exec supabase stop` puis `pnpm db:start`). Si le site est lancé autrement, sans la variable,
les photos ne s'ouvrent pas (événement technique `reveal_caller_secret_missing`). Forme :
base64url, 32 à 1024 caractères ; **obligatoire en production** (sans elle, la configuration est
refusée dès la première requête qui la lit), où la valeur de développement est interdite. En production : générée sur le serveur par `infra/alpha/deploy.sh`, puis
copiée, sans être affichée, dans les secrets de la fonction (`supabase secrets set
LUEUR_REVEAL_CALLER_SECRET`), avant de déployer la fonction (ordre : ADR 0052, D3).

`LUEUR_NOTIFICATION_DISPATCH_SECRET` (7b-1, facultative) : secret que le planificateur présente
aux **deux** routes internes, celle des notifications et, depuis 8a, celle de la maintenance
(le nom date de 7b-1). Absente, les deux routes sont désactivées. Forme imposée : base64url
(`A-Z`, `a-z`, `0-9`, `-`, `_`) de 43 à 512 caractères, soit 256 bits au moins tirés au hasard ;
toute autre valeur fait refuser la configuration au démarrage. Génération :
`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='` (43 caractères). À générer pour la bêta, à
ne jamais réutiliser entre environnements, et à remplacer (hébergeur et **les deux**
déclencheurs du planificateur en même temps) en cas de doute : voir [SECURITY.md](SECURITY.md).

## Commandes

| Commande                      | Rôle                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`                   | Tests unitaires (Vitest) des paquets, des hooks et des scripts                                                          |
| `pnpm test:e2e`               | Tests end-to-end web (Playwright, sur un build de production, contre la pile Supabase locale : `pnpm db:start` d'abord) |
| `pnpm lint && pnpm typecheck` | Lint et vérification des types                                                                                          |
| `pnpm format`                 | Formatage (Prettier)                                                                                                    |
| `pnpm db:start` / `db:stop`   | Démarrer ou arrêter Supabase local                                                                                      |
| `pnpm db:reset`               | Recréer la base locale depuis les migrations                                                                            |
| `pnpm db:test`                | Tests de la base (pgTAP) : garde-fous de schéma, RLS, fonctions                                                         |
| `pnpm db:lint`                | Lint du schéma (`public`, `private`, `audit`)                                                                           |
| `pnpm db:check-rollbacks`     | Vérifie que chaque migration a un retour arrière exact                                                                  |

Scan dynamique OWASP ZAP ([ADR 0043](docs/adr/0043-scan-zap.md)), lancé par le job `zap` de la
CI contre la copie locale de l'application, jamais contre la production :

| Commande                            | Rôle                                                                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/web test:zap` | Crée un compte de test, lance ZAP (Docker) sur le build de production et échoue s'il reste une alerte de risque élevé ou moyen ; rapports JSON et HTML dans `apps/web/zap/report/` |

Prérequis : la pile Supabase locale démarrée (`pnpm db:start`). Le scan dure une vingtaine de
minutes. Il utilise `docker run --network host` pour joindre l'application sur `127.0.0.1` :
prévu pour Linux (le runner de la CI), non garanti avec Docker Desktop sous Windows ou macOS. En CI, la durée des jetons est portée à une heure
dans la copie de `supabase/config.jsonc` du job : en local, un scan qui dépasse 15 minutes perd sa
session et échoue (contrôle final du test). Toute alerte acceptée se déclasse une par une, avec sa
justification, dans `apps/web/zap/plan.yaml` (job `alertFilter`).

Tests de charge k6 ([ADR 0044](docs/adr/0044-tests-de-charge.md)), lancés par le workflow
`Charge` de la CI contre la copie locale de l'application, jamais contre la production ;
capacité mesurée et quotas dans [docs/securite/capacite.md](docs/securite/capacite.md) :

| Commande                             | Rôle                                                                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/web test:load` | Prépare une expéditrice, 4 calendriers et 100 destinataires, lance k6 (Docker) sur le build de production pendant deux envois de photos ; échoue sur une réponse 5xx, une vérification manquée ou une case livrée trop tôt |

Prérequis : Docker et la pile Supabase locale démarrée (`pnpm db:start`). Comme pour ZAP, k6
tourne en `docker run --network host` pour joindre l'application sur `127.0.0.1` : prévu pour
Linux (le runner de la CI), non garanti avec Docker Desktop sous Windows ou macOS. Une passe
complète dure une vingtaine de minutes ; pour un essai local plus court, réduire le nombre de
destinataires avec la variable `LUEUR_LOAD_RECIPIENTS` (par exemple
`LUEUR_LOAD_RECIPIENTS=8 pnpm --filter @lueur/web test:load`, au moins 5 : le destinataire
modèle et une copie par calendrier, sinon un calendrier n'est ouvert par personne et le contrôle
du gel échoue). Rapport (durées et compteurs seulement, aucune donnée ni
cookie) dans `apps/web/load/report/report.md`, résumé brut de k6 dans `summary.json` à côté.

Nouvelle migration : `pnpm exec supabase migration new <nom>`, plus son retour arrière dans
`supabase/rollbacks/` (voir [DATA_MODEL.md](docs/DATA_MODEL.md)).

Cryptographie (détail dans [packages/crypto/README.md](packages/crypto/README.md)) :

| Commande                                       | Rôle                                                           |
| ---------------------------------------------- | -------------------------------------------------------------- |
| `pnpm --filter @lueur/crypto test:browser`     | Suite de conformité et vecteurs officiels dans Chromium        |
| `pnpm --filter @lueur/mobile e2e:maestro`      | Suite de conformité sur émulateur (build de développement)     |
| `pnpm --filter @lueur/crypto vectors:generate` | Régénère les vecteurs d'interopérabilité (nouveau format seul) |

Edge Functions (paquet `@lueur/edge-functions`, dans `supabase/functions/_shared`,
[ADR 0018](docs/adr/0018-revelation-et-urls-signees.md), D5) : leur code est testé par
`pnpm test`, linté et typé avec le reste du monorepo, sans Deno ; la fonction réelle est exercée
par les tests e2e, la pile locale la servant. Aucun paquet distant n'est résolu par Deno : `zod`
et `@lueur/crypto/shared-secret` sont servis depuis des copies versionnées, dans
`supabase/functions/_shared/vendor/`, à ne jamais modifier à la main.

| Commande                                                   | Rôle                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/edge-functions vendor:zod`           | Régénère `vendor/zod.js` après une mise à jour de `zod` dans le catalogue (sinon `pnpm test` échoue) |
| `pnpm --filter @lueur/edge-functions vendor:shared-secret` | Régénère `vendor/shared-secret.js` après une modification de `packages/crypto/src/shared-secret.ts`  |

Emails ([ADR 0041](docs/adr/0041-emails-mis-en-forme.md)) : tous les emails, ceux du serveur web
comme ceux de Supabase Auth, sortent du même gabarit
(`apps/web/src/server/notifications/email-layout.ts`, HTML sans ressource distante, icône jointe au message pour le serveur web, plus
une version texte pour le serveur web). Les modèles de Supabase Auth, dans `supabase/templates/`,
sont **générés** depuis `apps/web/src/server/notifications/auth-email-templates.ts` : ne jamais
les modifier à la main, `pnpm test` échoue s'ils divergent. Après une modification, régénérez-les
puis redémarrez la pile locale (la CLI ne relit les modèles qu'au démarrage) ; en production, ils
se copient à la main (voir [docs/deploiement/alpha.md](docs/deploiement/alpha.md), § 2).

| Commande                                                   | Rôle                                                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/web test -- -u auth-email-templates` | Régénère `supabase/templates/*.html` après une modification des textes ou du gabarit des emails |

## Organisation

| Dossier                  | Rôle                                                                             |
| ------------------------ | -------------------------------------------------------------------------------- |
| `apps/web`               | Site web responsive (Next.js, App Router, Tailwind 4)                            |
| `apps/mobile`            | Application mobile (Expo), squelette développé après la bêta                     |
| `packages/crypto`        | Toute la cryptographie, et uniquement là                                         |
| `packages/core`          | Types, schémas de validation, erreurs métier, client API                         |
| `packages/design-tokens` | Jetons de design partagés web et mobile : couleurs, polices, arrondis, mouvement |
| `supabase`               | Configuration locale, migrations, retours arrière, tests                         |
| `supabase/functions`     | Edge Functions : point d'entrée Deno, code testé dans `_shared`                  |
| `supabase/templates`     | Modèles d'emails de Supabase Auth, générés (ADR 0041)                            |

Design system (détail dans [packages/design-tokens/README.md](packages/design-tokens/README.md),
[ADR 0014](docs/adr/0014-design-system-piste-a.md)) : les composants n'utilisent que les rôles de
couleur des jetons (`bg-surface`, `text-text-muted`…), la palette par défaut de Tailwind est
retirée, et les polices (Fraunces, Nunito) sont auto-hébergées. Durées et courbes des animations
viennent des jetons de mouvement (`--duration-*`, `--ease-*`,
[ADR 0042](docs/adr/0042-transitions-visionneuse.md)).

Dans `apps/web/src` : pages dans `app/` (dont `globals.css`, styles de base et classes
historiques restylées avec les jetons ; pages connectées dans le groupe de routes `app/(app)/`,
dont le layout pose la navigation, et manifeste `app/manifest.ts`, ADR 0028), composants
d'interface partagés dans `ui/` (navigation, icônes SVG faites maison, logo, en-tête de page ;
démarrage du service worker et installation dans `ui/install/`, ADR 0029, et retrait de la
pastille de l'icône, ADR 0030),
authentification en couches dans
`features/auth/{application,infrastructure,interface}`, clés et vérification de l'appareil dans
`features/keys/{application,infrastructure,interface}` (dont le Web Worker de génération),
gestion des appareils et réauthentification dans
`features/devices/{application,infrastructure,interface}`, suppression du compte dans
`features/account/{application,infrastructure,interface}` (ADR 0049 ; page d'arrivée publique
`app/compte-supprime/`, effacement local commun avec la déconnexion « appareil partagé » dans
`features/keys/interface/local-account-wipe.ts`), contacts et invitations dans
`features/contacts/{application,infrastructure,interface}` (dont la vérification des clés d'un
contact, calculée dans le navigateur, et l'épinglage local de ses clés), calendriers et
destinataires dans `features/calendars/{application,infrastructure,interface}` (titres scellés
et ouverts dans le navigateur ; photos préparées, scellées et envoyées depuis 5c-2 ; livraison
des fichiers chiffrés par l'Edge Function depuis 6 ; vue destinataire, ouverture des photos dans
le navigateur et aperçu de l'expéditeur depuis 7a), route d'envoi des fichiers chiffrés dans
`app/api/item-media/`, route de livraison dans `app/api/item-reveal/` (6), vue unifiée des
calendriers reçus dans `app/(app)/recus/` (7a, puis ADR 0026 ; grille du mois générique, vue reçue et
grille du propriétaire dans
`features/calendars/interface/components/{month-grid,received-month,owner-month}/`), réactions
d'un destinataire sur une photo reçue (emoji et mot scellés pour l'expéditeur et l'auteur, ADR 0036)
dans `features/reactions/{application,infrastructure,interface}`, notifications du jour de révélation dans
`features/notifications/{application,infrastructure,interface}` avec leur page
`app/(app)/reglages/notifications/` et la route interne du planificateur
`app/api/internal/notifications/dispatch/` (7b-1 ; emails d'invitation différés en plus depuis
8b-1), puis les abonnements web push et leur envoi
(7b-2 : `server/notifications/push-sender.ts`, service worker `apps/web/public/sw.js`, qui sert
aussi la page hors ligne depuis l'ADR 0029 et pose la pastille de l'icône depuis l'ADR 0030), point
d'envoi unique et plafonné des alertes de sécurité dans
`features/auth/application/security-alerts.ts` (8b-1), maintenance
planifiée dans `features/maintenance/{application,infrastructure,interface}` avec sa route
interne `app/api/internal/maintenance/` (8a), services du serveur dans
`server/{config,http,security,supabase,notifications,observability}` (dont le contrôle partagé des
routes internes, `server/http/internal-route.ts`, 8a ; détail dans
[ARCHITECTURE.md](ARCHITECTURE.md#couches-de-appswebsrc-étapes-3b-à-8a)).

Points d'entrée de `packages/crypto` : `@lueur/crypto` (partout), `@lueur/crypto/server`
(serveur seulement ; dont le jeton VAPID du web push depuis 7b-2), `@lueur/crypto/web` (navigateur seulement : coffre local des clés),
`@lueur/crypto/csp-nonce` et `@lueur/crypto/conformance`. Dans `packages/core` : schémas Zod de
l'authentification (`auth/schemas.ts`), des échanges de clés (`keys/schemas.ts`), de la
gestion des appareils (`devices/schemas.ts`), de la suppression du compte
(`account/schemas.ts`, confirmation tapée, ADR 0049), des contacts (`contacts/schemas.ts`) et des
calendriers (`calendars/schemas.ts`, dont la validation du titre) et des photos
(`items/schemas.ts`, dont la date d'ouverture et les tailles par type de média), des réactions
(`reactions/schemas.ts`, dont la palette d'emojis, ADR 0036), des notifications
(`notifications/schemas.ts`, dont la liste fermée des services de push depuis 7b-2), format réel
d'une image (`media/image-format.ts`), préparation d'une vidéo courte (`media/video-format.ts` :
MP4 ou MOV, 30 s et 50 Mio au plus, métadonnées neutralisées, ADR 0037), encodage base64url et hexadécimal strict (`encoding/bytes.ts`),
identifiants UUID v7 générés par le client (`ids/uuid-v7.ts`, avec l'aléa de `@lueur/crypto`).

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) : vue d'ensemble, couches, flux, environnements
- [SECURITY.md](SECURITY.md) : modèle de menace, limites assumées, signalement des vulnérabilités
- [docs/DATA_MODEL.md](docs/DATA_MODEL.md) : dictionnaire de données et conventions de la base
- [docs/adr/](docs/adr/README.md) : décisions d'architecture
- [docs/deploiement/alpha.md](docs/deploiement/alpha.md) : mise en ligne de l'alpha (instance
  Scaleway existante, Supabase Cloud, `infra/alpha`, image `apps/web/Dockerfile`)
- [CLAUDE.md](CLAUDE.md) et [.claude/README.md](.claude/README.md) : règles et outillage du
  développement avec Claude Code

## Sécurité

Pour signaler une vulnérabilité, voir [SECURITY.md](SECURITY.md). N'ouvrez pas d'issue publique.

## Licence

Logiciel **propriétaire**, tous droits réservés : voir [LICENSE](LICENSE). Le dépôt est public pour
la transparence du chiffrement, mais sa publication n'accorde **aucune** licence. Toute copie,
modification, redistribution ou exécution, y compris pour proposer un service, exige l'accord écrit
de l'auteur.
