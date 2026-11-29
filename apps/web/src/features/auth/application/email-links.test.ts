/**
 * Tests du cas d'usage des liens par email (lien magique, réinitialisation).
 *
 * Règles protégées :
 * - limites par IP et par email, chaque demande comptée ;
 * - réponse identique que le compte existe ou non (règle 12) ;
 * - lien de retour fermé : `next` ne peut désigner que la page prévue ;
 * - demande de réinitialisation journalisée sans acteur ;
 * - compteur indisponible : refus fermé.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { requestEmailLink, type EmailLinkKind } from './email-links';
import { EMAIL_REQUEST_MINIMUM_MS } from './timing';
import { createAuthDoubles, lockKey, TEST_CONTEXT, type AuthDoubles } from './test-doubles';

/** Email de test (déjà normalisé). */
const EMAIL = 'alice@exemple.test';

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('requestEmailLink', () => {
  it('envoie le lien magique avec un retour vers /espace', async () => {
    // Act
    const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'magic_link', {
      email: ' Alice@Exemple.test ',
    });

    // Assert
    expect(result).toEqual({ outcome: 'requested' });
    expect(doubles.authProvider.sendMagicLink).toHaveBeenCalledWith(
      EMAIL,
      'https://lueur.example/auth/callback?next=%2Fespace',
    );
    expect(doubles.authProvider.sendPasswordReset).not.toHaveBeenCalled();
    // Lien magique : aucun événement de journal prévu.
    expect(doubles.auditEntries).toEqual([]);
  });

  it('envoie le lien de réinitialisation vers /mot-de-passe/nouveau et le journalise sans acteur', async () => {
    // Act
    const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'password_reset', {
      email: EMAIL,
    });

    // Assert
    expect(result).toEqual({ outcome: 'requested' });
    expect(doubles.authProvider.sendPasswordReset).toHaveBeenCalledWith(
      EMAIL,
      'https://lueur.example/auth/callback?next=%2Fmot-de-passe%2Fnouveau',
    );
    expect(doubles.auditEntries).toEqual([
      {
        event: 'password_reset_requested',
        actorId: null,
        targetId: null,
        ipHash: new TextEncoder().encode(`audit-ip:${TEST_CONTEXT.clientIp}`),
      },
    ]);
  });

  it.each<EmailLinkKind>(['magic_link', 'password_reset'])(
    '%s : compte la demande pour l’IP et l’email avant l’envoi',
    async (kind) => {
      // Act
      await requestEmailLink(doubles.dependencies, TEST_CONTEXT, kind, { email: EMAIL });

      // Assert
      const ipIndex = doubles.calls.indexOf(
        `limiter.consume ${kind}/ip/ip:${TEST_CONTEXT.clientIp}`,
      );
      const emailIndex = doubles.calls.indexOf(`limiter.consume ${kind}/identifier/email:${EMAIL}`);
      const sendIndex = doubles.calls.findIndex((call) => call.startsWith('auth.send'));
      expect(ipIndex).toBeGreaterThanOrEqual(0);
      expect(emailIndex).toBeGreaterThanOrEqual(0);
      expect(Math.max(ipIndex, emailIndex)).toBeLessThan(sendIndex);
    },
  );

  it.each([
    ['magic_link', 'ip', `ip:${TEST_CONTEXT.clientIp}`],
    ['magic_link', 'identifier', `email:${EMAIL}`],
    ['password_reset', 'ip', `ip:${TEST_CONTEXT.clientIp}`],
    ['password_reset', 'identifier', `email:${EMAIL}`],
  ] as const)(
    '%s : refuse sans envoyer quand le sujet %s est verrouillé',
    async (kind, subjectKind, subject) => {
      // Arrange
      doubles.settings.locked.add(lockKey(kind, subjectKind, subject));

      // Act
      const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, kind, {
        email: EMAIL,
      });

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      expect(doubles.calls.some((call) => call.startsWith('auth.send'))).toBe(false);
      // Une IP verrouillée n'entame pas le compteur de l'email.
      expect(doubles.calls.includes(`limiter.consume ${kind}/identifier/email:${EMAIL}`)).toBe(
        subjectKind === 'identifier',
      );
    },
  );

  it.each<EmailLinkKind>(['magic_link', 'password_reset'])(
    '%s : réponse et appels identiques pour un email avec ou sans compte',
    async (kind) => {
      // Arrange : le fournisseur répond « demandé » dans les deux cas (réponse muette).
      const other = createAuthDoubles();

      // Act
      const known = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, kind, {
        email: 'connu@exemple.test',
      });
      const unknown = await requestEmailLink(other.dependencies, TEST_CONTEXT, kind, {
        email: 'absent@exemple.test',
      });

      // Assert
      expect(unknown).toEqual(known);
      expect(other.calls.map((call) => call.replace('absent@', 'connu@'))).toEqual(doubles.calls);
      expect(other.auditEntries).toEqual(doubles.auditEntries);
    },
  );

  it('refuse un email invalide sans rien compter ni envoyer', async () => {
    // Act
    const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'magic_link', {
      email: 'pas un email',
    });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => !call.startsWith('timing'))).toEqual([]);
  });

  it('signale une panne du fournisseur sans journaliser de demande', async () => {
    // Arrange
    doubles.settings.emailResult = 'unavailable';

    // Act
    const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'password_reset', {
      email: EMAIL,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
  });

  it.each(['consume'] as const)(
    'refuse (refus fermé) quand le compteur échoue sur %s',
    async (operation) => {
      // Arrange
      doubles.settings.limiterFailsOn = operation;

      // Act
      const result = await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'magic_link', {
        email: EMAIL,
      });

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.authProvider.sendMagicLink).not.toHaveBeenCalled();
    },
  );

  it('laisse remonter une erreur qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new SyntaxError('inattendu'));

    // Act + Assert
    await expect(
      requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'magic_link', { email: EMAIL }),
    ).rejects.toThrow(SyntaxError);
    // Le plancher s'applique aussi à une exception.
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS]);
  });
});

describe('requestEmailLink : durée plancher', () => {
  it.each<[EmailLinkKind, () => void, string]>([
    ['magic_link', () => undefined, EMAIL],
    ['password_reset', () => undefined, EMAIL],
    ['magic_link', () => undefined, 'invalide'],
    [
      'password_reset',
      () => {
        doubles.settings.locked.add(lockKey('password_reset', 'identifier', `email:${EMAIL}`));
      },
      EMAIL,
    ],
    [
      'magic_link',
      () => {
        doubles.settings.emailResult = 'unavailable';
      },
      EMAIL,
    ],
  ])('%s : chaque issue dure au moins 2,5 s', async (kind, arrange, email) => {
    // Arrange
    arrange();

    // Act
    await requestEmailLink(doubles.dependencies, TEST_CONTEXT, kind, { email });

    // Assert
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS]);
  });

  it('n’attend que le reste quand l’envoi a déjà pris du temps', async () => {
    // Arrange
    doubles.authProvider.sendPasswordReset.mockImplementation(() => {
      doubles.advanceClock(1200);
      return Promise.resolve('requested');
    });

    // Act
    await requestEmailLink(doubles.dependencies, TEST_CONTEXT, 'password_reset', { email: EMAIL });

    // Assert
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS - 1200]);
  });
});
