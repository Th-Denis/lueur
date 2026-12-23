/**
 * Tests de la configuration du serveur web.
 *
 * Règles protégées :
 * - une variable manquante ou mal formée empêche de démarrer (pas de mode
 *   dégradé silencieux) ;
 * - l'erreur cite le NOM des variables fautives, jamais leur valeur (règle 5) ;
 * - `LUEUR_TRUST_PROXY` vaut faux par défaut (sinon un client choisirait son IP) ;
 * - VAPID (7b-2) : les trois variables ensemble ou aucune ; une configuration
 *   partielle cite les noms manquants, jamais une clé ;
 * - origine du faux service de push (7b-2) : `http://127.0.0.1[:port]`
 *   seulement, jamais `localhost`, `https`, un hôte public ou un chemin ;
 * - adresse d'exploitation (8c) : facultative, refusée si ce n'est pas UNE
 *   adresse email simple ;
 * - secret d'appel de l'Edge Function de révélation (ADR 0052) : 32 à 1024
 *   caractères ASCII visibles, obligatoire en production, facultatif
 *   ailleurs ; jamais cité dans l'erreur.
 *
 * Les valeurs ci-dessous sont factices (aucun secret réel).
 */
import { generateVapidKeys } from '@lueur/crypto/server';
import { describe, expect, it } from 'vitest';

import { LOCAL_REVEAL_CALLER_SECRET } from '../../../scripts/local-supabase-config.mjs';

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

/** Secret d'appel de la révélation, factice et répétitif (pas de faux positif gitleaks). */
const REVEAL_CALLER_SECRET = 'appel-revelation-factice-'.repeat(2);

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
  const PRODUCTION = {
    ...VALID,
    NODE_ENV: 'production',
    LUEUR_TRUST_PROXY: 'true',
    LUEUR_REVEAL_CALLER_SECRET: REVEAL_CALLER_SECRET,
  };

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

  it('exige https pour Supabase, sans citer l’adresse', () => {
    // Act
    const error = configurationError({
      ...PRODUCTION,
      SUPABASE_URL: 'http://supabase-interne.example',
    });

    // Assert
    expect(error.variableNames).toContain('SUPABASE_URL');
    expect(error.message).not.toContain('supabase-interne');
  });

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

describe('LUEUR_VAPID_* (étape 7b-2, ADR 0021, D5)', () => {
  /** Clés VAPID tirées pour ce fichier de test (jamais écrites dans le dépôt). */
  const KEYS = generateVapidKeys();
  /** Les trois variables, valides. */
  const VAPID = {
    LUEUR_VAPID_PUBLIC_KEY: KEYS.publicKey,
    LUEUR_VAPID_PRIVATE_KEY: KEYS.privateKey,
    LUEUR_VAPID_SUBJECT: 'mailto:contact@exemple.test',
  } as const;
  /** Noms des trois variables. */
  const NAMES = Object.keys(VAPID) as (keyof typeof VAPID)[];

  it('sont facultatives ensemble : absentes, le push est désactivé', () => {
    // Act
    const environment = parseServerEnvironment(VALID);

    // Assert
    expect(environment.LUEUR_VAPID_PUBLIC_KEY).toBeUndefined();
    expect(environment.LUEUR_VAPID_PRIVATE_KEY).toBeUndefined();
    expect(environment.LUEUR_VAPID_SUBJECT).toBeUndefined();
  });

  it('accepte les trois ensemble, y compris en production', () => {
    // Act
    const environment = parseServerEnvironment({
      ...VALID,
      ...VAPID,
      NODE_ENV: 'production',
      LUEUR_TRUST_PROXY: 'true',
      LUEUR_REVEAL_CALLER_SECRET: REVEAL_CALLER_SECRET,
    });

    // Assert
    expect(environment.LUEUR_VAPID_PUBLIC_KEY).toBe(KEYS.publicKey);
    expect(environment.LUEUR_VAPID_SUBJECT).toBe(VAPID.LUEUR_VAPID_SUBJECT);
  });

  it('accepte un sujet https:', () => {
    expect(
      parseServerEnvironment({ ...VALID, ...VAPID, LUEUR_VAPID_SUBJECT: 'https://lueur.example' })
        .LUEUR_VAPID_SUBJECT,
    ).toBe('https://lueur.example');
  });

  // Toutes les configurations partielles : une ou deux variables sur trois.
  const PARTIALS = NAMES.flatMap((first, index) => [
    [first],
    ...NAMES.slice(index + 1).map((second) => [first, second]),
  ]);

  it.each(PARTIALS)(
    'refuse une configuration partielle (%s %s) en citant les noms manquants, jamais les valeurs',
    (...present) => {
      // Arrange
      const source: Record<string, string> = { ...VALID };
      for (const name of present) {
        source[name] = VAPID[name];
      }

      // Act
      const error = configurationError(source);

      // Assert
      expect([...error.variableNames].sort()).toEqual(
        NAMES.filter((name) => !present.includes(name)).sort(),
      );
      const exposed = `${error.message} ${String(error.stack)} ${JSON.stringify(error)}`;
      expect(exposed).not.toContain(KEYS.privateKey);
      expect(exposed).not.toContain(KEYS.publicKey);
      expect(exposed).not.toContain('contact@exemple.test');
    },
  );

  it.each([
    ['LUEUR_VAPID_PUBLIC_KEY', 'trop courte', 'A'.repeat(86)],
    ['LUEUR_VAPID_PUBLIC_KEY', 'base64 classique', `${'A'.repeat(86)}+`],
    ['LUEUR_VAPID_PRIVATE_KEY', 'trop longue', 'A'.repeat(44)],
    ['LUEUR_VAPID_PRIVATE_KEY', 'avec remplissage', `${'A'.repeat(42)}=`],
    ['LUEUR_VAPID_SUBJECT', 'adresse sans schéma', 'contact@exemple.test'],
    ['LUEUR_VAPID_SUBJECT', 'http en clair', 'http://lueur.example'],
    ['LUEUR_VAPID_SUBJECT', 'espace', 'mailto:contact @exemple.test'],
  ] as const)('refuse %s (%s), en ne citant que son nom', (name, _label, value) => {
    // Act
    const error = configurationError({ ...VALID, ...VAPID, [name]: value });

    // Assert
    expect(error.variableNames).toEqual([name]);
    const exposed = `${error.message} ${String(error.stack)}`;
    expect(exposed).not.toContain(value);
    expect(exposed).not.toContain(KEYS.privateKey);
  });
});

