/**
 * Modèles des emails envoyés par Supabase Auth (ADR 0041).
 *
 * Rôle : décrire, avec le gabarit commun (`email-layout.ts`), les emails que
 * Supabase Auth envoie lui-même, pour qu'ils ressemblent à ceux du site :
 * - les quatre alertes de sécurité natives (mot de passe changé, adresse
 *   changée, validation en deux étapes ajoutée ou retirée ; ADR 0010), sans
 *   aucun lien ni variable de gabarit ;
 * - les quatre emails à lien (confirmation d'inscription, lien de connexion,
 *   réinitialisation du mot de passe, changement d'adresse), qui partaient
 *   avant l'ADR 0041 avec les modèles anglais par défaut de Supabase (dont
 *   certains affichent l'adresse email). `invite` et `reauthentication` ne
 *   servent pas à Lueur et gardent le modèle par défaut.
 *
 * Ces modèles sont des fichiers statiques lus par Supabase Auth
 * (`supabase/templates/*.html`, déclarés dans `supabase/config.jsonc`). Ils
 * sont produits à partir de ce module par `auth-email-templates.test.ts`
 * (instantanés de fichier de Vitest) : la CI échoue si un fichier diverge de
 * ce module, et `pnpm --filter @lueur/web test -- -u auth-email-templates`
 * les régénère après une modification.
 *
 * Règles :
 * - aucune variable de gabarit hormis `{{ .ConfirmationURL }}` dans les
 *   emails à lien (ni adresse, ni `{{ .Token }}`, ni `{{ .Email }}` /
 *   `{{ .NewEmail }}`) : aucun contenu personnel (règle 10) ;
 * - textes identiques que le compte existe ou non : c'est Supabase Auth qui
 *   décide d'envoyer, le modèle ne change rien à l'énumération (règle 12) ;
 * - Supabase Auth n'envoie que la partie HTML (pas de `multipart/alternative`
 *   possible pour ces emails) : le HTML reste lisible sans style.
 *
 * Mise en production : par Thibaut, depuis la copie ajustée de la
 * configuration Auth, jamais par `supabase config push` depuis le dépôt brut.
 */
import {
  SECURITY_ALERT_CLOSING,
  SECURITY_ALL_GOOD,
  renderEmailHtml,
  type EmailContent,
} from './email-layout';

/**
 * Lien de confirmation remplacé par Supabase Auth à l'envoi. `as const` : le
 * type littéral est exigé par `AuthTemplateLink`, seule cible de bouton
 * acceptée par le gabarit.
 */
const LINK = '{{ .ConfirmationURL }}' as const;

/**
 * Phrase commune aux emails à lien. Pourquoi sans durée : elle dépend de la
 * configuration de production, et une durée fausse dans l'email serait pire
 * qu'aucune.
 */
const SINGLE_USE = 'Ce lien est à usage unique et expire rapidement.';

/** Modèle d'un email de Supabase Auth. */
export interface AuthEmailTemplate {
  /** Nom du fichier dans `supabase/templates/`. */
  readonly file: string;
  /** Sujet, à reporter à l'identique dans `supabase/config.jsonc`. */
  readonly subject: string;
  /** Contenu rendu par le gabarit commun. */
  readonly content: EmailContent;
}

/**
 * Alerte de sécurité native de Supabase Auth : même structure que les
 * alertes du site (« Bonjour », phrase, blocs de fin communs).
 *
 * @param title - Titre affiché.
 * @param sentence - Phrase qui décrit l'événement.
 * @returns Le contenu de l'email.
 */
function securityAlert(title: string, sentence: string): EmailContent {
  return {
    title,
    preheader: SECURITY_ALL_GOOD,
    blocks: [
      { kind: 'paragraph', text: 'Bonjour,' },
      { kind: 'paragraph', text: sentence },
      ...SECURITY_ALERT_CLOSING,
    ],
  };
}

/**
 * Modèles, par nom de modèle Supabase Auth (`auth.email.template.*` ou
 * `auth.email.notification.*` de `supabase/config.jsonc`) : la clé doit être
 * exactement ce nom, le test vérifie que le fichier y est branché.
 *
 * Pourquoi `as const satisfies` : `satisfies` vérifie la forme de chaque
 * modèle sans élargir le type, et `as const` garde les clés littérales dont
 * dépend `AuthEmailTemplateName`.
 *
 * Pourquoi l'encadré de `email_change` diffère des alertes : l'email porte un
 * lien, il faut donc dire de ne pas l'ouvrir si la demande n'est pas de vous.
 */
