'use client';

/**
 * Aperçu d'une photo ou d'une vidéo courte par son expéditeur (étape 7a,
 * ADR 0019, D5 ; vidéos : ADR 0037, D4).
 *
 * Bouton « Aperçu » : la photo est téléchargée par la même route que pour un
 * destinataire, puis ouverte avec l'accès de l'expéditeur (`ownerGrant`) et
 * sa propre clé de signature lue dans le coffre, par les mêmes vérifications
 * (`openItemMedia`). L'Edge Function ne pose aucun gel pour l'expéditeur
 * (ADR 0018, D1) : l'aperçu ne fige rien. Rien n'est chargé sans clic.
 *
 * Une ouverture réussie monte le plancher de révision local de l'expéditeur
 * pour cet item (`lueur:item-revision:v1`), comme chez un destinataire : le
 * serveur ne peut pas ensuite lui présenter une révision plus ancienne.
 *
 * Pour un item vidéo, l'aperçu est le lecteur natif (`VideoPlayer`) plutôt
 * qu'une image ; le choix suit le type retenu au chargement, celui de l'item
 * dont la signature vient d'être vérifiée.
 */
import type { MediaType } from '@lueur/core';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { OwnedItem } from '../../application/item-ports';
import { loadMedia, mediaErrorMessage } from './media-loader';
import { VideoPlayer } from './video-player';

/** Propriétés du composant. */
export interface OwnerPreviewProps {
  /** Compte de la session (l'expéditeur). */
  readonly ownerId: string;
  /** Calendrier de l'item. */
  readonly calendarId: string;
  /** Item prêt, avec l'accès de l'expéditeur. */
  readonly item: OwnedItem & { readonly ownerGrant: NonNullable<OwnedItem['ownerGrant']> };
  /**
   * Nom de la photo dans les noms accessibles, par exemple « photo du
   * 24 décembre 2026 à 08:00 » ou « photo 2 sur 3 du … » quand un jour en a
   * plusieurs (édition du jour, ADR 0026).
   */
  readonly photoName: string;
}

/** État de l'aperçu. */
type PreviewState =
  | { readonly state: 'idle' }
  | { readonly state: 'loading' }
  | {
      readonly state: 'shown';
      readonly url: string;
      /** Type de l'item déchiffré, retenu au chargement (relecture vidéo, N3). */
      readonly mediaType: MediaType;
    }
  | { readonly state: 'error'; readonly message: string };

/**
 * Aperçu d'une photo ou d'une vidéo envoyée : bouton, puis photo (ou
 * lecteur vidéo) en petit Polaroid avec un bouton de fermeture qui révoque
 * son URL `blob:`.
 *
 * @param props - Voir `OwnerPreviewProps`.
 * @returns Le bouton et, une fois chargé, le média.
 * @example
 * ```tsx
 * <OwnerPreview ownerId={ownerId} calendarId={calendarId} item={item} photoName="photo du 24 décembre 2026 à 08:00" />
 * ```
 */
export function OwnerPreview({
  ownerId,
  calendarId,
  item,
  photoName,
}: OwnerPreviewProps): ReactNode {
  const [preview, setPreview] = useState<PreviewState>({ state: 'idle' });
  // Composant encore affiché ? Une photo arrivée après le départ de la page
  // est révoquée aussitôt (relecture 7a, N2).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const shownUrl = preview.state === 'shown' ? preview.url : null;
  // L'URL blob: est révoquée dès que l'aperçu est fermé ou la ligne retirée.
  useEffect(
    () => () => {
      if (shownUrl !== null) {
        URL.revokeObjectURL(shownUrl);
      }
    },
    [shownUrl],
  );

  if (preview.state === 'shown') {
    return (
      <figure className="polaroid polaroid--small">
        {/* Lecteur ou image selon le type SIGNÉ de l'item (ADR 0037, N7). */}
        {preview.mediaType === 'video' ? (
          <VideoPlayer url={preview.url} label={`Aperçu de la ${photoName}`} />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- URL blob: d'une image déchiffrée
          <img src={preview.url} alt={`Aperçu de la ${photoName}`} />
        )}
        <button
          type="button"
          onClick={() => {
            setPreview({ state: 'idle' });
          }}
        >
          Fermer l’aperçu
        </button>
      </figure>
    );
  }
  return (
    <>
      <button
        type="button"
        className="button-secondary"
        disabled={preview.state === 'loading'}
        onClick={() => {
          setPreview({ state: 'loading' });
          void loadMedia(
            ownerId,
            {
              id: item.id,
              calendarId,
              // Contexte attendu par les vérifications : l'expéditeur est le
              // compte de la session, jamais une valeur venue du serveur.
              senderId: ownerId,
              revision: item.revision,
              revealLocal: item.revealLocal,
              mediaType: item.mediaType,
              photoHash: item.photoHash,
              thumbnailHash: item.thumbnailHash,
              grant: item.ownerGrant,
            },
            'photo',
            'self',
          ).then((result) => {
            if (!mounted.current) {
              if (result.status === 'ok') {
                URL.revokeObjectURL(result.url);
              }
              return;
            }
            setPreview(
              result.status === 'ok'
                ? { state: 'shown', url: result.url, mediaType: item.mediaType }
                : { state: 'error', message: mediaErrorMessage(result.status) },
            );
          });
        }}
      >
        {preview.state === 'loading' ? (
          'Chargement…'
        ) : (
          // Texte court à l'écran, nom complet pour les lecteurs d'écran.
          <>
            Aperçu<span className="sr-only"> de la {photoName}</span>
          </>
        )}
      </button>
      {preview.state === 'error' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {preview.message}
        </p>
      ) : null}
    </>
  );
}
