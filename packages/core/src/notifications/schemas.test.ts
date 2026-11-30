/**
 * Tests du schéma du réglage des notifications (étape 7b-1, ADR 0020, D4).
 *
 * Règle protégée : seul `{ notifyByEmail: boolean }` passe ; tout champ en
 * plus (identité glissée dans le corps) ou tout autre type est refusé.
 */
import { describe, expect, it } from 'vitest';

import { notificationSettingsSchema } from './schemas';

describe('notificationSettingsSchema', () => {
  it.each([true, false])('accepte notifyByEmail = %s', (value) => {
    expect(notificationSettingsSchema.parse({ notifyByEmail: value })).toEqual({
      notifyByEmail: value,
    });
  });

  it.each([
    ['un champ en plus', { notifyByEmail: true, userId: 'x' }],
    ['une chaîne', { notifyByEmail: 'true' }],
    ['un nombre', { notifyByEmail: 1 }],
    ['null', { notifyByEmail: null }],
    ['un objet vide', {}],
    ['un tableau', [true]],
  ])('refuse %s', (_name, input) => {
    expect(notificationSettingsSchema.safeParse(input).success).toBe(false);
  });
});
