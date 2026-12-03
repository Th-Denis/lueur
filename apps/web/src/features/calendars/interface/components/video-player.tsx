'use client';

/**
 * Lecteur d'une vidéo courte déchiffrée (ADR 0037, D4) : élément `<video>`
 * natif, avec ses contrôles, sans son au départ et lu dans la page
 * (`playsInline`, pas de plein écran imposé sur iPhone).
 *
 * La source est une URL `blob:` de la vidéo déchiffrée en mémoire, révoquée
 * par l'appelant ; la CSP l'autorise (`media-src 'self' blob:`). Aucun
 * lecteur tiers (règle 9).
 *
 * Pourquoi un message plutôt qu'un lecteur vide : une vidéo HEVC n'est lue
 * que par les navigateurs dont l'appareil décode ce format (ADR 0037,
 * limites). L'erreur ne dit rien du fichier (règle 5).
 */
import { useState, type ReactNode } from 'react';

/** Message d'une vidéo que ce navigateur ne sait pas lire. */
export const VIDEO_UNPLAYABLE =
  'Ce navigateur ne sait pas lire cette vidéo (format HEVC) : ouvrez-la depuis Safari ou un autre appareil.';

/** Propriétés du lecteur. */
export interface VideoPlayerProps {
  /** URL `blob:` de la vidéo déchiffrée. */
  readonly url: string;
  /** Nom accessible du lecteur (« Vidéo du 24 décembre… »). */
  readonly label: string;
  /** Classe CSS de l'élément `<video>`. */
  readonly className?: string;
}

/**
 * Lecteur d'une vidéo déchiffrée.
 *
 * @param props - Voir `VideoPlayerProps`.
 * @returns Le lecteur, ou le message d'un format illisible.
 * @example
 * ```tsx
 * <VideoPlayer url={shown.url} label="Vidéo du 24 décembre 2026 à 08:00" />
 * ```
 */
export function VideoPlayer({ url, label, className }: VideoPlayerProps): ReactNode {
  const [unplayable, setUnplayable] = useState(false);
  if (unplayable) {
    return (
      <p className="auth-form__message auth-form__message--error" role="alert">
        {VIDEO_UNPLAYABLE}
      </p>
    );
  }
  return (
    <video
      className={className}
      src={url}
      aria-label={label}
      controls
      muted
      playsInline
      preload="metadata"
      // Pas de téléchargement proposé par le lecteur : la vidéo n'existe en
      // clair que dans cette page.
      controlsList="nodownload"
      onError={() => {
        setUnplayable(true);
      }}
    />
  );
}
