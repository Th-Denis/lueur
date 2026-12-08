/**
 * Gabarit commun des emails de Lueur (ADR 0041).
 *
 * Rôle : transformer un contenu fixe (titre, paragraphes, encadré…) en deux
 * versions envoyées ensemble (`multipart/alternative`) :
 * - un HTML léger, aux couleurs de la piste A (ADR 0014) ;
 * - un texte brut équivalent, pour les messageries sans HTML et les lecteurs
 *   d'écran qui le préfèrent.
 * Le même gabarit produit les modèles de Supabase Auth
 * (`supabase/templates/*.html`, voir `auth-email-templates.ts`), pour que
 * tous les emails se ressemblent.
 *
 * Choix de compatibilité (Gmail, Outlook, iOS Mail) :
 * - mise en page en tableaux et styles en ligne : Gmail retire souvent la
 *   balise `<style>`, Outlook pour Windows (moteur de Word) ignore flexbox et
 *   les marges automatiques ;
 * - la balise `<style>` ne porte que des améliorations facultatives (mode
 *   sombre, marges réduites sur téléphone) : sans elle, l'email reste lisible ;
 * - aucune image distante, aucune police distante, aucun pixel de suivi :
 *   rien n'est chargé à l'ouverture (rien ne dit à un tiers ni à nous que
 *   l'email a été lu). Seule image : l'icône du site, jointe au message
 *   (`cid:`, `email-logo.ts`) dans les emails du serveur web. Les modèles de
 *   Supabase Auth, qui ne peuvent pas porter de pièce jointe, affichent le
 *   seul nom « Lueur » (ADR 0041, D2 révisée le 2026-12-08 : le logo dessiné
 *   en cellules de tableau s'affichait mal) ;
 * - polices : Fraunces et Nunito ne sont pas installées chez les
 *   destinataires et les charger demanderait une requête distante ; on prend
 *   Georgia (proche de Fraunces) pour les titres et la police du système pour
 *   le texte.
 *
 * Mode sombre : `color-scheme` et une media query `prefers-color-scheme`
 * (Apple Mail, iOS Mail, Outlook macOS) remplacent les couleurs par une
 * déclinaison sombre. Gmail et Outlook.com inversent eux-mêmes les couleurs :
 * les teintes claires choisies (crème, encre brune) y restent lisibles.
 *
 * Sécurité :
 * - chaque texte est échappé, même s'il est fixe aujourd'hui ;
 * - la seule source d'image possible est `cid:` + `EMAIL_LOGO_CID` (pièce
 *   jointe du message), jamais une adresse ;
 * - le seul lien possible est un bouton dont la cible est le marqueur de
 *   gabarit `{{ .ConfirmationURL }}` de Supabase Auth (type
 *   `AuthTemplateLink`) : le serveur web ne peut pas, par construction, mettre
 *   un lien dans ses propres emails (règle 10).
 */
import { palette } from '@lueur/design-tokens';

import { EMAIL_LOGO_CID } from './email-logo';

/**
 * Seule cible de lien acceptée : le marqueur que Supabase Auth remplace par
 * son lien de confirmation. Pourquoi un type littéral : aucune URL calculée
 * (et donc aucune URL signée, règle 11) ne peut passer par le gabarit.
 */
export type AuthTemplateLink = '{{ .ConfirmationURL }}';

/** Bloc de contenu d'un email, rendu dans l'ordre. */
export type EmailBlock =
  /** Paragraphe de texte courant. */
  | { readonly kind: 'paragraph'; readonly text: string }
  /** Petit texte secondaire (désinscription, précision). */
  | { readonly kind: 'note'; readonly text: string }
  /** Encadré mis en avant, par exemple « Ce n'est pas vous ? ». */
  | { readonly kind: 'callout'; readonly title: string; readonly text: string }
  /**
   * Bouton vers le lien de Supabase Auth, suivi du lien en clair pour les
   * messageries qui n'affichent pas le bouton.
   */
  | { readonly kind: 'button'; readonly label: string; readonly href: AuthTemplateLink }
  /** Frise de cases décorative (aucune donnée : toujours la même). */
  | { readonly kind: 'strip' };

