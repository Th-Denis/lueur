/**
 * Schémas Zod des notifications, partagés par le web et le futur mobile : la
 * même validation des deux côtés (règle 13).
 *
 * - Préférence email (étape 7b-1, ADR 0020, D4) : `notificationSettingsSchema`.
 * - Web push (étape 7b-2, ADR 0021, D3) : liste fermée des services de push
 *   (`PUSH_SERVICE_HOSTS`, `PUSH_SERVICE_HOST_SUFFIXES`), contrôle d'une
 *   adresse d'abonnement (`isKnownPushServiceUrl`, `isAllowedPushEndpoint`)
 *   et entrées des actions (`pushEndpointInputSchema`,
 *   `pushSubscriptionSchema`).
 *
 * Pourquoi ici et non dans le serveur web : le navigateur revalide l'adresse
 * avant de l'envoyer, le serveur la vérifie à l'enregistrement puis à chaque
 * envoi, avec la même fonction. Le domaine SQL `private.push_endpoint` répète
 * la liste en défense en profondeur : ajouter un service exige de modifier
 * les deux ensemble (docs/DATA_MODEL.md, « Abonnements web push »).
 *
 * Aucune cryptographie ici : seulement des formes de texte.
 */
import { z } from 'zod';

/**
 * Entrée du réglage des notifications : un seul booléen, rien d'autre
 * (`strict` : une identité glissée dans le corps est refusée).
 */
export const notificationSettingsSchema = z.object({ notifyByEmail: z.boolean() }).strict();

/** Réglage validé. */
export type NotificationSettingsInput = z.infer<typeof notificationSettingsSchema>;

/**
 * Services de push des navigateurs (étape 7b-2, ADR 0021, D3) : seuls hôtes
 * auxquels le serveur accepte d'envoyer une notification. Pourquoi une liste
 * fermée : l'adresse d'un abonnement est fournie par le navigateur, et le
 * serveur y envoie une requête ; sans liste, ce serait une SSRF.
 */
export const PUSH_SERVICE_HOSTS: readonly string[] = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
];

/**
 * Suffixes de domaine acceptés (sous-domaines des services d'Apple et de
 * Microsoft, dont l'hôte varie selon l'appareil). Le point initial est
 * voulu : `.push.apple.com` accepte `web.push.apple.com`, jamais
 * `evilpush.apple.com` ni `push.apple.com.example`.
 */
export const PUSH_SERVICE_HOST_SUFFIXES: readonly string[] = [
  '.push.apple.com',
  '.notify.windows.com',
];

/**
 * Forme d'une adresse d'abonnement : `https`, hôte en minuscules sans port ni
 * identifiants, chemin sans espace. Lue par expression régulière plutôt que
 * par `URL`, dont l'implémentation est incomplète sous React Native.
 *
 * Pourquoi si strict : l'hôte capturé (groupe 1) est celui que la liste
 * fermée compare. L'expression est ancrée et l'hôte doit être suivi de la
 * fin ou d'un `/` : `https://fcm.googleapis.com@evil.example/`,
 * `https://fcm.googleapis.com:8443/` ou `https://fcm.googleapis.com.evil/`
 * ne passent pas. Le chemin est limité à l'ASCII visible (0x21 à 0x7E) :
 * aucune espace, aucun caractère de contrôle, rien d'unicode.
 */
const PUSH_ENDPOINT_FORM =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(\/[\x21-\x7e]*)?$/;

/**
 * Longueur maximale d'une adresse d'abonnement (le domaine
 * `private.push_endpoint` impose la même). Les adresses réelles font
 * quelques centaines de caractères.
 */
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

/**
 * Dit si une adresse vise un service de push connu (liste fermée, ADR 0021,
 * D3). Ne lève jamais : toute forme inattendue donne `false`.
 *
 * @param endpoint - Adresse fournie par le navigateur.
 * @returns `true` pour `https://<hôte connu>/…`.
 * @example
 * ```ts
 * isKnownPushServiceUrl('https://fcm.googleapis.com/fcm/send/abc'); // true
 * isKnownPushServiceUrl('https://fcm.googleapis.com.evil.example/'); // false
 * ```
 */
export function isKnownPushServiceUrl(endpoint: string): boolean {
  // Longueur d'abord : l'expression régulière ne lit jamais un texte démesuré.
  if (endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
    return false;
  }
  const host = PUSH_ENDPOINT_FORM.exec(endpoint)?.[1];
  if (host === undefined) {
    return false;
  }
  // Égalité exacte sur un hôte connu, ou suffixe à point initial.
  return (
    PUSH_SERVICE_HOSTS.includes(host) ||
    PUSH_SERVICE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

/**
 * Entrée d'un abonnement push limitée aux vrais services de push (sans
 * l'exception des tests e2e). `strict` : aucun autre champ accepté.
 * Les actions du serveur web utilisent `pushEndpointInputSchema` puis
 * `isAllowedPushEndpoint`, qui tient compte de l'origine de test.
 */
export const pushSubscriptionSchema = z
  .object({ endpoint: z.string().refine(isKnownPushServiceUrl) })
  .strict();

/**
 * Dit si une adresse peut recevoir un envoi : service de push connu, ou
 * adresse sous l'origine du faux service des tests e2e quand le serveur en
 * configure une (`http://127.0.0.1[:port]`, ADR 0021, D3).
 *
 * Pourquoi seulement `127.0.0.1` : le faux service ne peut alors joindre que
 * la machine elle-même ; une origine mal posée ne peut pas ouvrir une SSRF
 * vers un hôte du réseau. Cette origine ne doit jamais être configurée sur
 * l'hébergeur (`LUEUR_PUSH_TEST_ORIGIN`, voir SECURITY.md).
 *
 * @param endpoint - Adresse.
 * @param testOrigin - Origine du faux service des tests, ou `undefined`.
 * @returns `true` si l'adresse est permise ; ne lève jamais.
 * @example
 * ```ts
 * isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc', undefined); // true
 * isAllowedPushEndpoint('http://127.0.0.1:3198/push/x', 'http://127.0.0.1:3198'); // true
 * isAllowedPushEndpoint('http://127.0.0.1:3198/push/x', undefined); // false
 * ```
 */
export function isAllowedPushEndpoint(endpoint: string, testOrigin: string | undefined): boolean {
  if (isKnownPushServiceUrl(endpoint)) {
    return true;
  }
  // L'origine de test est revérifiée ici, même si la configuration l'a déjà
  // validée : cette fonction ne fait confiance à aucun appelant.
  if (testOrigin === undefined || !/^http:\/\/127\.0\.0\.1(:\d{1,5})?$/.test(testOrigin)) {
    return false;
  }
  // Préfixe exact (origine puis « / »), puis chemin en ASCII visible : aucune
  // expression construite à partir d'une valeur.
  const prefix = `${testOrigin}/`;
  return (
    endpoint.length <= MAX_PUSH_ENDPOINT_LENGTH &&
    endpoint.startsWith(prefix) &&
    /^[\x21-\x7e]*$/.test(endpoint.slice(prefix.length))
  );
}

/**
 * Entrée des actions d'abonnement et de désabonnement : l'adresse seule
 * (`strict` : ni compte ni session glissés dans le corps), bornée en taille,
 * validée ensuite par `isAllowedPushEndpoint`. Pourquoi deux temps : l'origine
 * de test est une donnée de configuration du serveur, qu'un schéma statique
 * ne connaît pas.
 */
export const pushEndpointInputSchema = z
  .object({ endpoint: z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH) })
  .strict();
