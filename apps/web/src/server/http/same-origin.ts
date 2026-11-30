/**
 * Contrôle d'origine des routes serveur qui modifient des données (étape
 * 5c-2, ADR 0017).
 *
 * Pourquoi : les actions serveur de Next.js comparent déjà l'en-tête `Origin`
 * à l'hôte de la requête (protection CSRF native) ; une route serveur
 * (`route.ts`) n'a pas cette protection. La route d'envoi des fichiers
 * chiffrés applique donc la même règle, plus stricte : `Origin` obligatoire,
 * et `Sec-Fetch-Site`, quand le navigateur l'envoie, doit valoir
 * `same-origin`. Les cookies de session sont déjà `SameSite=Lax` : c'est une
 * seconde barrière.
 */

/** Lecture d'en-têtes (sous-ensemble de `Headers`). */
export interface HeaderReader {
  /**
   * Lit un en-tête.
   *
   * @param name - Nom de l'en-tête (insensible à la casse pour `Headers`).
   * @returns Sa valeur, ou `null` s'il est absent.
   */
  get(name: string): string | null;
}

/**
 * Dit si une requête vient d'une page de notre propre origine.
 *
 * @param headers - En-têtes de la requête.
 * @returns `true` si `Origin` existe et désigne le même hôte que la requête
 *   (`X-Forwarded-Host` derrière un mandataire, `Host` sinon), et si
 *   `Sec-Fetch-Site` est absent ou vaut `same-origin`.
 * @example
 * ```ts
 * if (!isSameOriginRequest(request.headers)) return new Response(null, { status: 403 });
 * ```
 */
export function isSameOriginRequest(headers: HeaderReader): boolean {
  // `Sec-Fetch-Site` est posé par le navigateur et ne peut pas être forgé par
  // une page ; absent (navigateur ancien), on s'en remet à `Origin`.
  const fetchSite = headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return false;
  }
  const origin = headers.get('origin');
  // « null » : origine opaque (bac à sable, redirection) — refusée.
  if (origin === null || origin === 'null') {
    return false;
  }
  // Premier hôte de la liste : celui que le premier mandataire a reçu, comme
  // le fait Next.js pour les actions serveur.
  const forwardedHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host =
    forwardedHost !== undefined && forwardedHost !== '' ? forwardedHost : headers.get('host');
  if (host === null || host === '') {
    return false;
  }
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
