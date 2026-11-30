/**
 * Tests du schéma du réglage des notifications (étape 7b-1, ADR 0020, D4).
 *
 * Règle protégée : seul `{ notifyByEmail: boolean }` passe ; tout champ en
 * plus (identité glissée dans le corps) ou tout autre type est refusé.
 */
import { describe, expect, it } from 'vitest';

import {
  isAllowedPushEndpoint,
  isKnownPushServiceUrl,
  notificationSettingsSchema,
  pushEndpointInputSchema,
  pushSubscriptionSchema,
} from './schemas';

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

describe('isKnownPushServiceUrl', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:DEF_123',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QJ2xyz',
    'https://api.push.apple.com/3/device/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=AAA%2B',
  ])('accepte %s', (endpoint) => {
    expect(isKnownPushServiceUrl(endpoint)).toBe(true);
    expect(pushSubscriptionSchema.safeParse({ endpoint }).success).toBe(true);
  });

  it.each([
    ['http', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['un autre hôte', 'https://exemple.test/push'],
    ['un hôte qui finit pareil sans point', 'https://evilpush.apple.com.exemple.test/x'],
    ['un suffixe sans sous-domaine', 'https://notify.windows.com/x'],
    ['un port', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
    ['des identifiants', 'https://user@fcm.googleapis.com/fcm/send/abc'],
    ['des majuscules dans l’hôte', 'https://FCM.googleapis.com/fcm/send/abc'],
    ['un espace', 'https://fcm.googleapis.com/fcm/send/a b'],
    ['un caractère de contrôle', `https://fcm.googleapis.com/fcm/send/a${String.fromCharCode(10)}`],
    ['une adresse IP de bouclage', 'https://127.0.0.1/push'],
    ['une adresse trop longue', `https://fcm.googleapis.com/${'a'.repeat(2048)}`],
    ['une valeur vide', ''],
  ])('refuse %s', (_name, endpoint) => {
    expect(isKnownPushServiceUrl(endpoint)).toBe(false);
  });

  it('refuse un champ en plus dans l’entrée', () => {
    expect(
      pushSubscriptionSchema.safeParse({
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        userId: 'x',
      }).success,
    ).toBe(false);
  });
});

describe('isAllowedPushEndpoint', () => {
  const TEST_ORIGIN = 'http://127.0.0.1:4010';

  it('accepte un service connu, avec ou sans origine de test', () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    expect(isAllowedPushEndpoint(endpoint, undefined)).toBe(true);
    expect(isAllowedPushEndpoint(endpoint, TEST_ORIGIN)).toBe(true);
  });

  it('accepte une adresse sous l’origine de test configurée', () => {
    expect(isAllowedPushEndpoint(`${TEST_ORIGIN}/push/abc`, TEST_ORIGIN)).toBe(true);
  });

  it.each([
    ['sans origine de test', `${TEST_ORIGIN}/push/abc`, undefined],
    ['une autre origine locale', 'http://127.0.0.1:4011/push/abc', TEST_ORIGIN],
    ['un préfixe trompeur', 'http://127.0.0.1:40100/push', TEST_ORIGIN],
    ['une origine de test publique', 'http://exemple.test/push', 'http://exemple.test'],
    ['localhost', 'http://localhost:4010/push', 'http://localhost:4010'],
    ['un point non échappé', 'http://127x0x0x1:4010/push', 'http://127.0.0.1:4010'],
    ['un espace dans le chemin', `${TEST_ORIGIN}/push/a b`, TEST_ORIGIN],
    ['l’origine seule', TEST_ORIGIN, TEST_ORIGIN],
    ['une adresse trop longue', `${TEST_ORIGIN}/${'a'.repeat(2048)}`, TEST_ORIGIN],
  ])('refuse %s', (_name, endpoint, origin) => {
    expect(isAllowedPushEndpoint(endpoint, origin)).toBe(false);
  });

  it('borne la taille de l’entrée de l’action', () => {
    expect(pushEndpointInputSchema.safeParse({ endpoint: 'a'.repeat(2049) }).success).toBe(false);
    expect(pushEndpointInputSchema.safeParse({ endpoint: 'x', extra: 1 }).success).toBe(false);
  });
});
