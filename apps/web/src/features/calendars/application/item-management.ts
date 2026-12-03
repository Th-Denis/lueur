/**
 * Cas d'usage des photos d'un calendrier (étape 5c-2, ADR 0017).
 *
 * Envoi en trois temps (ADR 0015) :
 * 1. `createItem` (ou `replaceItem`) : l'item est écrit en `pending` avec ses
 *    empreintes, ses tailles et l'accès de chaque membre ;
 * 2. `uploadItemMedia` : le navigateur dépose les deux fichiers chiffrés par
 *    NOTRE origine (route serveur) ; le serveur vérifie l'item et la taille,
 *    puis les écrit dans le bucket privé sans jamais remplacer un fichier
 *    (ADR 0017, D3 ; relecture 5b, N6) ;
 * 3. `confirmItemUpload` : la base vérifie la présence et la taille des deux
 *    fichiers, l'item passe en `ready`, puis les fichiers des révisions
 *    remplacées sont purgés après la réponse.
 *
 * Et aussi : `deleteItem` (purge de tous les fichiers de l'item après la
 * réponse), `addItemKeys` (accès d'un destinataire ajouté après coup),
 * `listItems` (lecture sous RLS).
 *
 * Toutes les décisions (appareil vérifié, propriété, gel, révision, ensemble
 * exact des accès, plafonds) sont prises par la base. Ces cas d'usage
 * ajoutent : session et étape MFA, validation Zod (règle 13), compteur par IP
 * `calendar_change` avant chaque écriture et, pour chaque dépôt de fichier,
 * compteur par compte `media_upload` (étape 8a, ADR 0022, D4). Les fichiers
 * qu'une purge n'a pas pu supprimer sont rattrapés par le nettoyage horaire
 * des orphelins (`features/maintenance`). La photo n'arrive jamais ici en
 * clair (règle 1) ; rien n'est journalisé avec un identifiant (règle 5).
 */
import {
  calendarIdSchema,
  itemConfirmationInputSchema,
  itemCreationInputSchema,
  itemDeletionInputSchema,
  itemKeysAdditionInputSchema,
  itemReplacementInputSchema,
  MAX_MEDIA_ENVELOPE_BYTES,
  maxMainEnvelopeBytes,
  mediaUploadTargetSchema,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import {
  consumeCalendarAttempt,
  requireCalendarSession,
  type CalendarRefusal,
} from './calendar-management';
import type { ItemDependencies, ItemWriteResult, OwnedItem } from './item-ports';

/** Issue d'une écriture d'item, telle que le client la voit. */
export type ItemChangeOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: Exclude<ItemWriteResult, 'done' | 'failed' | 'invalid_input'> }
  | CalendarRefusal;

/**
 * Traduit le résultat d'une écriture en issue pour le client.
 *
 * @param result - Résultat du port d'écriture.
 * @returns L'issue ; `failed` devient `unavailable` (refus fermé, sans détail).
 */
function toItemOutcome(result: ItemWriteResult): ItemChangeOutcome {
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}

/**
 * Corps commun : session, MFA, Zod, compteur par IP, écriture.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param parse - Validation de la saisie (`undefined` si elle est refusée).
 * @param write - Écriture avec la session et la saisie validée.
 * @returns L'issue renvoyée au client.
 */
async function runItemChange<T>(
  dependencies: ItemDependencies,
  context: RequestContext,
  parse: () => T | undefined,
  write: (session: VerifiedSession, input: T) => Promise<ItemWriteResult>,
): Promise<ItemChangeOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const input = parse();
  if (input === undefined) {
    return { outcome: 'invalid_input' };
  }
  const ipCheck = await consumeCalendarAttempt(dependencies, context);
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  return toItemOutcome(await write(authorization.session, input));
}

/** Résultat de la lecture des items d'un calendrier. */
export type ItemListOutcome =
  | { readonly outcome: 'listed'; readonly items: readonly OwnedItem[] }
  | { readonly outcome: 'not_found' }
  | CalendarRefusal;

/**
 * Liste les items d'un calendrier du compte, par date d'ouverture.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param calendarId - Identifiant tiré de l'URL (revalidé par Zod).
 * @returns Les items, `not_found` pour un identifiant mal formé, ou un refus.
 * @example
 * ```ts
 * const result = await listItems(await createItemDependencies(), calendarId);
 * ```
 */
