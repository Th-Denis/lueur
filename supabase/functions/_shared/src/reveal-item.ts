/**
 * Traitement d'une demande de révélation (Edge Function `reveal-item`,
 * étape 6, ADR 0018, D3).
 *
 * Règle 3 : un fichier chiffré n'est livré qu'après `reveal_local`, évalué
 * dans le fuseau effectif du destinataire avec l'heure du serveur, par CETTE
 * fonction et une URL signée de 60 s. La décision elle-même est prise en base
 * (`public.authorize_item_delivery`, qui appelle `private.can_access_item` et
 * pose le gel définitif à la première livraison) : la fonction ne fait que
 * l'authentification, la validation, l'appel et la signature de l'URL.
 *
 * Fonction pure à dépendances injectées : testée par Vitest sans Deno ; le
 * branchement réel (Supabase, `Deno.serve`) est dans `main.ts`.
 *
 * Réponses sans détail (règle 5), jamais mises en cache ; aucune URL signée
 * ni aucun jeton n'est journalisé (règle 11). Aucun en-tête CORS : un
 * navigateur ne peut pas appeler cette fonction depuis une autre origine.
 *
 * Réservée au serveur du site (ADR 0052, D1) : chaque requête doit porter
 * l'en-tête `X-Lueur-Reveal-Secret`, comparé en temps constant au secret de
 * la fonction AVANT tout autre traitement. Pourquoi : une URL signée n'est
 * pas à usage unique ; remise à un client scripté, elle permettrait pendant
 * 60 s un nombre illimité de téléchargements pour une seule autorisation
 * comptée, hors du quota de volume (ADR 0051). Le serveur du site, seul
 * détenteur du secret, télécharge une fois sans jamais exposer le chemin.
 */
import { z } from 'zod';

/** Durée de validité de l'URL signée, en secondes (règle 3). */
export const SIGNED_URL_TTL_SECONDS = 60;

/**
 * Préfixe obligatoire du chemin signé renvoyé : objet du bucket privé
 * `item-media`, lu par l'API de stockage. Tout autre chemin est une panne.
 */
export const SIGNED_PATH_PREFIX = '/storage/v1/object/sign/item-media/';

/**
 * En-tête qui porte le secret de l'appelant (ADR 0052, D1). Les noms
 * d'en-têtes HTTP sont insensibles à la casse : `Headers.get` le retrouve
 * quelle que soit l'écriture de l'appelant.
 */
export const CALLER_SECRET_HEADER = 'x-lueur-reveal-secret';

/**
 * En-tête de réponse posé sur le SEUL refus de l'appelant (secret absent ou
 * faux). Il permet au serveur du site de distinguer un secret désaccordé, qui
 * coupe toutes les photos, d'un 403 ordinaire (appareil non vérifié). Il
 * n'apprend à un tiers que ce qu'il sait déjà : il n'a pas le secret.
 */
export const CALLER_REJECTED_HEADER = 'x-lueur-caller-rejected';

/** Taille maximale du corps de la requête (un identifiant et un rôle). */
export const MAX_BODY_BYTES = 1024;

/** Identifiant UUID v7 en minuscules (identifiants d'items, ADR 0015). */
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Corps attendu : l'item et le fichier voulus (règle 13, validation Zod). */
export const revealRequestSchema = z
  .object({
    itemId: z.string().regex(UUID_V7_PATTERN),
    part: z.enum(['photo', 'thumbnail']),
  })
  .strict();

/** Demande validée. */
export type RevealRequest = z.infer<typeof revealRequestSchema>;

/** Identité tirée d'un jeton vérifié. */
export interface VerifiedIdentity {
  readonly userId: string;
  readonly sessionId: string;
}

/**
 * Issue de la décision en base, en liste fermée tirée des codes de
 * `public.authorize_item_delivery` :
 * - `granted` : chemin de l'objet à signer ;
 * - `not_found` (résultat NULL) : tout refus d'accès, sans distinction ;
 * - `forbidden` (42501) : appareil non vérifié ou session révoquée ;
 * - `throttled` (23514) : compteur `item_download` du compte épuisé ;
 * - `invalid` (22023) : paramètres refusés par la base ;
 * - `failed` : toute autre erreur.
 */
export type DeliveryDecision =
  | { readonly outcome: 'granted'; readonly objectName: string }
  | { readonly outcome: 'not_found' | 'forbidden' | 'throttled' | 'invalid' | 'failed' };

