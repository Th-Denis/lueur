/**
 * Nom lisible d'un appareil web, tiré de l'en-tête `User-Agent`.
 *
 * Rôle : afficher dans la liste des appareils (étape 3d) un libellé que le
 * titulaire reconnaît (« Firefox sur Windows »), pour repérer un appareil
 * inconnu et le révoquer.
 *
 * Pourquoi un libellé grossier : l'en-tête vient du client et peut mentir ;
 * il ne sert qu'à l'affichage, jamais à une décision de sécurité. On n'en
 * garde que la famille du navigateur et du système (minimisation des données,
 * pas d'empreinte fine du navigateur).
 */

/** Familles de navigateurs reconnues, dans l'ordre de détection. */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

/** Familles de systèmes reconnues, dans l'ordre de détection. */
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/**
 * Déduit un nom d'appareil d'un `User-Agent`.
 *
 * @param userAgent - Valeur de l'en-tête, ou `null`.
 * @returns Un libellé de 1 à 64 caractères, sans caractère de contrôle
 *   (contrainte `devices_name_check`).
 * @example
 * ```ts
 * deviceNameFromUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0');
 * // 'Firefox sur Linux'
 * ```
 */
export function deviceNameFromUserAgent(userAgent: string | null): string {
  const text = (userAgent ?? '').slice(0, 512);
  const browser = BROWSERS.find(([pattern]) => pattern.test(text))?.[1] ?? 'Navigateur';
  const system = SYSTEMS.find(([pattern]) => pattern.test(text))?.[1];
  return system === undefined ? `${browser} web` : `${browser} sur ${system}`;
}
