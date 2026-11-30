# Lueur

Calendrier de photos programmées (par exemple un calendrier de l'Avent), chiffrées de bout en bout :
ni le serveur ni l'équipe technique ne peuvent voir les photos.

> Projet en cours de construction. Étape 7b-1 en cours : notifications du jour de révélation par
> email (au plus un email par jour local, sans contenu ni lien, préférence dans « Réglages >
> Notifications » ; [ADR 0020](docs/adr/0020-notifications-email.md)) ; le web push viendra en
> 7b-2. Étape 7a terminée : vue destinataire, ouverture et déchiffrement des photos dans le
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
- Docker, pour la base Supabase locale. La CLI Supabase est installée par `pnpm install`, en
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
(création des clés, phrase de récupération, vérification de l'appareil, ou restauration par la
phrase sur un nouvel appareil), `/bienvenue/reprise` (reprise d'une inscription abandonnée, par
le lien reçu par email), `/espace`, `/reglages/securite` (validation en deux étapes, codes de
secours, mot de passe, déconnexion de tous les appareils), `/reglages/notifications` (recevoir ou
non l'email du jour où une case s'ouvre, depuis un appareil vérifié) et `/reglages/appareils` (appareils
connectés au compte, déconnexion d'un autre appareil, suivie d'un email « appareil déconnecté »
dans Mailpit ; le mot de passe, plus le code TOTP si la validation en deux étapes est active, est
redemandé si la dernière authentification par mot de passe ou lien email a plus de 10 minutes,
sans ouvrir de nouvelle session), `/contacts` (invitations, contacts et vérification de leurs
clés), `/calendriers` (mes calendriers et création, puis la section « Calendriers reçus » ;
titres chiffrés et ouverts dans le navigateur), `/calendriers/<identifiant>` (renommer, ajouter
ou retirer des destinataires parmi les contacts, supprimer ; ajouter une photo JPEG, PNG ou HEIC
avec sa date d'ouverture, la remplacer ou la retirer tant que sa case n'est ouverte pour
personne, la partager avec un destinataire ajouté, en voir l'aperçu) et `/recus/<identifiant>`
(calendrier reçu : cases verrouillées ou ouvertes, ouverture des photos). La photo est préparée
(sans EXIF) et chiffrée dans le navigateur ; les fichiers chiffrés partent par la route
`PUT /api/item-media/…` du site. Le HEIC n'est lu que par Safari. Depuis l'étape 6, les fichiers
chiffrés se téléchargent par la route `GET /api/item-reveal/<item>/<photo|thumbnail>` du site,
qui passe par l'Edge Function `reveal-item` (servie en local par la pile Supabase,
`edge-runtime`).

### Calendriers reçus (étape 7a)

Sur `/calendriers`, la section « Calendriers reçus » liste les calendriers dont le compte est
destinataire, avec le pseudo de l'expéditeur ; chacun mène à `/recus/<identifiant>`. Une case
fermée montre son jour, un cadenas et sa date d'ouverture (heure de chez vous) ; rien n'est
téléchargé pour elle. Une case ouverte montre « Ouvrir » : au clic, la photo est téléchargée,
vérifiée (signature de l'expéditeur, case, révision, empreinte) et déchiffrée dans le navigateur,
puis la porte pivote et la photo apparaît en Polaroid (un simple fondu si le système demande
moins d'animations). Une case déjà découverte sur ce navigateur affiche sa miniature (25 au plus
par affichage de la page). Si la clé de l'expéditeur a changé, rien ne s'ouvre tant qu'il n'a pas
été revérifié en personne sur `/contacts`. L'expéditeur, lui, voit un bouton « Aperçu » sur
chaque photo prête de `/calendriers/<identifiant>`, sans rien figer.

Pour essayer en local : deux comptes contacts l'un de l'autre, un calendrier du premier avec le
second pour destinataire et une photo à une date passée ; le second la voit ouverte sur
`/recus/<identifiant>`.

### Notifications du jour de révélation (étape 7b-1)

Le jour où une case s'ouvre, le destinataire reçoit un seul email « Lueur : une case s'est
ouverte », sans titre, sans expéditeur, sans nombre et sans lien ; il le coupe sur
`/reglages/notifications` (lien « Notifications » de `/espace`). Les emails partent quand la route
interne `POST /api/internal/notifications/dispatch` est appelée : en bêta, par un déclencheur cron
de l'hébergeur toutes les 10 minutes (étape 9) ; en local, à la main. La route n'existe que si
`LUEUR_NOTIFICATION_DISPATCH_SECRET` est définie (sinon, et pour tout appel refusé, elle répond un
404 vide) ; `pnpm dev` ne la définit pas.

Pour essayer en local : générer un secret, lancer le site avec, puis appeler la route avec ce
secret. La réponse ne contient que des compteurs (`{"sent":1,"failed":0}`), l'email arrive dans
Mailpit. Un second appel le même jour n'envoie rien pour le même destinataire.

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

Parcours d'une inscription : `/inscription` → lien de confirmation reçu par email (dans Mailpit)
→ `/bienvenue` (pseudo) → `/bienvenue/cles` (12 mots à noter, 3 à ressaisir) → `/espace`. Les
clés privées restent dans le navigateur (IndexedDB) ; dans un autre navigateur, `/bienvenue/cles`
demande la phrase de 12 mots et y restaure les clés (un email « nouvel appareil » part alors dans
Mailpit). Passé une heure après la confirmation de l'email sans avoir créé ses clés, la page
propose un lien de reprise envoyé par email, qui mène à `/bienvenue/reprise`. La génération et la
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
jour de révélation (7b-1).

`LUEUR_NOTIFICATION_DISPATCH_SECRET` (7b-1, facultative) : secret que le planificateur présente
à la route interne des notifications. Absente, la route est désactivée. Forme imposée : base64url
(`A-Z`, `a-z`, `0-9`, `-`, `_`) de 43 à 512 caractères, soit 256 bits au moins tirés au hasard ;
toute autre valeur fait refuser la configuration au démarrage. Génération :
`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='` (43 caractères). À générer pour la bêta, à
ne jamais réutiliser entre environnements, et à remplacer (hébergeur et planificateur en même
temps) en cas de doute : voir [SECURITY.md](SECURITY.md).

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
est servi depuis une copie versionnée, `supabase/functions/_shared/vendor/zod.js`, à ne jamais
modifier à la main.

| Commande                                         | Rôle                                                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `pnpm --filter @lueur/edge-functions vendor:zod` | Régénère `vendor/zod.js` après une mise à jour de `zod` dans le catalogue (sinon `pnpm test` échoue) |

## Organisation

| Dossier                  | Rôle                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `apps/web`               | Site web responsive (Next.js, App Router, Tailwind 4)                 |
| `apps/mobile`            | Application mobile (Expo), squelette développé après la bêta          |
| `packages/crypto`        | Toute la cryptographie, et uniquement là                              |
| `packages/core`          | Types, schémas de validation, erreurs métier, client API              |
| `packages/design-tokens` | Jetons de design partagés web et mobile : couleurs, polices, arrondis |
| `supabase`               | Configuration locale, migrations, retours arrière, tests              |
| `supabase/functions`     | Edge Functions : point d'entrée Deno, code testé dans `_shared`       |

Design system (détail dans [packages/design-tokens/README.md](packages/design-tokens/README.md),
[ADR 0014](docs/adr/0014-design-system-piste-a.md)) : les composants n'utilisent que les rôles de
couleur des jetons (`bg-surface`, `text-text-muted`…), la palette par défaut de Tailwind est
retirée, et les polices (Fraunces, Nunito) sont auto-hébergées.

Dans `apps/web/src` : pages dans `app/` (dont `globals.css`, styles de base et classes
historiques restylées avec les jetons), authentification en couches dans
`features/auth/{application,infrastructure,interface}`, clés et vérification de l'appareil dans
`features/keys/{application,infrastructure,interface}` (dont le Web Worker de génération),
gestion des appareils et réauthentification dans
`features/devices/{application,infrastructure,interface}`, contacts et invitations dans
`features/contacts/{application,infrastructure,interface}` (dont la vérification des clés d'un
contact, calculée dans le navigateur, et l'épinglage local de ses clés), calendriers et
destinataires dans `features/calendars/{application,infrastructure,interface}` (titres scellés
et ouverts dans le navigateur ; photos préparées, scellées et envoyées depuis 5c-2 ; livraison
des fichiers chiffrés par l'Edge Function depuis 6 ; vue destinataire, ouverture des photos dans
le navigateur et aperçu de l'expéditeur depuis 7a), route d'envoi des fichiers chiffrés dans
`app/api/item-media/`, route de livraison dans `app/api/item-reveal/` (6), page d'un calendrier
reçu dans `app/recus/` (7a), notifications du jour de révélation dans
`features/notifications/{application,infrastructure,interface}` avec leur page
`app/reglages/notifications/` et la route interne du planificateur
`app/api/internal/notifications/dispatch/` (7b-1), services du serveur dans
`server/{config,http,security,supabase,notifications,observability}` (détail dans
[ARCHITECTURE.md](ARCHITECTURE.md#couches-de-appswebsrc-étapes-3b-à-7b-1)).

Points d'entrée de `packages/crypto` : `@lueur/crypto` (partout), `@lueur/crypto/server`
(serveur seulement), `@lueur/crypto/web` (navigateur seulement : coffre local des clés),
`@lueur/crypto/csp-nonce` et `@lueur/crypto/conformance`. Dans `packages/core` : schémas Zod de
l'authentification (`auth/schemas.ts`), des échanges de clés (`keys/schemas.ts`), de la
gestion des appareils (`devices/schemas.ts`), des contacts (`contacts/schemas.ts`) et des
calendriers (`calendars/schemas.ts`, dont la validation du titre) et des photos
(`items/schemas.ts`, dont la date d'ouverture), format réel d'une image
(`media/image-format.ts`), encodage base64url et hexadécimal strict (`encoding/bytes.ts`),
identifiants UUID v7 générés par le client (`ids/uuid-v7.ts`, avec l'aléa de `@lueur/crypto`).

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) : vue d'ensemble, couches, flux, environnements
- [SECURITY.md](SECURITY.md) : modèle de menace, limites assumées, signalement des vulnérabilités
- [docs/DATA_MODEL.md](docs/DATA_MODEL.md) : dictionnaire de données et conventions de la base
- [docs/adr/](docs/adr/README.md) : décisions d'architecture
- [CLAUDE.md](CLAUDE.md) et [.claude/README.md](.claude/README.md) : règles et outillage du
  développement avec Claude Code

## Sécurité

Pour signaler une vulnérabilité, voir [SECURITY.md](SECURITY.md). N'ouvrez pas d'issue publique.