describe('LUEUR_PUSH_TEST_ORIGIN (faux service de push des e2e, ADR 0021, D3)', () => {
  it('est facultative et absente par défaut', () => {
    expect(parseServerEnvironment(VALID).LUEUR_PUSH_TEST_ORIGIN).toBeUndefined();
  });

  it.each(['http://127.0.0.1:3198', 'http://127.0.0.1'])('accepte le bouclage %s', (origin) => {
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_PUSH_TEST_ORIGIN: origin }).LUEUR_PUSH_TEST_ORIGIN,
    ).toBe(origin);
  });

  it.each([
    ['localhost', 'http://localhost:3198'],
    ['https', 'https://127.0.0.1:3198'],
    ['un hôte public', 'http://push-factice.example'],
    ['un hôte public en https', 'https://push-factice.example'],
    ['une adresse privée', 'http://10.0.0.7:3198'],
    ['les métadonnées du cloud', 'http://169.254.169.254'],
    ['le bouclage IPv6', 'http://[::1]:3198'],
    ['une autre adresse de bouclage', 'http://127.0.0.2:3198'],
    ['un chemin', 'http://127.0.0.1:3198/push'],
    ['un autre schéma', 'ftp://127.0.0.1:3198'],
  ])('refuse %s, en ne citant que le nom de la variable', (_label, origin) => {
    // Act
    const error = configurationError({ ...VALID, LUEUR_PUSH_TEST_ORIGIN: origin });

    // Assert
    expect(error.variableNames).toEqual(['LUEUR_PUSH_TEST_ORIGIN']);
    expect(`${error.message} ${String(error.stack)}`).not.toContain(origin);
  });

  // Régressions (rapportées par test-writer en 7b-2, corrigées) : ces cas
  // échouaient, d'où d'anciens `it.fails`, retirés une fois
  // environment.ts corrigé ; le test doit alors passer tel quel.
  //
  // 1. Une valeur qui n'est pas une URL fait lever un `TypeError` brut par
  //    `new URL` dans le `superRefine` (Zod l'exécute malgré l'échec de
  //    `z.url()`), au lieu d'une `ServerConfigurationError` ; ce `TypeError`
  //    porte la valeur dans sa propriété `input` (règle 5).
  it('refuse une valeur qui n’est pas une adresse par une erreur de configuration', () => {
    // Act
    const error = configurationError({ ...VALID, LUEUR_PUSH_TEST_ORIGIN: 'push-factice' });

    // Assert
    expect(error.variableNames).toEqual(['LUEUR_PUSH_TEST_ORIGIN']);
  });

  // 2. La configuration accepte une barre finale, des identifiants ou une
  //    requête, que `isAllowedPushEndpoint` (@lueur/core) refuse ensuite : le
  //    faux service est alors coupé sans bruit. Attendu (ADR 0021, D3) :
  //    `http://127.0.0.1[:port]` exactement, refusé au démarrage sinon.
  for (const [label, origin] of [
    ['une barre finale', 'http://127.0.0.1:3198/'],
    ['des identifiants', 'http://e2e:e2e@127.0.0.1:3198'],
    ['une requête', 'http://127.0.0.1:3198?x=1'],
  ] as const) {
    it(`refuse ${label} (forme que @lueur/core n’accepte pas)`, () => {
      expect(
        configurationError({ ...VALID, LUEUR_PUSH_TEST_ORIGIN: origin }).variableNames,
      ).toEqual(['LUEUR_PUSH_TEST_ORIGIN']);
    });
  }
});

