'use client';

/**
 * Mise en place des clés (étapes 3c-1 et 3c-2, composant client).
 *
 * Nouveau compte, étapes :
 * 1. génération, dans un Web Worker, des clés, de la phrase de récupération
 *    (12 mots) et de la sauvegarde chiffrée (Argon2id) ;
 * 2. affichage de la phrase, précédé de son explication (ADR 0027, D1), puis
 *    ressaisie de 3 mots tirés au hasard (décision de Thibaut du
 *    2026-11-29) : sans phrase notée, la perte de l'appareil rendrait les
 *    photos illisibles pour toujours. Ou bien « Plus tard » (ADR 0027, D2) :
 *    la phrase est gardée, chiffrée, dans l'emplacement « phrase à noter »
 *    du coffre local, et un bandeau la rappelle dans l'espace jusqu'à sa
 *    ressaisie (« /espace/phrase ») ;
 * 3. enregistrement des clés privées dans l'emplacement EN ATTENTE du coffre
 *    local (IndexedDB, clé AES-GCM non extractable), publication des clés
 *    publiques et de la sauvegarde chiffrée, puis promotion des clés en
 *    attente en clés actives (relecture 3c-1, N1 : une publication refusée
 *    n'écrase jamais les clés actives de l'appareil) ;
 * 4. signature du défi du serveur : l'appareil devient vérifié.
 *
 * Passkey par défaut (ADR 0045) : si l'appareil gère probablement les
 * passkeys, l'étape 2 est remplacée par « Protégez vos clés avec une
 * passkey » (la phrase reste accessible par « Utiliser une phrase de
 * récupération à la place »).
 * Au geste de l'utilisateur, la passkey est créée (fenêtre système) et les
 * clés privées sont chiffrées tout de suite avec sa sortie PRF, effacée
 * aussitôt ; puis la phrase est mise de côté comme pour « Plus tard »
 * (ADR 0027, D2 : elle existe toujours, en secours), les clés sont publiées,
 * l'appareil vérifié, et l'enveloppe enregistrée. Ensuite :
 * - passkey synchronisée (trousseau iCloud, gestionnaire Google…) : arrivée
 *   dans l'espace, la phrase reste notable sans insister ;
 * - passkey liée à l'appareil, ou enregistrement refusé : page de la phrase,
 *   car la passkey seule ne survivrait pas à la perte de l'appareil.
 * Annulation de la fenêtre système : on reste sur l'écran de la passkey
 * (réessayer ou choisir la phrase). Pas de PRF, passkey créée mais illisible
 * (`prf_unread`), doublon ou erreur : parcours de la phrase, inchangé.
 * Appareil sans passkey : l'écran n'est pas proposé.
 *
 * Nouvel appareil d'un compte qui a déjà des clés, mais pas dans le coffre
 * de ce navigateur (3c-2) : saisie de la phrase, remise de la sauvegarde
 * CHIFFRÉE par le serveur (une fois, gardée en mémoire pour les essais
 * suivants : la base limite les remises), déchiffrement dans le Worker,
 * coffre, puis défi signé. Une phrase fausse échoue dans le Worker, sans
 * aucun échange avec le serveur.
 *
 * Nouvel appareil, par passkey (ADR 0032, PR 3) : si l'appareil gère
 * probablement les passkeys, « Retrouver mes clés avec ma passkey » est
 * proposé au-dessus de la phrase, qui reste toujours disponible. La sortie
 * PRF ne quitte pas le navigateur ; seul l'identifiant de la passkey part au
 * serveur, et seulement si elle appartient à CE compte (`userHandle`).
 *
 * Délai de mise en place dépassé (3c-2) : proposition d'un lien de reprise,
 * envoyé à l'adresse du compte, qui mène à « /bienvenue/reprise ».
 *
 * Règle 1 : ni la phrase ni une clé privée ne quittent le navigateur ; les
 * actions serveur ne reçoivent que des clés publiques, la sauvegarde chiffrée
 * et une signature. Rien n'est journalisé. Les clés privées en mémoire sont
 * effacées (`wipe`) dès la vérification terminée (N3).
 */
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  passkeyBackupInputSchema,
} from '@lueur/core';
import { loadLueurCrypto, passkeyPrfInput, type UserKeyPairs } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState, type ReactNode } from 'react';

import {
  deliverBackupAction,
  publishKeysAction,
  reportUnrecognizedKeysAction,
  requestChallengeAction,
  requestResumeLinkAction,
  verifyDeviceAction,
  type BackupActionResult,
  type KeyActionResult,
} from '../actions';
import { checkedWordsMatch } from '../../application/recovery-phrase-check';
import { deliverPasskeyBackupAction, registerPasskeyBackupAction } from '../passkey-actions';
import { setSyncedPasskey } from '../passkey-sync-preference';
import { phrasePageFor } from '../phrase-after-passkey';
import { createPasskeyWithPrf, passkeyLikelySupported, readPasskeyPrf } from '../passkey-webauthn';
import type { WorkerResponse } from '../key-generation.worker';
import { RecoveryPhraseWords, RecoveryWordFields } from './recovery-phrase-view';

