# 0039. Anti-automatisation des lectures authentifiées

- Statut : accepté (D1 et D2 décidées par Claude le 2026-12-06, à la demande de Thibaut de
  traiter ici le constat N2 de la relecture de sécurité de l'ADR 0038, PR 2 ; D3 tranchée par
  Thibaut le 2026-12-06 : pas de limite de débit pour l'alpha, obligatoire pour la bêta).
- Date : 2026-12-06

## Contexte

La relecture de sécurité de la PR 2 de l'ADR 0038 (constat N2, ASVS V11.1.4) a relevé que les
lectures authentifiées n'ont aucune borne côté serveur : la pastille de l'onglet « Reçus »
interroge `public.received_status()` toutes les 60 s, mais cette cadence n'est tenue que par le
navigateur. Un compte authentifié peut appeler la lecture en boucle, et le dépôt ne fixe aucun
`statement_timeout` : celui des rôles d'API vient de l'image Supabase (`anon` 3 s,
`authenticated` 8 s), ce qui n'est pas garanti par le dépôt pour l'auto-hébergement prévu sur
Scaleway (CLAUDE.md : « Aucune fonctionnalité propre au cloud Supabase »).

Les règles 13 (rate limiting sur auth, invitations, téléchargements) et les compteurs existants
couvrent toutes les écritures sensibles ; les lectures (pages, cases, état des calendriers reçus)
n'en ont pas, volontairement : un compteur en base coûterait une écriture par lecture.

## Décision

### D1. Surface : seules les routes du site atteignent la base

État des lieux vérifié :

- le navigateur n'appelle jamais Supabase : toutes les lectures passent par les pages et les
  actions serveur de Next.js, sous le JWT de l'utilisateur ;
- la clé d'API Supabase (`SUPABASE_ANON_KEY`) n'est jamais envoyée au navigateur (aucune
  variable `NEXT_PUBLIC_`), condition déjà posée par l'ADR 0010, et la passerelle d'API l'exige.
  Le JWT, lui, est dans un cookie `httpOnly` : illisible par le JavaScript de la page, mais
  l'utilisateur peut le lire dans les outils de développement. Le rempart est donc la clé
  d'API, qui n'est pas un secret fort (clé « anon ») : **D1 tombe dès qu'elle est exposée**,
  notamment avec le futur client mobile, qui devra l'embarquer (relecture de sécurité, N1). La
  limite de débit de D3 devra alors couvrir aussi la passerelle d'API, pas seulement le site ;
- le coût d'une lecture est borné par la base elle-même : plafonds de calendriers, d'items et
  d'envois par jour ; la plus lourde, `received_status`, prend environ 180 ms dans un pire cas
  qui suppose des semaines d'envois.

La surface d'automatisation est donc le site lui-même, derrière son proxy.

### D2. Délais d'exécution des rôles d'API fixés par migration

Migration `20261216090000_api_role_timeouts` : `statement_timeout` de 3 s pour `anon` et de 8 s
pour `authenticated`, c'est-à-dire **les valeurs par défaut de Supabase**, désormais écrites dans
le dépôt, testées (pgTAP 051) et donc identiques en auto-hébergement. Sans effet sur Supabase
Cloud aujourd'hui. Une requête qui s'emballe est annulée au lieu d'occuper une connexion.

### D3. Limite de débit au proxy : obligatoire pour la bêta, pas pour l'alpha

Une vraie limite de débit se place devant le site, là où toutes les requêtes passent. Décision
de Thibaut du 2026-12-06 :

- **alpha** (Caddy de l'instance partagée « dev ») : **aucune limite de débit**. Caddy n'en a pas
  de native ; il faudrait un module tiers (`caddy-ratelimit`), donc reconstruire et remplacer le
  binaire Caddy d'une instance partagée avec d'autres projets. Risque accepté : public restreint,
  le pire scénario est un déni de service venant d'un compte connu (traçable, révocable), sans
  effet sur la confidentialité ; chaque lecture reste bornée à 8 s par D2 ;
- **bêta** (Scaleway Serverless Containers, Terraform) : **condition de mise en ligne**, avec
  l'inscription ouverte. Limite par IP dans la passerelle devant le conteneur, environ 300
  requêtes par minute sur l'ensemble du site (une page en fait une poignée ; l'arrière-plan une
  par minute et par onglet), réponse 429 sans détail ; seuils à ajuster avec l'infrastructure.
  Si le client mobile embarque alors la clé anon (D1), la limite couvre aussi la passerelle
  d'API.

## Alternatives écartées

- **Compteur en base sur chaque lecture** (`consume_auth_attempt`) : une écriture par lecture,
  soit des milliers d'écritures par heure pour l'arrière-plan seul, pour un risque faible (un
  compte légitime qui se surcharge lui-même).
- **Limiteur en mémoire dans le proxy Next.js** : simple pour l'alpha, mais faux dès qu'il y a
  plusieurs instances (bêta) et risqué pour les envois de photos, qui passent par les mêmes
  routes ; mieux placé dans l'infrastructure.
- **Délais plus courts que ceux de Supabase** : aucune requête connue n'en a besoin et le risque
  de casser une lecture légitime lente (réseau, base froide) n'est pas nul.

## Conséquences

- Migration, retour arrière (valeurs de l'image Supabase) et test pgTAP 051 ; docs/DATA_MODEL.md.
- SECURITY.md : la limite connue N2 est ramenée à l'absence de limite de débit au proxy (D3).
- ARCHITECTURE.md (base de données, hébergement) et le constat N2 de l'ADR 0038 renvoient ici.
- Avant l'auto-hébergement : vérifier que ces réglages de rôle existent bien sur l'instance
  (le test 051 tourne en CI, pas en production).
