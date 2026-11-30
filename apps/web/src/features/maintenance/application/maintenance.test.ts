/**
 * Tests du passage de maintenance planifiée (étape 8a, ADR 0022, D2 et D3),
 * avec des doublures (aucune base, aucun stockage).
 *
 * Règles protégées :
 * - ordre : purges de lignes PUIS nettoyage du stockage ; le nettoyage est
 *   tenté même si les purges n'ont pas répondu ;
 * - nettoyage par lots de 500 : un nouveau lot seulement si le précédent
 *   était plein ; arrêt sur lot partiel ou vide ; 10 lots au plus ; plus
 *   aucun lot demandé une fois le budget de durée dépassé (horloge injectée,
 *   jamais l'heure réelle) ;
 * - seuls les noms désignés par la base sont transmis au stockage ;
 * - premier échec de suppression (refus → `null`, ou moins de fichiers
 *   supprimés que demandé) : arrêt, `failed` += fichiers non supprimés,
 *   `media_cleanup_failed` signalé UNE fois ; un nombre supérieur à celui
 *   demandé est borné (relecture 8a, N5) ;
 * - panne de la base aux purges ou au premier lot → `unavailable` ; panne à
 *   un lot ultérieur → compteurs déjà acquis conservés ;
 * - aucun nom de fichier dans le journal technique (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  MAINTENANCE_TIME_BUDGET_MS,
  ORPHAN_BATCH_SIZE,
  ORPHAN_MAX_BATCHES,
  runMaintenance,
} from './maintenance';
import { createMaintenanceDoubles, orphanBatch, type MaintenanceDoubles } from './test-doubles';

/** Appel attendu de la liste des orphelins. */
const LIST = `store.listOrphans ${String(ORPHAN_BATCH_SIZE)}`;

let doubles: MaintenanceDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createMaintenanceDoubles();
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.useRealTimers();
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

describe('runMaintenance : purges puis nettoyage', () => {
  it('exécute les purges, puis supprime les orphelins désignés, et renvoie les compteurs', async () => {
    // Arrange
    doubles.settings.purges = 7;
    const names = orphanBatch(3, 1);
    doubles.settings.batches = [names];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'completed', rows: 7, files: 3, failed: 0 });
    expect(doubles.calls).toEqual(['store.runPurges', LIST, 'remover.remove 3']);
    expect(doubles.removed).toEqual([names]);
    expect(technicalEvents()).toEqual([]);
  });

  it('ne supprime rien et renvoie des zéros quand il n’y a aucun orphelin', async () => {
    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert : lot vide → arrêt, aucun appel au stockage.
    expect(result).toEqual({ outcome: 'completed', rows: 0, files: 0, failed: 0 });
    expect(doubles.calls).toEqual(['store.runPurges', LIST]);
  });

  it('transmet au stockage exactement les noms désignés par la base, lot par lot', async () => {
    // Arrange
    const first = orphanBatch(ORPHAN_BATCH_SIZE, 1);
    const second = orphanBatch(2, 2);
    doubles.settings.batches = [first, second];

    // Act
    await runMaintenance(doubles.dependencies);

    // Assert
    expect(doubles.removed).toEqual([first, second]);
  });
});

