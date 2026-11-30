'use client';

/**
 * Chargement d'une photo dans le navigateur (étape 7a, ADR 0019, D2 et D3) :
 * téléchargement borné du fichier chiffré, vérifications et déchiffrement
 * (`openMedia`), puis URL `blob:` à afficher.
 *
 * Le plancher de révision local (`lueur:item-revision:v1`) n'est monté
 * qu'après une ouverture réussie : un fichier forgé ne peut pas bloquer les
 * suivants. L'URL `blob:` est révoquée par l'appelant dès que l'image n'est
 * plus affichée ; les octets déchiffrés ne sont écrits nulle part ailleurs.
 */
import { fetchEnvelope } from '../envelope-fetch';
import { openMedia, type OpenableItem } from '../media-opening';
import { sharedItemRevisionMemory, withOwnerKeys } from './owner-keys';

/** Issue du chargement d'une photo. */
export type MediaLoadResult =
  | { readonly status: 'ok'; readonly url: string }
  /** Refus de vérification ou de déchiffrement : « photo illisible ». */
  | { readonly status: 'unreadable' }
  | { readonly status: 'throttled' | 'signed_out' | 'failed' };

/**
 * Télécharge, vérifie et déchiffre une photo ou sa miniature.
 *
 * @param userId - Compte qui ouvre (destinataire, ou expéditeur pour l'aperçu).
 * @param item - Item de la case affichée.
 * @param part - Photo ou miniature.
 * @param senderSigningPublicKey - Clé de signature de l'expéditeur, retenue
 *   après le contrôle local de vérification ; `self` pour l'aperçu de
 *   l'expéditeur, qui vérifie avec sa propre clé lue dans le coffre.
 * @returns L'URL `blob:` de l'image, ou un refus fermé.
 * @example
 * ```ts
 * const result = await loadMedia(userId, item, 'photo', signingKey);
 * ```
 */
export async function loadMedia(
  userId: string,
  item: OpenableItem,
  part: 'photo' | 'thumbnail',
  senderSigningPublicKey: Uint8Array | 'self',
): Promise<MediaLoadResult> {
  const download = await fetchEnvelope(item.id, part);
  if (download.status !== 'ok') {
    return download;
  }
  const memory = sharedItemRevisionMemory();
  let image: Uint8Array | null;
  try {
    image = await withOwnerKeys(userId, (crypto, keys) =>
      openMedia(crypto, {
        item,
        part,
        envelope: download.envelope,
        memberId: userId,
        memberKeys: keys,
        senderSigningPublicKey:
          senderSigningPublicKey === 'self' ? keys.signing.publicKey : senderSigningPublicKey,
        minimumRevision: memory.get(userId, item.id),
      }),
    );
  } catch {
    // Coffre ou libsodium indisponible : refus fermé.
    return { status: 'failed' };
  }
  if (image === null) {
    return { status: 'unreadable' };
  }
  // Seule une ouverture réussie (signature et empreinte vérifiées) fait monter
  // le plancher : un fichier forgé ne peut pas bloquer les révisions suivantes.
  memory.remember(userId, item.id, item.revision);
  // Copie sur un ArrayBuffer ordinaire, exigé par le constructeur de `Blob`
  // (le tampon rendu par libsodium peut être d'un autre type) ; l'original
  // est effacé aussitôt.
  const bytes = new Uint8Array(image);
  image.fill(0);
  // Les images sont ré-encodées en JPEG sur l'appareil de l'expéditeur
  // (ADR 0017) ; le type n'est qu'une indication pour l'affichage.
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  // `Blob` garde sa propre copie des octets : la copie de travail est effacée
  // à son tour, pour que seule la `Blob` détienne l'image (relecture 7a, N3).
  bytes.fill(0);
  return { status: 'ok', url: URL.createObjectURL(blob) };
}

/**
 * Message à afficher pour un chargement de photo refusé.
 *
 * Pourquoi des messages aussi peu détaillés : « illisible » couvre tous les
 * refus de vérification (signature, item ou calendrier inattendu, révision,
 * empreinte, déchiffrement) sans dire lequel, et `failed` ne distingue pas
 * « pas encore ouverte », « absente » et une panne (règle 5, ADR 0019, D2).
 * Aucun message ne contient d'identifiant, d'URL ni de contenu.
 *
 * @param status - Issue refusée renvoyée par `loadMedia` (tout sauf `ok`).
 * @returns Le message en français, destiné à l'utilisateur.
 * @example
 * ```ts
 * const result = await loadMedia(userId, item, 'photo', signingKey);
 * if (result.status !== 'ok') {
 *   setError(mediaErrorMessage(result.status));
 * }
 * ```
 */
export function mediaErrorMessage(status: Exclude<MediaLoadResult['status'], 'ok'>): string {
  switch (status) {
    case 'unreadable':
      return 'Cette photo est illisible : elle a peut-être été modifiée en chemin.';
    case 'throttled':
      return 'Trop de photos ouvertes aujourd’hui. Réessayez plus tard.';
    case 'signed_out':
      return 'Votre session a pris fin. Reconnectez-vous pour voir cette photo.';
    case 'failed':
      return 'Cette photo n’a pas pu être chargée. Réessayez dans un instant.';
  }
}