/**
 * En-tête de l'email :
 * - `image` : icône du site jointe au message (`cid:`), puis le nom ; réservé
 *   aux emails du serveur web, qui joignent l'image (`email-logo.ts`) ;
 * - `wordmark` : le nom « Lueur » seul, pour les modèles de Supabase Auth, qui
 *   ne peuvent pas joindre d'image (une image distante trahirait l'ouverture).
 */
export type EmailLogo = 'image' | 'wordmark';

/** Contenu complet d'un email (textes fixes). */
export interface EmailContent {
  /** Titre affiché en tête de la carte. */
  readonly title: string;
  /**
   * Texte d'aperçu affiché par la messagerie à côté du sujet, masqué dans
   * l'email. Pourquoi le fixer : sinon la messagerie montre les premiers mots
   * (« Lueur Titre Bonjour, »).
   */
  readonly preheader: string;
  /** Corps, dans l'ordre d'affichage (la signature est ajoutée ensuite). */
  readonly blocks: readonly EmailBlock[];
}

/** Signature commune, en fin de corps. */
export const EMAIL_SIGNATURE = 'L’équipe Lueur';

/**
 * Pied de page commun. Pourquoi ce rappel : un utilisateur qui sait que Lueur
 * ne demande jamais de secret par email repère plus facilement un hameçonnage.
 * C'est le seul conseil anti-hameçonnage des emails : la consigne « tapez
 * vous-même l'adresse de Lueur », répétée dans le corps, rendait les emails
 * peu naturels (retour de Thibaut du 2026-12-08) ; les emails du site n'ont
 * de toute façon aucun lien à suivre. Pourquoi « nos alertes ne contiennent
 * jamais de lien » (relecture de sécurité, N2) : un hameçonnage réaliste imite
 * une alerte et y ajoute un lien vers une fausse page de connexion ; c'est ce
 * réflexe-là qu'il faut donner. Vrai aussi pour les alertes de Supabase Auth.
 */
export const EMAIL_FOOTER =
  'Lueur, le calendrier photo chiffré de bout en bout. Nos alertes de sécurité ne contiennent jamais de lien, et nous ne vous demanderons jamais votre mot de passe ni votre phrase de récupération.';

/** Phrase rassurante des alertes de sécurité. */
export const SECURITY_ALL_GOOD = 'Si c’est bien vous, vous n’avez rien à faire.';

/**
 * Blocs de fin communs à toutes les alertes de sécurité, qu'elles viennent du
 * serveur web (`security-mailer.ts`) ou de Supabase Auth
 * (`auth-email-templates.ts`) : un seul texte pour les deux.
 */
export const SECURITY_ALERT_CLOSING: readonly EmailBlock[] = [
  { kind: 'paragraph', text: SECURITY_ALL_GOOD },
  {
    kind: 'callout',
    title: 'Ce n’est pas vous ?',
    text: 'Changez votre mot de passe depuis Lueur et vérifiez vos appareils connectés.',
  },
];

/**
 * Couleurs du thème clair, reprises des jetons de la piste A (ADR 0014) :
 * changer une teinte dans `@lueur/design-tokens` change aussi les emails.
 */
export const EMAIL_LIGHT_COLORS = {
  page: palette.cream,
  card: palette.paper,
  border: palette.kraft,
  callout: palette.cardboard,
  text: palette.ink,
  textMuted: palette.kraftDark,
  accent: palette.fir,
  accentDark: palette.firDark,
  onAccent: palette.paper,
} as const;

/**
 * Déclinaison sombre, propre aux emails (l'application n'a pas de thème
 * sombre). Mêmes rôles que le thème clair ; les contrastes sont vérifiés par
 * `email-layout.test.ts` (4,5:1 au moins pour chaque texte).
 */
