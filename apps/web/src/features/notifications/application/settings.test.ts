/**
 * Tests des préférences de notification (étape 7b-1, ADR 0020, D4), avec des
 * doublures (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun magasin ni compteur appelé ensuite ;
 * - Zod strict (règle 13) AVANT le compteur et l'écriture : champ en trop
 *   (identité glissée dans le corps comprise), type faux, corps absent →
 *   `invalid_input` sans compter ni écrire ;
 * - compteur `notification_settings` par IP, consommé une fois AVANT
 *   l'écriture, sur le sujet de l'IP de la requête ; IP verrouillée →
 *   `throttled` SANS écriture ; compteur en panne → `unavailable` (refus
 *   fermé) sans écriture, code technique anonyme ;
 * - compte et session tirés de la session vérifiée, jamais du corps ;
 * - chaque résultat du magasin traduit en issue fermée ;
 * - lecture : aucune consommation du compteur ; panne → `unavailable`.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import { notificationSettingsSchema } from '@lueur/core';
import { readNotificationSettings, updateNotificationSettings } from './settings';
import { createSettingsDoubles, type SettingsDoubles } from './test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Consommation attendue du compteur. */
const CONSUME_IP = `limiter.consume notification_settings/ip/${IP_SUBJECT}`;
/** Appels propres aux notifications (aucun ne doit suivre un refus commun). */
const NOTIFICATION_PORT_CALLS = /^(settings\.|limiter\.)/;

let doubles: SettingsDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createSettingsDoubles();
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/** Les deux opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  ['readNotificationSettings', () => readNotificationSettings(doubles.dependencies)],
  [
    'updateNotificationSettings',
    () => updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, { notifyByEmail: false }),
  ],
] as const;

describe('contrôles communs (session, étape MFA)', () => {
  it.each(OPERATIONS)('%s refuse sans session, sans appeler aucun autre port', async (_n, run) => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each(OPERATIONS)(
    '%s refuse un compte MFA resté en aal1 (mfa_required), sans lire ni écrire',
    async (_n, run) => {
      // Arrange : facteur connu, session en aal1 (mot de passe seul).
      doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'mfa_required' });
      expect(doubles.calls.filter((call) => NOTIFICATION_PORT_CALLS.test(call))).toEqual([]);
      expect(doubles.writes).toEqual([]);
    },
  );

  it.each(OPERATIONS)(
    '%s refuse (unavailable) si l’état de la MFA est illisible : refus fermé',
    async (_n, run) => {
      // Arrange
      doubles.auth.settings.totpFactors = null;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.calls).toEqual(['auth.getVerifiedSession', 'auth.listTotpFactors']);
    },
  );

  it.each(OPERATIONS)('%s est permise à un compte MFA en aal2', async (_n, run) => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await run();

    // Assert
    expect(['found', 'done']).toContain(result.outcome);
  });
});

describe('readNotificationSettings', () => {
  it('lit la préférence du compte de la session, sans consommer le compteur', async () => {
    // Arrange
    doubles.store.readResult = { notifyByEmail: false };

    // Act
    const result = await readNotificationSettings(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'found', settings: { notifyByEmail: false } });
    expect(doubles.calls).toContain(`settings.read ${TEST_SESSION.userId}`);
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
  });

  it('renvoie unavailable si la préférence ne peut pas être lue', async () => {
    // Arrange
    doubles.store.readResult = null;

    // Act + Assert
    await expect(readNotificationSettings(doubles.dependencies)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});

describe('updateNotificationSettings : validation Zod avant tout compteur', () => {
  it.each([
    ['corps absent', undefined],
    ['corps null', null],
    ['corps non objet', 'false'],
    ['tableau', [false]],
    ['objet vide', {}],
    ['booléen en texte', { notifyByEmail: 'false' }],
    ['booléen en nombre', { notifyByEmail: 0 }],
    ['booléen null', { notifyByEmail: null }],
    ['champ en trop', { notifyByEmail: false, notifyByPush: true }],
    ['identité glissée dans le corps', { notifyByEmail: false, userId: TEST_SESSION.userId }],
    ['session glissée dans le corps', { notifyByEmail: false, sessionId: TEST_SESSION.sessionId }],
    ['nom de colonne de la base', { notify_by_email: false }],
  ])('refuse une saisie invalide (%s) sans compter ni écrire', async (_label, input) => {
    // Act
    const result = await updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => NOTIFICATION_PORT_CALLS.test(call))).toEqual([]);
    expect(doubles.writes).toEqual([]);
  });

  it('partage avec le formulaire un schéma strict à un seul booléen', () => {
    expect(notificationSettingsSchema.safeParse({ notifyByEmail: true }).success).toBe(true);
    expect(notificationSettingsSchema.safeParse({ notifyByEmail: true, x: 1 }).success).toBe(false);
  });
});

describe('updateNotificationSettings : compteur par IP puis écriture', () => {
  it.each([true, false])(
    'consomme le compteur de l’IP AVANT d’écrire notifyByEmail=%s',
    async (notifyByEmail) => {
      // Act
      const result = await updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, {
        notifyByEmail,
      });

      // Assert : une consommation, puis une écriture, dans cet ordre.
      expect(result).toEqual({ outcome: 'done' });
      const ordered = doubles.calls.filter((call) => NOTIFICATION_PORT_CALLS.test(call));
      expect(ordered).toEqual([CONSUME_IP, `settings.write ${String(notifyByEmail)}`]);
    },
  );

  it('écrit pour le compte et la session de la session vérifiée seulement', async () => {
    // Act
    await updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, { notifyByEmail: false });

    // Assert
    expect(doubles.writes).toEqual([
      {
        userId: TEST_SESSION.userId,
        sessionId: TEST_SESSION.sessionId,
        settings: { notifyByEmail: false },
      },
    ]);
  });

  it('refuse (throttled) sans écrire quand l’IP est verrouillée', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('notification_settings', 'ip', IP_SUBJECT));

    // Act
    const result = await updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, {
      notifyByEmail: false,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toContain(CONSUME_IP);
    expect(doubles.writes).toEqual([]);
  });

  it('ne verrouille pas une IP sur le verrou d’une autre opération', async () => {
    // Arrange : seule l'opération calendar_change est verrouillée.
    doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));

    // Act + Assert
    await expect(
      updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, { notifyByEmail: false }),
    ).resolves.toEqual({ outcome: 'done' });
  });

  it('refuse (unavailable) sans écrire si le compteur ne répond pas, avec un code anonyme', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, {
      notifyByEmail: false,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.writes).toEqual([]);
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('propage une erreur inattendue du compteur (pas de succès silencieux)', async () => {
    // Arrange
    const unexpected = new Error('inattendue');
    vi.spyOn(doubles.dependencies.auth.limiter, 'consume').mockRejectedValueOnce(unexpected);

    // Act + Assert
    await expect(
      updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, { notifyByEmail: false }),
    ).rejects.toBe(unexpected);
    expect(doubles.writes).toEqual([]);
  });

  it.each([
    ['done', { outcome: 'done' }],
    ['forbidden', { outcome: 'forbidden' }],
    ['failed', { outcome: 'unavailable' }],
  ] as const)('traduit le résultat %s du magasin en %j', async (writeResult, expected) => {
    // Arrange
    doubles.store.writeResult = writeResult;

    // Act + Assert
    await expect(
      updateNotificationSettings(doubles.dependencies, TEST_CONTEXT, { notifyByEmail: true }),
    ).resolves.toEqual(expected);
  });
});