/** Propriétés du composant. */
export interface KeySetupProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /** Le compte a déjà un jeu de clés publié sur le serveur. */
  readonly serverHasKeys: boolean;
  /** Pseudo, affiché dans le gestionnaire de passkeys (ADR 0032, D5). */
  readonly pseudo: string;
}

/** Clés et phrase générées, en attente de confirmation. */
interface Generated {
  readonly keys: UserKeyPairs;
  readonly words: readonly string[];
  readonly checkPositions: readonly number[];
  readonly publication: Record<string, unknown>;
}

/** Étape affichée. */
type Step =
  | { readonly name: 'checking' }
  | { readonly name: 'intro' }
  | { readonly name: 'generating' }
  | {
      readonly name: 'passkey_offer';
      readonly generated: Generated;
      readonly message: string | null;
    }
  | { readonly name: 'phrase'; readonly generated: Generated }
  | { readonly name: 'confirm'; readonly generated: Generated }
  | { readonly name: 'working' }
  | { readonly name: 'restore_needed' }
  | { readonly name: 'restoring' }
  | { readonly name: 'resume_offer'; readonly reason: 'expired' | 'unrecognized' }
  | { readonly name: 'resume_sent' }
  | { readonly name: 'failed'; readonly message: string };

/** Sauvegarde chiffrée reçue du serveur (pas un secret sans la phrase). */
type DeliveredBackup = Extract<BackupActionResult, { status: 'ok' }>;

/** Messages des refus du serveur (liste fermée). */
const REASON_MESSAGES: Readonly<
  Record<Extract<KeyActionResult, { status: 'error' }>['reason'], string>
> = {
  invalid_input: 'Une donnée envoyée est invalide. Rechargez la page et recommencez.',
  key_set_exists:
    'Des clés existent déjà pour ce compte, et ce ne sont pas celles de cet appareil. Si ce n’est pas vous, changez votre mot de passe sans attendre et contactez-nous.',
  bootstrap_closed:
    'Le délai de mise en place de vos clés (une heure après la confirmation de votre adresse) est dépassé.',
  expired: 'La vérification a expiré. Rechargez la page pour recommencer.',
  rejected: 'La vérification de cet appareil a échoué. Rechargez la page pour recommencer.',
  no_keys: 'Aucune clé n’est encore publiée pour ce compte. Rechargez la page.',
  no_backup:
    'La sauvegarde de vos clés est introuvable. Ouvrez Lueur sur l’appareil où vous avez créé votre compte.',
  not_allowed: 'Cette opération n’est pas possible pour ce compte.',
  already_verified: 'Cet appareil est déjà vérifié.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
  unavailable: 'Le service est momentanément indisponible. Réessayez dans quelques instants.',
};

/**
 * Façon de terminer la création des clés : phrase ressaisie tout de suite,
 * ou à noter plus tard (ADR 0027, D2).
 */
type PhraseChoice = 'confirmed' | 'later';

/**
 * Suite à donner une fois l'appareil vérifié, avant de quitter la page :
 * rend l'adresse où aller (par défaut « /espace »).
 */
type AfterVerified = () => Promise<string>;

/**
 * Efface les clés privées d'une copie en mémoire (relecture 3c-1, N3), y
 * compris quand le parcours échoue.
 *
 * @param keys - Clés à effacer.
 */
async function wipeKeys(keys: UserKeyPairs): Promise<void> {
  const crypto = await loadLueurCrypto();
  crypto.wipe(keys.signing.privateKey);
  crypto.wipe(keys.encryption.privateKey);
}

/**
 * Lance le Worker des clés et attend sa réponse.
 *
 * Pourquoi un Worker neuf, terminé après la réponse : aucun état (ni clé, ni
 * phrase) ne survit à la demande hors de la page.
 *
 * @param request - Demande (`generate` ou `restore`, voir le Worker).
 * @returns La réponse du Worker ; `failed` si le Worker échoue (jamais de rejet).
 */