export const EMAIL_DARK_COLORS = {
  page: '#1E1611',
  card: '#2B201A',
  border: '#5A4331',
  callout: '#382A21',
  text: '#F3E9DA',
  textMuted: '#CDB08E',
  /** Liseré de l'encadré : kraft, plus visible que le rouge sur fond sombre. */
  calloutEdge: palette.kraft,
} as const;

/** Police des titres : Georgia, proche de Fraunces et présente partout. */
const SERIF = "Georgia, 'Times New Roman', serif";

/** Police du texte : celle du système, à défaut de Nunito. */
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

/** Largeur maximale de la carte, en pixels (lisible sur ordinateur). */
const MAX_WIDTH = 560;

/**
 * Échappe un texte pour l'insérer dans du HTML (contenu ou attribut).
 *
 * Pourquoi `&` en premier : sinon les `&` des entités produites par les
 * remplacements suivants seraient échappés une seconde fois (`&amp;lt;`).
 * Les guillemets simples et doubles sont échappés pour que le même texte soit
 * sûr dans un attribut, quel que soit son délimiteur.
 *
 * @param text - Texte brut.
 * @returns Le texte sans caractère interprétable par le HTML.
 * @example
 * ```ts
 * escapeHtml('<b>"Lueur" & co</b>'); // '&lt;b&gt;&quot;Lueur&quot; &amp; co&lt;/b&gt;'
 * ```
 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Règles du mode sombre, appliquées par classe. `!important` : elles doivent
 * l'emporter sur les styles en ligne du thème clair.
 */
const DARK_RULES = [
  `.l-page{background:${EMAIL_DARK_COLORS.page} !important}`,
  `.l-card{background:${EMAIL_DARK_COLORS.card} !important;border-color:${EMAIL_DARK_COLORS.border} !important;border-top-color:${EMAIL_LIGHT_COLORS.accent} !important}`,
  `.l-text{color:${EMAIL_DARK_COLORS.text} !important}`,
  `.l-muted{color:${EMAIL_DARK_COLORS.textMuted} !important}`,
  `.l-callout{background:${EMAIL_DARK_COLORS.callout} !important;border-color:${EMAIL_DARK_COLORS.calloutEdge} !important}`,
  `.l-cell{background:${EMAIL_DARK_COLORS.callout} !important;border-color:${EMAIL_DARK_COLORS.border} !important}`,
].join('');

/**
 * Rend l'en-tête : l'icône du site (si `logo` vaut `image`), puis le nom
 * « Lueur ».
 *
 * Pourquoi `alt=""` : l'icône est décorative, le nom qui la suit dit déjà
 * tout ; un lecteur d'écran ne lit pas deux fois « Lueur », et une messagerie
 * qui n'affiche pas l'image ne montre pas de texte de remplacement. Les
 * attributs `width`/`height` doublent les styles pour Outlook pour Windows,
 * qui sinon affiche l'image à sa taille réelle (192 pixels).
 *
 * @param logo - Forme de l'en-tête.
 * @returns Le HTML de l'en-tête.
 */
function renderHeader(logo: EmailLogo): string {
  const c = EMAIL_LIGHT_COLORS;
  const icon =
    logo === 'image'
      ? `<td width="36" height="36" valign="middle" style="width:36px;height:36px;padding-right:10px;"><img src="cid:${EMAIL_LOGO_CID}" width="36" height="36" alt="" style="display:block;width:36px;height:36px;border:0;border-radius:9px;"></td>
`
      : '';
  return `<tr><td style="padding:0 4px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
${icon}<td class="l-text" style="font-family:${SERIF};font-size:26px;line-height:36px;color:${c.text};">Lueur</td>
</tr></table>
</td></tr>`;
}

/**
 * Rend la frise décorative : quatre cases fermées autour d'une case ouverte,
 * au milieu. Toujours identique : elle ne reflète ni le nombre ni la position
 * des cases réellement ouvertes (règle 10).
 *
 * @returns Le HTML de la frise.
 */
