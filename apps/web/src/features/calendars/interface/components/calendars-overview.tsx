'use client';

/**
 * Liste des calendriers du compte et formulaire de création (étape 5c-1,
 * ADR 0016, composant client).
 *
 * - Liste : chaque titre est ouvert dans le navigateur avec la clé du coffre
 *   local, après vérification de la signature et de la révision. Une copie
 *   refusée s'affiche « Titre illisible », sans détail. Chaque calendrier est
 *   une ligne cliquable menant à sa page (ADR 0028).
 * - Création (repliée derrière « + Nouveau calendrier ») : le titre est validé (`calendarTitleSchema`), l'identifiant
 *   UUID v7 tiré ici, puis le titre est scellé et signé pour le seul
 *   propriétaire (révision 1). L'action serveur ne reçoit que la copie
 *   scellée (règle 1).
 *
 * La validation Zod faite ici protège le format du titre, que le serveur ne
 * peut pas voir ; le serveur revalide la forme des copies (règle 13).
 */
import { calendarTitleSchema, generateUuidV7 } from '@lueur/core';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState, type ReactNode } from 'react';

import { openOwnerTitle, sealTitleCopies, type OwnerTitleCopy } from '../title-copies';
import { createCalendarAction } from '../actions';
import { calendarErrorMessage, GENERIC_ERROR, KEYS_UNAVAILABLE } from './messages';
import { OwnerKeysUnavailableError, sharedTitleRevisionMemory, withOwnerKeys } from './owner-keys';
import { CalendarTitleText } from './calendar-title-text';
import { CalendarIcon, ChevronRightIcon, PlusIcon } from '../../../../ui/icons';

/** Propriétés du composant. */
export interface CalendarsOverviewProps {
  /** Compte de la session (pas un secret). */
  readonly ownerId: string;
  /** Calendriers du compte, du plus récent au plus ancien. */
  readonly calendars: readonly OwnerTitleCopy[];
}

/** État de l'ouverture des titres. */
type TitlesView =
  | { readonly state: 'loading' }
  | { readonly state: 'unavailable' }
  | { readonly state: 'ready'; readonly titles: ReadonlyMap<string, string | null> };

/**
 * Ouvre les titres des calendriers dans le navigateur.
 *
 * @param ownerId - Compte de la session.
 * @param calendars - Copies transmises par le serveur.
 * @returns L'état de l'ouverture.
 */