describe('runMaintenance : lots du nettoyage', () => {
  it('demande un nouveau lot tant que le précédent était plein, et s’arrête au lot partiel', async () => {
    // Arrange : deux lots pleins puis un lot partiel, puis un lot qui ne
    // doit jamais être demandé.
    doubles.settings.batches = [
      orphanBatch(ORPHAN_BATCH_SIZE, 1),
      orphanBatch(ORPHAN_BATCH_SIZE, 2),
      orphanBatch(ORPHAN_BATCH_SIZE - 1, 3),
      orphanBatch(4, 4),
    ];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: 3 * ORPHAN_BATCH_SIZE - 1,
      failed: 0,
    });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(3);
    expect(doubles.settings.batches).toHaveLength(1);
  });

  it('s’arrête sur un lot vide après un lot plein', async () => {
    // Arrange
    doubles.settings.batches = [orphanBatch(ORPHAN_BATCH_SIZE, 1), []];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'completed', rows: 0, files: ORPHAN_BATCH_SIZE, failed: 0 });
    expect(doubles.calls).toEqual([
      'store.runPurges',
      LIST,
      `remover.remove ${String(ORPHAN_BATCH_SIZE)}`,
      LIST,
    ]);
  });

  it('ne demande jamais plus de 10 lots par passage', async () => {
    // Arrange : plus de lots pleins que le maximum.
    doubles.settings.batches = Array.from({ length: ORPHAN_MAX_BATCHES + 2 }, (_, index) =>
      orphanBatch(ORPHAN_BATCH_SIZE, index),
    );

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(ORPHAN_MAX_BATCHES).toBe(10);
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(10);
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: 10 * ORPHAN_BATCH_SIZE,
      failed: 0,
    });
  });

  it('ne demande plus de lot une fois le budget de durée dépassé', async () => {
    // Arrange : la première suppression « dure » une milliseconde de plus
    // que le budget (horloge injectée, jamais l'heure réelle).
    let clock = 1_000;
    doubles.settings.batches = [
      orphanBatch(ORPHAN_BATCH_SIZE, 1),
      orphanBatch(ORPHAN_BATCH_SIZE, 2),
    ];
    const { remover } = doubles.dependencies;

    // Act
    const result = await runMaintenance({
      ...doubles.dependencies,
      now: () => clock,
      remover: {
        remove: async (names) => {
          clock += MAINTENANCE_TIME_BUDGET_MS + 1;
          return remover.remove(names);
        },
      },
    });

    // Assert : un seul lot traité, le second n'est jamais demandé.
    expect(result).toEqual({ outcome: 'completed', rows: 0, files: ORPHAN_BATCH_SIZE, failed: 0 });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(1);
  });

  it('demande encore un lot quand le budget est atteint exactement, sans être dépassé', async () => {
    // Arrange
    let clock = 0;
    doubles.settings.batches = [orphanBatch(ORPHAN_BATCH_SIZE, 1), orphanBatch(1, 2)];
    const { remover } = doubles.dependencies;

    // Act
    const result = await runMaintenance({
      ...doubles.dependencies,
      now: () => clock,
      remover: {
        remove: async (names) => {
          clock = MAINTENANCE_TIME_BUDGET_MS;
          return remover.remove(names);
        },
      },
    });

    // Assert
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: ORPHAN_BATCH_SIZE + 1,
      failed: 0,
    });
  });

  it('mesure le budget avec Date.now quand aucune horloge n’est injectée', async () => {
    // Arrange : horloge simulée, avancée au-delà du budget pendant la
    // première suppression.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T09:00:00Z'));
    doubles.settings.batches = [
      orphanBatch(ORPHAN_BATCH_SIZE, 1),
      orphanBatch(ORPHAN_BATCH_SIZE, 2),
    ];
    const { remover } = doubles.dependencies;

    // Act
    const result = await runMaintenance({
      store: doubles.dependencies.store,
      remover: {
        remove: async (names) => {
          vi.setSystemTime(Date.now() + MAINTENANCE_TIME_BUDGET_MS + 1);
          return remover.remove(names);
        },
      },
    });

    // Assert
    expect(result).toEqual({ outcome: 'completed', rows: 0, files: ORPHAN_BATCH_SIZE, failed: 0 });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(1);
  });
});

describe('runMaintenance : échecs de suppression', () => {
  it('s’arrête au premier échec, compte le lot en échec et le signale une seule fois', async () => {
    // Arrange : le premier lot réussit, le deuxième échoue, le troisième ne
    // doit jamais être demandé.
    doubles.settings.batches = [
      orphanBatch(ORPHAN_BATCH_SIZE, 1),
      orphanBatch(ORPHAN_BATCH_SIZE, 2),
      orphanBatch(ORPHAN_BATCH_SIZE, 3),
    ];
    doubles.settings.failingRemovals.add(2);

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: ORPHAN_BATCH_SIZE,
      failed: ORPHAN_BATCH_SIZE,
    });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(2);
    expect(technicalEvents()).toEqual(['media_cleanup_failed']);
  });

  it('compte un lot partiel en échec pour sa taille exacte', async () => {
    // Arrange
    doubles.settings.purges = 2;
    doubles.settings.batches = [orphanBatch(3, 1)];
    doubles.settings.failingRemovals.add(1);

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert : le passage reste « completed » ; l'échec est dans `failed`.
    expect(result).toEqual({ outcome: 'completed', rows: 2, files: 0, failed: 3 });
    expect(technicalEvents()).toEqual(['media_cleanup_failed']);
  });
});

