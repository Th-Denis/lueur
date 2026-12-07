/**
 * Tests des modèles d'emails de Supabase Auth (ADR 0041).
 *
 * Les fichiers `supabase/templates/*.html` sont des instantanés de ce module
 * (`toMatchFileSnapshot`) : la CI échoue si l'un d'eux est modifié à la main
 * ou n'a pas été régénéré. Pour les régénérer après une modification :
 * `pnpm --filter @lueur/web test -- -u auth-email-templates`.
 *
 * Règles protégées :
 * - alertes de sécurité : aucun lien ni variable de gabarit (règle 10) ;
 * - emails à lien : une seule variable, `{{ .ConfirmationURL }}` ; ni
 *   adresse, ni code, ni `{{ .Token }}` (règle 10) ;
 * - aucune image ni ressource distante ;
 * - sujets identiques à ceux de `supabase/config.jsonc`, sous la bonne clé,
 *   alertes activées ; aucun fichier de modèle écrit à la main ;
 * - alertes terminées par les mêmes blocs que celles du site.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  AUTH_EMAIL_TEMPLATES,
  renderAuthEmailTemplate,
  type AuthEmailTemplateName,
} from './auth-email-templates';
import { SECURITY_ALERT_CLOSING, SECURITY_ALL_GOOD } from './email-layout';

/** Racine du dépôt. */
const REPOSITORY_ROOT = path.join(import.meta.dirname, '..', '..', '..', '..', '..');

/** Configuration locale de Supabase (JSONC, lue comme texte). */
const SUPABASE_CONFIG = readFileSync(
  path.join(REPOSITORY_ROOT, 'supabase', 'config.jsonc'),
  'utf8',
);

/** Tous les modèles. */
const NAMES = Object.keys(AUTH_EMAIL_TEMPLATES) as AuthEmailTemplateName[];

/** Alertes de sécurité natives (sans lien). */
const ALERTS: readonly AuthEmailTemplateName[] = [
  'password_changed',
  'email_changed',
  'mfa_factor_enrolled',
  'mfa_factor_unenrolled',
];

/** Emails à lien. */
const LINK_EMAILS = NAMES.filter((name) => !ALERTS.includes(name));

describe('modèles de Supabase Auth', () => {
  it.each(NAMES)('le fichier du modèle %s est à jour', async (name) => {
    await expect(renderAuthEmailTemplate(name)).toMatchFileSnapshot(
      path.join(REPOSITORY_ROOT, 'supabase', 'templates', AUTH_EMAIL_TEMPLATES[name].file),
    );
  });

  it.each(NAMES)('le modèle %s est déclaré avec son sujet dans config.jsonc', (name) => {
    const { file, subject } = AUTH_EMAIL_TEMPLATES[name];
    expect(SUPABASE_CONFIG).toContain(`"content_path": "./supabase/templates/${file}"`);
    // Le sujet précède immédiatement le chemin du fichier dans la configuration.
    expect(SUPABASE_CONFIG).toMatch(
      new RegExp(
        `"subject": "${subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",\\s*"content_path": "\\./supabase/templates/${file.replace('.', '\\.')}"`,
      ),
    );
  });

  it.each(ALERTS)('l’alerte %s ne contient ni lien ni variable de gabarit', (name) => {
    const html = renderAuthEmailTemplate(name);
    expect(html).not.toContain('{{');
    expect(html).not.toMatch(/href|<a\b|https?:/i);
    expect(html).toContain('Ce n’est pas vous ?');
  });

  it.each(LINK_EMAILS)('l’email %s n’utilise que {{ .ConfirmationURL }}', (name) => {
    const html = renderAuthEmailTemplate(name);
    const variables = new Set(html.match(/\{\{[^}]*\}\}/g));
    expect([...variables]).toEqual(['{{ .ConfirmationURL }}']);
    expect(html).not.toMatch(/https?:/i);
  });

  it.each(NAMES)('le modèle %s ne contient ni image ni ressource distante', (name) => {
    expect(renderAuthEmailTemplate(name)).not.toMatch(/<img\b|<link\b|<script\b|url\(|@import/i);
  });

  it('rappelle dans chaque fichier qu’il est généré', () => {
    for (const name of NAMES) {
      expect(renderAuthEmailTemplate(name)).toContain(
        'GÉNÉRÉ depuis apps/web/src/server/notifications/auth-email-templates.ts',
      );
    }
  });

  it('n’a dans supabase/templates aucun fichier écrit à la main hors de ce module', () => {
    // Arrange
    const generated = NAMES.map((name) => AUTH_EMAIL_TEMPLATES[name].file).sort();

    // Act
    const present = readdirSync(path.join(REPOSITORY_ROOT, 'supabase', 'templates')).sort();

    // Assert
    expect(present).toEqual(generated);
  });

  it.each(NAMES)('déclare le modèle %s sous sa propre clé dans config.jsonc', (name) => {
    // Assert : la clé du modèle précède son sujet (un fichier branché sur le
    // mauvais email passerait inaperçu sinon).
    const subject = AUTH_EMAIL_TEMPLATES[name].subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(SUPABASE_CONFIG).toMatch(
      new RegExp(`"${name}": \\{\\s*(?:"enabled": true,\\s*)?"subject": "${subject}"`),
    );
  });

  it.each(ALERTS)('active l’alerte %s dans config.jsonc', (name) => {
    expect(SUPABASE_CONFIG).toMatch(new RegExp(`"${name}": \\{\\s*"enabled": true,`));
  });

  it.each(ALERTS)(
    'termine l’alerte %s par les blocs de fin communs aux alertes du site',
    (name) => {
      // Act
      const { preheader, blocks } = AUTH_EMAIL_TEMPLATES[name].content;

      // Assert : mêmes blocs (et même aperçu) que `security-mailer.ts`.
      expect(blocks.slice(-SECURITY_ALERT_CLOSING.length)).toEqual(SECURITY_ALERT_CLOSING);
      expect(preheader).toBe(SECURITY_ALL_GOOD);
    },
  );

  it.each(LINK_EMAILS)('donne à l’email %s un seul bouton, avec son lien en clair', (name) => {
    // Act
    const html = renderAuthEmailTemplate(name);

    // Assert : un `href`, un lien en clair, rien d'autre.
    expect(html.match(/href=/g)).toHaveLength(1);
    expect(html.match(/\{\{ \.ConfirmationURL \}\}/g)).toHaveLength(2);
    expect(html).toContain('copiez ce lien dans votre navigateur');
  });

  it.each(NAMES)('donne au modèle %s un titre et un aperçu sans chiffre ni variable', (name) => {
    // Act
    const { title, preheader } = AUTH_EMAIL_TEMPLATES[name].content;

    // Assert
    expect(title.length).toBeGreaterThan(0);
    expect(preheader.length).toBeGreaterThan(0);
    for (const part of [title, preheader]) {
      expect(part).not.toMatch(/\d|@|\{\{/);
    }
  });

  it('donne un sujet distinct, préfixé « Lueur : », à chaque modèle', () => {
    const subjects = NAMES.map((name) => AUTH_EMAIL_TEMPLATES[name].subject);
    expect(new Set(subjects).size).toBe(NAMES.length);
    expect(subjects.every((subject) => subject.startsWith('Lueur : '))).toBe(true);
  });
});
