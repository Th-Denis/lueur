# 0043. Scan dynamique OWASP ZAP en CI (étape 8d-1)

- Statut : accepté (plan de l'étape 8d validé par Thibaut le 2026-12-08, y compris la modification
  de la CI)
- Date : 2026-12-08

## Contexte

Les specs (section 7 bis, « Vérifications automatiques en CI ») demandent un « scan dynamique OWASP
ZAP sur l'environnement de préproduction ». Il n'existe pas de préproduction : l'alpha tourne
directement en production (ADR 0025), sur une instance Scaleway partagée avec d'autres projets, et
contre Supabase Cloud. Un scan actif y enverrait des milliers de requêtes d'attaque, créerait des
données parasites et pourrait perturber les autres projets de l'instance.

La CI démarre déjà, pour les tests e2e, une copie complète de l'application : build de production de
Next.js et pile Supabase locale (Auth, API, stockage, Edge Function de révélation, Mailpit). C'est,
de fait, une préproduction jetable.

## Décision

### D1. Cible : la copie de la CI, jamais la production

Un job `zap` de la CI (`.github/workflows/ci.yml`) démarre la même pile que les e2e et lance ZAP
contre `http://127.0.0.1:3100`. Aucun scan actif ne vise lueur.photo. Un scan **passif** de
lueur.photo (lecture des réponses, aucune attaque) peut être fait à la main, avec l'accord de
Thibaut, pour vérifier les en-têtes servis derrière Caddy.

### D2. Outil : image Docker officielle de ZAP, épinglée par empreinte

`ghcr.io/zaproxy/zaproxy` (canal `stable`), épinglée par l'empreinte de son index multi-plateforme
(règle 9). Image construite le 2026-11-29 : plus de 7 jours, comme les paquets npm
(`minimumReleaseAge`). Aucune dépendance npm ajoutée ; l'image est lancée par `docker run`, avec
`-silent` (aucune requête non sollicitée : ni recherche de mises à jour ni nouvelles du projet).

Dependabot ne suit pas cette empreinte (elle est dans un fichier TypeScript, pas dans un
Dockerfile ni un workflow) : elle est **révisée à la main** à chaque étape de revue de sécurité
(8d-3, puis avant chaque bascule majeure), en reprenant la dernière image `stable` âgée d'au moins
7 jours.

### D3. Plan d'automatisation versionné, session de test réelle

Le plan (`apps/web/zap/plan.yaml`, Automation Framework de ZAP) est relu comme du code :

- un test Playwright dédié (`apps/web/e2e/zap/zap-scan.zap.ts`, configuration
  `playwright.zap.config.ts`, hors de la suite e2e ordinaire grâce au suffixe `.zap.ts`) crée un compte de test complet
  (inscription, pseudo, clés : appareil vérifié), lit ses cookies de session puis lance ZAP ;
- le cookie de session n'est ajouté (règle `replacer`) qu'aux pages connectées et aux routes de
  médias : les pages publiques (connexion, inscription, mot de passe oublié) sont scannées sans
  session, comme un visiteur ;
- ZAP ne remplace pas les variables d'environnement dans les règles du job `replacer` (premier
  passage en CI : la session n'était jamais envoyée). Le plan versionné porte donc deux marqueurs,
  `__LUEUR_ZAP_ORIGIN__` et `__LUEUR_ZAP_COOKIE__`, que le test remplace avant le scan ; le plan
  complété est écrit dans `apps/web/zap/run/` (ignoré par git, jamais publié comme artefact,
  effacé après le scan). Le test échoue si un marqueur manque ou reste, sans jamais afficher le
  cookie dans le journal public de la CI ;
- les pages connectées connues sont demandées d'abord (job `requestor`) avec un code **200
  exigé** : une session absente ou expirée (redirection vers `/connexion`) fait échouer le plan au
  lieu de laisser passer un scan « vert » des seules pages publiques ;
