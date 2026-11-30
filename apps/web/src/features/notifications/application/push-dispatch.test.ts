/**
 * Tests de l'envoi des notifications web push du jour de révélation (étape
 * 7b-2, ADR 0021), avec des doublures (aucune base, aucun réseau).
 *
 * Règles protégées :
 * - réservation sur le canal `push`, par lots de 25, avec les mêmes bornes
 *   que l'email (lot non plein → arrêt, 8 lots au plus, plus aucun lot après
 *   4 minutes) ;
 * - une notification par ABONNEMENT : un compte à plusieurs appareils les
 *   reçoit tous, chaque adresse une seule fois ; les adresses sont lues pour
 *   les comptes réservés seulement ;
 * - issue `expired` (404, 410) → l'abonnement est oublié (`forget`) et compté
 *   en échec ; `failed` → compté, JAMAIS oublié (une panne passagère ne doit
 *   pas couper les notifications d'un appareil) ;
 * - adresses illisibles (base en panne) → chaque compte réservé compte comme
 *   un échec, rien n'est envoyé, le passage continue (au plus une fois) ;
 * - base en panne à la réservation → `unavailable` ;
 * - au plus UN événement `notification_push_failed` par passage, et aucune
 *   adresse ni identifiant dans le journal technique (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { PushDelivery, PushSender } from '../../../server/notifications/push-sender';
import {
  DISPATCH_BATCH_SIZE,
  DISPATCH_MAX_BATCHES,
  DISPATCH_TIME_BUDGET_MS,
  dispatchPushNotifications,
  type PushDispatchDependencies,
} from './dispatch';
import type { ClaimedNotification, PushEndpoint, PushEndpointDirectory } from './ports';
import { createDispatchDoubles, type DispatchDoubles } from './test-doubles';

/** Comptes de test. */
const ALICE = '0190f0f0-0000-7000-8000-0000000000a1';
const BEA = '0190f0f0-0000-7000-8000-0000000000b2';
const CHLOE = '0190f0f0-0000-7000-8000-0000000000c3';

/**
 * Adresse d'abonnement factice d'un appareil.
 *
 * @param label - Nom lisible de l'appareil.
 * @returns L'adresse.
 */
function endpointOf(label: string): string {
  return `https://fcm.googleapis.com/fcm/send/${label}`;
}

/**
 * Réservation push d'un compte (le canal push n'a pas d'adresse email).
 *
 * @param recipientId - Compte.
 * @returns La réservation.
 */
function claimOf(recipientId: string): ClaimedNotification {
  return { recipientId, email: null };
}

/**
 * Lot plein de réservations, un compte factice par ligne.
 *
 * @param prefix - Préfixe hexadécimal (lots distincts).
 * @returns 25 réservations.
 */
function fullBatch(prefix: string): ClaimedNotification[] {
  return Array.from({ length: DISPATCH_BATCH_SIZE }, (_, index) =>
    claimOf(`0190f0f0-0000-7000-8000-${prefix}${String(index).padStart(10, '0')}`),
  );
}

/** Doublures propres au push. */
interface PushDoubles {
  readonly dependencies: PushDispatchDependencies;
  /** Abonnements connus, par compte. */
  readonly subscriptions: Map<string, string[]>;
  /** Issue de l'envoi par adresse (`delivered` par défaut). */
  readonly deliveries: Map<string, PushDelivery>;
  /** Lectures des adresses : `null` simule une base en panne. */
  failEndpointsFor: boolean;
  /** Comptes demandés à chaque lecture. */
  readonly lookups: (readonly string[])[];
  /** Adresses envoyées, dans l'ordre. */
  readonly sent: string[];
  /** Adresses oubliées. */
  readonly forgotten: string[];
}

let dispatch: DispatchDoubles;
let push: PushDoubles;
let output: MockInstance<typeof console.warn>[];

/**
 * Crée les doublures du push, la réservation venant des doublures communes.
 *
 * @param base - Doublures de réservation et horloge.
 * @returns Les doublures du push.
 */
