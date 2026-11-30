/**
 * Schémas Zod des contacts et invitations (étape 4b, ADR 0013).
 *
 * Appliqués côté client (formulaires) ET côté serveur (actions serveur),
 * règle 13. Ils ne font que borner la forme des entrées : l'existence d'un
 * compte, son éligibilité, les délais et les limites sont décidés par la base
 * (`public.send_contact_invitation` et suivantes), jamais ici.
 *
 * Pourquoi un seul champ « email ou pseudo » : c'est ce que l'utilisateur
 * connaît de son proche. La présence d'un « @ » décide de la voie (un pseudo
 * n'en contient jamais, voir `PSEUDO_PATTERN`). Le résultat ne dépend que de
 * la saisie, jamais de l'existence d'un compte : il ne permet donc aucune
 * énumération (règle 12).
 *
 * Étape 4c : `contactVerificationInputSchema`, vérification signée des clés
 * d'un contact. La signature n'est pas vérifiée ici (le serveur ne la vérifie
 * jamais : c'est l'appareil du propriétaire qui la revérifie à chaque
 * affichage, ADR 0013) ; le schéma n'en impose que la taille.
 */
import { z } from 'zod';

import { EMAIL_MAX_LENGTH, emailSchema, pseudoSchema } from '../auth/schemas';
import { base64UrlBytes, SIGNATURE_BYTES } from '../keys/schemas';

/** Message unique d'une saisie invalide, quelle que soit la voie. */
const INVALID_TARGET_MESSAGE = 'Saisissez l’adresse email ou le pseudo de votre proche.';

/**
 * Cible d'une invitation, déjà normalisée : email en minuscules sans espaces,
 * ou pseudo en minuscules.
 */
export type InvitationTarget =
  | { readonly kind: 'email'; readonly email: string }
  | { readonly kind: 'pseudo'; readonly pseudo: string };

/**
 * Saisie « email ou pseudo » transformée en cible typée.
 *
 * Pourquoi mettre le pseudo en minuscules avant la vérification : le domaine
 * SQL `public.pseudo` n'accepte que des minuscules ; « Bea » saisi par un
 * proche désigne sans ambiguïté « bea ». Un email passe par `emailSchema`,
 * qui le normalise de la même façon que l'inscription.
 */
export const invitationTargetSchema = z
  .string({ error: INVALID_TARGET_MESSAGE })
  .trim()
  .min(1, { error: INVALID_TARGET_MESSAGE })
  .max(EMAIL_MAX_LENGTH, { error: INVALID_TARGET_MESSAGE })
  .transform((value, context): InvitationTarget => {
    if (value.includes('@')) {
      const email = emailSchema.safeParse(value);
      if (email.success) {
        return { kind: 'email', email: email.data };
      }
    } else {
      const pseudo = pseudoSchema.safeParse(value.toLowerCase());
      if (pseudo.success) {
        return { kind: 'pseudo', pseudo: pseudo.data };
      }
    }
    context.addIssue({ code: 'custom', message: INVALID_TARGET_MESSAGE });
    return z.NEVER;
  });

/** Envoi d'une invitation de contact. */
export const contactInvitationInputSchema = z
  .object({
    target: invitationTargetSchema,
  })
  .strict();

/**
 * Identifiant d'une invitation ou d'un compte (UUID). Comme pour les
 * appareils, la base reste seule juge de l'existence et des droits ; le schéma
 * refuse seulement ce qui n'a pas la forme d'un UUID.
 */
export const contactUuidSchema = z.uuid({ error: 'Identifiant invalide.' });

/** Réponse à une invitation reçue (accepter ou refuser). */
export const invitationResponseInputSchema = z
  .object({
    invitationId: contactUuidSchema,
  })
  .strict();

/** Retrait d'un contact (les deux sens de la relation disparaissent). */
export const contactRemovalInputSchema = z
  .object({
    contactId: contactUuidSchema,
  })
  .strict();

/**
 * Vérification signée des clés d'un contact (étape 4c) : le contact, le jeu
 * de clés comparé en personne (le jeu ACTIF du contact, la base refuse tout
 * autre) et la signature Ed25519 du propriétaire, en base64url (64 octets).
 */
export const contactVerificationInputSchema = z
  .object({
    contactId: contactUuidSchema,
    keyId: contactUuidSchema,
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/** Entrée validée d'un envoi d'invitation. */
export type ContactInvitationInput = z.infer<typeof contactInvitationInputSchema>;
/** Entrée validée d'une réponse à une invitation. */
export type InvitationResponseInput = z.infer<typeof invitationResponseInputSchema>;
/** Entrée validée d'un retrait de contact. */
export type ContactRemovalInput = z.infer<typeof contactRemovalInputSchema>;
/** Entrée validée d'une vérification de contact (signature décodée). */
export type ContactVerificationInput = z.infer<typeof contactVerificationInputSchema>;
