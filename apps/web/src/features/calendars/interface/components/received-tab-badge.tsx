'use client';

/**
 * Pastille de l'onglet « Reçus » et actualisation en arrière-plan
 * (ADR 0038, D3).
 *
 * - Affiche une pastille sans chiffre dès qu'une case reçue est à voir ; le
 *   nom accessible de l'onglet devient « Reçus (photos à voir) ».
 * - Tant que l'app est VISIBLE seulement : redemande l'état au serveur toutes
 *   les 60 secondes, au retour dans l'app (`visibilitychange`), juste après la
 *   prochaine ouverture connue (indice du serveur, en secondes relatives) et
 *   peu après qu'une case vient d'être vue (événement
 *   `RECEIVED_CHANGED_EVENT`).
 * - Recharge la page (`router.refresh`) seulement si l'état a changé : les
 *   cases, puces et listes se mettent alors à jour sans geste de l'utilisateur.
 * - Retire la pastille de l'icône de l'app installée (ADR 0030) quand il ne
 *   reste rien à voir.
 *
 * Pourquoi l'heure de l'appareil n'intervient pas : le serveur décide seul
 * qu'une case est ouverte (règle 3) ; l'appareil ne choisit que QUAND
 * redemander, à partir d'un délai relatif donné par le serveur.
 *
 * Pourquoi aucune vérification app cachée : inutile (personne ne regarde) et
 * coûteux (batterie, requêtes) ; le retour dans l'app déclenche une
 * vérification immédiate.
 */
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { readReceivedStatusAction } from '../received-status-actions';
import {
  nextCheckDelayMs,
  RECEIVED_CHANGED_EVENT,
  shouldRefresh,
  STATUS_MIN_GAP_MS,
  type ReceivedStatusSnapshot,
} from '../received-status-snapshot';

/** Délai entre l'événement « case vue » et la vérification (regroupe une rafale). */
const CHANGED_EVENT_DELAY_MS = 1_500;

/** Propriétés de la pastille. */
export interface ReceivedTabBadgeProps {
  /** État lu par le serveur au rendu de la page, ou `null` s'il n'a pas pu l'être. */
  readonly initial: ReceivedStatusSnapshot | null;
}

/**
 * Retire la pastille de l'icône de l'app installée, là où l'API existe.
 * Échec ignoré : la pastille est facultative.
 */
function clearInstalledAppBadge(): void {
  if (typeof navigator !== 'undefined' && 'clearAppBadge' in navigator) {
    navigator.clearAppBadge().catch(() => {
      // Pastille facultative.
    });
  }
}

/**
 * Pastille de l'onglet « Reçus », avec la vérification en arrière-plan.
 *
 * @param props - État initial lu par le serveur.
 * @returns La pastille et son texte accessible, ou rien s'il n'y a rien à voir.
 */
export function ReceivedTabBadge({ initial }: ReceivedTabBadgeProps): ReactNode {
  const router = useRouter();
  const [snapshot, setSnapshot] = useState<ReceivedStatusSnapshot | null>(initial);
  // Dernière signature connue : celle du dernier rendu serveur, puis de la
  // dernière vérification. Une référence (et non un état) : la comparer ne
  // doit pas provoquer de rendu.
  const knownSignature = useRef<string | null>(initial?.signature ?? null);
  const inFlight = useRef(false);
  const lastCheckAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // État initial du PREMIER rendu, pour la première programmation seulement :
  // un nouveau rendu serveur ne doit pas réarmer la minuterie (la
  // vérification suivante est déjà programmée).
  const firstInitial = useRef(initial);

  // Nouveau rendu serveur (navigation, `router.refresh`) : l'état de la page
  // affichée devient la référence. Comparaison des signatures, pas des objets :
  // chaque rendu serveur en crée un nouveau.
  const [previousInitial, setPreviousInitial] = useState(initial);
  if (initial?.signature !== previousInitial?.signature) {
    setPreviousInitial(initial);
    if (initial !== null) {
      setSnapshot(initial);
    }
  }
  useEffect(() => {
    if (initial !== null) {
      knownSignature.current = initial.signature;
    }
  }, [initial]);

  const check = useCallback(async (): Promise<number | null> => {
    if (inFlight.current) {
      return null;
    }
    inFlight.current = true;
    lastCheckAt.current = Date.now();
    try {
      const result = await readReceivedStatusAction();
      if (result.status !== 'ok') {
        // Refus fermé : on garde l'état connu, on réessaiera plus tard.
        return null;
      }
      const next = result.snapshot;
      setSnapshot(next);
      const refresh = shouldRefresh(knownSignature.current, next.signature);
      knownSignature.current = next.signature;
      if (refresh) {
        router.refresh();
      }
      return next.nextRevealInSeconds;
    } catch {
      // Réseau coupé, déploiement en cours… : sans conséquence.
      return null;
    } finally {
      inFlight.current = false;
    }
  }, [router]);

  useEffect(() => {
    let disposed = false;

    /** Annule la vérification programmée. */
    const cancel = (): void => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };

    /**
     * Programme la vérification suivante (app visible seulement).
     *
     * @param delayMs - Délai avant la vérification.
     */
    const schedule = (delayMs: number): void => {
      cancel();
      if (disposed || document.visibilityState !== 'visible') {
        return;
      }
      timer.current = setTimeout(() => {
        void run();
      }, delayMs);
    };

    /** Vérifie, puis programme la suivante d'après l'indice du serveur. */
    const run = async (): Promise<void> => {
      const nextReveal = await check();
      schedule(nextCheckDelayMs(nextReveal));
    };

    /**
     * Vérifie bientôt, sauf si une vérification vient d'avoir lieu.
     *
     * @param delayMs - Délai avant la vérification.
     */
    const checkSoon = (delayMs: number): void => {
      const sinceLast = Date.now() - lastCheckAt.current;
      schedule(Math.max(delayMs, STATUS_MIN_GAP_MS - sinceLast));
    };

    /** Retour dans l'app : vérification immédiate ; app cachée : plus rien. */
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        checkSoon(0);
      } else {
        cancel();
      }
    };

    /** Une case vient d'être vue dans cet onglet. */
    const onReceivedChanged = (): void => {
      checkSoon(CHANGED_EVENT_DELAY_MS);
    };

    // Premier passage : sans état initial (base indisponible au rendu), on
    // vérifie tout de suite ; sinon, à l'échéance donnée par le serveur.
    const first = firstInitial.current;
    schedule(first === null ? 0 : nextCheckDelayMs(first.nextRevealInSeconds));
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener(RECEIVED_CHANGED_EVENT, onReceivedChanged);
    return () => {
      disposed = true;
      cancel();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener(RECEIVED_CHANGED_EVENT, onReceivedChanged);
    };
  }, [check]);

  const hasUnseen = snapshot?.hasUnseen === true;
  useEffect(() => {
    if (snapshot !== null && !snapshot.hasUnseen) {
      clearInstalledAppBadge();
    }
  }, [snapshot]);

  if (!hasUnseen) {
    return null;
  }
  return (
    <>
      <span className="new-badge tab-badge" aria-hidden="true" />
      <span className="sr-only"> (photos à voir)</span>
    </>
  );
}
