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
 * - mise en forme (ADR 0041) : HTML du gabarit commun, sans ressource
 *   distante ni lien ; UNE seule image, dont la source est exactement la
 *   pièce jointe `cid:` du logo, jointe à chaque envoi (inline, même cid) ;
 *   mêmes phrases que la version texte ; titre
 *   et aperçu fixes ; version texte sans HTML ; alertes terminées exactement
 *   comme celles de Supabase Auth ;
 * - instantanés de chaque email composé (relecture de sécurité 0041, N2) :
 *   toute modification, attributs HTML compris, fait échouer la CI tant
 *   qu'elle n'a pas été relue et l'instantané régénéré ;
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

import { AUTH_EMAIL_TEMPLATES, renderAuthEmailTemplate } from './auth-email-templates';
import { EMAIL_FOOTER, renderEmailText, SECURITY_ALL_GOOD } from './email-layout';
import { EMAIL_LOGO_CID, EMAIL_LOGO_PNG_BASE64 } from './email-logo';
import {
  composeSecurityEmail,
  createSecurityMailer,
  type MailerConfiguration,
  type SecurityNotice,
} from './security-mailer';

/**
 * Texte visible d'un HTML : sans style, commentaires ni balises, entités
 * courantes décodées, espaces resserrés. Pourquoi : les règles de contenu
 * (aucun chiffre, aucune adresse…) portent sur ce que lit le destinataire ;
 * le CSS du gabarit contient, lui, des tailles en pixels et `@media`.
 *
 * @param html - Document HTML.
 * @returns Le texte affiché (aperçu compris).
 */
function visibleText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Corps du texte brut, sans le pied de page commun (qui suit `-- `).
 *
 * @param text - Version texte de l'email.
 * @returns Les paragraphes du corps, signature comprise.
 */
function bodyParagraphs(text: string): string[] {
  return (text.split('\n\n-- \n')[0] ?? '').split('\n\n');
}

/** Seule balise d'image admise : le logo joint au message (`cid:`). */
const LOGO_SOURCE = `src="cid:${EMAIL_LOGO_CID}"`;

/**
 * HTML privé de la seule balise d'image admise (le logo joint), après avoir
 * vérifié qu'elle est unique et que sa source est exactement le logo.
 * Pourquoi : les contrôles « aucun lien, aucune adresse, aucun `@` »
 * s'appliquent alors au reste du document sans exception à recopier.
 *
 * @param html - Document HTML d'un email du site.
 * @returns Le HTML sans la balise du logo.
 */
function htmlWithoutLogo(html: string): string {
  const images = html.match(/<img\b[^>]*>/gi) ?? [];
  expect(images).toHaveLength(1);
  expect(images[0]).toContain(LOGO_SOURCE);
  return html.replace(images[0] ?? '', '');
}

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
  'device_transfer_delivered',
  'device_revoked',
  'account_deleted',
  'contact_invitation_received',
  'item_opened_today',
];

/**
 * Alertes de sécurité (action supposée du titulaire) : toutes sauf les deux
 * notifications (invitation reçue, case ouverte).
 */
const ALERT_NOTICES = NOTICES.filter(
  (notice) => notice !== 'contact_invitation_received' && notice !== 'item_opened_today',
);

/**
 * Fin du HTML d'une alerte, depuis le paragraphe « Si c'est bien vous » :
 * blocs de fin communs, signature et pied de page.
 *
 * @param html - Document HTML d'une alerte.
 * @returns La portion finale (vide si la phrase est absente).
 */
