/**
 * Tests de l'abonnement web push de cet appareil (étape 7b-2, ADR 0021, D3 et
 * D4), avec des doublures (aucun réseau, aucune base).
 *
 * Règles protégées, pour l'enregistrement ET la suppression :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun compteur ni magasin appelé ensuite ;
 * - Zod strict (règle 13) : corps absent, champ en trop (identité glissée
 *   dans le corps comprise), type faux, adresse vide ou trop longue →
 *   `invalid_input` sans compter ni écrire ;
 * - liste fermée (SSRF, ADR 0021, D3) : une adresse hors des services de push
 *   connus est refusée SANS compter ni écrire ; l'origine de test n'ouvre que
 *   `http://127.0.0.1:<son port>/…`, et rien sans elle ;
 * - compteur `notification_settings` par IP consommé une fois, AVANT
 *   l'écriture ; IP verrouillée → `throttled` sans écriture ; compteur en
 *   panne → `unavailable` (refus fermé), code technique anonyme ;
 * - compte et session tirés de la session vérifiée, jamais du corps ;
 * - chaque résultat du magasin traduit en issue fermée ;
 * - aucune adresse dans le journal technique (règle 5).
 */
import { MAX_PUSH_ENDPOINT_LENGTH } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
  type AuthDoubles,
} from '../../auth/application/test-doubles';
import type { PushSubscriptionStore, PushWriteResult } from './ports';
import {
  registerPushSubscription,
  removePushSubscription,
  type PushSettingsDependencies,
} from './push-settings';

/** Adresse valide d'un service de push connu (factice). */
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/appareil-factice';
/** Origine du faux service des tests e2e. */
const TEST_ORIGIN = 'http://127.0.0.1:4010';
/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Consommation attendue du compteur. */
const CONSUME_IP = `limiter.consume notification_settings/ip/${IP_SUBJECT}`;
/** Appels propres aux abonnements (aucun ne doit suivre un refus). */
const PUSH_PORT_CALLS = /^(push\.|limiter\.)/;

/** Doublures et journal. */
interface PushSettingsDoubles {
  dependencies: PushSettingsDependencies;
  readonly auth: AuthDoubles;
  /** Résultat renvoyé par le faux magasin. */
  writeResult: PushWriteResult;
  /** Écritures reçues par le magasin. */
  readonly writes: { operation: string; userId: string; sessionId: string; endpoint: string }[];
  readonly calls: string[];
}

let doubles: PushSettingsDoubles;
let output: MockInstance<typeof console.warn>[];

/**
 * Crée les doublures, réglées sur le cas nominal.
 *
 * @returns Doublures et journal.
 */
function createPushSettingsDoubles(): PushSettingsDoubles {
  const auth = createAuthDoubles();
  const state: Omit<PushSettingsDoubles, 'dependencies'> = {
    auth,
    writeResult: 'done',
    writes: [],
    calls: auth.calls,
  };
  const record =
    (operation: 'register' | 'remove'): PushSubscriptionStore['register'] =>
    (session, endpoint) => {
      auth.calls.push(`push.${operation}`);
      state.writes.push({
        operation,
        userId: session.userId,
        sessionId: session.sessionId,
        endpoint,
      });
      return Promise.resolve(state.writeResult);
    };
  const push: PushSubscriptionStore = { register: record('register'), remove: record('remove') };
  return Object.assign(state, {
    dependencies: { auth: auth.dependencies, push, testOrigin: undefined, enabled: true },
  });
}

