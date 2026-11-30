/**
 * Places d'envoi simultanées de fichiers chiffrés (étape 5c-2, relecture de
 * sécurité 5c-2, N2).
 *
 * Pourquoi : la route d'envoi garde en mémoire jusqu'à 25 Mio par requête.
 * Le compteur par IP borne le NOMBRE de requêtes sur 24 h, pas leur
 * SIMULTANÉITÉ : un compte qui ouvrirait des dizaines d'envois en parallèle
 * (depuis plusieurs adresses) pourrait épuiser la mémoire du serveur. Une
 * place est donc prise avant de lire le corps, et rendue à la fin.
 *
 * Plafonds par processus : 2 envois simultanés par compte (le navigateur en
 * fait un à la fois), 8 en tout, soit 200 Mio de corps au plus en mémoire.
 * Depuis l'étape 8a (ADR 0022, D4), le NOMBRE de dépôts est aussi borné par
 * compte sur 24 h (`media_upload`, tenu en base) ; ces places restent la
 * seule borne de la simultanéité.
 */

/** Place obtenue : à rendre une fois le dépôt terminé. */
export type ReleaseSlot = () => void;

/** Port : places d'envoi simultanées. */
export interface UploadSlots {
  /**
   * Prend une place pour un compte.
   *
   * @param accountId - Compte de la session.
   * @returns La fonction qui rend la place, ou `null` si aucune n'est libre.
   */
  acquire(accountId: string): ReleaseSlot | null;
}

/** Plafonds des places. */
export interface UploadSlotLimits {
  /** Envois simultanés d'un même compte. */
  readonly perAccount: number;
  /** Envois simultanés, tous comptes confondus. */
  readonly total: number;
}

/** Plafonds retenus (voir l'en-tête). */
export const DEFAULT_UPLOAD_SLOT_LIMITS: UploadSlotLimits = { perAccount: 2, total: 8 };

/**
 * Crée un gestionnaire de places en mémoire (un par processus).
 *
 * @param limits - Plafonds.
 * @returns Le port `UploadSlots`.
 * @example
 * ```ts
 * const release = slots.acquire(session.userId);
 * if (release === null) return { outcome: 'throttled' };
 * try { await upload(); } finally { release(); }
 * ```
 */
export function createUploadSlots(
  limits: UploadSlotLimits = DEFAULT_UPLOAD_SLOT_LIMITS,
): UploadSlots {
  const perAccount = new Map<string, number>();
  let total = 0;
  return {
    acquire(accountId) {
      const used = perAccount.get(accountId) ?? 0;
      if (total >= limits.total || used >= limits.perAccount) {
        return null;
      }
      total += 1;
      perAccount.set(accountId, used + 1);
      let released = false;
      return () => {
        // Une place ne se rend qu'une fois, même si l'appelant se trompe.
        if (released) {
          return;
        }
        released = true;
        total -= 1;
        const remaining = (perAccount.get(accountId) ?? 1) - 1;
        if (remaining <= 0) {
          perAccount.delete(accountId);
        } else {
          perAccount.set(accountId, remaining);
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
 * const release = processUploadSlots().acquire(session.userId);
 * ```
 */
export function processUploadSlots(): UploadSlots {
  processSlots ??= createUploadSlots();
  return processSlots;
}