/** Dépendances du traitement. */
export interface RevealDependencies {
  /**
   * Dit si l'appelant présente le secret du serveur du site (ADR 0052),
   * par une comparaison en temps constant. Aucun appel réseau.
   *
   * @param presentedSecret - Valeur de l'en-tête `X-Lueur-Reveal-Secret`,
   *   ou `null` s'il est absent.
   * @returns `true` seulement pour le secret exact d'une configuration
   *   valide.
   * @throws {Error} si la plateforme ne fournit pas Web Crypto (traduit en
   *   refus 403 par le traitement).
   */
  isTrustedCaller(presentedSecret: string | null): Promise<boolean>;
  /**
   * Vérifie un jeton d'accès auprès de Supabase Auth.
   *
   * @param accessToken - Jeton reçu dans `Authorization`.
   * @returns L'identité, ou `null` si le jeton est invalide, expiré ou d'une
   *   session fermée.
   * @throws {Error} si Supabase Auth est en panne, limite les appels ou
   *   répond de façon inattendue (traduit en 503 par le traitement).
   */
  verifyAccessToken(accessToken: string): Promise<VerifiedIdentity | null>;
  /**
   * Décide en base et enregistre la livraison (`authorize_item_delivery`).
   *
   * @param identity - Compte et session tirés du jeton vérifié.
   * @param request - Item et fichier demandés, déjà validés par Zod.
   * @returns La décision ; tout refus d'accès donne `not_found`.
   * @throws {Error} en cas de panne réseau (traduite en `failed`, 503).
   */
  authorizeDelivery(identity: VerifiedIdentity, request: RevealRequest): Promise<DeliveryDecision>;
  /**
   * Crée une URL signée pour un objet du bucket.
   *
   * @param objectName - Chemin de l'objet dans le bucket.
   * @param expiresIn - Validité en secondes.
   * @returns L'URL signée absolue, ou `null` en cas de panne ou de chemin
   *   d'objet mal formé.
   * @throws {Error} en cas de panne réseau (traduite en 503).
   */
  createSignedUrl(objectName: string, expiresIn: number): Promise<string | null>;
  /**
   * Signale une panne par un code technique anonyme (jamais une URL, un
   * jeton ni un identifiant).
   *
   * @param code - Code fixe de la panne.
   */
  reportFailure(code: 'auth_unavailable' | 'delivery_failed' | 'signing_failed'): void;
}

/** Réponse JSON sans cache. */
function jsonResponse(status: number, body: Record<string, unknown> | null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Dit si la requête vient du serveur du site, sans jamais lever.
 *
 * @param request - Requête.
 * @param dependencies - Dépendances (comparaison du secret).
 * @returns `true` si le secret présenté est le bon ; `false` sinon, y compris
 *   en cas d'exception (échec fermé).
 */
async function isTrustedCaller(
  request: Request,
  dependencies: RevealDependencies,
): Promise<boolean> {
  try {
    return await dependencies.isTrustedCaller(request.headers.get(CALLER_SECRET_HEADER));
  } catch {
    return false;
  }
}

/** Statut HTTP de chaque refus de la base. */
const DECISION_STATUS: Record<Exclude<DeliveryDecision['outcome'], 'granted'>, number> = {
  not_found: 404,
  forbidden: 403,
  throttled: 429,
  invalid: 400,
  failed: 503,
};

/**
 * Lit le jeton d'un en-tête `Authorization: Bearer …`.
 *
 * @param header - Valeur de l'en-tête.
 * @returns Le jeton, ou `null`.
 */
function readBearerToken(header: string | null): string | null {
  // Alphabet et longueur bornés : un en-tête démesuré ou porteur de
  // caractères inattendus n'est jamais relayé à Supabase Auth.
  const match = header === null ? null : /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/.exec(header);
  return match?.[1] ?? null;
}

/**
 * Lit le corps JSON en refusant tout dépassement de `MAX_BODY_BYTES`.
 *
 * @param request - Requête.
 * @returns La valeur, ou `undefined` si le corps est absent, trop long ou
 *   illisible.
 */
async function readJsonBody(request: Request): Promise<unknown> {
  const announced = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(announced) && announced > MAX_BODY_BYTES) {
    return undefined;
  }
  if (request.body === null) {
    return undefined;
  }
  // Lecture du flux bornée en OCTETS : sans `content-length` (envoi par
  // morceaux), `request.text()` lirait tout le corps avant de le mesurer, et
  // `string.length` compte des unités UTF-16, pas des octets.
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > MAX_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Réduit une URL signée absolue à son chemin relatif, après contrôle.
 *
 * Pourquoi relatif : l'adresse de Supabase vue depuis la fonction (réseau
 * interne des conteneurs) n'est pas celle de l'appelant ; et l'appelant ne
 * suit jamais un hôte reçu (pas de SSRF).
 *
 * @param signedUrl - URL renvoyée par l'API de stockage.
 * @returns Le chemin et la requête, ou `null` s'ils n'ont pas la forme
 *   attendue.
 */
