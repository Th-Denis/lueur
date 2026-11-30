/**
 * Branchement réel de l'Edge Function `reveal-item` (étape 6, ADR 0018, D3) :
 * vérification du jeton, appel de la décision en base, signature de l'URL,
 * et `Deno.serve`.
 *
 * Pourquoi `fetch` directement, sans `@supabase/supabase-js` (relecture de
 * sécurité de l'étape 6, B1 ; ADR 0018, D5) : edge-runtime résout au
 * démarrage les spécificateurs `npm:`, hors du lockfile pnpm, et ignore
 * `deno.lock`. Le client Supabase tirerait une dizaine de dépendances (auth,
 * storage, realtime…), qui tourneraient avec la clé service_role. La fonction
 * n'a besoin que de trois appels HTTP documentés ; les faire ici ne laisse
 * qu'une dépendance, `zod` (règle 13), sans dépendance propre, servie depuis
 * la copie locale `_shared/vendor/zod.js` (voir `vendor-bundle.ts`) : AUCUN
 * paquet distant n'est résolu par Deno.
 *
 * Variables fournies par Supabase à chaque fonction : `SUPABASE_URL`,
 * `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
 * (https://supabase.com/docs/guides/functions/secrets). La clé service_role
 * ne quitte jamais la fonction ; elle n'est envoyée qu'à l'API de la base
 * (`public.authorize_item_delivery`) et à l'API de stockage (signature).
 *
 * Aucun journal ici ne contient de jeton, d'URL signée, d'identifiant ni de
 * chemin (règles 5 et 11) : seuls des codes techniques fixes.
 */
import {
  handleRevealRequest,
  type DeliveryDecision,
  type RevealDependencies,
  type VerifiedIdentity,
} from './reveal-item.ts';

/** Bucket privé des fichiers chiffrés (`private.item_media_bucket()`). */
const ITEM_MEDIA_BUCKET = 'item-media';

/** Identifiant de session ou de compte : UUID. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Forme exacte d'un objet du bucket (`private.item_media_object_name`) :
 * calendrier, item, révision, rôle. Tout autre chemin (segment vide, `.`,
 * `..`) est refusé avant tout appel portant la clé service_role.
 */
const OBJECT_NAME_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[1-9]\d{0,9}\/(photo|thumbnail)$/;

/** Délai maximal de chaque appel à Supabase. */
const TIMEOUT_MS = 10_000;

/** Configuration des dépendances réelles. */
export interface RevealConfiguration {
  /** Adresse de Supabase vue depuis la fonction. */
  readonly supabaseUrl: string;
  /** Clé publique (vérification des jetons auprès de Supabase Auth). */
  readonly anonKey: string;
  /** Clé service_role (décision en base et signature). */
  readonly serviceRoleKey: string;
  /** `fetch` (injecté pour les tests). */
  readonly fetch: typeof fetch;
}

/**
 * Lit une variable d'environnement obligatoire.
 *
 * @param name - Nom de la variable.
 * @returns Sa valeur.
 * @throws {Error} si elle est absente (configuration invalide : la fonction
 *   ne démarre pas, échec fermé).
 */
function requiredEnvironment(name: string): string {
  const value = Deno.env.get(name);
  if (value === undefined || value === '') {
    throw new Error('Configuration de la fonction incomplète.');
  }
  return value;
}

/**
 * Lit l'identifiant de session dans la charge utile d'un jeton DÉJÀ vérifié
 * par Supabase Auth (claim `session_id`).
 *
 * Pourquoi lire la charge utile sans vérifier la signature ici : l'appel ne
 * se fait qu'après `GET /auth/v1/user`, qui a validé ce même jeton (signature,
 * expiration, session existante) ; `/auth/v1/user` ne renvoie pas
 * l'identifiant de session, nécessaire à `authorize_item_delivery` pour
 * exiger un appareil vérifié et l'étape MFA.
 *
 * @param accessToken - Jeton JWT.
 * @returns L'identifiant, ou `null` si la charge utile est illisible.
 */
function readSessionId(accessToken: string): string | null {
  const payload = accessToken.split('.')[1];
  if (payload === undefined) {
    return null;
  }
  try {
    // base64url → base64, puis décodage ; la charge utile est du JSON ASCII.
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))) as {
      readonly session_id?: unknown;
    };
    return typeof claims.session_id === 'string' && UUID_PATTERN.test(claims.session_id)
      ? claims.session_id
      : null;
  } catch {
    return null;
  }
}

/**
 * Traduit un code SQLSTATE de `authorize_item_delivery` en décision fermée.
 * Un refus d'accès n'est pas une erreur (résultat NULL, voir plus bas).
 *
 * @param code - Code de l'erreur renvoyée par l'API de la base.
 * @returns La décision de refus.
 */
function toRefusal(code: unknown): DeliveryDecision {
  switch (code) {
    case '42501':
      return { outcome: 'forbidden' };
    case '23514':
      return { outcome: 'throttled' };
    case '22023':
      return { outcome: 'invalid' };
    default:
      return { outcome: 'failed' };
  }
}

/**
 * Lit un corps JSON sans jamais lever.
 *
 * @param response - Réponse.
 * @returns La valeur, ou `undefined` si le corps est illisible.
 */
