/**
 * Service worker de Lueur (étape 7b-2, ADR 0021, D2) : affiche la
 * notification du jour de révélation.
 *
 * Le serveur envoie un push VIDE (règle 10) : le texte affiché est fixe et
 * embarqué ici. Aucun contenu ne transite par le service de push du
 * navigateur, et ce script ne lit jamais `event.data`. Un clic ouvre
 * les calendriers reçus (une fenêtre déjà ouverte du site est réutilisée).
 *
 * Pastille (ADR 0030) : chaque push pose aussi une pastille SANS chiffre sur
 * l'icône de l'application installée (`setAppBadge()` sans argument), là où
 * le système la permet ; elle est retirée au clic sur la notification et à
 * l'ouverture des calendriers reçus. Sans chiffre : le nombre de cases
 * ouvertes serait déjà une information (règle 10).
 *
 * Depuis l'ADR 0029, il sert aussi à l'installation et au hors ligne : il est
 * enregistré sur toutes les pages, et un écouteur `fetch` transmet tels
 * quels les SEULS chargements de page (navigations) au réseau. Si le réseau
 * est injoignable, il répond par une page « Pas de connexion » écrite
 * ci-dessous, en mémoire. Chrome exige un tel écouteur, non vide, pour
 * proposer l'installation en un geste.
 *
 * Aucune mise en cache (ni `caches`, ni IndexedDB), aucune autre requête
 * interceptée (actions serveur, photos chiffrées, URL signées passent sans
 * lui), aucune ressource tierce. Script de notre origine (`worker-src 'self'`
 * de la CSP), sans dépendance ni import.
 *
 * Fichier statique de `public/`, en JavaScript simple : un service worker
 * doit répondre à une adresse fixe de l'origine (`/sw.js`, portée `/`). Il
 * est donc livré tel quel, hors du build de Next.js et sans vérification
 * des types : le garder minimal.
 */
'use strict';

/** Titre de la notification (aucune donnée variable). */
const NOTIFICATION_TITLE = 'Lueur';
/**
 * Texte fixe, le même pour tous et chaque jour (règle 10) : ni titre de
 * calendrier, ni expéditeur, ni nombre de cases.
 */
const NOTIFICATION_BODY = 'Une case de l’un de vos calendriers s’est ouverte aujourd’hui.';
/** Page ouverte au clic. */
const TARGET_PATH = '/recus';
/**
 * Étiquette commune : une nouvelle notification remplace la précédente au
 * lieu de s'empiler (au plus une par jour de toute façon).
 */
const NOTIFICATION_TAG = 'lueur-case-ouverte';

/**
 * Page hors ligne (ADR 0029, D3) : HTML fixe, sans donnée du compte ni
 * script ; le lien « Réessayer » recharge l'adresse demandée. Polices du
 * système : celles du site ne sont pas disponibles sans réseau.
 */
