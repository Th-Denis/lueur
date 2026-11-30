/**
 * Assemblage des dépendances des calendriers (étape 5c-1, ADR 0016) :
 * clients Supabase, dépendances d'authentification et lecture des contacts.
 *
 * Pourquoi la lecture des contacts ici : la page d'un calendrier transmet au
 * navigateur les contacts du compte avec leur jeu de clés actif et leur
 * vérification enregistrée, pour qu'il scelle le titre et refuse une clé
 * changée (ADR 0016, D4). C'est la même lecture que « /contacts », sous le
 * même JWT et la même RLS.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import { createSupabaseContactDirectory } from '../../contacts/infrastructure/supabase-contacts';
import type { CalendarDependencies } from '../application/ports';
import {
  createSupabaseCalendarDirectory,
  createSupabaseCalendarWriter,
} from '../infrastructure/supabase-calendars';

/**
 * Crée les dépendances des cas d'usage des calendriers pour la requête
 * courante.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await listCalendars(await createCalendarDependencies());
 * ```
 */
export async function createCalendarDependencies(): Promise<CalendarDependencies> {
  const userClient = await createUserSupabaseClient();
  return {
    auth: await createAuthDependencies(),
    directory: createSupabaseCalendarDirectory(userClient),
    writer: createSupabaseCalendarWriter(createServiceSupabaseClient()),
    contacts: createSupabaseContactDirectory(userClient),
  };
}