- **exploration** : spider classique, à partir d'une liste de pages connues, **sans soumettre de
  formulaire** (`postForm: false`). Pourquoi : les formulaires de Next.js déclenchent des actions
  serveur même sans JavaScript (déconnexion de tous les appareils, suppression d'un calendrier…) ;
  la session de test tomberait en cours de scan et l'exploration perdrait la partie connectée ;
- **scan passif** sur tout ce qui a été exploré, puis **scan actif** (stratégie par défaut, seuil
  moyen) limité à 12 minutes ;
- exclusions : fichiers statiques de Next.js (`/_next/static`, `/_next/image`), sans paramètre ni
  logique serveur.

Durée des jetons : la pile locale émet des jetons d'accès de 15 minutes, avec rotation des jetons de
rafraîchissement. ZAP rejoue toujours le même cookie : au premier renouvellement, la réutilisation de
l'ancien jeton révoquerait la session, et la fin du scan se ferait sans session. Le job `zap` porte
donc `jwt_expiry` à 3 600 secondes **dans sa seule copie** de `supabase/config.jsonc`, avant
`supabase start` (aucun effet sur le dépôt ni sur la production). Le test vérifie à la fin que la
session était encore valide.

### D4. Critère bloquant

Le job échoue s'il reste une alerte de risque **élevé ou moyen**. Les alertes faibles sont dans le
rapport (artefact de la CI, 14 jours) sans bloquer. Les alertes **informatives sont exclues du
rapport** : le dépôt est public, l'artefact téléchargeable par tous, et ces alertes ne recensent que
des détails internes (URLs, en-têtes) sans effet sur le critère. Une alerte jugée fausse
ou acceptée est rétrogradée dans le plan (job `alertFilter`), **une par une, avec sa justification en
commentaire** et, si besoin, une ligne dans SECURITY.md ; jamais par une exclusion large.

Première alerte déclassée : 10202 « Absence of Anti-CSRF Tokens » sur les formulaires des actions
serveur (balise exacte `action="" encType="multipart/form-data" method="POST"`). La protection
réelle est le contrôle de l'en-tête `Origin` par Next.js et les cookies `SameSite=Lax` ;
`e2e/server-actions-csrf.spec.ts` la prouve sur les deux chemins d'envoi (avec JavaScript en
`fetch`, sans JavaScript en formulaire natif) : un rejeu depuis une autre origine ou avec
`Origin: null` est refusé, le même rejeu depuis la bonne origine est accepté. Le filtre ne regarde que
la balise : un formulaire POST écrit à la main avec la même balise serait aussi déclassé, d'où la
règle de faire passer toute mutation par une action serveur.

## Alternatives écartées

- **Scan actif de lueur.photo** : risques sur la production partagée, données parasites, quotas de
  Supabase Cloud.
- **Action GitHub `zaproxy/action-full-scan`** : elle télécharge l'image par son étiquette (non
  épinglée) et n'accepte pas facilement une session authentifiée ; le plan d'automatisation fait la
  même chose, versionné et relu.
- **Authentification gérée par ZAP (navigateur intégré)** : l'inscription de Lueur crée des clés
  dans le navigateur (libsodium) et passe par un email de confirmation ; Playwright sait déjà le
  faire (`e2e/support/auth-flows.ts`).

## Conséquences

- La CI gagne un job d'environ 20 minutes (plafond du job : 45 minutes ; plafond du test :
  30 minutes), en parallèle des autres. Il est bloquant (règle 8).
- Couvert : en-têtes de sécurité, cookies, injections et réflexions sur les paramètres des pages et
  des routes GET, divulgation d'informations, redirections, pages d'erreur.
- **Non couvert par ZAP** : les actions serveur de Next.js (requêtes POST avec l'en-tête
  `Next-Action`) et les appels directs à Supabase (PostgREST, Auth, Edge Function). Ils restent
  couverts par les tests d'autorisation (e2e et pgTAP : sans session, autre compte, avant et après
  `reveal_local`) et le seront par la revue de sécurité globale (8d-3).
- **Angle mort assumé** : le compte de test n'a ni calendrier ni photo ; les routes dynamiques
  (`/calendriers/[id]`, pages d'un calendrier reçu) et les routes de médias (`/api/item-media`,
  `/api/item-reveal`) ne sont donc pas atteintes avec des identifiants réels. Elles restent couvertes
  par les tests d'autorisation ; un jeu de données de scan (calendrier, case révélée et non
  révélée) est à ajouter en 8d-3.
- Le rapport ne contient que des données de test (compte jetable, pile locale).
