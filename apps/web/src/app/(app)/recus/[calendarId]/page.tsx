/**
 * Ancienne adresse d'un calendrier reçu (étape 7a, ADR 0019) : depuis la vue
 * unifiée (ADR 0026, D1), elle renvoie vers `/recus?calendrier={id}`.
 *
 * Mêmes gardes que « /recus ». Pourquoi lire le calendrier avant de
 * rediriger : un identifiant mal formé, un calendrier absent, supprimé, ou
 * dont le compte n'est pas destinataire doivent donner la MÊME page 404
 * qu'avant, sans distinction (A01, IDOR) ; une redirection systématique
 * ferait de la vue unifiée le seul juge, et changerait la réponse observable.
 * La RLS reste seule juge de l'accès.
 */
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';

import { readReceivedCalendar } from '../../../../features/calendars/application/received-calendars';
import { createReceivedDependencies } from '../../../../features/calendars/interface/composition';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { startEarly } from '../../../../server/start-early';

/** Titre de l'onglet : générique, le titre réel n'est connu que du navigateur. */
export const metadata: Metadata = { title: 'Calendrier reçu · Lueur' };

/**
 * Erreur levée quand le calendrier ne peut pas être lu (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class ReceivedCalendarUnavailableError extends Error {
  public constructor() {
    super('Calendrier indisponible.');
    this.name = 'ReceivedCalendarUnavailableError';
  }
}

/** Propriétés de la page (paramètres de route asynchrones, Next.js 16). */
interface ReceivedCalendarPageProps {
  readonly params: Promise<{ readonly calendarId: string }>;
}

/**
 * Redirige vers la vue unifiée filtrée sur ce calendrier, ou 404.
 *
 * @param props - Paramètres de route.
 * @returns Jamais : redirige ou rend la page 404.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {ReceivedCalendarUnavailableError} si le calendrier ne peut pas être lu.
 */
export default async function ReceivedCalendarPage({
  params,
}: ReceivedCalendarPageProps): Promise<never> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  const { calendarId } = await params;
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  const received = startEarly(readReceivedCalendar(await createReceivedDependencies(), calendarId));
  await requireReadyPage();
  const result = await received;
  if (result.outcome === 'not_found') {
    notFound();
  }
  if (result.outcome !== 'found') {
    throw new ReceivedCalendarUnavailableError();
  }
  // Identifiant relu en base (UUID validé), jamais le texte brut de l'adresse.
  redirect(`/recus?calendrier=${result.detail.calendar.id}`);
}