function createPushDoubles(base: DispatchDoubles): PushDoubles {
  const doubles: Omit<PushDoubles, 'dependencies'> = {
    subscriptions: new Map(),
    deliveries: new Map(),
    failEndpointsFor: false,
    lookups: [],
    sent: [],
    forgotten: [],
  };
  const directory: PushEndpointDirectory = {
    endpointsFor(userIds) {
      doubles.lookups.push([...userIds]);
      if (doubles.failEndpointsFor) {
        return Promise.resolve(null);
      }
      const endpoints: PushEndpoint[] = userIds.flatMap((userId) =>
        (doubles.subscriptions.get(userId) ?? []).map((endpoint) => ({ userId, endpoint })),
      );
      return Promise.resolve(endpoints);
    },
    forget(endpoint) {
      doubles.forgotten.push(endpoint);
      return Promise.resolve();
    },
  };
  const sender: PushSender = {
    send(endpoint) {
      doubles.sent.push(endpoint);
      return Promise.resolve(doubles.deliveries.get(endpoint) ?? 'delivered');
    },
  };
  return Object.assign(doubles, {
    dependencies: {
      claimer: base.dependencies.claimer,
      directory,
      sender,
      now: () => base.clock,
    },
  });
}

beforeEach(() => {
  dispatch = createDispatchDoubles();
  push = createPushDoubles(dispatch);
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Événements techniques écrits pendant le test.
 *
 * @returns Niveau et code de chaque événement (avertissements puis erreurs,
 *   chacun dans l'ordre d'écriture).
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => {
      const line = JSON.parse(String(call[0])) as { level: string; event: string };
      return `${line.level} ${line.event}`;
    }),
  );
}

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

describe('dispatchPushNotifications : réservation', () => {
  it('réserve un lot de 25 sur le canal push, sans lire d’adresse quand personne n’est dû', async () => {
    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(dispatch.claims).toEqual([{ channel: 'push', limit: 25 }]);
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
    expect(push.lookups).toEqual([]);
    expect(push.sent).toEqual([]);
    expect(technicalEvents()).toEqual([]);
  });

  it('lit les adresses des seuls comptes réservés, lot par lot', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);
    push.subscriptions.set(CHLOE, [endpointOf('chloe-tel')]);
    dispatch.claimed = [claimOf(BEA)];

    // Act
    await dispatchPushNotifications(push.dependencies);

    // Assert : Chloé a un abonnement mais n'est pas réservée.
    expect(push.lookups).toEqual([[BEA]]);
    expect(push.sent).toEqual([endpointOf('bea-tel')]);
  });

  it('réserve un nouveau lot tant que le précédent est plein, puis s’arrête', async () => {
    // Arrange : chaque compte du premier lot a un abonnement.
    const first = fullBatch('aa');
    for (const claim of first) {
      push.subscriptions.set(claim.recipientId, [endpointOf(claim.recipientId)]);
    }
    dispatch.batches = [first, [claimOf(BEA)]];
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(dispatch.claims).toEqual([
      { channel: 'push', limit: 25 },
      { channel: 'push', limit: 25 },
    ]);
    expect(push.lookups).toHaveLength(2);
    expect(result).toEqual({ outcome: 'dispatched', sent: 26, failed: 0 });
  });

  it(`s’arrête après ${String(DISPATCH_MAX_BATCHES)} lots pleins`, async () => {
    // Arrange : toujours des lots pleins, sans abonnement (rien à envoyer).
    dispatch.batches = Array.from({ length: 20 }, (_, index) =>
      fullBatch(String(index).padStart(2, '0')),
    );

    // Act
    await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(dispatch.claims).toHaveLength(DISPATCH_MAX_BATCHES);
  });

  it('ne réserve plus de lot une fois la durée du passage dépassée', async () => {
    // Arrange : chaque envoi « dure » un peu plus d'1/50 du budget.
    dispatch.batches = Array.from({ length: 5 }, (_, index) => fullBatch(`b${String(index)}`));
    for (const batch of dispatch.batches) {
      for (const claim of batch ?? []) {
        push.subscriptions.set(claim.recipientId, [endpointOf(claim.recipientId)]);
      }
    }
    const slow: PushDispatchDependencies = {
      ...push.dependencies,
      sender: {
        send: (endpoint) => {
          dispatch.clock += DISPATCH_TIME_BUDGET_MS / DISPATCH_BATCH_SIZE / 2 + 1;
          return push.dependencies.sender.send(endpoint);
        },
      },
    };

    // Act
    await dispatchPushNotifications(slow);

    // Assert : deux lots dépassent la durée ; le troisième reste dû.
    expect(dispatch.claims).toHaveLength(2);
  });

  it('renvoie unavailable sans rien lire ni envoyer si la réservation échoue', async () => {
    // Arrange
    dispatch.claimed = null;

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(push.lookups).toEqual([]);
    expect(push.sent).toEqual([]);
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });

  it('garde les envois déjà faits si la réservation tombe en panne en cours de passage', async () => {
    // Arrange
    const first = fullBatch('cc');
    for (const claim of first) {
      push.subscriptions.set(claim.recipientId, [endpointOf(claim.recipientId)]);
    }
    dispatch.batches = [first, null];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 25, failed: 0 });
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });
});

