/**
 * Tests du contrôle des alertes sur comportements anormaux (étape 8c,
 * ADR 0040, D3 et D4), avec des doublures (aucune base, aucun SMTP).
 *
 * Règles protégées :
 * - seuils de l'ADR (D3), à la limite exacte : seuil − 1 ne déclenche rien,
 *   seuil déclenche ; un seul signal suffit pour sa catégorie ; ordre fixe
 *   des catégories (`sign_in`, `downloads`, `access_refused`, `egress`) ;
 * - catégorie `egress` (ADR 0051, D2) : 1 Gio livré au total sur 24 h, ou
 *   512 Mio à un seul compte, déclenchent ; un octet de moins, non ; les
 *   nombres d'octets au-delà de 2^31 sont comparés sans perte ;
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
 *   atteint son seuil fort part même sans réservation (seuil fort − 1 :
 *   non) ; seuil fort = 5 × le seuil, sauf pour `egress` (ADR 0051,
 *   relecture N2) : 2 Gio au total, 1 Gio pour un compte, car 5 × 512 Mio
 *   dépasserait le quota de 1 Gio par compte et ne serait jamais atteint ;
 *   chaque seuil fort reste atteignable ; jamais sans adresse
 *   d'exploitation, ni si la réservation est en panne ;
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
  STRONG_OVERSHOOT_THRESHOLDS,
  strongThreshold,
  stronglyTriggeredCategories,
  triggeredCategories,
} from './security-alerts';
import {
  createSecurityAlertDoubles,
  QUIET_SIGNALS,
  type SecurityAlertDoubles,
} from './test-doubles';

/** Un gibioctet et un mébioctet, écrits en toutes lettres (ADR 0051). */
const GIB = 1_073_741_824;
const MIB = 1_048_576;

/**
 * Quota de volume par compte sur 24 h (ADR 0051, D1), recopié depuis l'ADR :
 * aucun compte ne peut dépasser cette valeur dans la fenêtre des signaux.
 */
const ACCOUNT_VOLUME_QUOTA = GIB;

/**
 * Seuils de l'ADR 0040 (D3) et de l'ADR 0051 (D2), recopiés depuis les ADR
 * et non depuis le code : un seuil modifié dans le code sans mise à jour de
 * l'ADR fait échouer ce test. Quatrième colonne : seuil de dépassement fort
 * (5 × le seuil ; valeurs fixées pour egress, relecture N2 de l'ADR 0051).
 */
const ADR_THRESHOLDS: readonly [keyof SecuritySignals, number, string, number][] = [
  ['signInFailed', 50, 'sign_in', 250],
  ['signInThrottled', 20, 'sign_in', 100],
  ['signInLocked', 5, 'sign_in', 25],
  ['downloadHeavy', 1, 'downloads', 5],
  ['downloadLocked', 1, 'downloads', 5],
  ['accessRefused', 20, 'access_refused', 100],
  ['deliveredBytes24h', GIB, 'egress', 2 * GIB],
  ['maxAccountDeliveredBytes24h', 512 * MIB, 'egress', GIB],
];

/**
 * Signaux qui déclenchent les quatre catégories, chacune pile à son seuil
 * (aucun dépassement fort : seule la réservation décide de l'envoi).
 */
const ALL_AT_THRESHOLD: SecuritySignals = {
  signInFailed: 50,
  signInThrottled: 0,
  signInLocked: 0,
  downloadHeavy: 0,
  downloadLocked: 1,
  accessRefused: 20,
  deliveredBytes24h: GIB,
  maxAccountDeliveredBytes24h: 0,
};

/**
 * Signaux qui déclenchent les quatre catégories, en dépassement fort
 * (valeurs reconnaissables, pour vérifier qu'aucune n'est journalisée).
 * Volume total au-delà de 5 Gio, donc au-delà de 2^32 (entier sûr en JS).
 */
