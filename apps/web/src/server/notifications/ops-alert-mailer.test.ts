/**
 * Tests de l'email d'alerte à l'adresse d'exploitation (étape 8c, ADR 0040,
 * D4), avec un transport factice (aucune connexion SMTP).
 *
 * Règles protégées :
 * - contenu (règles 5 et 10) : seulement les catégories réservées, leurs
 *   nombres et la fenêtre ; ni lien, ni adresse email, ni HTML ; une
 *   catégorie non réservée n'apparaît pas ;
 * - envoi : destinataire `LUEUR_OPS_ALERT_EMAIL` (jamais un utilisateur),
 *   expéditeur `LUEUR_MAIL_FROM`, texte seul ;
 * - un transport qui lève (de façon synchrone ou non) rend `false`, sans
 *   lever ni rien écrire (l'appelant signale l'échec par un code anonyme).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

/** Faux `createTransport` de nodemailer : aucun transport réel. */
const { createTransportMock } = vi.hoisted(() => ({
  createTransportMock: vi.fn(() => ({ sendMail: vi.fn() })),
}));

vi.mock('nodemailer', () => ({ createTransport: createTransportMock }));

import type { Transporter } from 'nodemailer';

import type { SecuritySignals } from '../../features/maintenance/application/ports';
import type { SecurityAlertCategory } from '../../features/maintenance/application/security-alerts';
import {
  composeOpsAlertEmail,
  createOpsAlertMailer,
  type OpsAlertMailerConfiguration,
} from './ops-alert-mailer';

/** Configuration de test (aucun secret réel). */
const CONFIGURATION: OpsAlertMailerConfiguration = {
  LUEUR_SMTP_HOST: 'smtp.exemple.test',
  LUEUR_SMTP_PORT: 587,
  LUEUR_SMTP_TLS: 'starttls',
  LUEUR_SMTP_USER: 'expediteur',
  LUEUR_SMTP_PASSWORD: 'mot-de-passe-smtp-de-test',
  LUEUR_MAIL_FROM: 'securite@lueur.example',
  LUEUR_OPS_ALERT_EMAIL: 'exploitation@exemple.test',
};

/** Signaux aux valeurs toutes distinctes et reconnaissables. */
const SIGNALS: SecuritySignals = {
  signInFailed: 101,
  signInThrottled: 202,
  signInLocked: 303,
  downloadHeavy: 404,
  downloadLocked: 505,
  accessRefused: 606,
};

/** Nombres attendus dans le texte, par catégorie. */
const NUMBERS: Record<SecurityAlertCategory, string[]> = {
  sign_in: ['101', '202', '303'],
  downloads: ['404', '505'],
  access_refused: ['606'],
};

/** Libellé de chaque catégorie dans le sujet. */
const SUBJECT_LABELS: Record<SecurityAlertCategory, string> = {
  sign_in: 'connexions',
  downloads: 'téléchargements',
  access_refused: 'refus d’accès',
};

/**
 * Transport factice dont `sendMail` est remplacé par une fonction donnée.
 *
 * @param sendMail - Comportement de l'envoi.
 * @returns Le transport, au type attendu par `createOpsAlertMailer`.
 */
function fakeTransport(sendMail: (...args: unknown[]) => unknown): Pick<Transporter, 'sendMail'> {
  return { sendMail } as unknown as Pick<Transporter, 'sendMail'>;
}

let output: MockInstance<typeof console.error>[];

beforeEach(() => {
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('composeOpsAlertEmail', () => {
  it.each([
    [['sign_in']],
    [['downloads']],
    [['access_refused']],
    [['sign_in', 'access_refused']],
    [['sign_in', 'downloads', 'access_refused']],
  ] as [SecurityAlertCategory[]][])(
    'pour %j : sujet et texte ne citent que ces catégories et leurs nombres',
    (categories) => {
      // Act
      const { subject, text } = composeOpsAlertEmail(categories, SIGNALS);

      // Assert : sujet = libellés des catégories, dans l'ordre reçu.
      expect(subject).toBe(
        `Lueur : alerte d’exploitation (${categories.map((c) => SUBJECT_LABELS[c]).join(', ')})`,
      );
      // Nombres des catégories reçues, et pas ceux des autres.
      for (const category of Object.keys(NUMBERS) as SecurityAlertCategory[]) {
        for (const number of NUMBERS[category]) {
          if (categories.includes(category)) {
            expect(text).toContain(number);
          } else {
            expect(text).not.toContain(number);
          }
        }
      }
      expect(text).toContain('dernière heure');
    },
  );

  it('ne contient ni lien, ni adresse email, ni balise', () => {
    // Act
    const { subject, text } = composeOpsAlertEmail(
      ['sign_in', 'downloads', 'access_refused'],
      SIGNALS,
    );

    // Assert
    for (const content of [subject, text]) {
      expect(content).not.toMatch(/https?:|www\./i);
      expect(content).not.toContain('@');
      expect(content).not.toMatch(/<[a-z/]/i);
    }
  });

  it('suit l’ordre des catégories reçues dans le texte', () => {
    // Act
    const { text } = composeOpsAlertEmail(['sign_in', 'downloads', 'access_refused'], SIGNALS);

    // Assert
    const positions = ['Connexions', 'Téléchargements', 'Refus d’accès'].map((title) =>
      text.indexOf(title),
    );
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe('createOpsAlertMailer : envoi', () => {
  it('envoie un texte seul à l’adresse d’exploitation, depuis LUEUR_MAIL_FROM', async () => {
    // Arrange
    const sendMail = vi.fn(() => Promise.resolve({}));
    const mailer = createOpsAlertMailer(CONFIGURATION, fakeTransport(sendMail));
    const expected = composeOpsAlertEmail(['downloads'], SIGNALS);

    // Act
    const delivered = await mailer.send(['downloads'], SIGNALS);

    // Assert : exactement ces champs, sans `html` ni pièce jointe.
    expect(delivered).toBe(true);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      from: { name: 'Lueur', address: 'securite@lueur.example' },
      to: 'exploitation@exemple.test',
      subject: expected.subject,
      text: expected.text,
    });
  });

  it('n’utilise pas le transport SMTP réel quand un transport est fourni', () => {
    // Arrange
    createTransportMock.mockClear();

    // Act
    createOpsAlertMailer(
      CONFIGURATION,
      fakeTransport(() => Promise.resolve({})),
    );

    // Assert
    expect(createTransportMock).not.toHaveBeenCalled();
  });

  it('rend false, sans lever ni rien écrire, si le transport rejette', async () => {
    // Arrange : erreur SMTP qui cite l'adresse.
    const sendMail = vi.fn(() =>
      Promise.reject(new Error('550 <exploitation@exemple.test>: Recipient address rejected')),
    );
    const mailer = createOpsAlertMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act
    const delivered = await mailer.send(['sign_in'], SIGNALS);

    // Assert
    expect(delivered).toBe(false);
    expect(output.every((spy) => spy.mock.calls.length === 0)).toBe(true);
  });

  it('rend false, sans lever, si le transport lève de façon synchrone', async () => {
    // Arrange
    const sendMail = vi.fn(() => {
      throw new Error('transport cassé');
    });
    const mailer = createOpsAlertMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act + Assert
    await expect(mailer.send(['access_refused'], SIGNALS)).resolves.toBe(false);
  });
});
