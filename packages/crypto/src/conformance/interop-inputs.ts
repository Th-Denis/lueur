/**
 * Entrées fixes des vecteurs d'interopérabilité de @lueur/crypto.
 *
 * Données entièrement fictives et publiques : graines de clés de test, texte
 * tenant lieu de photo, phrase de récupération de démonstration. Elles ne
 * servent qu'à vérifier que toutes les plateformes produisent et lisent les
 * mêmes octets ; aucune ne doit jamais être utilisée pour un vrai compte.
 */
import { fromHex } from '../bytes';

/**
 * Entrées fixes partagées par le générateur de vecteurs
 * (`generate-interop-vectors.test.ts`) et la suite de conformité.
 *
 * Pourquoi `as const` : toute modification d'une entrée change les vecteurs
 * figés ; le type littéral rend ces valeurs immuables pour le compilateur.
 * Modifier une entrée impose de régénérer les vecteurs (nouvelle version de
 * format uniquement, ADR 0007).
 */
export const INTEROP_INPUTS = {
  /** Graine des clés de l'expéditeur fictif (32 octets 0x01). */
  senderSeed: new Uint8Array(32).fill(1),
  /** Graine des clés du destinataire fictif (32 octets 0x02). */
  recipientSeed: new Uint8Array(32).fill(2),
  /** Identifiant de l'expéditeur fictif. */
  senderId: '0190f8f6-0000-7000-8000-0000000000aa',
  /** Identifiant du destinataire fictif. */
  recipientId: '0190f8f6-0000-7000-8000-0000000000bb',
  /** Contenu tenant lieu de photo. */
  photoText: 'Photo de test Lueur — 1er décembre',
  /** Contenu tenant lieu de miniature. */
  thumbnailText: 'Miniature de test Lueur',
  /** Champs de l'item fictif (hors contenus et empreintes). */
  item: {
    itemId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b',
    revision: 2,
    calendarId: '0190f8f6-0000-7000-8000-000000000001',
    senderId: '0190f8f6-0000-7000-8000-0000000000aa',
    revealLocal: '2026-12-01T00:00:00',
    mediaType: 'photo',
  },
  /** Phrase de récupération de démonstration (accentuée, pour tester la normalisation). */
  recoveryPhrase:
    'abaisser académie comédie déjeuner éclore émotion étagère félin hygiène métal pièce région',
  /** Sel fixe pour le vecteur Argon2id (16 octets). */
  argon2idSalt: fromHex('0f0e0d0c0b0a09080706050403020100'),
} as const;
