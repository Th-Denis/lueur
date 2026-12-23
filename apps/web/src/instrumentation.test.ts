/**
 * Tests du signalement des exceptions imprévues (ASVS 16.3.4).
 */
import { expect, it, vi } from 'vitest';

import { onRequestError } from './instrumentation';

it('n’écrit qu’un code fixe, sans rien de l’erreur ni de la requête', () => {
  // Arrange
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  // Act : Next.js passe l'erreur et la requête, ignorées.
  const hook: (...values: unknown[]) => void = onRequestError;
  hook(new Error('secret-temoin'), {
    path: '/auth/callback?code=secret-temoin',
  });

  // Assert
  expect(output).toHaveBeenCalledOnce();
  const line = JSON.parse(String(output.mock.calls[0]?.[0])) as Record<string, unknown>;
  expect(Object.keys(line).sort()).toEqual(['at', 'event', 'level']);
  expect(line).toMatchObject({ level: 'error', event: 'unexpected_server_error' });
});