function renderStrip(): string {
  const c = EMAIL_LIGHT_COLORS;
  const gap = '<td width="8" style="width:8px;font-size:0;line-height:0;">&nbsp;</td>';
  const closed = `<td width="44" height="44" class="l-cell" style="width:44px;height:44px;background:${c.callout};border:1px solid ${c.border};border-radius:6px;font-size:0;line-height:0;">&nbsp;</td>`;
  const open = `<td width="44" height="44" align="center" valign="middle" style="width:44px;height:44px;background:${c.accent};border-radius:6px;font-family:${SERIF};font-size:20px;color:${c.onAccent};">✦</td>`;
  const cells = [closed, closed, open, closed, closed].join(gap);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;"><tr>${cells}</tr></table>`;
}

/**
 * Rend un bloc de contenu en HTML.
 *
 * @param block - Bloc à rendre.
 * @returns Son HTML.
 */
function renderBlock(block: EmailBlock): string {
  const c = EMAIL_LIGHT_COLORS;
  switch (block.kind) {
    case 'paragraph':
      return `<p class="l-text" style="margin:0 0 16px;font-family:${SANS};font-size:17px;line-height:1.55;color:${c.text};">${escapeHtml(block.text)}</p>`;
    case 'note':
      return `<p class="l-muted" style="margin:0 0 16px;font-family:${SANS};font-size:14px;line-height:1.5;color:${c.textMuted};">${escapeHtml(block.text)}</p>`;
    case 'callout':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 16px;"><tr>
<td class="l-callout" style="background:${c.callout};border-left:4px solid ${c.accent};border-radius:4px;padding:14px 18px;font-family:${SANS};font-size:16px;line-height:1.5;color:${c.text};">
<strong class="l-text" style="display:block;margin:0 0 4px;color:${c.text};">${escapeHtml(block.title)}</strong>
<span class="l-text" style="color:${c.text};">${escapeHtml(block.text)}</span>
</td></tr></table>`;
    case 'button':
      // `href` est le marqueur littéral de Supabase Auth (voir AuthTemplateLink) :
      // il n'est pas échappé, Supabase l'échappe lui-même au remplacement.
      // `bgcolor` double `background` : Outlook pour Windows ignore souvent le
      // fond CSS d'une cellule, le bouton y resterait sans couleur.
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 16px;"><tr>
<td align="center" bgcolor="${c.accent}" style="border-radius:8px;background:${c.accent};">
<a href="${block.href}" style="display:inline-block;padding:14px 28px;font-family:${SANS};font-size:17px;font-weight:bold;line-height:1.2;color:${c.onAccent};text-decoration:none;border-radius:8px;">${escapeHtml(block.label)}</a>
</td></tr></table>
<p class="l-muted" style="margin:0 0 16px;font-family:${SANS};font-size:13px;line-height:1.5;color:${c.textMuted};word-break:break-all;">Si le bouton ne s’affiche pas, copiez ce lien dans votre navigateur&nbsp;: ${block.href}</p>`;
    case 'strip':
      return renderStrip();
  }
}

/**
 * Rend la version HTML d'un email.
 *
 * Structure : aperçu masqué, puis une table pleine largeur (fond de page)
 * qui centre une table de `MAX_WIDTH` pixels au plus (logo, carte, pied de
 * page). Choix non évidents :
 * - l'aperçu est le premier élément du corps, masqué par plusieurs moyens à
 *   la fois (`display:none`, hauteur nulle, opacité nulle et `mso-hide:all`
 *   pour Outlook pour Windows) : chaque messagerie en ignore au moins un ;
 * - les commentaires conditionnels `<!--[if mso]>` entourent la carte d'une
 *   table de largeur fixe, lue seulement par Outlook pour Windows, qui ne
 *   connaît pas `max-width` et étirerait sinon la carte sur tout l'écran ;
 * - les couleurs du thème clair sont en ligne, celles du thème sombre dans
 *   la balise `<style>` (`DARK_RULES`) : une messagerie qui retire `<style>`
 *   affiche le thème clair, toujours lisible.
 *
 * @param content - Contenu fixe de l'email.
 * @param logo - Forme de l'en-tête (`wordmark` par défaut) : `image` exige que
 *   l'envoi joigne le logo (`email-logo.ts`), sinon l'image serait cassée.
 * @returns Un document HTML complet, sans ressource externe (la seule image
 *   possible est la pièce jointe `cid:`).
 * @example
 * ```ts
 * const html = renderEmailHtml({
 *   title: 'Une case s’est ouverte aujourd’hui',
 *   preheader: 'Une surprise vous attend sur Lueur.',
 *   blocks: [{ kind: 'strip' }, { kind: 'paragraph', text: 'Bonjour,' }],
 * });
 * ```
 */