const OFFLINE_HTML = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#F6EFE3">
<title>Pas de connexion · Lueur</title>
<style>
  html { color-scheme: light; }
  body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
    background: #F6EFE3; color: #3B2A1E; font-family: system-ui, sans-serif; line-height: 1.6; }
  main { max-width: 22rem; padding: 2rem 1.5rem; text-align: center; }
  h1 { margin: 1.25rem 0 0.5rem; color: #9E2A2B; font-family: Georgia, serif; font-size: 1.8rem; }
  p { margin: 0 0 1.5rem; }
  a { display: inline-block; padding: 0.8rem 1.6rem; border-radius: 0.5rem; background: #9E2A2B;
    color: #FBF7F0; font-weight: 700; text-decoration: none; }
  a:focus-visible { outline: 3px solid #2F5D50; outline-offset: 2px; }
</style>
</head>
<body>
<main>
<svg width="88" height="88" viewBox="0 0 96 96" aria-hidden="true"><rect width="96" height="96" rx="22" fill="#9E2A2B"/><rect x="28" y="20" width="40" height="56" rx="4" fill="#F6EFE3"/><path d="M28 20 L50 26 L50 82 L28 76 Z" fill="#7E2021" stroke="#C9A27E" stroke-width="2" stroke-linejoin="round"/><circle cx="45" cy="52" r="2.2" fill="#C9A27E"/></svg>
<h1>Pas de connexion</h1>
<p>Lueur a besoin d’internet pour ouvrir vos photos : elles restent chiffrées jusqu’à leur ouverture. Vérifiez votre connexion, puis réessayez.</p>
<a href="">Réessayer</a>
</main>
</body>
</html>`;

/**
 * En-têtes de la page hors ligne : elle ne passe pas par le serveur, elle
 * porte donc sa propre CSP (aucun script, styles de la page seulement) et
 * n'est jamais gardée par le navigateur.
 */
const OFFLINE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/**
 * Réponse « Pas de connexion », construite à chaque fois (rien en cache).
 *
 * @returns {Response} Page hors ligne, statut 503.
 */
function offlineResponse() {
  return new Response(OFFLINE_HTML, { status: 503, headers: OFFLINE_HEADERS });
}

/**
 * Pose la pastille sans chiffre sur l'icône de l'application installée.
 * Sans effet là où l'API n'existe pas (Android affiche déjà un point tant
 * que la notification n'est pas lue) ; un échec est ignoré.
 *
 * @returns {Promise<void>}
 */
async function setBadge() {
  try {
    if ('setAppBadge' in self.navigator) {
      await self.navigator.setAppBadge();
    }
  } catch {
    // Pastille facultative.
  }
}

/**
 * Retire la pastille de l'icône (même prudence que `setBadge`).
 *
 * @returns {Promise<void>}
 */
async function clearBadge() {
  try {
    if ('clearAppBadge' in self.navigator) {
      await self.navigator.clearAppBadge();
    }
  } catch {
    // Pastille facultative.
  }
}

self.addEventListener('install', () => {
  // Pas de mise en cache : la nouvelle version s'active tout de suite.
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Prend le contrôle des pages déjà ouvertes, sans rechargement : un clic
  // sur une notification peut alors les réutiliser (`client.navigate` n'agit
  // que sur une page contrôlée par ce service worker). Le préchargement des
  // navigations évite d'attendre le démarrage du service worker avant
  // d'interroger le réseau (ADR 0029, D2).
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable();
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  // Navigations seulement (ADR 0029, D2) : toute autre requête n'est pas
  // interceptée et part du navigateur comme sans service worker.
  if (event.request.mode !== 'navigate') {
    return;
  }
  event.respondWith(
    (async () => {
      try {
        // Transmise telle quelle (méthode, corps, cookies de notre origine,
        // redirections) ; la réponse est rendue sans être lue ni gardée.
        const preloaded = await event.preloadResponse;
        return preloaded ?? (await fetch(event.request));
      } catch {
        // Échec réseau (pas de réponse du tout) : page hors ligne. Une
        // erreur du serveur (500, 502…) est une réponse, rendue telle quelle.
        return offlineResponse();
      }
    })(),
  );
});

self.addEventListener('push', (event) => {
  // `event.data` n'est jamais lu : le serveur n'envoie rien, et un contenu
  // reçu malgré tout ne serait pas affiché. Une notification est affichée à
  // chaque push : les navigateurs l'exigent (`userVisibleOnly`) et
  // pénalisent un push silencieux.
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(NOTIFICATION_TITLE, {
        body: NOTIFICATION_BODY,
        tag: NOTIFICATION_TAG,
        lang: 'fr',
      }),
      setBadge(),
    ]),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      // Dans waitUntil : le navigateur garde le service worker actif le
      // temps de retirer la pastille.
      await clearBadge();
      // Adresse construite sur notre origine, jamais lue dans la
      // notification : un clic ne peut mener qu'aux calendriers reçus.
      const target = new URL(TARGET_PATH, self.location.origin).href;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        // Une fenêtre du site déjà ouverte : elle est réutilisée plutôt que
        // d'en ouvrir une de plus. `'focus' in client` : seul un
        // `WindowClient` sait prendre le focus et naviguer.
        if (new URL(client.url).origin === self.location.origin && 'focus' in client) {
          try {
            await client.navigate(target);
            return await client.focus();
          } catch {
            // Fenêtre non contrôlée par ce service worker : `navigate`
            // rejette ; une nouvelle fenêtre est ouverte à la place.
            break;
          }
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});
