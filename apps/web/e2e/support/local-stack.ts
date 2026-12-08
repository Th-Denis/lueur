/**
 * Outils des tests e2e pour la pile Supabase locale (jamais livrés).
 *
 * - `newTestEmail` : adresse unique par test (les tests tournent en
 *   parallèle et la base n'est pas remise à zéro entre deux tests) ;
 * - `waitForEmailLink` : lit dans Mailpit (boîte de réception locale de la
 *   pile Supabase) le dernier email reçu par une adresse et en extrait le lien
 *   de GoTrue ;
 * - `readSessionTokens` : lit, dans les cookies httpOnly du contexte de test,
 *   les jetons posés par @supabase/ssr (le test, lui, a le droit de les lire ;
 *   le JavaScript de la page, non) ;
 * - `decodeJwtPayload` : lit les claims d'un JWT (sans vérifier la signature :
 *   simple observation dans un test) ;
 * - `NOTIFICATION_DISPATCH_SECRET` : secret de test de la route interne du
 *   planificateur des notifications (étape 7b-1).
 */
import { randomBytes } from '@noble/hashes/utils.js';
import type { BrowserContext } from '@playwright/test';

/** API de Mailpit (pile Supabase locale). */
const MAILPIT_URL = 'http://127.0.0.1:54324';

/** URL de l'API Supabase locale. */
export const SUPABASE_URL = 'http://127.0.0.1:54321';

/** Mot de passe valide des tests (jamais fuité selon le bouchon HIBP). */
export const TEST_PASSWORD = 'une phrase de passe e2e assez longue';

/**
 * Secret du planificateur des notifications (étape 7b-1, ADR 0020, D1),
 * transmis au serveur testé par playwright.config.ts
 * (`LUEUR_NOTIFICATION_DISPATCH_SECRET`) et présenté par
 * e2e/notifications.spec.ts.
 *
 * Pourquoi assemblé à l'exécution : aucune valeur ressemblant à un secret
 * n'est écrite d'un seul tenant dans le dépôt (gitleaks). Valeur de test
 * uniquement, jamais utilisée hors de la pile locale.
 */
export const NOTIFICATION_DISPATCH_SECRET = [
  'e2e',
  'planificateur',
  'notifications',
  'local',
  'lueur',
  'test',
].join('-');

/**
 * Adresse d'exploitation factice (étape 8c, ADR 0040, D4), transmise au
 * serveur testé par playwright.config.ts (`LUEUR_OPS_ALERT_EMAIL`) : les
 * emails d'alerte arrivent dans Mailpit, où e2e/maintenance.spec.ts les lit.
 * Domaine réservé `.test` : jamais une vraie boîte.
 */
export const OPS_ALERT_EMAIL = 'exploitation-alertes@example.test';

/** Mot de passe que le bouchon HIBP déclare fuité. */
export const PWNED_PASSWORD = 'fuite-connue-e2e-2026';

/**
 * Suffixe aléatoire pour les identifiants de test.
 *
 * Pourquoi un aléa cryptographique (`randomBytes` de `@noble/hashes`, qui lit
 * le générateur du système) et non `Math.random` : les emails et pseudos de
 * test côtoient des secrets (mot de passe, secret TOTP), et CodeQL exige de
 * l'aléa sûr dans ce contexte. Dépendance de test uniquement (ADR 0010).
 *
 * @returns Un suffixe en base 36.
 */
export function randomSuffix(): string {
  const [a = 0, b = 0, c = 0, d = 0] = randomBytes(4);
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0).toString(36);
}

/**
 * Adresse email unique pour un test.
 *
 * @param label - Préfixe lisible (nom du scénario).
 * @returns Une adresse en minuscules.
 */
export function newTestEmail(label: string): string {
  const unique = `${Date.now().toString(36)}${randomSuffix()}`;
  return `${label}-${unique}@example.test`.toLowerCase();
}

/** Résumé d'un message de Mailpit. */
interface MailpitSummary {
  readonly ID: string;
  readonly Created: string;
}

/**
 * Attend un email pour une adresse et renvoie le lien de GoTrue qu'il contient.
 *
 * @param email - Destinataire.
 * @param options.after - Ignorer les emails reçus avant cette date.
 * @param options.timeoutMs - Délai maximal d'attente.
 * @returns Le lien `…/auth/v1/verify?…`.
 */
