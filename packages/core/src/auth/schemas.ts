/**
 * Schémas Zod des entrées d'authentification, partagés par le client (retour
 * immédiat dans les formulaires) et par le serveur (seule validation qui fait
 * foi, règle 13 du CLAUDE.md).
 *
 * Pourquoi dans packages/core : l'app web et, plus tard, l'app mobile
 * valident les mêmes entrées avec les mêmes règles, sans duplication.
 *
 * Messages d'erreur : jamais la valeur saisie (règle 5), et jamais une
 * indication sur l'existence d'un compte (règle 12).
 */
import { z } from 'zod';

/*
 * Pourquoi `jitless` : pour savoir s'il peut compiler ses validateurs, Zod 4
 * sonde `new Function('')` dans un try/catch. Sous notre CSP stricte (sans
 * 'unsafe-eval'), la sonde échoue sans gêne, mais le navigateur émet une
 * violation de CSP (`script-src eval`) sur chaque page qui charge un schéma.
 * On désactive la sonde : validation interprétée, identique, sans violation.
 */
z.config({ jitless: true });

/** Longueur maximale d'une adresse email (RFC 5321 : 254 caractères utiles). */
export const EMAIL_MAX_LENGTH = 254;

/**
 * Longueur minimale d'un mot de passe, identique à
 * `auth.minimum_password_length` de supabase/config.jsonc.
 */
export const PASSWORD_MIN_LENGTH = 12;

/**
 * Taille maximale d'un mot de passe, en octets UTF-8.
 * Pourquoi 72 octets : GoTrue hache les mots de passe avec bcrypt, qui ignore
 * silencieusement tout ce qui dépasse 72 octets. Un mot de passe plus long
 * donnerait une fausse impression de sécurité (deux mots de passe partageant
 * les 72 premiers octets seraient équivalents) : on le refuse franchement.
 */
export const PASSWORD_MAX_BYTES = 72;

/** Expression du domaine SQL `public.pseudo` (migration 3a), à l'identique. */
export const PSEUDO_PATTERN = /^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/;

/** Fuseau appliqué quand le navigateur n'en fournit aucun de valide. */
export const DEFAULT_TIMEZONE = 'Europe/Paris';

/** Encodeur UTF-8 partagé (taille des mots de passe en octets). */
const UTF8 = new TextEncoder();

/**
 * Email : espaces retirés, minuscules, format vérifié, longueur bornée.
 *
 * Pourquoi normaliser en minuscules : le compteur de tentatives et le cookie
 * d'appareil sont indexés par l'empreinte de l'email ; « Alice@… » et
 * « alice@… » doivent compter pour le même compte (GoTrue les traite aussi
 * sans casse).
 */
export const emailSchema = z
  .string({ error: 'Adresse email invalide.' })
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX_LENGTH, { error: 'Adresse email invalide.' })
  .pipe(z.email({ error: 'Adresse email invalide.' }));

/**
 * Nouveau mot de passe : au moins 12 caractères, au plus 72 octets UTF-8.
 * Pas de règles de composition (majuscule, chiffre…) : l'OWASP ASVS (V2.1) et
 * le NIST les déconseillent ; la vérification Have I Been Pwned, côté
 * serveur, écarte les mots de passe connus.
 */
export const newPasswordSchema = z
  .string({ error: 'Mot de passe invalide.' })
  .min(PASSWORD_MIN_LENGTH, {
    error: `Le mot de passe doit contenir au moins ${String(PASSWORD_MIN_LENGTH)} caractères.`,
  })
  .refine((value) => UTF8.encode(value).length <= PASSWORD_MAX_BYTES, {
    error: 'Le mot de passe est trop long (72 octets au plus).',
  });

/**
 * Mot de passe saisi à la connexion : seulement non vide et borné (les règles
 * de création ne s'appliquent pas à un mot de passe existant).
 */
export const currentPasswordSchema = z
  .string({ error: 'Mot de passe invalide.' })
  .min(1, { error: 'Mot de passe requis.' })
  .refine((value) => UTF8.encode(value).length <= PASSWORD_MAX_BYTES, {
    error: 'Mot de passe invalide.',
  });

/**
 * Renvoie le nom canonique d'un fuseau IANA reconnu par le moteur JavaScript.
 *
 * Pourquoi la forme canonique : `Intl` accepte « europe/paris », mais la base
 * compare le nom à la casse exacte (`pg_timezone_names`).
 *
 * @param name - Nom candidat (ex. « Europe/Paris »).
 * @returns Le nom canonique, ou `undefined` si le fuseau est inconnu.
 */
