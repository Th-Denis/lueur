/**
 * Tests de l'envoi différé des emails d'invitation (étape 8b-1, ADR 0023, D2)
 * et du budget de durée commun à un passage du planificateur (relecture
 * 8b-1, N4), avec des doublures (aucune base, aucun SMTP).
 *
 * Règles protégées :
 * - réservation par `claimDueInvitationEmails`, par lots de 25, un nouveau lot
 *   seulement si le précédent était plein, 8 lots au plus ; jamais par le
 *   canal des cases ouvertes (`claimDue`) ;
 * - texte fixe `contact_invitation_received` (règle 10), à l'adresse lue par
 *   la base et à elle seule ; une réservation sans adresse est comptée en
 *   échec, sans envoi ; un échec SMTP est compté sans interrompre le lot ;
 * - base en panne au premier lot : `unavailable`, aucun envoi ;
 * - aucune adresse ni aucun identifiant dans le journal ni dans le résultat
 *   (règle 5) ;
 * - budget commun (`passStartedAt`) : un passage dont le budget est déjà
 *   consommé ne réserve plus RIEN (une réservation non envoyée serait perdue
 *   pour 24 h) ; sans `passStartedAt`, chaque envoi garde son propre budget.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { SecurityNotice } from '../../../server/notifications/security-mailer';
import {
  DISPATCH_BATCH_SIZE,
  DISPATCH_MAX_BATCHES,
  DISPATCH_TIME_BUDGET_MS,
  dispatchEmailNotifications,
  dispatchInvitationEmails,
  type DispatchDependencies,
} from './dispatch';
import type { ClaimedNotification } from './ports';
import { createDispatchDoubles, type DispatchDoubles } from './test-doubles';

/** Invités et adresses de test. */
const ALICE = { recipientId: '0190f0f0-0000-7000-8000-0000000000a1', email: 'alice@exemple.test' };
const BEA = { recipientId: '0190f0f0-0000-7000-8000-0000000000b2', email: 'bea@exemple.test' };

/**
 * Lot plein de réservations factices.
 *
 * @param prefix - Préfixe des adresses (lots distincts).
 * @returns 25 réservations.
 */
function fullBatch(prefix: string): ClaimedNotification[] {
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
 * Dépendances dont chaque envoi fait avancer l'horloge factice.
 *
 * @param stepMs - Durée simulée d'un envoi.
 * @param extra - Champs ajoutés (par exemple `passStartedAt`).
 * @returns Les dépendances.
 */
function slowDependencies(
  stepMs: number,
  extra: Partial<DispatchDependencies> = {},
): DispatchDependencies {
  return {
    ...doubles.dependencies,
    mailer: {
      send: async (to: string, notice: SecurityNotice): Promise<boolean> => {
        doubles.clock += stepMs;
        return doubles.dependencies.mailer.send(to, notice);
      },
    },
    ...extra,
  };
}

describe('dispatchInvitationEmails : réservation par lots', () => {
  it('réserve un seul lot de 25 par la réservation des invitations, jamais par claimDue', async () => {
    // Act
    await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(doubles.claims).toEqual([{ channel: 'invitation', limit: DISPATCH_BATCH_SIZE }]);
  });

  it('réserve un nouveau lot tant que le précédent est plein, puis s’arrête', async () => {
    // Arrange
    doubles.invitationBatches = [fullBatch('a'), fullBatch('b'), [ALICE]];

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(doubles.claims).toHaveLength(3);
    expect(result).toEqual({ outcome: 'dispatched', sent: 51, failed: 0 });
  });

  it(`s’arrête après ${String(DISPATCH_MAX_BATCHES)} lots pleins`, async () => {
    // Arrange
    doubles.invitationBatches = Array.from({ length: 20 }, (_, index) =>
      fullBatch(`n${String(index)}`),
    );

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(doubles.claims).toHaveLength(DISPATCH_MAX_BATCHES);
    expect(result).toEqual({
      outcome: 'dispatched',
      sent: DISPATCH_MAX_BATCHES * DISPATCH_BATCH_SIZE,
      failed: 0,
    });
  });

  it('ne réserve plus de lot une fois la durée du passage dépassée', async () => {
    // Arrange : deux lots suffisent à dépasser la durée.
    doubles.invitationBatches = Array.from({ length: 5 }, (_, index) =>
      fullBatch(`t${String(index)}`),
    );

    // Act
    await dispatchInvitationEmails(
      slowDependencies(DISPATCH_TIME_BUDGET_MS / DISPATCH_BATCH_SIZE / 2 + 1),
    );

    // Assert
    expect(doubles.claims).toHaveLength(2);
  });

  it('garde les envois déjà faits si la base tombe en panne en cours de passage', async () => {
    // Arrange
    doubles.invitationBatches = [fullBatch('p'), null];

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 25, failed: 0 });
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });
});

