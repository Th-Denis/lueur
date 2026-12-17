'use client';

/**
 * Contenu d'une case de la grille du propriétaire (ADR 0026, Conséquences),
 * purement visuel (la grille le cache aux lecteurs d'écran ; le nom
 * accessible de la case dit la date et le contenu) :
 *
 * - aucune photo : un « + » discret, visible au survol ou au focus ;
 * - une photo : sa miniature, déchiffrée dans le navigateur ;
 * - plusieurs photos : des cartes miniatures empilées (2 ou 3, décalées et
 *   légèrement pivotées), la photo du dessus visible, et un badge « ×N » ;
 * - vidéo courte sur le dessus (ADR 0037, D4) : pictogramme « vidéo » sur
 *   sa miniature (décoratif) ; la miniature est un JPEG comme pour une photo ;
 * - photo figée : petit cadenas ; envoi inachevé : carte en pointillés ;
 * - photo qui a reçu une réaction : pastille (ADR 0036, D4), décorative ; le
 *   nom accessible de la case le dit (« avec des réactions »).
 *
 * La miniature du dessus est demandée D'OFFICE (`auto`), dans le plafond de
 * 25 par affichage ; au-delà, la carte reste vide jusqu'au tap.
 */
import { useEffect, type ReactNode } from 'react';

import { EyeIcon, VideoIcon } from '../../../../../ui/icons';

import type { OwnedItem } from '../../../application/item-ports';
import { stackDepth } from './owner-days';
import type { OwnerThumbnails } from './use-owner-thumbnails';

/** Propriétés du contenu d'une case. */
export interface OwnerDayCellProps {
  /** Photos du jour, par heure d'ouverture (peut être vide). */
  readonly items: readonly OwnedItem[];
  /** Miniatures de la page. */
  readonly thumbnails: OwnerThumbnails;
  /** Une photo du jour a reçu une réaction (ADR 0036) : pastille. */
  readonly reacted?: boolean;
}

/**
 * Photo montrée sur le dessus : la première dont une miniature peut être
 * ouverte, sinon la première du jour.
 *
 * Pourquoi préférer une photo prête : une photo en attente n'a pas encore de
 * fichier à montrer ; la pile garde ainsi une vraie miniature sur le dessus.
 *
 * @param items - Photos du jour (peut être vide).
 * @returns La photo du dessus, ou `undefined` si le jour n'a aucune photo.
 */
function topItemOf(items: readonly OwnedItem[]): OwnedItem | undefined {
  return items.find((item) => item.status === 'ready' && item.ownerGrant !== null) ?? items[0];
}

/**
 * Contenu visuel d'une case.
 *
 * @param props - Voir `OwnerDayCellProps`.
 * @returns Le contenu.
 * @example
 * ```tsx
 * <OwnerDayCell items={dayItems} thumbnails={thumbnails} />
 * ```
 */
export function OwnerDayCell({ items, thumbnails, reacted = false }: OwnerDayCellProps): ReactNode {
  const top = topItemOf(items);
  const { request } = thumbnails;
  useEffect(() => {
    if (top !== undefined) {
      request(top, 'auto');
    }
  }, [top, request]);

  if (top === undefined) {
    return <span className="owner-cell__add">+</span>;
  }
  const url = thumbnails.urlOf(top);
  const anyFrozen = items.some((item) => item.frozen);
  const anyPending = items.some((item) => item.status === 'pending');
  const topCard = (
    <span
      className={
        top.status === 'pending'
          ? 'photo-card photo-card--top photo-card--pending'
          : 'photo-card photo-card--top'
      }
    >
      {url === null ? null : (
        // eslint-disable-next-line @next/next/no-img-element -- URL blob: d'une image déchiffrée
        <img src={url} alt="" />
      )}
      {/* Vidéo courte (ADR 0037) : pictogramme sur la miniature. */}
      {top.mediaType === 'video' ? (
        <span className="photo-card__video" aria-hidden="true">
          <VideoIcon />
        </span>
      ) : null}
    </span>
  );
  if (items.length === 1) {
    return (
      <span className="owner-cell owner-cell--single">
        {topCard}
        {anyFrozen ? <FrozenMark /> : null}
        {reacted ? <span className="owner-cell__reaction" aria-hidden="true" /> : null}
      </span>
    );
  }
  const depth = stackDepth(items.length);
  return (
    <span className={`owner-cell owner-cell--stack photo-stack photo-stack--${String(depth)}`}>
      {depth === 3 ? <span className="photo-card photo-card--back2" /> : null}
      <span
        className={
          anyPending
            ? 'photo-card photo-card--back1 photo-card--pending'
            : 'photo-card photo-card--back1'
        }
      />
      {topCard}
      <span className="photo-stack__badge">×{items.length}</span>
      {anyFrozen ? <FrozenMark /> : null}
      {reacted ? <span className="owner-cell__reaction" aria-hidden="true" /> : null}
    </span>
  );
}

/**
 * Marque « figée » d'une case : un œil (déjà vue par un destinataire, donc
 * plus modifiable). Pourquoi un œil et non un cadenas : le cadenas dit
 * « à venir » partout ailleurs dans l'app (ADR 0048). Décorative : l'état est
 * dit par le libellé de la case et par l'éditeur du jour.
 *
 * @returns La pastille.
 */
function FrozenMark(): ReactNode {
  return (
    <span className="photo-seen owner-cell__seen" aria-hidden="true">
      <EyeIcon size="0.8rem" />
    </span>
  );
}
