/**
 * Tests de l'email d'alerte à l'adresse d'exploitation (étape 8c, ADR 0040,
 * D4), avec un transport factice (aucune connexion SMTP).
 *
 * Règles protégées :
 * - contenu (règles 5 et 10) : seulement les catégories réservées, leurs
 *   nombres et la fenêtre ; ni lien, ni adresse email, ni HTML ; une
 *   catégorie non réservée n'apparaît pas ;
 * - catégorie `egress` (ADR 0051) : volumes en Mio arrondis à l'unité, avec
 *   séparateur de milliers, jamais le nombre d'octets brut ; aucune donnée
 *   de compte (ni identifiant, ni adresse, ni lien) ;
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

/** Un mébioctet, en octets. */
const MIB = 1_048_576;

/** Signaux aux valeurs toutes distinctes et reconnaissables. */
const SIGNALS: SecuritySignals = {
  signInFailed: 101,
  signInThrottled: 202,
  signInLocked: 303,
  downloadHeavy: 404,
  downloadLocked: 505,
  accessRefused: 606,
  // ADR 0051 : octets sur 24 h, multiples exacts du Mio.
  deliveredBytes24h: 707 * MIB,
  maxAccountDeliveredBytes24h: 808 * MIB,
};

/** Nombres attendus dans le texte, par catégorie. */
const NUMBERS: Record<SecurityAlertCategory, string[]> = {
  sign_in: ['101', '202', '303'],
  downloads: ['404', '505'],
  access_refused: ['606'],
  egress: ['707 Mio', '808 Mio'],
};

/** Libellé de chaque catégorie dans le sujet. */
const SUBJECT_LABELS: Record<SecurityAlertCategory, string> = {
  sign_in: 'connexions',
  downloads: 'téléchargements',
  access_refused: 'refus d’accès',
  egress: 'sortie de données',
};

/**
 * Lignes de la section « Sortie de données » d'un email.
 *
 * @param text - Texte de l'email.
 * @returns Les lignes de la section (puces comprises), titre exclu.
 */
function egressLines(text: string): string[] {
  const section = text.split('\n\n').find((block) => block.startsWith('Sortie de données'));
  return section === undefined ? [] : section.split('\n').slice(1);
}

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
    [['egress']],
    [['sign_in', 'access_refused']],
    [['downloads', 'egress']],
    [['sign_in', 'downloads', 'access_refused', 'egress']],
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
      ['sign_in', 'downloads', 'access_refused', 'egress'],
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
    const { text } = composeOpsAlertEmail(
      ['sign_in', 'downloads', 'access_refused', 'egress'],
      SIGNALS,
    );

    // Assert
    const positions = ['Connexions', 'Téléchargements', 'Refus d’accès', 'Sortie de données'].map(
      (title) => text.indexOf(title),
    );
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe('composeOpsAlertEmail : sortie de données (ADR 0051)', () => {
  it('écrit les deux volumes en Mio, avec un séparateur de milliers au-delà de 999', () => {
    // Arrange : 1 Gio au total, 512 Mio pour un compte (seuils de l'alerte).
    const signals = {
      ...SIGNALS,
      deliveredBytes24h: 1024 * MIB,
      maxAccountDeliveredBytes24h: 512 * MIB,
    };

    // Act
    const lines = egressLines(composeOpsAlertEmail(['egress'], signals).text);

    // Assert : deux lignes, total puis plus gros compte ; séparateur de
    // milliers français (espace insécable fine ou non, selon ICU).
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/24 h : 1[\s\u202f]024 Mio$/u);
    expect(lines[1]).toMatch(/24 h : 512 Mio$/u);
  });

  it('écrit sans perte un volume au-delà de 2^32 octets', () => {
    // Arrange : 5 Gio au total (dépassement fort).
    const signals = { ...SIGNALS, deliveredBytes24h: 5 * 1024 * MIB };

    // Act
    const lines = egressLines(composeOpsAlertEmail(['egress'], signals).text);

    // Assert
    expect(lines[0]).toMatch(/24 h : 5[\s\u202f]120 Mio$/u);
  });

  it.each([
    [0, '0 Mio'],
    [MIB / 2 - 1, '0 Mio'],
    [MIB / 2, '1 Mio'],
    [MIB + MIB / 2 - 1, '1 Mio'],
    [MIB + MIB / 2, '2 Mio'],
  ])('arrondit %i octets à l’unité : %s', (bytes, expected) => {
    // Act
    const lines = egressLines(
      composeOpsAlertEmail(['egress'], { ...SIGNALS, maxAccountDeliveredBytes24h: bytes }).text,
    );

    // Assert
    expect(lines[1]).toMatch(new RegExp(`24 h : ${expected}$`, 'u'));
  });

  it('ne montre ni le nombre d’octets brut, ni identifiant, ni adresse, ni lien', () => {
    // Arrange : volumes non multiples du Mio, reconnaissables en octets.
    const signals = {
      ...SIGNALS,
      deliveredBytes24h: 1_234_567_891,
      maxAccountDeliveredBytes24h: 987_654_321,
    };

    // Act
    const { subject, text } = composeOpsAlertEmail(['egress'], signals);

    // Assert
    for (const content of [subject, text]) {
      expect(content).not.toContain('1234567891');
      expect(content).not.toContain('987654321');
      expect(content).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      expect(content).not.toContain('@');
      expect(content).not.toMatch(/https?:|www\./i);
    }
    expect(egressLines(text)).toHaveLength(2);
    expect(text).toContain('Aucune donnée de compte');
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
