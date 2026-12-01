'use client';

/**
 * Miniatures des photos du propriétaire, déchiffrées dans son navigateur
 * (ADR 0026, Conséquences ; même parcours que l'aperçu de l'étape 7a,
 * ADR 0019, D5) : téléchargement par la route de révélation, vérification de
 * SA propre signature (clé lue dans le coffre), déchiffrement avec son propre
 * accès (`ownerGrant`). L'Edge Function ne pose aucun gel pour l'expéditeur
 * (ADR 0018, D1) : afficher ses miniatures ne fige rien.
 *
 * Plafond (relecture 7a, N4, repris par l'ADR 0026, D3) : au plus 25
 * miniatures chargées D'OFFICE par affichage de la page (`auto`) ; au-delà,
 * la case montre une carte vide et la miniature n'est chargée qu'au tap,
 * quand l'édition du jour s'ouvre (`tap`, hors plafond : geste explicite).
 *
 * Une même miniature (item et révision) n'est demandée qu'une fois par
 * affichage. Les URL `blob:` sont révoquées quand leur révision disparaît de
 * la liste (remplacement, retrait) et au départ de la page ; une réponse
 * arrivée après le départ est révoquée aussitôt (relecture 7a, N2).
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { OwnedItem } from '../../../application/item-ports';
import type { OpenableItem } from '../../media-opening';
import { loadMedia } from '../media-loader';
import { useThumbnailBudget } from '../slot-door';

/** Mode d'une demande de miniature. */
export type ThumbnailMode = 'auto' | 'tap';

/** Miniatures d'une page. */
export interface OwnerThumbnails {
  /** URL `blob:` de la miniature d'un item, si elle est chargée. */
  readonly urlOf: (item: OwnedItem) => string | null;
  /** Demande la miniature d'un item prêt (sans effet si déjà demandée). */
  readonly request: (item: OwnedItem, mode: ThumbnailMode) => void;
}

/**
 * Clé d'une miniature : l'item ET sa révision (un remplacement en change).
 *
 * @param item - Item.
 * @returns La clé.
 */
function thumbnailKey(item: OwnedItem): string {
  return `${item.id}:${String(item.revision)}`;
}

/**
 * Item tel que les vérifications l'attendent, pour son propriétaire.
 *
 * Pourquoi `senderId: ownerId` : l'expéditeur attendu est le compte de la
 * session, jamais une valeur venue du serveur.
 *
 * @param ownerId - Compte de la session.
 * @param calendarId - Calendrier affiché.
 * @param item - Item prêt, avec l'accès du propriétaire.
 * @returns L'item à ouvrir, ou `null` s'il ne peut pas l'être (en attente,
 *   ou sans accès lisible).
 */
export function toOwnerOpenable(
  ownerId: string,
  calendarId: string,
  item: OwnedItem,
): OpenableItem | null {
  if (item.status !== 'ready' || item.ownerGrant === null) {
    return null;
  }
  return {
    id: item.id,
    calendarId,
    senderId: ownerId,
    revision: item.revision,
    revealLocal: item.revealLocal,
    mediaType: item.mediaType,
    photoHash: item.photoHash,
    thumbnailHash: item.thumbnailHash,
    grant: item.ownerGrant,
  };
}

/**
 * Miniatures des photos d'un calendrier, pour son propriétaire.
 *
 * @param ownerId - Compte de la session.
 * @param calendarId - Calendrier affiché.
 * @param items - Photos actuelles (les miniatures des révisions disparues
 *   sont révoquées).
 * @returns Lecture et demande des miniatures.
 * @example
 * ```ts
 * const thumbnails = useOwnerThumbnails(ownerId, calendarId, items);
 * ```
 */
export function useOwnerThumbnails(
  ownerId: string,
  calendarId: string,
  items: readonly OwnedItem[],
): OwnerThumbnails {
  const budget = useThumbnailBudget();
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Demandes déjà faites (référence : aucune ne doit provoquer de rendu, et
  // le double passage des effets en mode strict ne doit pas les doubler).
  const requested = useRef(new Set<string>());
  const mounted = useRef(true);
  // Dernières URL connues, pour les révoquer au départ de la page.
  const latest = useRef<ReadonlyMap<string, string>>(urls);
  // URL déjà révoquées (révision disparue) : jamais deux fois.
  const revoked = useRef(new Set<string>());
  useEffect(() => {
    latest.current = urls;
  }, [urls]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const url of latest.current.values()) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  // Révision remplacée ou photo retirée : sa miniature est révoquée. Son
  // entrée reste dans la table sans jamais être relue : la clé porte la
  // révision, qui ne revient pas (une révision ne fait que monter, un item
  // retiré ne réapparaît pas).
  useEffect(() => {
    const current = new Set(items.map(thumbnailKey));
    for (const [key, url] of urls) {
      if (!current.has(key) && !revoked.current.has(key)) {
        revoked.current.add(key);
        URL.revokeObjectURL(url);
      }
    }
  }, [items, urls]);

  const urlOf = useCallback((item: OwnedItem) => urls.get(thumbnailKey(item)) ?? null, [urls]);

  const request = useCallback(
    (item: OwnedItem, mode: ThumbnailMode): void => {
      const key = thumbnailKey(item);
      const openable = toOwnerOpenable(ownerId, calendarId, item);
      if (openable === null || requested.current.has(key)) {
        return;
      }
      // Plafond des chargements d'office ; une demande au tap passe toujours.
      if (mode === 'auto' && !budget.take()) {
        return;
      }
      requested.current.add(key);
      void loadMedia(ownerId, openable, 'thumbnail', 'self').then((result) => {
        if (result.status !== 'ok') {
          // Échec silencieux : la case garde sa carte vide ; l'aperçu de la
          // photo, dans l'édition du jour, dira l'erreur.
          return;
        }
        if (!mounted.current) {
          URL.revokeObjectURL(result.url);
          return;
        }
        setUrls((previous) => new Map(previous).set(key, result.url));
      });
    },
    [ownerId, calendarId, budget],
  );

  return { urlOf, request };
}
