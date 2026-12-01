/**
 * Tests de la phrase de récupération et de la sauvegarde des clés (recovery.ts).
 */
import { wordlist as FRENCH_BIP39_WORDLIST } from '@scure/bip39/wordlists/french.js';
import { describe, expect, it } from 'vitest';

import { toHex, utf8 } from './bytes';
import {
  ARGON2ID_MAX_MEM_LIMIT_BYTES,
  ARGON2ID_MAX_OPS_LIMIT,
  ARGON2ID_MEM_LIMIT_BYTES,
  ARGON2ID_OPS_LIMIT,
  KEY_BACKUP_FORMAT_VERSION,
} from './constants';
import { generateUserKeyPairs } from './keys';
import {
  pickRecoveryPhraseCheck,
  createKeyBackup,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  recoveryWordIndex,
  restoreKeyBackup,
  wordAtIndex,
  type KeyBackup,
  type KeyBackupKdfParams,
} from './recovery';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const OTHER_USER_ID = '0190f8f6-0000-7000-8000-0000000000bb';

/** Mot absent de la liste (vérifié par le premier test de ce fichier). */
const UNKNOWN_WORD = 'zzzinconnu';

/** Phrase valide fixe (12 premiers mots de la liste). */
const PHRASE = FRENCH_BIP39_WORDLIST.slice(0, 12).join(' ');

describe('liste de mots', () => {
  it('contient 2 048 mots distincts même sans accents', () => {
    const normalized = FRENCH_BIP39_WORDLIST.map((word) =>
      word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase(),
    );
    expect(new Set(normalized).size).toBe(2048);
    expect(FRENCH_BIP39_WORDLIST).not.toContain(UNKNOWN_WORD);
  });

  it('est figée : un changement de la dépendance ferait échouer ce test', async () => {
    // Une liste modifiée rendrait les phrases existantes invalides.
    const sodium = await loadTestBackend();
    expect(
      toHex(sodium.genericHash(32, utf8(FRENCH_BIP39_WORDLIST.join('\n')))),
    ).toMatchInlineSnapshot(`"bc3e07fda2978c64c92a094737921cfd97735520a3800fbe47f92984de6b28e2"`);
  });
});