const ALL_TRIGGERED: SecuritySignals = {
  signInFailed: 731,
  signInThrottled: 0,
  signInLocked: 0,
  downloadHeavy: 0,
  downloadLocked: 977,
  accessRefused: 853,
  deliveredBytes24h: 5_987_654_321,
  maxAccountDeliveredBytes24h: 987_654_321,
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
  it('reprend exactement les seuils des ADR 0040 et 0051, et un dépassement fort à 5 fois le seuil', () => {
    // Arrange : table attendue, reconstruite depuis l'ADR.
    const expected: Record<string, Record<string, number>> = {};
    for (const [signal, threshold, category] of ADR_THRESHOLDS) {
      expected[category] = { ...expected[category], [signal]: threshold };
    }

    // Assert
    expect(SECURITY_ALERT_THRESHOLDS).toEqual(expected);
    expect(SECURITY_ALERT_CATEGORIES).toEqual(['sign_in', 'downloads', 'access_refused', 'egress']);
    expect(STRONG_OVERSHOOT_FACTOR).toBe(5);
  });

  it('fixe à la main les seuils forts de egress seulement : 2 Gio au total, 1 Gio pour un compte', () => {
    // Assert : valeurs exactes, en octets ; aucune autre catégorie.
    expect(STRONG_OVERSHOOT_THRESHOLDS).toEqual({
      egress: { deliveredBytes24h: 2_147_483_648, maxAccountDeliveredBytes24h: 1_073_741_824 },
    });
  });

  it.each(ADR_THRESHOLDS)(
    'strongThreshold(%s, seuil %i, %s) vaut %i',
    (signal, threshold, category, strong) => {
      // Act + Assert
      expect(
        strongThreshold(category as (typeof SECURITY_ALERT_CATEGORIES)[number], signal, threshold),
      ).toBe(strong);
    },
  );

  it('garde 5 × le seuil pour toute catégorie autre que egress', () => {
    // Act + Assert : même un seuil arbitraire suit le facteur.
    expect(strongThreshold('sign_in', 'signInFailed', 7)).toBe(35);
    expect(strongThreshold('downloads', 'downloadLocked', 3)).toBe(15);
    expect(strongThreshold('access_refused', 'accessRefused', 11)).toBe(55);
  });

  it.each(ADR_THRESHOLDS)(
    'seuil fort de %s atteignable et au-dessus du seuil (%i), catégorie %s',
    (signal, threshold, _category, strong) => {
      // Assert : un seuil fort sous le seuil enverrait à chaque passage ; un
      // seuil fort par compte au-delà du quota ne serait jamais atteint
      // (aucun compte ne peut recevoir plus de 1 Gio sur 24 h, ADR 0051, D1).
      expect(strong).toBeGreaterThan(threshold);
      expect(Number.isSafeInteger(strong)).toBe(true);
      if (signal === 'maxAccountDeliveredBytes24h') {
        expect(strong).toBeLessThanOrEqual(ACCOUNT_VOLUME_QUOTA);
      }
    },
  );

  it('egress : 1 Gio au total ou 512 Mio pour un compte déclenchent, un octet de moins non', () => {
    // Arrange : valeurs écrites en octets, sans passer par la table.
    const totalBelow = { ...QUIET_SIGNALS, deliveredBytes24h: 1_073_741_823 };
    const totalAt = { ...QUIET_SIGNALS, deliveredBytes24h: 1_073_741_824 };
    const accountBelow = { ...QUIET_SIGNALS, maxAccountDeliveredBytes24h: 536_870_911 };
    const accountAt = { ...QUIET_SIGNALS, maxAccountDeliveredBytes24h: 536_870_912 };
    const bothBelow = {
      ...QUIET_SIGNALS,
      deliveredBytes24h: 1_073_741_823,
      maxAccountDeliveredBytes24h: 536_870_911,
    };

    // Act + Assert
    expect(triggeredCategories(totalBelow)).toEqual([]);
    expect(triggeredCategories(totalAt)).toEqual(['egress']);
    expect(triggeredCategories(accountBelow)).toEqual([]);
    expect(triggeredCategories(accountAt)).toEqual(['egress']);
    expect(triggeredCategories(bothBelow)).toEqual([]);
  });

  it('egress : un compte au quota (1 Gio) est un dépassement fort, un octet de moins non', () => {
    // Arrange : un seul compte a consommé tout son quota de volume (ADR 0051,
    // D1) ; c'est aussi le total (sous les 2 Gio du seuil fort total).
    const oneAccountAtQuota = {
      ...QUIET_SIGNALS,
      deliveredBytes24h: GIB,
      maxAccountDeliveredBytes24h: GIB,
    };
    const oneAccountJustBelow = {
      ...QUIET_SIGNALS,
      deliveredBytes24h: GIB - 1,
      maxAccountDeliveredBytes24h: GIB - 1,
    };

    // Act + Assert
    expect(triggeredCategories(oneAccountAtQuota)).toEqual(['egress']);
    expect(stronglyTriggeredCategories(oneAccountAtQuota)).toEqual(['egress']);
    expect(triggeredCategories(oneAccountJustBelow)).toEqual(['egress']);
    expect(stronglyTriggeredCategories(oneAccountJustBelow)).toEqual([]);
  });

  it('egress : dépassement fort à 2 Gio au total ou 1 Gio pour un compte, pas un octet avant', () => {
    // Act + Assert : nombres au-delà de 2^31, comparés sans perte.
    expect(
      stronglyTriggeredCategories({ ...QUIET_SIGNALS, deliveredBytes24h: 2_147_483_647 }),
    ).toEqual([]);
    expect(
      stronglyTriggeredCategories({ ...QUIET_SIGNALS, deliveredBytes24h: 2_147_483_648 }),
    ).toEqual(['egress']);
    expect(
      stronglyTriggeredCategories({ ...QUIET_SIGNALS, maxAccountDeliveredBytes24h: 1_073_741_823 }),
    ).toEqual([]);
    expect(
      stronglyTriggeredCategories({ ...QUIET_SIGNALS, maxAccountDeliveredBytes24h: 1_073_741_824 }),
    ).toEqual(['egress']);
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
    '%s (seuil %i, %s) : dépassement fort à %i exactement, pas un de moins',
    (signal, _threshold, category, strongLimit) => {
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

  it('rend les catégories dans l’ordre fixe sign_in, downloads, access_refused, egress', () => {
    // Act + Assert
    expect(triggeredCategories(ALL_TRIGGERED)).toEqual([
      'sign_in',
      'downloads',
      'access_refused',
      'egress',
    ]);
    expect(
      triggeredCategories({
        ...QUIET_SIGNALS,
        maxAccountDeliveredBytes24h: 512 * MIB,
        signInLocked: 5,
      }),
    ).toEqual(['sign_in', 'egress']);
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

    // Assert : quatre événements, aucune réservation (elle bloquerait 6 h
    // une alerte jamais envoyée).
    expect(outcome).toEqual({ triggered: 4, sent: 0 });
    expect(technicalEvents()).toEqual([
      'security_alert_sign_in',
      'security_alert_downloads',
      'security_alert_access_refused',
      'security_alert_egress',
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
    expect(lines).toHaveLength(5);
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
    expect(outcome).toEqual({ triggered: 4, sent: 1 });
    expect(doubles.calls).toEqual([
      'signals.readSignals',
      'signals.claimAlerts sign_in,downloads,access_refused,egress',
      'mailer.send sign_in,downloads,access_refused,egress',
    ]);
    expect(doubles.sent).toEqual([
      { categories: ['sign_in', 'downloads', 'access_refused', 'egress'], signals: ALL_TRIGGERED },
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
    doubles.settings.claimed = ['access_refused', 'egress', 'sign_in'];

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert
    expect(outcome).toEqual({ triggered: 4, sent: 1 });
    expect(doubles.sent.map((mail) => mail.categories)).toEqual([
      ['sign_in', 'access_refused', 'egress'],
    ]);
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
    '%s (seuil %i, %s) à son seuil fort %i − 1, non réservée : aucun envoi',
    async (signal, _threshold, _category, strong) => {
      // Arrange : catégorie alertée il y a moins de 6 h.
      doubles.settings.signals = { ...QUIET_SIGNALS, [signal]: strong - 1 };
      doubles.settings.claimed = [];

      // Act
      const outcome = await runSecurityAlerts(doubles.dependencies);

      // Assert
      expect(outcome).toEqual({ triggered: 1, sent: 0 });
      expect(doubles.sent).toEqual([]);
    },
  );

  it.each(ADR_THRESHOLDS)(
    '%s (seuil %i) à son seuil fort exactement, non réservée : envoi de %s, après la réservation',
    async (signal, _threshold, category, strong) => {
      // Arrange
      doubles.settings.signals = { ...QUIET_SIGNALS, [signal]: strong };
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
    // mais à 5 × son seuil, downloads et egress ni réservées ni en
    // dépassement fort.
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
    expect(outcome).toEqual({ triggered: 4, sent: 0 });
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
    expect(outcome).toEqual({ triggered: 4, sent: 0 });
    expect(doubles.calls).toEqual(['signals.readSignals']);
  });

  it('egress : un compte au quota, déjà alerté il y a moins de 6 h : l’email part quand même', async () => {
    // Arrange : la réservation refuse egress (dernier email récent) ; un
    // compte a atteint son quota de 1 Gio (seuil fort par compte).
    doubles.settings.signals = {
      ...QUIET_SIGNALS,
      deliveredBytes24h: GIB,
      maxAccountDeliveredBytes24h: GIB,
    };
    doubles.settings.claimed = [];

    // Act
    const outcome = await runSecurityAlerts(doubles.dependencies);

    // Assert : réservation demandée avant l'envoi, puis envoi de egress seule.
    expect(outcome).toEqual({ triggered: 1, sent: 1 });
    expect(doubles.calls).toEqual([
      'signals.readSignals',
      'signals.claimAlerts egress',
      'mailer.send egress',
    ]);
    expect(technicalEvents()).toEqual(['security_alert_egress']);
  });
});