export function toRelativeSignedPath(signedUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(signedUrl);
  } catch {
    return null;
  }
  if (!url.pathname.startsWith(SIGNED_PATH_PREFIX) || !url.searchParams.has('token')) {
    return null;
  }
  return `${url.pathname}${url.search}`;
}

/**
 * Traite une demande de révélation.
 *
 * @param request - Requête `POST` du serveur du site, en-tête
 *   `X-Lueur-Reveal-Secret`, corps `{ itemId, part }`, jeton de
 *   l'utilisateur dans `Authorization`.
 * @param dependencies - Dépendances.
 * @returns 200 `{ path, expiresIn }` ; 400, 401, 403, 404, 405, 415, 429 ou
 *   503 sans corps (403 sans corps, avant tout autre contrôle, si le secret
 *   de l'appelant manque ou est faux).
 * @example
 * ```ts
 * Deno.serve((request) => handleRevealRequest(request, dependencies));
 * ```
 */
export async function handleRevealRequest(
  request: Request,
  dependencies: RevealDependencies,
): Promise<Response> {
  // Secret de l'appelant contrôlé EN PREMIER (ADR 0052, D1) : sans lui, ni
  // jeton vérifié auprès de Supabase Auth, ni appel à la base, ni compteur
  // consommé, ni même indication sur la forme attendue de la requête.
  //
  // Pourquoi 403 : c'est le sens HTTP exact (l'appelant n'a pas
  // le droit d'utiliser cette fonction, quel que soit le jeton) ; 401 ferait
  // croire au site que la session de l'utilisateur est fermée. L'en-tête
  // CALLER_REJECTED_HEADER le distingue d'un 403 ordinaire : le site signale
  // alors un secret désaccordé, qui coupe la révélation pour tous sans rien
  // laisser fuir (ADR 0052, D3). Corps vide, comme tous les refus.
  // Rien n'est signalé ici : un appel sans secret est le fait d'un tiers,
  // pas une panne, et le journaliser offrirait un moyen de le remplir.
  if (!(await isTrustedCaller(request, dependencies))) {
    const refusal = jsonResponse(403, null);
    refusal.headers.set(CALLER_REJECTED_HEADER, '1');
    return refusal;
  }
  if (request.method !== 'POST') {
    return jsonResponse(405, null);
  }
  const accessToken = readBearerToken(request.headers.get('authorization'));
  if (accessToken === null) {
    return jsonResponse(401, null);
  }
  // Contrôles locaux (type, corps, Zod) AVANT l'appel à Supabase Auth : une
  // requête mal formée ne coûte aucun appel réseau.
  if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    return jsonResponse(415, null);
  }
  const parsed = revealRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) {
    return jsonResponse(400, null);
  }
  let identity: VerifiedIdentity | null;
  try {
    identity = await dependencies.verifyAccessToken(accessToken);
  } catch {
    dependencies.reportFailure('auth_unavailable');
    return jsonResponse(503, null);
  }
  if (identity === null) {
    return jsonResponse(401, null);
  }
  // Une exception inattendue (bug, panne réseau levée par `fetch`) ne doit
  // jamais remonter : edge-runtime répondrait 500 sans `no-store` ni
  // signalement. Elle devient une panne fermée (503).
  let decision: DeliveryDecision;
  try {
    decision = await dependencies.authorizeDelivery(identity, parsed.data);
  } catch {
    decision = { outcome: 'failed' };
  }
  if (decision.outcome !== 'granted') {
    if (decision.outcome === 'failed') {
      dependencies.reportFailure('delivery_failed');
    }
    return jsonResponse(DECISION_STATUS[decision.outcome], null);
  }
  let signedUrl: string | null;
  try {
    signedUrl = await dependencies.createSignedUrl(decision.objectName, SIGNED_URL_TTL_SECONDS);
  } catch {
    signedUrl = null;
  }
  const path = signedUrl === null ? null : toRelativeSignedPath(signedUrl);
  if (path === null) {
    dependencies.reportFailure('signing_failed');
    return jsonResponse(503, null);
  }
  return jsonResponse(200, { path, expiresIn: SIGNED_URL_TTL_SECONDS });
}
