/**
 * Schémas Zod de la gestion des appareils (étape 3d).
 *
 * Appliqués côté client (formulaires) ET côté serveur (actions serveur),
 * règle 13. Les décisions de sécurité (appareil vérifié, authentification
 * récente, `aal2`) sont prises par la base, jamais par ces schémas : ils ne
 * font que borner la forme des entrées.
 */
import { z } from 'zod';

import { currentPasswordSchema, totpCodeSchema } from '../auth/schemas';

/**
 * Identifiant d'un appareil (`public.devices.id`, UUID v7).
 *
 * Pourquoi `z.uuid()` et non une version précise : la base reste seule juge
 * de l'existence et de la propriété de l'appareil ; le schéma refuse seulement
 * ce qui n'a pas la forme d'un UUID, pour ne jamais transmettre de texte libre
 * au filtre PostgREST.
 */
export const deviceIdSchema = z.uuid({ error: 'Appareil invalide.' });

/** Déconnexion d'un autre appareil du compte depuis les réglages. */
export const deviceRevocationInputSchema = z
  .object({
    deviceId: deviceIdSchema,
  })
  .strict();

/**
 * Réauthentification sans remplacer la session courante (ADR 0012) : mot de
 * passe, plus le code TOTP si le compte a la validation en deux étapes. Le
 * serveur décide si le code est exigé ; le schéma ne fait que le borner.
 */
export const reauthenticationInputSchema = z
  .object({
    currentPassword: currentPasswordSchema,
    code: totpCodeSchema.optional(),
  })
  .strict();

/** Entrée validée d'une déconnexion d'appareil. */
export type DeviceRevocationInput = z.infer<typeof deviceRevocationInputSchema>;
/** Entrée validée d'une réauthentification. */
export type ReauthenticationInput = z.infer<typeof reauthenticationInputSchema>;
