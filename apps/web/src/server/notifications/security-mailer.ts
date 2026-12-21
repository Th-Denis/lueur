/**
 * Emails de sécurité envoyés par le serveur web (SMTP, nodemailer).
 *
 * Rôle : prévenir le titulaire d'un compte des événements que Supabase Auth
 * ne signale pas lui-même (décision de Thibaut du 2026-11-29, étape 3b-2) :
 * - un code de secours a été utilisé (la MFA a été retirée par l'API admin,
 *   qui n'envoie aucune alerte) ;
 * - une application de validation en deux étapes ajoutée hors du site a été
 *   retirée (à la connexion, ou au début d'une activation de la MFA) ;
 * - tous les appareils ont été déconnectés ;
 * - un nouvel appareil demande la sauvegarde chiffrée des clés, envoyé AVANT
 *   la remise (étape 3c-2, ADR 0011, choix B) ;
 * - la création des clés a été recommencée après une inscription abandonnée
 *   (3c-2) ;
 * - un appareil a tenté de publier un autre jeu de clés que le jeu actif
 *   (premier jeu peut-être usurpé, 3c-2) ;
 * - une passkey de récupération des clés a été ajoutée ou retirée (ADR 0032) ;
 * - un autre appareil du compte a été déconnecté depuis les réglages, envoyé
 *   APRÈS l'acceptation de la base (3d, ADR 0012). Sans nom d'appareil ni
 *   lieu ; aucun email après une simple réauthentification (ADR 0012) ;
 * - de nouvelles invitations de contact attendent le titulaire (4b, ADR
 *   0013 ; différé en 8b-1, ADR 0023, D2) : un seul email de synthèse par
 *   24 h, sans le pseudo de l'invitant, ni nombre, ni aperçu. Il est envoyé
 *   par le planificateur des notifications (au plus 10 minutes après
 *   l'invitation), qui réserve l'invité en base avant l'envoi, jamais par
 *   l'action d'invitation ;
 * - une case d'un calendrier reçu s'est ouverte aujourd'hui (7b-1, ADR 0020) :
 *   au plus un email par jour local (réservé en base), sans aucun contenu.
 * Les alertes « mot de passe changé », « adresse changée », « MFA ajoutée »
 * et « MFA retirée » sont envoyées par Supabase Auth (supabase/config.jsonc),
 * avec des modèles générés depuis `auth-email-templates.ts`.
 *
 * Mise en forme : gabarit commun `email-layout.ts` (ADR 0041), HTML léger
 * sans lien, avec pour seule image l'icône du site jointe au message
 * (`cid:`, rien n'est chargé à l'ouverture), avec la version texte dans le même message
 * (`multipart/alternative`). Les alertes finissent par les mêmes blocs que
 * celles de Supabase Auth (`SECURITY_ALERT_CLOSING`) : le titulaire voit un
 * seul style d'alerte, quelle que soit leur origine.
 *
 * Règles :
 * - textes fixes, choisis dans une liste fermée : aucun contenu personnel,
 *   aucune adresse IP, aucun nom d'appareil, aucun lien (règle 10 ; un email
 *   de sécurité sans lien ne peut pas servir de modèle d'hameçonnage) ;
 * - l'adresse du destinataire vient de Supabase Auth (API admin, ou, pour
 *   les deux emails planifiés, lue dans `auth.users` par la fonction de
 *   réservation de la base, adresse confirmée seulement), jamais du
 *   formulaire ;
 * - les alertes de sécurité ne sont pas envoyées directement par leurs
 *   appelants : elles passent par `sendSecurityAlert`
 *   (`features/auth/application/security-alerts.ts`), qui les plafonne par
 *   compte et par type (ADR 0023, D1) ; ce module ne connaît que l'adresse,
 *   pas le compte, et ne compte donc rien ;
 * - un échec d'envoi ne bloque pas l'action et n'est signalé que par un code
 *   technique anonyme (règle 5) : refuser une action de sécurité parce que le
 *   SMTP est en panne offrirait un déni de service.
 *
 * Documentation : https://nodemailer.com/smtp/
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { createTransport, type Transporter } from 'nodemailer';

import type { ServerEnvironment } from '../config/environment';
import { reportTechnicalEvent } from '../observability/technical-events';
import {
  renderEmailHtml,
  renderEmailText,
  SECURITY_ALERT_CLOSING,
  SECURITY_ALL_GOOD,
  type EmailBlock,
  type EmailContent,
} from './email-layout';
import { EMAIL_LOGO_CID, EMAIL_LOGO_PNG_BASE64 } from './email-logo';

/** Événements signalés par email par le serveur web. */
export type SecurityNotice =
  /** Un code de secours a servi : la MFA du compte a été retirée. */
  | 'mfa_recovery_code_used'
  /**
   * Un facteur MFA enregistré hors du site a été retiré (connexion, début
   * d'activation de la MFA, ou réauthentification des réglages en 3d).
   */
  | 'unknown_mfa_factor_removed'
  /** Toutes les sessions du compte ont été fermées. */
  | 'signed_out_everywhere'
  /** Un nouvel appareil demande la sauvegarde chiffrée des clés (3c-2). */
  | 'key_backup_delivered'
  /** L'inscription a été recommencée : anciennes clés effacées (3c-2). */
  | 'signup_reset'
  /** Un appareil a tenté de publier d'autres clés que celles du compte (3c-2). */
  | 'key_set_conflict'
  /** Une passkey a été ajoutée pour retrouver les clés (ADR 0032). */
  | 'passkey_added'
  /** Une passkey a été retirée du compte (ADR 0032, relecture N3). */
  | 'passkey_removed'
  /** Un nouvel appareil a reçu les clés par QR code (ADR 0047). */
  | 'device_transfer_delivered'
  /** Un appareil du compte a été déconnecté depuis les réglages (3d). */
  | 'device_revoked'
  /**
   * Le compte a été supprimé depuis les réglages (ADR 0049) : envoyé APRÈS la
   * suppression, à l'adresse lue avant (le compte n'existe plus ensuite).
   */
  | 'account_deleted'
  /**
   * De nouvelles invitations de contact attendent le titulaire (4b) ; envoyé
   * par le planificateur, au plus un par 24 h (8b-1, ADR 0023, D2).
   */
  | 'contact_invitation_received'
  /**
   * Une case d'un calendrier reçu s'est ouverte aujourd'hui (7b-1, ADR 0020) :
   * au plus un email par jour local, sans titre, expéditeur ni nombre.
   */
  | 'item_opened_today';

