# 0018. Révélation des photos : Edge Function, URL signées et gel définitif

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici ; démarrage d'`edge-runtime` en CI
  validé par Thibaut le 2026-11-30)
- Date : 2026-11-30

## Contexte

Règle 3 du CLAUDE.md : « un fichier chiffré n'est livré qu'après `reveal_local`, évalué dans le
fuseau effectif du destinataire avec l'heure du serveur, via l'Edge Function de révélation et une
URL signée de 60 s ». Specs, section 5 : bucket privé, téléchargement obligatoirement par une Edge
Function qui vérifie l'utilisateur, son statut de destinataire et la date, puis renvoie une URL
signée de 60 secondes.

Acquis des étapes précédentes :

- `private.can_access_item` est la seule règle d'accès au contenu d'un item (ADR 0015) ;
- le navigateur ne parle jamais à Supabase : CSP `connect-src 'self'`, jetons de session en
  cookies `httpOnly` illisibles par la page (ADR 0009) ; les fichiers sont déposés par une route
  de notre origine (ADR 0017, D3) ;
- **condition bloquante de l'étape 6** (ADR 0015, relecture 5b N1) : le gel d'une photo devient
  définitif dès sa première livraison, avant toute URL de téléchargement.

## Décision

### D1. Gel définitif à la première livraison (condition N1)

- Nouvelle colonne `items.first_delivered_at` (`timestamptz`, NULL tant que personne d'autre que
  l'expéditeur n'a reçu l'item), posée par la base seulement, une fois, jamais modifiée ni
  effacée ensuite (trigger).
- `private.item_is_open_for_any_recipient` devient vraie dès que `first_delivered_at` est posée,
  quels que soient les destinataires actuels et leurs fuseaux : une photo vue ne change plus, même
  si son seul destinataire est retiré ou part vers l'ouest. Le remplacement et le retrait (fonctions
  et trigger) s'appuient déjà sur cette fonction.
- La livraison est enregistrée au moment où l'URL signée est accordée, pas au téléchargement
  effectif : un gel un peu tôt est sans risque, un gel manqué ne l'est pas.
- Un téléchargement par l'expéditeur lui-même (aperçu, étape 7) ne gèle rien.
- `first_delivered_at` n'est lisible par aucun client : `SELECT` sur `items` est accordé colonne
  par colonne, sauf celle-ci, et `updated_at` ne bouge pas à sa pose. Pourquoi : la RLS filtre des
  lignes, pas des colonnes ; sans cela, l'expéditeur aurait un accusé de lecture que les specs ne
  prévoient pas, et un destinataire saurait quand un autre a reçu l'item. L'expéditeur voit
  seulement qu'une case est figée (`calendar_item_slots.is_open`).

### D2. Décision en base : `public.authorize_item_delivery`