export async function listItems(
  dependencies: ItemDependencies,
  calendarId: unknown,
): Promise<ItemListOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = calendarIdSchema.safeParse(calendarId);
  if (!parsed.success) {
    return { outcome: 'not_found' };
  }
  const items = await dependencies.directory.listOwned(authorization.session, parsed.data);
  if (items === null) {
    return { outcome: 'unavailable' };
  }
  // Ordre d'ouverture, puis identifiant (UUID v7 : ordre de création). Les
  // dates canoniques AAAA-MM-JJTHH:MM:SS se comparent comme du texte.
  return {
    outcome: 'listed',
    items: [...items].sort(
      (a, b) => a.revealLocal.localeCompare(b.revealLocal) || a.id.localeCompare(b.id),
    ),
  };
}

/**
 * Crée un item en `pending` (temps 1 de l'envoi).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, itemId, revealLocal, mediaType, photoHash,
 *   thumbnailHash, photoSize, thumbnailSize, grants }` (octets en base64url).
 * @returns `done`, ou un motif fermé (`stale` si les destinataires ont changé,
 *   `limit_reached` au-delà de 200 items ou 300 envois par 24 h, `day_full`
 *   si 5 photos sont déjà prévues ce jour-là dans ce calendrier, ADR 0026).
 * @example
 * ```ts
 * await createItem(dependencies, context, creationInput);
 * ```
 */