/** Port de la couche application : envoi d'un email de sécurité. */
export interface SecurityMailer {
  /**
   * Envoie l'email correspondant à l'événement ; ne lève jamais.
   *
   * @param to - Adresse du titulaire, lue dans Supabase Auth (API admin, ou
   *   `claim_due_notifications` pour les notifications), jamais un champ de
   *   formulaire.
   * @param notice - Événement à signaler (texte fixe).
   * @returns `false` si l'envoi a échoué.
   */
  send(to: string, notice: SecurityNotice): Promise<boolean>;
}

/**
 * Textes de chaque email (fixes). Le titre et l'aperçu servent au HTML
 * (gabarit commun, ADR 0041) ; le texte brut reprend les mêmes phrases.
 */
const NOTICES: Readonly<
  Record<
    SecurityNotice,
    {
      /** Sujet du message, préfixé « Lueur : », sans aucune donnée variable. */
      subject: string;
      /** Titre affiché en tête de l'email. */
      title: string;
      /** Phrase qui décrit l'événement, après « Bonjour, ». */
      sentence: string;
      /** Aperçu affiché par la messagerie ; par défaut, celui des alertes. */
      preheader?: string;
      /** Frise de cases décorative en tête du corps (case ouverte). */
      strip?: boolean;
      /**
       * Blocs de fin propres à l'email, à la place de `CLOSING` : une
       * invitation ou une case ouverte n'est pas une action du titulaire,
       * « si c'est bien vous » n'aurait pas de sens.
       */
      closing?: readonly EmailBlock[];
    }
  >
