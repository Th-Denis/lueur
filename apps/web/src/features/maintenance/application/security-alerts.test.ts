/**
 * Tests du contrôle des alertes sur comportements anormaux (étape 8c,
 * ADR 0040, D3 et D4), avec des doublures (aucune base, aucun SMTP).
 *
 * Règles protégées :
 * - seuils de l'ADR (D3), à la limite exacte : seuil − 1 ne déclenche rien,
 *   seuil déclenche ; un seul signal suffit pour sa catégorie ; ordre fixe
 *   des catégories (`sign_in`, `downloads`, `access_refused`) ;
 * - panne de lecture des signaux → `security_signals_unavailable`, rien
 *   d'autre (ni réservation, ni envoi) ;
 * - aucun seuil atteint → ni réservation, ni envoi, aucun événement ;
 * - chaque catégorie déclenchée est signalée au journal technique
 *   (`security_alert_*`), même sans adresse d'exploitation ; sans adresse,
 *   rien n'est réservé (une réservation sans envoi bloquerait 6 h) ;
 * - réservation AVANT l'envoi (deux passages simultanés n'envoient pas deux
 *   fois) ; réservation en panne → aucun envoi ; seul ce qui est réservé
 *   part, dans l'ordre d'affichage ; une catégorie renvoyée sans avoir été
 *   demandée est ignorée ;
 * - dépassement fort (relecture 8c-1, N3) : une catégorie dont un signal
 *   atteint 5 × son seuil part même sans réservation (5 × seuil − 1 : non) ;
 *   jamais sans adresse d'exploitation, ni si la réservation est en panne ;
 * - échec d'envoi → `security_alert_mail_failed`, `sent` à 0 ;
 * - règle 5 : le journal technique ne reçoit que des lignes JSON de trois
 *   champs (`level`, `event`, `at`), sans aucun nombre de signaux.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { SecuritySignals } from './ports';
import {
  runSecurityAlerts,
  SECURITY_ALERT_CATEGORIES,
  SECURITY_ALERT_THRESHOLDS,
  STRONG_OVERSHOOT_FACTOR,
  stronglyTriggeredCategories,
  triggeredCategories,
} from './security-alerts';
import {
  createSecurityAlertDoubles,
  QUIET_SIGNALS,
  type SecurityAlertDoubles,
} from './test-doubles';

/**
 * Seuils de l'ADR 0040 (D3), recopiés depuis l'ADR et non depuis le code :
 * un seuil modifié dans le code sans mise à jour de l'ADR fait échouer ce
 * test.
 */
const ADR_THRESHOLDS: readonly [keyof SecuritySignals, number, string][] = [
  ['signInFailed', 50, 'sign_in'],
  ['signInThrottled', 20, 'sign_in'],
  ['signInLocked', 5, 'sign_in'],
  ['downloadHeavy', 1, 'downloads'],
  ['downloadLocked', 1, 'downloads'],
  ['accessRefused', 20, 'access_refused'],
];

/**
 * Signaux qui déclenchent les trois catégories, chacune pile à son seuil
 * (aucun dépassement fort : seule la réservation décide de l'envoi).
 */
const ALL_AT_THRESHOLD: SecuritySignals = {
  signInFailed: 50,
  signInThrottled: 0,
  signInLocked: 0,
  downloadHeavy: 0,
  downloadLocked: 1,
  accessRefused: 20,
};

/**
 * Signaux qui déclenchent les trois catégories, en dépassement fort
 * (valeurs reconnaissables, pour vérifier qu'aucune n'est journalisée).
 */
const ALL_TRIGGERED: SecuritySignals = {
  signInFailed: 731,
  signInThrottled: 0,
  signInLocked: 0,
  downloadHeavy: 0,
  downloadLocked: 977,
  accessRefused: 853,
};

let doubles: SecurityAlertDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createSecurityAlertDoubles();
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Lignes écrites dans le journal technique pendant le test.
 *
 * @returns Les lignes brutes.
 */
function loggedLines(): string[] {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
}

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return loggedLines().map((line) => (JSON.parse(line) as { event: string }).event);
}

