# 0025. Hébergement de l'alpha : l'instance existante et Supabase Cloud

- Statut : accepté (décisions prises par Claude le 2026-12-01 à la demande de Thibaut : une alpha
  avec un ami proche, au plus vite et au moindre coût, sur l'instance Scaleway existante)
- Date : 2026-12-01

## Contexte

Thibaut veut tester le fonctionnel avec un ami proche avant la bêta privée (étape 9). Les points
propres à la bêta (supervision et procédure d'incident de l'étape 8c, scan ZAP et tests de charge
de l'étape 8d, textes juridiques) sont reportés après l'alpha. Contraintes données :

- limiter les coûts : utiliser l'instance Scaleway déjà en place (« dev », DEV1-M, Ubuntu 24.04,
  partagée avec deux autres projets, un dossier par projet dans `/opt`, Caddy déjà installé) ;
- un projet Supabase Cloud existe déjà ;
- aucun nom de domaine pour l'instant.

L'hébergement cible des specs (§3 : site sur Scaleway Serverless Containers, Terraform) reste
celui de la bêta ; l'alpha s'en écarte volontairement pour ne rien payer de plus.

## Décision

### D1. Une image de production du site

- `apps/web/Dockerfile`, construit depuis la racine du monorepo : deux étapes, image de base
  `node:26-slim` épinglée par empreinte, pnpm à la version du dépôt, `--frozen-lockfile`.
- Sortie autonome de Next.js (`output: 'standalone'`), activée seulement pour l'image
  (`LUEUR_STANDALONE_BUILD=1`) : `next start`, utilisé par les e2e, ne la supporte pas.
- Aucune configuration ni aucun secret dans l'image ; fichiers de l'application à `root`,
  processus lancé par l'utilisateur non privilégié `node` (relecture, N9).

### D2. Le site sur l'instance existante, derrière son Caddy

- `infra/alpha/` : `compose.yaml` (conteneur en lecture seule, sans privilège, mémoire et CPU
  plafonnés, écoute sur la boucle locale seulement), bloc Caddy, unités systemd, et
  `deploy.sh` qui construit l'image, la transfère par SSH (aucun registre payant), installe le
  tout dans `/opt/lueur` et ne démarre le site que si sa configuration est complète.
- HTTPS par le Caddy de l'instance, certificat Let's Encrypt sur le nom
  `lueur.78-232-60-241.sslip.io` (résolution DNS publique gratuite vers l'IP de l'instance) en
  attendant un domaine. Caddy remplace `X-Forwarded-For` par l'adresse du client (aucun proxy de
  confiance déclaré) : `LUEUR_TRUSTED_PROXY_HOPS = 1` est exact et non falsifiable par le
  client. Corps de requête limité à 30 Mo (photo chiffrée de 25 Mio au plus).
- Les routes internes ne sont pas publiées (Caddy répond 404 sur `/api/internal/*`) : deux
  minuteries systemd les appellent sur la boucle locale, toutes les 10 minutes (notifications) et
  toutes les heures (maintenance). Le secret est lu par `curl` dans un fichier root en mode 600 :
  il n'apparaît ni dans la ligne de commande ni dans les journaux.
- Configuration : `/opt/lueur/runtime.conf` (root, mode 600), jamais versionnée. Les deux secrets
  du site (`LUEUR_SERVER_SECRET`, secret des routes internes) sont générés **sur le serveur** au
  premier déploiement ; les clés Supabase et le mot de passe SMTP y sont saisis par Thibaut.
- Emails du serveur par Scaleway TEM sur les ports 2465 ou 2587 : les ports SMTP habituels
  sortants (25, 465, 587) sont bloqués sur l'instance.

### D3. Supabase Cloud, mis en place par Thibaut

- Projet existant : migrations par `supabase db push`, Edge Function par
  `supabase functions deploy`, réglages d'authentification par `supabase config push`, puis les
  corrections propres à la production dans la console (adresse du site, adresses de retour, SMTP,
  limite d'emails). Pas à pas et liste de contrôle :
  [docs/deploiement/alpha.md](../deploiement/alpha.md).

## Alternatives écartées

- **Scaleway Serverless Containers et Terraform** (cible des specs, premier jet de cette
  décision) : coût en plus (registre, instance toujours prête) que l'alpha n'a pas à payer. Ce
  sera l'hébergement de la bêta.
- **Une nouvelle instance DEV1-S** : inutile, l'instance existante a la place (4 Go, 3 Go
  libres).
- **Supabase auto-hébergé sur l'instance** : plusieurs services de plus sur une instance
  partagée ; un projet Supabase Cloud existe déjà.

## Conséquences

- Coût de l'alpha : celui de l'instance déjà payée, plus un nom de domaine (quelques euros par
  an) pour l'envoi des emails.
- L'instance est partagée : une compromission d'un autre projet de l'instance (root) exposerait
  la configuration du site, dont la clé `service_role`. Acceptable pour une alpha à deux
  personnes, pas pour la bêta.
- Sans domaine vérifié chez TEM, aucun email ne part : ni confirmation d'inscription (envoyée par
  Supabase), ni alertes. Le domaine est donc le prérequis du démarrage.
- Infrastructure de l'alpha hors Terraform (instance préexistante, non gérée par Terraform) ;
  la bêta reviendra à Terraform.
- Sans supervision (8c), sans ZAP ni test de charge (8d), sans textes juridiques : à lever avant
  la bêta.

## Mise à jour du 2026-12-01 : domaine lueur.photo

- Domaine `lueur.photo` acheté chez Scaleway (Domains, un an), zone DNS chez Scaleway : `A` vers
  l'instance, `CAA` limité à Let's Encrypt, enregistrements SPF, DKIM, MX et DMARC posés par
  Scaleway TEM (offre Essential, 300 emails par mois inclus, sans engagement).
- Le site est servi sur `https://lueur.photo` ; l'adresse sslip.io renvoie vers lui.
- Emails : application IAM dédiée `lueur-alpha-smtp`, avec la seule permission
  `TransactionalEmailEmailSmtpCreate` sur le projet ; sa clé n'est écrite que dans
  `/opt/lueur/runtime.conf`, transmise par l'entrée standard de SSH, jamais affichée.