describe('runMaintenance : suppressions partielles (relecture 8a, N5)', () => {
  it('compte en échec la différence quand le stockage en supprime moins que demandé, et s’arrête', async () => {
    // Arrange : 500 demandés, 498 supprimés selon le stockage ; un lot
    // suivant qui ne doit jamais être demandé.
    doubles.settings.batches = [
      orphanBatch(ORPHAN_BATCH_SIZE, 1),
      orphanBatch(ORPHAN_BATCH_SIZE, 2),
    ];
    doubles.settings.removalCounts.set(1, ORPHAN_BATCH_SIZE - 2);

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: ORPHAN_BATCH_SIZE - 2,
      failed: 2,
    });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(1);
    expect(technicalEvents()).toEqual(['media_cleanup_failed']);
  });

  it('compte tout le lot en échec quand le stockage dit n’en avoir supprimé aucun', async () => {
    // Arrange : réponse sans erreur mais vide (aucun objet supprimé).
    doubles.settings.batches = [orphanBatch(4, 1)];
    doubles.settings.removalCounts.set(1, 0);

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'completed', rows: 0, files: 0, failed: 4 });
    expect(technicalEvents()).toEqual(['media_cleanup_failed']);
  });

  it('borne au nombre demandé un nombre supprimé supérieur annoncé par le stockage', async () => {
    // Arrange : le stockage prétend en avoir supprimé plus que demandé.
    doubles.settings.batches = [orphanBatch(ORPHAN_BATCH_SIZE, 1), orphanBatch(3, 2)];
    doubles.settings.removalCounts.set(1, ORPHAN_BATCH_SIZE + 40);

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert : jamais plus de fichiers comptés que de noms désignés, et le
    // lot plein « réussi » laisse continuer.
    expect(result).toEqual({
      outcome: 'completed',
      rows: 0,
      files: ORPHAN_BATCH_SIZE + 3,
      failed: 0,
    });
    expect(technicalEvents()).toEqual([]);
  });
});

describe('runMaintenance : base en panne', () => {
  it('renvoie unavailable si les purges échouent, mais tente quand même le nettoyage', async () => {
    // Arrange
    doubles.settings.purges = null;
    doubles.settings.batches = [orphanBatch(2, 1)];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls).toEqual(['store.runPurges', LIST, 'remover.remove 2']);
    expect(technicalEvents()).toEqual(['maintenance_store_unavailable']);
  });

  it('renvoie unavailable si le premier lot d’orphelins échoue, purges faites', async () => {
    // Arrange
    doubles.settings.purges = 4;
    doubles.settings.batches = [null];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls).toEqual(['store.runPurges', LIST]);
    expect(technicalEvents()).toEqual(['maintenance_store_unavailable']);
  });

  it('conserve les compteurs si la base tombe à un lot ultérieur', async () => {
    // Arrange
    doubles.settings.purges = 5;
    doubles.settings.batches = [orphanBatch(ORPHAN_BATCH_SIZE, 1), null, orphanBatch(1, 3)];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert : le premier lot reste compté ; aucun lot après la panne.
    expect(result).toEqual({ outcome: 'completed', rows: 5, files: ORPHAN_BATCH_SIZE, failed: 0 });
    expect(doubles.calls.filter((call) => call === LIST)).toHaveLength(2);
    expect(technicalEvents()).toEqual(['maintenance_store_unavailable']);
  });

  it('renvoie unavailable si les purges ET le premier lot échouent', async () => {
    // Arrange
    doubles.settings.purges = null;
    doubles.settings.batches = [null];

    // Act
    const result = await runMaintenance(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.removed).toEqual([]);
  });
});

describe('runMaintenance : journal technique (règle 5)', () => {
  it('ne journalise aucun nom de fichier, même en cas d’échec ou de panne', async () => {
    // Arrange : un lot supprimé, puis un lot en échec ; puis un passage
    // dont la base tombe au deuxième lot.
    const names = [...orphanBatch(ORPHAN_BATCH_SIZE, 1), ...orphanBatch(3, 2)];
    doubles.settings.batches = [names.slice(0, ORPHAN_BATCH_SIZE), names.slice(ORPHAN_BATCH_SIZE)];
    doubles.settings.failingRemovals.add(2);

    // Act
    await runMaintenance(doubles.dependencies);
    doubles.settings.batches = [orphanBatch(ORPHAN_BATCH_SIZE, 4), null];
    await runMaintenance(doubles.dependencies);

    // Assert : seuls des codes fermés, aucun fragment de chemin.
    const logged = loggedLines().join('\n');
    expect(technicalEvents()).toEqual(['media_cleanup_failed', 'maintenance_store_unavailable']);
    expect(logged).not.toContain('0190f0f0');
    expect(logged).not.toContain('/photo');
    for (const line of loggedLines()) {
      expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['at', 'event', 'level']);
    }
  });
});