describe('dispatchPushNotifications : envoi par abonnement', () => {
  it('envoie à chaque abonnement d’un compte à plusieurs appareils, une fois chacun', async () => {
    // Arrange
    push.subscriptions.set(BEA, [
      endpointOf('bea-tel'),
      endpointOf('bea-pc'),
      endpointOf('bea-tab'),
    ]);
    push.subscriptions.set(ALICE, [endpointOf('alice-tel')]);
    dispatch.claimed = [claimOf(BEA), claimOf(ALICE)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert : quatre appareils, quatre envois.
    expect(result).toEqual({ outcome: 'dispatched', sent: 4, failed: 0 });
    expect([...push.sent].sort()).toEqual(
      [
        endpointOf('alice-tel'),
        endpointOf('bea-pc'),
        endpointOf('bea-tab'),
        endpointOf('bea-tel'),
      ].sort(),
    );
    expect(push.forgotten).toEqual([]);
    expect(technicalEvents()).toEqual([]);
  });

  it('ne compte rien pour un compte réservé sans abonnement (rien à envoyer)', async () => {
    // Arrange : cas d'une course (abonnement retiré entre réservation et envoi).
    dispatch.claimed = [claimOf(BEA)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
    expect(push.sent).toEqual([]);
  });

  it('oublie un abonnement expiré (404, 410) et le compte en échec, sans toucher aux autres', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('bea-ancien'), endpointOf('bea-tel')]);
    push.deliveries.set(endpointOf('bea-ancien'), 'expired');
    dispatch.claimed = [claimOf(BEA)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 1 });
    expect(push.forgotten).toEqual([endpointOf('bea-ancien')]);
    expect(push.sent).toContain(endpointOf('bea-tel'));
    expect(technicalEvents()).toEqual(['warn notification_push_failed']);
  });

  it('n’oublie jamais un abonnement sur un simple échec (panne passagère du service)', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);
    push.deliveries.set(endpointOf('bea-tel'), 'failed');
    dispatch.claimed = [claimOf(BEA)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 1 });
    expect(push.forgotten).toEqual([]);
  });

  it('compte chaque compte réservé en échec si les adresses ne peuvent pas être lues, sans rien envoyer', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);
    push.failEndpointsFor = true;
    dispatch.claimed = [claimOf(BEA), claimOf(CHLOE)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert : au plus une fois, rien n'est réessayé ; un seul signalement
    // de panne, puis un seul d'échec pour le passage.
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 2 });
    expect(push.sent).toEqual([]);
    expect(dispatch.claims).toHaveLength(1);
    expect(technicalEvents().sort()).toEqual([
      'error notification_store_unavailable',
      'warn notification_push_failed',
    ]);
  });

  it('continue les lots suivants après un lot dont les adresses sont illisibles', async () => {
    // Arrange : premier lot plein illisible, second lot lisible.
    const first = fullBatch('dd');
    dispatch.batches = [first, [claimOf(BEA)]];
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);
    let reads = 0;
    const flaky: PushDispatchDependencies = {
      ...push.dependencies,
      directory: {
        endpointsFor: (userIds) => {
          reads += 1;
          return reads === 1
            ? Promise.resolve(null)
            : push.dependencies.directory.endpointsFor(userIds);
        },
        forget: (endpoint) => push.dependencies.directory.forget(endpoint),
      },
    };

    // Act
    const result = await dispatchPushNotifications(flaky);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: DISPATCH_BATCH_SIZE });
  });

  it('ne signale qu’une fois par passage, quel que soit le nombre d’échecs', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('a'), endpointOf('b')]);
    push.subscriptions.set(CHLOE, [endpointOf('c')]);
    push.deliveries.set(endpointOf('a'), 'failed');
    push.deliveries.set(endpointOf('b'), 'expired');
    push.deliveries.set(endpointOf('c'), 'failed');
    dispatch.claimed = [claimOf(BEA), claimOf(CHLOE)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 3 });
    expect(technicalEvents()).toEqual(['warn notification_push_failed']);
  });
});