async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Crée les dépendances réelles du traitement.
 *
 * Chaque appel refuse les redirections (`redirect: 'error'`) : les clés ne
 * suivent jamais un hôte imprévu. Les pannes réseau lèvent ; le traitement
 * les transforme en 503 signalé.
 *
 * @param configuration - Adresse, clés et `fetch`.
 * @returns Les dépendances.
 * @example
 * ```ts
 * const dependencies = createRevealDependencies({ supabaseUrl, anonKey, serviceRoleKey, fetch });
 * ```
 */
export function createRevealDependencies(configuration: RevealConfiguration): RevealDependencies {
  const base = configuration.supabaseUrl.replace(/\/+$/, '');
  const serviceHeaders = {
    apikey: configuration.serviceRoleKey,
    Authorization: `Bearer ${configuration.serviceRoleKey}`,
    'Content-Type': 'application/json',
  };

  return {
    async verifyAccessToken(accessToken) {
      // GET /auth/v1/user interroge Supabase Auth : un jeton d'une session
      // fermée ou d'un compte supprimé est refusé, pas seulement un jeton mal
      // signé.
      const response = await configuration.fetch(`${base}/auth/v1/user`, {
        method: 'GET',
        headers: { apikey: configuration.anonKey, Authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status >= 500 || response.status === 429) {
        // Panne ou limitation d'Auth : signalée par l'appelant (503). Un 429
        // traduit en 401 ferait croire à l'utilisateur qu'il est déconnecté.
        await response.body?.cancel();
        throw new Error('Authentification indisponible.');
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return null;
      }
      const user = (await readJson(response)) as { readonly id?: unknown } | null | undefined;
      const userId = user?.id;
      if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
        // Jeton accepté mais réponse inattendue : panne d'Auth, pas un jeton
        // invalide (refus fermé dans les deux cas).
        throw new Error('Réponse d’authentification inattendue.');
      }
      const sessionId = readSessionId(accessToken);
      if (sessionId === null) {
        return null;
      }
      return { userId, sessionId } satisfies VerifiedIdentity;
    },

    async authorizeDelivery(identity, request) {
      const response = await configuration.fetch(`${base}/rest/v1/rpc/authorize_item_delivery`, {
        method: 'POST',
        headers: serviceHeaders,
        body: JSON.stringify({
          p_user_id: identity.userId,
          p_session_id: identity.sessionId,
          p_item_id: request.itemId,
          p_part: request.part,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body = await readJson(response);
      if (response.status !== 200) {
        return toRefusal((body as { readonly code?: unknown } | undefined)?.code);
      }
      // NULL : tout refus d'accès (pas destinataire, pas encore ouvert,
      // inexistant…), renvoyé sans exception pour que la tentative reste
      // comptée par compte (ADR 0018, D2) ; même réponse 404 dans tous les cas.
      if (body === null) {
        return { outcome: 'not_found' };
      }
      return typeof body === 'string' && body !== ''
        ? { outcome: 'granted', objectName: body }
        : { outcome: 'failed' };
    },

    async createSignedUrl(objectName, expiresIn) {
      // L'objet vient de la base ; sa forme est revérifiée exactement : un
      // segment `..` ferait viser par l'analyseur d'URL un autre point de
      // l'API de stockage, avec la clé service_role. La forme stricte ne
      // contient que des caractères sûrs : aucun encodage n'est nécessaire.
      if (!OBJECT_NAME_PATTERN.test(objectName)) {
        return null;
      }
      const response = await configuration.fetch(
        `${base}/storage/v1/object/sign/${ITEM_MEDIA_BUCKET}/${objectName}`,
        {
          method: 'POST',
          headers: serviceHeaders,
          body: JSON.stringify({ expiresIn }),
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      const body = (await readJson(response)) as { readonly signedURL?: unknown } | undefined;
      if (response.status !== 200 || typeof body?.signedURL !== 'string') {
        return null;
      }
      // L'API renvoie un chemin relatif à /storage/v1 : il est rendu absolu,
      // puis contrôlé et réduit par `toRelativeSignedPath`.
      return `${base}/storage/v1${body.signedURL}`;
    },

    reportFailure(code) {
      // Code fixe seulement (règle 5) ; jamais l'erreur d'origine.
      // eslint-disable-next-line no-console -- journal technique de la fonction, sans donnée
      console.error(`reveal-item: ${code}`);
    },
  };
}

/**
 * Démarre la fonction : lit la configuration et sert les requêtes.
 *
 * @throws {Error} si `SUPABASE_URL`, `SUPABASE_ANON_KEY` ou
 *   `SUPABASE_SERVICE_ROLE_KEY` manque (la fonction ne démarre pas : échec
 *   fermé, message sans valeur).
 * @example
 * ```ts
 * // supabase/functions/reveal-item/index.ts
 * serveRevealItem();
 * ```
 */
export function serveRevealItem(): void {
  const dependencies = createRevealDependencies({
    supabaseUrl: requiredEnvironment('SUPABASE_URL'),
    anonKey: requiredEnvironment('SUPABASE_ANON_KEY'),
    serviceRoleKey: requiredEnvironment('SUPABASE_SERVICE_ROLE_KEY'),
    // Enveloppé : appelée détachée de `globalThis`, la fonction `fetch` de
    // certains environnements lève « Illegal invocation ».
    fetch: (input, init) => fetch(input, init),
  });
  Deno.serve((request) => handleRevealRequest(request, dependencies));
}