export const AUTH_EMAIL_TEMPLATES = {
  password_changed: {
    file: 'password_changed_notification.html',
    subject: 'Lueur : votre mot de passe a été changé',
    content: securityAlert(
      'Votre mot de passe a été changé',
      'Le mot de passe de votre compte Lueur vient d’être changé.',
    ),
  },
  email_changed: {
    file: 'email_changed_notification.html',
    subject: 'Lueur : votre adresse email a été changée',
    content: securityAlert(
      'Votre adresse email a été changée',
      'L’adresse email de votre compte Lueur vient d’être changée.',
    ),
  },
  mfa_factor_enrolled: {
    file: 'mfa_factor_enrolled_notification.html',
    subject: 'Lueur : validation en deux étapes activée',
    content: securityAlert(
      'Validation en deux étapes activée',
      'Une application de validation en deux étapes vient d’être ajoutée à votre compte Lueur.',
    ),
  },
  mfa_factor_unenrolled: {
    file: 'mfa_factor_unenrolled_notification.html',
    subject: 'Lueur : validation en deux étapes retirée',
    content: securityAlert(
      'Validation en deux étapes retirée',
      'Une application de validation en deux étapes vient d’être retirée de votre compte Lueur.',
    ),
  },
  confirmation: {
    file: 'confirmation.html',
    subject: 'Lueur : confirmez votre adresse email',
    content: {
      title: 'Confirmez votre adresse email',
      preheader: 'Une dernière étape pour créer votre compte Lueur.',
      blocks: [
        { kind: 'paragraph', text: 'Bonjour,' },
        {
          kind: 'paragraph',
          text: `Pour terminer la création de votre compte Lueur, confirmez votre adresse email. ${SINGLE_USE}`,
        },
        { kind: 'button', label: 'Confirmer mon adresse', href: LINK },
        {
          kind: 'paragraph',
          text: 'Si vous n’avez pas créé de compte Lueur, ignorez simplement cet email.',
        },
      ],
    },
  },
  magic_link: {
    file: 'magic_link.html',
    subject: 'Lueur : votre lien de connexion',
    content: {
      title: 'Votre lien de connexion',
      preheader: SINGLE_USE,
      blocks: [
        { kind: 'paragraph', text: 'Bonjour,' },
        {
          kind: 'paragraph',
          text: `Vous avez demandé un lien pour vous connecter à Lueur. ${SINGLE_USE} Il ne fonctionne que dans le navigateur où vous avez fait la demande.`,
        },
        { kind: 'button', label: 'Me connecter à Lueur', href: LINK },
        { kind: 'paragraph', text: 'Si vous n’avez rien demandé, ignorez simplement cet email.' },
      ],
    },
  },
  recovery: {
    file: 'recovery.html',
    subject: 'Lueur : choisir un nouveau mot de passe',
    content: {
      title: 'Choisir un nouveau mot de passe',
      preheader: SINGLE_USE,
      blocks: [
        { kind: 'paragraph', text: 'Bonjour,' },
        {
          kind: 'paragraph',
          text: `Vous avez demandé à choisir un nouveau mot de passe pour votre compte Lueur. ${SINGLE_USE} Il ne fonctionne que dans le navigateur où vous avez fait la demande.`,
        },
        { kind: 'button', label: 'Choisir un nouveau mot de passe', href: LINK },
        {
          kind: 'paragraph',
          text: 'Si vous n’avez rien demandé, ignorez simplement cet email : votre mot de passe ne change pas.',
        },
      ],
    },
  },
  email_change: {
    file: 'email_change.html',
    subject: 'Lueur : confirmez le changement d’adresse',
    content: {
      title: 'Confirmez le changement d’adresse',
      preheader: SINGLE_USE,
      blocks: [
        { kind: 'paragraph', text: 'Bonjour,' },
        {
          kind: 'paragraph',
          text: `Un changement de l’adresse email de votre compte Lueur a été demandé. Pour qu’il prenne effet, confirmez-le avec ce lien. ${SINGLE_USE}`,
        },
        { kind: 'button', label: 'Confirmer le changement', href: LINK },
        {
          kind: 'callout',
          title: 'Ce n’est pas vous ?',
          text: 'N’ouvrez pas ce lien. Ouvrez Lueur en tapant vous-même son adresse dans votre navigateur et changez votre mot de passe.',
        },
      ],
    },
  },
} as const satisfies Record<string, AuthEmailTemplate>;

/** Nom d'un modèle de Supabase Auth géré par Lueur. */
export type AuthEmailTemplateName = keyof typeof AUTH_EMAIL_TEMPLATES;

/**
 * Rend le fichier HTML d'un modèle, tel que Supabase Auth le lit.
 *
 * N'est appelé que par les tests : `auth-email-templates.test.ts` compare le
 * résultat octet pour octet au fichier de `supabase/templates/`, et
 * `security-mailer.test.ts` le compare aux alertes du site. Aucun code de
 * l'application ne l'utilise à l'exécution (Supabase Auth lit les fichiers).
 *
 * @param name - Nom du modèle.
 * @returns Le document HTML, précédé (après le doctype) d'un commentaire qui
 *   rappelle qu'il est généré.
 * @example
 * ```ts
 * await expect(renderAuthEmailTemplate('recovery')).toMatchFileSnapshot(
 *   'supabase/templates/recovery.html',
 * );
 * ```
 */
export function renderAuthEmailTemplate(name: AuthEmailTemplateName): string {
  const html = renderEmailHtml(AUTH_EMAIL_TEMPLATES[name].content);
  // Commentaire après le doctype : avant, il ferait passer certains moteurs en mode de compatibilité.
  return html.replace(
    '<!DOCTYPE html>\n',
    `<!DOCTYPE html>\n<!-- Lueur : modèle « ${name} » de Supabase Auth, GÉNÉRÉ depuis apps/web/src/server/notifications/auth-email-templates.ts (ADR 0041). Ne pas modifier à la main. -->\n`,
  );
}
