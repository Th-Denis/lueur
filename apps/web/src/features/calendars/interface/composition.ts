/**
 * Assemblage des dépendances des calendriers (étape 5c-1, ADR 0016) :
 * clients Supabase, dépendances d'authentification et lecture des contacts ;
 * et, depuis l'étape 5c-2 (ADR 0017), celles des photos (stockage, purges
 * après la réponse).
 *
 * Pourquoi la lecture des contacts ici : la page d'un calendrier transmet au
 * navigateur les contacts du compte avec leur jeu de clés actif et leur
 * vérification enregistrée, pour qu'il scelle le titre et refuse une clé
 * changée (ADR 0016, D4). C'est la même lecture que « /contacts », sous le
 * même JWT et la même RLS.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { after } from 'next/server';

import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { processUploadSlots } from '../../../server/security/upload-slots';
import { createAuthDependencies } from '../../auth/interface/composition';
import { createSupabaseContactDirectory } from '../../contacts/infrastructure/supabase-contacts';
import type { ItemDependencies } from '../application/item-ports';
import type { CalendarDependencies } from '../application/ports';
import {
  createSupabaseCalendarDirectory,
  createSupabaseCalendarWriter,
} from '../infrastructure/supabase-calendars';
import {
  createSupabaseItemDirectory,
  createSupabaseItemWriter,
  createSupabaseMediaStore,
} from '../infrastructure/supabase-items';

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

/**
 * Crée les dépendances des cas d'usage des photos (étape 5c-2) pour la
 * requête courante.
 *
 * Pourquoi `after()` pour les purges : supprimer les fichiers d'une révision
 * remplacée ou d'un item retiré ne doit ni retarder ni faire échouer la
 * réponse ; une purge manquée est rattrapée par la réconciliation de
 * l'étape 8.
 *
 * Pourquoi des places d'envoi partagées par le processus et non créées par
 * requête : elles bornent les envois SIMULTANÉS, donc doivent survivre à la
 * requête qui les prend (relecture 5c-2, N2).
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await listItems(await createItemDependencies(), calendarId);
 * ```
 */
export async function createItemDependencies(): Promise<ItemDependencies> {
  const serviceClient = createServiceSupabaseClient();
  return {
    auth: await createAuthDependencies(),
    directory: createSupabaseItemDirectory(await createUserSupabaseClient()),
    writer: createSupabaseItemWriter(serviceClient),
    media: createSupabaseMediaStore(serviceClient),
    uploadSlots: processUploadSlots(),
    background: {
      schedule: (task) => {
        after(task);
      },
    },
  };
}