function closingHtml(html: string): string {
  const sentence = html.indexOf(`>${SECURITY_ALL_GOOD}</p>`);
  return sentence === -1 ? '' : html.slice(html.lastIndexOf('<p', sentence));
}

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
    const rest = htmlWithoutLogo(html);

    // Assert : hors de la balise du logo, ni lien, ni adresse, ni autre source.
    for (const part of [subject, text, rest]) {
      expect(part).not.toMatch(/https?:/i);
      expect(part).not.toMatch(/www\./i);
      expect(part).not.toMatch(/<a\b/i);
      expect(part).not.toMatch(/href|src=|srcset|cid:/i);
    }
    // Aucune adresse email (seuls `@` admis : la règle CSS `@media` et le cid
    // du logo, retiré avec sa balise), aucune adresse IP.
    for (const part of [subject, text, rest.replaceAll('@media', '')]) {
      expect(part).not.toMatch(/@/);
    }
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
    }
  });

  it.each(NOTICES)(
    'ne charge rien de distant pour %s : seule image, le logo joint (ADR 0041)',
    (notice) => {
      // Act
      const { html } = composeSecurityEmail(notice);

      // Assert : une seule source d'image, exactement le logo joint…
      expect(html.match(/src=/gi)).toEqual(['src=']);
      expect(html.match(/src="[^"]*"/gi)).toEqual([LOGO_SOURCE]);
      // … et ni autre image, ni feuille ou police externe, ni script, ni pixel.
      expect(htmlWithoutLogo(html)).not.toMatch(
        /<img\b|<link\b|<script\b|<iframe\b|<object\b|<video\b|srcset|background=/i,
      );
      expect(html).not.toMatch(/url\(|@import|@font-face|background-image/i);
      expect(html).toMatch(/^<!DOCTYPE html>/);
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
    },
  );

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

  it.each(NOTICES)('reprend en HTML les mêmes phrases que le texte brut pour %s', (notice) => {
    // Act
    const { text, html } = composeSecurityEmail(notice);

    // Assert : chaque paragraphe du texte (pied de page compris) se lit dans le HTML.
    const visible = visibleText(html);
    for (const paragraph of text.replace('-- \n', '').split('\n\n')) {
      expect(visible).toContain(paragraph.replace(/\s+/g, ' '));
    }
  });

  it.each(NOTICES)(
    'ne demande plus pour %s de taper soi-même l’adresse, et garde le pied de page anti-hameçonnage',
    (notice) => {
      // Act
      const { text, html } = composeSecurityEmail(notice);

      // Assert : consigne retirée (texte et HTML visible)…
      for (const part of [text, visibleText(html)]) {
        expect(part).not.toMatch(
          /tapant vous-même|tapez vous-même|son adresse dans votre navigateur/i,
        );
      }
      // … le pied de page commun reste le conseil anti-hameçonnage.
      expect(text.endsWith(`\n\n-- \n${EMAIL_FOOTER}`)).toBe(true);
      expect(visibleText(html)).toContain(EMAIL_FOOTER);
      expect(EMAIL_FOOTER).toContain('Nos alertes de sécurité ne contiennent jamais de lien');
    },
  );

  it.each([
    ['key_backup_delivered', 'Lueur : nouvel appareil'],
    ['signup_reset', 'Lueur : création de vos clés recommencée'],
    ['key_set_conflict', 'Lueur : tentative de création de clés'],
    ['device_revoked', 'Lueur : appareil déconnecté'],
    ['passkey_added', 'Lueur : passkey ajoutée'],
    ['passkey_removed', 'Lueur : passkey retirée'],
    ['device_transfer_delivered', 'Lueur : appareil ajouté par QR code'],
    ['account_deleted', 'Lueur : compte supprimé'],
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
    'device_transfer_delivered',
    'account_deleted',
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
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(
        /chrome|firefox|safari|edge|windows|linux|mac|android|ios|iphone|web\b/i,
      );
      expect(part).not.toMatch(/\bà\s+[A-Z][a-zé]+/);
    }
    expect(text).toContain('Un appareil a été déconnecté de votre compte Lueur');
  });

  it('ne nomme pour device_transfer_delivered ni l’appareil ajouté, ni sa plateforme, ni un lieu (règle 10)', () => {
    // Act
    const { subject, text, html } = composeSecurityEmail('device_transfer_delivered');

    // Assert : texte fixe ; le nom de l'appareil est montré dans l'app, jamais par email.
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(
        /chrome|firefox|safari|edge|windows|linux|mac|android|ios|iphone|web\b/i,
      );
      expect(part).not.toMatch(/\bà\s+[A-Z][a-zé]+/);
    }
  });

  it('ne révèle pour account_deleted ni pseudo, ni nombre de photos, ni lien de reconnexion (règle 10, ADR 0049, D3)', () => {
    // Act
    const { subject, text, html } = composeSecurityEmail('account_deleted');

    // Assert : texte fixe, aucune donnée du compte supprimé ni invitation à
    // se reconnecter (un faux email de suppression ne doit pas servir
    // d'hameçon).
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(/\d/);
      expect(part).not.toMatch(/@|https?:|www\./i);
      expect(part).not.toMatch(/reconnect|connectez-vous|cliquez/i);
    }
    expect(text).toContain('Le compte Lueur associé à cette adresse vient d’être supprimé');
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
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(/\d/);
      expect(part).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    }
    expect(text.match(/«[^»]*»/g)).toEqual(['« Mes contacts »']);
    expect(text).toContain('On vous invite à devenir contact sur Lueur.');
  });

  it('ne dit pas « si c’est bien vous » pour une invitation, qui n’est pas une action du titulaire', () => {
    // Act
    const { text } = composeSecurityEmail('contact_invitation_received');

    // Assert : paragraphes de fin propres, sans le conseil de changer de mot de
    // passe (le pied de page commun, qui en parle, est hors du corps).
    const paragraphs = bodyParagraphs(text);
    expect(paragraphs.join('\n')).not.toMatch(
      /si c’est bien vous|si ce n’est pas vous|ce n’est pas vous|mot de passe/i,
    );
    expect(text).toContain('refusez simplement l’invitation : il n’en sera pas prévenu');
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
    for (const part of [subject, text, htmlWithoutLogo(html)]) {
      expect(part).not.toMatch(/https?:/i);
      expect(part).not.toMatch(/www\./i);
      expect(part).not.toMatch(/href|src=|cid:|<a\b/i);
    }
    for (const part of [subject, text, visibleText(html)]) {
      expect(part).not.toMatch(/@/);
      expect(part).not.toMatch(/\d/);
      expect(part).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    }
    expect(text.match(/«[^»]*»/g)).toEqual(['« Notifications »']);
    expect(text).toContain('Une case de l’un de vos calendriers vient de s’ouvrir.');
  });

  it('ne parle pour item_opened_today ni de sécurité ni de mot de passe', () => {
    // Act
    const { text } = composeSecurityEmail('item_opened_today');

    // Assert : paragraphes de fin propres à la notification (hors pied de page).
    const paragraphs = bodyParagraphs(text);
    expect(paragraphs.join('\n')).not.toMatch(
      /si c’est bien vous|si ce n’est pas vous|ce n’est pas vous|mot de passe/i,
    );
    expect(text).toContain('Désactivez-les dans Lueur, rubrique « Notifications ».');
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

  it.each(
    NOTICES.filter(
      (notice) => notice !== 'contact_invitation_received' && notice !== 'item_opened_today',
    ),
  )('met pour %s le « Ce n’est pas vous ? » en encadré', (notice) => {
    // Act
    const { text, html } = composeSecurityEmail(notice);

    // Assert
    expect(text).toContain(
      'Ce n’est pas vous ? Changez votre mot de passe depuis Lueur et vérifiez vos appareils connectés.',
    );
    expect(html).toMatch(/class="l-callout"[^>]*>\s*<strong[^>]*>Ce n’est pas vous \?<\/strong>/);
  });

  it('ajoute la frise de cases décorative à item_opened_today seulement', () => {
    expect(composeSecurityEmail('item_opened_today').html).toContain('class="l-cell"');
    expect(composeSecurityEmail('signed_out_everywhere').html).not.toContain('class="l-cell"');
  });

  it.each(NOTICES)(
    'donne à %s un titre et un aperçu fixes, sans chiffre ni donnée variable',
    (notice) => {
      // Act
      const { subject, html } = composeSecurityEmail(notice);
      const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? '';
      const heading = /<h1\b[^>]*>([^<]*)<\/h1>/.exec(html)?.[1] ?? '';
      const preheader =
        /<body[^>]*>\n<div style="display:none[^"]*">([^<]*)<\/div>/.exec(html)?.[1] ?? '';

      // Assert : titre affiché et titre du document identiques, aperçu distinct.
      expect(title.length).toBeGreaterThan(0);
      expect(heading).toBe(title);
      expect(preheader.length).toBeGreaterThan(0);
      expect(preheader).not.toBe(title);
      for (const part of [title, preheader]) {
        expect(part).not.toMatch(/\d|@|\{\{|[A-Za-z0-9_-]{24,}/);
      }
      // Le sujet reprend l'événement : le titre ne contredit pas le sujet.
      expect(subject.startsWith('Lueur : ')).toBe(true);
    },
  );

  it.each(NOTICES)(
    'donne pour %s une version texte sans balise, style ni entité HTML',
    (notice) => {
      // Act
      const { text } = composeSecurityEmail(notice);

      // Assert
      expect(text).not.toMatch(/<[a-z!/]|&[a-z#0-9]+;|class=|style=|#[0-9a-f]{6}|✦/i);
    },
  );

  it.each(NOTICES)('ne met pour %s ni bouton ni marqueur de gabarit (règle 10)', (notice) => {
    // Act
    const { text, html } = composeSecurityEmail(notice);

    // Assert : le seul lien possible du gabarit est le bouton de Supabase Auth.
    for (const part of [text, html]) {
      expect(part).not.toMatch(/\{\{|copiez ce lien|href/i);
    }
  });

  it.each(ALERT_NOTICES)(
    'termine l’alerte %s exactement comme les alertes de Supabase Auth',
    (notice) => {
      // Arrange : alerte native de Supabase Auth, de même structure.
      const native = AUTH_EMAIL_TEMPLATES.password_changed.content;

      // Act
      const { text, html } = composeSecurityEmail(notice);

      // Assert : HTML identique depuis « Si c'est bien vous » jusqu'à la fin…
      expect(closingHtml(html)).toContain('Ce n’est pas vous ?');
      expect(closingHtml(html)).toBe(closingHtml(renderAuthEmailTemplate('password_changed')));
      // … texte brut identique pour la même portion…
      expect(text.slice(text.indexOf(SECURITY_ALL_GOOD))).toBe(
        renderEmailText(native).slice(renderEmailText(native).indexOf(SECURITY_ALL_GOOD)),
      );
      // … et même aperçu.
      expect(html).toContain(`mso-hide:all;">${SECURITY_ALL_GOOD}</div>`);
    },
  );

  it.each(['contact_invitation_received', 'item_opened_today'] as const)(
    'ne donne pas à %s l’aperçu « si c’est bien vous » des alertes',
    (notice) => {
      expect(composeSecurityEmail(notice).html).not.toContain(SECURITY_ALL_GOOD);
    },
  );
});

describe('composeSecurityEmail : instantanés (relecture de sécurité 0041, N2)', () => {
  /*
   * Pourquoi un instantané : les contrôles de contenu ci-dessus lisent le texte
   * visible du HTML, qui ignore les attributs. Figer l'email entier (sujet,
   * texte, HTML) fait échouer la CI à toute modification, attributs compris,
   * qui devra alors être relue et l'instantané régénéré (`vitest -u`).
   */
  it.each(NOTICES)('fige l’email %s', (notice) => {
    expect(composeSecurityEmail(notice)).toMatchSnapshot();
  });
});

describe('createSecurityMailer : envoi', () => {
  it('envoie l’email composé au destinataire, depuis l’adresse configurée', async () => {
    // Arrange
    const sendMail = vi.fn(() => Promise.resolve({}));
    const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

    // Act
    const sent = await mailer.send(RECIPIENT, 'mfa_recovery_code_used');

    // Assert : l'email composé, avec le logo en seule pièce jointe.
    expect(sent).toBe(true);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      from: { name: 'Lueur', address: 'securite@lueur.example' },
      to: RECIPIENT,
      ...composeSecurityEmail('mfa_recovery_code_used'),
      attachments: [
        {
          filename: 'lueur.png',
          content: EMAIL_LOGO_PNG_BASE64,
          encoding: 'base64',
          contentType: 'image/png',
          cid: EMAIL_LOGO_CID,
          contentDisposition: 'inline',
        },
      ],
    });
    expect(technicalOutput()).toBe('');
  });

  it.each(NOTICES)(
    'joint pour %s le logo en pièce intégrée, sous le cid référencé par le HTML',
    async (notice) => {
      // Arrange
      const sendMail = vi.fn((message: unknown) => Promise.resolve({ message }));
      const mailer = createSecurityMailer(CONFIGURATION, fakeTransport(sendMail));

      // Act
      await mailer.send(RECIPIENT, notice);

      // Assert : une seule pièce jointe, intégrée (pas listée comme pièce
      // jointe), PNG, nom neutre ; son cid est exactement celui du `src`.
      const message = sendMail.mock.calls[0]?.[0] as
        { html: string; attachments: Record<string, unknown>[] } | undefined;
      expect(message?.attachments).toHaveLength(1);
      const [logo] = message?.attachments ?? [];
      expect(logo).toMatchObject({
        cid: EMAIL_LOGO_CID,
        contentDisposition: 'inline',
        contentType: 'image/png',
        filename: 'lueur.png',
      });
      expect(logo).not.toHaveProperty('path');
      expect(logo).not.toHaveProperty('href');
      expect(message?.html).toContain(`src="cid:${String(logo?.['cid'])}"`);
    },
  );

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
