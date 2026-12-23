/**
 * Tests du `fetch` des clients Supabase (ASVS 15.3.2) : chacun des trois
 * clients refuse les redirections, le client service_role compris.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  createEphemeralSupabaseClient,
  createServiceSupabaseClient,
  createUserSupabaseClientWithCookies,
  fetchWithoutRedirect,
} from './clients';

vi.mock('../config/environment', () => ({
  getServerEnvironment: () => ({
    SUPABASE_URL: 'https://projet.example',
    SUPABASE_ANON_KEY: 'cle-anon-factice-de-test',
    SUPABASE_SERVICE_ROLE_KEY: 'cle-service-factice-de-test',
  }),
}));

const fetchSpy = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchSpy.mockReset().mockImplementation(() => Promise.resolve(Response.json([])));
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('impose le refus des redirections, sans perdre les autres options', async () => {
  // Act
  await fetchWithoutRedirect('https://projet.example/x', { method: 'POST', redirect: 'follow' });

  // Assert
  expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('https://projet.example/x', {
    method: 'POST',
    redirect: 'error',
  });
});

it.each([
  [
    'utilisateur',
    () => createUserSupabaseClientWithCookies({ getAll: () => [], setAll: () => undefined }),
  ],
  ['isolé', createEphemeralSupabaseClient],
  ['service_role', createServiceSupabaseClient],
])('client %s : aucune redirection suivie', async (_label, createClient) => {
  // Act
  await createClient().from('devices').select('id');

  // Assert
  expect(fetchSpy).toHaveBeenCalledOnce();
  expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');
});