export async function waitForEmailLink(
  email: string,
  options: { after?: Date; timeoutMs?: number } = {},
): Promise<string> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const after = options.after?.getTime() ?? 0;
  while (Date.now() < deadline) {
    const search = await fetch(
      `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`,
    );
    const { messages } = (await search.json()) as { messages: MailpitSummary[] };
    const latest = messages.find((message) => new Date(message.Created).getTime() >= after);
    if (latest !== undefined) {
      const detail = await fetch(`${MAILPIT_URL}/api/v1/message/${latest.ID}`);
      const { Text, HTML } = (await detail.json()) as { Text: string; HTML: string };
      const link = /https?:\/\/[^\s"'<>]+\/auth\/v1\/verify\?[^\s"'<>]+/.exec(`${Text}\n${HTML}`);
      if (link !== null) {
        return link[0].replaceAll('&amp;', '&');
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('Aucun email reçu dans le délai.');
}

/**
 * Compte les emails reçus par une adresse.
 *
 * @param email - Destinataire.
 * @returns Le nombre d'emails dans Mailpit.
 */
export async function countEmails(email: string): Promise<number> {
  const search = await fetch(
    `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`,
  );
  const { messages } = (await search.json()) as { messages: MailpitSummary[] };
  return messages.length;
}

/**
 * Compte les emails reçus par une adresse dont le sujet contient un fragment.
 *
 * @param email - Destinataire.
 * @param subjectFragment - Fragment du sujet.
 * @returns Le nombre d'emails correspondants dans Mailpit.
 */
export async function countEmailsWithSubject(
  email: string,
  subjectFragment: string,
): Promise<number> {
  const search = await fetch(
    `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`,
  );
  const { messages } = (await search.json()) as {
    messages: (MailpitSummary & { Subject: string })[];
  };
  return messages.filter((message) => message.Subject.includes(subjectFragment)).length;
}

/** Partie jointe d'un email de Mailpit (intégrée ou listée). */
export interface ReceivedEmailPart {
  /** Nom de fichier annoncé. */
  readonly fileName: string;
  /** Type MIME annoncé. */
  readonly contentType: string;
  /** Identifiant de contenu (`Content-ID`, sans chevrons), vide s'il n'y en a pas. */
  readonly contentId: string;
}

/** Email de Mailpit : sujet, corps et parties jointes. */
export interface ReceivedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /**
   * Parties intégrées au corps (`Content-Disposition: inline`, référencées
   * par `cid:`), par exemple le logo des emails du site (ADR 0041).
   */
  readonly inline: readonly ReceivedEmailPart[];
  /** Pièces jointes listées comme telles. */
  readonly attachments: readonly ReceivedEmailPart[];
}

/** Partie jointe telle que la décrit l'API de Mailpit. */
interface MailpitPart {
  readonly FileName: string;
  readonly ContentType: string;
  readonly ContentID: string;
}

/**
 * Convertit les parties jointes de l'API de Mailpit.
 *
 * @param parts - Parties décrites par Mailpit (absentes : aucune).
 * @returns Les parties, dans l'ordre du message.
 */
function toReceivedParts(parts: readonly MailpitPart[] | null | undefined): ReceivedEmailPart[] {
  return (parts ?? []).map((part) => ({
    fileName: part.FileName,
    contentType: part.ContentType,
    contentId: part.ContentID,
  }));
}

/**
 * Texte visible d'un email HTML (ADR 0041) : sans style, commentaires ni
 * balises, entités courantes décodées, espaces resserrés. Pourquoi : les
 * règles de contenu (aucun chiffre, aucune date…) portent sur ce que lit le
 * destinataire ; le CSS du gabarit contient, lui, des tailles en pixels.
 * `&amp;` est décodé en dernier pour ne pas transformer `&amp;lt;` en `<`.
 * Approximation suffisante pour les emails fixes de Lueur, pas un analyseur
 * HTML : à ne pas réutiliser sur du HTML quelconque. Même logique que
 * `visibleText` de `security-mailer.test.ts` (les e2e n'importent pas les
 * tests unitaires).
 *
 * @param html - Corps HTML reçu par Mailpit.
 * @returns Le texte affiché (aperçu compris).
 * @example
 * ```ts
 * expect(visibleEmailText(received.html)).toContain('Confirmer mon adresse');
 * ```
 */
export function visibleEmailText(html: string): string {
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
 * Attend un email dont le sujet contient un fragment donné.
 *
 * @param email - Destinataire.
 * @param subjectFragment - Fragment du sujet attendu.
 * @param options.after - Ignorer les emails reçus avant cette date.
 * @param options.timeoutMs - Délai maximal d'attente.
 * @returns L'email trouvé.
 */
export async function waitForEmailWithSubject(
  email: string,
  subjectFragment: string,
  options: { after?: Date; timeoutMs?: number } = {},
): Promise<ReceivedEmail> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const after = options.after?.getTime() ?? 0;
  while (Date.now() < deadline) {
    const search = await fetch(
      `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`,
    );
    const { messages } = (await search.json()) as {
      messages: (MailpitSummary & { Subject: string })[];
    };
    const match = messages.find(
      (message) =>
        new Date(message.Created).getTime() >= after && message.Subject.includes(subjectFragment),
    );
    if (match !== undefined) {
      const detail = await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`);
      const { Text, HTML, Inline, Attachments } = (await detail.json()) as {
        Text: string;
        HTML: string;
        Inline?: MailpitPart[] | null;
        Attachments?: MailpitPart[] | null;
      };
      return {
        subject: match.Subject,
        text: Text,
        html: HTML,
        inline: toReceivedParts(Inline),
        attachments: toReceivedParts(Attachments),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('Email attendu non reçu dans le délai.');
}

/** Jetons d'une session, tels que stockés par @supabase/ssr. */
export interface SessionTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Lit les jetons de session dans les cookies du contexte de test.
 *
 * @param context - Contexte Playwright.
 * @returns Les jetons, ou `null` s'il n'y a pas de session.
 */
export async function readSessionTokens(context: BrowserContext): Promise<SessionTokens | null> {
  const cookies = (await context.cookies()).filter((cookie) =>
    /^__Host-lueur-session(\.\d+)?$/.test(cookie.name),
  );
  if (cookies.length === 0) {
    return null;
  }
  // Cookie éventuellement découpé en morceaux « .0 », « .1 »… à recoller dans l'ordre.
  cookies.sort((left, right) => left.name.localeCompare(right.name, 'en', { numeric: true }));
  const raw = cookies.map((cookie) => cookie.value).join('');
  const json = raw.startsWith('base64-')
    ? Buffer.from(raw.slice('base64-'.length), 'base64url').toString('utf8')
    : decodeURIComponent(raw);
  const session = JSON.parse(json) as { access_token: string; refresh_token: string };
  return { accessToken: session.access_token, refreshToken: session.refresh_token };
}

/**
 * Lit les claims d'un JWT, sans vérifier sa signature.
 *
 * @param jwt - Jeton.
 * @returns Les claims.
 */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
}
