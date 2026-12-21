/**
 * Schémas Zod de la suppression du compte (ADR 0049), partagés par le
 * formulaire (client) et l'action serveur, et réutilisables par l'application
 * mobile (étape 10) : règle 13, validation des deux côtés.
 *
 * Les décisions de sécurité (appareil vérifié, authentification récente,
 * `aal2`) sont prises par la base (`public.delete_own_account`) : ces schémas
 * ne font que borner la forme des entrées.
 */
import { z } from 'zod';

import { currentPasswordSchema, totpCodeSchema } from '../auth/schemas';

/**
 * Mot à taper pour confirmer la suppression.
 *
 * Pourquoi un mot tapé plutôt qu'une case à cocher : la suppression est
 * irréversible et détruit aussi ce que les proches ont reçu ; taper un mot
 * en capitales ne se fait pas par mégarde (même principe que GitHub ou
 * Signal). Pourquoi un mot fixe et non le pseudo : le formulaire reste le
 * même pour tous, sans afficher ni comparer une donnée du compte.
 */
export const ACCOUNT_DELETION_CONFIRMATION = 'SUPPRIMER';

/**
 * Confirmation tapée : comparée exactement après retrait des espaces de bord
 * (un espace collé par erreur ne doit pas faire échouer la demande ; la
 * casse, elle, compte). La longueur est bornée AVANT le retrait des espaces :
 * une entrée démesurée est refusée sans être traitée (règle 13).
 */
export const accountDeletionConfirmationSchema = z
  .string({ error: `Tapez ${ACCOUNT_DELETION_CONFIRMATION} pour confirmer.` })
  .max(64, { error: `Tapez ${ACCOUNT_DELETION_CONFIRMATION} pour confirmer.` })
  .trim()
  .refine((value) => value === ACCOUNT_DELETION_CONFIRMATION, {
    error: `Tapez ${ACCOUNT_DELETION_CONFIRMATION} pour confirmer.`,
  });

/**
 * Demande de suppression du compte : confirmation tapée, mot de passe actuel,
 * et code TOTP si le compte a la validation en deux étapes (le serveur décide
 * s'il est exigé ; le schéma ne fait que le borner, comme pour la
 * réauthentification de l'ADR 0012). Objet strict : une clé inconnue est
 * refusée plutôt qu'ignorée, pour qu'aucun champ inattendu n'atteigne
 * l'action serveur.
 *
 * @example
 * ```ts
 * const parsed = accountDeletionInputSchema.safeParse({
 *   confirmation: 'SUPPRIMER',
 *   currentPassword,
 *   code, // facultatif : exigé par le serveur si la MFA est active
 * });
 * if (!parsed.success) showInvalidInput();
 * ```
 */
export const accountDeletionInputSchema = z
  .object({
    confirmation: accountDeletionConfirmationSchema,
    currentPassword: currentPasswordSchema,
    code: totpCodeSchema.optional(),
  })
  .strict();

/** Entrée validée d'une demande de suppression du compte. */
export type AccountDeletionInput = z.infer<typeof accountDeletionInputSchema>;
