import { setTestPreferences } from '../helpers/preferences';

type ChangeListener = (event: { matches: boolean }) => void;

function stubMatchMedia(matches: boolean) {
  const listeners: ChangeListener[] = [];
  const matchMedia = vi.fn((_query: string) => ({
    matches,
    addEventListener: (_type: string, listener: ChangeListener) => listeners.push(listener),
  }));
  vi.stubGlobal('matchMedia', matchMedia);
  return { matchMedia, listeners };
}

type ViewTransitionDocument = Document & { startViewTransition?: unknown };

function setStartViewTransition(value: unknown) {
  Object.defineProperty(document, 'startViewTransition', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('useTheme mutants', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    document.documentElement.className = '';
    document.documentElement.removeAttribute('style');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (document as ViewTransitionDocument).startViewTransition;
  });

  async function loadUseTheme() {
    const mod = await import('@/theme/useTheme');
    return mod.useTheme();
  }

  describe('system preference', () => {
    it('asks matchMedia for the dark color scheme and seeds the system value from it', async () => {
      const { matchMedia } = stubMatchMedia(false);
      setTestPreferences({ theme: { variant: 'system' } });
      const { resolvedVariant, isDark } = await loadUseTheme();
      expect(matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)');
      expect(matchMedia).toHaveBeenCalledTimes(2);
      for (const call of matchMedia.mock.calls)
        expect(call[0]).toBe('(prefers-color-scheme: dark)');
      expect(resolvedVariant.value).toBe('light');
      expect(isDark.value).toBe(false);
      expect(document.documentElement.classList.contains('light')).toBe(true);
    });

    it('defaults to dark in system mode when matchMedia is unavailable', async () => {
      vi.stubGlobal('matchMedia', undefined);
      setTestPreferences({ theme: { variant: 'system' } });
      const { resolvedVariant, isDark } = await loadUseTheme();
      expect(resolvedVariant.value).toBe('dark');
      expect(isDark.value).toBe(true);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it('seeds dark when the system prefers dark', async () => {
      stubMatchMedia(true);
      setTestPreferences({ theme: { variant: 'system' } });
      const { resolvedVariant } = await loadUseTheme();
      expect(resolvedVariant.value).toBe('dark');
    });

    it('uses a view transition for a system change only in system mode', async () => {
      const { listeners } = stubMatchMedia(true);
      const finished = Promise.resolve();
      const start = vi.fn((callback: () => void) => {
        callback();
        return { finished };
      });
      setStartViewTransition(start);
      setTestPreferences({ theme: { variant: 'system' } });
      const { resolvedVariant } = await loadUseTheme();
      expect(listeners).toHaveLength(1);

      listeners[0]({ matches: false });
      expect(start).toHaveBeenCalledTimes(1);
      expect(resolvedVariant.value).toBe('light');
      await finished;
    });

    it('updates the system value without a transition when a fixed variant is chosen', async () => {
      const { listeners } = stubMatchMedia(true);
      const start = vi.fn(() => ({ finished: Promise.resolve() }));
      setStartViewTransition(start);
      setTestPreferences({ theme: { variant: 'dark' } });
      const { resolvedVariant, setThemeVariant } = await loadUseTheme();

      listeners[0]({ matches: false });
      expect(start).not.toHaveBeenCalled();
      expect(resolvedVariant.value).toBe('dark');

      setThemeVariant('system');
      expect(resolvedVariant.value).toBe('light');
      expect(document.documentElement.classList.contains('light')).toBe(true);
    });
  });

  describe('class application', () => {
    it('strips stale theme and variant classes, collapses whitespace and trims', async () => {
      stubMatchMedia(true);
      document.documentElement.className =
        '  theme-github-extra  keep   dark  darkness  other light lighten  ';
      await loadUseTheme();
      expect(document.documentElement.className).toBe('keep darkness other lighten dark');
    });

    it('adds a theme class for non-default families and none for one-dark', async () => {
      stubMatchMedia(true);
      setTestPreferences({ theme: { family: 'dracula', variant: 'light' } });
      document.documentElement.className = 'theme-nord dark';
      await loadUseTheme();
      expect(document.documentElement.className).toBe('theme-dracula light');
    });

    it('does not add a theme class for the default family', async () => {
      stubMatchMedia(true);
      document.documentElement.className = 'theme-nord';
      await loadUseTheme();
      expect(document.documentElement.className).toBe('dark');
    });

    it('re-applies classes when a preference changes directly', async () => {
      stubMatchMedia(true);
      const { setThemeFamily, setThemeVariant } = await loadUseTheme();
      setThemeFamily('dracula');
      setThemeVariant('light');
      expect(document.documentElement.className).toBe('theme-dracula light');
      setThemeFamily('one-dark');
      expect(document.documentElement.className).toBe('light');
    });
  });

  describe('toggleVariant', () => {
    it.each([
      ['dark', 'light'],
      ['light', 'system'],
      ['system', 'dark'],
    ] as const)('cycles %s -> %s', async (from, to) => {
      stubMatchMedia(true);
      setTestPreferences({ theme: { variant: from } });
      const { themeVariant, toggleVariant } = await loadUseTheme();
      expect(themeVariant.value).toBe(from);
      toggleVariant();
      expect(themeVariant.value).toBe(to);
    });

    it('treats an unknown stored variant as the final branch and resets to dark', async () => {
      stubMatchMedia(true);
      const { themeVariant, toggleVariant } = await loadUseTheme();
      const { preferences } = await import('@/preferences/store');
      (preferences.theme as Record<string, unknown>).variant = 'midnight';
      toggleVariant();
      expect(preferences.theme.variant).toBe('dark');
      expect(themeVariant.value).toBe('dark');
    });
  });

  describe('transitionTheme', () => {
    function deferredTransition() {
      let release!: () => void;
      let reject!: (reason: unknown) => void;
      const finished = new Promise<void>((resolve, rej) => {
        release = resolve;
        reject = rej;
      });
      let callback: (() => void) | undefined;
      const start = vi.fn((cb: () => void) => {
        callback = cb;
        return { finished };
      });
      setStartViewTransition(start);
      return { start, run: () => callback?.(), release, reject };
    }

    it('holds back class updates while a transition is running and applies them in the callback', async () => {
      stubMatchMedia(true);
      const { setThemeVariant, setThemeFamily, transitionTheme } = await loadUseTheme();
      const html = document.documentElement;
      expect(html.classList.contains('dark')).toBe(true);

      const transition = deferredTransition();
      const pending = transitionTheme(() => {});
      expect(html.classList.contains('dd-transitioning')).toBe(true);

      setThemeVariant('light');
      setThemeFamily('dracula');
      expect(html.classList.contains('dark')).toBe(true);
      expect(html.classList.contains('light')).toBe(false);
      expect(html.classList.contains('theme-dracula')).toBe(false);

      transition.run();
      expect(html.classList.contains('light')).toBe(true);
      expect(html.classList.contains('dark')).toBe(false);
      expect(html.classList.contains('theme-dracula')).toBe(true);

      transition.release();
      await pending;
    });

    it('resumes immediate class updates after the transition finishes', async () => {
      stubMatchMedia(true);
      const { setThemeVariant, transitionTheme } = await loadUseTheme();
      const html = document.documentElement;
      const transition = deferredTransition();
      const pending = transitionTheme(() => setThemeVariant('light'));
      transition.run();
      transition.release();
      await pending;

      expect(html.classList.contains('dd-transitioning')).toBe(false);
      setThemeVariant('dark');
      expect(html.classList.contains('dark')).toBe(true);
      expect(html.classList.contains('light')).toBe(false);
    });

    it('resumes immediate class updates after an aborted transition', async () => {
      stubMatchMedia(true);
      const { setThemeVariant, transitionTheme } = await loadUseTheme();
      const html = document.documentElement;
      const transition = deferredTransition();
      const pending = transitionTheme(() => {});
      transition.reject(new Error('aborted'));
      await pending;

      setThemeVariant('light');
      expect(html.classList.contains('light')).toBe(true);
      expect(html.classList.contains('dd-transitioning')).toBe(false);
    });

    it('sets the reveal origin from the pointer or the centre and clears it afterwards', async () => {
      stubMatchMedia(true);
      const { transitionTheme } = await loadUseTheme();
      const root = document.documentElement;

      const withPointer = deferredTransition();
      const first = transitionTheme(() => {}, { clientX: 12, clientY: 34 } as MouseEvent);
      expect(root.style.getPropertyValue('--dd-transition-x')).toBe('12px');
      expect(root.style.getPropertyValue('--dd-transition-y')).toBe('34px');
      withPointer.release();
      await first;
      expect(root.style.getPropertyValue('--dd-transition-x')).toBe('');
      expect(root.style.getPropertyValue('--dd-transition-y')).toBe('');

      const centred = deferredTransition();
      const second = transitionTheme(() => {});
      expect(root.style.getPropertyValue('--dd-transition-x')).toBe('50%');
      expect(root.style.getPropertyValue('--dd-transition-y')).toBe('50%');
      centred.release();
      await second;
    });

    it('applies the change directly when view transitions are unavailable', async () => {
      stubMatchMedia(true);
      const { setThemeVariant, transitionTheme } = await loadUseTheme();
      const change = vi.fn(() => setThemeVariant('light'));
      await transitionTheme(change);
      expect(change).toHaveBeenCalledTimes(1);
      expect(document.documentElement.classList.contains('light')).toBe(true);
      expect(document.documentElement.classList.contains('dd-transitioning')).toBe(false);
    });
  });
});
