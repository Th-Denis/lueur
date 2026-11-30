/**
 * Tests de la configuration du serveur web.
 *
 * Règles protégées :
 * - une variable manquante ou mal formée empêche de démarrer (pas de mode
 *   dégradé silencieux) ;
 * - l'erreur cite le NOM des variables fautives, jamais leur valeur (règle 5) ;
 * - `LUEUR_TRUST_PROXY` vaut faux par défaut (sinon un client choisirait son IP).
 *
 * Les valeurs ci-dessous sont factices (aucun secret réel).
 */
import { describe, expect, it } from 'vitest';

import { parseServerEnvironment, ServerConfigurationError } from './environment';

/** Valeurs factices valides. */
const VALID = {
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_ANON_KEY: 'factice-'.repeat(4),
  SUPABASE_SERVICE_ROLE_KEY: 'cle-service-factice-de-test-ABCDEFGHIJ',
  LUEUR_SERVER_SECRET: btoa('secret-factice-de-test'),
  LUEUR_SITE_URL: 'https://lueur.example',
  LUEUR_SMTP_HOST: 'smtp.lueur.example',
  LUEUR_SMTP_PORT: '587',
  LUEUR_MAIL_FROM: 'securite@lueur.example',
} as const;

/**
 * Lit l'erreur levée par la validation.
 *
 * @param source - Variables à valider.
 * @returns L'erreur de configuration.
 */
function configurationError(source: Record<string, string | undefined>): ServerConfigurationError {
  try {
    parseServerEnvironment(source);
  } catch (error) {
    if (error instanceof ServerConfigurationError) {
      return error;
    }
    throw error;
  }
  throw new Error('La configuration aurait dû être refusée.');
}

describe('parseServerEnvironment', () => {
  it('accepte une configuration complète et applique les valeurs par défaut', () => {
    // Act
    const environment = parseServerEnvironment(VALID);

    // Assert
    expect(environment.LUEUR_TRUST_PROXY).toBe(false);
    expect(environment.LUEUR_HIBP_API_URL).toBe('https://api.pwnedpasswords.com');
    expect(environment.SUPABASE_SERVICE_ROLE_KEY).toBe(VALID.SUPABASE_SERVICE_ROLE_KEY);
    expect(environment.LUEUR_SMTP_PORT).toBe(587);
    expect(environment.LUEUR_SMTP_TLS).toBe('starttls');
    expect(environment.LUEUR_SMTP_USER).toBeUndefined();
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('lit LUEUR_TRUST_PROXY=%s', (value, expected) => {
    expect(parseServerEnvironment({ ...VALID, LUEUR_TRUST_PROXY: value }).LUEUR_TRUST_PROXY).toBe(
      expected,
    );
  });

  it.each(['1', 'yes', 'TRUE', ''])(
    'refuse LUEUR_TRUST_PROXY=%j (pas de confiance implicite)',
    (value) => {
      expect(configurationError({ ...VALID, LUEUR_TRUST_PROXY: value }).variableNames).toEqual([
        'LUEUR_TRUST_PROXY',
      ]);
    },
  );

  it('cite toutes les variables manquantes', () => {
    // Act
    const error = configurationError({});

    // Assert
    expect([...error.variableNames].sort()).toEqual(
      [
        'LUEUR_MAIL_FROM',
        'LUEUR_SERVER_SECRET',
        'LUEUR_SITE_URL',
        'LUEUR_SMTP_HOST',
        'LUEUR_SMTP_PORT',
        'SUPABASE_ANON_KEY',
        'SUPABASE_SERVICE_ROLE_KEY',
        'SUPABASE_URL',
      ].sort(),
    );
    expect(error.name).toBe('ServerConfigurationError');
  });

  it('cite le nom des variables mal formées, jamais leur valeur', () => {
    // Arrange : valeurs « secrètes » invalides.
    const source = {
      ...VALID,
      SUPABASE_SERVICE_ROLE_KEY: 'secret-court',
      SUPABASE_URL: 'pas-une-url-secrete',
      LUEUR_HIBP_API_URL: 'hibp-secret',
    };

    // Act
    const error = configurationError(source);

    // Assert
    expect([...error.variableNames].sort()).toEqual(
      ['LUEUR_HIBP_API_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_URL'].sort(),
    );
    const exposed = `${error.message} ${String(error.stack)} ${JSON.stringify(error)}`;
    for (const value of ['secret-court', 'pas-une-url-secrete', 'hibp-secret']) {
      expect(exposed).not.toContain(value);
    }
    // Les valeurs valides non plus.
    expect(exposed).not.toContain(VALID.SUPABASE_ANON_KEY);
  });

  it('ne cite chaque variable qu’une fois', () => {
    expect(configurationError({ ...VALID, LUEUR_SERVER_SECRET: '' }).variableNames).toEqual([
      'LUEUR_SERVER_SECRET',
    ]);
  });

  it('vaut 1 saut de proxy par défaut, borné de 1 à 5', () => {
    expect(parseServerEnvironment(VALID).LUEUR_TRUSTED_PROXY_HOPS).toBe(1);
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_TRUSTED_PROXY_HOPS: '5' }).LUEUR_TRUSTED_PROXY_HOPS,
    ).toBe(5);
    for (const value of ['0', '6', '1.5', 'deux']) {
      expect(
        configurationError({ ...VALID, LUEUR_TRUSTED_PROXY_HOPS: value }).variableNames,
      ).toEqual(['LUEUR_TRUSTED_PROXY_HOPS']);
    }
  });
});

