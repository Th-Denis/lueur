# 0044. Tests de charge k6 de la copie de la CI (étape 8d-2)

- Statut : accepté (plan validé par Thibaut le 2026-12-08, y compris le nouveau workflow de CI)
- Date : 2026-12-09

## Contexte

Le plan de développement des specs (étape 8, « Durcissement ») demande des tests de charge, sans
volume ni objectif chiffré. Le moment critique de Lueur est connu : le matin d'un jour de
calendrier de l'Avent, tous les destinataires ouvrent la case du jour à peu près en même temps. Ce
pic passe par les pages des calendriers reçus, puis par la route de révélation (session, limite par
IP, Edge Function `reveal-item`, URL signée de 60 s, relais du fichier chiffré) et par le gel
définitif posé à la première livraison.

Comme pour ZAP (ADR 0043), il n'existe pas de préproduction : l'alpha tourne en production sur une
instance Scaleway partagée avec d'autres projets, contre Supabase Cloud (quotas du plan). Charger
lueur.photo perturberait les autres projets et consommerait ces quotas.

## Décision

### D1. Cible : la copie de la CI, jamais la production

Le workflow `.github/workflows/load.yml` démarre la même copie que les tests e2e (build de
production de Next.js, pile Supabase locale) et la charge depuis la même machine. Aucune charge ne
vise lueur.photo.

