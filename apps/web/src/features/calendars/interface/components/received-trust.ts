'use client';

/**
 * Confiance dans les expéditeurs et ouverture des titres reçus (étape 7a,
 * ADR 0019, D2), dans le navigateur.
 *
 * - `useTrustedSenders` : recalcule l'état de vérification de chaque
 *   propriétaire de calendrier reçu (épinglage compris, ADR 0016, D4) et ne
 *   retient sa clé de signature que s'il peut être cru (`canOpenFrom`). Le
 *   serveur ne dit jamais « vérifié » : une clé substituée par le serveur
 *   donne `changed` et bloque toute ouverture.
 * - `useRecipientTitles` : ouvre les copies du titre du destinataire avec la
 *   clé de son coffre local et la clé de signature retenue.
 */
import { useEffect, useMemo, useState } from 'react';

import { useContactVerification } from '../../../contacts/interface/components/contact-verification';
import {
  decodeContactKeys,
  type VerifiableContact,
} from '../../../contacts/interface/verification-status';
import { canOpenFrom, openRecipientTitle, type RecipientTitleCopy } from '../title-copies';
import { sharedTitleRevisionMemory, withOwnerKeys } from './owner-keys';

/** Expéditeur tel que la page le transmet (contact du destinataire). */
export interface ReceivedOwner extends VerifiableContact {
  /** Pseudo (validé côté serveur). */
  readonly pseudo: string;
}

/** Clés de signature des expéditeurs, après le contrôle local. */
export type TrustedSendersView =
  | { readonly state: 'loading' }
  /** Clés de cet appareil absentes ou coffre illisible. */
  | { readonly state: 'unavailable' }
  | {
      readonly state: 'ready';
      /**
       * Clé de signature de chaque expéditeur, ou `null` s'il ne peut pas être
       * cru (clé changée, illisible, ou plus un contact).
       */
      readonly signingKeys: ReadonlyMap<string, Uint8Array | null>;
      /**
       * Clé de chiffrement de chaque expéditeur, retenue aux mêmes conditions
       * que sa clé de signature (`null` sinon) : une réaction n'est scellée
       * que pour un expéditeur qui peut être cru (ADR 0036).
       */
      readonly encryptionKeys: ReadonlyMap<string, Uint8Array | null>;
    };

/**
 * Calcule les clés de signature utilisables des expéditeurs.
 *
 * @param userId - Compte de la session.
 * @param owners - Propriétaires des calendriers reçus (liste stable entre deux
 *   rendus : l'effet en dépend).
 * @param ownerIds - Identifiants attendus (y compris ceux qui ne sont plus
 *   des contacts, retenus à `null`).
 * @returns `loading` pendant le calcul (et à chaque nouvelle liste, voir
 *   `useContactVerification`), `unavailable` si le coffre local est
 *   illisible, ou `ready` avec la clé de chaque expéditeur (`null` s'il ne
 *   peut pas être cru).
 * @example
 * ```ts
 * const senders = useTrustedSenders(userId, owners, [calendar.ownerId]);
 * ```
 */
export function useTrustedSenders(
  userId: string,
  owners: readonly VerifiableContact[],
  ownerIds: readonly string[],
): TrustedSendersView {
  const verification = useContactVerification(userId, owners);
  // Mémorisé : l'ouverture des titres et des photos dépend de cette valeur ;
  // un nouvel objet à chaque rendu relancerait ses effets sans fin.
  return useMemo<TrustedSendersView>(() => {
    if (verification.state !== 'ready') {
      return verification;
    }
    const signingKeys = new Map<string, Uint8Array | null>();
    const encryptionKeys = new Map<string, Uint8Array | null>();
    for (const ownerId of ownerIds) {
      signingKeys.set(ownerId, null);
      encryptionKeys.set(ownerId, null);
    }
    for (const owner of owners) {
      const status = verification.statuses.get(owner.userId);
      const keys = owner.keys === null ? null : decodeContactKeys(owner.keys);
      const trusted = status !== undefined && canOpenFrom(status) && keys !== null;
      signingKeys.set(owner.userId, trusted ? keys.signingPublicKey : null);
      encryptionKeys.set(owner.userId, trusted ? keys.encryptionPublicKey : null);
    }
    return { state: 'ready', signingKeys, encryptionKeys };
  }, [verification, owners, ownerIds]);
}

/**
 * Titre d'un calendrier reçu : `text` (ouvert), `null` si la copie est
 * refusée (« titre illisible »), `blocked` si l'expéditeur ne peut pas être
 * cru (clé à revérifier).
 */
export interface RecipientTitle {
  /** Titre ouvert, ou `null` (copie refusée, ou expéditeur bloqué). */
  readonly text: string | null;
  /** `true` si l'expéditeur ne peut pas être cru : rien n'a été ouvert. */
  readonly blocked: boolean;
}

/** État de l'ouverture des titres reçus. */
export type RecipientTitlesView =
  | { readonly state: 'loading' }
  | { readonly state: 'unavailable' }
  | { readonly state: 'ready'; readonly titles: ReadonlyMap<string, RecipientTitle> };

/**
 * Ouvre les copies du titre reçues.
 *
 * @param userId - Compte de la session (le destinataire).
 * @param copies - Copies transmises par le serveur (liste stable).
 * @param senders - Clés de signature retenues.
 * @returns L'état des expéditeurs tant qu'il n'est pas `ready`, puis le titre
 *   de chaque copie (`blocked` si son expéditeur ne peut pas être cru), ou
 *   `unavailable` si le coffre ou libsodium est indisponible.
 * @example
 * ```ts
 * const titles = useRecipientTitles(userId, copies, senders);
 * ```
 */
export function useRecipientTitles(
  userId: string,
  copies: readonly RecipientTitleCopy[],
  senders: TrustedSendersView,
): RecipientTitlesView {
  const [view, setView] = useState<RecipientTitlesView>({ state: 'loading' });
  useEffect(() => {
    if (senders.state !== 'ready') {
      return undefined;
    }
    // Ignore un résultat arrivé après le démontage ou une nouvelle liste.
    const run = { cancelled: false };
    void (async () => {
      try {
        const memory = sharedTitleRevisionMemory();
        const titles = await withOwnerKeys(userId, (crypto, keys) => {
          const opened = new Map<string, RecipientTitle>();
          for (const copy of copies) {
            const signingKey = senders.signingKeys.get(copy.ownerId) ?? null;
            if (signingKey === null) {
              opened.set(copy.id, { text: null, blocked: true });
              continue;
            }
            const title = openRecipientTitle(
              crypto,
              copy,
              userId,
              keys,
              signingKey,
              memory.get(userId, copy.id),
            );
            if (title !== null) {
              // Seule une copie ouverte (signature vérifiée) fait monter le
              // plancher : une copie forgée ne peut pas bloquer les suivantes.
              memory.remember(userId, copy.id, copy.titleRevision);
            }
            opened.set(copy.id, { text: title, blocked: false });
          }
          return opened;
        });
        if (!run.cancelled) {
          setView({ state: 'ready', titles });
        }
      } catch {
        // Coffre ou libsodium indisponible : aucun titre (échec fermé).
        if (!run.cancelled) {
          setView({ state: 'unavailable' });
        }
      }
    })();
    return () => {
      run.cancelled = true;
    };
  }, [userId, copies, senders]);
  // Tant que les expéditeurs ne sont pas connus, leur état fait foi (pas de
  // mise à jour d'état dans l'effet).
  return senders.state === 'ready' ? view : senders;
}
