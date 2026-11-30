'use client';

/**
 * Mise en place des clés (étapes 3c-1 et 3c-2, composant client).
 *
 * Nouveau compte, étapes :
 * 1. génération, dans un Web Worker, des clés, de la phrase de récupération
 *    (12 mots) et de la sauvegarde chiffrée (Argon2id) ;
 * 2. affichage de la phrase, puis ressaisie de 3 mots tirés au hasard
 *    (décision de Thibaut du 2026-11-29) : sans phrase notée, la perte de
 *    l'appareil rendrait les photos illisibles pour toujours ;
 * 3. enregistrement des clés privées dans l'emplacement EN ATTENTE du coffre
 *    local (IndexedDB, clé AES-GCM non extractable), publication des clés
 *    publiques et de la sauvegarde chiffrée, puis promotion des clés en
 *    attente en clés actives (relecture 3c-1, N1 : une publication refusée
 *    n'écrase jamais les clés actives de l'appareil) ;
 * 4. signature du défi du serveur : l'appareil devient vérifié.
 *
 * Nouvel appareil d'un compte qui a déjà des clés, mais pas dans le coffre
 * de ce navigateur (3c-2) : saisie de la phrase, remise de la sauvegarde
 * CHIFFRÉE par le serveur (une fois, gardée en mémoire pour les essais
 * suivants : la base limite les remises), déchiffrement dans le Worker,
 * coffre, puis défi signé. Une phrase fausse échoue dans le Worker, sans
 * aucun échange avec le serveur.
 *
 * Délai de mise en place dépassé (3c-2) : proposition d'un lien de reprise,
 * envoyé à l'adresse du compte, qui mène à « /bienvenue/reprise ».
 *
 * Règle 1 : ni la phrase ni une clé privée ne quittent le navigateur ; les
 * actions serveur ne reçoivent que des clés publiques, la sauvegarde chiffrée
 * et une signature. Rien n'est journalisé. Les clés privées en mémoire sont
 * effacées (`wipe`) dès la vérification terminée (N3).
 */
import { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes } from '@lueur/core';
import { loadLueurCrypto, type UserKeyPairs } from '@lueur/crypto';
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
import type { WorkerResponse } from '../key-generation.worker';

/** Propriétés du composant. */
export interface KeySetupProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /** Le compte a déjà un jeu de clés publié sur le serveur. */
  readonly serverHasKeys: boolean;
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
 * Normalise un mot pour la comparaison (casse, accents, espaces).
 *
 * Pourquoi pas `normalizeRecoveryPhrase` de `@lueur/crypto` : elle valide une
 * phrase complète de 12 mots ; ici, on compare un mot isolé à celui affiché.
 * Aucune cryptographie : simple comparaison de texte, sans charger libsodium.
 *
 * @param word - Mot saisi ou affiché.
 * @returns Le mot comparable.
 */
function comparable(word: string): string {
  return word
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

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
 * <KeySetup userId={session.userId} serverHasKeys={status.activeSigningPublicKey !== null} />
 * ```
 */
export function KeySetup({ userId, serverHasKeys }: KeySetupProps): ReactNode {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ name: 'checking' });
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Sauvegarde reçue, gardée pour les essais suivants : chaque remise est
  // comptée (5 par 24 h et par compte) et annoncée par email au titulaire.
  const [deliveredBackup, setDeliveredBackup] = useState<DeliveredBackup | null>(null);
  const idPrefix = useId();

  /**
   * Vérifie l'appareil avec les clés du coffre, puis ouvre l'espace.
   *
   * @param keys - Clés du compte.
   */
  async function finish(keys: UserKeyPairs): Promise<void> {
    setStep({ name: 'working' });
    const result = await verifyThisDevice(keys);
    // Les clés sont dans le coffre : la copie en mémoire n'est plus utile.
    const crypto = await loadLueurCrypto();
    crypto.wipe(keys.signing.privateKey);
    crypto.wipe(keys.encryption.privateKey);
    if (result.ok) {
      // `replace` : la page des clés ne reste pas dans l'historique ;
      // `refresh` : la garde serveur de l'espace relit l'appareil vérifié.
      router.replace('/espace');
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
    setStep({
      name: 'phrase',
      generated: {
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
      },
    });
  }

  /**
   * Vérifie les mots ressaisis, enregistre les clés, publie, vérifie l'appareil.
   *
   * @param generated - Clés et phrase générées.
   * @param formData - Mots saisis (`word-<position>`).
   */
  async function confirmAndPublish(generated: Generated, formData: FormData): Promise<void> {
    const allMatch = generated.checkPositions.every((position) => {
      const typed = formData.get(`word-${String(position)}`);
      return (
        typeof typed === 'string' &&
        comparable(typed) === comparable(generated.words[position] ?? '')
      );
    });
    if (!allMatch) {
      setConfirmError('Un mot ne correspond pas. Vérifiez votre phrase notée et réessayez.');
      return;
    }
    setConfirmError(null);
    setStep({ name: 'working' });
    try {
      const vault = await openBrowserKeyVault();
      // Coffre d'abord, dans l'emplacement en attente : si la publication
      // échoue, les clés actives éventuelles restent intactes.
      await vault.savePending(userId, generated.keys);
      const published = await publishKeysAction(generated.publication);
      if (published.status === 'error') {
        await vault.discardPending(userId);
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
    } catch {
      await wipeKeys(generated.keys);
      setStep({ name: 'failed', message: REASON_MESSAGES.unavailable });
      return;
    }
    await finish(generated.keys);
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
          <p>
            Vos photos seront chiffrées sur vos appareils. Pour les retrouver si vous perdez cet
            appareil, Lueur va vous donner une phrase de récupération de 12 mots. Personne d’autre
            que vous ne la connaîtra, pas même nous : notez-la sur papier et gardez-la en lieu sûr.
          </p>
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
          <p>
            Notez ces 12 mots, dans l’ordre, sur papier. Ne la prenez pas en photo et ne la copiez
            pas dans un service en ligne.
          </p>
          <ol className="recovery-phrase">
            {step.generated.words.map((word, index) => (
              <li key={`${String(index)}-${word}`}>{word}</li>
            ))}
          </ol>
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
          {step.generated.checkPositions.map((position) => (
            <div className="auth-form__field" key={position}>
              <label htmlFor={`${idPrefix}-word-${String(position)}`}>Mot n° {position + 1}</label>
              <input
                id={`${idPrefix}-word-${String(position)}`}
                name={`word-${String(position)}`}
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
            </div>
          ))}
          <button type="submit">Valider</button>
          <button
            type="button"
            onClick={() => {
              setStep({ name: 'phrase', generated: step.generated });
            }}
          >
            Revoir ma phrase
          </button>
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
            Votre compte a déjà des clés, mais ce navigateur ne les a pas encore. Saisissez votre
            phrase de récupération de 12 mots pour les y retrouver. Elle reste sur cet appareil :
            elle n’est jamais envoyée à Lueur.
          </p>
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
          <button type="submit">Retrouver mes clés</button>
          <button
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