> = {
  mfa_recovery_code_used: {
    subject: 'Lueur : code de secours utilisé',
    title: 'Un code de secours a été utilisé',
    sentence:
      'Un code de secours vient d’être utilisé pour vous connecter à votre compte Lueur. La validation en deux étapes a donc été retirée : vous pouvez la réactiver dans vos réglages.',
  },
  unknown_mfa_factor_removed: {
    subject: 'Lueur : validation en deux étapes retirée',
    title: 'Validation en deux étapes retirée',
    sentence:
      'Une application de validation en deux étapes avait été ajoutée à votre compte Lueur sans passer par le site. Elle vient d’être retirée.',
  },
  signed_out_everywhere: {
    subject: 'Lueur : tous vos appareils ont été déconnectés',
    title: 'Tous vos appareils ont été déconnectés',
    sentence: 'Tous les appareils connectés à votre compte Lueur viennent d’être déconnectés.',
  },
  key_backup_delivered: {
    subject: 'Lueur : nouvel appareil',
    title: 'Un nouvel appareil demande à s’ajouter',
    sentence:
      'Un nouvel appareil demande à s’ajouter à votre compte Lueur. La sauvegarde chiffrée de vos clés lui est remise : il ne pourra l’ouvrir qu’avec votre phrase de récupération.',
  },
  signup_reset: {
    subject: 'Lueur : création de vos clés recommencée',
    title: 'Création de vos clés recommencée',
    sentence:
      'La création des clés de votre compte Lueur vient d’être recommencée, à partir d’un lien envoyé à cette adresse. Les anciennes clés, qui n’avaient jamais servi, ont été effacées.',
  },
  key_set_conflict: {
    subject: 'Lueur : tentative de création de clés',
    title: 'Tentative de création de clés refusée',
    sentence:
      'Un appareil connecté à votre compte Lueur a tenté d’enregistrer des clés différentes de celles de votre compte. Cette tentative a été refusée.',
  },
  passkey_added: {
    subject: 'Lueur : passkey ajoutée',
    title: 'Une passkey a été ajoutée',
    sentence:
      'Une passkey vient d’être ajoutée à votre compte Lueur, pour retrouver vos clés sur un nouvel appareil. Si vous ne l’avez pas ajoutée, changez d’abord votre mot de passe et déconnectez les appareils que vous ne reconnaissez pas, puis retirez cette passkey dans vos réglages de sécurité.',
  },
  device_transfer_delivered: {
    subject: 'Lueur : appareil ajouté par QR code',
    title: 'Un nouvel appareil a été ajouté',
    sentence:
      'Un appareil de votre compte Lueur vient d’en ajouter un nouveau en scannant son QR code. Si ce n’est pas vous, déconnectez-le dans Réglages, Appareils connectés, et changez votre mot de passe.',
  },
  passkey_removed: {
    subject: 'Lueur : passkey retirée',
    title: 'Une passkey a été retirée',
    sentence: 'Une passkey vient d’être retirée de votre compte Lueur.',
  },
  device_revoked: {
    subject: 'Lueur : appareil déconnecté',
    title: 'Un appareil a été déconnecté',
    sentence:
      'Un appareil a été déconnecté de votre compte Lueur depuis les réglages d’un autre appareil.',
  },
  account_deleted: {
    subject: 'Lueur : compte supprimé',
    title: 'Votre compte a été supprimé',
    sentence:
      'Le compte Lueur associé à cette adresse vient d’être supprimé, avec ses calendriers et ses photos. Si vous n’êtes pas à l’origine de cette suppression, contactez-nous depuis le site de Lueur.',
  },
  contact_invitation_received: {
    subject: 'Lueur : nouvelle invitation',
    title: 'Vous avez une nouvelle invitation',
    preheader: 'Quelqu’un souhaite vous ajouter à ses contacts sur Lueur.',
    sentence:
      'On vous invite à devenir contact sur Lueur. Retrouvez vos invitations dans « Mes contacts ».',
    closing: [
      {
        kind: 'paragraph',
        text: 'Si vous ne reconnaissez pas l’expéditeur, refusez simplement l’invitation : il n’en sera pas prévenu.',
      },
    ],
  },
  item_opened_today: {
    subject: 'Lueur : une case s’est ouverte',
    title: 'Une case s’est ouverte aujourd’hui',
    preheader: 'Une surprise vous attend sur Lueur.',
    strip: true,
    sentence:
      'Une case de l’un de vos calendriers vient de s’ouvrir. Ouvrez Lueur pour découvrir ce qui s’y cache !',
    closing: [
      {
        kind: 'note',
        text: 'Vous ne souhaitez plus recevoir ces emails ? Désactivez-les dans Lueur, rubrique « Notifications ».',
      },
    ],
  },
};

/** Aperçu par défaut des alertes (gabarit commun). */
const ALL_GOOD = SECURITY_ALL_GOOD;

/**
 * Blocs de fin par défaut des alertes, partagés avec Supabase Auth (gabarit
 * commun) : « Si c'est bien vous… » puis l'encadré « Ce n'est pas vous ? ».
 */
const CLOSING = SECURITY_ALERT_CLOSING;

/**
 * Délai maximal de chaque étape SMTP (connexion, accueil, envoi).
 * Pourquoi court : la plupart des actions attendent l'envoi ; un SMTP lent ne
 * doit pas les suspendre indéfiniment. Les emails planifiés (cases ouvertes
 * du jour, 7b-1 ; invitations, 8b-1) partent l'un après l'autre : ce délai
 * borne aussi la durée d'un passage du planificateur, dont le budget est
 * commun aux trois envois (ADR 0023, D2).
 */
const SMTP_TIMEOUT_MS = 5000;

/**
 * Compose le texte brut et le HTML d'un email, avec le gabarit commun.
 *
 * Fonction pure, sans destinataire : le contenu ne peut dépendre que de
 * l'événement, jamais du compte (règle 10). Exportée pour les tests (contrôles
 * de contenu et instantanés).
 *
 * @param notice - Événement.
 * @returns Sujet, texte et HTML (sans aucune donnée variable ni lien).
 * @example
 * ```ts
 * const { subject, text, html } = composeSecurityEmail('signed_out_everywhere');
 * ```
 */