function canonicalTimezone(name: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * Fuseau IANA fourni par le navigateur. Un nom inconnu est remplacé par le
 * fuseau par défaut plutôt que refusé : l'utilisateur pourra le changer dans
 * ses réglages, et la base revérifie le nom (`private.is_iana_timezone`).
 */
export const timezoneSchema = z
  .string()
  .max(64)
  .catch(DEFAULT_TIMEZONE)
  .transform((name) => canonicalTimezone(name) ?? DEFAULT_TIMEZONE);

/** Pseudo : mêmes règles que le domaine SQL `public.pseudo`. */
export const pseudoSchema = z.string({ error: 'Pseudo invalide.' }).trim().regex(PSEUDO_PATTERN, {
  error:
    'Le pseudo doit faire 3 à 30 caractères : lettres minuscules sans accent, chiffres, « - » ou « _ », sans commencer ni finir par « - » ou « _ ».',
});

/*
 * Les schémas de formulaire sont stricts (`.strict()`) : un champ inattendu
 * est refusé plutôt qu'ignoré, ce qui évite qu'une donnée non prévue ne
 * traverse la validation sans contrôle (relecture 3b, N7).
 */

/** Inscription. */
export const signUpInputSchema = z
  .object({
    email: emailSchema,
    password: newPasswordSchema,
    timezone: timezoneSchema,
  })
  .strict();

/** Connexion par mot de passe. */
export const signInInputSchema = z
  .object({
    email: emailSchema,
    password: currentPasswordSchema,
    timezone: timezoneSchema,
  })
  .strict();

/** Demande de lien magique ou de réinitialisation du mot de passe. */
export const emailOnlyInputSchema = z
  .object({
    email: emailSchema,
  })
  .strict();

/** Nouveau mot de passe après réinitialisation. */
export const passwordResetInputSchema = z
  .object({
    password: newPasswordSchema,
    confirmation: z.string().max(256),
  })
  .strict()
  .refine((input) => input.password === input.confirmation, {
    error: 'Les deux mots de passe ne correspondent pas.',
    path: ['confirmation'],
  });

/** Choix du pseudo. */
export const pseudoInputSchema = z
  .object({
    pseudo: pseudoSchema,
  })
  .strict();

/** Code TOTP saisi : 6 chiffres (espaces tolérés, retirés). */
export const totpCodeSchema = z
  .string({ error: 'Code invalide.' })
  .max(16, { error: 'Code invalide.' })
  .transform((value) => value.replace(/\s/g, ''))
  .pipe(z.string().regex(/^\d{6}$/, { error: 'Le code fait 6 chiffres.' }));

/**
 * Identifiant d'un facteur MFA (UUID), renvoyé par le formulaire d'activation.
 * Il vient du client : le serveur vérifie en plus qu'il désigne un facteur non
 * vérifié du compte de la session.
 */
export const factorIdSchema = z
  .string({ error: 'Entrée invalide.' })
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, {
    error: 'Entrée invalide.',
  })
  .transform((value) => value.toLowerCase());

/** Vérification d'un code TOTP à la connexion. */
export const totpVerificationInputSchema = z
  .object({
    code: totpCodeSchema,
  })
  .strict();

/** Confirmation de l'activation de la MFA (premier code de l'application). */
export const totpEnrollmentInputSchema = z
  .object({
    factorId: factorIdSchema,
    code: totpCodeSchema,
  })
  .strict();

/**
 * Code de secours saisi : seulement borné ici ; sa forme exacte (alphabet de
 * Crockford, 12 symboles) est vérifiée par `@lueur/crypto/server`, qui le
 * normalise avant d'en calculer l'empreinte.
 */
export const recoveryCodeInputSchema = z
  .object({
    code: z.string({ error: 'Code invalide.' }).min(1, { error: 'Code requis.' }).max(32, {
      error: 'Code invalide.',
    }),
  })
  .strict();

/** Changement du mot de passe depuis les réglages (mot de passe actuel exigé). */
export const passwordChangeInputSchema = z
  .object({
    currentPassword: currentPasswordSchema,
    password: newPasswordSchema,
    confirmation: z.string().max(256),
  })
  .strict()
  .refine((input) => input.password === input.confirmation, {
    error: 'Les deux mots de passe ne correspondent pas.',
    path: ['confirmation'],
  });

/** Entrée validée d'une inscription. */
export type SignUpInput = z.infer<typeof signUpInputSchema>;
/** Entrée validée d'une connexion. */
export type SignInInput = z.infer<typeof signInInputSchema>;
/** Entrée validée d'une demande par email. */
export type EmailOnlyInput = z.infer<typeof emailOnlyInputSchema>;
/** Entrée validée d'un nouveau mot de passe. */
export type PasswordResetInput = z.infer<typeof passwordResetInputSchema>;
/** Entrée validée d'un choix de pseudo. */
export type PseudoInput = z.infer<typeof pseudoInputSchema>;
/** Entrée validée d'une vérification TOTP. */
export type TotpVerificationInput = z.infer<typeof totpVerificationInputSchema>;
/** Entrée validée d'une confirmation d'activation de la MFA. */
export type TotpEnrollmentInput = z.infer<typeof totpEnrollmentInputSchema>;
/** Entrée validée d'un code de secours. */
export type RecoveryCodeInput = z.infer<typeof recoveryCodeInputSchema>;
/** Entrée validée d'un changement de mot de passe. */
export type PasswordChangeInput = z.infer<typeof passwordChangeInputSchema>;