describe('SECURITY_ALERT_THRESHOLDS et triggeredCategories', () => {
  it('reprend exactement les seuils de l’ADR 0040, et un dépassement fort à 5 fois le seuil', () => {
    // Arrange : table attendue, reconstruite depuis l'ADR.
    const expected: Record<string, Record<string, number>> = {};
    for (const [signal, threshold, category] of ADR_THRESHOLDS) {
      expected[category] = { ...expected[category], [signal]: threshold };
    }

    // Assert
    expect(SECURITY_ALERT_THRESHOLDS).toEqual(expected);
    expect(SECURITY_ALERT_CATEGORIES).toEqual(['sign_in', 'downloads', 'access_refused']);
    expect(STRONG_OVERSHOOT_FACTOR).toBe(5);
  });

  it('ne déclenche rien quand tous les signaux sont à zéro', () => {
    expect(triggeredCategories(QUIET_SIGNALS)).toEqual([]);
  });

  it('ne déclenche rien quand chaque signal est juste sous son seuil, tous ensemble', () => {
    // Arrange : tous les signaux à seuil − 1 en même temps (pas de cumul).
    const below = Object.fromEntries(
      ADR_THRESHOLDS.map(([signal, threshold]) => [signal, threshold - 1]),
    ) as unknown as SecuritySignals;

    // Act + Assert
    expect(triggeredCategories(below)).toEqual([]);
  });

  it.each(ADR_THRESHOLDS)(
    '%s : seuil − 1 ne déclenche rien, le seuil (%i) déclenche %s',
    (signal, threshold, category) => {
      // Arrange
      const below = { ...QUIET_SIGNALS, [signal]: threshold - 1 };
      const atThreshold = { ...QUIET_SIGNALS, [signal]: threshold };
      const above = { ...QUIET_SIGNALS, [signal]: threshold + 1 };

      // Act + Assert
      expect(triggeredCategories(below)).toEqual([]);
      expect(triggeredCategories(atThreshold)).toEqual([category]);
      expect(triggeredCategories(above)).toEqual([category]);
    },
  );

  it.each(ADR_THRESHOLDS)(
    '%s : dépassement fort à 5 × %i exactement (5 × seuil − 1 : non), catégorie %s',
    (signal, threshold, category) => {
      // Arrange
      const strongLimit = threshold * 5;

      // Act + Assert
      expect(stronglyTriggeredCategories({ ...QUIET_SIGNALS, [signal]: strongLimit - 1 })).toEqual(
        [],
      );
      expect(stronglyTriggeredCategories({ ...QUIET_SIGNALS, [signal]: strongLimit })).toEqual([
        category,
      ]);
    },
  );

  it('ne voit aucun dépassement fort pile aux seuils', () => {
    expect(stronglyTriggeredCategories(ALL_AT_THRESHOLD)).toEqual([]);
  });

  it('rend les catégories dans l’ordre fixe sign_in, downloads, access_refused', () => {
    // Act + Assert
    expect(triggeredCategories(ALL_TRIGGERED)).toEqual(['sign_in', 'downloads', 'access_refused']);
    expect(triggeredCategories({ ...QUIET_SIGNALS, accessRefused: 20, signInLocked: 5 })).toEqual([
      'sign_in',
      'access_refused',
    ]);
  });
});

describe('runSecurityAlerts : lecture des signaux', () => {
  it('signale security_signals_unavailable et ne fait rien d’autre si la lecture échoue', async () => {
    // Arrange
    doubles.settings.signals = null;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 0, sent: 0 });
    expect(doubles.calls).toEqual(['signals.readSignals']);
    expect(technicalEvents()).toEqual(['security_signals_unavailable']);
  });

  it('ne réserve ni n’envoie rien, et n’écrit rien, quand aucun seuil n’est atteint', async () => {
    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 0, sent: 0 });
    expect(doubles.calls).toEqual(['signals.readSignals']);
    expect(loggedLines()).toEqual([]);
  });
});

