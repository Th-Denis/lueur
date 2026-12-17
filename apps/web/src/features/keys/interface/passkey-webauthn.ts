/**
 * Accès WebAuthn du navigateur pour la sauvegarde par passkey (ADR 0032).
 *
 * Seule l'extension « PRF » sert : elle fait calculer à l'authentificateur
 * (trousseau iCloud, gestionnaire Google…) un secret de 32 octets propre à la
 * passkey, à partir d'une entrée fixe fournie par `@lueur/crypto`. Le serveur
 * ne vérifie aucune assertion (la passkey ne sert pas à se connecter) : le
 * défi est un simple aléa, tiré par `@lueur/crypto` lui aussi.
 *
 * La sortie PRF est un secret : elle n'est jamais journalisée ni transmise ;
 * l'appelant l'efface (`wipe`) dès l'enveloppe chiffrée ou ouverte.
 */
import { base64UrlToBytes, bytesToBase64Url, hexToBytes } from '@lueur/core';

import { isCredentialBackedUp } from '../application/authenticator-flags';

/** Réussite : identifiant de la passkey et sortie PRF (à effacer après usage). */
export interface PasskeyPrf {
  /** Identifiant de la passkey (`rawId`), en base64url. */
  readonly credentialId: string;
  /** Sortie PRF de 32 octets : secret, à effacer (`wipe`) après usage. */
  readonly prfOutput: Uint8Array;
  /**
   * Identifiant WebAuthn du compte de la passkey (`userHandle`, lecture
   * seulement) : l'UUID du compte, en octets. Le navigateur le compare au
   * compte de la session avant de demander l'enveloppe.
   */
  readonly userHandle?: Uint8Array;
  /**
   * Passkey synchronisée hors de l'appareil (indicateurs BE et BS, ADR 0045) ;
   * `false` si l'information manque. Sert au choix du parcours, jamais à un
   * contrôle (voir `authenticator-flags.ts`).
   */
  readonly backedUp: boolean;
}

/**
 * Domaine de rattachement des passkeys (RP ID), fixé explicitement pour la
 * création ET la lecture (relecture 0032, N3) : le nom d'hôte de la page.
 * Le site n'est servi que sur un seul hôte (`lueur.photo` ; l'ancienne
 * adresse redirige), donc la valeur est stable.
 *
 * Limite (relecture PR 3, N3, en suivi) : si le site devenait joignable sous
 * un autre nom d'hôte, une passkey créée là ne serait pas lisible sur
 * `lueur.photo` ; le RP ID devrait alors venir de la configuration.
 *
 * @returns Le RP ID.
 */
function relyingPartyId(): string {
  return window.location.hostname;
}

/**
 * Échec fermé :
 * - `unsupported` : pas de WebAuthn, ou PRF non gérée par cet appareil ;
 * - `cancelled` : refus ou fenêtre fermée par l'utilisateur ;
 * - `failed` : autre erreur du navigateur.
 */
export interface PasskeyFailure {
  readonly error: 'unsupported' | 'cancelled' | 'failed';
}

/** Entrées communes : aléa du défi et entrée PRF (de `@lueur/crypto`). */
interface PasskeyRequest {
  readonly challenge: Uint8Array;
  readonly prfInput: Uint8Array;
}

/** Résultats d'extension PRF, absents des types DOM de certaines versions. */
interface PrfExtensionOutput {
  readonly prf?: {
    readonly enabled?: boolean;
    readonly results?: { readonly first?: BufferSource };
  };
}

/**
 * Efface sur place un tampon rendu par le navigateur (sortie PRF d'origine).
 *
 * @param source - Tampon à effacer.
 */
function wipeSource(source: BufferSource): void {
  // Au mieux : le navigateur peut garder d'autres copies (relecture 0032, N4).
  (source instanceof ArrayBuffer
    ? new Uint8Array(source)
    : new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  ).fill(0);
}

/**
 * Copie un tampon WebAuthn en `Uint8Array` indépendant.
 *
 * @param source - Tampon reçu.
 * @returns Une copie.
 */
