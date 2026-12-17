/**
 * Affichage de la phrase de récupération et champs de ressaisie (ADR 0011,
 * ADR 0027).
 *
 * Partagés par la création des clés (« /bienvenue/cles », choix « noter les
 * 12 mots à la main » de l'ADR 0046) et par la page de la phrase gardée
 * « plus tard » (« /espace/phrase », comptes créés avant l'ADR 0046) : même
 * explication (D1 de
 * l'ADR 0027), même liste, mêmes champs, donc les mêmes repères pour
 * l'utilisateur et pour les tests e2e (`.recovery-phrase li`,
 * « Mot n° … »).
 *
 * Composants de présentation seulement : la phrase reste dans la mémoire de
 * la page, elle n'est ni envoyée au serveur ni copiée ailleurs (règle 1).
 */
import type { ReactNode } from 'react';

/** Propriétés de `RecoveryPhraseWords`. */
export interface RecoveryPhraseWordsProps {
  /** Les 12 mots, dans l'ordre. */
  readonly words: readonly string[];
}

/**
 * Explication de la phrase (ADR 0027, D1), puis les 12 mots à noter.
 *
 * Pourquoi l'explication avant les mots : savoir à quoi sert la phrase aide à
 * décider de la noter tout de suite, et dit clairement que Lueur ne peut pas
 * la retrouver.
 *
 * @param props - Voir `RecoveryPhraseWordsProps`.
 * @returns L'explication et la liste numérotée des mots.
 * @example
 * ```tsx
 * <RecoveryPhraseWords words={words} />
 * ```
 */
export function RecoveryPhraseWords({ words }: RecoveryPhraseWordsProps): ReactNode {
  return (
    <>
      <p>
        Ces 12 mots servent à retrouver vos clés, donc vos photos, sur un nouvel appareil (téléphone
        changé, navigateur effacé). Lueur ne peut pas les retrouver pour vous.
      </p>
      <p>
        Notez-les, dans l’ordre, sur papier. Ne les prenez pas en photo et ne les copiez pas dans un
        service en ligne.
      </p>
      <ol className="recovery-phrase">
        {words.map((word, index) => (
          <li key={`${String(index)}-${word}`}>{word}</li>
        ))}
      </ol>
    </>
  );
}

/** Propriétés de `RecoveryWordFields`. */
export interface RecoveryWordFieldsProps {
  /** Préfixe d'identifiants (`useId`), pour relier libellés et champs. */
  readonly idPrefix: string;
  /** Positions demandées (index à partir de 0). */
  readonly positions: readonly number[];
}

/**
 * Champs de ressaisie des mots demandés, nommés `word-<position>`.
 *
 * Pourquoi `autoComplete="off"` et sans correcteur : un mot de la phrase ne
 * doit pas être retenu par le navigateur ni envoyé à un correcteur en ligne.
 *
 * @param props - Voir `RecoveryWordFieldsProps`.
 * @returns Un champ par position demandée.
 * @example
 * ```tsx
 * <RecoveryWordFields idPrefix={idPrefix} positions={[1, 6, 10]} />
 * ```
 */
export function RecoveryWordFields({ idPrefix, positions }: RecoveryWordFieldsProps): ReactNode {
  return positions.map((position) => (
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
  ));
}