describe('LUEUR_OPS_ALERT_EMAIL (adresse d’exploitation, étape 8c, ADR 0040, D4)', () => {
  it('est facultative : absente, aucune alerte ne part par email', () => {
    expect(parseServerEnvironment(VALID).LUEUR_OPS_ALERT_EMAIL).toBeUndefined();
  });

  it('accepte une adresse email', () => {
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_OPS_ALERT_EMAIL: 'exploitation@lueur.example' })
        .LUEUR_OPS_ALERT_EMAIL,
    ).toBe('exploitation@lueur.example');
  });

  it.each([
    ['une valeur vide', ''],
    ['un mot sans arobase', 'exploitation'],
    ['une adresse sans domaine', 'exploitation@'],
    ['une adresse sans partie locale', '@lueur.example'],
    ['deux adresses', 'a@lueur.example,b@lueur.example'],
    ['un nom affiché', 'Exploitation <exploitation@lueur.example>'],
    ['une URL', 'mailto:exploitation@lueur.example'],
  ])('refuse %s, en ne citant que le nom de la variable', (_label, value) => {
    // Act
    const error = configurationError({ ...VALID, LUEUR_OPS_ALERT_EMAIL: value });

    // Assert
    expect(error.variableNames).toEqual(['LUEUR_OPS_ALERT_EMAIL']);
    if (value !== '') {
      expect(`${error.message} ${String(error.stack)}`).not.toContain(value);
    }
  });
});

describe('LUEUR_REVEAL_CALLER_SECRET (ADR 0052)', () => {
  /** Configuration de production complète, sans le secret. */
  const PRODUCTION_WITHOUT = { ...VALID, NODE_ENV: 'production', LUEUR_TRUST_PROXY: 'true' };

  it('est facultatif hors production', () => {
    expect(parseServerEnvironment(VALID).LUEUR_REVEAL_CALLER_SECRET).toBeUndefined();
  });

  it('refuse la valeur de développement en production, sauf avec la pile locale', () => {
    const development = {
      ...PRODUCTION_WITHOUT,
      LUEUR_REVEAL_CALLER_SECRET: LOCAL_REVEAL_CALLER_SECRET,
    };
    const error = configurationError({
      ...development,
      SUPABASE_URL: 'https://projet-factice.supabase.co',
    });
    expect(error.variableNames).toEqual(['LUEUR_REVEAL_CALLER_SECRET']);
    expect(error.message).not.toContain(LOCAL_REVEAL_CALLER_SECRET);
    expect(
      parseServerEnvironment({ ...development, SUPABASE_URL: 'http://127.0.0.1:54321' })
        .LUEUR_REVEAL_CALLER_SECRET,
    ).toBe(LOCAL_REVEAL_CALLER_SECRET);
  });

  it('est obligatoire en production', () => {
    expect(configurationError(PRODUCTION_WITHOUT).variableNames).toEqual([
      'LUEUR_REVEAL_CALLER_SECRET',
    ]);
    expect(
      parseServerEnvironment({
        ...PRODUCTION_WITHOUT,
        LUEUR_REVEAL_CALLER_SECRET: REVEAL_CALLER_SECRET,
      }).LUEUR_REVEAL_CALLER_SECRET,
    ).toBe(REVEAL_CALLER_SECRET);
  });

  it.each([
    ['32 caractères', 'a'.repeat(32)],
    ['1024 caractères', 'b'.repeat(1024)],
    ['base64url', 'A1-_'.repeat(11)],
  ])('accepte %s', (_label, secret) => {
    expect(
      parseServerEnvironment({ ...VALID, LUEUR_REVEAL_CALLER_SECRET: secret })
        .LUEUR_REVEAL_CALLER_SECRET,
    ).toBe(secret);
  });

  it.each([
    ['vide', ''],
    ['trop court (31 caractères)', 'c'.repeat(31)],
    ['trop long (1025 caractères)', 'd'.repeat(1025)],
    ['avec une espace', `${'e'.repeat(20)} ${'e'.repeat(20)}`],
    ['en base64 standard', `${'A1+/'.repeat(10)}==`],
    ['avec un retour à la ligne', `${'f'.repeat(40)}\n`],
    ['non ASCII', `${'g'.repeat(40)}é`],
  ])('refuse un secret %s, sans le citer', (_label, secret) => {
    const error = configurationError({ ...VALID, LUEUR_REVEAL_CALLER_SECRET: secret });
    expect(error.variableNames).toEqual(['LUEUR_REVEAL_CALLER_SECRET']);
    if (secret !== '') {
      expect(error.message).not.toContain(secret);
    }
  });
});
