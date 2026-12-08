/**
 * Logo des emails envoyés par le serveur web (ADR 0041, D2 révisée).
 *
 * Rôle : fournir l'icône du site (`public/icons/icon-192.png`, carré rouge
 * sapin et case entrouverte) en pièce jointe intégrée (`cid:`), affichée en
 * tête des emails par `email-layout.ts`.
 *
 * Pourquoi une pièce jointe intégrée plutôt que le logo dessiné en cellules de
 * tableau : le dessin s'affichait mal dans plusieurs messageries (retour de
 * Thibaut du 2026-12-08). Une image `cid:` voyage DANS le message : rien
 * n'est chargé à l'ouverture (pas de requête vers lueur.photo ni vers un
 * tiers, donc aucun signal de lecture), et les messageries l'affichent sans
 * demander d'autoriser les images.
 *
 * Pourquoi en base64 dans le code plutôt que lu sur le disque : l'image du
 * conteneur ne garantit pas la présence de `public/` à côté du serveur, et
 * une lecture de fichier à chaque envoi ajouterait un cas d'échec. 192 pixels
 * affichés en 36 : net sur les écrans haute densité, 2,6 Ko seulement.
 *
 * Fichier généré depuis `apps/web/public/icons/icon-192.png` ; à régénérer
 * si l'icône change (le test `email-logo.test.ts` compare les octets).
 */

/** Identifiant de contenu (`Content-ID`) du logo, référencé par `cid:`. */
export const EMAIL_LOGO_CID = 'logo@lueur.photo';

/** Icône du site en PNG 192×192, encodée en base64. */
export const EMAIL_LOGO_PNG_BASE64 =
  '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';