function toBytes(source: BufferSource): Uint8Array {
  return source instanceof ArrayBuffer
    ? new Uint8Array(source.slice(0))
    : new Uint8Array(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength));
}

/**
 * Traduit une erreur du navigateur en échec fermé (sans aucun détail).
 *
 * @param error - Erreur levée par `navigator.credentials`.
 * @returns L'échec.
 */
function toFailure(error: unknown): PasskeyFailure {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return { error: 'cancelled' };
  }
  if (error instanceof DOMException && error.name === 'NotSupportedError') {
    return { error: 'unsupported' };
  }
  return { error: 'failed' };
}

/**
 * Lit les indicateurs de sauvegarde d'une passkey qui vient d'être créée.
 *
 * `getAuthenticatorData` manque dans de vieux navigateurs : la réponse est
 * alors `false` (choix prudent : la phrase sera demandée).
 *
 * @param response - Réponse de création.
 * @returns `true` si la passkey est synchronisée.
 */
function creationBackedUp(response: AuthenticatorAttestationResponse): boolean {
  const withData = response as AuthenticatorAttestationResponse & {
    getAuthenticatorData?: () => ArrayBuffer;
  };
  return typeof withData.getAuthenticatorData === 'function'
    ? isCredentialBackedUp(new Uint8Array(withData.getAuthenticatorData()))
    : false;
}

/**
 * Indique si l'appareil peut probablement créer une passkey avec PRF.
 * Réponse prudente : `getClientCapabilities` quand il existe, sinon la seule
 * présence d'un authentificateur de l'appareil (la PRF est confirmée à la
 * création).
 *
 * @returns `true` si l'ajout d'une passkey vaut d'être proposé.
 */