describe('generateRecoveryPhrase', () => {
  it('génère 12 mots de la liste', async () => {
    const sodium = await loadTestBackend();
    const words = generateRecoveryPhrase(sodium);
    expect(words).toHaveLength(12);
    for (const word of words) {
      expect(FRENCH_BIP39_WORDLIST).toContain(word);
    }
  });

  it('génère une phrase différente à chaque fois', async () => {
    const sodium = await loadTestBackend();
    const phrases = new Set(
      Array.from({ length: 50 }, () => generateRecoveryPhrase(sodium).join(' ')),
    );
    expect(phrases.size).toBe(50);
  });

  it('lit exactement 11 bits par mot, du poids fort au poids faible', async () => {
    // Arrange : aléa fixé, octets 0xff puis 0x00 → premier mot = index 2047,
    // deuxième mot = 11 bits commençant par « 0 ».
    const sodium = await loadTestBackend();
    const fixed = { ...sodium, randomBytes: (length: number) => new Uint8Array(length).fill(0) };
    const allOnes = {
      ...sodium,
      randomBytes: (length: number) => new Uint8Array(length).fill(0xff),
    };

    // Act + Assert
    expect(generateRecoveryPhrase(fixed)).toEqual(Array(12).fill(FRENCH_BIP39_WORDLIST[0]));
    expect(generateRecoveryPhrase(allOnes)).toEqual(Array(12).fill(FRENCH_BIP39_WORDLIST[2047]));
  });

  it('refuse un index hors de la liste (vérification défensive)', () => {
    expect(wordAtIndex(2047)).toBe(FRENCH_BIP39_WORDLIST[2047]);
    expect(() => wordAtIndex(2048)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('retrouve l’index de chaque mot, avec ou sans accents ni majuscules', () => {
    // Arrange : tous les mots, sous leur forme affichée.
    const indexes = FRENCH_BIP39_WORDLIST.map((word) => recoveryWordIndex(word));
    // Act + Assert : aller-retour exact, et saisie tolérante.
    expect(indexes).toEqual(FRENCH_BIP39_WORDLIST.map((_word, index) => index));
    // Mot qui porte un accent, quelle que soit la forme Unicode de la liste.
    const stripAccents = (word: string): string => word.normalize('NFKD').replace(/\p{M}/gu, '');
    const index = FRENCH_BIP39_WORDLIST.findIndex((word) => stripAccents(word) !== word);
    expect(index).toBeGreaterThanOrEqual(0);
    const plain = stripAccents(FRENCH_BIP39_WORDLIST[index] ?? '').toUpperCase();
    expect(recoveryWordIndex(plain)).toBe(index);
  });

  it('refuse un mot hors de la liste ou une valeur non textuelle, sans citer le mot', () => {
    for (const value of [UNKNOWN_WORD, '', 42 as unknown as string]) {
      expect(() => recoveryWordIndex(value)).toThrow(
        expect.objectContaining({ code: 'INVALID_RECOVERY_PHRASE' }),
      );
    }
    expect(() => recoveryWordIndex(UNKNOWN_WORD)).not.toThrow(new RegExp(UNKNOWN_WORD));
  });

  it('couvre toute la liste de façon homogène (aucun biais grossier)', async () => {
    // 12 000 mots tirés : chaque mot apparaît en moyenne ≈ 5,9 fois. Un tirage
    // biaisé (modulo, par exemple) laisserait de larges zones jamais tirées.
    const sodium = await loadTestBackend();
    const counts = new Map<string, number>();
    for (let draw = 0; draw < 1000; draw += 1) {
      for (const word of generateRecoveryPhrase(sodium)) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
    expect(counts.size).toBeGreaterThan(2000);
    expect(Math.max(...counts.values())).toBeLessThan(25);
  });
});

describe('pickRecoveryPhraseCheck', () => {
  it('tire 3 positions distinctes entre 0 et 11, triées', async () => {
    const sodium = await loadTestBackend();
    for (let round = 0; round < 50; round += 1) {
      const positions = pickRecoveryPhraseCheck(sodium);
      expect(positions).toHaveLength(3);
      expect(new Set(positions).size).toBe(3);
      expect([...positions].sort((left, right) => left - right)).toEqual(positions);
      for (const position of positions) {
        expect(position).toBeGreaterThanOrEqual(0);
        expect(position).toBeLessThan(12);
      }
    }
  });

  it('rejette les octets au-delà de 252 (sans biais) et les doublons', async () => {
    const sodium = await loadTestBackend();
    // 255 et 252 rejetés ; 13 → 1 ; 1 → 1 (doublon) ; 26 → 2 ; 251 → 11.
    const script = [255, 252, 13, 1, 26, 251];
    const scripted: SodiumBackend = {
      ...sodium,
      randomBytes: (length: number) => Uint8Array.from({ length }, () => script.shift() ?? 0),
    };
    expect(pickRecoveryPhraseCheck(scripted)).toEqual([1, 2, 11]);
  });
});

describe('normalizeRecoveryPhrase', () => {
  it('tolère accents manquants, majuscules et espaces multiples', () => {
    const accented = FRENCH_BIP39_WORDLIST.filter((word) => /[^a-z]/.test(word)).slice(0, 12);
    const typed = `  ${accented.map((word) => word.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase()).join('   ')} \n`;
    expect(normalizeRecoveryPhrase(typed)).toBe(normalizeRecoveryPhrase(accented.join(' ')));
  });

  it.each([
    ['11 mots', FRENCH_BIP39_WORDLIST.slice(0, 11).join(' ')],
    ['13 mots', FRENCH_BIP39_WORDLIST.slice(0, 13).join(' ')],
    ['un mot hors liste', [...FRENCH_BIP39_WORDLIST.slice(0, 11), UNKNOWN_WORD].join(' ')],
    ['une phrase vide', ''],
  ])('refuse %s', (_label, phrase) => {
    expect(() => normalizeRecoveryPhrase(phrase)).toThrow(
      expect.objectContaining({ code: 'INVALID_RECOVERY_PHRASE' }),
    );
  });

  it('accepte tabulations, retours à la ligne et espaces insécables comme séparateurs', () => {
    // Saisie réaliste : phrase recopiée depuis une note, un tableur ou un
    // texte typographié en français (espace insécable U+00A0, fine U+202F).
    const words = FRENCH_BIP39_WORDLIST.slice(0, 12);
    const separators = ['\t', '\n', '\r\n', '\u00a0', '\u202f', ' \t\n '];
    const typed = words.reduce(
      (text, word, index) => `${text}${separators[index % separators.length] ?? ' '}${word}`,
    );
    expect(normalizeRecoveryPhrase(`\t${typed}\r\n`)).toBe(normalizeRecoveryPhrase(PHRASE));
  });

  it('accepte une phrase contenant un mot en double, comme le tirage peut en produire', async () => {
    // Pourquoi l'accepter : 12 tirages uniformes parmi 2 048 mots contiennent
    // un doublon dans ≈ 3 % des cas. Refuser les doublons rendrait ces
    // phrases, générées par l'application elle-même, inutilisables.
    const sodium = await loadTestBackend();
    const withDuplicate = [...FRENCH_BIP39_WORDLIST.slice(0, 11), FRENCH_BIP39_WORDLIST[0]];
    const allZeros = { ...sodium, randomBytes: (length: number) => new Uint8Array(length) };
    expect(normalizeRecoveryPhrase(withDuplicate.join(' ')).split(' ')).toHaveLength(12);
    expect(() => normalizeRecoveryPhrase(generateRecoveryPhrase(allZeros).join(' '))).not.toThrow();
  });

  it('refuse une valeur qui n’est pas une chaîne', () => {
    expect(() => normalizeRecoveryPhrase(12 as unknown as string)).toThrow(
      expect.objectContaining({ code: 'INVALID_RECOVERY_PHRASE' }),
    );
  });

  it('ne cite jamais le mot fautif dans le message', () => {
    let message = '';
    try {
      normalizeRecoveryPhrase([...FRENCH_BIP39_WORDLIST.slice(0, 11), UNKNOWN_WORD].join(' '));
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(UNKNOWN_WORD);
  });
});

describe('createKeyBackup et restoreKeyBackup', () => {
  /**
   * Crée une sauvegarde de référence.
   *
   * @returns L'implémentation, les clés et leur sauvegarde.
   */
  async function setup(): Promise<{
    sodium: Awaited<ReturnType<typeof loadTestBackend>>;
    keys: ReturnType<typeof generateUserKeyPairs>;
    backup: KeyBackup;
  }> {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const backup = createKeyBackup(sodium, { keys, recoveryPhrase: PHRASE, userId: USER_ID });
    return { sodium, keys, backup };
  }

  it('restaurent exactement les clés, avec les paramètres par défaut', async () => {
    // Arrange
    const { sodium, keys, backup } = await setup();

    // Act
    const restored = restoreKeyBackup(sodium, { backup, recoveryPhrase: PHRASE, userId: USER_ID });

    // Assert
    expect(restored).toEqual(keys);
    expect(backup.kdfParams).toMatchObject({
      algorithm: 'argon2id13',
      opsLimit: ARGON2ID_OPS_LIMIT,
      memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES,
    });
    expect(backup.kdfParams.salt).toHaveLength(16);
  });

  it('acceptent la phrase saisie sans accents ni majuscules', async () => {
    const { sodium, keys, backup } = await setup();
    const typed = PHRASE.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase();
    expect(restoreKeyBackup(sodium, { backup, recoveryPhrase: typed, userId: USER_ID })).toEqual(
      keys,
    );
  });

  it('ne contiennent aucune clé privée en clair', async () => {
    const { keys, backup } = await setup();
    const envelope = Buffer.from(backup.envelope);
    expect(envelope.includes(Buffer.from(keys.encryption.privateKey))).toBe(false);
    expect(envelope.includes(Buffer.from(keys.signing.privateKey.subarray(0, 32)))).toBe(false);
  });

  it('refusent une autre phrase valide', async () => {
    const { sodium, backup } = await setup();
    const otherPhrase = FRENCH_BIP39_WORDLIST.slice(12, 24).join(' ');
    expect(() =>
      restoreKeyBackup(sodium, { backup, recoveryPhrase: otherPhrase, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it('refusent la sauvegarde d’un autre compte', async () => {
    const { sodium, backup } = await setup();
    expect(() =>
      restoreKeyBackup(sodium, { backup, recoveryPhrase: PHRASE, userId: OTHER_USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it.each([
    ['le chiffré', 40, 'DECRYPTION_FAILED'],
    ['le nonce', 5, 'DECRYPTION_FAILED'],
    ['la version', 0, 'UNSUPPORTED_FORMAT_VERSION'],
  ])('refusent une sauvegarde dont %s est altéré', async (_label, index, code) => {
    const { sodium, backup } = await setup();
    const tampered = { ...backup, envelope: flipBit(backup.envelope, index) };
    expect(() =>
      restoreKeyBackup(sodium, { backup: tampered, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code }));
  });

  it('refusent un sel modifié', async () => {
    const { sodium, backup } = await setup();
    const tampered = {
      ...backup,
      kdfParams: { ...backup.kdfParams, salt: flipBit(backup.kdfParams.salt, 0) },
    };
    expect(() =>
      restoreKeyBackup(sodium, { backup: tampered, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it('refusent une enveloppe de mauvaise taille', async () => {
    const { sodium, backup } = await setup();
    const truncated = { ...backup, envelope: backup.envelope.subarray(1) };
    expect(() =>
      restoreKeyBackup(sodium, { backup: truncated, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it.each([
    ['moins de passes', { opsLimit: ARGON2ID_OPS_LIMIT - 1 }],
    ['moins de mémoire', { memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES / 2 }],
    ['trop de passes (déni de service)', { opsLimit: 11 }],
    ['trop de mémoire (déni de service)', { memLimitBytes: 1024 * 1024 * 1024 }],
    ['une valeur non entière', { opsLimit: 3.5 }],
  ])('refusent des paramètres Argon2id avec %s', async (_label, change) => {
    const { sodium, backup } = await setup();
    const weakened = { ...backup, kdfParams: { ...backup.kdfParams, ...change } };
    expect(() =>
      restoreKeyBackup(sodium, { backup: weakened, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'WEAK_KDF_PARAMETERS' }));
  });

  it.each([
    ['un autre algorithme', { algorithm: 'argon2i13' as 'argon2id13' }],
    ['un sel trop court', { salt: new Uint8Array(8) }],
  ])('refusent %s', async (_label, change) => {
    const { sodium, backup } = await setup();
    const invalid = { ...backup, kdfParams: { ...backup.kdfParams, ...change } };
    expect(() =>
      restoreKeyBackup(sodium, { backup: invalid, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('acceptent des paramètres plus forts et refusent des paramètres plus faibles à la création', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const stronger = createKeyBackup(sodium, {
      keys,
      recoveryPhrase: PHRASE,
      userId: USER_ID,
      kdf: { opsLimit: 4, memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES },
    });
    expect(
      restoreKeyBackup(sodium, { backup: stronger, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toEqual(keys);
    expect(() =>
      createKeyBackup(sodium, {
        keys,
        recoveryPhrase: PHRASE,
        userId: USER_ID,
        kdf: { opsLimit: 1, memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES },
      }),
    ).toThrow(expect.objectContaining({ code: 'WEAK_KDF_PARAMETERS' }));
  });

  it('efface la clé dérivée et la copie en clair après la création', async () => {
    // Arrange : espion sur wipe, sans changer le comportement.
    const sodium = await loadTestBackend();
    const wiped: number[] = [];
    const spying = {
      ...sodium,
      wipe: (buffer: Uint8Array) => {
        wiped.push(buffer.length);
        sodium.wipe(buffer);
      },
    };

    // Act
    createKeyBackup(spying, {
      keys: generateUserKeyPairs(sodium),
      recoveryPhrase: PHRASE,
      userId: USER_ID,
    });

    // Assert : mot de passe dérivé, clé de 32 octets et clair de 128 octets.
    expect(wiped).toEqual(expect.arrayContaining([32, 128]));
  });

  it('refusent un identifiant d’utilisateur non canonique', async () => {
    const sodium = await loadTestBackend();
    expect(() =>
      createKeyBackup(sodium, {
        keys: generateUserKeyPairs(sodium),
        recoveryPhrase: PHRASE,
        userId: 'alice',
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('restoreKeyBackup : bornes des paramètres Argon2id fournis par le serveur', () => {
  /** Erreur reconnaissable levée par l'espion à la place d'Argon2id. */
  class DerivationReached extends Error {}

  /**
   * Prépare une sauvegarde factice, de taille et de version valides, et un
   * backend espion qui enregistre la dérivation demandée sans l'exécuter
   * (Argon2id au plafond serait trop lent et trop gourmand pour un test).
   *
   * @param kdf - Paramètres de dérivation à présenter.
   * @returns L'espion, la sauvegarde et les appels enregistrés.
   */
  async function setupSpy(kdf: Partial<KeyBackupKdfParams>): Promise<{
    spying: SodiumBackend;
    backup: KeyBackup;
    calls: { opsLimit: number; memLimit: number }[];
  }> {
    const sodium = await loadTestBackend();
    const calls: { opsLimit: number; memLimit: number }[] = [];
    const spying: SodiumBackend = {
      ...sodium,
      pwhashArgon2id: (_keyLength, _password, _salt, opsLimit, memLimit) => {
        calls.push({ opsLimit, memLimit });
        throw new DerivationReached();
      },
    };
    // Version + nonce + clair (128) + étiquette : 169 octets.
    const envelope = new Uint8Array(1 + 24 + 128 + 16);
    envelope[0] = KEY_BACKUP_FORMAT_VERSION;
    const backup: KeyBackup = {
      envelope,
      kdfParams: {
        algorithm: 'argon2id13',
        opsLimit: ARGON2ID_OPS_LIMIT,
        memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES,
        salt: new Uint8Array(16),
        ...kdf,
      },
    };
    return { spying, backup, calls };
  }

  it.each([
    ['la mémoire au plafond (256 Mio)', { memLimitBytes: ARGON2ID_MAX_MEM_LIMIT_BYTES }],
    ['les passes au plafond (10)', { opsLimit: ARGON2ID_MAX_OPS_LIMIT }],
    [
      'les deux plafonds à la fois',
      { opsLimit: ARGON2ID_MAX_OPS_LIMIT, memLimitBytes: ARGON2ID_MAX_MEM_LIMIT_BYTES },
    ],
  ])('acceptent %s et dérivent avec ces paramètres exacts', async (_label, kdf) => {
    // Arrange
    const { spying, backup, calls } = await setupSpy(kdf);

    // Act + Assert : la validation laisse passer, la dérivation est atteinte,
    // et l'erreur de l'espion ressort typée (`OPERATION_FAILED`), jamais brute.
    expect(() =>
      restoreKeyBackup(spying, { backup, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'OPERATION_FAILED' }));
    expect(calls).toEqual([
      { opsLimit: backup.kdfParams.opsLimit, memLimit: backup.kdfParams.memLimitBytes },
    ]);
  });

  it.each([
    [
      'une mémoire d’un octet au-dessus du plafond',
      { memLimitBytes: ARGON2ID_MAX_MEM_LIMIT_BYTES + 1 },
    ],
    ['une mémoire d’un octet sous le minimum', { memLimitBytes: ARGON2ID_MEM_LIMIT_BYTES - 1 }],
    ['une passe de plus que le plafond', { opsLimit: ARGON2ID_MAX_OPS_LIMIT + 1 }],
    ['une mémoire infinie', { memLimitBytes: Number.POSITIVE_INFINITY }],
    ['une mémoire non numérique', { memLimitBytes: '67108864' as unknown as number }],
  ])('refusent %s sans jamais lancer Argon2id (déni de service)', async (_label, kdf) => {
    // Arrange
    const { spying, backup, calls } = await setupSpy(kdf);

    // Act + Assert
    expect(() =>
      restoreKeyBackup(spying, { backup, recoveryPhrase: PHRASE, userId: USER_ID }),
    ).toThrow(expect.objectContaining({ code: 'WEAK_KDF_PARAMETERS' }));
    expect(calls).toHaveLength(0);
  });
});