export function renderEmailHtml(content: EmailContent, logo: EmailLogo = 'wordmark'): string {
  const c = EMAIL_LIGHT_COLORS;
  const title = escapeHtml(content.title);
  const body = content.blocks.map(renderBlock).join('\n');
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${title}</title>
<style>
body{margin:0;padding:0;-webkit-text-size-adjust:100%;}
@media (prefers-color-scheme: dark){${DARK_RULES}}
@media (max-width:600px){.l-pad{padding:24px 20px !important}}
</style>
</head>
<body class="l-page" style="margin:0;padding:0;background:${c.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(content.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="l-page" style="background:${c.page};">
<tr><td align="center" style="padding:32px 12px;">
<!--[if mso]><table role="presentation" width="${String(MAX_WIDTH)}" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:${String(MAX_WIDTH)}px;">
${renderHeader(logo)}
<tr><td class="l-card" style="background:${c.card};border:1px solid ${c.border};border-top:4px solid ${c.accent};border-radius:8px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="l-pad" style="padding:32px 36px;">
<h1 class="l-text" style="margin:0 0 20px;font-family:${SERIF};font-weight:normal;font-size:26px;line-height:1.25;color:${c.text};">${title}</h1>
${body}
<p class="l-muted" style="margin:24px 0 0;font-family:${SERIF};font-style:italic;font-size:17px;color:${c.textMuted};">${escapeHtml(EMAIL_SIGNATURE)}</p>
</td></tr></table>
</td></tr>
<tr><td class="l-muted" style="padding:20px 8px 0;font-family:${SANS};font-size:13px;line-height:1.5;color:${c.textMuted};">${escapeHtml(EMAIL_FOOTER)}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>
`;
}

/**
 * Rend la version texte d'un email : mêmes phrases que le HTML, sans décor.
 *
 * Le titre et l'aperçu n'y figurent pas : le sujet du message en tient lieu.
 * La frise est omise (pur décor) ; un encadré devient un paragraphe
 * « titre texte » ; un bouton devient son libellé suivi du lien sur sa propre
 * ligne. Le texte n'est pas échappé : il n'est jamais interprété comme du
 * HTML.
 *
 * @param content - Contenu fixe de l'email.
 * @returns Le texte brut : paragraphes séparés par une ligne vide, puis la
 *   signature et le pied de page, précédé du séparateur de signature usuel
 *   (`-- `).
 * @example
 * ```ts
 * renderEmailText({
 *   title: 'Titre',
 *   preheader: 'Aperçu',
 *   blocks: [{ kind: 'paragraph', text: 'Bonjour,' }],
 * });
 * // 'Bonjour,\n\nL’équipe Lueur\n\n-- \nLueur, le calendrier photo…'
 * ```
 */
export function renderEmailText(content: EmailContent): string {
  const paragraphs = content.blocks.flatMap((block): string[] => {
    switch (block.kind) {
      case 'paragraph':
      case 'note':
        return [block.text];
      case 'callout':
        return [`${block.title} ${block.text}`];
      case 'button':
        return [`${block.label} :\n${block.href}`];
      case 'strip':
        return [];
    }
  });
  return [...paragraphs, EMAIL_SIGNATURE, `-- \n${EMAIL_FOOTER}`].join('\n\n');
}
