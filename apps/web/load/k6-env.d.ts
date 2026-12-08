/**
 * Déclarations minimales de l'environnement k6 utilisé par `scenarios.ts`
 * (étape 8d-2, ADR 0044).
 *
 * Pourquoi des déclarations locales plutôt que le paquet `@types/k6` : seules
 * quelques fonctions de k6 servent ici ; les déclarer évite une dépendance de
 * plus (règle 9) tout en gardant le script vérifié par TypeScript. Le script
 * est exécuté par k6 (qui retire les types), jamais par Node ni Next.js.
 *
 * Référence : https://grafana.com/docs/k6/latest/javascript-api/
 */

/** Numéro de l'utilisateur virtuel (VU), à partir de 1. */
declare const __VU: number;

/** Numéro de l'itération en cours pour ce VU, à partir de 0. */
declare const __ITER: number;

/** Variables d'environnement passées à k6 (`-e NOM=valeur`). */
declare const __ENV: Readonly<Record<string, string | undefined>>;

/**
 * Lit un fichier, uniquement dans le contexte d'initialisation du script.
 *
 * @param path - Chemin du fichier, relatif au script.
 * @returns Son contenu texte.
 */
declare function open(path: string): string;

declare module 'k6' {
  /**
   * Vérifie des conditions sur une valeur ; chaque échec compte dans la
   * métrique `checks`.
   */
  export function check<T>(value: T, checks: Record<string, (value: T) => boolean>): boolean;
  /** Pause de l'utilisateur virtuel, en secondes. */
  export function sleep(seconds: number): void;
}

declare module 'k6/http' {
  /** Réponse HTTP (seuls les champs utilisés ici). */
  export interface RefinedResponse {
    readonly status: number;
    readonly timings: { readonly duration: number };
  }
  /** Paramètres d'une requête (seuls les champs utilisés ici). */
  export interface Params {
    readonly headers?: Record<string, string>;
    readonly redirects?: number;
    readonly tags?: Record<string, string>;
    readonly responseType?: 'none' | 'text' | 'binary';
  }
  const http: {
    get(url: string, params?: Params): RefinedResponse;
    post(url: string, body: ArrayBuffer | string, params?: Params): RefinedResponse;
  };
  export default http;
}

declare module 'k6/metrics' {
  /** Série de durées ou de valeurs (percentiles dans le résumé). */
  export class Trend {
    constructor(name: string, isTime?: boolean);
    add(value: number): void;
  }
  /** Compteur cumulé. */
  export class Counter {
    constructor(name: string);
    add(value: number): void;
  }
}

declare module 'k6/encoding' {
  const encoding: {
    /** Décode du base64 (variante « std ») en octets. */
    b64decode(input: string, variant: 'std', format: 'b'): ArrayBuffer;
  };
  export default encoding;
}

declare module 'k6/execution' {
  const exec: {
    /** Informations sur le scénario en cours. */
    readonly scenario: {
      /** Numéro de l'itération dans le scénario, unique sur toute la passe. */
      readonly iterationInTest: number;
    };
  };
  export default exec;
}
