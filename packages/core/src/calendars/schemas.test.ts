/**
 * Tests des schémas des calendriers et de leurs destinataires (étape 5c-1,
 * ADR 0016, D3).
 *
 * Règles protégées :
 * - `calendarTitleSchema` (appliqué dans le navigateur, le serveur ne voyant
 *   jamais le titre) : espaces retirés aux extrémités, forme NFC, 1 à 80
 *   POINTS DE CODE (ni unités UTF-16 ni graphèmes), 254 octets UTF-8 au plus ;
 *   refus des caractères de contrôle (`\p{Cc}`), des moitiés isolées de
 *   paires de substitution (`\p{Cs}`) et des marques bidirectionnelles
 *   (U+061C, U+200E, U+200F, U+202A à U+202E, U+2066 à U+2069 ; relecture 5b,
 *   N10), des séparateurs de ligne et de paragraphe (U+2028, U+2029) et des
 *   caractères invisibles (U+200B, U+2060 à U+2064, U+FEFF, étiquettes
 *   U+E0000 à U+E007F ; relecture 5c-1, N3) ; le liant sans chasse (U+200D)
 *   des émojis composés reste permis ; un seul message pour tous les refus ;
 *   les caractères invisibles sont écrits en échappements dans ce fichier
 *   (jamais en littéral, « Trojan Source ») ;
 * - schémas des actions (appliqués des deux côtés, règle 13) : identifiant du
 *   calendrier en UUID v7 minuscule, copie scellée de EXACTEMENT 304 octets et
 *   signature de EXACTEMENT 64 octets en base64url, révision entière de 1 à
 *   2^31 − 1, au plus 30 copies de destinataires DISTINCTS ; objets stricts :
 *   aucune identité (`ownerId`, `userId`, `sessionId`) acceptée du corps.
 */
import { describe, expect, it } from 'vitest';

import { bytesToBase64Url } from '../encoding/bytes';
import {
  calendarCreationInputSchema,
  calendarDeletionInputSchema,
  calendarIdSchema,
  calendarRecipientAdditionInputSchema,
  calendarRecipientRemovalInputSchema,
  calendarRenameInputSchema,
  calendarTitleSchema,
  recipientTitleCopySchema,
  titleRevisionSchema,
} from './schemas';

/** Message unique d'un titre refusé. */
const INVALID_TITLE_MESSAGE =
  'Donnez un titre de 1 à 80 caractères, sans caractère invisible ni de contrôle.';

/** Identifiant de calendrier valide (UUID v7). */
const CALENDAR_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5b';
/** Comptes destinataires (les comptes Supabase ont des UUID v4). */
const RECIPIENT_V4 = '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f';
const RECIPIENT_V7 = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a60';

/**
 * Octets de test d'une taille donnée, encodés en base64url.
 *
 * @param length - Nombre d'octets.
 * @param seed - Valeur de départ (pour distinguer deux copies).
 * @returns La chaîne base64url.
 */
function encodedBytes(length: number, seed = 0): string {
  return bytesToBase64Url(Uint8Array.from({ length }, (_value, index) => (index + seed) % 256));
}

/** Copie scellée et signature valides. */
const SEALED_TITLE = encodedBytes(304);
const SIGNATURE = encodedBytes(64);

/**
 * Copie de destinataire valide.
 *
 * @param recipientId - Destinataire.
 * @returns La copie.
 */
function recipientCopy(recipientId: string) {
  return { recipientId, sealedTitle: SEALED_TITLE, titleSignature: SIGNATURE };
}

/**
 * Identifiant de destinataire distinct pour chaque index (UUID v4).
 *
 * @param index - Rang.
 * @returns L'identifiant.
 */
function recipientIdAt(index: number): string {
  return `5f0c7d1e-2a3b-4c5d-8e9f-${index.toString(16).padStart(12, '0')}`;
}

/**
 * Messages des erreurs d'un titre refusé.
 *
 * @param value - Saisie.
 * @returns Les messages, ou `null` si la saisie est acceptée.
 */
function titleErrors(value: unknown): string[] | null {
  const result = calendarTitleSchema.safeParse(value);
  return result.success ? null : result.error.issues.map((issue) => issue.message);
}

