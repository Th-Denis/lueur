/**
 * Service worker de Lueur (étape 7b-2, ADR 0021, D2) : affiche la
 * notification du jour de révélation.
 *
 * Le serveur envoie un push VIDE (règle 10) : le texte affiché est fixe et
 * embarqué ici. Aucun contenu ne transite par le service de push du
 * navigateur, et ce script ne lit jamais `event.data`. Un clic ouvre
 * « Mes calendriers » (une fenêtre déjà ouverte du site est réutilisée).
 *
 * Aucune mise en cache, aucune requête réseau, aucun écouteur `fetch`, aucune
 * ressource tierce : ce service worker ne sert qu'aux notifications et ne
 * voit passer aucune requête du site. Script de notre origine
 * (`worker-src 'self'` de la CSP), sans dépendance ni import.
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
const TARGET_PATH = '/calendriers';
/**
 * Étiquette commune : une nouvelle notification remplace la précédente au
 * lieu de s'empiler (au plus une par jour de toute façon).
 */
const NOTIFICATION_TAG = 'lueur-case-ouverte';

self.addEventListener('install', () => {
  // Pas de mise en cache : la nouvelle version s'active tout de suite.
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Prend le contrôle des pages déjà ouvertes, sans rechargement : un clic
  // sur une notification peut alors les réutiliser (`client.navigate` n'agit
  // que sur une page contrôlée par ce service worker).
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  // `event.data` n'est jamais lu : le serveur n'envoie rien, et un contenu
  // reçu malgré tout ne serait pas affiché. Une notification est affichée à
  // chaque push : les navigateurs l'exigent (`userVisibleOnly`) et
  // pénalisent un push silencieux.
  event.waitUntil(
    self.registration.showNotification(NOTIFICATION_TITLE, {
      body: NOTIFICATION_BODY,
      tag: NOTIFICATION_TAG,
      lang: 'fr',
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      // Adresse construite sur notre origine, jamais lue dans la
      // notification : un clic ne peut mener qu'à « Mes calendriers ».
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
