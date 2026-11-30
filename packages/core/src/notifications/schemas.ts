/**
 * Schémas Zod des notifications (étape 7b-1, ADR 0020, D4), partagés par le
 * web et le futur mobile : la même validation des deux côtés (règle 13).
 */
import { z } from 'zod';

/**
 * Entrée du réglage des notifications : un seul booléen, rien d'autre
 * (`strict` : une identité glissée dans le corps est refusée).
 */
export const notificationSettingsSchema = z.object({ notifyByEmail: z.boolean() }).strict();

/** Réglage validé. */
export type NotificationSettingsInput = z.infer<typeof notificationSettingsSchema>;
