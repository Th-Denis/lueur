# 0015. Calendriers, items, clés d'items et stockage des fichiers chiffrés

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30
- Remplacé en partie par l'[ADR 0017](0017-envoi-des-photos-web.md), D3 : les fichiers chiffrés ne
  sont plus déposés par des URL d'envoi signées remises au navigateur, mais par une route de notre
  origine (`PUT /api/item-media/…`) qui écrit dans le bucket avec `upsert: false`.

## Contexte

L'étape 5 des specs ajoute la création d'un calendrier et l'envoi de photos chiffrées. Elle est
découpée en trois PR : 5a design system ([ADR 0014](0014-design-system-piste-a.md)), **5b base de
données, stockage et format chiffré des titres** (cet ADR), 5c écrans web (création, destinataires,
envoi des photos). La révélation (Edge Function, URL signée de 60 s) reste l'étape 6 ; la vue
destinataire, l'étape 7.

Contraintes reprises des specs (sections 4 à 6, 8 bis, 8 ter) et de l'[ADR 0007](0007-format-cryptographique-v1.md) :

- le serveur ne connaît que des dates et des identifiants : titres et photos sont chiffrés ;
- une signature Ed25519 **par destinataire** dans `item_keys`, avec sa clé enveloppée ;
- `reveal_local` sans fuseau, à la seconde (signée sous la forme `AAAA-MM-JJTHH:MM:SS`) ;
- l'accès à un item passe **uniquement** par `can_access_item`, avec l'heure du serveur et le fuseau
  effectif du destinataire ;
- une photo est modifiable ou retirable tant que sa case n'est ouverte pour **aucun** destinataire
  (fuseau effectif le plus en avance), figée ensuite, règle imposée par le serveur et journalisée ;
- bucket privé, aucun accès direct ; arborescence déterministe sans nom lisible ;
- `audience_type`, `media_type` et `visibility` prévus pour les publications futures, sans créer
  les tables futures ;
- toutes les lectures exigent une session liée à un appareil actif et vérifié
  (`private.current_session_is_active_device()`, B1).

## Décision

### Tables

