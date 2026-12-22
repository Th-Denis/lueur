/**
 * Assemblage des dépendances des calendriers (étape 5c-1, ADR 0016) :
 * clients Supabase, dépendances d'authentification et lecture des contacts ;
 * et, depuis l'étape 5c-2 (ADR 0017), celles des photos (stockage, purges
 * après la réponse) ; depuis l'étape 6 (ADR 0018), celles de la livraison des
 * fichiers chiffrés (Edge Function de révélation) ; depuis l'étape 7a
 * (ADR 0019), celles de la vue destinataire ; depuis l'ADR 0038, celles du
 * marquage des cases vues (`createItemViewDependencies` : client
 * `service_role` créé pour cette seule écriture, jamais pour les lectures de
 * la vue destinataire).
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

import { getServerEnvironment } from '../../../server/config/environment';
import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { processUploadSlots } from '../../../server/security/upload-slots';
import { createAuthDependencies } from '../../auth/interface/composition';
import { createSupabaseContactDirectory } from '../../contacts/infrastructure/supabase-contacts';
import type { ItemDependencies } from '../application/item-ports';
import type { ItemViewDependencies } from '../application/item-views';
import type { RevealDependencies } from '../application/item-reveal';
import { createEdgeRevealer } from '../infrastructure/edge-revealer';
import type { CalendarDependencies } from '../application/ports';
import type { ReceivedDependencies } from '../application/received-calendars';
import { createSupabaseItemViewWriter } from '../infrastructure/supabase-item-views';
import { createSupabaseReceivedDirectory } from '../infrastructure/supabase-received';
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
 * Crée les dépendances de la vue destinataire (étape 7a) pour la requête
 * courante : lectures sous le JWT de l'utilisateur seulement (RLS), aucune
 * clé service_role.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await listReceivedCalendars(await createReceivedDependencies());
 * ```
 */
export async function createReceivedDependencies(): Promise<ReceivedDependencies> {
  const userClient = await createUserSupabaseClient();
  return {
    auth: await createAuthDependencies(),
    received: createSupabaseReceivedDirectory(userClient),
    contacts: createSupabaseContactDirectory(userClient),
  };
}

/**
 * Crée les dépendances du marquage des cases vues (ADR 0038, D1), pour
 * l'action serveur seulement : le client `service_role` n'appelle que
 * `public.mark_items_seen` et n'est jamais créé pour les lectures des pages
 * (relecture de sécurité ADR 0038, N3).
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await markItemsSeen(await createItemViewDependencies(), [itemId]);
 * ```
 */
export async function createItemViewDependencies(): Promise<ItemViewDependencies> {
  return {
    auth: await createAuthDependencies(),
    views: createSupabaseItemViewWriter(createServiceSupabaseClient()),
  };
}

/**
 * Crée les dépendances des cas d'usage des photos (étape 5c-2) pour la
 * requête courante.
 *
 * Pourquoi `after()` pour les purges : supprimer les fichiers d'une révision
 * remplacée ou d'un item retiré ne doit ni retarder ni faire échouer la
 * réponse ; une purge manquée est rattrapée par le nettoyage horaire des
 * fichiers orphelins (étape 8a, ADR 0022, D3).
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

/**
 * Crée les dépendances de la livraison des fichiers chiffrés (étape 6,
 * ADR 0018, D4) pour la requête courante : authentification, compteurs, et
 * l'adaptateur de l'Edge Function de révélation (jeton lu dans les cookies,
 * côté serveur seulement).
 *
 * Pourquoi la clé publique et non la clé service_role : l'Edge Function est
 * appelée AU NOM de l'utilisateur, avec le jeton de sa session ; c'est elle
 * qui détient la clé service_role pour la décision en base et la signature.
 * La passerelle exige la clé publique dans `apikey`. Le secret de l'appelant
 * (`LUEUR_REVEAL_CALLER_SECRET`, ADR 0052) prouve à la fonction que l'appel
 * vient du serveur du site.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await revealItemMedia(await createRevealDependencies(), context, params);
 * ```
 */
export async function createRevealDependencies(): Promise<RevealDependencies> {
  const environment = getServerEnvironment();
  return {
    auth: await createAuthDependencies(),
    revealer: createEdgeRevealer({
      supabaseUrl: environment.SUPABASE_URL,
      anonKey: environment.SUPABASE_ANON_KEY,
      callerSecret: environment.LUEUR_REVEAL_CALLER_SECRET,
      userClient: await createUserSupabaseClient(),
      fetch,
    }),
  };
}