Conséquence assumée : les durées mesurées dépendent de la machine de GitHub (application, base,
Edge Function et k6 s'y partagent deux processeurs). Elles servent à **comparer les passes entre
elles** (une régression se voit), pas à prédire la production.

### D2. Outil : k6, image Docker officielle épinglée par empreinte

`grafana/k6` 2.4.0 (publiée le 2026-11-12, plus de 7 jours comme `minimumReleaseAge`), épinglée par
l'empreinte de son index multi-plateforme dans `apps/web/e2e/load/load-test.load.ts` (règle 9).
Aucune dépendance npm ajoutée : le scénario est en TypeScript, vérifié par `tsc` grâce à des
déclarations locales des quelques fonctions de k6 utilisées (`apps/web/load/k6-env.d.ts`, sans
`@types/k6`), et exécuté par k6, qui retire les types. Télémétrie de k6 coupée
(`K6_NO_USAGE_REPORT`).

Dependabot ne suit pas cette empreinte : elle est révisée à la main avec celle de ZAP, à chaque
revue de sécurité (8d-3, puis avant chaque bascule majeure).

### D3. Données : un destinataire réel, les autres recopiés en base

Un harnais Playwright (`apps/web/e2e/load/load-test.load.ts`, configuration
`playwright.load.config.ts`, hors de la suite e2e grâce au suffixe `.load.ts`) :

1. crée par le **vrai parcours** une expéditrice et un destinataire modèle (inscription, clés,
   appareil vérifié, contact, ajout au calendrier) et, dans chacun des 4 calendriers, envoie deux photos : 2020 (ouverte pour tout
   fuseau) et 2099 (fermée pour tout fuseau), comme les e2e de la révélation ;
2. fabrique les 99 autres destinataires (`load-data.ts`), répartis à tour de rôle sur 4 calendriers : pour chacun, un vrai compte Supabase Auth
   (API d'administration de la pile locale) et une vraie session par mot de passe, dont le cookie
   est produit par `@supabase/ssr`, le client du site ; puis une copie, en base, des lignes du
   modèle (profil, appareil vérifié lié à cette session, jeu de clés aux clés publiques aléatoires,
   contact dans les deux sens, place de destinataire, clés enveloppées des items) ;
3. vérifie, avant la charge, que **chaque** destinataire obtient l'aperçu de la case ouverte.

Pourquoi recopier : un compte réel coûte une dérivation Argon2id et une dizaine d'écrans (environ
30 s) ; la charge porte sur la révélation, pas sur l'inscription, déjà couverte par les e2e. Le
serveur ne déchiffre rien : une copie de la clé enveloppée du modèle suffit pour que la révélation
se comporte exactement comme pour lui.

La copie suspend les triggers applicatifs des six tables copiées (`ALTER TABLE … DISABLE TRIGGER
USER`) le temps de sa seule transaction, qui les réactive avant de valider : ces triggers imposent
des preuves (défi signé de l'appareil, invitation acceptée) qu'une copie n'a pas à rejouer. Les clés
étrangères et les contraintes CHECK, NOT NULL et UNIQUE restent vérifiées (`postgres` possède ces
tables mais n'est pas superutilisateur dans Supabase, ce qui écarte `session_replication_role`, qui
suspendrait aussi les clés étrangères). L'étape 3 prouve que chaque copie passe les vrais contrôles
d'accès (`can_access_item`, appareil actif et vérifié). La clé `service_role` utilisée est celle de
**développement** de la pile locale
(`supabase status`), jamais une clé réelle.

Les cookies ne passent à k6 que par `apps/web/load/run/data.json`, monté dans le conteneur et
effacé après la passe, jamais par la ligne de commande ni les journaux.

### D4. Scénarios et volumes

- **Matin de l'Avent** (`advent_morning`) : **100 destinataires** simultanés, environ cinq fois ce
  qu'une bêta entre amis devrait connaître. Ils se répartissent sur **4 calendriers** de la même expéditrice
  (25 environ chacun) : un calendrier compte au plus 30 destinataires (`CALENDAR_MAX_RECIPIENTS`),
  limite que la copie respecte bien qu'elle suspende le trigger qui l'impose. Chacun, trois fois de suite (pause de 1 à 3 s) : liste
  des calendriers reçus, calendrier, aperçu puis photo de la case ouverte, et tentative sur la case
  de demain. Une adresse simulée par destinataire (`X-Forwarded-For`, plage de documentation
  RFC 5737) : les limites par IP s'appliquent comme pour de vraies personnes.
- **Rafale de connexions** (`sign_in_burst`), en même temps : 10 connexions refusées par seconde
  pendant 30 s (compte inexistant, action serveur capturée puis rejouée), chacune depuis une
  adresse différente.
- **Expéditrice pendant le pic** : deux photos envoyées par l'interface, dans le premier
  calendrier, pendant que k6 tourne ; chacune est enveloppée pour les destinataires de ce
  calendrier (26 avec le destinataire modèle). Délai de 120 s par envoi, au-delà il est jugé en
  échec.

### D5. Critères

Bloquants (le workflow échoue) :

- une seule réponse 5xx ;
- une vérification manquée (statut inattendu, y compris une redirection vers la connexion) ;
- la case de demain livrée (statut autre que 404) ou gelée (`first_delivered_at` renseigné) ;
- plus d'un événement `item_first_delivered` pour la case ouverte d'un calendrier, malgré les accès simultanés ;
- un envoi de l'expéditrice qui n'aboutit pas.

Relevés sans bloquer : médiane, p95, p99 et maximum de chaque étape, nombre de requêtes et durée
des envois, dans `apps/web/load/report/report.md` (artefact `load-report`, 30 jours). Un seuil de
durée bloquant pourra être posé une fois quelques passes comparées.

### D6. Déclenchement

Workflow séparé, **non requis** pour fusionner : à la demande (`workflow_dispatch`), chaque lundi
(comparaison des passes) et sur les PR qui touchent les tests de charge eux-mêmes. Une passe dure
une vingtaine de minutes et ses durées dépendent de la machine : la rendre obligatoire sur chaque
PR ralentirait tout sans signal fiable.

## Alternatives écartées

- **Charger lueur.photo** : production partagée avec d'autres projets, quotas de Supabase Cloud,
  données parasites.
- **Instance Scaleway temporaire, copie de la production** : mesures plus réalistes, mais coût,
  configuration en double et clés réelles à manipuler ; à reconsidérer avec l'infrastructure
  Terraform de la bêta.
- **Créer les 100 destinataires par le vrai parcours** : environ 50 minutes de préparation par
  passe, sans rien apprendre de plus sur la révélation.
- **Artillery, Locust, Gatling** : paquet npm ou environnement Python/JVM à ajouter ; k6 tient en
  une image Docker épinglée, comme ZAP.
- **Seuils de durée bloquants dès maintenant** : sans référence, ils seraient arbitraires et
  dépendraient de la machine de GitHub.

## Conséquences

- Couvert : pages des calendriers reçus, route de révélation complète (session, limite par IP, Edge
  Function, URL signée, relais), refus avant la date sous charge, gel à la première livraison sous
  accès simultanés, action de connexion et ses limites en rafale, envoi de photos pendant le pic.
- **Non couvert** : les fichiers de taille réelle (les photos de test font quelques dizaines de
  Kio ; le relais de 3 à 25 Mio sera mesuré en 8d-3 ou avec l'infrastructure de la bêta), les
  vidéos, les réactions et les vues des cases (actions serveur), les notifications du jour
  (couvertes par leurs tests propres), et les limites propres à Supabase Cloud (quotas du plan,
  pooler), estimées à part dans `docs/securite/capacite.md`.
- Le rapport ne contient que des durées et des compteurs, aucune donnée ni cookie.