describe('dispatchInvitationEmails : envoi', () => {
  it('envoie le texte fixe contact_invitation_received à chaque invité réservé, une fois', async () => {
    // Arrange
    doubles.invitationClaimed = [ALICE, BEA];

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 2, failed: 0 });
    expect(doubles.sendAttempts).toEqual([
      { to: ALICE.email, notice: 'contact_invitation_received' },
      { to: BEA.email, notice: 'contact_invitation_received' },
    ]);
    expect(technicalEvents()).toEqual([]);
  });

  it('n’envoie pas les emails du jour (item_opened_today) ni ne lit leurs réservations', async () => {
    // Arrange : des cases ouvertes seraient dues sur l'autre canal.
    doubles.claimed = [ALICE];
    doubles.invitationClaimed = [BEA];

    // Act
    await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(doubles.claims.map((claim) => claim.channel)).toEqual(['invitation']);
    expect(doubles.sendAttempts).toEqual([
      { to: BEA.email, notice: 'contact_invitation_received' },
    ]);
  });

  it('compte en échec une réservation sans adresse, sans rien envoyer pour elle', async () => {
    // Arrange
    doubles.invitationClaimed = [{ recipientId: ALICE.recipientId, email: null }, BEA];

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 1 });
    expect(doubles.sendAttempts).toEqual([
      { to: BEA.email, notice: 'contact_invitation_received' },
    ]);
    expect(technicalEvents()).toEqual(['warn notification_email_failed']);
  });

  it('compte les échecs SMTP sans interrompre le lot, avec un seul signalement', async () => {
    // Arrange
    doubles.invitationClaimed = [ALICE, BEA];
    doubles.failingAddresses.add(ALICE.email);

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 1 });
    expect(doubles.sendAttempts).toHaveLength(2);
    expect(technicalEvents()).toEqual(['warn notification_email_failed']);
  });

  it('compte en échec, sans les envoyer, les réservations restantes d’un lot hors budget', async () => {
    // Arrange : le premier envoi épuise à lui seul le budget.
    doubles.invitationClaimed = [ALICE, BEA];

    // Act
    const result = await dispatchInvitationEmails(slowDependencies(DISPATCH_TIME_BUDGET_MS + 1));

    // Assert : au plus une fois, jamais rejouée.
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 1 });
    expect(doubles.sendAttempts).toEqual([
      { to: ALICE.email, notice: 'contact_invitation_received' },
    ]);
  });

  it('renvoie unavailable sans rien envoyer si la base ne répond pas', async () => {
    // Arrange
    doubles.invitationClaimed = null;

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.sendAttempts).toEqual([]);
    expect(technicalEvents()).toEqual(['error notification_store_unavailable']);
  });

  it('n’écrit ni adresse ni identifiant dans le journal ni dans le résultat (règle 5)', async () => {
    // Arrange : tous les envois échouent (cas le plus bavard).
    doubles.invitationClaimed = [ALICE, { recipientId: BEA.recipientId, email: null }];
    doubles.failingAddresses.add(ALICE.email);

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(Object.keys(result).sort()).toEqual(['failed', 'outcome', 'sent']);
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    for (const value of [ALICE.email, ALICE.recipientId, BEA.email, BEA.recipientId]) {
      expect(logged).not.toContain(value);
      expect(JSON.stringify(result)).not.toContain(value);
    }
    expect(logged).not.toMatch(/@/);
  });
});

describe('budget de durée commun à un passage (relecture 8b-1, N4)', () => {
  it('ne réserve aucune invitation quand le budget du passage est déjà consommé', async () => {
    // Arrange : le passage a commencé il y a plus que le budget.
    doubles.clock = DISPATCH_TIME_BUDGET_MS + 1;
    doubles.invitationClaimed = [ALICE, BEA];

    // Act
    const result = await dispatchInvitationEmails({ ...doubles.dependencies, passStartedAt: 0 });

    // Assert : rien de réservé, donc rien de perdu ; tout reste dû.
    expect(doubles.claims).toEqual([]);
    expect(doubles.sendAttempts).toEqual([]);
    expect(result).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
  });

  it('un premier envoi qui consomme le budget arrête le suivant avant toute réservation', async () => {
    // Arrange : un seul début pour le passage, comme la route ; les emails du
    // jour dépassent le budget pendant leur premier lot.
    doubles.batches = [fullBatch('j'), fullBatch('k')];
    doubles.invitationClaimed = [ALICE];
    const dependencies = slowDependencies(DISPATCH_TIME_BUDGET_MS / DISPATCH_BATCH_SIZE + 1, {
      passStartedAt: 0,
    });

    // Act
    await dispatchEmailNotifications(dependencies);
    const invitations = await dispatchInvitationEmails(dependencies);

    // Assert : un seul lot du jour, aucune réservation d'invitation.
    expect(doubles.claims).toEqual([{ channel: 'email', limit: DISPATCH_BATCH_SIZE }]);
    expect(invitations).toEqual({ outcome: 'dispatched', sent: 0, failed: 0 });
    expect(doubles.sendAttempts.map((attempt) => attempt.notice)).not.toContain(
      'contact_invitation_received',
    );
  });

  it('partage le budget restant : le second envoi s’arrête quand le total dépasse le budget', async () => {
    // Arrange : chaque envoi dure un peu plus d'un tiers du budget par lot.
    doubles.batches = [fullBatch('j')];
    doubles.invitationBatches = [fullBatch('a'), fullBatch('b'), fullBatch('c')];
    const step = Math.ceil(DISPATCH_TIME_BUDGET_MS / DISPATCH_BATCH_SIZE / 3) + 1;
    const dependencies = slowDependencies(step, { passStartedAt: 0 });

    // Act
    await dispatchEmailNotifications(dependencies);
    await dispatchInvitationEmails(dependencies);

    // Assert : 1 lot du jour + 2 lots d'invitations (et non 3, comme avec un
    // budget propre).
    expect(doubles.claims.filter((claim) => claim.channel === 'invitation')).toHaveLength(2);
  });

  it('sans passStartedAt, chaque envoi garde son propre budget (comportement inchangé)', async () => {
    // Arrange : l'horloge est déjà loin, mais aucun début de passage n'est donné.
    doubles.clock = 10 * DISPATCH_TIME_BUDGET_MS;
    doubles.invitationClaimed = [ALICE];

    // Act
    const result = await dispatchInvitationEmails(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'dispatched', sent: 1, failed: 0 });
  });
});