describe('runSecurityAlerts : journal technique', () => {
  it('signale chaque catégorie déclenchée, même sans adresse d’exploitation, sans rien réserver', async () => {
    // Arrange : aucune adresse configurée.
    doubles = createSecurityAlertDoubles({ withMailer: false });
    doubles.settings.signals = ALL_TRIGGERED;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert : trois événements, aucune réservation (elle bloquerait 6 h
    // une alerte jamais envoyée).
    expect(outcome).toEqual({ triggered: 3, sent: 0 });
    expect(technicalEvents()).toEqual([
      'security_alert_sign_in',
      'security_alert_downloads',
      'security_alert_access_refused',
    ]);
    expect(doubles.calls).toEqual(['signals.readSignals']);
  });

  it('signale la catégorie déclenchée même si la réservation ne lui accorde aucun envoi', async () => {
    // Arrange : alerte déjà envoyée il y a moins de 6 h.
    doubles.settings.signals = { ...QUIET_SIGNALS, accessRefused: 20 };
    doubles.settings.claimed = [];

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 1, sent: 0 });
    expect(technicalEvents()).toEqual(['security_alert_access_refused']);
    expect(doubles.sent).toEqual([]);
  });

  it('n’écrit que des lignes JSON de trois champs, sans aucun nombre de signaux', async () => {
    // Arrange : tout déclenché, puis l'envoi échoue (le plus d'événements).
    doubles.settings.signals = ALL_TRIGGERED;
    doubles.settings.delivered = false;

    // Act
    await runSecurityAlerts(doubles.dependencies);

    // Assert
    const lines = loggedLines();
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(['at', 'event', 'level']);
      expect(parsed['event']).toMatch(/^[a-z_]+$/);
    }
    // Pourquoi retirer `at` avant de chercher les nombres : l'horodatage peut
    // contenir par hasard l'un d'eux (millisecondes « 977 », par exemple), ce
    // qui faisait échouer ce test une fois sur quelques centaines.
    const withoutTimestamps = lines
      .map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return JSON.stringify({ ...parsed, at: null });
      })
      .join('\n');
    for (const value of Object.values(ALL_TRIGGERED).filter((count) => count > 0)) {
      expect(withoutTimestamps).not.toContain(String(value));
    }
  });
});

describe('runSecurityAlerts : réservation puis envoi', () => {
  it('réserve les catégories déclenchées AVANT d’envoyer un seul email groupé', async () => {
    // Arrange
    doubles.settings.signals = ALL_TRIGGERED;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert : ordre lecture → réservation → envoi, un seul email.
    expect(outcome).toEqual({ triggered: 3, sent: 1 });
    expect(doubles.calls).toEqual([
      'signals.readSignals',
      'signals.claimAlerts sign_in,downloads,access_refused',
      'mailer.send sign_in,downloads,access_refused',
    ]);
    expect(doubles.sent).toEqual([
      { categories: ['sign_in', 'downloads', 'access_refused'], signals: ALL_TRIGGERED },
    ]);
    expect(technicalEvents()).not.toContain('security_alert_mail_failed');
  });

  it('ne réserve que les catégories déclenchées', async () => {
    // Arrange
    doubles.settings.signals = { ...QUIET_SIGNALS, downloadHeavy: 1 };

    // Act
    await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(doubles.calls).toEqual([
      'signals.readSignals',
      'signals.claimAlerts downloads',
      'mailer.send downloads',
    ]);
  });

  it('n’envoie rien et signale security_signals_unavailable si la réservation échoue', async () => {
    // Arrange
    doubles.settings.signals = { ...QUIET_SIGNALS, accessRefused: 20 };
    doubles.settings.claimed = null;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 1, sent: 0 });
    expect(doubles.sent).toEqual([]);
    expect(technicalEvents()).toEqual([
      'security_alert_access_refused',
      'security_signals_unavailable',
    ]);
  });

  it('n’envoie que les catégories réservées, dans l’ordre d’affichage', async () => {
    // Arrange : la base rend les catégories dans l'ordre alphabétique, et
    // refuse `downloads` (alertée il y a moins de 6 h). Aucun dépassement fort.
    doubles.settings.signals = ALL_AT_THRESHOLD;
    doubles.settings.claimed = ['access_refused', 'sign_in'];

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 3, sent: 1 });
    expect(doubles.sent.map((mail) => mail.categories)).toEqual([['sign_in', 'access_refused']]);
  });

  it('ignore une catégorie renvoyée par la base sans avoir été demandée', async () => {
    // Arrange : seule access_refused est déclenchée ; la base renvoie en plus
    // sign_in et une valeur inconnue.
    doubles.settings.signals = { ...QUIET_SIGNALS, accessRefused: 20 };
    doubles.settings.claimed = ['sign_in', 'access_refused', 'inconnue'];

    // Act
    await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(doubles.sent.map((mail) => mail.categories)).toEqual([['access_refused']]);
  });

  it('n’envoie rien quand la base ne renvoie que des catégories non demandées', async () => {
    // Arrange
    doubles.settings.signals = { ...QUIET_SIGNALS, accessRefused: 20 };
    doubles.settings.claimed = ['sign_in'];

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 1, sent: 0 });
    expect(doubles.sent).toEqual([]);
  });

  it('signale security_alert_mail_failed et rend sent à 0 si l’envoi échoue', async () => {
    // Arrange
    doubles.settings.signals = { ...QUIET_SIGNALS, signInThrottled: 20 };
    doubles.settings.delivered = false;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert : la réservation a bien eu lieu avant l'échec (pas de renvoi
    // avant 6 h, choix de l'ADR, D4).
    expect(outcome).toEqual({ triggered: 1, sent: 0 });
    expect(doubles.calls).toEqual([
      'signals.readSignals',
      'signals.claimAlerts sign_in',
      'mailer.send sign_in',
    ]);
    expect(technicalEvents()).toEqual(['security_alert_sign_in', 'security_alert_mail_failed']);
  });
});

