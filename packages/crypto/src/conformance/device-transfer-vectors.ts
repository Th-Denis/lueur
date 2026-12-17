/**
 * Vecteurs d'interopérabilité du transfert des clés entre appareils
 * (ADR 0047) — valeurs FIGÉES, NE PAS MODIFIER.
 *
 * Produits une fois par libsodium-wrappers-sumo (web) à partir de paires
 * `crypto_kx` déterministes (graines remplies de 3 pour la cible, de 4 pour la
 * source) et des clés du destinataire de interop-inputs.ts ; la suite de
 * conformité vérifie que chaque plateforme (Node, navigateur, iOS, Android)
 * retrouve les mêmes clés publiques (transcription avec le compte
 * `INTEROP_INPUTS.recipientId`), le même code de confirmation et ouvre la
 * même enveloppe.
 *
 * Pourquoi un fichier à part de interop-vectors.ts : ce dernier n'est
 * régénéré qu'à une nouvelle version de format, et sa régénération changerait
 * toutes les enveloppes (nonces aléatoires). Les vecteurs du transfert sont
 * donc figés séparément, sans toucher aux anciens.
 */
export const DEVICE_TRANSFER_VECTORS = {
  /** Graine de la paire `crypto_kx` de la cible (32 octets à 3). */
  targetSeedByte: 3,
  /** Graine de la paire `crypto_kx` de la source (32 octets à 4). */
  sourceSeedByte: 4,
  /** Transfert de la transcription. */
  transferId: '0190f8f6-0000-7000-8000-00000000d7a5',
  /** Clé publique `crypto_kx` de la cible, attendue de la graine. */
  targetPublicKey: '85788f6e8c1818fd4314b841a87ffb91af60d95aa98338496cd17ba1cbf1532b',
  /** Clé publique `crypto_kx` de la source, attendue de la graine. */
  sourcePublicKey: '5fd61ddf41b10f75d39b50e9a30228c7fee22cc8afdb1780e48612babf8ebe11',
  /** Code de confirmation attendu des deux côtés. */
  confirmationCode: '063269',
  /** Enveloppe scellée par le web (clés du destinataire), à ouvrir par la cible. */
  envelope:
    '01dd4de823ae90631e1e3fa2178dce5c4a06ee253b7e8a44c142de41f8cda37108832027fa9c29afea08f29d927e43e60e7fccaf35d7a385e2d7922ab88a050680027ab47932543ae90b5a4c65e0d3a03f2c542a2099afbc69ba3117a3c1f83b0dfa06311fda7897ff58bd3dffea0d67b790ffaae706591b59a4231c0de93c8adcd696a0ff4cf55594a6a71007a47c17ab97607a2c895beb3b355fa2089b1dc2754154014aa4b22555',
} as const;
