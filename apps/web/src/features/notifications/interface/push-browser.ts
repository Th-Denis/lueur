/**
 * Abonnement web push de CET appareil (étape 7b-2, ADR 0021, D4), dans le
 * navigateur.
 *
 * Rien n'est demandé sans un clic : la permission des notifications, le
 * service worker (`/sw.js`, notre origine) et l'abonnement auprès du service
 * de push du navigateur, avec la clé publique VAPID du serveur. Seule
 * l'adresse de l'abonnement (`endpoint`) est remise au serveur ; les clés
 * `p256dh` et `auth` restent dans le navigateur (aucun contenu n'est jamais
 * envoyé, D2). Depuis l'ADR 0029, le service worker est déjà enregistré au
 * chargement de chaque page, sans permission : l'appel d'enregistrement fait
 * ici le retrouve ; la permission et l'abonnement restent soumis au clic.
 *
 * Aucune fonction ici ne lève : chaque échec du navigateur devient une issue
 * fermée, que le formulaire traduit en message.
 */
import { base64UrlToBytes } from '@lueur/core';

/**
 * Chemin du service worker. Portée `/` (toute l'origine) : la page des
 * réglages et les calendriers reçus (`/recus`), que le clic sur la
 * notification ouvre depuis l'ADR 0030, en font partie.
 */
const SERVICE_WORKER_PATH = '/sw.js';

/** Issue d'une demande d'abonnement. */
export type PushSubscribeResult =
  | { readonly status: 'subscribed'; readonly endpoint: string }
  /** L'utilisateur a refusé, ou a bloqué les notifications pour le site. */
  | { readonly status: 'denied' }
  /** Navigateur sans web push, ou échec de l'abonnement. */
  | { readonly status: 'unsupported' | 'failed' };

/**
 * Dit si le navigateur sait recevoir des notifications web push.
 *
 * Pourquoi vérifier `window` : appelée hors navigateur (rendu serveur,
 * tests), elle répond `false` au lieu de lever. Sur iOS, Safari n'expose la
 * Push API qu'à un site ajouté à l'écran d'accueil : ailleurs, le bloc
 * affiche « ne permet pas ».
 *
 * @returns `true` si service worker, Push API et notifications existent.
 * @example
 * ```ts
 * if (!isPushSupported()) showUnsupportedMessage();
 * ```
 */
export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/**
 * Lit l'abonnement actuel de cet appareil, sans rien demander : ni
 * permission, ni enregistrement de service worker (`getRegistration` ne
 * fait que lire).
 *
 * @returns L'adresse, ou `null` s'il n'y en a pas ou si la lecture échoue.
 * @example
 * ```ts
 * const endpoint = await currentPushEndpoint();
 * ```
 */
export async function currentPushEndpoint(): Promise<string | null> {
  if (!isPushSupported()) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    return subscription?.endpoint ?? null;
  } catch {
    return null;
  }
}

/**
 * Abonne cet appareil, après la permission de l'utilisateur. À n'appeler
 * que sur un clic (« Activer sur cet appareil ») : les navigateurs refusent
 * ou masquent une demande de permission sans geste de l'utilisateur, et
 * Lueur ne demande rien sans lui (ADR 0021, D4).
 *
 * Ordre voulu : permission d'abord, abonnement ensuite. Le service worker
 * est déjà enregistré sur toutes les pages (ADR 0029) ; l'appel à
 * `register` ci-dessous le retrouve simplement. Un refus ne crée aucun
 * abonnement.
 *
 * @param vapidPublicKey - Clé publique VAPID du serveur (base64url).
 * @returns L'adresse de l'abonnement, ou un refus.
 * @example
 * ```ts
 * const result = await subscribeThisDevice(vapidPublicKey);
 * if (result.status === 'subscribed') await registerPushSubscriptionAction({ endpoint: result.endpoint });
 * ```
 */
export async function subscribeThisDevice(vapidPublicKey: string): Promise<PushSubscribeResult> {
  if (!isPushSupported()) {
    return { status: 'unsupported' };
  }
  // Décodage strict (`@lueur/core`) : une clé mal formée échoue ici, avant
  // toute demande de permission.
  const applicationServerKey = base64UrlToBytes(vapidPublicKey);
  if (applicationServerKey === null) {
    return { status: 'failed' };
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { status: 'denied' };
    }
    const registration = await navigator.serviceWorker.register(SERVICE_WORKER_PATH, {
      scope: '/',
    });
    // Attend un service worker actif : `subscribe` échoue sans lui.
    await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      // Exigé par les navigateurs : chaque push affiche une notification.
      userVisibleOnly: true,
      // Conversion de type seule : les types DOM exigent un tampon
      // `ArrayBuffer`, que `base64UrlToBytes` produit sans le déclarer.
      applicationServerKey: applicationServerKey as Uint8Array<ArrayBuffer>,
    });
    return { status: 'subscribed', endpoint: subscription.endpoint };
  } catch {
    return { status: 'failed' };
  }
}

/**
 * Désabonne cet appareil auprès du service de push. Le service worker reste
 * enregistré : sans abonnement, il ne reçoit plus rien et ne fait rien.
 *
 * @returns L'adresse de l'abonnement retiré, ou `null` s'il n'y en avait pas
 *   ou si le navigateur a échoué.
 * @example
 * ```ts
 * await unsubscribeThisDevice();
 * ```
 */
export async function unsubscribeThisDevice(): Promise<string | null> {
  if (!isPushSupported()) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription === undefined || subscription === null) {
      return null;
    }
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    return endpoint;
  } catch {
    return null;
  }
}