describe('runSecurityAlerts : dépassement fort sans réservation', () => {
  it.each(ADR_THRESHOLDS)(
    '%s à 5 × %i − 1, non réservée (%s) : aucun envoi',
    async (signal, threshold) => {
      // Arrange : catégorie alertée il y a moins de 6 h.
      doubles.settings.signals = { ...QUIET_SIGNALS, [signal]: threshold * 5 - 1 };
      doubles.settings.claimed = [];

      // Act
      const outcome = await runSecurityAlerts(doubles.dependencies);

      // Assert
      expect(outcome).toEqual({ triggered: 1, sent: 0 });
      expect(doubles.sent).toEqual([]);
    },
  );

  it.each(ADR_THRESHOLDS)(
    '%s à 5 × %i exactement, non réservée : envoi de %s, après la réservation',
    async (signal, threshold, category) => {
      // Arrange
      doubles.settings.signals = { ...QUIET_SIGNALS, [signal]: threshold * 5 };
      doubles.settings.claimed = [];

      // Act
      const outcome = await runSecurityAlerts(doubles.dependencies);

      // Assert : la réservation est toujours demandée avant l'envoi.
      expect(outcome).toEqual({ triggered: 1, sent: 1 });
      expect(doubles.calls).toEqual([
        'signals.readSignals',
        `signals.claimAlerts ${category}`,
        `mailer.send ${category}`,
      ]);
    },
  );

  it('ajoute une catégorie en dépassement fort aux catégories réservées, dans l’ordre d’affichage', async () => {
    // Arrange : sign_in réservée (au seuil), access_refused non réservée
    // mais à 5 × son seuil, downloads ni réservée ni en dépassement fort.
    doubles.settings.signals = { ...ALL_AT_THRESHOLD, accessRefused: 100 };
    doubles.settings.claimed = ['sign_in'];

    // Act
    await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(doubles.sent.map((mail) => mail.categories)).toEqual([['sign_in', 'access_refused']]);
  });

  it('n’envoie rien en dépassement fort si la réservation est en panne', async () => {
    // Arrange
    doubles.settings.signals = ALL_TRIGGERED;
    doubles.settings.claimed = null;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 3, sent: 0 });
    expect(doubles.sent).toEqual([]);
    expect(technicalEvents()).toContain('security_signals_unavailable');
  });

  it('n’envoie rien en dépassement fort sans adresse d’exploitation', async () => {
    // Arrange
    doubles = createSecurityAlertDoubles({ withMailer: false });
    doubles.settings.signals = ALL_TRIGGERED;

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 3, sent: 0 });
    expect(doubles.calls).toEqual(['signals.readSignals']);
  });
});
