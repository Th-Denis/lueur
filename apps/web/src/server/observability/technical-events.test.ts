/**
 * Tests du journal technique, seul point d'écriture vers la sortie du
 * processus.
 *
 * Règle protégée (règle 5) : une seule ligne JSON par événement, avec
 * exactement trois champs (niveau, code fermé, date) et aucun champ libre où
 * pourrait passer un email, un jeton ou un message d'erreur.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reportTechnicalEvent } from './technical-events';

beforeEach(() => {
  // Heure simulée : la ligne ne dépend pas de l'horloge réelle.
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T09:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reportTechnicalEvent', () => {
  it.each(['warn', 'error'] as const)(
    'écrit une seule ligne JSON au niveau %s, sans aucun autre champ',
    (level) => {
      // Arrange
      const output = vi.spyOn(console, level).mockImplementation(() => undefined);

      // Act
      reportTechnicalEvent(level, 'pwned_passwords_unavailable');

      // Assert
      expect(output).toHaveBeenCalledTimes(1);
      const args = output.mock.calls[0] ?? [];
      expect(args).toHaveLength(1);
      const line = String(args[0]);
      expect(line).not.toContain('\n');
      expect(JSON.parse(line)).toStrictEqual({
        level,
        event: 'pwned_passwords_unavailable',
        at: '2026-12-01T09:00:00.000Z',
      });
    },
  );

  it('n’écrit rien sur les autres sorties', () => {
    // Arrange
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Act
    reportTechnicalEvent('error', 'audit_log_unavailable');

    // Assert
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('n’accepte qu’un niveau et un code : aucun argument libre', () => {
    // La signature elle-même interdit une donnée associée (vérifié par le typecheck).
    expect(reportTechnicalEvent).toHaveLength(2);
  });
});