describe('LUEUR_NOTIFICATION_DISPATCH_SECRET (étape 7b-1, ADR 0020, D1)', () => {
  /**
   * Secret factice d'une longueur donnée, assemblé à l'exécution (aucune
   * valeur ressemblant à un secret dans le dépôt).
   *
   * @param length - Longueur voulue.
   * @returns La chaîne.
   */
  function fakeSecret(length: number): string {
    return ['planif', 'factice'].join('-').padEnd(length, 'x').slice(0, length);
  }

  it('est facultative : absente, la route du planificateur reste désactivée', () => {
    expect(parseServerEnvironment(VALID).LUEUR_NOTIFICATION_DISPATCH_SECRET).toBeUndefined();
  });

  it('accepte un secret base64url de 43 caractères exactement', () => {
    const secret = fakeSecret(43);
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_NOTIFICATION_DISPATCH_SECRET: secret })
        .LUEUR_NOTIFICATION_DISPATCH_SECRET,
    ).toBe(secret);
  });

  it.each([0, 1, 42, 513])('refuse un secret de %i caractères, sans citer sa valeur', (length) => {
    // Arrange
    const secret = fakeSecret(length);

    // Act
    const error = configurationError({ ...VALID, LUEUR_NOTIFICATION_DISPATCH_SECRET: secret });

    // Assert
    expect(error.variableNames).toEqual(['LUEUR_NOTIFICATION_DISPATCH_SECRET']);
    // Valeur assez longue pour être reconnaissable dans le message.
    if (secret.length >= 8) {
      expect(`${error.message} ${String(error.stack)}`).not.toContain(secret);
    }
  });

  it.each([
    ['un espace', ' '],
    ['un caractère hors base64url', '+'],
    ['un retour à la ligne', String.fromCharCode(10)],
  ])('refuse un secret qui contient %s', (_name, character) => {
    const secret = `${fakeSecret(30)}${character}${fakeSecret(30)}`;
    const error = configurationError({ ...VALID, LUEUR_NOTIFICATION_DISPATCH_SECRET: secret });
    expect(error.variableNames).toEqual(['LUEUR_NOTIFICATION_DISPATCH_SECRET']);
  });
});

describe('parseServerEnvironment en production', () => {
  /** Configuration de production complète. */
  const PRODUCTION = { ...VALID, NODE_ENV: 'production', LUEUR_TRUST_PROXY: 'true' };

  it('accepte une configuration de production complète', () => {
    expect(parseServerEnvironment(PRODUCTION).LUEUR_TRUST_PROXY).toBe(true);
  });

  it('exige LUEUR_TRUST_PROXY explicitement (pas de valeur par défaut silencieuse)', () => {
    // Arrange
    const withoutTrust: Record<string, string> = { ...PRODUCTION };
    delete withoutTrust['LUEUR_TRUST_PROXY'];

    // Act + Assert
    expect(configurationError(withoutTrust).variableNames).toEqual(['LUEUR_TRUST_PROXY']);
    expect(parseServerEnvironment({ ...withoutTrust, LUEUR_TRUST_PROXY: 'false' })).toBeDefined();
  });

  it('n’exige pas LUEUR_TRUST_PROXY hors production', () => {
    expect(parseServerEnvironment({ ...VALID, NODE_ENV: 'development' }).LUEUR_TRUST_PROXY).toBe(
      false,
    );
  });

  it('exige https pour Have I Been Pwned, sans citer l’adresse', () => {
    // Act
    const error = configurationError({
      ...PRODUCTION,
      LUEUR_HIBP_API_URL: 'http://hibp-interne.example',
    });

    // Assert
    expect(error.variableNames).toEqual(['LUEUR_HIBP_API_URL']);
    expect(error.message).not.toContain('hibp-interne');
  });

  it.each(['http://127.0.0.1:3199', 'http://localhost:3199', 'http://[::1]:3199'])(
    'tolère http pour le bouchon local %s',
    (url) => {
      expect(
        parseServerEnvironment({ ...PRODUCTION, LUEUR_HIBP_API_URL: url }).LUEUR_HIBP_API_URL,
      ).toBe(url);
    },
  );

  it('n’exige pas https hors production', () => {
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_HIBP_API_URL: 'http://hibp.example' })
        .LUEUR_HIBP_API_URL,
    ).toBe('http://hibp.example');
  });

  it('exige TLS pour le SMTP en production, sans citer l’hôte', () => {
    const error = configurationError({ ...PRODUCTION, LUEUR_SMTP_TLS: 'none' });
    expect(error.variableNames).toEqual(['LUEUR_SMTP_TLS']);
    expect(error.message).not.toContain('smtp.lueur.example');
  });

  it.each(['127.0.0.1', 'localhost'])('tolère le SMTP en clair vers %s (Mailpit)', (host) => {
    expect(
      parseServerEnvironment({ ...PRODUCTION, LUEUR_SMTP_HOST: host, LUEUR_SMTP_TLS: 'none' })
        .LUEUR_SMTP_TLS,
    ).toBe('none');
  });

  it('refuse un mode TLS inconnu et une adresse d’expédition invalide', () => {
    expect(
      [
        ...configurationError({ ...VALID, LUEUR_SMTP_TLS: 'ssl', LUEUR_MAIL_FROM: 'x' })
          .variableNames,
      ].sort(),
    ).toEqual(['LUEUR_MAIL_FROM', 'LUEUR_SMTP_TLS']);
  });
});
