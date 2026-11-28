/**
 * Écran de conformité cryptographique (builds de développement uniquement).
 *
 * Chargé uniquement par la route `app/conformance.tsx` quand `__DEV__` est
 * vrai : ce module, la suite de conformité et ses vecteurs ne sont donc pas
 * inclus dans le bundle de production (relecture de sécurité, N5).
 *
 * Rôle (plan de développement, étape 2) : exécuter sur le téléphone la même
 * suite de conformité que dans Node et Chromium, avec libsodium natif
 * (`react-native-libsodium`), et afficher le résultat. Le flow Maestro
 * `.maestro/crypto-conformance.yaml` vérifie l'affichage de « CONFORMITÉ OK ».
 *
 * Pourquoi seulement en développement : cet écran ne sert qu'à la preuve de
 * compatibilité, et exécute trois dérivations Argon2id coûteuses (64 Mio
 * chacune : vecteur Argon2id, restauration d'une sauvegarde, refus d'une
 * phrase fausse). Il n'affiche
 * aucune donnée sensible : uniquement des noms de vérifications et des codes
 * d'erreur, calculés sur des vecteurs de test publics.
 */
import { runConformanceSuite, type ConformanceReport } from '@lueur/crypto/conformance';
import { useEffect, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';

/** État de l'exécution de la suite. */
type SuiteState =
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly report: ConformanceReport; readonly durationMs: number }
  | { readonly status: 'crashed'; readonly errorName: string };

/**
 * Écran qui lance la suite de conformité au montage et affiche son rapport.
 *
 * Le texte d'identifiant `conformance-status` vaut « EN COURS… », puis
 * « CONFORMITÉ OK n/n » ou « CONFORMITÉ ÉCHEC … » : c'est ce que lit le flow
 * Maestro. Si l'écran est quitté avant la fin, le résultat est ignoré
 * (`cancelled`), pour ne pas mettre à jour un composant démonté.
 *
 * @returns L'écran de conformité.
 */
export function ConformanceScreen(): ReactNode {
  const [state, setState] = useState<SuiteState>({ status: 'running' });

  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    runConformanceSuite()
      .then((report) => {
        if (!cancelled) {
          setState({ status: 'done', report, durationMs: Date.now() - startedAt });
        }
      })
      .catch((error: unknown) => {
        // Seul le nom de l'erreur est affiché, jamais son contenu (règle 5).
        if (!cancelled) {
          setState({
            status: 'crashed',
            errorName: error instanceof Error ? error.name : 'erreur',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>
        Conformité cryptographique
      </Text>
      {state.status === 'running' && <Text testID="conformance-status">EN COURS…</Text>}
      {state.status === 'crashed' && (
        <Text testID="conformance-status" style={styles.failure}>
          CONFORMITÉ ÉCHEC ({state.errorName})
        </Text>
      )}
      {state.status === 'done' && (
        <>
          <Text
            testID="conformance-status"
            style={state.report.passed ? styles.success : styles.failure}
          >
            {state.report.passed ? 'CONFORMITÉ OK' : 'CONFORMITÉ ÉCHEC'}{' '}
            {String(state.report.checks.filter((check) => check.passed).length)}/
            {String(state.report.checks.length)}
          </Text>
          <Text>
            {state.report.backendName} · {String(state.durationMs)} ms
          </Text>
          {state.report.checks.map((check) => (
            <Text key={check.name} style={check.passed ? undefined : styles.failure}>
              {check.passed ? '✓' : '✗'} {check.name}
              {check.detail === undefined ? '' : ` — ${check.detail}`}
            </Text>
          ))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 8 },
  title: { fontSize: 24, fontWeight: '600' },
  success: { fontSize: 20, fontWeight: '700', color: '#2F5D50' },
  failure: { fontSize: 20, fontWeight: '700', color: '#9E2A2B' },
});