function useOwnerTitles(ownerId: string, calendars: readonly OwnerTitleCopy[]): TitlesView {
  const [view, setView] = useState<TitlesView>({ state: 'loading' });
  useEffect(() => {
    // Ignore un résultat arrivé après le démontage ou une nouvelle liste.
    const run = { cancelled: false };
    void (async () => {
      try {
        const memory = sharedTitleRevisionMemory();
        const titles = await withOwnerKeys(ownerId, (crypto, keys) => {
          const opened = new Map<string, string | null>();
          for (const calendar of calendars) {
            const title = openOwnerTitle(
              crypto,
              calendar,
              ownerId,
              keys,
              memory.get(ownerId, calendar.id),
            );
            if (title !== null) {
              // Seule une copie ouverte (signature vérifiée) fait monter le
              // plancher : une copie forgée ne peut pas bloquer les suivantes.
              memory.remember(ownerId, calendar.id, calendar.titleRevision);
            }
            opened.set(calendar.id, title);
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
  }, [ownerId, calendars]);
  return view;
}

/**
 * Liste des calendriers et création.
 *
 * @param props - Propriétés.
 * @returns Le contenu.
 * @example
 * ```tsx
 * <CalendarsOverview ownerId={session.userId} calendars={calendars} />
 * ```
 */
export function CalendarsOverview({ ownerId, calendars }: CalendarsOverviewProps): ReactNode {
  const view = useOwnerTitles(ownerId, calendars);
  return (
    <>
      {/* Création repliée derrière un « + » (ADR 0028, D4) : fermée, elle ne
          prend qu'une ligne au-dessus de la liste, qui reste le contenu
          principal ; ouverte d'office tant qu'il n'y a aucun calendrier. */}
      <details className="disclosure" open={calendars.length === 0}>
        <summary>
          <PlusIcon />
          Nouveau calendrier
        </summary>
        <CalendarCreationForm ownerId={ownerId} />
      </details>
      <h2 className="sr-only">Mes calendriers</h2>
      {view.state === 'unavailable' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {KEYS_UNAVAILABLE}
        </p>
      ) : null}
      {calendars.length === 0 ? (
        <p>Vous n’avez encore aucun calendrier.</p>
      ) : (
        <ul className="calendar-list row-list" aria-busy={view.state === 'loading'}>
          {calendars.map((calendar) => (
            <li key={calendar.id} className="calendar-list__item">
              <Link href={`/calendriers/${calendar.id}`} className="row-link">
                <CalendarIcon />
                <span>
                  {view.state === 'ready' ? (
                    <CalendarTitleText title={view.titles.get(calendar.id) ?? null} />
                  ) : (
                    'Calendrier'
                  )}
                </span>
                <ChevronRightIcon />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Propriétés du formulaire de création. */
interface CalendarCreationFormProps {
  readonly ownerId: string;
}

/**
 * Formulaire de création d'un calendrier.
 *
 * Pourquoi `maxLength={160}` et non 80 : `maxLength` compte des unités UTF-16
 * (un émoji en vaut deux ou plus). C'est une simple garde de saisie ; la
 * limite réelle (80 caractères, 254 octets) est appliquée par
 * `calendarTitleSchema` avant le scellement.
 *
 * @param props - Propriétés.
 * @returns Le formulaire.
 */
function CalendarCreationForm({ ownerId }: CalendarCreationFormProps): ReactNode {
  const router = useRouter();
  const titleId = useId();
  const hintId = useId();
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (): Promise<void> => {
    setError(null);
    const parsed = calendarTitleSchema.safeParse(title);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? GENERIC_ERROR);
      return;
    }
    setPending(true);
    try {
      const { calendarId, copies } = await withOwnerKeys(ownerId, (lueurCrypto, keys) => {
        // Aléa de libsodium (règle 2) ; l'identifiant est signé avec le titre.
        const id = generateUuidV7((bytes) => {
          bytes.set(lueurCrypto.randomBytes(bytes.length));
        });
        return {
          calendarId: id,
          copies: sealTitleCopies(lueurCrypto, {
            calendarId: id,
            ownerId,
            titleRevision: 1,
            title: parsed.data,
            ownerKeys: keys,
            recipients: [],
          }),
        };
      });
      const result = await createCalendarAction({ calendarId, ...copies.owner });
      if (result.status === 'ok') {
        sharedTitleRevisionMemory().remember(ownerId, calendarId, 1);
        router.push(`/calendriers/${calendarId}`);
        return;
      }
      setError(calendarErrorMessage(result.reason));
    } catch (caught) {
      setError(caught instanceof OwnerKeysUnavailableError ? KEYS_UNAVAILABLE : GENERIC_ERROR);
    }
    setPending(false);
  };

  return (
    <form
      className="auth-form"
      aria-label="Nouveau calendrier"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="auth-form__field">
        <label htmlFor={titleId}>Titre du nouveau calendrier</label>
        <input
          id={titleId}
          name="title"
          type="text"
          autoComplete="off"
          maxLength={160}
          required
          aria-describedby={hintId}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
        <p id={hintId} className="auth-form__hint">
          80 caractères au plus. Le titre est chiffré : seuls vous et vos destinataires pourrez le
          lire.
        </p>
      </div>
      {error === null ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" disabled={pending}>
        {pending ? 'Création…' : 'Créer le calendrier'}
      </button>
    </form>
  );
}
