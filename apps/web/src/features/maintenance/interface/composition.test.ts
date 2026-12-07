/**
 * Tests de l'assemblage des dépendances du contrôle des alertes (étape 8c,
 * ADR 0040, D4), sans réseau : configuration, client Supabase et
 * nodemailer sont remplacés.
 *
 * Règles protégées :
 * - sans `LUEUR_OPS_ALERT_EMAIL`, aucun envoi possible (`mailer` à `null`) :
 *   aucun transport SMTP n'est même créé ;
 * - avec l'adresse, l'envoi part à CETTE adresse, depuis `LUEUR_MAIL_FROM` ;
 * - les signaux passent par le client `service_role`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Fausse configuration, faux nodemailer et faux client `service_role`. */
const { environment, createTransportMock, sendMail, rpc } = vi.hoisted(() => {
  const send = vi.fn(() => Promise.resolve({}));
  const holder: { current: Record<string, unknown> } = { current: {} };
  return {
    environment: holder,
    sendMail: send,
    createTransportMock: vi.fn(() => ({ sendMail: send })),
    rpc: vi.fn(() => Promise.resolve({ data: [], error: null })),
  };
});

vi.mock('../../../server/config/environment', () => ({
  getServerEnvironment: () => environment.current,
}));

vi.mock('../../../server/supabase/clients', () => ({
  createServiceSupabaseClient: () => ({ rpc }),
}));

vi.mock('nodemailer', () => ({ createTransport: createTransportMock }));

import { QUIET_SIGNALS } from '../application/test-doubles';
import { createSecurityAlertDependencies } from './composition';

beforeEach(() => {
  // Configuration neuve à chaque test (aucune adresse d'exploitation).
  environment.current = {
    LUEUR_SMTP_HOST: 'smtp.exemple.test',
    LUEUR_SMTP_PORT: 587,
    LUEUR_SMTP_TLS: 'starttls',
    LUEUR_MAIL_FROM: 'securite@lueur.example',
  };
  createTransportMock.mockClear();
  sendMail.mockClear();
  rpc.mockClear();
});

describe('createSecurityAlertDependencies', () => {
  it('ne crée aucun envoi sans LUEUR_OPS_ALERT_EMAIL', () => {
    // Act
    const dependencies = createSecurityAlertDependencies();

    // Assert
    expect(dependencies.mailer).toBeNull();
    expect(createTransportMock).not.toHaveBeenCalled();
  });

  it('envoie à LUEUR_OPS_ALERT_EMAIL, depuis LUEUR_MAIL_FROM, quand elle est configurée', async () => {
    // Arrange
    environment.current['LUEUR_OPS_ALERT_EMAIL'] = 'exploitation@exemple.test';
    const dependencies = createSecurityAlertDependencies();

    // Act
    const delivered = await dependencies.mailer?.send(['downloads'], QUIET_SIGNALS);

    // Assert
    expect(delivered).toBe(true);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: 'exploitation@exemple.test',
        from: { name: 'Lueur', address: 'securite@lueur.example' },
      }),
    );
  });

  it('lit les signaux par le client service_role', async () => {
    // Act
    await createSecurityAlertDependencies().signals.readSignals();

    // Assert
    expect(rpc).toHaveBeenCalledExactlyOnceWith('read_security_signals');
  });
});