Une fonction `SECURITY DEFINER` exécutable par `service_role` seulement, sur le modèle des
écritures de 5b : elle reçoit le compte et la session (tirés du JWT vérifié par l'Edge Function),
l'item et le rôle du fichier (`photo` ou `thumbnail`), et :

1. exige une session liée à un appareil actif et vérifié (42501) ;
2. consomme le compteur par compte `item_download` (23514) ;
3. exige `private.can_access_item(compte, item)` : item prêt, calendrier non supprimé, et
   l'expéditeur, ou un destinataire avec sa clé et une date atteinte dans son fuseau effectif, à
   l'heure du serveur. **Toute** autre situation (item inconnu, d'un autre calendrier, pas encore
   ouvert, destinataire retiré) donne la même réponse NULL (404 pour l'Edge Function) : aucun
   oracle. Pourquoi NULL et non une exception : une exception annulerait la transaction, donc
   aussi le comptage de la tentative refusée ; avec NULL, chaque tentative, accordée ou refusée,
   est comptée par compte. C'est la seule borne de l'énumération qui vaut aussi pour le mobile,
   puisque l'Edge Function appelée par le serveur web ne voit pas l'IP de l'utilisateur ;
4. pour un destinataire, pose `first_delivered_at` si elle est vide et journalise
   `item_first_delivered` (une fois par item) ;
5. renvoie le chemin du fichier de la révision actuelle.

### D3. Edge Function `reveal-item` : le seul guichet des fichiers

- `POST /functions/v1/reveal-item`, corps `{ itemId, part }` validé par Zod, en-tête
  `Authorization: Bearer <jeton de l'utilisateur>` (vérifié par la passerelle, `verify_jwt`, puis
  revalidé auprès de Supabase Auth par la fonction, qui lit l'identifiant de session dans le jeton).
- Elle appelle `authorize_item_delivery` avec le client `service_role`, puis crée une **URL
  signée de 60 s** pour ce chemin (`createSignedUrl`).
- Elle renvoie `{ path, expiresIn }` où `path` est la partie **relative** de l'URL
  (`/storage/v1/object/sign/item-media/…?token=…`) : l'appelant la préfixe par l'adresse de
  Supabase qu'il connaît. Pourquoi relative : dans les conteneurs, l'adresse interne vue par la
  fonction n'est pas celle du serveur web ; et l'appelant ne suit jamais un hôte reçu (pas de
  SSRF).
- Réponses sans détail (règle 5) : 200, 400 (entrée), 401 (jeton), 403 (appareil non vérifié),
  404 (tout refus d'accès, D2), 405, 415 (corps non JSON), 429 (compteur), 503 (panne). `Cache-Control: no-store`.
  Aucune URL signée ni jeton n'est journalisé (règle 11).
- Pourquoi une Edge Function plutôt que le serveur web seul : la règle 3 l'impose, et l'application
  mobile (étape 10), qui détient son jeton, l'appellera directement : une seule porte pour tous
  les clients. La fonction est servie par Supabase auto-hébergé aussi (`edge-runtime`), sans
  fonctionnalité propre au cloud.

### D4. Le web passe par une route de notre origine, l'URL signée ne sort pas du serveur

Le navigateur ne détient pas son jeton (cookie `httpOnly`) et ne parle pas à Supabase. La route
`GET /api/item-reveal/{item}/{photo|thumbnail}` :

1. exige la session et l'étape MFA, consomme le compteur par IP `item_download` ;
2. appelle l'Edge Function avec le jeton de la session ;
3. télécharge le fichier chiffré par l'URL signée, en préfixant le chemin reçu par l'adresse de
   Supabase de la configuration du serveur (chemin vérifié : préfixe
   `/storage/v1/object/sign/item-media/`) ;
4. le renvoie tel quel (`application/octet-stream`, `Cache-Control: no-store`), taille bornée à
   25 Mio + 41 octets.

L'URL signée ne quitte jamais le serveur : ni le navigateur, ni un journal (règle 11). Le serveur
ne voit qu'un fichier chiffré (règle 1) ; le navigateur vérifiera signature, révision et
empreinte avant de déchiffrer (`openItemMedia`, étape 7).

### D5. Code de la fonction testable sans Deno

- `supabase/functions/reveal-item/index.ts` : point d'entrée Deno de quelques lignes.
- `supabase/functions/_shared/` : paquet de l'espace de travail (`@lueur/edge-functions`) avec le
  traitement de la requête, à dépendances injectées, testé par Vitest, et soumis au lint et au
  typecheck du monorepo. Le préfixe `_` empêche Supabase de le prendre pour une fonction.
- **Aucun paquet distant dans la fonction** (relecture de sécurité, B1 ; règle 9). edge-runtime
  résout les spécificateurs `npm:` au démarrage, hors du lockfile pnpm, et ignore `deno.lock`
  (vérifié en local : une empreinte fausse, puis un fichier illisible, n'empêchent pas la
  fonction de démarrer). Or la fonction détient la clé service_role. Donc :
  - pas de `@supabase/supabase-js` (une dizaine de dépendances transitives) : trois appels
    `fetch` documentés (`/auth/v1/user`, RPC PostgREST, signature du stockage), redirections
    refusées ;
  - `zod` (règle 13, aucune dépendance propre) est servi depuis `_shared/vendor/zod.js`, un seul
    fichier construit par Rolldown à partir de la copie installée par pnpm (empreinte du
    lockfile), caractères non ASCII échappés. Un test reconstruit ce fichier et exige qu'il soit
    identique au fichier versionné ; un autre interdit tout import distant dans le code servi.
- Deno n'est pas installé dans la CI : la fonction réelle est exercée par les tests e2e, la pile
  locale la servant (`edge-runtime`, CI modifiée avec l'accord de Thibaut).

### D6. Limites de débit (règle 13 : « téléchargements »)

Nouvelle opération `item_download` : par compte (en base, dans `authorize_item_delivery`) et par
IP (route web). Plafonds : 2 000 par 24 h par compte, 3 000 par IP. Pourquoi : un calendrier
compte au plus 200 photos et 200 miniatures ; une consultation complète, répétée plusieurs fois
par jour, reste loin du plafond ; au-delà, l'usage ressemble à une aspiration.

## Conséquences

- Plus aucune photo vue ne peut être modifiée ni retirée (le calendrier entier reste supprimable,
  ADR 0015, N7).
- L'étape 7 (vue destinataire) n'a plus qu'à appeler la route web et `openItemMedia`.
- La CI démarre `edge-runtime`.
- Une mise à jour de `zod` dans le catalogue impose de régénérer `vendor/zod.js`
  (`pnpm --filter @lueur/edge-functions vendor:zod`) ; sinon `pnpm test` échoue.

## Limites connues (relecture de sécurité)

- **Accusé de lecture indirect (N1).** Le gel définitif a un prix : si le seul destinataire d'une
  photo déjà ouverte est retiré, ou si son fuseau recule, la case reste figée s'il l'a reçue et
  redevient modifiable sinon. L'expéditeur peut donc déduire qu'une livraison a eu lieu. Accepté :
  c'est indissociable de la condition N1 (une photo vue ne change plus), le retrait est
  destructif (clés supprimées), et l'information se limite à « reçue au moins une fois ».
- **Jeton de l'URL signée dans les journaux de la passerelle (N2).** Le téléchargement par le
  serveur web traverse la passerelle de Supabase, dont les journaux d'accès peuvent garder la
  requête complète (`?token=…`). Le code de Lueur ne journalise jamais l'URL (règle 11) ; le jeton
  vit 60 s et ne donne qu'un fichier chiffré, lisible de toute façon par l'opérateur du stockage.
  À l'auto-hébergement (Scaleway, Terraform), la passerelle sera configurée pour ne pas
  journaliser la requête des chemins `/storage/v1/object/sign/`.
- **`Sec-Fetch-Site` absent (N4).** _Levée le 2026-12-23 : l'absence de l'en-tête est refusée (403),
  lot E de la grille ASVS._ À l'origine : un navigateur ancien qui n'envoie pas cet en-tête passe le
  contrôle d'origine ; les cookies `SameSite=Lax` restent la première barrière, et une telle
  requête ne peut poser un gel que sur une case déjà ouverte pour ce destinataire. Une URL saisie
  dans la barre d'adresse (`Sec-Fetch-Site: none`) est refusée : seule l'application lit cette
  route.
- **Étape MFA (N3).** `authorize_item_delivery` exige `aal2` pour un compte ayant un facteur
  vérifié, comme la route web : le mobile, qui appellera la fonction directement, est soumis à la
  même règle.

## Alternatives écartées

- **Remettre l'URL signée au navigateur** : CSP élargie à Supabase, règle 11, et le jeton de
  l'utilisateur devrait être lisible par la page.
- **Décider dans l'Edge Function** (requêtes SQL depuis Deno) : la règle d'accès doit rester
  unique, en base (`can_access_item`), et la pose du gel doit être atomique avec la décision.
- **Geler au téléchargement effectif** : demanderait un retour du client, contournable.
- **Code de la fonction directement dans `supabase/functions/reveal-item`** sans paquet testé :
  ni lint, ni typecheck, ni tests unitaires sans Deno.
