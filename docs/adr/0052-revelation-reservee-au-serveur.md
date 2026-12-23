# 0052. Edge Function de révélation réservée au serveur du site

- Statut : accepté (décision de Thibaut du 2026-12-21, à la suite de la relecture de sécurité du
  lot C, N1 ; comparaison par WebCrypto choisie par Thibaut le même jour parmi trois options).
  Complète l'ADR 0018 (révélation et URL signées) ; à revoir à l'étape mobile.
- Date : 2026-12-21

## Contexte

L'Edge Function `reveal-item` (ADR 0018) vérifie le jeton de l'utilisateur, demande la décision à
la base (`public.authorize_item_delivery`, `can_access_item`, quotas) puis renvoie le **chemin
signé** du fichier chiffré, valable 60 secondes (règle 3 de CLAUDE.md).

Le serveur du site est aujourd'hui son seul appelant légitime : il télécharge le fichier une fois
et ne transmet jamais le chemin au navigateur. Mais la fonction répond à **tout compte** qui
l'appelle directement avec son jeton (qu'un utilisateur peut extraire de son cookie). Or une URL
signée de Supabase Storage n'est pas à usage unique : pendant 60 secondes, un client scripté peut
lancer autant de téléchargements parallèles qu'il veut. Une vidéo de 50 Mio téléchargée cent fois
représente la sortie de données d'un mois du plan gratuit, pour une seule autorisation comptée :
le quota de volume (ADR 0051) et l'alerte `egress` ne le voient pas.

## Décision

### D1. Un secret partagé entre le serveur du site et la fonction

- Le serveur du site envoie l'en-tête `X-Lueur-Reveal-Secret` avec la valeur de
  `LUEUR_REVEAL_CALLER_SECRET` (au moins 32 caractères, jamais exposée au navigateur).
- La fonction compare cet en-tête à sa propre variable **avant tout autre traitement** : sans le
  bon secret, elle refuse sans vérifier le jeton ni appeler la base (aucun compteur consommé).
- Variable absente ou trop courte côté fonction : elle ne démarre pas (échec fermé).
- **Valeur de développement refusée hors de la pile locale**, par la fonction et par le site
  (préfixe `lueur-local-dev-`). Pourquoi : `supabase secrets set` envoie aussi au projet distant les
  valeurs de `edge_runtime.secrets` de `supabase/config.jsonc` (constaté dans la CLI 3.5.0, non
  documenté) ; cette valeur publique pourrait remplacer sans bruit le secret de production. **Limite,
  condition de la migration vers Supabase auto-hébergé** : la fonction y verrait aussi l'hôte `kong`
  et accepterait la valeur publique ; la règle côté site ne protège pas de ce cas. Il faudra un
  contrôle indépendant de l'hôte, par exemple une variable posée en local seulement. **Même
  condition pour l'émetteur des jetons** (`iss`, ASVS 9.2.3, ajouté le 2026-12-23) : la fonction ne le
  compare pas quand elle voit l'hôte `kong`.
- Le refus de l'appelant porte l'en-tête `X-Lueur-Caller-Rejected` : le site signale
  `reveal_caller_rejected` au lieu de le confondre avec un refus d'accès.
- Le chemin signé ne quitte donc plus jamais le serveur : un client scripté ne peut plus obtenir
  d'URL réutilisable.

### D2. Comparaison en temps constant par WebCrypto

La comparaison se fait dans `packages/crypto` (point d'entrée isolé), puis le module est vendorisé
dans les Edge Functions comme zod : une clé HMAC-SHA-256 éphémère et aléatoire, l'empreinte du
secret attendu, puis `crypto.subtle.verify` sur la valeur présentée. La vérification est faite en
temps constant par la plateforme, et la longueur du secret n'influence pas le temps.

Pourquoi WebCrypto et non libsodium (écart à la lettre de la règle 2, validé par Thibaut) : le
runtime Deno des Edge Functions n'embarque pas libsodium ; le vendoriser ajouterait plusieurs
centaines de Ko de WebAssembly à chaque démarrage à froid. Ce n'est pas une primitive maison : HMAC
et sa vérification sont fournis par la plateforme, comme l'aléa du nonce CSP (ADR 0004). La
cryptographie reste dans `packages/crypto`.

### D3. Ordre de déploiement

1. secret côté site (`runtime.conf` de l'instance ; le site envoie l'en-tête, sans effet tant que la
   fonction ne l'exige pas) ;
2. même valeur dans les secrets de la fonction (`supabase secrets set LUEUR_REVEAL_CALLER_SECRET`) ;
3. déploiement de la nouvelle version de la fonction.

Dans un autre ordre, la révélation est refusée pour tous jusqu'à l'étape manquante : pas de fuite,
mais une panne visible.

## Alternatives écartées

- **libsodium vendorisé dans la fonction** : conforme à la lettre, mais dépendance lourde et
  démarrages plus lents pour une simple comparaison.
- **Appel avec la clé `service_role`** (vérifiée par la passerelle) et jeton de l'utilisateur dans
  un autre en-tête : aucun secret à déployer, mais tout repose sur le format JWT des clés, que
  Supabase remplace par des clés qui ne sont pas des JWT.
- **Durée de l'URL plus courte** : réduit la fenêtre sans la fermer.
- **La fonction sert le fichier elle-même** : compatible avec un client mobile, mais changement de
  conception plus lourd ; reste la piste de l'étape mobile.

## Conséquences

- Le quota de volume (ADR 0051) borne désormais réellement la sortie de données par compte.
- Un nouveau secret à garder et à faire tourner (procédure d'incident, tableau de rotation).
- L'étape mobile devra revoir ce choix : l'app ne peut pas détenir ce secret. Pistes : la fonction
  sert le flux elle-même, ou le mobile passe par une route du serveur.
