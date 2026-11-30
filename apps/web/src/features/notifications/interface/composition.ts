/**
 * Assemblage des dépendances des notifications (étape 7b-1, ADR 0020).
 *
 * - `createDispatchDependencies` : route interne du planificateur. Aucune
 *   session : la réservation passe par le client `service_role`, l'envoi par
 *   le même transport SMTP que les emails de sécurité.
 * - `createSettingsDependencies` : préférences, sous la session de
 *   l'utilisateur (lecture RLS) et une fonction `service_role` (écriture).
 *
 * Depuis l'étape 7b-2 (ADR 0021) :
 * - `vapidSigner` : émetteur VAPID de la configuration, créé une fois, ou
 *   `null` si le push est désactivé (variables absentes ou clés invalides) ;
 * - `createPushDispatchDependencies` : envoi des notifications push vides
 *   par le planificateur, ou `null` sans VAPID ;
 * - `createPushSettingsDependencies` : abonnement de cet appareil, sous la
 *   session de l'utilisateur.
 *
 * L'origine du faux service de push des e2e (`LUEUR_PUSH_TEST_ORIGIN`) est
 * transmise explicitement aux cas d'usage et à l'envoyeur, jamais lue par
 * eux : elle n'élargit la liste fermée que là où elle est passée.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { createVapidSigner, type VapidSigner } from '@lueur/crypto/server';

import { getServerEnvironment } from '../../../server/config/environment';
import { createPushSender } from '../../../server/notifications/push-sender';
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import {
  createSecurityMailer,
  type SecurityMailer,
} from '../../../server/notifications/security-mailer';
import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { DispatchDependencies, PushDispatchDependencies } from '../application/dispatch';
import type { PushSettingsDependencies } from '../application/push-settings';
import type { SettingsDependencies } from '../application/settings';
import {
  createSupabaseNotificationClaimer,
  createSupabaseNotificationSettingsStore,
  createSupabasePushEndpointDirectory,
  createSupabasePushSubscriptionStore,
} from '../infrastructure/supabase-notifications';

/**
 * Transport SMTP partagé par les passages du planificateur. Pourquoi : la
 * configuration est figée au démarrage (`getServerEnvironment` la met en
 * cache) ; recréer le transport à chaque passage n'apporterait rien.
 */
let sharedMailer: SecurityMailer | undefined;

/**
 * Crée les dépendances d'un passage du planificateur.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await dispatchEmailNotifications(await createDispatchDependencies());
 * ```
 */
export function createDispatchDependencies(): Promise<DispatchDependencies> {
  const environment = getServerEnvironment();
  return Promise.resolve({
    claimer: createSupabaseNotificationClaimer(createServiceSupabaseClient()),
    mailer: (sharedMailer ??= createSecurityMailer(environment)),
  });
}

/**
 * Crée les dépendances des préférences pour la requête courante.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await readNotificationSettings(await createSettingsDependencies());
 * ```
 */
export async function createSettingsDependencies(): Promise<SettingsDependencies> {
  return {
    auth: await createAuthDependencies(),
    settings: createSupabaseNotificationSettingsStore(
      await createUserSupabaseClient(),
      createServiceSupabaseClient(),
    ),
  };
}

/**
 * Émetteur VAPID partagé (clés lues et vérifiées une seule fois) :
 * `undefined` tant qu'il n'a pas été calculé, `null` si le push est
 * désactivé. Pourquoi en cache : la configuration est figée au démarrage, et
 * l'import de la clé et la vérification de l'appariement n'ont pas à être
 * refaits à chaque page ni à chaque passage.
 */
let sharedVapid: VapidSigner | null | undefined;

/** Site servi en local (tests e2e, développement). */
const LOCAL_SITE_FORM = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/;

/**
 * Émetteur VAPID de la configuration, ou `null` si le push est désactivé.
 *
 * Pourquoi un échec fermé sans exception : une clé VAPID invalide ne doit
 * pas rendre la page des notifications ni l'envoi des emails indisponibles ;
 * le push seul est coupé, et le défaut est signalé.
 *
 * @returns L'émetteur, ou `null` si le push n'est pas configuré ou si ses
 *   clés sont invalides ou non appariées (échec fermé et signalé : aucune
 *   notification push ne part).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const vapid = vapidSigner();
 * const publicKey = vapid?.publicKey; // à donner au navigateur
 * ```
 */
export function vapidSigner(): VapidSigner | null {
  if (sharedVapid === undefined) {
    const environment = getServerEnvironment();
    const publicKey = environment.LUEUR_VAPID_PUBLIC_KEY;
    const privateKey = environment.LUEUR_VAPID_PRIVATE_KEY;
    const subject = environment.LUEUR_VAPID_SUBJECT;
    if (publicKey === undefined || privateKey === undefined || subject === undefined) {
      sharedVapid = null;
    } else {
      try {
        sharedVapid = createVapidSigner({ publicKey, privateKey }, subject);
      } catch {
        // Clés mal formées ou non appariées : le push est désactivé (la page
        // ne le propose plus, la route n'envoie que les emails), signalé sans
        // aucune valeur (relecture des tests 7b-2).
        reportTechnicalEvent('error', 'server_configuration_invalid');
        sharedVapid = null;
      }
    }
  }
  return sharedVapid;
}

/**
 * Crée les dépendances de l'envoi des notifications push, ou `null` si le
 * push n'est pas configuré.
 *
 * @returns Les dépendances, ou `null`.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const push = createPushDispatchDependencies();
 * if (push !== null) await dispatchPushNotifications(push);
 * ```
 */
export function createPushDispatchDependencies(): PushDispatchDependencies | null {
  const vapid = vapidSigner();
  if (vapid === null) {
    return null;
  }
  const environment = getServerEnvironment();
  // Origine de test posée hors d'un site local : oubli de configuration,
  // signalé sans valeur (relecture 7b-2, N6). Elle ne peut joindre que
  // 127.0.0.1, mais n'a rien à faire sur l'hébergeur.
  if (
    environment.LUEUR_PUSH_TEST_ORIGIN !== undefined &&
    !LOCAL_SITE_FORM.test(environment.LUEUR_SITE_URL)
  ) {
    reportTechnicalEvent('warn', 'server_configuration_invalid');
  }
  const serviceClient = createServiceSupabaseClient();
  return {
    claimer: createSupabaseNotificationClaimer(serviceClient),
    directory: createSupabasePushEndpointDirectory(serviceClient),
    sender: createPushSender({
      vapid,
      testOrigin: getServerEnvironment().LUEUR_PUSH_TEST_ORIGIN,
      fetch: (input, init) => fetch(input, init),
      nowSeconds: () => Math.floor(Date.now() / 1000),
    }),
  };
}

/**
 * Crée les dépendances des abonnements push pour la requête courante.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await registerPushSubscription(await createPushSettingsDependencies(), context, input);
 * ```
 */
export async function createPushSettingsDependencies(): Promise<PushSettingsDependencies> {
  return {
    auth: await createAuthDependencies(),
    push: createSupabasePushSubscriptionStore(createServiceSupabaseClient()),
    testOrigin: getServerEnvironment().LUEUR_PUSH_TEST_ORIGIN,
    // Sans émetteur VAPID valide, aucun envoi n'aurait lieu : les actions
    // refusent d'enregistrer (relecture 7b-2, N8).
    enabled: vapidSigner() !== null,
  };
}