beforeEach(() => {
  doubles = createPushSettingsDoubles();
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
 * @returns Les événements.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/** Les deux opérations, et le nom de l'écriture attendue. */
const OPERATIONS = [
  ['registerPushSubscription', registerPushSubscription, 'push.register'],
  ['removePushSubscription', removePushSubscription, 'push.remove'],
] as const;

describe.each(OPERATIONS)('%s', (_name, operation, storeCall) => {
  /**
   * Appelle l'opération avec les doublures du test.
   *
   * @param args - Entrée de l'action (absente : entrée valide).
   * @returns L'issue.
   */
  function run(...args: [input?: unknown]) {
    // Sans argument : entrée valide ; `run(undefined)` teste le corps absent.
    const input = args.length === 0 ? { endpoint: ENDPOINT } : args[0];
    return operation(doubles.dependencies, TEST_CONTEXT, input);
  }

  describe('contrôles communs (session, étape MFA)', () => {
    it('refuse sans session, sans appeler aucun autre port', async () => {
      // Arrange
      doubles.auth.settings.currentSession = null;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'not_signed_in' });
      expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
    });

    it('refuse un compte MFA resté en aal1 (mfa_required), sans compter ni écrire', async () => {
      // Arrange
      doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'mfa_required' });
      expect(doubles.calls.filter((call) => PUSH_PORT_CALLS.test(call))).toEqual([]);
      expect(doubles.writes).toEqual([]);
    });

    it('refuse (unavailable) si l’état de la MFA est illisible : refus fermé', async () => {
      // Arrange
      doubles.auth.settings.totpFactors = null;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.calls).toEqual(['auth.getVerifiedSession', 'auth.listTotpFactors']);
    });

    it('est permise à un compte MFA en aal2', async () => {
      // Arrange
      doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
      doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

      // Act + Assert
      await expect(run()).resolves.toEqual({ outcome: 'done' });
    });
  });

  describe('validation Zod avant tout compteur', () => {
    it.each([
      ['corps absent', undefined],
      ['corps null', null],
      ['texte seul', ENDPOINT],
      ['tableau', [ENDPOINT]],
      ['objet vide', {}],
      ['adresse non textuelle', { endpoint: 42 }],
      ['adresse vide', { endpoint: '' }],
      ['adresse trop longue', { endpoint: `${ENDPOINT}/${'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH)}` }],
      [
        'clés p256dh et auth (jamais stockées)',
        { endpoint: ENDPOINT, keys: { p256dh: 'x', auth: 'y' } },
      ],
      ['identité glissée dans le corps', { endpoint: ENDPOINT, userId: TEST_SESSION.userId }],
      ['session glissée dans le corps', { endpoint: ENDPOINT, sessionId: TEST_SESSION.sessionId }],
      ['nom de colonne de la base', { p_endpoint: ENDPOINT }],
    ])('refuse une saisie invalide (%s) sans compter ni écrire', async (_label, input) => {
      // Act
      const result = await run(input);

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(doubles.calls.filter((call) => PUSH_PORT_CALLS.test(call))).toEqual([]);
      expect(doubles.writes).toEqual([]);
    });
  });

  describe('liste fermée des services de push (SSRF)', () => {
    it.each([
      ['hôte hors liste', 'https://exemple.test/push/abc'],
      ['http vers un service connu', 'http://fcm.googleapis.com/fcm/send/abc'],
      ['suffixe trompeur', 'https://fcm.googleapis.com.evil.test/abc'],
      ['identifiants dans l’adresse', 'https://fcm.googleapis.com@evil.test/abc'],
      ['métadonnées du cloud', 'http://169.254.169.254/latest/meta-data'],
      ['bouclage sans origine de test', `${TEST_ORIGIN}/push/abc`],
      ['espace dans le chemin', 'https://fcm.googleapis.com/fcm/send/a b'],
    ])('refuse une adresse hors liste (%s) sans compter ni écrire', async (_label, endpoint) => {
      // Act
      const result = await run({ endpoint });

      // Assert : ni compteur (pas d'usure du quota), ni base.
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(doubles.calls.filter((call) => PUSH_PORT_CALLS.test(call))).toEqual([]);
      expect(doubles.writes).toEqual([]);
    });

    it.each([
      ['autre port', 'http://127.0.0.1:4011/push/abc'],
      ['localhost', 'http://localhost:4010/push/abc'],
      ['https sur le bouclage', 'https://127.0.0.1:4010/push/abc'],
    ])(
      'avec l’origine de test, refuse quand même une adresse voisine (%s)',
      async (_label, endpoint) => {
        // Arrange
        doubles.dependencies = { ...doubles.dependencies, testOrigin: TEST_ORIGIN };

        // Act + Assert
        await expect(run({ endpoint })).resolves.toEqual({ outcome: 'invalid_input' });
        expect(doubles.writes).toEqual([]);
      },
    );

    it('accepte une adresse sous l’origine de test configurée', async () => {
      // Arrange
      doubles.dependencies = { ...doubles.dependencies, testOrigin: TEST_ORIGIN };
      const endpoint = `${TEST_ORIGIN}/push/abc`;

      // Act
      const result = await run({ endpoint });

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      expect(doubles.writes.map((write) => write.endpoint)).toEqual([endpoint]);
    });
  });

  describe('compteur par IP puis écriture', () => {
    it('consomme le compteur de l’IP une fois, AVANT d’écrire', async () => {
      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      expect(doubles.calls.filter((call) => PUSH_PORT_CALLS.test(call))).toEqual([
        CONSUME_IP,
        storeCall,
      ]);
    });

    it('écrit pour le compte et la session de la session vérifiée, avec l’adresse validée', async () => {
      // Act
      await run();

      // Assert
      expect(doubles.writes).toEqual([
        {
          operation: storeCall.slice('push.'.length),
          userId: TEST_SESSION.userId,
          sessionId: TEST_SESSION.sessionId,
          endpoint: ENDPOINT,
        },
      ]);
    });

    it('refuse (throttled) sans écrire quand l’IP est verrouillée', async () => {
      // Arrange
      doubles.auth.settings.locked.add(lockKey('notification_settings', 'ip', IP_SUBJECT));

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      expect(doubles.calls).toContain(CONSUME_IP);
      expect(doubles.writes).toEqual([]);
    });

    it('refuse (unavailable) sans écrire si le compteur ne répond pas, avec un code anonyme', async () => {
      // Arrange
      doubles.auth.settings.limiterFailsOn = 'consume';

      // Act
      const result = await run();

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
      await expect(run()).rejects.toBe(unexpected);
      expect(doubles.writes).toEqual([]);
    });

    it.each([
      ['done', { outcome: 'done' }],
      ['invalid', { outcome: 'invalid_input' }],
      ['forbidden', { outcome: 'forbidden' }],
      ['failed', { outcome: 'unavailable' }],
    ] as const)('traduit le résultat %s du magasin en %j', async (writeResult, expected) => {
      // Arrange
      doubles.writeResult = writeResult;

      // Act + Assert
      await expect(run()).resolves.toEqual(expected);
    });
  });

  it('n’écrit jamais l’adresse dans le journal technique', async () => {
    // Arrange : compteur en panne (cas bavard).
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    await run();

    // Assert
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    expect(logged).not.toContain('appareil-factice');
  });
});

describe('enregistrement et suppression', () => {
  it('appellent chacune leur propre écriture, jamais l’autre', async () => {
    // Act
    await registerPushSubscription(doubles.dependencies, TEST_CONTEXT, { endpoint: ENDPOINT });
    await removePushSubscription(doubles.dependencies, TEST_CONTEXT, { endpoint: ENDPOINT });

    // Assert
    expect(doubles.writes.map((write) => write.operation)).toEqual(['register', 'remove']);
  });
});

describe('push non configuré (relecture 7b-2, N8)', () => {
  it.each([
    ['enregistrement', registerPushSubscription],
    ['suppression', removePushSubscription],
  ] as const)('%s : indisponible, sans compter ni écrire', async (_name, operation) => {
    // Arrange
    const doubles = createPushSettingsDoubles();
    const dependencies = { ...doubles.dependencies, enabled: false };

    // Act
    const result = await operation(dependencies, TEST_CONTEXT, { endpoint: ENDPOINT });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.filter((call) => PUSH_PORT_CALLS.test(call))).toEqual([]);
  });
});
