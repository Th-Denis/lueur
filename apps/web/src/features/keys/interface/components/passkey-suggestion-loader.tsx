/**
 * Chargeur serveur de la suggestion de passkey (ADR 0032, D4).
 *
 * Pourquoi côté serveur : la liste des passkeys du compte se lit pendant le
 * rendu de `/espace`, dans un `<Suspense>`, au lieu d'une action serveur
 * lancée par le navigateur après coup. La page ne déclenche ainsi aucun
 * POST à l'ouverture (un aller-retour de moins), et la lecture n'en retarde
 * pas l'affichage : la carte arrive en flux, ou n'arrive pas.
 *
 * Toute erreur de lecture (base indisponible, appareil non vérifié) masque
 * simplement la suggestion : c'est une invitation, jamais un contrôle.
 */
import 'server-only';

import type { ReactNode } from 'react';

import { listPasskeyBackups } from '../../application/passkey-backups';
import { createPasskeyDependencies } from '../composition';
import { PasskeySuggestion } from './passkey-suggestion';

/**
 * Affiche la suggestion si le compte n'a encore aucune passkey.
 *
 * @returns La suggestion (le navigateur décide ensuite s'il gère la passkey
 *   et si elle a été écartée), ou rien.
 */
export async function PasskeySuggestionLoader(): Promise<ReactNode> {
  try {
    const result = await listPasskeyBackups(await createPasskeyDependencies());
    if (result.outcome !== 'listed' || result.passkeys.length > 0) {
      return null;
    }
  } catch {
    return null;
  }
  return <PasskeySuggestion />;
}
