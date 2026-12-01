/**
 * Tests des emails de sécurité envoyés par le serveur web, avec un transport
 * factice (aucune connexion SMTP).
 *
 * Règles protégées :
 * - règle 10 : textes fixes, sans contenu personnel, sans adresse IP, sans
 *   nom d'appareil et SANS LIEN (un email de sécurité ne doit pas pouvoir
 *   servir de modèle d'hameçonnage) ;
 * - règle 5 : un échec d'envoi n'est signalé que par le code technique
 *   `security_mail_unavailable`, sans l'erreur SMTP (qui peut citer
 *   l'adresse) ; `send` ne lève jamais (pas de déni de service par le SMTP) ;
 * - transport : TLS imposé (pas de rétrogradation STARTTLS), TLS 1.2 au
 *   minimum, journal de nodemailer muet.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

/** Faux `createTransport` de nodemailer, pour lire les options du transport. */
const { createTransportMock } = vi.hoisted(() => ({
  createTransportMock: vi.fn((options: unknown) => ({ options, sendMail: vi.fn() })),
}));

vi.mock('nodemailer', () => ({ createTransport: createTransportMock }));

import type { Transporter } from 'nodemailer';

import {
  composeSecurityEmail,
  createSecurityMailer,
  type MailerConfiguration,
  type SecurityNotice,
} from './security-mailer';

/** Tous les événements signalés par email. */
const NOTICES: readonly SecurityNotice[] = [
  'mfa_recovery_code_used',
  'unknown_mfa_factor_removed',
  'signed_out_everywhere',
  'key_backup_delivered',
  'signup_reset',
  'key_set_conflict',
  'passkey_added',
  'passkey_removed',
  'device_revoked',
  'contact_invitation_received',
  'item_opened_today',
];

/** Configuration SMTP de test (aucun secret réel). */
const CONFIGURATION: MailerConfiguration = {
  LUEUR_SMTP_HOST: 'smtp.exemple.test',
  LUEUR_SMTP_PORT: 587,
  LUEUR_SMTP_TLS: 'starttls',
  LUEUR_SMTP_USER: 'expediteur',
  LUEUR_SMTP_PASSWORD: 'mot-de-passe-smtp-de-test',
  LUEUR_MAIL_FROM: 'securite@lueur.example',
};

/** Destinataire de test. */
const RECIPIENT = 'alice@exemple.test';

/** Message d'erreur SMTP qui cite l'adresse : ne doit jamais sortir. */
const SMTP_FAILURE = `550 5.1.1 <${RECIPIENT}>: Recipient address rejected`;

/**
 * Transport factice dont `sendMail` est remplacé par une fonction donnée.
 *
 * @param sendMail - Comportement de l'envoi.
 * @returns Le transport, au type attendu par `createSecurityMailer`.
 */
function fakeTransport(sendMail: (...args: unknown[]) => unknown): Pick<Transporter, 'sendMail'> {
  return { sendMail } as unknown as Pick<Transporter, 'sendMail'>;
}

let output: MockInstance<typeof console.error>[];

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

