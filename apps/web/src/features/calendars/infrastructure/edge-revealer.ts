/**
 * Adaptateur de l'Edge Function de révélation (étape 6, ADR 0018, D4).
 *
 * - `requestSignedPath` : appelle `POST {SUPABASE_URL}/functions/v1/reveal-item`
 *   avec le jeton de la session (lu dans les cookies côté serveur, jamais
 *   remis au navigateur) et le secret du serveur du site dans l'en-tête
 *   `X-Lueur-Reveal-Secret` (ADR 0052, D1 : la fonction refuse tout autre
 *   appelant, pour qu'aucun chemin signé ne sorte jamais du serveur) ;
 * - `download` : télécharge le fichier par le chemin signé reçu, PRÉFIXÉ par
 *   l'adresse de Supabase de la configuration : un hôte venu d'ailleurs n'est
 *   jamais suivi (pas de SSRF). Le chemin est revérifié (préfixe du bucket
 *   `item-media`, jeton présent) ; les redirections sont refusées ; la taille
 *   annoncée est bornée, et le flux est coupé s'il la dépasse.
 *
 * L'URL signée et le secret de l'appelant ne sont ni journalisés ni renvoyés
 * (règles 5 et 11) ; seuls des codes techniques anonymes sont signalés.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { DeliveredEnvelope, ItemRevealer, RevealGrant } from '../application/item-reveal';

/**
 * Préfixe obligatoire d'un chemin signé (bucket privé des fichiers chiffrés).
 * Même valeur que `SIGNED_PATH_PREFIX` de `@lueur/edge-functions` : le web
 * n'importe pas ce paquet (code servi par Deno), d'où la copie.
 */
const SIGNED_PATH_PREFIX = '/storage/v1/object/sign/item-media/';

/**
 * Forme d'un chemin signé : préfixe, segments sûrs et jeton. Pourquoi aussi
 * strict : le chemin vient d'un autre service ; un segment `..`, un `@` ou un
 * second paramètre ne doivent jamais pouvoir faire viser autre chose que
 * l'objet signé, une fois le chemin préfixé par l'adresse de Supabase.
 */
const SIGNED_PATH_PATTERN =
  /^\/storage\/v1\/object\/sign\/item-media\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[1-9]\d{0,9}\/(photo|thumbnail)\?token=[A-Za-z0-9._-]+$/;

/**
 * En-tête du secret de l'appelant, attendu par l'Edge Function (ADR 0052).
 * Même valeur que `CALLER_SECRET_HEADER` de `@lueur/edge-functions` (copie :
 * le web n'importe pas ce paquet, servi par Deno).
 */
const CALLER_SECRET_HEADER = 'X-Lueur-Reveal-Secret';

/**
 * En-tête que l'Edge Function pose sur le seul refus de l'appelant : même
 * valeur que `CALLER_REJECTED_HEADER` de `@lueur/edge-functions`.
 */
const CALLER_REJECTED_HEADER = 'X-Lueur-Caller-Rejected';

/** Délai maximal d'un appel à l'Edge Function ou au stockage. */
const TIMEOUT_MS = 15_000;

/** Configuration de l'adaptateur. */
export interface EdgeRevealerConfiguration {
  /** Adresse de Supabase (Kong) vue par le serveur web. */
  readonly supabaseUrl: string;
  /** Clé publique (rôle anon), exigée par la passerelle. */
  readonly anonKey: string;
  /**
   * Secret partagé avec l'Edge Function (`LUEUR_REVEAL_CALLER_SECRET`,
   * ADR 0052) ; `undefined` hors production s'il n'est pas configuré (la
   * révélation est alors en panne signalée, sans appel). Jamais journalisé.
   */
  readonly callerSecret: string | undefined;
  /** Client sous les cookies de l'utilisateur (lecture du jeton de session). */
  readonly userClient: LueurSupabaseClient;
  /** `fetch` (injecté pour les tests). */
  readonly fetch: typeof fetch;
}

/** Statuts de l'Edge Function et refus correspondants. */
const REFUSALS: Readonly<Record<number, Exclude<RevealGrant['outcome'], 'granted'>>> = {
  400: 'rejected',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  429: 'throttled',
};

/**
 * Vérifie qu'un chemin signé a exactement la forme attendue.
 *
 * @param path - Chemin reçu de l'Edge Function.
 * @returns `true` s'il peut être suivi.
 */