| Table                        | Rôle                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public.calendars`           | Calendrier : propriétaire, titre scellé pour le propriétaire, révision du titre, `visibility`, suppression logique (`deleted_at`)                        |
| `public.calendar_recipients` | Destinataire d'un calendrier, **forcément un contact** du propriétaire, avec son titre scellé et la signature du propriétaire                            |
| `public.items`               | Une photo programmée : calendrier, expéditeur, révision, `reveal_local`, `media_type`, `audience_type`, empreintes et tailles des fichiers, état d'envoi |
| `public.item_keys`           | Clé de contenu enveloppée et signature, une ligne par destinataire et une pour l'expéditeur (ADR 0007)                                                   |

- **Destinataire = contact, imposé en base** : `calendar_recipients` porte `owner_id`, avec deux clés
  étrangères composites, `(calendar_id, owner_id) → calendars(id, owner_id)` et
  `(owner_id, recipient_id) → contacts(owner_id, contact_id)` **en cascade**. Retirer un contact le
  retire des calendriers de l'autre ; ses clés d'items disparaissent avec lui. Duplication
  d'`owner_id` assumée (même raisonnement que 4c) : c'est elle qui permet la contrainte.
- **Expéditeur = propriétaire en V1** : clé étrangère composite `(calendar_id, sender_id) →
calendars(id, owner_id)`. Des expéditeurs multiples (calendrier collectif) relâcheront cette
  contrainte par une migration additive.
- **Pas de colonne `storage_path`** (écart aux specs, section 6) : le chemin se déduit de
  l'identifiant, de la révision et du rôle, `{calendar_id}/{item_id}/{revision}/photo` et
  `.../thumbnail` (3NF). Deux fichiers par item (la miniature est chiffrée à part, ADR 0007), et la
  révision dans le chemin : un remplacement n'écrase jamais l'ancien fichier, purgé ensuite.
- **Enums** : `media_type` (`photo`), `audience_type` (`direct`), `calendar_visibility`
  (`private`), `item_status` (`pending`, `ready`). Une seule valeur pour les trois premiers : les
  valeurs futures s'ajoutent sans rien casser, et ne pas les déclarer évite qu'une ligne les
  utilise avant que leurs règles existent.
- **Contraintes du format v1** (DATA_MODEL.md) en `CHECK` : révision de 1 à 2³² − 1, empreintes de
  32 octets, clé enveloppée de 80 octets, signature de 64 octets, `reveal_local` à la seconde
  entière et dans une plage plausible (2020 à 2100).

### Titre chiffré (format ajouté à `packages/crypto`, règle 6)

- Le titre est **scellé pour chaque membre** (propriétaire et destinataires) par
  `crypto_box_seal`, après remplissage à **256 octets** (2 octets de longueur, texte UTF-8, zéros) :
  le serveur n'apprend même pas sa longueur. Titre de 1 à 80 caractères et 254 octets au plus.
  Scellé de 304 octets exactement (256 + 48).
- Le propriétaire signe, pour chaque membre, un message canonique (domaine
  `lueur/calendar-title/v1`, calendrier, propriétaire, révision du titre, membre, empreinte
  BLAKE2b-256 du scellé). Le client vérifie la signature **avant** d'ouvrir le scellé, puis la
  forme du remplissage.
- Pourquoi pas une clé de calendrier partagée (comme les items) : un titre tient dans un scellé ;
  sans clé intermédiaire, ni chiffrement symétrique ni enveloppe supplémentaire. Un changement de
  titre rescelle pour tous les membres, en une seule transaction.
- Copie du propriétaire dans `calendars`, copie de chaque destinataire dans sa ligne de
  `calendar_recipients` : chaque copie dépend du seul couple (calendrier, membre).
- Limite assumée : comme pour les items, un appareil neuf ne détecte pas qu'un serveur lui sert
  un ancien titre (révision plus ancienne) ; l'appareil retient la plus haute révision vue.

### Accès centralisé : `can_access_item`

`private.can_access_item(p_user_id, p_item_id)` est **la seule** règle d'accès au contenu d'un
item (clés enveloppées, empreintes, révision). Vraie si l'item est `ready`, son calendrier n'est
pas supprimé, et :

- l'utilisateur est l'expéditeur ; ou
- il est destinataire du calendrier, possède sa ligne `item_keys`, et
  `now() AT TIME ZONE fuseau_effectif >= reveal_local` (horloge du serveur, fuseau effectif lu par
  `private.effective_timezone`, jamais l'appareil).

Demain, elle intégrera abonnement ou achat sans toucher au reste. L'Edge Function de révélation
(étape 6) l'appellera aussi.

`private.item_is_open_for_any_recipient(p_item_id)` décide du gel : vraie dès que la case est
ouverte pour au moins un destinataire actuel du calendrier.

### Lecture (RLS) et écriture (serveur seulement)

- **Lecture** sous RLS, toujours avec `current_session_is_active_device()` :
  - `calendars` : le propriétaire, et les destinataires d'un calendrier non supprimé ;
  - `calendar_recipients` : le propriétaire voit toutes les lignes de ses calendriers, un
    destinataire **sa seule ligne** (les destinataires ne se voient pas entre eux) ;
  - `items` : l'expéditeur, et sinon `can_access_item` (lignes complètes après l'ouverture
    seulement) ;
  - `item_keys` : sa propre ligne, et seulement si `can_access_item`.
- **Cases verrouillées** : la RLS filtre des lignes, pas des colonnes. Un destinataire voit donc
  les cases fermées par une fonction dédiée (`public.calendar_item_slots`), qui ne renvoie que
  l'identifiant, la date, le type et l'état ouvert ou fermé, jamais les empreintes ni la révision.
- **Écriture** : aucune par les clients (`authenticated` n'a que `SELECT`). Des fonctions `public`
  `SECURITY DEFINER`, exécutables par `service_role` seul, appelées par des actions serveur (Zod,
  limitation de débit par IP, étape 5c), reçoivent le compte et la session (appareil vérifié exigé),
  comme en 4b : créer, renommer, supprimer un calendrier, ajouter ou retirer un destinataire,
  créer un item, confirmer son envoi, remplacer sa photo, le retirer, ajouter les clés d'un
  nouveau destinataire aux items existants.
- **Gel** : remplacer ou retirer un item ouvert pour au moins un destinataire est refusé par la
  fonction et par un trigger (défense en profondeur).
- **Journal** : création et suppression de calendrier, ajout et retrait de destinataire, création,
  remplacement et retrait d'item.
- **Plafonds anti-abus** : 50 calendriers actifs par compte, 30 destinataires par calendrier,
  200 items par calendrier ; compteur par compte des items créés et remplacés (300 par 24 h).

### Envoi en deux temps et stockage

1. La fonction de création écrit l'item en `pending` avec ses empreintes, ses tailles et toutes ses
   clés enveloppées (une transaction) ; l'action serveur délivre deux **URL d'envoi signées**
   (chemins exacts, sans écrasement).
2. Le client dépose les deux fichiers chiffrés.
3. La confirmation vérifie dans `storage.objects` que les deux fichiers existent avec les tailles
   annoncées, puis passe l'item en `ready`. Un item `pending` n'est visible que de son expéditeur.

- Bucket `item-media` créé par la migration : **privé**, taille maximale d'un fichier égale à
  l'enveloppe maximale (25 Mio + 41 octets), type `application/octet-stream` seul. **Aucune
  politique** sur `storage.objects` pour `anon` et `authenticated` : seul le serveur y accède, par
  URL signées.
- Le remplacement crée la révision suivante en `pending` (nouveaux fichiers, nouvelles clés,
  anciennes clés supprimées). Les anciens fichiers sont supprimés par l'API de stockage après la
  confirmation (Supabase interdit la suppression directe en SQL) ; les orphelins et les items
  restés `pending` seront purgés par un job de réconciliation (étape 8).
- `mark_item_uploaded` lit `storage.objects` avec les droits de son propriétaire, `postgres`, qui
  contourne la RLS (attribut `bypassrls`) en local, sur Supabase Cloud (documentation Supabase,
  « Postgres Roles ») et dans l'image auto-hébergée, qui est la même.
- Les empreintes ne sont pas recalculées par le serveur : le destinataire les vérifie avant de
  déchiffrer (ADR 0007). Le serveur vérifie la présence et la taille.

### Précisions de la conception du schéma (data-architect)

- **Identifiants fournis par le client** (UUID v7 exigé en base) : le titre signe l'identifiant du
  calendrier, le chiffré et la signature d'un item lient son identifiant, avant tout appel au
  serveur. Un identifiant déjà pris est refusé comme tout argument invalide (22023).
- **`item_keys.item_revision`**, clé étrangère composite vers `items (id, revision)` : aucune clé
  d'une révision remplacée ne peut survivre.
- **Le gel ne dépend pas des clés** (contrairement à `can_access_item`) : sinon, supprimer d'abord
  les clés contournerait le trigger. Un item `pending` n'est jamais gelé.
- `reveal_local`, `media_type` et `audience_type` sont immuables : changer la date, c'est retirer
  puis recréer l'item, tant que la case est fermée. Une date déjà passée est acceptée.
- `private.can_access_item` n'est exécutable par aucun client (ce serait un oracle sur le fuseau
  d'un autre compte) ; la RLS passe par `private.current_user_can_access_item`, les cases
  fermées par `public.calendar_item_slots` (`SECURITY INVOKER`) sur une fonction `private`.
- Erreurs : 40001 (données périmées : révision ou destinataires changés depuis la lecture, il faut
  recharger), 55000 (case déjà ouverte, envoi incomplet), et les codes existants.
- Compteurs : `item_upload` par compte (300 par 24 h, tenu en base) ; `calendar_change` par IP
  (1 000 par 24 h, consommé par les actions serveur de 5c).

### Gel non monotone : limite acceptée en 5b, corrigée à l'étape 6

« Ouverte » s'évalue sur les destinataires **actuels** et leur fuseau **effectif** (specs). Une
case vue peut donc redevenir modifiable si le seul destinataire pour qui elle était ouverte est
retiré, ou s'il passe à un fuseau plus à l'ouest (après 24 h ; la case se referme alors aussi pour
lui). Aucune confidentialité n'est en jeu (le contenu reste chiffré et signé, une nouvelle révision
est visible comme telle), mais une photo vue ne devrait plus changer.

Décision (option recommandée) : l'étape 6, qui livre les fichiers, enregistrera la première
livraison d'un item et le gel deviendra définitif dès cette première ouverture. Geler dès que la
date est atteinte à UTC+14 a été écarté : jusqu'à 14 h de gel en avance pour tous, sans rapport
avec les destinataires réels.

### Relecture de sécurité (non bloquante) : suites données

Décisions prises en autonomie, options recommandées :

- **N1, gel non monotone** : report confirmé, avec une **condition bloquante de l'étape 6** :
  le gel définitif à la première livraison doit exister avant toute mise en service de l'URL de
  téléchargement signée.
- **N2** : le gel est évalué avec `clock_timestamp()` (heure réelle) et non `now()` (début de la
  transaction) : une écriture qui attend un verrou pendant que la date passe est refusée.
- **N3, fuseau d'un destinataire déductible** : un propriétaire voit quelles cases sont ouvertes
  (il doit savoir ce qui est figé) ; avec un seul destinataire, il peut en déduire son décalage
  horaire. Métadonnée assumée, consignée dans SECURITY.md. Le fuseau lui-même n'est jamais lu.
- **N4** : `create_item` et `replace_item_media` verrouillent les liens de contact de tous les
  destinataires, `add_item_keys` celui du seul destinataire visé, avant de lire l'ensemble des
  clés : un retrait de contact concurrent ne peut plus laisser une clé à un ex-destinataire.
- **N5** : un test vérifie que le propriétaire de `mark_item_uploaded` contourne la RLS de
  `storage.objects` (sinon la fonction échoue fermée et tout envoi resterait `pending`).
- **N6, à traiter en 5c** : URL d'envoi signées émises sans `upsert`, et test e2e qui prouve
  qu'un fichier confirmé ne peut pas être réécrit.
- **N7, suppression d'un calendrier** : voulue. Le propriétaire peut toujours retirer un
  calendrier entier, y compris des photos déjà vues (RGPD, specs 8 bis) ; consigné dans
  SECURITY.md. Le gel protège une photo contre sa **modification**, pas le calendrier contre sa
  suppression.
- **N9, conservé** : à l'ouverture d'un titre, toute erreur de `crypto_box_seal_open` devient
  `DECRYPTION_FAILED`, comme pour l'ouverture d'une clé enveloppée (`unwrapContentKey`) :
  libsodium signale un scellé invalide par une exception, on ne peut pas la distinguer d'une
  panne.
- **N10, à traiter en 5c** : le schéma Zod du titre refusera les caractères de contrôle et les
  marques bidirectionnelles (usurpation visuelle), et l'affichage isolera le texte
  (`unicode-bidi: isolate`).

### Changements d'heure : comparaison d'instants

Le test-writer a montré qu'en comparant l'heure murale du destinataire à `reveal_local`, une case
datée dans l'heure répétée d'automne (ex. 2026-10-25 02:30 à Paris) s'ouvrait, se **refermait**
30 minutes, puis se rouvrait. Correction : `can_access_item` et le gel comparent l'horloge du
serveur à **un instant**, `reveal_local AT TIME ZONE fuseau_effectif`. Postgres retient la seconde
occurrence d'une heure répétée et, pour une heure inexistante (heure d'été), le décalage d'avant le
changement (02:30 → 03:30 CEST). L'ouverture est donc unique et monotone ; seules les cases datées
dans l'heure du changement s'ouvrent jusqu'à une heure plus tard que l'heure murale. Les dates
usuelles (minuit) ne sont pas concernées.

Journal : un destinataire retiré par la suppression du contact (cascade) n'écrit pas
`calendar_recipient_removed` ; l'événement `contact_removed` suffit à reconstituer la cause.

## Alternatives écartées

- **Écriture directe sous RLS** : la logique (plafonds, gel, journal, compteurs) se répartirait
  entre politiques et triggers ; les fonctions `service_role` de 4b ont fait leurs preuves.
- **Colonne `storage_path`** : redondante, et un chemin libre pourrait recevoir une donnée lisible.
- **Clé de calendrier partagée pour le titre** : une enveloppe et un format de plus, sans gain
  pour un texte court.
- **Destinataires non contacts** : les clés publiques d'un non-contact ne sont pas lisibles, et
  l'empreinte ne peut pas être vérifiée.
- **Envoi des fichiers par le serveur Next.js** : 25 Mo par requête dans une fonction serverless,
  sans gain de sécurité (les fichiers sont déjà chiffrés).

## Conséquences

- `packages/crypto` gagne le format des titres (signalé dans la PR, règle 6).
- L'étape 5c branche les écrans sur ces fonctions, ajoute les schémas Zod et la limitation de débit
  par IP, et délivre les URL d'envoi signées.
- L'étape 6 réutilise `can_access_item` pour l'URL de téléchargement signée de 60 s.
- L'étape 8 ajoute la purge des calendriers supprimés, des items abandonnés et des fichiers
  orphelins.
