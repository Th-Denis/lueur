/**
 * Envoi d'une notification web push SANS contenu (étape 7b-2, ADR 0021).
 *
 * Requête `POST` vers l'adresse d'abonnement, corps vide (`Content-Length:
 * 0`), authentifiée par VAPID (`@lueur/crypto/server`, exception à la règle 2
 * validée par Thibaut). Le service worker du site affiche un texte fixe : le
 * service de push (Google, Mozilla, Apple, Microsoft) n'apprend rien d'autre
 * qu'« une notification Lueur pour cet appareil » (règle 10).
 *
 * SSRF fermée (ADR 0021, D3) : l'adresse, lue en base, est revérifiée ici
 * contre la liste fermée des services de push (`isAllowedPushEndpoint` de
 * `@lueur/core`, la même fonction qu'à l'enregistrement), au cas où une ligne
 * aurait été écrite autrement ou la liste réduite depuis ; redirections
 * refusées (un service ne peut pas renvoyer la requête vers un hôte
 * interne), délai borné. Seule exception : l'origine du faux service des
 * tests e2e (`LUEUR_PUSH_TEST_ORIGIN`, bouclage `http://127.0.0.1[:port]`
 * imposé par la configuration).
 *
 * Aucune adresse n'est journalisée ni renvoyée (règle 5) : une adresse
 * d'abonnement est un identifiant d'appareil, et un secret porteur (qui la
 * connaît peut y envoyer des notifications, avec la clé VAPID).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { isAllowedPushEndpoint } from '@lueur/core';
import type { VapidSigner } from '@lueur/crypto/server';

/**
 * Délai maximal d'un envoi. Pourquoi borné : les envois partent l'un après
 * l'autre dans un passage du planificateur limité à 4 minutes ; un service
 * lent ne doit pas bloquer les suivants.
 */
const PUSH_TIMEOUT_MS = 10_000;

/**
 * Durée de conservation par le service de push si l'appareil est hors
 * ligne : 24 h, la notification ne vaut que pour le jour même.
 */
const PUSH_TTL_SECONDS = 24 * 3600;

/** Issue d'un envoi. */
export type PushDelivery =
  /** Accepté par le service de push. */
  | 'delivered'
  /** Abonnement expiré ou retiré (404, 410) : à oublier. */
  | 'expired'
  /** Refus, panne, adresse refusée : rien à faire de plus (au plus une fois). */
  | 'failed';

/** Port : envoi d'une notification vide. */
export interface PushSender {
  /**
   * Envoie une notification vide à un abonnement ; ne lève jamais (une
   * panne donne `failed`, sans réessai : au plus une fois, ADR 0020, D2).
   *
   * @param endpoint - Adresse de l'abonnement, lue en base.
   * @returns L'issue.
   */
  send(endpoint: string): Promise<PushDelivery>;
}

/** Configuration de l'envoyeur. */
export interface PushSenderConfiguration {
  /** Émetteur VAPID (clé privée interne). */
  readonly vapid: VapidSigner;
  /** Origine du faux service des tests e2e, ou `undefined`. */
  readonly testOrigin: string | undefined;
  /** `fetch` (injecté pour les tests ; celui de Node sinon). */
  readonly fetch: typeof fetch;
  /** Heure du serveur en secondes (injectée pour les tests). */
  readonly nowSeconds: () => number;
}

/**
 * Crée l'envoyeur de notifications vides.
 *
 * @param configuration - VAPID, origine de test, `fetch`, horloge.
 * @returns Le port `PushSender`.
 * @example
 * ```ts
 * const sender = createPushSender({ vapid, testOrigin: undefined, fetch, nowSeconds });
 * ```
 */
export function createPushSender(configuration: PushSenderConfiguration): PushSender {
  return {
    async send(endpoint) {
      // Liste fermée revérifiée AVANT toute requête (SSRF) : une adresse
      // refusée n'est pas oubliée en base, elle échoue seulement.
      if (!isAllowedPushEndpoint(endpoint, configuration.testOrigin)) {
        return 'failed';
      }
      let response: Response;
      try {
        response = await configuration.fetch(endpoint, {
          method: 'POST',
          headers: {
            // Jeton VAPID signé pour l'origine de ce service (RFC 8292).
            Authorization: configuration.vapid.authorization(endpoint, configuration.nowSeconds()),
            // TTL exigé par RFC 8030, section 5.2.
            TTL: String(PUSH_TTL_SECONDS),
            // RFC 8030, section 5.3 : rien d'urgent, l'appareil peut grouper.
            Urgency: 'normal',
            // Aucun corps (règle 10) : rien à chiffrer (RFC 8291 évité), rien
            // qui puisse fuiter vers le service de push.
            'Content-Length': '0',
          },
          // Une redirection ferait sortir la requête de la liste fermée.
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        });
      } catch {
        // Panne réseau, délai dépassé, redirection, ou en-tête VAPID
        // impossible : même issue, sans détail (règle 5).
        return 'failed';
      }
      // Corps de la réponse jamais lu (il ne sert à rien) mais libéré, pour
      // rendre la connexion au lieu de la laisser pendre.
      try {
        await response.body?.cancel();
      } catch {
        // Corps déjà en erreur ou envoi abandonné : sans effet sur l'issue,
        // et `send` ne lève jamais (relecture 7b-2, N3).
      }
      if (response.status === 404 || response.status === 410) {
        return 'expired';
      }
      // 201 (créé) est la réponse normale ; tout 2xx vaut acceptation.
      return response.status >= 200 && response.status < 300 ? 'delivered' : 'failed';
    },
  };
}