beforeEach(() => {
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
  createTransportMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('composeSecurityEmail', () => {
  it.each(NOTICES)('compose un email %s sans aucun lien ni adresse web', (notice) => {
    // Act
    const { subject, text, html } = composeSecurityEmail(notice);

    // Assert
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/https?:/i);
      expect(part).not.toMatch(/www\./i);
      expect(part).not.toMatch(/<a\b/i);
      expect(part).not.toMatch(/href|src=/i);
      // Aucune adresse email, aucune adresse IP.
      expect(part).not.toMatch(/@/);
      expect(part).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
    }
  });

  it.each(NOTICES)('donne un texte fixe pour %s, identique à chaque appel', (notice) => {
    expect(composeSecurityEmail(notice)).toEqual(composeSecurityEmail(notice));
  });

  it('donne un sujet distinct à chaque événement', () => {
    // Act
    const subjects = NOTICES.map((notice) => composeSecurityEmail(notice).subject);

    // Assert
    expect(new Set(subjects).size).toBe(NOTICES.length);
    expect(subjects.every((subject) => subject.startsWith('Lueur : '))).toBe(true);
  });

  it('n’emploie en HTML que des paragraphes, mêmes textes qu’en texte brut', () => {
    // Act
    const { text, html } = composeSecurityEmail('signed_out_everywhere');

    // Assert
    expect(html.replace(/<\/?p>/g, '')).not.toMatch(/[<>]/);
    expect(html.replace(/<\/?p>/g, '').split('\n')).toEqual(text.split('\n\n'));
  });

  it.each(NOTICES)('invite pour %s à taper soi-même l’adresse du site', (notice) => {
    expect(composeSecurityEmail(notice).text).toContain('en tapant vous-même son adresse');
  });

  it.each([
    ['key_backup_delivered', 'Lueur : nouvel appareil'],
    ['signup_reset', 'Lueur : création de vos clés recommencée'],
    ['key_set_conflict', 'Lueur : tentative de création de clés'],
    ['device_revoked', 'Lueur : appareil déconnecté'],
    ['passkey_added', 'Lueur : passkey ajoutée'],
    ['passkey_removed', 'Lueur : passkey retirée'],
  ] as const)('donne à %s le sujet fixe %j (attendu par les tests e2e)', (notice, subject) => {
    expect(composeSecurityEmail(notice).subject).toBe(subject);
  });

  it.each([
    'key_backup_delivered',
    'signup_reset',
    'key_set_conflict',
    'device_revoked',
    'passkey_added',
    'passkey_removed',
  ] as const)(
    'ne révèle pour %s ni phrase, ni clé, ni sauvegarde, ni code, ni identifiant de passkey (règle 10)',
    (notice) => {
      // Act
      const { text } = composeSecurityEmail(notice);

      // Assert : aucune donnée variable (chiffres, base64, hexadécimal long).
      expect(text).not.toMatch(/\d/);
      expect(text).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    },
  );

  it('ne nomme pour device_revoked ni l’appareil, ni le navigateur, ni un lieu (règle 10)', () => {
    // Act
    const { subject, text, html } = composeSecurityEmail('device_revoked');

    // Assert : texte fixe, sans nom d'appareil ni plateforme ni lieu.
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(
        /chrome|firefox|safari|edge|windows|linux|mac|android|ios|iphone|web\b/i,
      );
      expect(part).not.toMatch(/\bà\s+[A-Z][a-zé]+/);
    }
    expect(text).toContain('Un appareil a été déconnecté de votre compte Lueur');
  });

  it('donne à contact_invitation_received le sujet fixe attendu par les tests e2e', () => {
    expect(composeSecurityEmail('contact_invitation_received').subject).toBe(
      'Lueur : nouvelle invitation',
    );
  });

  it('ne révèle pour contact_invitation_received ni invitant, ni nombre, ni aperçu (règle 10)', () => {
    // Act
    const { subject, text, html } = composeSecurityEmail('contact_invitation_received');

    // Assert : aucune donnée variable (chiffre, nombre d'invitations, pseudo
    // entre guillemets autre que le nom de la page « Mes contacts »).
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/\d/);
      expect(part).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    }
    expect(text.match(/«[^»]*»/g)).toEqual(['« Mes contacts »']);
    expect(text).toContain('une ou plusieurs invitations');
  });

  it('ne dit pas « si c’est bien vous » pour une invitation, qui n’est pas une action du titulaire', () => {
    // Act
    const { text } = composeSecurityEmail('contact_invitation_received');

    // Assert : paragraphes de fin propres, sans le conseil de changer de mot de passe.
    expect(text).not.toMatch(/si c’est bien vous|si ce n’est pas vous|mot de passe/i);
    expect(text).toContain('refusez simplement l’invitation : il n’en sera pas prévenu');
    const paragraphs = text.split('\n\n');
    expect(paragraphs.at(0)).toBe('Bonjour,');
    expect(paragraphs.at(-1)).toBe('L’équipe Lueur');
  });

  it.each(
    NOTICES.filter(
      (notice) => notice !== 'contact_invitation_received' && notice !== 'item_opened_today',
    ),
  )('garde pour %s les paragraphes de fin communs', (notice) => {
    expect(composeSecurityEmail(notice).text).toContain(
      'Si c’est bien vous, vous n’avez rien à faire.',
    );
  });

  it('donne à item_opened_today le sujet fixe attendu par les tests e2e', () => {
    expect(composeSecurityEmail('item_opened_today').subject).toBe(
      'Lueur : une case s’est ouverte',
    );
  });

  it('ne révèle pour item_opened_today ni titre, ni expéditeur, ni nombre, ni lien (règle 10)', () => {
    // Act
    const { subject, text, html } = composeSecurityEmail('item_opened_today');

    // Assert : aucun lien, aucune donnée variable (chiffre, date, identifiant,
    // empreinte) ; seuls guillemets : les noms de pages du site.
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/https?:/i);
      expect(part).not.toMatch(/www\./i);
      expect(part).not.toMatch(/href|src=|<a\b/i);
      expect(part).not.toMatch(/@/);
      expect(part).not.toMatch(/\d/);
      expect(part).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    }
    expect(text.match(/«[^»]*»/g)).toEqual(['« Mes calendriers »', '« Notifications »']);
    expect(text).toContain('Une case de l’un de vos calendriers s’est ouverte aujourd’hui');
  });

  it('ne parle pour item_opened_today ni de sécurité ni de mot de passe', () => {
    // Act
    const { text } = composeSecurityEmail('item_opened_today');

    // Assert : paragraphes de fin propres à la notification.
    expect(text).not.toMatch(/si c’est bien vous|si ce n’est pas vous|mot de passe/i);
    expect(text).toContain('ne plus recevoir ces emails');
    const paragraphs = text.split('\n\n');
    expect(paragraphs.at(0)).toBe('Bonjour,');
    expect(paragraphs.at(-1)).toBe('L’équipe Lueur');
  });

  it('envoie item_opened_today à l’identique quel que soit le destinataire', async () => {
    // Arrange : deux envois à deux adresses, transport factice.
    const sendMail = vi.fn((message: unknown) => Promise.resolve({ message }));
    const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act
    await mailer.send('alice@exemple.test', 'item_opened_today');
    await mailer.send('bea@exemple.test', 'item_opened_today');

    // Assert : seul le destinataire change.
    const [first, second] = sendMail.mock.calls.map(
      ([message]) => message as Record<string, unknown> | undefined,
    );
    expect(first?.['to']).toBe('alice@exemple.test');
    expect(second?.['to']).toBe('bea@exemple.test');
    expect({ ...first, to: null }).toEqual({ ...second, to: null });
  });

  it('invite à taper soi-même l’adresse du site plutôt qu’à suivre un lien', () => {
    expect(composeSecurityEmail('mfa_recovery_code_used').text).toContain(
      'en tapant vous-même son adresse',
    );
  });
});