describe('dispatchPushNotifications : aucune donnée sensible', () => {
  it('n’écrit aucune adresse ni aucun identifiant dans le journal technique (règle 5)', async () => {
    // Arrange : tous les cas bavards à la fois.
    push.subscriptions.set(BEA, [endpointOf('bea-secret-1'), endpointOf('bea-secret-2')]);
    push.deliveries.set(endpointOf('bea-secret-1'), 'expired');
    push.deliveries.set(endpointOf('bea-secret-2'), 'failed');
    dispatch.batches = [[claimOf(BEA)]];

    // Act
    await dispatchPushNotifications(push.dependencies);
    push.failEndpointsFor = true;
    dispatch.claimed = [claimOf(CHLOE)];
    dispatch.batches = null;
    await dispatchPushNotifications(push.dependencies);

    // Assert
    const logged = technicalOutput();
    expect(logged).not.toContain('bea-secret');
    expect(logged).not.toContain('fcm.googleapis.com');
    expect(logged).not.toMatch(/https?:/);
    for (const id of [BEA, CHLOE]) {
      expect(logged).not.toContain(id);
    }
  });

  it('ne renvoie que des compteurs, jamais une adresse', async () => {
    // Arrange
    push.subscriptions.set(BEA, [endpointOf('bea-tel')]);
    dispatch.claimed = [claimOf(BEA)];

    // Act
    const result = await dispatchPushNotifications(push.dependencies);

    // Assert
    expect(Object.keys(result).sort()).toEqual(['failed', 'outcome', 'sent']);
    expect(JSON.stringify(result)).not.toContain('bea-tel');
  });
});

describe('dispatchPushNotifications : budget commun au passage (relecture 8b-1, N4)', () => {
  it('ne réserve rien quand le budget du passage est déjà consommé par les emails', async () => {
    // Arrange : passage commencé il y a plus que le budget.
    dispatch.clock = DISPATCH_TIME_BUDGET_MS + 1;
    dispatch.claimed = [claimOf(ALICE)];
    push.subscriptions.set(ALICE, [endpointOf('alice')]);

    // Act
    const result = await dispatchPushNotifications({ ...push.dependencies, passStartedAt: 0 });

    // Assert : aucune réservation, donc aucun push perdu (resté dû).
    expect(dispatch.claims).toEqual([]);
    expect(push.sent).toEqual([]);
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
  });

  it('réserve normalement quand il reste du budget au passage', async () => {
    // Arrange
    dispatch.clock = DISPATCH_TIME_BUDGET_MS - 1;
    dispatch.claimed = [claimOf(ALICE)];
    push.subscriptions.set(ALICE, [endpointOf('alice')]);

    // Act
    const result = await dispatchPushNotifications({ ...push.dependencies, passStartedAt: 0 });

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 0 });
  });
});
