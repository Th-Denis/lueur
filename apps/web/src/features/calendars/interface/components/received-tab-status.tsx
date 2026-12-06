/**
 * Lecture serveur de l'état des calendriers reçus pour la pastille de
 * l'onglet « Reçus » (ADR 0038, D3).
 *
 * Composant serveur asynchrone, rendu par la mise en page des pages
 * connectées sous un `Suspense` : la page s'affiche sans attendre cette
 * lecture, et la pastille apparaît dès qu'elle est faite. En cas de refus
 * (base indisponible, étape MFA à faire), la pastille démarre sans état et
 * redemande elle-même.
 */
import type { ReactNode } from 'react';

import { readReceivedStatus } from '../../application/received-status';
import { createReceivedDependencies } from '../composition';
import { toReceivedStatusSnapshot } from '../received-status-snapshot';
import { ReceivedTabBadge } from './received-tab-badge';

/**
 * Lit l'état et rend la pastille client avec cet état initial.
 *
 * @returns La pastille (client), qui gère ensuite l'actualisation.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function ReceivedTabStatus(): Promise<ReactNode> {
  const result = await readReceivedStatus(await createReceivedDependencies());
  return (
    <ReceivedTabBadge
      initial={result.outcome === 'done' ? toReceivedStatusSnapshot(result.status) : null}
    />
  );
}
