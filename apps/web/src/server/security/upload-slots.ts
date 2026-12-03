/**
 * Places d'envoi simultanées de fichiers chiffrés (étape 5c-2, relecture de
 * sécurité 5c-2, N2 ; budget en octets depuis la relecture vidéos, B1).
 *
 * Pourquoi : la route d'envoi garde en mémoire tout le fichier reçu, jusqu'à
 * 50 Mio pour une vidéo (ADR 0037). Le compteur par IP borne le NOMBRE de
 * requêtes sur 24 h, pas leur SIMULTANÉITÉ : des envois parallèles (depuis
 * plusieurs comptes ou adresses) pourraient épuiser la mémoire du serveur
 * (768 Mio pour le conteneur de l'alpha). Une place est donc prise AVANT de
 * lire le corps, et rendue à la fin.
 *
 * Plafonds par processus :
 * - 2 envois simultanés par compte (le navigateur en fait un à la fois), et
 *   64 Mio réservés au plus par compte : une vidéo et une photo, pas deux
 *   vidéos. Pourquoi (2e passe de la relecture, N1) : un compte malveillant
 *   qui enverrait lentement ne peut ainsi immobiliser qu'une part du budget
 *   commun ; la route borne aussi la durée de lecture d'un corps ;
 * - un budget de 160 Mio de corps en mémoire, tous envois confondus : la
 *   taille exacte annoncée de chaque fichier y est réservée. Trois vidéos de
 *   50 Mio, ou des dizaines de photos, passent ensemble ; au-delà, la route
 *   répond 429 et le navigateur réessaie plus tard. Même avec une copie de
 *   plus par le client de stockage, la mémoire des corps reste sous 320 Mio.
 *
 * Pourquoi un budget en octets plutôt qu'un nombre de places : avec des
 * fichiers de 25 à 50 Mio, un nombre fixe est soit trop prudent pour les
 * photos, soit dangereux pour les vidéos.
 *
 * Depuis l'étape 8a (ADR 0022, D4), le NOMBRE de dépôts est aussi borné par
 * compte sur 24 h (`media_upload`, tenu en base) ; ces places restent la
 * seule borne de la simultanéité.
 */

/** Place obtenue : à rendre une fois le dépôt terminé. */
export type ReleaseSlot = () => void;

/** Port : places d'envoi simultanées. */
export interface UploadSlots {
  /**
   * Prend une place pour un compte, et réserve la taille du fichier.
   *
   * @param accountId - Compte de la session.
   * @param bytes - Taille maximale du corps qui sera lu (entier positif).
   * @returns La fonction qui rend la place, ou `null` si aucune n'est libre
   *   ou si le budget (du compte ou commun) ne suffit pas.
   */
  acquire(accountId: string, bytes: number): ReleaseSlot | null;
}

/** Plafonds des places. */
export interface UploadSlotLimits {
  /** Envois simultanés d'un même compte. */
  readonly perAccount: number;
  /** Octets de corps réservés en même temps par un même compte. */
  readonly perAccountBytes: number;
  /** Octets de corps réservés en même temps, tous comptes confondus. */
  readonly totalBytes: number;
}

/** Plafonds retenus (voir l'en-tête). */
export const DEFAULT_UPLOAD_SLOT_LIMITS: UploadSlotLimits = {
  perAccount: 2,
  perAccountBytes: 64 * 1024 * 1024,
  totalBytes: 160 * 1024 * 1024,
};

/**
 * Crée un gestionnaire de places en mémoire (un par processus).
 *
 * @param limits - Plafonds.
 * @returns Le port `UploadSlots`.
 * @example
 * ```ts
 * const release = slots.acquire(session.userId, expectedSize);
 * if (release === null) return { outcome: 'throttled' };
 * try { await upload(); } finally { release(); }
 * ```
 */
export function createUploadSlots(
  limits: UploadSlotLimits = DEFAULT_UPLOAD_SLOT_LIMITS,
): UploadSlots {
  const perAccount = new Map<string, { slots: number; bytes: number }>();
  let reservedBytes = 0;
  return {
    acquire(accountId, bytes) {
      // Une taille invalide (NaN, négative, non entière) ne doit jamais
      // contourner le budget : refusée comme une place indisponible.
      if (!Number.isSafeInteger(bytes) || bytes < 1) {
        return null;
      }
      const used = perAccount.get(accountId) ?? { slots: 0, bytes: 0 };
      if (
        used.slots >= limits.perAccount ||
        used.bytes + bytes > limits.perAccountBytes ||
        reservedBytes + bytes > limits.totalBytes
      ) {
        return null;
      }
      reservedBytes += bytes;
      perAccount.set(accountId, { slots: used.slots + 1, bytes: used.bytes + bytes });
      let released = false;
      return () => {
        // Une place ne se rend qu'une fois, même si l'appelant se trompe.
        if (released) {
          return;
        }
        released = true;
        reservedBytes -= bytes;
        const held = perAccount.get(accountId) ?? { slots: 1, bytes };
        if (held.slots <= 1) {
          perAccount.delete(accountId);
        } else {
          perAccount.set(accountId, { slots: held.slots - 1, bytes: held.bytes - bytes });
        }
      };
    },
  };
}

/** Places partagées par toutes les requêtes de ce processus. */
let processSlots: UploadSlots | undefined;

/**
 * Places d'envoi du processus serveur.
 *
 * Pourquoi un état par processus : c'est la mémoire de CE processus que l'on
 * protège. Avec plusieurs instances, chacune a ses propres places ; aucune
 * n'a besoin de connaître les autres.
 *
 * @returns Le gestionnaire partagé.
 * @example
 * ```ts
 * const release = processUploadSlots().acquire(session.userId, expectedSize);
 * ```
 */
export function processUploadSlots(): UploadSlots {
  processSlots ??= createUploadSlots();
  return processSlots;
}