export async function createItem(
  dependencies: ItemDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ItemChangeOutcome> {
  return runItemChange(
    dependencies,
    context,
    () => itemCreationInputSchema.safeParse(input).data,
    (session, { calendarId, itemId, revealLocal, grants, ...media }) =>
      dependencies.writer.createItem(session, calendarId, itemId, revealLocal, media, grants),
  );
}

/**
 * Remplace la photo d'un item non encore ouvert : révision suivante en
 * `pending` (temps 1 d'un remplacement).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ itemId, revision, photoHash, thumbnailHash, photoSize,
 *   thumbnailSize, grants }`.
 * @returns `done`, `frozen` si la case est déjà ouverte pour un destinataire,
 *   ou un autre motif fermé.
 * @example
 * ```ts
 * await replaceItem(dependencies, context, replacementInput);
 * ```
 */
export async function replaceItem(
  dependencies: ItemDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ItemChangeOutcome> {
  return runItemChange(
    dependencies,
    context,
    () => itemReplacementInputSchema.safeParse(input).data,
    (session, { itemId, revision, grants, ...media }) =>
      dependencies.writer.replaceItem(session, itemId, revision, media, grants),
  );
}

/**
 * Confirme l'envoi des deux fichiers d'une révision (temps 3), puis purge,
 * APRÈS la réponse, les fichiers des révisions remplacées.
 *
 * Pourquoi purger ici plutôt qu'au remplacement : tant que la nouvelle
 * révision n'est pas confirmée, l'ancienne reste la seule complète ; on ne la
 * supprime qu'une fois la nouvelle en place (ADR 0015).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ itemId, revision }`.
 * @returns `done`, `incomplete` (fichier absent ou de taille différente : le
 *   navigateur peut redéposer), ou un autre motif fermé.
 * @example
 * ```ts
 * await confirmItemUpload(dependencies, context, { itemId, revision });
 * ```
 */
export async function confirmItemUpload(
  dependencies: ItemDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ItemChangeOutcome> {
  return runItemChange(
    dependencies,
    context,
    () => itemConfirmationInputSchema.safeParse(input).data,
    async (session, { itemId, revision }) => {
      const result = await dependencies.writer.confirmUpload(session, itemId, revision);
      // Révision 1 : aucune révision plus ancienne à purger, lecture évitée.
      if (result === 'done' && revision > 1) {
        await schedulePurge(dependencies, session, itemId, revision);
      }
      return result;
    },
  );
}

/**
 * Retire un item non encore ouvert, puis purge tous ses fichiers après la
 * réponse.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ itemId }`.
 * @returns `done`, `frozen` si la case est déjà ouverte, `not_found`, ou un
 *   autre motif fermé.
 * @example
 * ```ts
 * await deleteItem(dependencies, context, { itemId });
 * ```
 */
export async function deleteItem(
  dependencies: ItemDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ItemChangeOutcome> {
  return runItemChange(
    dependencies,
    context,
    () => itemDeletionInputSchema.safeParse(input).data,
    async (session, { itemId }) => {
      // Le calendrier est lu AVANT le retrait : il forme le chemin des
      // fichiers, et la ligne n'existera plus ensuite.
      const item = await dependencies.directory.readOwned(session, itemId);
      if (item === null) {
        return 'failed';
      }
      if (item === 'not_found') {
        return 'not_found';
      }
      const result = await dependencies.writer.deleteItem(session, itemId);
      if (result === 'done') {
        dependencies.background.schedule(() =>
          dependencies.media.purge(item.calendarId, itemId, null),
        );
      }
      return result;
    },
  );
}

/**
 * Planifie, après la réponse, la purge des révisions remplacées d'un item.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée.
 * @param itemId - Item confirmé.
 * @param revision - Révision confirmée : seules les révisions strictement plus
 *   anciennes sont purgées.
 * @returns Une promesse résolue une fois la purge planifiée (ou écartée).
 */
async function schedulePurge(
  dependencies: ItemDependencies,
  session: VerifiedSession,
  itemId: string,
  revision: number,
): Promise<void> {
  const item = await dependencies.directory.readOwned(session, itemId);
  if (item === null || item === 'not_found') {
    // Purge laissée au nettoyage horaire des fichiers orphelins (étape 8a,
    // ADR 0022, D3) ; la confirmation, elle, a réussi.
    reportTechnicalEvent('error', 'media_purge_failed');
    return;
  }
  // L'item a déjà changé de révision (remplacement depuis un autre onglet) :
  // la purge revient à la confirmation suivante (relecture 5c-2, N1).
  if (item.revision !== revision) {
    return;
  }
  dependencies.background.schedule(() =>
    dependencies.media.purge(item.calendarId, itemId, revision),
  );
}

/**
 * Dépose les accès d'un destinataire ajouté après coup, pour les items
 * existants du calendrier.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, recipientId, keys: [{ itemId, revision,
 *   wrappedKey, signature }] }`.
 * @returns `done`, `stale` si un item a été remplacé ou retiré entre-temps
 *   (recharger et recommencer), ou un autre motif fermé.
 * @example
 * ```ts
 * await addItemKeys(dependencies, context, additionInput);
 * ```
 */
export async function addItemKeys(
  dependencies: ItemDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ItemChangeOutcome> {
  return runItemChange(
    dependencies,
    context,
    () => itemKeysAdditionInputSchema.safeParse(input).data,
    (session, { calendarId, recipientId, keys }) =>
      dependencies.writer.addItemKeys(session, calendarId, recipientId, keys),
  );
}

/** Issue d'un dépôt de fichier chiffré (route d'envoi). */
export type MediaUploadOutcome =
  | { readonly outcome: 'stored' }
  /** Adresse, taille ou corps refusé ; item absent, d'un autre compte ou déjà prêt. */
  | { readonly outcome: 'rejected' }
  /** Un fichier existe déjà à cette adresse : jamais remplacé (N6). */
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'throttled' }
  | CalendarRefusal;

/**
 * Compte un dépôt de fichier pour le compte (`media_upload`, ADR 0022, D4),
 * de façon atomique, AVANT la lecture du corps et l'écriture.
 *
 * Pourquoi par compte en plus de l'IP : un compte qui change d'adresse IP
 * ne doit pas pouvoir déposer sans fin. 800 dépôts par 24 h (300 photos et
 * leurs miniatures, le plafond quotidien des créations d'items, plus une
 * marge pour les reprises : les refus sont comptés ; relecture 8a, N3), verrou de
 * 24 h au-delà ; les seuils sont tenus par la base. Le sujet est l'empreinte
 * à clé du compte, comme pour `mfa_verify` : jamais l'identifiant en clair.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée (le compte vient du JWT).
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 */
async function consumeUploadAccountAttempt(
  dependencies: Pick<ItemDependencies, 'auth'>,
  session: VerifiedSession,
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      'media_upload',
      'identifier',
      dependencies.auth.hasher.hashAttemptSubject('account', session.userId),
    );
    return consumption.allowed ? 'allowed' : 'throttled';
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      reportTechnicalEvent('error', 'attempt_limiter_unavailable');
      return 'unavailable';
    }
    throw error;
  }
}

/** Fichier reçu par la route d'envoi. */
export interface ReceivedMedia {
  /** Lit le corps, en refusant tout dépassement de `maxBytes` (`null`). */
  readonly read: (maxBytes: number) => Promise<Uint8Array | null>;
}

/**
 * Dépose un fichier chiffré (temps 2) : vérifie que l'item appartient au
 * compte, qu'il attend des fichiers à CETTE révision, et que la taille reçue
 * est exactement celle annoncée ; puis l'écrit sans jamais remplacer un
 * fichier existant. Le plafond du fichier principal dépend du type de l'item
 * (photo 26 214 441 octets, vidéo 52 428 841, ADR 0037) ; la miniature reste
 * à 26 214 441 octets.
 *
 * Pourquoi par notre origine et pas par une URL signée remise au navigateur :
 * le navigateur ne parle jamais à Supabase (ADR 0009, CSP `connect-src
 * 'self'`), et une URL signée ne doit jamais être transmise (règle 11).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change` ; le compte
 *   est compté à part, `media_upload`).
 * @param target - `{ itemId, revision, part }` tirés du chemin (revalidés).
 * @param media - Corps de la requête.
 * @returns L'issue, sans détail.
 * @example
 * ```ts
 * await uploadItemMedia(dependencies, context, params, { read: (max) => readBody(request, max) });
 * ```
 */
export async function uploadItemMedia(
  dependencies: ItemDependencies,
  context: RequestContext,
  target: unknown,
  media: ReceivedMedia,
): Promise<MediaUploadOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = mediaUploadTargetSchema.safeParse(target);
  if (!parsed.success) {
    return { outcome: 'rejected' };
  }
  const ipCheck = await consumeCalendarAttempt(dependencies, context);
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  // Compteur par compte (ADR 0022, D4), AVANT toute lecture du corps et
  // toute écriture : borne le volume déposé par un compte, quelle que soit
  // son adresse IP.
  const accountCheck = await consumeUploadAccountAttempt(dependencies, authorization.session);
  if (accountCheck !== 'allowed') {
    return { outcome: accountCheck };
  }
  const { itemId, revision, part } = parsed.data;
  const item = await dependencies.directory.readOwned(authorization.session, itemId);
  if (item === null) {
    return { outcome: 'unavailable' };
  }
  // Item absent, d'un autre compte, déjà prêt ou à une autre révision : même
  // refus, sans distinction.
  if (item === 'not_found' || item.status !== 'pending' || item.revision !== revision) {
    return { outcome: 'rejected' };
  }
  const expectedSize = part === 'photo' ? item.photoSize : item.thumbnailSize;
  // Lecture bornée à la taille annoncée (et au plafond du type de l'item
  // pour le fichier principal, de 25 Mio pour la miniature, par défense en
  // profondeur : la base borne déjà ces tailles) : un corps plus long est
  // refusé sans être gardé en mémoire au-delà.
  const ceiling =
    part === 'photo' ? maxMainEnvelopeBytes(item.mediaType) : MAX_MEDIA_ENVELOPE_BYTES;
  const readLimit = Math.min(expectedSize, ceiling);
  // Une place AVANT de lire le corps, avec la taille réservée dans le budget
  // mémoire du processus : au plus 2 envois et 64 Mio simultanés par compte,
  // 160 Mio de corps en tout (relecture 5c-2, N2 ; relecture vidéos, B1 et
  // 2e passe N1).
  const release = dependencies.uploadSlots.acquire(authorization.session.userId, readLimit);
  if (release === null) {
    return { outcome: 'throttled' };
  }
  try {
    const bytes = await media.read(readLimit);
    if (bytes?.length !== expectedSize) {
      return { outcome: 'rejected' };
    }
    const stored = await dependencies.media.upload(
      { calendarId: item.calendarId, itemId, revision, part },
      bytes,
    );
    if (stored === 'failed') {
      return { outcome: 'unavailable' };
    }
    return { outcome: stored === 'exists' ? 'conflict' : 'stored' };
  } finally {
    release();
  }
}