describe('createSecurityMailer : envoi', () => {
  it('envoie l’email composé au destinataire, depuis l’adresse configurée', async () => {
    // Arrange
    const sendMail = vi.fn(() => Promise.resolve({}));
    const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act
    const sent = await mailer.send(RECIPIENT, 'mfa_recovery_code_used');

    // Assert
    expect(sent).toBe(true);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      from: { name: 'Lueur', address: 'securite@lueur.example' },
      to: RECIPIENT,
      ...composeSecurityEmail('mfa_recovery_code_used'),
    });
    expect(technicalOutput()).toBe('');
  });

  it('n’utilise pas le transport SMTP réel quand un transport est fourni', () => {
    // Act
    createSecurityMailer(CONFIGURATION, fakeTransport(vi.fn()));

    // Assert
    expect(createTransportMock).not.toHaveBeenCalled();
  });

  it('renvoie false et signale security_mail_unavailable, sans détail, quand le SMTP échoue', async () => {
    // Arrange
    const sendMail = vi.fn(() => Promise.reject(new Error(SMTP_FAILURE)));
    const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act
    const sent = await mailer.send(RECIPIENT, 'signed_out_everywhere');

    // Assert
    expect(sent).toBe(false);
    const lines = technicalOutput().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'error',
      event: 'security_mail_unavailable',
    });
    expect(technicalOutput()).not.toContain(RECIPIENT);
    expect(technicalOutput()).not.toContain('550');
  });

  it('ne lève jamais, même quand le transport lève de façon synchrone', async () => {
    // Arrange
    const sendMail = vi.fn(() => {
      throw new Error(SMTP_FAILURE);
    });
    const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act + Assert
    await expect(mailer.send(RECIPIENT, 'unknown_mfa_factor_removed')).resolves.toBe(false);
  });
});

describe('createSecurityMailer : transport SMTP', () => {
  /**
   * Options passées à nodemailer pour une configuration donnée.
   *
   * @param overrides - Champs de configuration à remplacer.
   * @returns Les options du transport.
   */
  function transportOptions(overrides: Partial<MailerConfiguration> = {}): Record<string, unknown> {
    createSecurityMailer({ ...CONFIGURATION, ...overrides });
    return createTransportMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }

  it('exige STARTTLS en mode starttls (aucune rétrogradation en clair)', () => {
    expect(transportOptions({ LUEUR_SMTP_TLS: 'starttls' })).toMatchObject({
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
    });
  });

  it('chiffre dès la connexion en mode implicit', () => {
    expect(transportOptions({ LUEUR_SMTP_TLS: 'implicit', LUEUR_SMTP_PORT: 465 })).toMatchObject({
      secure: true,
      requireTLS: false,
      ignoreTLS: false,
    });
  });

  it('impose TLS 1.2 au minimum sans désactiver la vérification du certificat', () => {
    // Act
    const options = transportOptions();

    // Assert
    expect(options['tls']).toEqual({ minVersion: 'TLSv1.2' });
  });

  it('garde nodemailer muet (aucune adresse ni en-tête dans les logs)', () => {
    expect(transportOptions()).toMatchObject({ logger: false, debug: false });
  });

  it('borne chaque étape SMTP dans le temps', () => {
    expect(transportOptions()).toMatchObject({
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 5000,
    });
  });

  it('n’envoie aucune authentification sans utilisateur configuré', () => {
    // Act
    const options = transportOptions({
      LUEUR_SMTP_USER: undefined,
      LUEUR_SMTP_PASSWORD: undefined,
    });

    // Assert
    expect(options).not.toHaveProperty('auth');
  });

  it('transmet l’utilisateur et le mot de passe SMTP quand ils sont configurés', () => {
    expect(transportOptions()['auth']).toEqual({
      user: 'expediteur',
      pass: 'mot-de-passe-smtp-de-test',
    });
  });
});
