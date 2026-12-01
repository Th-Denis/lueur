# 0029. Service worker : installation en un geste et page hors ligne

- Statut : accepté (demande de Thibaut du 2026-12-01 ; détails décidés par Claude). Complète
  l'ADR 0021 (service worker des notifications) et modifie l'ADR 0028, D6 (« aucun service
  worker ajouté »).
- Date : 2026-12-01

## Contexte

Thibaut veut, dans les réglages, un raccourci qui propose directement d'ajouter Lueur à l'écran
d'accueil, sans que l'utilisateur cherche la manipulation dans son navigateur. Il demande aussi
une page soignée quand l'application est ouverte sans connexion, sans mise en cache.

Contraintes des navigateurs (vérifiées le 2026-12-01, web.dev « install criteria » et blog Chrome
« update install criteria ») :

- Chrome et Edge (Android, PC) ne déclenchent l'événement `beforeinstallprompt`, seul moyen pour
  un site d'ouvrir la fenêtre d'installation, que si un service worker de la page a un écouteur
  `fetch` **non vide** (Chrome 112+ ignore un écouteur vide), avec un manifeste complet et un
  minimum d'interaction (un toucher, 30 secondes sur le site).
- Safari (iPhone, iPad) n'offre aucune installation déclenchée par un site : seul le geste
  Partager → « Sur l'écran d'accueil » existe.

Jusqu'ici, `/sw.js` (ADR 0021) n'était enregistré qu'à l'activation des notifications push et
n'avait aucun écouteur `fetch`.

## Décision

### D1. `/sw.js` enregistré pour tous, dès le chargement

Un composant client du layout racine enregistre `/sw.js` (portée `/`) sur toutes les pages. Aucune
permission n'est demandée : la notification reste soumise au clic « Activer » (ADR 0021, D4).

### D2. Écouteur `fetch` limité aux navigations, sans aucun cache

- Seules les requêtes `mode === 'navigate'` (chargement d'une page) sont interceptées ; toutes les
  autres (actions serveur, photos chiffrées, URL signées, scripts, API Supabase) ne sont pas
  touchées : le navigateur les envoie lui-même, comme sans service worker.
- Une navigation est transmise telle quelle au réseau (préchargement de navigation activé pour ne
  pas ajouter de latence). Rien n'est lu, modifié ni gardé : ni `caches`, ni IndexedDB, ni
  journal.
- Si le réseau est injoignable (la requête échoue, sans réponse), le service worker répond par une
  page hors ligne construite en mémoire.

### D3. Page hors ligne embarquée, sans donnée

- HTML fixe écrit dans `sw.js` : logo, « Pas de connexion », une phrase d'explication, un lien
  « Réessayer » qui recharge l'adresse. Aucune donnée du compte, aucun script.
- Réponse 503 avec ses propres en-têtes : CSP `default-src 'none'; style-src 'unsafe-inline';
img-src data:` et la suite (`base-uri`, `form-action`, `frame-ancestors` à `'none'`),
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
- Rien n'étant mis en cache, la page hors ligne n'est disponible qu'une fois le service worker
  installé (après une première visite en ligne).

### D4. Ligne « Installer l'application » dans les réglages

- L'événement `beforeinstallprompt` est capté dès le chargement (il ne se déclenche qu'une fois
  par page), puis la ligne de `/espace` l'utilise : un toucher ouvre la fenêtre d'installation du
  système.
- iPhone et iPad : la ligne affiche les deux étapes de Safari.
- Autres navigateurs sans l'événement : les étapes du menu du navigateur.
- Application déjà ouverte depuis l'écran d'accueil (`display-mode: standalone`) : la ligne est
  masquée.

## Alternatives écartées

- **Instructions seules, sans écouteur `fetch`** (option B proposée à Thibaut) : aucun risque
  ajouté, mais un geste de plus sur Android ; écartée par Thibaut.
- **Écouteur `fetch` vide** : ignoré par Chrome 112+, le bouton n'apparaîtrait jamais.
- **Page hors ligne mise en cache (`caches`)** : contraire à la demande « sans cache » ; la page
  embarquée dans le script suffit.
- **Intercepter toutes les requêtes** : inutile pour l'installation et la page hors ligne, et
  aurait fait passer photos chiffrées et URL signées par le service worker.

## Conséquences

- `/sw.js` contient désormais un appel `fetch` (navigations seulement) ; le test e2e qui
  l'interdisait vérifie maintenant l'absence de `caches`, d'`importScripts` et de toute adresse
  externe, et le comportement hors ligne.
- Les e2e bloquent les service workers par défaut (`serviceWorkers: 'block'`), pour que
  l'interception de requêtes de Playwright voie toutes les requêtes ; les tests des notifications
  et du hors ligne les autorisent explicitement.
- Un service worker reste actif sur chaque appareil qui a visité le site : toute modification de
  `sw.js` passe par la relecture de sécurité.
