/**
 * Tests de l'installation sur l'écran d'accueil (ADR 0029, D4) : choix des
 * consignes selon le navigateur, capture et usage unique de l'événement
 * `beforeinstallprompt`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_AS_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID_FIREFOX = 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0';

describe('chooseInstallMode', () => {
  it('ne propose rien quand l’application est déjà ouverte depuis l’écran d’accueil', async () => {
    const { chooseInstallMode } = await import('./install-prompt');
    expect(
      chooseInstallMode({
        standalone: true,
        promptAvailable: true,
        userAgent: IPHONE,
        maxTouchPoints: 5,
      }),
    ).toBe('installed');
  });

  it('propose le bouton direct dès que l’événement d’installation est disponible', async () => {
    const { chooseInstallMode } = await import('./install-prompt');
    expect(
      chooseInstallMode({
        standalone: false,
        promptAvailable: true,
        userAgent: ANDROID_FIREFOX,
        maxTouchPoints: 5,
      }),
    ).toBe('prompt');
  });

  it('donne les étapes de Safari sur iPhone et sur un iPad qui s’annonce comme un Mac', async () => {
    const { chooseInstallMode } = await import('./install-prompt');
    const base = { standalone: false, promptAvailable: false };
    expect(chooseInstallMode({ ...base, userAgent: IPHONE, maxTouchPoints: 5 })).toBe('ios');
    expect(chooseInstallMode({ ...base, userAgent: IPAD_AS_MAC, maxTouchPoints: 5 })).toBe('ios');
    // Un vrai Mac (sans écran tactile) n'est pas un iPad.
    expect(chooseInstallMode({ ...base, userAgent: IPAD_AS_MAC, maxTouchPoints: 0 })).toBe('menu');
  });

  it('donne les étapes du menu du navigateur ailleurs', async () => {
    const { chooseInstallMode } = await import('./install-prompt');
    expect(
      chooseInstallMode({
        standalone: false,
        promptAvailable: false,
        userAgent: ANDROID_FIREFOX,
        maxTouchPoints: 5,
      }),
    ).toBe('menu');
  });
});

describe('capture de l’événement d’installation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /**
   * Fabrique un faux `beforeinstallprompt`.
   *
   * @param outcome - Choix simulé de l'utilisateur.
   * @returns L'événement et l'espion de `prompt`.
   */
  function fakePromptEvent(outcome: 'accepted' | 'dismissed') {
    const event = new Event('beforeinstallprompt', { cancelable: true });
    const prompt = vi.fn(() => Promise.resolve());
    Object.assign(event, { prompt, userChoice: Promise.resolve({ outcome }) });
    return { event, prompt };
  }

  it('garde l’événement (bandeau automatique empêché) et ne s’en sert qu’une fois', async () => {
    // Arrange : une « fenêtre » minimale, module neuf.
    vi.stubGlobal('window', new EventTarget());
    const store = await import('./install-prompt');
    const listener = vi.fn();
    store.subscribeInstallPrompt(listener);
    store.startInstallPromptCapture();
    const { event, prompt } = fakePromptEvent('accepted');

    // Act
    window.dispatchEvent(event);

    // Assert : gardé, bandeau du navigateur empêché, abonnés prévenus.
    expect(event.defaultPrevented).toBe(true);
    expect(store.installPromptSnapshot()).toBe(event);
    expect(listener).toHaveBeenCalled();
    await expect(store.promptInstall()).resolves.toBe(true);
    expect(prompt).toHaveBeenCalledOnce();
    // Un événement ne sert qu'une fois.
    expect(store.installPromptSnapshot()).toBeNull();
    await expect(store.promptInstall()).resolves.toBe(false);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('rend « refusé » quand l’utilisateur ferme la fenêtre, et oublie l’événement', async () => {
    vi.stubGlobal('window', new EventTarget());
    const store = await import('./install-prompt');
    store.startInstallPromptCapture();
    const { event } = fakePromptEvent('dismissed');
    window.dispatchEvent(event);

    await expect(store.promptInstall()).resolves.toBe(false);
    expect(store.installPromptSnapshot()).toBeNull();
  });

  it('après « appinstalled », plus rien n’est proposé', async () => {
    vi.stubGlobal('window', new EventTarget());
    const store = await import('./install-prompt');
    store.startInstallPromptCapture();
    window.dispatchEvent(fakePromptEvent('accepted').event);

    window.dispatchEvent(new Event('appinstalled'));

    expect(store.installPromptSnapshot()).toBeNull();
    expect(store.installedDuringVisit()).toBe(true);
  });
});