export async function passkeyLikelySupported(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof PublicKeyCredential === 'undefined') {
    return false;
  }
  try {
    const withCapabilities = PublicKeyCredential as typeof PublicKeyCredential & {
      getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
    };
    if (typeof withCapabilities.getClientCapabilities === 'function') {
      const capabilities = await withCapabilities.getClientCapabilities();
      if (capabilities['extension:prf'] === false) {
        return false;
      }
    }
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * Lit la sortie PRF d'une passkey (fenêtre système : Face ID, empreinte…).
 *
 * @param request - Défi et entrée PRF.
 * @param credentialId - Passkey attendue ; sans elle, l'utilisateur choisit
 *   parmi ses passkeys de Lueur (passkey découvrable).
 * @returns L'identifiant, la sortie PRF, l'état de synchronisation et le
 *   `userHandle`, ou l'échec.
 */
export async function readPasskeyPrf(
  request: PasskeyRequest,
  credentialId?: string,
): Promise<PasskeyPrf | PasskeyFailure> {
  try {
    const expected = credentialId === undefined ? null : base64UrlToBytes(credentialId);
    if (credentialId !== undefined && expected === null) {
      return { error: 'failed' };
    }
    const allowCredentials =
      expected === null
        ? undefined
        : [{ type: 'public-key' as const, id: expected as BufferSource }];
    const credential = (await navigator.credentials.get({
      publicKey: {
        challenge: request.challenge as BufferSource,
        rpId: relyingPartyId(),
        userVerification: 'required',
        ...(allowCredentials === undefined ? {} : { allowCredentials }),
        extensions: { prf: { eval: { first: request.prfInput as BufferSource } } },
      },
    })) as PublicKeyCredential | null;
    if (credential === null) {
      return { error: 'cancelled' };
    }
    const output = credential.getClientExtensionResults() as PrfExtensionOutput;
    const first = output.prf?.results?.first;
    if (first === undefined) {
      return { error: 'unsupported' };
    }
    const response = credential.response as AuthenticatorAssertionResponse;
    const usedCredentialId = bytesToBase64Url(toBytes(credential.rawId));
    const userHandle = response.userHandle === null ? null : toBytes(response.userHandle);
    const backedUp = isCredentialBackedUp(new Uint8Array(response.authenticatorData));
    // Copie de la sortie PRF en DERNIER : aucune ligne ne peut plus lever
    // après elle, donc aucune copie n'échappe à l'effacement de l'appelant
    // (relecture PR 3, N2).
    const prfOutput = toBytes(first);
    wipeSource(first);
    return {
      credentialId: usedCredentialId,
      prfOutput,
      backedUp,
      ...(userHandle === null ? {} : { userHandle }),
    };
  } catch (error) {
    return toFailure(error);
  }
}

/**
 * Crée une passkey découvrable pour ce compte, avec PRF, et rend sa sortie
 * PRF. Certains authentificateurs ne la donnent pas à la création : elle est
 * alors lue aussitôt par une seconde demande (deuxième Face ID) ; si cette
 * lecture échoue, `prf_unread` (la passkey existe, sans enveloppe : inutile).
 *
 * @param request - Défi et entrée PRF.
 * @param account - Compte (identifiant WebAuthn) et nom affiché dans le
 *   gestionnaire de passkeys (le pseudo).
 * @param existingCredentialIds - Passkeys déjà enregistrées (à exclure).
 * @returns L'identifiant, la sortie PRF et l'état de synchronisation, ou
 *   l'échec : ceux de `PasskeyFailure`, `already_registered` (une passkey
 *   exclue existe déjà sur cet authentificateur) ou `prf_unread` (passkey
 *   créée, sortie PRF non lue : ne pas proposer de réessayer, ce qui en
 *   créerait une seconde ; relecture ADR 0045, N1).
 */
export async function createPasskeyWithPrf(
  request: PasskeyRequest,
  account: { readonly userId: string; readonly name: string },
  existingCredentialIds: readonly string[] = [],
): Promise<PasskeyPrf | PasskeyFailure | { readonly error: 'already_registered' | 'prf_unread' }> {
  try {
    const userHandle = hexToBytes(account.userId.replaceAll('-', ''));
    if (userHandle === null) {
      return { error: 'failed' };
    }
    const credential = (await navigator.credentials.create({
      publicKey: {
        rp: { id: relyingPartyId(), name: 'Lueur' },
        // Identifiant WebAuthn : l'UUID du compte (aucune donnée personnelle).
        user: { id: userHandle as BufferSource, name: account.name, displayName: account.name },
        challenge: request.challenge as BufferSource,
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        // Passkeys déjà enregistrées : pas de doublon qui remplacerait en
        // silence l'ancienne dans le trousseau (relecture 0032, N2).
        excludeCredentials: existingCredentialIds.flatMap((id) => {
          const bytes = base64UrlToBytes(id);
          return bytes === null ? [] : [{ type: 'public-key' as const, id: bytes as BufferSource }];
        }),
        extensions: { prf: { eval: { first: request.prfInput as BufferSource } } },
      },
    })) as PublicKeyCredential | null;
    if (credential === null) {
      return { error: 'cancelled' };
    }
    const credentialId = bytesToBase64Url(toBytes(credential.rawId));
    const backedUp = creationBackedUp(credential.response as AuthenticatorAttestationResponse);
    const output = credential.getClientExtensionResults() as PrfExtensionOutput;
    const first = output.prf?.results?.first;
    if (first !== undefined) {
      const prfOutput = toBytes(first);
      wipeSource(first);
      return { credentialId, prfOutput, backedUp };
    }
    if (output.prf?.enabled !== true) {
      return { error: 'unsupported' };
    }
    // Seconde demande : ses propres indicateurs font foi (plus récents).
    const read = await readPasskeyPrf(request, credentialId);
    // Passkey créée mais sortie PRF non lue (annulation, geste perdu sous
    // Safari) : erreur distincte de l'annulation, pour ne pas inviter à un
    // nouvel essai qui créerait une seconde passkey (relecture ADR 0045, N1).
    return 'error' in read ? { error: 'prf_unread' } : read;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'InvalidStateError') {
      return { error: 'already_registered' };
    }
    return toFailure(error);
  }
}
