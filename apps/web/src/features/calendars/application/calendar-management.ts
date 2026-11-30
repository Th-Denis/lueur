/**
 * Cas d'usage des calendriers et de leurs destinataires (étape 5c-1,
 * ADR 0016).
 *
 * - `listCalendars`, `readCalendar` : lectures sous RLS, copies scellées du
 *   titre transmises telles quelles au navigateur, qui les ouvre ;
 * - `createCalendar`, `renameCalendar`, `deleteCalendar` ;
 * - `addCalendarRecipient`, `removeCalendarRecipient`.
 *
 * Toutes les décisions (appareil vérifié, propriété, plafonds, révision,
 * ensemble exact des destinataires, destinataire = contact) sont prises par
 * les fonctions de la base (ADR 0015). Ces cas d'usage ajoutent ce que la base
 * ne peut pas faire : session et étape MFA, validation Zod (règle 13) et
 * compteur par IP `calendar_change` consommé AVANT chaque écriture (ADR 0016,
 * D6). Le titre en clair n'arrive jamais ici (règle 1).
 *
 * Aucun journal ici ne contient d'identifiant ni de contenu (règle 5) ; la
 * base journalise elle-même les événements des calendriers.
 */
import {
  calendarCreationInputSchema,
  calendarDeletionInputSchema,
  calendarIdSchema,
  calendarRecipientAdditionInputSchema,
  calendarRecipientRemovalInputSchema,
  calendarRenameInputSchema,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { checkSecondFactor } from '../../auth/application/mfa';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import type { ContactSummary } from '../../contacts/application/ports';
import type {
  CalendarDependencies,
  CalendarWriteResult,
  OwnedCalendar,
  OwnedCalendarDetail,
} from './ports';

/**
 * Refus communs à toutes les opérations : pas de session, étape MFA non
 * franchie, ou panne (état de la MFA illisible, compteur ou base qui ne
 * répond pas : refus fermé, sans détail).
 */
export type CalendarRefusal =
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'unavailable' };

/**
 * Session vérifiée et étape MFA satisfaite. Partagée avec les photos
 * (`item-management.ts`, étape 5c-2).
 * Pourquoi ici et pas seulement dans la page : une action serveur reste
 * appelable par POST sans afficher la page (même raison qu'en 3b-2, D3).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns La session, ou le refus à renvoyer.
 */