describe('calendarTitleSchema : normalisation', () => {
  it('retire les espaces aux extrémités et garde les espaces internes', () => {
    expect(calendarTitleSchema.parse('  Avent  2026 \n')).toBe('Avent  2026');
  });

  it('met le titre en forme NFC (« é » décomposé devient un seul point de code)', () => {
    // Act
    const title = calendarTitleSchema.parse('Noël à l’école');

    // Assert
    expect(title).toBe('Noël à l’école');
    expect(title).toBe(title.normalize('NFC'));
    expect(title).toHaveLength(14);
  });

  it('compte les caractères après NFC : 80 « é » décomposés (160 points de code) sont acceptés', () => {
    // Act
    const title = calendarTitleSchema.parse('é'.repeat(80));

    // Assert
    expect(Array.from(title)).toHaveLength(80);
  });
});

describe('calendarTitleSchema : longueur', () => {
  it('accepte 1 caractère et 80 caractères', () => {
    expect(calendarTitleSchema.parse('a')).toBe('a');
    expect(calendarTitleSchema.parse('a'.repeat(80))).toBe('a'.repeat(80));
  });

  it('refuse 81 caractères, avec le message commun', () => {
    expect(titleErrors('a'.repeat(81))).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it('compte en points de code et non en unités UTF-16 (80 points de code, 90 unités)', () => {
    // Arrange : 70 lettres + 10 émojis hors plan de base (2 unités UTF-16 chacun).
    const title = `${'a'.repeat(70)}${'😀'.repeat(10)}`;
    expect(title).toHaveLength(90);

    // Act + Assert
    expect(calendarTitleSchema.parse(title)).toBe(title);
    expect(titleErrors(`${title}a`)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it.each([
    ['vide', ''],
    ['espaces seulement', '   \t\n  '],
  ])('refuse un titre %s', (_label, value) => {
    expect(titleErrors(value)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it('accepte exactement 254 octets UTF-8 et refuse 255 (limite du format scellé)', () => {
    // Arrange : 63 émojis de 4 octets (252) + « é » (2) = 254 octets, 64 caractères.
    const atLimit = `${'😀'.repeat(63)}é`;

    // Act + Assert
    expect(calendarTitleSchema.parse(atLimit)).toBe(atLimit);
    expect(titleErrors(`${atLimit}a`)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it('refuse 64 émojis (256 octets) bien qu’ils fassent moins de 80 caractères', () => {
    expect(titleErrors('😀'.repeat(64))).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it('accepte 80 caractères de 3 octets (240 octets)', () => {
    expect(calendarTitleSchema.parse('€'.repeat(80))).toBe('€'.repeat(80));
  });

  it('borne la saisie brute avant normalisation (1 016 unités au plus)', () => {
    // Arrange : un seul caractère utile, entouré d'espaces.
    const atGuard = `a${' '.repeat(1015)}`;

    // Act + Assert : 1 016 unités passent la garde, 1 017 non.
    expect(calendarTitleSchema.parse(atGuard)).toBe('a');
    expect(titleErrors(`${atGuard} `)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it.each([
    ['nombre', 42],
    ['null', null],
    ['undefined', undefined],
    ['objet', { title: 'Avent' }],
  ])('refuse une valeur non textuelle (%s), avec le message commun', (_label, value) => {
    expect(titleErrors(value)).toEqual([INVALID_TITLE_MESSAGE]);
  });
});

describe('calendarTitleSchema : caractères trompeurs (relectures 5b N10 et 5c-1 N3)', () => {
  // Tous les caractères invisibles sont écrits en échappements \u{…}, jamais en
  // littéral : un caractère bidirectionnel dans le source tromperait le
  // relecteur (« Trojan Source », CVE-2021-42574).
  it.each([
    ['NUL (U+0000)', '\u{0000}'],
    ['tabulation (U+0009)', '\u{0009}'],
    ['saut de ligne (U+000A)', '\u{000A}'],
    ['retour chariot (U+000D)', '\u{000D}'],
    ['échappement (U+001B)', '\u{001B}'],
    ['suppression (U+007F)', '\u{007F}'],
    ['contrôle C1 NEL (U+0085)', '\u{0085}'],
    ['contrôle C1 (U+009F)', '\u{009F}'],
    ['marque de lettre arabe (U+061C)', '\u{061C}'],
    ['espace sans chasse (U+200B)', '\u{200B}'],
    ['marque gauche-à-droite (U+200E)', '\u{200E}'],
    ['marque droite-à-gauche (U+200F)', '\u{200F}'],
    ['séparateur de ligne (U+2028)', '\u{2028}'],
    ['séparateur de paragraphe (U+2029)', '\u{2029}'],
    ['enchâssement LRE (U+202A)', '\u{202A}'],
    ['enchâssement RLE (U+202B)', '\u{202B}'],
    ['fin d’enchâssement PDF (U+202C)', '\u{202C}'],
    ['forçage LRO (U+202D)', '\u{202D}'],
    ['forçage RLO (U+202E)', '\u{202E}'],
    ['gluon de mots (U+2060)', '\u{2060}'],
    ['application de fonction invisible (U+2061)', '\u{2061}'],
    ['multiplication invisible (U+2062)', '\u{2062}'],
    ['séparateur invisible (U+2063)', '\u{2063}'],
    ['plus invisible (U+2064)', '\u{2064}'],
    ['isolat LRI (U+2066)', '\u{2066}'],
    ['isolat RLI (U+2067)', '\u{2067}'],
    ['isolat FSI (U+2068)', '\u{2068}'],
    ['fin d’isolat PDI (U+2069)', '\u{2069}'],
    ['indicateur d’ordre des octets (U+FEFF)', '\u{FEFF}'],
    ['étiquette de langue (U+E0001)', '\u{E0001}'],
    ['étiquette « a » (U+E0061)', '\u{E0061}'],
    ['première étiquette (U+E0000)', '\u{E0000}'],
    ['fin d’étiquettes (U+E007F)', '\u{E007F}'],
    ['moitié haute isolée (U+D800)', '\u{D800}'],
    ['moitié basse isolée (U+DFFF)', '\u{DFFF}'],
  ])('refuse %s au milieu du titre, avec le message commun', (_label, character) => {
    expect(titleErrors(`Facture ${character}gpj.exe`)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it.each([
    ['forçage RLO en tête', '\u{202E}exe.jpg'],
    ['marque droite-à-gauche en fin', 'photo\u{200F}'],
    ['indicateur d’ordre des octets entre deux mots', 'photo\u{FEFF}\u{FEFF}x'],
    ['moitié haute en fin', 'photo\u{D83D}'],
  ])('refuse un titre avec %s (non retiré par le trim)', (_label, value) => {
    expect(titleErrors(value)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it('refuse un texte caché en étiquettes Unicode (U+E0000 à U+E007F)', () => {
    // Arrange : « secret » écrit en étiquettes, invisible à l'affichage.
    const hidden = Array.from('secret', (letter) =>
      String.fromCodePoint(0xe0000 + (letter.codePointAt(0) ?? 0)),
    ).join('');

    // Act + Assert
    expect(titleErrors(`Avent${hidden}`)).toEqual([INVALID_TITLE_MESSAGE]);
  });

  it.each([
    ['famille (liant sans chasse U+200D)', 'Famille \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'],
    ['métier (liant sans chasse U+200D)', 'Cuisine \u{1F9D1}\u{200D}\u{1F373}'],
    ['drapeau (indicateurs régionaux)', 'Vacances \u{1F1EB}\u{1F1F7}'],
    ['émoji avec sélecteur de variante', 'Cœur \u{2764}\u{FE0F}'],
    ['écriture de droite à gauche', '\u{0639}\u{064A}\u{062F} \u{0633}\u{0639}\u{064A}\u{062F}'],
    ['caractères accentués et ligatures', 'Œuvre d’été'],
  ])('accepte un titre légitime : %s', (_label, value) => {
    expect(calendarTitleSchema.parse(value)).toBe(value.normalize('NFC'));
  });

  it('refuse un drapeau de subdivision (étiquettes), conséquence assumée de N3', () => {
    // Arrange : drapeau de l'Écosse = drapeau noir + étiquettes « gbsct » + fin.
    const scotland = String.fromCodePoint(
      0x1f3f4,
      0xe0067,
      0xe0062,
      0xe0073,
      0xe0063,
      0xe0074,
      0xe007f,
    );

    // Act + Assert
    expect(titleErrors(`Écosse ${scotland}`)).toEqual([INVALID_TITLE_MESSAGE]);
  });
});

describe('calendarIdSchema', () => {
  it('accepte un UUID v7 en minuscules', () => {
    expect(calendarIdSchema.parse(CALENDAR_ID)).toBe(CALENDAR_ID);
  });

  it.each([
    ['UUID v4', RECIPIENT_V4],
    ['majuscules', CALENDAR_ID.toUpperCase()],
    ['injection de filtre PostgREST', `${CALENDAR_ID},owner_id.neq.x`],
    ['vide', ''],
    ['nombre', 7],
  ])('refuse un identifiant %s, avec un message neutre', (_label, value) => {
    // Act
    const result = calendarIdSchema.safeParse(value);

    // Assert : message sans la valeur reçue (règle 5).
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['Identifiant invalide.']);
  });
});

describe('titleRevisionSchema', () => {
  it.each([1, 2, 2_147_483_647])('accepte la révision %d', (value) => {
    expect(titleRevisionSchema.parse(value)).toBe(value);
  });

  it.each([
    ['zéro', 0],
    ['négative', -1],
    ['non entière', 1.5],
    ['au-delà de 2^31 − 1', 2_147_483_648],
    ['texte', '2'],
    ['NaN', Number.NaN],
  ])('refuse une révision %s', (_label, value) => {
    expect(titleRevisionSchema.safeParse(value).success).toBe(false);
  });
});

describe('calendarCreationInputSchema', () => {
  /** Saisie valide. */
  const VALID = { calendarId: CALENDAR_ID, sealedTitle: SEALED_TITLE, titleSignature: SIGNATURE };

  it('accepte une saisie valide et décode les octets', () => {
    // Act
    const parsed = calendarCreationInputSchema.parse(VALID);

    // Assert
    expect(parsed.calendarId).toBe(CALENDAR_ID);
    expect(parsed.sealedTitle).toBeInstanceOf(Uint8Array);
    expect(parsed.sealedTitle).toHaveLength(304);
    expect(parsed.titleSignature).toHaveLength(64);
  });

  it.each([
    ['copie de 303 octets', { ...VALID, sealedTitle: encodedBytes(303) }],
    ['copie de 305 octets', { ...VALID, sealedTitle: encodedBytes(305) }],
    ['signature de 63 octets', { ...VALID, titleSignature: encodedBytes(63) }],
    ['signature de 65 octets', { ...VALID, titleSignature: encodedBytes(65) }],
    [
      'copie en base64 classique (« + », « / », « = »)',
      { ...VALID, sealedTitle: `${'+/'.repeat(203)}=` },
    ],
    ['copie démesurée', { ...VALID, sealedTitle: 'A'.repeat(100_000) }],
    ['identifiant v4', { ...VALID, calendarId: RECIPIENT_V4 }],
    ['identifiant absent', { sealedTitle: SEALED_TITLE, titleSignature: SIGNATURE }],
    ['signature absente', { calendarId: CALENDAR_ID, sealedTitle: SEALED_TITLE }],
    ['propriétaire glissé dans le corps', { ...VALID, ownerId: RECIPIENT_V4 }],
    ['session glissée dans le corps', { ...VALID, sessionId: RECIPIENT_V4 }],
    ['révision glissée dans le corps', { ...VALID, titleRevision: 1 }],
    ['corps non objet', 'calendrier'],
  ])('refuse une saisie invalide (%s)', (_label, input: unknown) => {
    expect(calendarCreationInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('recipientTitleCopySchema', () => {
  it('accepte un destinataire en UUID v4 (compte Supabase) ou v7', () => {
    expect(recipientTitleCopySchema.parse(recipientCopy(RECIPIENT_V4)).recipientId).toBe(
      RECIPIENT_V4,
    );
    expect(recipientTitleCopySchema.parse(recipientCopy(RECIPIENT_V7)).recipientId).toBe(
      RECIPIENT_V7,
    );
  });

  it.each([
    ['identifiant non UUID', { ...recipientCopy(RECIPIENT_V4), recipientId: 'bea' }],
    ['champ en trop', { ...recipientCopy(RECIPIENT_V4), verified: true }],
    ['copie de mauvaise taille', { ...recipientCopy(RECIPIENT_V4), sealedTitle: SIGNATURE }],
  ])('refuse une copie invalide (%s)', (_label, input: unknown) => {
    expect(recipientTitleCopySchema.safeParse(input).success).toBe(false);
  });
});

describe('calendarRenameInputSchema', () => {
  /**
   * Saisie de renommage valide.
   *
   * @param recipients - Copies des destinataires.
   * @returns La saisie.
   */
  function renameInput(recipients: unknown[]) {
    return {
      calendarId: CALENDAR_ID,
      titleRevision: 2,
      sealedTitle: SEALED_TITLE,
      titleSignature: SIGNATURE,
      recipients,
    };
  }

  it('accepte un renommage sans destinataire', () => {
    expect(calendarRenameInputSchema.parse(renameInput([])).recipients).toEqual([]);
  });

  it('accepte 30 destinataires distincts, dans l’ordre reçu', () => {
    // Arrange
    const ids = Array.from({ length: 30 }, (_value, index) => recipientIdAt(index));

    // Act
    const parsed = calendarRenameInputSchema.parse(renameInput(ids.map(recipientCopy)));

    // Assert
    expect(parsed.recipients.map((copy) => copy.recipientId)).toEqual(ids);
  });

  it('refuse 31 destinataires (plafond de la base)', () => {
    // Arrange
    const copies = Array.from({ length: 31 }, (_value, index) =>
      recipientCopy(recipientIdAt(index)),
    );

    // Act + Assert
    expect(calendarRenameInputSchema.safeParse(renameInput(copies)).success).toBe(false);
  });

  it('refuse deux copies pour le même destinataire', () => {
    expect(
      calendarRenameInputSchema.safeParse(
        renameInput([recipientCopy(RECIPIENT_V4), recipientCopy(RECIPIENT_V4)]),
      ).success,
    ).toBe(false);
  });

  it.each([
    ['révision zéro', { ...renameInput([]), titleRevision: 0 }],
    ['révision non entière', { ...renameInput([]), titleRevision: 2.5 }],
    ['révision en texte', { ...renameInput([]), titleRevision: '2' }],
    ['destinataires absents', { ...renameInput([]), recipients: undefined }],
    ['destinataires non tableau', { ...renameInput([]), recipients: recipientCopy(RECIPIENT_V4) }],
    ['copie de destinataire invalide', renameInput([{ recipientId: RECIPIENT_V4 }])],
    ['propriétaire glissé dans le corps', { ...renameInput([]), ownerId: RECIPIENT_V4 }],
    ['identité glissée dans le corps', { ...renameInput([]), userId: RECIPIENT_V4 }],
  ])('refuse une saisie invalide (%s)', (_label, input: unknown) => {
    expect(calendarRenameInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('calendarDeletionInputSchema', () => {
  it('accepte l’identifiant seul', () => {
    expect(calendarDeletionInputSchema.parse({ calendarId: CALENDAR_ID })).toEqual({
      calendarId: CALENDAR_ID,
    });
  });

  it.each([
    ['propriétaire glissé dans le corps', { calendarId: CALENDAR_ID, ownerId: RECIPIENT_V4 }],
    ['identifiant v4', { calendarId: RECIPIENT_V4 }],
    ['vide', {}],
  ])('refuse une saisie invalide (%s)', (_label, input: unknown) => {
    expect(calendarDeletionInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('calendarRecipientAdditionInputSchema', () => {
  /** Saisie valide. */
  const VALID = {
    calendarId: CALENDAR_ID,
    recipientId: RECIPIENT_V4,
    titleRevision: 3,
    sealedTitle: SEALED_TITLE,
    titleSignature: SIGNATURE,
  };

  it('accepte une saisie valide', () => {
    // Act
    const parsed = calendarRecipientAdditionInputSchema.parse(VALID);

    // Assert
    expect(parsed.recipientId).toBe(RECIPIENT_V4);
    expect(parsed.titleRevision).toBe(3);
    expect(parsed.sealedTitle).toHaveLength(304);
  });

  it.each([
    ['propriétaire glissé dans le corps', { ...VALID, ownerId: RECIPIENT_V7 }],
    ['identité glissée dans le corps', { ...VALID, userId: RECIPIENT_V7 }],
    ['révision absente', { ...VALID, titleRevision: undefined }],
    ['destinataire non UUID', { ...VALID, recipientId: 'bea' }],
    ['copie de mauvaise taille', { ...VALID, sealedTitle: encodedBytes(64) }],
  ])('refuse une saisie invalide (%s)', (_label, input: unknown) => {
    expect(calendarRecipientAdditionInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('calendarRecipientRemovalInputSchema', () => {
  it('accepte une saisie valide', () => {
    expect(
      calendarRecipientRemovalInputSchema.parse({
        calendarId: CALENDAR_ID,
        recipientId: RECIPIENT_V4,
      }),
    ).toEqual({ calendarId: CALENDAR_ID, recipientId: RECIPIENT_V4 });
  });

  it.each([
    [
      'propriétaire glissé dans le corps',
      { calendarId: CALENDAR_ID, recipientId: RECIPIENT_V4, ownerId: RECIPIENT_V7 },
    ],
    ['destinataire absent', { calendarId: CALENDAR_ID }],
    ['identifiant de calendrier v4', { calendarId: RECIPIENT_V4, recipientId: RECIPIENT_V4 }],
  ])('refuse une saisie invalide (%s)', (_label, input: unknown) => {
    expect(calendarRecipientRemovalInputSchema.safeParse(input).success).toBe(false);
  });
});