export function isSafeSignedPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith(SIGNED_PATH_PREFIX) &&
    SIGNED_PATH_PATTERN.test(path)
  );
}

/**
 * Crée l'adaptateur.
 *
 * @param configuration - Adresse, clé publique, secret de l'appelant, client
 *   et `fetch`.
 * @returns Le port `ItemRevealer`.
 * @example
 * ```ts
 * const revealer = createEdgeRevealer({ supabaseUrl, anonKey, callerSecret, userClient, fetch });
 * ```
 */
export function createEdgeRevealer(configuration: EdgeRevealerConfiguration): ItemRevealer {
  const base = configuration.supabaseUrl.replace(/\/+$/, '');
  return {
    async requestSignedPath(itemId, part) {
      // Sans secret configuré (développement local sans la variable), la
      // fonction refuserait tout (403) : panne signalée plutôt qu'un refus
      // présenté comme une décision d'accès, et aucun appel inutile.
      const callerSecret = configuration.callerSecret;
      if (callerSecret === undefined) {
        reportTechnicalEvent('error', 'reveal_caller_secret_missing');
        return { outcome: 'failed' };
      }
      // La session a déjà été vérifiée (getClaims) dans cette requête ; le
      // jeton lu ici est revérifié par l'Edge Function auprès de Supabase Auth.
      const { data } = await configuration.userClient.auth.getSession();
      const accessToken = data.session?.access_token;
      if (accessToken === undefined) {
        return { outcome: 'unauthorized' };
      }
      let response: Response;
      try {
        // `redirect: 'error'` : le jeton de session ne suit jamais un hôte
        // imprévu ; `cache: 'no-store'` : le cache de données de Next.js ne
        // garde jamais une réponse qui contient un chemin signé (règle 11).
        response = await configuration.fetch(`${base}/functions/v1/reveal-item`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            apikey: configuration.anonKey,
            'Content-Type': 'application/json',
            // Secret du serveur du site (ADR 0052) : l'Edge Function le
            // compare en temps constant avant tout autre traitement.
            [CALLER_SECRET_HEADER]: callerSecret,
          },
          body: JSON.stringify({ itemId, part }),
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        reportTechnicalEvent('error', 'reveal_function_unavailable');
        return { outcome: 'failed' };
      }
      if (response.status !== 200) {
        // Secret refusé : le site et la fonction n'ont pas la même valeur
        // (rotation ou déploiement incomplet). C'est une panne de toutes les
        // photos, pas une décision d'accès : elle est signalée.
        if (response.headers.has(CALLER_REJECTED_HEADER)) {
          reportTechnicalEvent('error', 'reveal_caller_rejected');
          return { outcome: 'failed' };
        }
        const refusal = REFUSALS[response.status];
        if (refusal === undefined) {
          reportTechnicalEvent('error', 'reveal_function_unavailable');
          return { outcome: 'failed' };
        }
        return { outcome: refusal };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const path = (body as { readonly path?: unknown } | null)?.path;
      if (!isSafeSignedPath(path)) {
        reportTechnicalEvent('error', 'reveal_function_unavailable');
        return { outcome: 'failed' };
      }
      return { outcome: 'granted', signedPath: path };
    },

    async download(signedPath, maxBytes): Promise<DeliveredEnvelope | null> {
      if (!isSafeSignedPath(signedPath)) {
        return null;
      }
      let response: Response;
      try {
        response = await configuration.fetch(`${base}${signedPath}`, {
          method: 'GET',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        reportTechnicalEvent('error', 'media_download_failed');
        return null;
      }
      // Taille annoncée exigée : sans elle, la borne `maxBytes` ne pourrait
      // être vérifiée qu'après avoir commencé à relayer le flux.
      const size = Number(response.headers.get('content-length') ?? Number.NaN);
      if (
        response.status !== 200 ||
        response.body === null ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > maxBytes
      ) {
        await response.body?.cancel();
        reportTechnicalEvent('error', 'media_download_failed');
        return null;
      }
      // Coupe le flux s'il dépasse la taille annoncée (défense en profondeur).
      let received = 0;
      const limiter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.length;
          if (received > size) {
            controller.error(new Error('Fichier plus long qu’annoncé.'));
            return;
          }
          controller.enqueue(chunk);
        },
      });
      return { body: response.body.pipeThrough(limiter), size };
    },
  };
}