export async function requireCalendarSession(
  dependencies: Pick<CalendarDependencies, 'auth'>,
): Promise<{ readonly session: VerifiedSession } | CalendarRefusal> {
  const session = await dependencies.auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(dependencies.auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  return { session };
}

/**
 * Compte une tentative par IP (`calendar_change`), de façon atomique, AVANT
 * tout appel d'une fonction d'écriture. Partagé avec les photos (étape 5c-2).
 *
 * Pourquoi par IP seulement : le plafond par compte est tenu par la base
 * (50 calendriers, 30 destinataires ; pour les photos, 200 items par
 * calendrier et 300 envois par 24 h) ; ce compteur borne le martèlement de
 * l'API depuis une même adresse (1 000 par 24 h), pas l'usage. Un envoi de
 * photo en consomme quatre (création, deux dépôts, confirmation).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 */
export async function consumeCalendarAttempt(
  dependencies: Pick<CalendarDependencies, 'auth'>,
  context: RequestContext,
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      'calendar_change',
      'ip',
      dependencies.auth.hasher.hashAttemptSubject('ip', context.clientIp),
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

/** Résultat de la lecture des calendriers du compte. */
export type CalendarListOutcome =
  { readonly outcome: 'listed'; readonly calendars: readonly OwnedCalendar[] } | CalendarRefusal;

/**
 * Liste les calendriers actifs du compte, du plus récent au plus ancien.
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les calendriers (titres scellés), ou un refus.
 * @example
 * ```ts
 * const result = await listCalendars(await createCalendarDependencies());
 * ```
 */
export async function listCalendars(
  dependencies: CalendarDependencies,
): Promise<CalendarListOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const calendars = await dependencies.directory.listOwned(authorization.session);
  if (calendars === null) {
    return { outcome: 'unavailable' };
  }
  // Plus récent d'abord ; les dates ISO 8601 en UTC se comparent comme du texte.
  return {
    outcome: 'listed',
    calendars: [...calendars].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

/** Résultat de la lecture d'un calendrier. */
export type CalendarReadOutcome =
  | {
      readonly outcome: 'found';
      readonly detail: OwnedCalendarDetail;
      /** Contacts du compte, triés par pseudo (destinataires possibles). */
      readonly contacts: readonly ContactSummary[];
    }
  | { readonly outcome: 'not_found' }
  | CalendarRefusal;

/**
 * Lit un calendrier du compte, ses destinataires et les contacts du compte.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param calendarId - Identifiant tiré de l'URL (revalidé par Zod).
 * @returns Le calendrier, `not_found` (identifiant mal formé, calendrier
 *   absent, d'un autre compte ou supprimé : aucune distinction), ou un refus.
 * @example
 * ```ts
 * const result = await readCalendar(dependencies, params.calendarId);
 * ```
 */
export async function readCalendar(
  dependencies: CalendarDependencies,
  calendarId: unknown,
): Promise<CalendarReadOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = calendarIdSchema.safeParse(calendarId);
  if (!parsed.success) {
    return { outcome: 'not_found' };
  }
  const { session } = authorization;
  const [detail, overview] = await Promise.all([
    dependencies.directory.readOwned(session, parsed.data),
    dependencies.contacts.readOverview(session),
  ]);
  if (detail === null || overview === null) {
    return { outcome: 'unavailable' };
  }
  if (detail === 'not_found') {
    return { outcome: 'not_found' };
  }
  return {
    outcome: 'found',
    detail,
    contacts: [...overview.contacts].sort((a, b) => a.pseudo.localeCompare(b.pseudo)),
  };
}

/** Issue d'une écriture, telle que le client la voit. */
export type CalendarChangeOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: Exclude<CalendarWriteResult, 'done' | 'failed' | 'invalid_input'> }
  | CalendarRefusal;

/**
 * Traduit le résultat d'une écriture en issue pour le client.
 *
 * @param result - Résultat du port d'écriture.
 * @returns L'issue ; `failed` devient `unavailable` (refus fermé, sans détail).
 */
function toChangeOutcome(result: CalendarWriteResult): CalendarChangeOutcome {
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}

/**
 * Corps commun des écritures : session, MFA, Zod, compteur par IP, écriture.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param parse - Validation de la saisie (`undefined` si elle est refusée).
 * @param write - Écriture à effectuer avec la session et la saisie validée.
 * @returns L'issue renvoyée au client.
 */
async function runCalendarChange<T>(
  dependencies: CalendarDependencies,
  context: RequestContext,
  parse: () => T | undefined,
  write: (session: VerifiedSession, input: T) => Promise<CalendarWriteResult>,
): Promise<CalendarChangeOutcome> {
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
  return toChangeOutcome(await write(authorization.session, input));
}

/**
 * Crée un calendrier avec la copie du titre du propriétaire, scellée et
 * signée dans le navigateur.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, sealedTitle, titleSignature }` (base64url).
 * @returns `done`, ou un motif fermé (`invalid_input` aussi pour un
 *   identifiant déjà pris, `limit_reached` au-delà de 50 calendriers).
 * @example
 * ```ts
 * await createCalendar(dependencies, context, { calendarId, sealedTitle, titleSignature });
 * ```
 */
export async function createCalendar(
  dependencies: CalendarDependencies,
  context: RequestContext,
  input: unknown,
): Promise<CalendarChangeOutcome> {
  return runCalendarChange(
    dependencies,
    context,
    () => calendarCreationInputSchema.safeParse(input).data,
    (session, { calendarId, sealedTitle, titleSignature }) =>
      dependencies.writer.createCalendar(session, calendarId, { sealedTitle, titleSignature }),
  );
}

/**
 * Renomme un calendrier : la nouvelle révision et les copies du propriétaire
 * et de chaque destinataire actuel, scellées dans le navigateur.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, titleRevision, sealedTitle, titleSignature,
 *   recipients: [{ recipientId, sealedTitle, titleSignature }] }`.
 * @returns `done`, `stale` si la révision ou les destinataires ont changé
 *   (la page doit être rechargée), ou un autre motif fermé.
 * @example
 * ```ts
 * await renameCalendar(dependencies, context, renameInput);
 * ```
 */
export async function renameCalendar(
  dependencies: CalendarDependencies,
  context: RequestContext,
  input: unknown,
): Promise<CalendarChangeOutcome> {
  return runCalendarChange(
    dependencies,
    context,
    () => calendarRenameInputSchema.safeParse(input).data,
    (session, { calendarId, titleRevision, sealedTitle, titleSignature, recipients }) =>
      dependencies.writer.renameCalendar(
        session,
        calendarId,
        titleRevision,
        { sealedTitle, titleSignature },
        recipients,
      ),
  );
}

/**
 * Supprime un calendrier (suppression logique et définitive, sans
 * restauration ; la ligne est purgée par la maintenance horaire après 24 h,
 * ses fichiers dans l'heure suivante : étape 8a, ADR 0022, D2 et D3).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId }`.
 * @returns `done`, `not_found`, ou un autre motif fermé.
 * @example
 * ```ts
 * await deleteCalendar(dependencies, context, { calendarId });
 * ```
 */
export async function deleteCalendar(
  dependencies: CalendarDependencies,
  context: RequestContext,
  input: unknown,
): Promise<CalendarChangeOutcome> {
  return runCalendarChange(
    dependencies,
    context,
    () => calendarDeletionInputSchema.safeParse(input).data,
    (session, { calendarId }) => dependencies.writer.deleteCalendar(session, calendarId),
  );
}

/**
 * Ajoute un contact aux destinataires, avec sa copie du titre à la révision
 * actuelle. Le navigateur a déjà refusé un contact dont la clé a changé
 * (ADR 0016, D4) ; la base vérifie que c'est bien un contact.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, recipientId, titleRevision, sealedTitle,
 *   titleSignature }`.
 * @returns `done` (y compris s'il était déjà destinataire), ou un motif fermé.
 * @example
 * ```ts
 * await addCalendarRecipient(dependencies, context, additionInput);
 * ```
 */
export async function addCalendarRecipient(
  dependencies: CalendarDependencies,
  context: RequestContext,
  input: unknown,
): Promise<CalendarChangeOutcome> {
  return runCalendarChange(
    dependencies,
    context,
    () => calendarRecipientAdditionInputSchema.safeParse(input).data,
    (session, { calendarId, recipientId, titleRevision, sealedTitle, titleSignature }) =>
      dependencies.writer.addRecipient(session, calendarId, recipientId, titleRevision, {
        sealedTitle,
        titleSignature,
      }),
  );
}

/**
 * Retire un destinataire. Ses clés d'items disparaissent avec lui (trigger
 * de la base, ADR 0015).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `calendar_change`).
 * @param input - `{ calendarId, recipientId }`.
 * @returns `done`, `not_found`, ou un autre motif fermé.
 * @example
 * ```ts
 * await removeCalendarRecipient(dependencies, context, { calendarId, recipientId });
 * ```
 */
export async function removeCalendarRecipient(
  dependencies: CalendarDependencies,
  context: RequestContext,
  input: unknown,
): Promise<CalendarChangeOutcome> {
  return runCalendarChange(
    dependencies,
    context,
    () => calendarRecipientRemovalInputSchema.safeParse(input).data,
    (session, { calendarId, recipientId }) =>
      dependencies.writer.removeRecipient(session, calendarId, recipientId),
  );
}
