/**
 * Route `lueur://conformance` : écran de conformité cryptographique, en
 * développement uniquement.
 *
 * Pourquoi un `require` sous `if (__DEV__)` : en production, Metro remplace
 * `__DEV__` par `false` et supprime la branche morte avant de collecter les
 * dépendances. L'écran, la suite de conformité et ses vecteurs ne sont donc
 * pas embarqués, et la route ne fait que rediriger vers l'accueil : une autre
 * app ne peut pas déclencher les dérivations Argon2id coûteuses de la suite
 * (relecture de sécurité, N5).
 */
import { Redirect } from 'expo-router';
import type { ReactNode } from 'react';

import type * as ConformanceModule from '../src/dev/conformance-screen';

/**
 * Route de l'écran de conformité.
 *
 * Pourquoi `import type` en tête et `require` dans le corps : l'import de
 * type disparaît à la compilation (aucune dépendance ajoutée au bundle) tout
 * en typant le module chargé dynamiquement.
 *
 * @returns L'écran de conformité en développement, sinon une redirection vers
 *   l'accueil.
 */
export default function ConformanceRoute(): ReactNode {
  if (!__DEV__) {
    return <Redirect href="/" />;
  }
  // Chargement conditionnel, retiré du bundle de production (voir l'en-tête).
  const conformanceModule =
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- voir le commentaire ci-dessus.
    require('../src/dev/conformance-screen') as typeof ConformanceModule;
  const { ConformanceScreen } = conformanceModule;
  return <ConformanceScreen />;
}
