/**
 * Adresse IP du client, pour le verrou par IP et le journal de sécurité.
 *
 * Problème : Next.js ne fournit pas l'adresse du socket aux actions serveur.
 * Derrière le proxy de l'hébergeur, l'adresse réelle du client est dans
 * l'en-tête `X-Forwarded-For`, que chaque proxy COMPLÈTE : la dernière valeur
 * est celle qu'a vue le proxy le plus proche, les valeurs écrites avant le
 * premier proxy de confiance viennent du client et ne sont pas fiables.
 *
 * Règles :
 * - sans proxy de confiance (`LUEUR_TRUST_PROXY=false`), l'en-tête est ignoré
 *   (un client le choisirait librement) et toutes les requêtes partagent le
 *   sujet « unknown » : le verrou par IP devient global, ce qui est sûr (plus
 *   strict) mais ne convient qu'au développement. En production, la variable
 *   doit être donnée explicitement (voir config/environment.ts) ;
 * - avec N proxys de confiance (`LUEUR_TRUSTED_PROXY_HOPS`, 1 par défaut), on
 *   prend la N-ième valeur en partant de la fin : celle qu'a ajoutée le proxy
 *   de confiance le plus extérieur. La topologie de Scaleway reste à confirmer
 *   à l'étape 9 (relecture 3b, Q2) ;
 * - une IPv6 est ramenée à son préfixe /64 : un attaquant dispose en général
 *   d'un /64 entier, compter chaque adresse séparément le laisserait faire
 *   2^64 essais.
 */
import { isIP } from 'node:net';

/**
 * Sujet commun quand l'adresse du client est inconnue (pas de proxy de
 * confiance, en-tête absent ou valeur qui n'est pas une IP). Pourquoi un
 * sujet commun plutôt qu'aucun verrou : une requête sans IP exploitable ne
 * doit pas échapper au verrou par IP.
 */
export const UNKNOWN_CLIENT_IP = 'unknown';

/**
 * Développe une IPv6 en ses 8 groupes de 4 chiffres hexadécimaux.
 *
 * @param address - IPv6 valide (vérifiée par `isIP`), sans zone (`%eth0`).
 * @returns Les 8 groupes, en minuscules.
 */
function expandIpv6(address: string): string[] {
  const lower = address.toLowerCase();
  // Une IPv4 en fin d'adresse (« ::ffff:192.0.2.1 ») occupe deux groupes.
  const ipv4Tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  let text = lower;
  if (ipv4Tail !== undefined) {
    const octets = ipv4Tail.split('.').map(Number);
    const high = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const low = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    text = `${lower.slice(0, -ipv4Tail.length)}${high}:${low}`;
  }
  const [head = '', tail] = text.split('::');
  const headGroups = head === '' ? [] : head.split(':');
  const tailGroups = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
  return [...headGroups, ...Array<string>(missing).fill('0'), ...tailGroups].map((group) =>
    group.padStart(4, '0'),
  );
}

/**
 * Normalise une adresse IP en sujet de comptage.
 *
 * @param candidate - Adresse brute (issue de l'en-tête).
 * @returns L'IPv4 telle quelle, le préfixe /64 d'une IPv6 (« 2001:0db8:…::/64 »),
 *   ou `unknown` si la valeur n'est pas une adresse IP.
 * @example
 * ```ts
 * normalizeClientIp('[2001:db8:1:2:3:4:5:6]'); // '2001:0db8:0001:0002::/64'
 * normalizeClientIp('::ffff:192.0.2.1'); // '192.0.2.1'
 * ```
 */
export function normalizeClientIp(candidate: string): string {
  const address =
    candidate
      .trim()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  const version = isIP(address);
  if (version === 4) {
    return address;
  }
  if (version === 6) {
    const groups = expandIpv6(address);
    // IPv4 encapsulée (::ffff:a.b.c.d) : on compte l'IPv4 elle-même.
    if (groups.slice(0, 5).every((group) => group === '0000') && groups[5] === 'ffff') {
      const high = Number.parseInt(groups[6] ?? '0', 16);
      const low = Number.parseInt(groups[7] ?? '0', 16);
      return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
    }
    return `${groups.slice(0, 4).join(':')}::/64`;
  }
  return UNKNOWN_CLIENT_IP;
}

/**
 * Détermine le sujet IP d'une requête.
 *
 * @param forwardedFor - Valeur de l'en-tête `X-Forwarded-For`, ou `null`.
 * @param trustProxy - Vrai si un proxy de confiance pose cet en-tête.
 * @param trustedHops - Nombre de proxys de confiance qui complètent l'en-tête
 *   (1 par défaut) : l'adresse du client est la N-ième valeur en partant de
 *   la fin. Les valeurs plus à gauche viennent du client et sont ignorées.
 * @returns Le sujet IP normalisé, ou `unknown`.
 * @example
 * ```ts
 * resolveClientIp('198.51.100.9, 203.0.113.7', true); // '203.0.113.7'
 * resolveClientIp('198.51.100.9, 203.0.113.7, 10.0.0.2', true, 2); // '203.0.113.7'
 * ```
 */
export function resolveClientIp(
  forwardedFor: string | null,
  trustProxy: boolean,
  trustedHops = 1,
): string {
  if (!trustProxy || forwardedFor === null) {
    return UNKNOWN_CLIENT_IP;
  }
  const entry = forwardedFor.split(',').at(-trustedHops);
  return entry === undefined ? UNKNOWN_CLIENT_IP : normalizeClientIp(entry);
}
