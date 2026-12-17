/**
 * Remise du kit de secours à l'utilisateur (ADR 0046) : partage du fichier
 * sur mobile, téléchargement sur ordinateur.
 *
 * Pourquoi le partage sur mobile : sur iPhone, une application installée
 * (écran d'accueil) ne sait pas télécharger un fichier créé dans la page ; la
 * feuille de partage du système, elle, propose « Enregistrer dans Fichiers »,
 * l'impression ou l'envoi vers un gestionnaire de mots de passe. Sur
 * ordinateur, la feuille de partage (Windows, macOS) dérouterait : le
 * téléchargement habituel est plus clair.
 *
 * Règle 1 : le fichier ne passe par aucun serveur. Le partage le confie au
 * système ; le téléchargement passe par une adresse `blob:` locale, révoquée
 * aussitôt le clic donné. Rien n'est journalisé.
 */
import { RECOVERY_KIT_FILENAME } from '@lueur/core';

/**
 * Issue de la remise :
 * - `shared` : feuille de partage terminée (l'utilisateur a choisi une cible) ;
 * - `downloaded` : téléchargement lancé ;
 * - `cancelled` : feuille de partage fermée sans choix.
 */
export type RecoveryKitSaveOutcome = 'shared' | 'downloaded' | 'cancelled';

/**
 * Indique si l'appareil est tactile (pointeur grossier) : téléphone ou
 * tablette, où le partage est préféré au téléchargement.
 *
 * @returns `true` sur un appareil tactile.
 */
function isTouchDevice(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Télécharge un fichier par une adresse `blob:` locale.
 *
 * @param file - Fichier à télécharger.
 */
/** Délai avant de révoquer l'adresse `blob:` du téléchargement. */
const REVOKE_DELAY_MS = 60_000;

function download(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  // Révocation différée : certains navigateurs (Firefox, anciens Safari)
  // lisent l'adresse après le clic, et une révocation immédiate annulerait le
  // téléchargement (relecture ADR 0046, N5). Une minute suffit, puis le
  // fichier n'est plus joignable depuis la page.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, REVOKE_DELAY_MS);
}

/**
 * Remet le kit de secours à l'utilisateur.
 *
 * @param pdf - Octets du PDF (voir `buildRecoveryKitPdf`).
 * @returns L'issue ; jamais d'exception (une erreur de partage se replie sur
 *   le téléchargement).
 * @example
 * ```ts
 * const outcome = await saveRecoveryKit(buildRecoveryKitPdf(content));
 * ```
 */
export async function saveRecoveryKit(pdf: Uint8Array): Promise<RecoveryKitSaveOutcome> {
  const file = new File([pdf as BlobPart], RECOVERY_KIT_FILENAME, { type: 'application/pdf' });
  if (
    isTouchDevice() &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [file] })
  ) {
    try {
      await navigator.share({ files: [file], title: 'Kit de secours Lueur' });
      return 'shared';
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return 'cancelled';
      }
      // Partage refusé (geste perdu, cible indisponible) : téléchargement.
    }
  }
  download(file);
  return 'downloaded';
}
