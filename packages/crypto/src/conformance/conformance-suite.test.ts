/**
 * Exécute la suite de conformité dans l'environnement du test (Node, ou
 * Chromium avec `pnpm test:browser`) et vérifie sa capacité à détecter un écart.
 */
import { describe, expect, it } from 'vitest';

import { loadTestBackend } from '../test-support';
import { runConformanceSuite, runConformanceSuiteWith } from './conformance-suite';

describe('suite de conformité', () => {
  it('réussit entièrement sur cette plateforme', async () => {
    // Act
    const report = await runConformanceSuite();

    // Assert : le détail des échecs apparaît dans le message de Vitest.
    expect(report.checks.filter((result) => !result.passed)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(12);
  });

  it('sans crypto_kx (mobile), vérifie le refus explicite du transfert (ADR 0047)', async () => {
    const sodium = await loadTestBackend();
    const report = runConformanceSuiteWith({ ...sodium, keyExchangeAvailable: false });
    expect(report.checks.filter((result) => !result.passed)).toEqual([]);
  });

  it('détecte une implémentation qui diverge', async () => {
    // Arrange : implémentation dont BLAKE2b renvoie des octets faux.
    const sodium = await loadTestBackend();
    const broken = { ...sodium, genericHash: (length: number) => new Uint8Array(length) };

    // Act
    const report = runConformanceSuiteWith(broken);

    // Assert
    expect(report.passed).toBe(false);
    expect(report.checks.find((result) => result.name.startsWith('BLAKE2b'))).toMatchObject({
      passed: false,
      detail: 'empreinte RFC 7693 différente',
    });
  });

  it('rapporte le code d’une erreur cryptographique sans aucune donnée', async () => {
    const sodium = await loadTestBackend();
    const failingDecrypt = {
      ...sodium,
      aeadDecrypt: () => {
        throw new Error('détail interne qui ne doit pas sortir');
      },
    };
    const report = runConformanceSuiteWith(failingDecrypt);
    const photoCheck = report.checks.find(
      (result) => result.name === 'Ouverture d’une photo et d’une miniature scellées sur le web',
    );
    expect(photoCheck).toEqual({
      name: photoCheck?.name,
      passed: false,
      detail: 'CryptoError DECRYPTION_FAILED',
    });
  });

  it('rapporte une erreur inattendue par son seul nom', async () => {
    const sodium = await loadTestBackend();
    const throwing = {
      ...sodium,
      signSeedKeyPair: (seed: Uint8Array) => {
        if (seed[0] === 0x9d) {
          throw new TypeError('valeur interne');
        }
        return sodium.signSeedKeyPair(seed);
      },
    };
    const report = runConformanceSuiteWith(throwing);
    expect(report.checks[0]).toMatchObject({ passed: false, detail: 'TypeError' });
  });

  it('signale une opération qui aurait dû échouer', async () => {
    // Arrange : implémentation qui accepte toute signature. Le fichier altéré
    // reste refusé par son empreinte ; c'est la signature altérée qui passe.
    const sodium = await loadTestBackend();
    const permissive = { ...sodium, verifyDetached: () => true };

    // Act
    const report = runConformanceSuiteWith(permissive);

    // Assert
    expect(
      report.checks.find((result) => result.name === 'Refus d’un item altéré ou rejoué'),
    ).toMatchObject({
      passed: false,
      detail: 'INVALID_SIGNATURE attendu, aucune erreur levée',
    });
  });

  it('signale un code d’erreur inattendu', async () => {
    const sodium = await loadTestBackend();
    // Toute vérification de signature lève une erreur non cryptographique.
    const odd = {
      ...sodium,
      verifyDetached: () => {
        throw new RangeError('inattendu');
      },
    };
    const report = runConformanceSuiteWith(odd);
    expect(
      report.checks.find((result) => result.name === 'Refus d’un item altéré ou rejoué'),
    ).toMatchObject({
      passed: false,
      detail: 'INVALID_SIGNATURE attendu',
    });
  });

  it('rapporte une valeur levée qui n’est pas une erreur', async () => {
    const sodium = await loadTestBackend();
    const weird = {
      ...sodium,
      genericHash: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- cas testé volontairement
        throw 'chaîne';
      },
    };
    const report = runConformanceSuiteWith(weird);
    expect(report.checks.find((result) => result.name.startsWith('BLAKE2b'))).toMatchObject({
      passed: false,
      detail: 'erreur inconnue',
    });
  });
});