function runInWorker(request: Readonly<Record<string, unknown>>): Promise<WorkerResponse> {
  return new Promise((resolve) => {
    // `new URL(…, import.meta.url)` : forme reconnue par le bundler de Next.js,
    // qui émet le Worker comme un fichier de notre origine (`worker-src 'self'`).
    const worker = new Worker(new URL('../key-generation.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      worker.terminate();
      resolve(event.data);
    };
    worker.onerror = () => {
      worker.terminate();
      resolve({ status: 'failed' });
    };
    worker.postMessage(request);
  });
}

/**
 * Remet en forme les clés transférées par le Worker.
 *
 * @param response - Réponse `generated` ou `restored`.
 * @returns Les paires de clés.
 */
function keysFrom(
  response: Extract<WorkerResponse, { status: 'generated' | 'restored' }>,
): UserKeyPairs {
  return {
    encryption: {
      publicKey: response.encryptionPublicKey,
      privateKey: response.encryptionPrivateKey,
    },
    signing: { publicKey: response.signingPublicKey, privateKey: response.signingPrivateKey },
  };
}

/**
 * Signe le défi du serveur et vérifie l'appareil.
 *
 * Le compte et la session du message signé sont ceux renvoyés par le serveur
 * (tirés de son JWT) : le serveur reconstruit le même message de son côté et
 * ne lit jamais ces identifiants dans la réponse.
 *
 * @param keys - Clés du compte (coffre local). Non effacées ici : l'appelant
 *   s'en charge.
 * @returns `ok: true` (y compris si l'appareil était déjà vérifié), ou le
 *   message d'erreur à afficher.
 */
async function verifyThisDevice(
  keys: UserKeyPairs,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const issued = await requestChallengeAction();
  if (issued.status === 'error') {
    return issued.reason === 'already_verified'
      ? { ok: true }
      : { ok: false, message: REASON_MESSAGES[issued.reason] };
  }
  const challenge = base64UrlToBytes(issued.challenge);
  if (challenge === null) {
    return { ok: false, message: REASON_MESSAGES.unavailable };
  }
  const crypto = await loadLueurCrypto();
  const signature = crypto.signDeviceChallenge(
    { userId: issued.userId, sessionId: issued.sessionId, challenge },
    keys.signing.privateKey,
  );
  const verified = await verifyDeviceAction({
    challenge: issued.challenge,
    signature: bytesToBase64Url(signature),
  });
  return verified.status === 'ok'
    ? { ok: true }
    : { ok: false, message: REASON_MESSAGES[verified.reason] };
}

/**
 * Parcours de mise en place des clés de la page « /bienvenue/cles ».
 *
 * Au montage : si le compte a déjà des clés publiées, tente de vérifier cet
 * appareil avec le coffre local (clés actives, puis clés en attente) ; sans
 * clés utilisables dans le coffre, demande la phrase de récupération (3c-2).
 * Sinon, propose de créer les clés ; si la publication est refusée parce que
 * le délai d'une heure est dépassé, propose le lien de reprise (3c-2).
 *
 * @param props - Voir `KeySetupProps`.
 * @returns Le parcours de mise en place des clés.
 * @example
 * ```tsx
 * <KeySetup
 *   userId={session.userId}
 *   serverHasKeys={status.activeSigningPublicKey !== null}
 *   pseudo={pseudo}
 * />
 * ```
 */
export function KeySetup({ userId, serverHasKeys, pseudo }: KeySetupProps): ReactNode {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ name: 'checking' });
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Sauvegarde reçue, gardée pour les essais suivants : chaque remise est
  // comptée (5 par 24 h et par compte) et annoncée par email au titulaire.
  const [deliveredBackup, setDeliveredBackup] = useState<DeliveredBackup | null>(null);
  const idPrefix = useId();
  // Retrouver ses clés avec une passkey (ADR 0032, PR 3) : proposé si
  // l'appareil sait probablement le faire ; la phrase reste toujours là.
  const [passkeyOffered, setPasskeyOffered] = useState(false);
  useEffect(() => {
    void passkeyLikelySupported().then(setPasskeyOffered);
  }, []);

  /**
   * Vérifie l'appareil avec les clés du coffre, puis ouvre l'espace (ou la
   * page rendue par `afterVerified`).
   *
   * @param keys - Clés du compte.
   * @param afterVerified - Suite facultative, une fois l'appareil vérifié
   *   (enregistrement de la passkey de l'inscription, ADR 0045).
   */
  async function finish(keys: UserKeyPairs, afterVerified?: AfterVerified): Promise<void> {
    setStep({ name: 'working' });
    let result: Awaited<ReturnType<typeof verifyThisDevice>>;
    try {
      result = await verifyThisDevice(keys);
    } catch {
      // Réseau coupé ou action serveur rejetée : échec affiché, jamais une
      // promesse rejetée sans suite (relecture PR 3, N1).
      result = { ok: false, message: REASON_MESSAGES.unavailable };
    } finally {
      // Les clés sont dans le coffre : la copie en mémoire n'est plus utile,
      // même si la vérification a échoué.
      await wipeKeys(keys);
    }
    if (result.ok) {
      const destination = afterVerified === undefined ? '/espace' : await afterVerified();
      // `replace` : la page des clés ne reste pas dans l'historique ;
      // `refresh` : la garde serveur de l'espace relit l'appareil vérifié.
      router.replace(destination);
      router.refresh();
      return;
    }
    setStep({ name: 'failed', message: result.message });
  }

  // Au chargement : des clés publiées et présentes dans le coffre ? On
  // vérifie l'appareil. Publiées mais absentes : saisie de la phrase (3c-2).
  useEffect(() => {
    // Objet muté par le nettoyage : l'effet abandonne s'il est démonté.
    const lifecycle = { cancelled: false };
    void (async () => {
      if (!serverHasKeys) {
        if (!lifecycle.cancelled) {
          setStep({ name: 'intro' });
        }
        return;
      }
      try {
        const vault = await openBrowserKeyVault();
        const active = await vault.load(userId);
        // Publication réussie mais promotion interrompue (onglet fermé) : les
        // clés en attente sont essayées ; la vérification ne réussit que si
        // elles correspondent au jeu publié, et elles sont alors promues.
        const pending = active === null ? await vault.loadPending(userId) : null;
        if (lifecycle.cancelled) {
          return;
        }
        if (active !== null) {
          await finish(active);
          return;
        }
        if (pending === null) {
          setStep({ name: 'restore_needed' });
          return;
        }
        const result = await verifyThisDevice(pending);
        if (result.ok) {
          await vault.promotePending(userId);
        }
        const crypto = await loadLueurCrypto();
        crypto.wipe(pending.signing.privateKey);
        crypto.wipe(pending.encryption.privateKey);
        if (result.ok) {
          router.replace('/espace');
          router.refresh();
          return;
        }
        setStep({ name: 'restore_needed' });
      } catch {
        if (!lifecycle.cancelled) {
          setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
        }
      }
    })();
    return () => {
      lifecycle.cancelled = true;
    };
    // `finish` ne dépend que du routeur ; l'effet ne tourne qu'au montage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, serverHasKeys]);

  /** Génère les clés, la phrase et la sauvegarde. */
  async function generate(): Promise<void> {
    setStep({ name: 'generating' });
    const response = await runInWorker({ kind: 'generate', userId });
    if (response.status !== 'generated') {
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    const keys = keysFrom(response);
    // Chargée maintenant, pendant que l'utilisateur lit l'écran suivant : au
    // clic sur « Activer la passkey », WebAuthn doit être appelé sans attente
    // réelle, sinon Safari considère que le geste est perdu.
    await loadLueurCrypto();
    const generated: Generated = {
      keys,
      words: response.words,
      checkPositions: response.checkPositions,
      publication: {
        encryptionPublicKey: bytesToBase64Url(keys.encryption.publicKey),
        signingPublicKey: bytesToBase64Url(keys.signing.publicKey),
        backupEnvelope: bytesToBase64Url(response.backupEnvelope),
        kdfParams: {
          algorithm: 'argon2id13',
          opsLimit: response.kdf.opsLimit,
          memLimitBytes: response.kdf.memLimitBytes,
          salt: bytesToHex(response.kdf.salt),
        },
      },
    };
    setStep(
      passkeyOffered
        ? { name: 'passkey_offer', generated, message: null }
        : { name: 'phrase', generated },
    );
  }

  /**
   * Vérifie les mots ressaisis, puis publie (phrase notée tout de suite).
   *
   * @param generated - Clés et phrase générées.
   * @param formData - Mots saisis (`word-<position>`).
   */
  async function confirmAndPublish(generated: Generated, formData: FormData): Promise<void> {
    const allMatch = checkedWordsMatch(generated.words, generated.checkPositions, (position) =>
      formData.get(`word-${String(position)}`),
    );
    if (!allMatch) {
      setConfirmError('Un mot ne correspond pas. Vérifiez votre phrase notée et réessayez.');
      return;
    }
    await publish(generated, 'confirmed');
  }

  /**
   * Enregistre les clés, publie, vérifie l'appareil.
   *
   * « Plus tard » (ADR 0027, D2) : la phrase est gardée dans l'emplacement
   * « phrase à noter » du coffre AVANT la publication. Pourquoi avant : une
   * fois la sauvegarde publiée, la phrase est le seul moyen de l'ouvrir ; si
   * l'onglet se fermait entre la publication et l'écriture, elle serait
   * perdue sans que l'utilisateur le sache. Cohérence en cas d'échec :
   * - publication REFUSÉE : rien n'a été publié, la phrase ne sert à rien ;
   *   l'emplacement revient à son état antérieur (la phrase valide d'un autre
   *   onglet qui aurait déjà publié, sinon vide) ;
   * - erreur imprévue (réseau coupé pendant la publication) : on ne sait pas
   *   si la sauvegarde a été publiée ; la phrase est gardée, comme les clés en
   *   attente. Si la publication n'a pas eu lieu, le coffre ne rend la phrase
   *   que pour le jeu ACTIF de mêmes clés publiques : une phrase périmée n'est
   *   jamais montrée, et la page de la phrase l'efface ;
   * - publication réussie : la phrase est réécrite depuis la mémoire (comme
   *   les clés, relecture 3c-1, N6), au cas où un second onglet l'aurait
   *   remplacée entre-temps.
   * Phrase ressaisie : rien n'est écrit dans l'emplacement ; après une
   * publication réussie, il est seulement vidé d'une éventuelle phrase
   * périmée (tentative abandonnée, jamais publiée puisque le serveur vient
   * d'accepter ce jeu-ci).
   *
   * @param generated - Clés et phrase générées.
   * @param choice - Phrase ressaisie (`confirmed`) ou à noter plus tard.
   * @param afterVerified - Suite facultative une fois l'appareil vérifié.
   */
  async function publish(
    generated: Generated,
    choice: PhraseChoice,
    afterVerified?: AfterVerified,
  ): Promise<void> {
    setConfirmError(null);
    setStep({ name: 'working' });
    const phrase = { words: generated.words, signingPublicKey: generated.keys.signing.publicKey };
    try {
      const vault = await openBrowserKeyVault();
      // Coffre d'abord, dans l'emplacement en attente : si la publication
      // échoue, les clés actives éventuelles restent intactes.
      await vault.savePending(userId, generated.keys);
      // Phrase valide déjà gardée (celle d'un autre onglet qui a publié),
      // relue pour être remise en place si notre publication est refusée.
      // Illisible ou périmée : rien à remettre.
      const previousLookup =
        choice === 'later' ? await vault.loadPendingRecoveryPhrase(userId).catch(() => null) : null;
      const previousPhrase = previousLookup?.status === 'ok' ? previousLookup.phrase : null;
      if (choice === 'later') {
        await vault.savePendingRecoveryPhrase(userId, phrase);
      }
      const published = await publishKeysAction(generated.publication);
      if (published.status === 'error') {
        await vault.discardPending(userId);
        if (choice === 'later') {
          await (previousPhrase === null
            ? vault.clearPendingRecoveryPhrase(userId)
            : vault.savePendingRecoveryPhrase(userId, previousPhrase));
        }
        await wipeKeys(generated.keys);
        setStep(
          published.reason === 'bootstrap_closed'
            ? { name: 'resume_offer', reason: 'expired' }
            : { name: 'failed', message: REASON_MESSAGES[published.reason] },
        );
        return;
      }
      // Les clés PUBLIÉES par cet onglet deviennent actives (celles en
      // mémoire), et non le contenu de l'emplacement en attente, qu'un second
      // onglet aurait pu remplacer entre-temps (relecture 3c-1, N6).
      await vault.save(userId, generated.keys);
      await vault.discardPending(userId);
      // Même raisonnement pour la phrase (voir la JSDoc).
      await (choice === 'later'
        ? vault.savePendingRecoveryPhrase(userId, phrase)
        : vault.clearPendingRecoveryPhrase(userId));
    } catch {
      await wipeKeys(generated.keys);
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    await finish(generated.keys, afterVerified);
  }

  /**
   * Protège les nouvelles clés par une passkey (ADR 0045), puis publie.
   *
   * Ordre et pourquoi :
   * 1. création de la passkey EN PREMIER, directement dans le geste de
   *    l'utilisateur (Safari refuse WebAuthn hors d'un geste récent) ;
   * 2. chiffrement immédiat des clés privées avec la sortie PRF, effacée
   *    juste après : le secret ne vit que le temps de ce calcul ;
   * 3. publication avec la phrase mise de côté (« Plus tard », ADR 0027) :
   *    la sauvegarde par phrase existe toujours, en secours ;
   * 4. une fois l'appareil vérifié (le serveur n'accepte une passkey que
   *    d'un appareil vérifié, ADR 0032, D3), enregistrement de l'enveloppe.
   *
   * Échecs :
   * - annulation : on reste sur l'écran, on peut réessayer ou choisir la
   *   phrase ; rien n'a été publié ;
   * - pas de PRF, passkey créée mais sortie PRF non lue (`prf_unread` :
   *   réessayer créerait une seconde passkey, relecture ADR 0045, N1),
   *   doublon ou erreur : parcours de la phrase ; une passkey créée mais
   *   inutilisable peut rester dans le trousseau, sans aucun effet (aucune
   *   enveloppe ne lui correspond) ;
   * - enregistrement refusé après la publication : page de la phrase (déjà
   *   mise de côté), seul secours restant.
   *
   * @param generated - Clés et phrase générées.
   */
  async function protectWithPasskey(generated: Generated): Promise<void> {
    // Déjà chargée par `generate` : promesse résolue, pas d'attente réelle.
    const crypto = await loadLueurCrypto();
    const created = await createPasskeyWithPrf(
      { challenge: crypto.randomBytes(32), prfInput: passkeyPrfInput() },
      { userId, name: pseudo },
    );
    if ('error' in created) {
      if (created.error === 'cancelled') {
        setStep({
          name: 'passkey_offer',
          generated,
          message: 'Passkey non créée. Réessayez, ou utilisez une phrase de récupération.',
        });
        return;
      }
      // Pas de PRF, passkey créée mais illisible (`prf_unread` : un nouvel
      // essai en créerait une seconde), doublon ou erreur : la phrase.
      setStep({ name: 'phrase', generated });
      return;
    }
    let input: { credentialId: string; envelope: string; signingPublicKey: string };
    try {
      input = {
        credentialId: created.credentialId,
        envelope: bytesToBase64Url(
          crypto.createPasskeyKeyBackup({
            keys: generated.keys,
            prfOutput: created.prfOutput,
            userId,
            credentialId: created.credentialId,
          }),
        ),
        signingPublicKey: bytesToBase64Url(generated.keys.signing.publicKey),
      };
    } catch {
      setStep({ name: 'phrase', generated });
      return;
    } finally {
      // La sortie PRF ne sert qu'à ce chiffrement (règle 1).
      crypto.wipe(created.prfOutput);
    }
    // Règle 13 : même schéma que le serveur, avant l'envoi.
    if (!passkeyBackupInputSchema.safeParse(input).success) {
      setStep({ name: 'phrase', generated });
      return;
    }
    const registration = input;
    await publish(generated, 'later', async () => {
      let registered = false;
      try {
        registered = (await registerPasskeyBackupAction(registration)).status === 'ok';
      } catch {
        // Réseau coupé : traité comme un refus (la phrase prend le relais).
      }
      if (!registered) {
        return phrasePageFor('passkey-echec');
      }
      setSyncedPasskey(userId, created.backedUp);
      return created.backedUp ? '/espace' : phrasePageFor('passkey-locale');
    });
  }

  /**
   * Restaure les clés avec la phrase saisie, puis vérifie l'appareil.
   *
   * La phrase ne quitte jamais le navigateur : elle part dans le Worker, avec
   * la sauvegarde chiffrée remise par le serveur.
   *
   * @param formData - Phrase saisie (`phrase`).
   */
  async function restore(formData: FormData): Promise<void> {
    const phrase = formData.get('phrase');
    if (typeof phrase !== 'string' || phrase.trim().length === 0) {
      setRestoreError('Saisissez les 12 mots de votre phrase de récupération.');
      return;
    }
    setRestoreError(null);
    setStep({ name: 'restoring' });
    let backup = deliveredBackup;
    if (backup === null) {
      const delivered = await deliverBackupAction();
      if (delivered.status === 'error') {
        setStep(
          delivered.reason === 'already_verified'
            ? { name: 'working' }
            : { name: 'failed', message: REASON_MESSAGES[delivered.reason] },
        );
        if (delivered.reason === 'already_verified') {
          router.replace('/espace');
          router.refresh();
        }
        return;
      }
      backup = delivered;
      setDeliveredBackup(delivered);
    }
    const envelope = base64UrlToBytes(backup.envelope);
    const salt = hexToBytes(backup.kdfParams.salt);
    if (envelope === null || salt === null) {
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    const response = await runInWorker({
      kind: 'restore',
      userId,
      recoveryPhrase: phrase,
      envelope,
      kdf: {
        opsLimit: backup.kdfParams.opsLimit,
        memLimitBytes: backup.kdfParams.memLimitBytes,
        salt,
      },
    });
    if (response.status === 'invalid_phrase' || response.status === 'wrong_phrase') {
      setRestoreError(
        response.status === 'invalid_phrase'
          ? 'Cette phrase n’est pas valide : elle compte 12 mots de la liste de Lueur. Vérifiez votre saisie.'
          : 'Cette phrase ne correspond pas à vos clés. Vérifiez chaque mot et leur ordre.',
      );
      setStep({ name: 'restore_needed' });
      return;
    }
    if (response.status !== 'restored') {
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    const keys = keysFrom(response);
    try {
      // Coffre d'abord : la vérification qui suit utilise ces clés, et une
      // nouvelle visite les retrouvera sans redemander la phrase.
      await (await openBrowserKeyVault()).save(userId, keys);
    } catch {
      await wipeKeys(keys);
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    await finish(keys);
  }

  /**
   * Retrouve les clés avec une passkey (ADR 0032, PR 3), puis vérifie
   * l'appareil, comme la restauration par phrase.
   *
   * Ordre : sortie PRF de la passkey choisie par l'utilisateur (fenêtre
   * système) ; contrôle que la passkey est bien celle de CE compte
   * (`userHandle`) avant toute remise comptée ; remise de l'enveloppe ;
   * déchiffrement local ; contrôle que les clés obtenues sont celles du jeu
   * actif (relecture 0032, N4) ; coffre ; défi signé. La sortie PRF et les
   * clés en mémoire sont effacées dans tous les cas.
   */
  async function restoreWithPasskey(): Promise<void> {
    setRestoreError(null);
    const crypto = await loadLueurCrypto();
    const read = await readPasskeyPrf({
      challenge: crypto.randomBytes(32),
      prfInput: passkeyPrfInput(),
    });
    if ('error' in read) {
      setRestoreError(
        read.error === 'cancelled'
          ? null
          : read.error === 'unsupported'
            ? 'Cette passkey ne permet pas de retrouver vos clés sur cet appareil. Utilisez votre phrase de récupération.'
            : 'La passkey n’a pas pu être lue. Réessayez, ou utilisez votre phrase de récupération.',
      );
      return;
    }
    try {
      const expectedHandle = hexToBytes(userId.replaceAll('-', ''));
      // Passkey découvrable : `userHandle` est obligatoire ; absent ou d'un
      // autre compte, rien n'est demandé au serveur.
      if (
        read.userHandle === undefined ||
        expectedHandle === null ||
        bytesToHex(read.userHandle) !== bytesToHex(expectedHandle)
      ) {
        setRestoreError(
          'Cette passkey appartient à un autre compte Lueur. Choisissez celle de ce compte.',
        );
        return;
      }
      setStep({ name: 'restoring' });
      let delivered: Awaited<ReturnType<typeof deliverPasskeyBackupAction>>;
      try {
        delivered = await deliverPasskeyBackupAction({ credentialId: read.credentialId });
      } catch {
        // Réseau ou serveur injoignable : message neutre, rien de bloqué.
        setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
        return;
      }
      if (delivered.status === 'error') {
        if (delivered.reason === 'already_verified') {
          router.replace('/espace');
          router.refresh();
          return;
        }
        if (delivered.reason === 'no_backup' || delivered.reason === 'invalid') {
          setRestoreError(
            'Cette passkey n’est pas (ou plus) enregistrée pour retrouver vos clés. Utilisez votre phrase de récupération.',
          );
          setStep({ name: 'restore_needed' });
          return;
        }
        setStep({ name: 'failed', message: REASON_MESSAGES[delivered.reason] });
        return;
      }
      const envelope = base64UrlToBytes(delivered.envelope);
      const signingPublicKey = base64UrlToBytes(delivered.signingPublicKey);
      const encryptionPublicKey = base64UrlToBytes(delivered.encryptionPublicKey);
      if (envelope === null || signingPublicKey === null || encryptionPublicKey === null) {
        setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
        return;
      }
      let keys: UserKeyPairs;
      try {
        keys = crypto.restorePasskeyKeyBackup({
          envelope,
          prfOutput: read.prfOutput,
          userId,
          credentialId: read.credentialId,
        });
      } catch {
        setRestoreError(
          'Cette passkey ne correspond pas à la sauvegarde de vos clés. Utilisez votre phrase de récupération.',
        );
        setStep({ name: 'restore_needed' });
        return;
      }
      // Les clés obtenues doivent être celles du jeu actif du compte : une
      // ancienne enveloppe resservie ne passe pas (relecture 0032, N4).
      // Limite (relecture PR 3, N4, en suivi) : les clés publiques comparées
      // sont celles stockées dans l'enveloppe, pas recalculées depuis les
      // clés privées ; à corriger dans `restorePasskeyKeyBackup`
      // (packages/crypto).
      if (
        bytesToHex(keys.signing.publicKey) !== bytesToHex(signingPublicKey) ||
        bytesToHex(keys.encryption.publicKey) !== bytesToHex(encryptionPublicKey)
      ) {
        await wipeKeys(keys);
        setRestoreError(
          'Cette sauvegarde ne correspond plus aux clés de votre compte. Utilisez votre phrase de récupération.',
        );
        setStep({ name: 'restore_needed' });
        return;
      }
      try {
        await (await openBrowserKeyVault()).save(userId, keys);
      } catch {
        await wipeKeys(keys);
        setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
        return;
      }
      await finish(keys);
    } finally {
      crypto.wipe(read.prfOutput);
    }
  }

  /**
   * « Je n'ai jamais créé de phrase » : alerte le titulaire (clés publiées
   * par quelqu'un d'autre ?), puis propose le lien de reprise.
   */
  async function reportUnrecognized(): Promise<void> {
    setStep({ name: 'working' });
    const result = await reportUnrecognizedKeysAction();
    setStep(
      result.status === 'ok'
        ? { name: 'resume_offer', reason: 'unrecognized' }
        : { name: 'failed', message: REASON_MESSAGES[result.reason] },
    );
  }

  /** Demande l'envoi du lien de reprise à l'adresse du compte. */
  async function requestResumeLink(): Promise<void> {
    setStep({ name: 'working' });
    const result = await requestResumeLinkAction();
    setStep(
      result.status === 'ok'
        ? { name: 'resume_sent' }
        : { name: 'failed', message: REASON_MESSAGES[result.reason] },
    );
  }

  switch (step.name) {
    case 'passkey_offer':
      return (
        <section aria-labelledby={`${idPrefix}-passkey`}>
          <h2 id={`${idPrefix}-passkey`}>Protégez vos clés avec une passkey</h2>
          <p>
            Avec Face ID, votre empreinte ou le code de cet appareil, vous retrouverez vos photos
            sur un nouvel appareil sans rien avoir à noter. La passkey est gardée par votre
            trousseau iCloud ou votre gestionnaire de mots de passe ; ni elle ni vos clés ne sont
            envoyées à Lueur.
          </p>
          <button
            type="button"
            className="button-block"
            onClick={() => {
              void protectWithPasskey(step.generated);
            }}
          >
            Activer la passkey
          </button>
          <button
            type="button"
            className="button-ghost"
            onClick={() => {
              setStep({ name: 'phrase', generated: step.generated });
            }}
          >
            Utiliser une phrase de récupération à la place
          </button>
          {step.message === null ? null : (
            <p className="auth-form__message" role="status">
              {step.message}
            </p>
          )}
        </section>
      );
    case 'checking':
    case 'working':
      return (
        <p role="status" aria-live="polite">
          Patientez…
        </p>
      );
    case 'intro':
      return (
        <section>
          {passkeyOffered ? (
            <p>
              Vos photos seront chiffrées sur vos appareils. Pour les retrouver si vous perdez cet
              appareil, Lueur va vous proposer de protéger vos clés avec une passkey : Face ID,
              votre empreinte ou le code de l’appareil. Personne d’autre que vous ne pourra s’en
              servir, pas même nous.
            </p>
          ) : (
            <p>
              Vos photos seront chiffrées sur vos appareils. Pour les retrouver si vous perdez cet
              appareil, Lueur va vous donner une phrase de récupération de 12 mots. Personne d’autre
              que vous ne la connaîtra, pas même nous : notez-la sur papier et gardez-la en lieu
              sûr.
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              void generate();
            }}
          >
            Créer mes clés
          </button>
        </section>
      );
    case 'generating':
      return (
        <p role="status" aria-live="polite">
          Création de vos clés… Cela peut prendre quelques secondes.
        </p>
      );
    case 'phrase':
      return (
        <section aria-labelledby={`${idPrefix}-phrase`}>
          <h2 id={`${idPrefix}-phrase`}>Votre phrase de récupération</h2>
          <RecoveryPhraseWords words={step.generated.words} />
          <button
            type="button"
            onClick={() => {
              setStep({ name: 'confirm', generated: step.generated });
            }}
          >
            J’ai noté ma phrase
          </button>
        </section>
      );
    case 'confirm':
      return (
        <form
          className="auth-form"
          noValidate
          action={(formData) => {
            void confirmAndPublish(step.generated, formData);
          }}
        >
          <p>Pour vérifier que votre phrase est bien notée, saisissez ces mots.</p>
          <RecoveryWordFields idPrefix={idPrefix} positions={step.generated.checkPositions} />
          <button type="submit">Valider</button>
          <button
            className="button-ghost"
            type="button"
            onClick={() => {
              setStep({ name: 'phrase', generated: step.generated });
            }}
          >
            Revoir ma phrase
          </button>
          <button
            type="button"
            aria-describedby={`${idPrefix}-later`}
            onClick={() => {
              void publish(step.generated, 'later');
            }}
          >
            Plus tard
          </button>
          <p className="auth-form__hint" id={`${idPrefix}-later`}>
            Votre phrase restera sur cet appareil, chiffrée, jusqu’à ce que vous la notiez : un
            rappel s’affichera dans votre espace. Si vous perdez cet appareil avant, vos photos
            seront perdues.
          </p>
          {confirmError === null ? null : (
            <p className="auth-form__message auth-form__message--error" role="alert">
              {confirmError}
            </p>
          )}
        </form>
      );
    case 'restore_needed':
      return (
        <form
          className="auth-form"
          noValidate
          action={(formData) => {
            void restore(formData);
          }}
        >
          <p>
            Votre compte a déjà des clés, mais ce navigateur ne les a pas encore. Retrouvez-les avec
            votre passkey, ou saisissez votre phrase de récupération de 12 mots. Rien de cela n’est
            envoyé à Lueur.
          </p>
          {passkeyOffered ? (
            <button
              type="button"
              className="button-block"
              onClick={() => {
                void restoreWithPasskey();
              }}
            >
              Retrouver mes clés avec ma passkey
            </button>
          ) : null}
          <div className="auth-form__field">
            <label htmlFor={`${idPrefix}-phrase-input`}>Phrase de récupération</label>
            <textarea
              id={`${idPrefix}-phrase-input`}
              name="phrase"
              rows={3}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
          </div>
          <button type="submit" className={passkeyOffered ? 'button-secondary' : undefined}>
            Retrouver mes clés avec ma phrase
          </button>
          <button
            className="button-ghost"
            type="button"
            onClick={() => {
              void reportUnrecognized();
            }}
          >
            Je n’ai jamais créé de phrase
          </button>
          {restoreError === null ? null : (
            <p className="auth-form__message auth-form__message--error" role="alert">
              {restoreError}
            </p>
          )}
        </form>
      );
    case 'restoring':
      return (
        <p role="status" aria-live="polite">
          Ouverture de la sauvegarde de vos clés… Cela peut prendre quelques secondes.
        </p>
      );
    case 'resume_offer':
      return (
        <section>
          <p>
            {step.reason === 'expired'
              ? 'Le délai de mise en place de vos clés (une heure après la confirmation de votre adresse) est dépassé.'
              : 'Des clés ont été créées pour votre compte sans votre phrase : si ce n’est pas vous, changez votre mot de passe sans attendre. Nous vous avons prévenu par email.'}{' '}
            Pour recommencer la création de vos clés, nous envoyons un lien à l’adresse de votre
            compte : il prouve que c’est bien vous. Ce n’est possible que si aucun appareil n’a
            encore été vérifié.
          </p>
          <button
            type="button"
            onClick={() => {
              void requestResumeLink();
            }}
          >
            Recevoir le lien
          </button>
        </section>
      );
    case 'resume_sent':
      return (
        <p role="status">
          Un lien vient d’être envoyé à l’adresse de votre compte. Ouvrez-le dans ce navigateur,
          dans les 10 minutes, pour recommencer la création de vos clés.
        </p>
      );
    case 'failed':
      return (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {step.message}
        </p>
      );
  }
}
