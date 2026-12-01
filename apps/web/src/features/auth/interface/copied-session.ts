/**
 * Session copiée d'un autre contexte (ADR 0031) : valeur fixe du paramètre
 * `?app=` de « /connexion », qui affiche l'avis « connectez-vous une première
 * fois dans l'app ». Module à part : un fichier `'use server'` ne peut
 * exporter que des actions.
 */

/** Valeur de `?app=` après `leaveCopiedSessionAction`. */
export const COPIED_SESSION_NOTICE = 'nouvel-appareil';
