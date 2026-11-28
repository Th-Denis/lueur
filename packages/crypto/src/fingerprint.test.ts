/**
 * Tests des empreintes de sécurité (fingerprint.ts).
 */
import { describe, expect, it } from 'vitest';

import { toHex } from './bytes';
import { computeKeyFingerprint, computeSafetyNumber, type UserIdentity } from './fingerprint';
import { loadTestBackend } from './test-support';

/**
 * Identité déterministe : compte fictif et clés dérivées d'une graine.
 *
 * @param fill - Octet de remplissage de la graine, repris dans l'identifiant.
 * @returns L'identité publique d'un utilisateur fictif.
 */
async function identityFromSeed(fill: number): Promise<UserIdentity> {
  const sodium = await loadTestBackend();
  const seed = new Uint8Array(32).fill(fill);
  return {
    userId: `0190f8f6-0000-7000-8000-0000000000${fill.toString(16).padStart(2, '0')}`,
    publicKeys: {
      encryptionPublicKey: sodium.boxSeedKeyPair(seed).publicKey,
      signingPublicKey: sodium.signSeedKeyPair(seed).publicKey,
    },
  };
}

/**
 * Code affiché d'une identité, en une seule chaîne.
 *
 * @param identity - Identité publique.
 * @returns Les six groupes séparés par des espaces.
 */
async function codeOf(identity: UserIdentity): Promise<string> {
  return computeKeyFingerprint(await loadTestBackend(), identity).groups.join(' ');
}

describe('computeKeyFingerprint', () => {
  it('donne six groupes de cinq chiffres, stables (format v1 figé)', async () => {
    const sodium = await loadTestBackend();
    const fingerprint = computeKeyFingerprint(sodium, await identityFromSeed(1));
    expect(fingerprint.groups).toHaveLength(6);
    for (const group of fingerprint.groups) {
      expect(group).toMatch(/^\d{5}$/);
    }
    expect(fingerprint.bytes).toHaveLength(32);
    expect({
      hex: toHex(fingerprint.bytes),
      groups: fingerprint.groups,
    }).toMatchInlineSnapshot(`
      {
        "groups": [
          "38484",
          "95877",
          "58740",
          "32382",
          "07896",
          "52010",
        ],
        "hex": "626662af742c6a9c66e51189cb7e3429ce81313e6b1d950c182743502b6ab8d3",
      }
    `);
  });

  it('change dès qu’une seule des deux clés change', async () => {
    const alice = await identityFromSeed(1);
    const other = await identityFromSeed(2);
    const reference = await codeOf(alice);
    expect(
      await codeOf({
        ...alice,
        publicKeys: {
          ...alice.publicKeys,
          encryptionPublicKey: other.publicKeys.encryptionPublicKey,
        },
      }),
    ).not.toBe(reference);
    expect(
      await codeOf({
        ...alice,
        publicKeys: { ...alice.publicKeys, signingPublicKey: other.publicKeys.signingPublicKey },
      }),
    ).not.toBe(reference);
  });

  it('diffère pour les mêmes clés publiques sous deux comptes (partage de clé inconnue)', async () => {
    // Arrange : Mallory republie à l'identique les clés publiques d'Alice.
    const alice = await identityFromSeed(1);
    const mallory: UserIdentity = { ...alice, userId: '0190f8f6-0000-7000-8000-0000000000ee' };

    // Act + Assert : les deux comptes n'affichent pas le même code.
    expect(await codeOf(mallory)).not.toBe(await codeOf(alice));
  });

  it('donne un code différent à chaque utilisateur sur un échantillon de clés aléatoires', async () => {
    // Arrange : 300 utilisateurs fictifs aux clés aléatoires.
    const sodium = await loadTestBackend();
    const users = Array.from({ length: 300 }, (_, index): UserIdentity => ({
      userId: `0190f8f6-0000-7000-8000-${index.toString(16).padStart(12, '0')}`,
      publicKeys: {
        encryptionPublicKey: sodium.boxKeyPair().publicKey,
        signingPublicKey: sodium.signKeyPair().publicKey,
      },
    }));

    // Act
    const codes = users.map((user) => computeKeyFingerprint(sodium, user).groups.join(' '));

    // Assert : aucune collision, ni sur le code complet ni sur un groupe
    // isolé à une même position (un défaut d'extraction des chiffres, par
    // exemple un groupe constant, serait visible ici).
    expect(new Set(codes).size).toBe(users.length);
    for (let group = 0; group < 6; group += 1) {
      const values = new Set(codes.map((code) => code.split(' ')[group]));
      expect(values.size).toBeGreaterThan(290);
    }
  });

  it('refuse des clés mal formées', async () => {
    const sodium = await loadTestBackend();
    const alice = await identityFromSeed(1);
    expect(() =>
      computeKeyFingerprint(sodium, {
        ...alice,
        publicKeys: { ...alice.publicKeys, encryptionPublicKey: new Uint8Array(31) },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it.each(['alice', '0190F8F6-0000-7000-8000-0000000000AA', ''])(
    'refuse un identifiant de compte non canonique (%j)',
    async (userId) => {
      // Une même personne ne doit pas avoir deux codes selon l'écriture de
      // son identifiant.
      const sodium = await loadTestBackend();
      const alice = await identityFromSeed(1);
      expect(() => computeKeyFingerprint(sodium, { ...alice, userId })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    },
  );
});

describe('computeSafetyNumber', () => {
  it('est identique sur les deux appareils', async () => {
    const sodium = await loadTestBackend();
    const alice = await identityFromSeed(1);
    const bob = await identityFromSeed(2);
    const seenByAlice = computeSafetyNumber(sodium, alice, bob);
    expect(seenByAlice).toHaveLength(12);
    expect(computeSafetyNumber(sodium, bob, alice)).toEqual(seenByAlice);
  });

  it('change si le serveur substitue la clé du contact', async () => {
    const sodium = await loadTestBackend();
    const alice = await identityFromSeed(1);
    const bob = await identityFromSeed(2);
    const substituted: UserIdentity = {
      ...bob,
      publicKeys: (await identityFromSeed(3)).publicKeys,
    };
    expect(computeSafetyNumber(sodium, alice, bob)).not.toEqual(
      computeSafetyNumber(sodium, alice, substituted),
    );
  });
});
