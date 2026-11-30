/**
 * Tests de l'envoi des notifications du jour de révélation (étape 7b-1,
 * ADR 0020, D2 et D3), avec des doublures (aucune base, aucun SMTP).
 *
 * Règles protégées :
 * - réservations par lots de 25 sur le canal email ; un nouveau lot seulement
 *   si le précédent était plein, 8 lots au plus, et plus aucun après 4 minutes
 *   (un passage ne chevauche pas le suivant) ;
 * - chaque notification réservée part avec le texte fixe `item_opened_today`
 *   (règle 10), à l'adresse lue par la base, et à elle seule ;
 * - un échec SMTP est compté (`failed`) sans interrompre le lot ; une
 *   réservation sans adresse (`email` null) est comptée en échec, sans envoi ;
 * - base en panne : `unavailable`, aucun envoi, code technique fermé ;
 * - au plus UN événement technique par passage, sans adresse ni identifiant
 *   (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { SecurityNotice } from '../../../server/notifications/security-mailer';
import {
  DISPATCH_BATCH_SIZE,
  DISPATCH_MAX_BATCHES,
  DISPATCH_TIME_BUDGET_MS,
  dispatchEmailNotifications,
  type DispatchDependencies,
} from './dispatch';
import { createDispatchDoubles, type DispatchDoubles } from './test-doubles';

/** Comptes et adresses de test. */
const ALICE = { recipientId: '0190f0f0-0000-7000-8000-0000000000a1', email: 'alice@exemple.test' };
const BEA = { recipientId: '0190f0f0-0000-7000-8000-0000000000b2', email: 'bea@exemple.test' };
const CHLOE = { recipientId: '0190f0f0-0000-7000-8000-0000000000c3', email: 'chloe@exemple.test' };

/**
 * Lot plein de réservations factices.
 *
 * @param prefix - Préfixe des adresses (lots distincts).
 * @returns 25 réservations.
 */
function fullBatch(prefix: string): { recipientId: string; email: string }[] {
  return Array.from({ length: DISPATCH_BATCH_SIZE }, (_, index) => ({
    recipientId: `0190f0f0-0000-7000-8000-${String(index).padStart(12, '0')}`,
    email: `${prefix}${String(index)}@exemple.test`,
  }));
}

let doubles: DispatchDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createDispatchDoubles();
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
 * @returns Niveau et code de chaque événement, dans l'ordre.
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

describe('dispatchEmailNotifications', () => {
  it('réserve un seul lot de 25 sur le canal email quand il n’est pas plein', async () => {
    // Act
    await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(DISPATCH_BATCH_SIZE).toBe(25);
    expect(doubles.claims).toEqual([{ channel: 'email', limit: 25 }]);
  });

  it('réserve un nouveau lot tant que le précédent est plein, puis s’arrête', async () => {
    // Arrange : deux lots pleins, puis un lot partiel.
    doubles.batches = [fullBatch('a'), fullBatch('b'), [ALICE]];

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(doubles.claims).toHaveLength(3);
    expect(result).toEqual({ outcome: 'dispatched', sent: 51, failed: 0 });
  });

  it(`s’arrête après ${String(DISPATCH_MAX_BATCHES)} lots pleins`, async () => {
    // Arrange : toujours des lots pleins.
    doubles.batches = Array.from({ length: 20 }, (_, index) => fullBatch(`n${String(index)}`));

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(doubles.claims).toHaveLength(DISPATCH_MAX_BATCHES);
    expect(result).toEqual({
      outcome: 'dispatched',
      sent: DISPATCH_MAX_BATCHES * DISPATCH_BATCH_SIZE,
      failed: 0,
    });
  });

  it('ne réserve plus de lot une fois la durée du passage dépassée', async () => {
    // Arrange : chaque envoi « dure » une minute.
    doubles.batches = Array.from({ length: 5 }, (_, index) => fullBatch(`t${String(index)}`));
    const slowDependencies: DispatchDependencies = {
      ...doubles.dependencies,
      mailer: {
        send: async (to: string, notice: SecurityNotice): Promise<boolean> => {
          doubles.clock += DISPATCH_TIME_BUDGET_MS / DISPATCH_BATCH_SIZE / 2 + 1;
          return doubles.dependencies.mailer.send(to, notice);
        },
      },
    };

    // Act
    await dispatchEmailNotifications(slowDependencies);

    // Assert : deux lots suffisent à dépasser la durée ; le troisième n'est
    // jamais réservé (ses notifications restent dues pour le passage suivant).
    expect(doubles.claims).toHaveLength(2);
  });

  it('garde les envois déjà faits si la base tombe en panne en cours de passage', async () => {
    // Arrange
    doubles.batches = [fullBatch('p'), null];

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 25, failed: 0 });
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });

  it('n’envoie rien et ne signale rien quand personne n’est dû', async () => {
    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
    expect(doubles.sendAttempts).toEqual([]);
    expect(technicalEvents()).toEqual([]);
  });

  it('envoie le texte fixe item_opened_today à chaque adresse réservée, une fois', async () => {
    // Arrange
    doubles.claimed = [ALICE, BEA];

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 2, failed: 0 });
    expect(doubles.sendAttempts).toEqual([
      { to: ALICE.email, notice: 'item_opened_today' },
      { to: BEA.email, notice: 'item_opened_today' },
    ]);
    expect(technicalEvents()).toEqual([]);
  });

  it('compte les échecs SMTP sans interrompre le lot, avec un seul signalement', async () => {
    // Arrange : deux échecs sur trois.
    doubles.claimed = [ALICE, BEA, CHLOE];
    doubles.failingAddresses.add(ALICE.email);
    doubles.failingAddresses.add(CHLOE.email);

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert : les trois envois tentés, un seul événement pour le passage.
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 2 });
    expect(doubles.sendAttempts.map((attempt) => attempt.to)).toEqual([
      ALICE.email,
      BEA.email,
      CHLOE.email,
    ]);
    expect(technicalEvents()).toEqual(['warn notification_email_failed']);
  });

  it('compte en échec une réservation sans adresse, sans rien envoyer pour elle', async () => {
    // Arrange
    doubles.claimed = [{ recipientId: ALICE.recipientId, email: null }, BEA];

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 1 });
    expect(doubles.sendAttempts).toEqual([{ to: BEA.email, notice: 'item_opened_today' }]);
    expect(technicalEvents()).toEqual(['warn notification_email_failed']);
  });

  it('renvoie unavailable sans rien envoyer si la base ne répond pas', async () => {
    // Arrange
    doubles.claimed = null;

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.sendAttempts).toEqual([]);
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });

  it('n’écrit aucune adresse ni aucun identifiant dans le journal technique (règle 5)', async () => {
    // Arrange : tous les envois échouent (cas le plus bavard).
    doubles.claimed = [ALICE, BEA, { recipientId: CHLOE.recipientId, email: null }];
    doubles.failingAddresses.add(ALICE.email);
    doubles.failingAddresses.add(BEA.email);

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 3 });
    const logged = technicalOutput();
    for (const value of [ALICE, BEA, CHLOE].flatMap((person) => [
      person.email,
      person.recipientId,
    ])) {
      expect(logged).not.toContain(value);
    }
    expect(logged).not.toMatch(/@/);
  });

  it('ne renvoie que des compteurs, jamais une adresse', async () => {
    // Arrange
    doubles.claimed = [ALICE];

    // Act
    const result = await dispatchEmailNotifications(doubles.dependencies);

    // Assert
    expect(Object.keys(result).sort()).toEqual(['failed', 'outcome', 'sent']);
    expect(JSON.stringify(result)).not.toContain(ALICE.email);
  });
});