export function composeSecurityEmail(notice: SecurityNotice): {
  subject: string;
  text: string;
  html: string;
} {
  const {
    subject,
    title,
    sentence,
    preheader = ALL_GOOD,
    strip = false,
    closing = CLOSING,
  } = NOTICES[notice];
  const content: EmailContent = {
    title,
    preheader,
    blocks: [
      ...(strip ? [{ kind: 'strip' } as const] : []),
      { kind: 'paragraph', text: 'Bonjour,' },
      { kind: 'paragraph', text: sentence },
      ...closing,
    ],
  };
  return { subject, text: renderEmailText(content), html: renderEmailHtml(content, 'image') };
}

/**
 * Pièce jointe intégrée du logo, référencée par `cid:` dans le HTML.
 * `contentDisposition: 'inline'` : nodemailer place alors l'image dans une
 * partie `multipart/related` avec le HTML, et les messageries l'affichent
 * dans le corps au lieu de la lister comme pièce jointe. Le nom de fichier
 * reste fixe et neutre (aucune donnée du compte).
 */
const LOGO_ATTACHMENT = {
  filename: 'lueur.png',
  content: EMAIL_LOGO_PNG_BASE64,
  encoding: 'base64',
  contentType: 'image/png',
  cid: EMAIL_LOGO_CID,
  contentDisposition: 'inline',
} as const;

/** Sous-ensemble de la configuration utile à l'envoi. */
export type MailerConfiguration = Pick<
  ServerEnvironment,
  | 'LUEUR_SMTP_HOST'
  | 'LUEUR_SMTP_PORT'
  | 'LUEUR_SMTP_TLS'
  | 'LUEUR_SMTP_USER'
  | 'LUEUR_SMTP_PASSWORD'
  | 'LUEUR_MAIL_FROM'
>;

/**
 * Crée le transport SMTP.
 *
 * - `implicit` : TLS dès la connexion (`secure: true`) ;
 * - `starttls` : connexion refusée si le serveur ne propose pas STARTTLS
 *   (`requireTLS`), pour qu'un intermédiaire ne puisse pas rétrograder en clair ;
 * - `none` : en clair (Mailpit local ; refusé en production par la
 *   configuration, sauf adresse de bouclage).
 * TLS 1.2 au minimum ; certificat toujours vérifié (valeur par défaut de Node,
 * jamais désactivée).
 *
 * Exporté pour l'envoi des alertes d'exploitation (8c, ADR 0040), qui
 * partage exactement les mêmes exigences de transport.
 *
 * @param configuration - Paramètres SMTP.
 * @returns Le transport nodemailer.
 * @example
 * ```ts
 * const transport = createSmtpTransport(getServerEnvironment());
 * ```
 */
export function createSmtpTransport(configuration: MailerConfiguration): Transporter {
  const tls = configuration.LUEUR_SMTP_TLS;
  return createTransport({
    host: configuration.LUEUR_SMTP_HOST,
    port: configuration.LUEUR_SMTP_PORT,
    secure: tls === 'implicit',
    requireTLS: tls === 'starttls',
    ignoreTLS: tls === 'none',
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
    ...(configuration.LUEUR_SMTP_USER === undefined
      ? {}
      : {
          auth: {
            user: configuration.LUEUR_SMTP_USER,
            pass: configuration.LUEUR_SMTP_PASSWORD ?? '',
          },
        }),
    // nodemailer ne journalise rien par défaut ; on le garde explicitement muet
    // (aucune adresse ni aucun en-tête dans les logs, règle 5).
    logger: false,
    debug: false,
  });
}

/**
 * Crée l'envoi d'emails de sécurité.
 *
 * @param configuration - Paramètres SMTP et adresse d'expédition.
 * @param transport - Transport SMTP (remplaçable dans les tests).
 * @returns Le port `SecurityMailer`.
 * @example
 * ```ts
 * await createSecurityMailer(getServerEnvironment()).send(email, 'signed_out_everywhere');
 * ```
 */
export function createSecurityMailer(
  configuration: MailerConfiguration,
  transport: Pick<Transporter, 'sendMail'> = createSmtpTransport(configuration),
): SecurityMailer {
  return {
    async send(to, notice) {
      const { subject, text, html } = composeSecurityEmail(notice);
      try {
        await transport.sendMail({
          from: { name: 'Lueur', address: configuration.LUEUR_MAIL_FROM },
          to,
          subject,
          text,
          html,
          attachments: [LOGO_ATTACHMENT],
        });
        return true;
      } catch {
        // Aucun détail : l'erreur SMTP peut citer l'adresse du destinataire.
        reportTechnicalEvent('error', 'security_mail_unavailable');
        return false;
      }
    },
  };
}
