import { nextTick } from 'vue';
import { setTestPreferences } from '../helpers/preferences';

const ALL_CLASSES = [
  'dd-font-ibm-plex-mono',
  'dd-font-jetbrains-mono',
  'dd-font-source-code-pro',
  'dd-font-inconsolata',
  'dd-font-commit-mono',
  'dd-font-comic-mono',
];

const FULL_WEIGHTS = [300, 400, 500, 600, 700];

async function loadModule() {
  const mod = await import('@/composables/useFont');
  return { mod, font: mod.useFont() };
}

function linksFor(id: string): HTMLLinkElement[] {
  return Array.from(document.querySelectorAll<HTMLLinkElement>(`link[data-font="${id}"]`));
}

function settle(links: HTMLLinkElement[]) {
  for (const link of links) {
    link.onload?.(new Event('load'));
  }
}

describe('useFont mutation guards', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    for (const link of document.querySelectorAll('link[data-font]')) {
      link.remove();
    }
    document.documentElement.classList.remove(...ALL_CLASSES);
  });

  it('exposes the exact font table', async () => {
    const { font } = await loadModule();
    expect(font.fontOptions).toEqual([
      {
        id: 'ibm-plex-mono',
        label: 'IBM Plex Mono',
        family: '"IBM Plex Mono", monospace',
        weights: FULL_WEIGHTS,
        bundled: true,
      },
      {
        id: 'jetbrains-mono',
        label: 'JetBrains Mono',
        family: '"JetBrains Mono", monospace',
        weights: FULL_WEIGHTS,
        bundled: false,
      },
      {
        id: 'source-code-pro',
        label: 'Source Code Pro',
        family: '"Source Code Pro", monospace',
        weights: FULL_WEIGHTS,
        bundled: false,
      },
      {
        id: 'inconsolata',
        label: 'Inconsolata',
        family: '"Inconsolata", monospace',
        weights: FULL_WEIGHTS,
        bundled: false,
      },
      {
        id: 'commit-mono',
        label: 'Commit Mono',
        family: '"Commit Mono", monospace',
        weights: [400],
        bundled: false,
      },
      {
        id: 'comic-mono',
        label: 'Comic Mono',
        family: '"Comic Mono", monospace',
        weights: [400],
        bundled: false,
      },
    ]);
  });

  it('starts with fontLoading false', async () => {
    const { font } = await loadModule();
    expect(font.fontLoading.value).toBe(false);
  });

  describe('activeFont', () => {
    it('falls back to the default for an unknown string set at runtime', async () => {
      const { font } = await loadModule();
      const { preferences } = await import('@/preferences/store');
      (preferences.font as { family: string }).family = 'comic-sans-ms';
      expect(font.activeFont.value).toBe('ibm-plex-mono');
    });

    it('swaps the root class when the preference changes', async () => {
      const { font } = await loadModule();
      const { preferences } = await import('@/preferences/store');
      const root = document.documentElement;
      expect(root.classList.contains('dd-font-ibm-plex-mono')).toBe(true);

      preferences.font.family = 'jetbrains-mono';
      await nextTick();
      expect(font.activeFont.value).toBe('jetbrains-mono');
      expect(root.classList.contains('dd-font-jetbrains-mono')).toBe(true);
      expect(root.classList.contains('dd-font-ibm-plex-mono')).toBe(false);
    });
  });

  describe('applyFont', () => {
    it('leaves exactly one font class on the root', async () => {
      const { font } = await loadModule();
      const root = document.documentElement;
      font.applyFont('jetbrains-mono');
      font.applyFont('comic-mono');
      const present = ALL_CLASSES.filter((name) => root.classList.contains(name));
      expect(present).toEqual(['dd-font-comic-mono']);
    });
  });

  describe('loadFont', () => {
    it('does not inject links for an already loaded font', async () => {
      const { font } = await loadModule();
      await expect(font.loadFont('ibm-plex-mono')).resolves.toBeUndefined();
      expect(document.querySelectorAll('link[data-font]')).toHaveLength(0);
      expect(font.fontLoading.value).toBe(false);
    });

    it('ignores an unknown font id', async () => {
      const { font } = await loadModule();
      await expect(font.loadFont('nope' as never)).resolves.toBeUndefined();
      expect(document.querySelectorAll('link[data-font]')).toHaveLength(0);
      expect(font.fontLoading.value).toBe(false);
    });

    it('injects one stylesheet link per weight and reports loading until they settle', async () => {
      const { font } = await loadModule();
      const pending = font.loadFont('jetbrains-mono');

      const links = linksFor('jetbrains-mono');
      expect(links).toHaveLength(5);
      expect(links.map((link) => link.rel)).toEqual(Array(5).fill('stylesheet'));
      expect(links.map((link) => link.getAttribute('href'))).toEqual(
        FULL_WEIGHTS.map((weight) => `/fonts/jetbrains-mono/${weight}.css`),
      );
      expect(font.fontLoading.value).toBe(true);
      expect(font.isFontLoaded('jetbrains-mono')).toBe(false);

      settle(links);
      await pending;

      expect(font.fontLoading.value).toBe(false);
      expect(font.isFontLoaded('jetbrains-mono')).toBe(true);
    });

    it('injects a single link for a single-weight font', async () => {
      const { font } = await loadModule();
      const pending = font.loadFont('comic-mono');
      const links = linksFor('comic-mono');
      expect(links.map((link) => link.getAttribute('href'))).toEqual(['/fonts/comic-mono/400.css']);
      settle(links);
      await pending;
    });

    it('shares one in-flight load between concurrent callers', async () => {
      const { font } = await loadModule();
      const first = font.loadFont('inconsolata');
      const second = font.loadFont('inconsolata');
      expect(linksFor('inconsolata')).toHaveLength(5);
      settle(linksFor('inconsolata'));
      await Promise.all([first, second]);
    });

    it('rejects with the failing weight, stops loading and allows a retry', async () => {
      const { font } = await loadModule();
      const pending = font.loadFont('commit-mono');
      const [link] = linksFor('commit-mono');
      link.onerror?.(new Event('error'));

      await expect(pending).rejects.toThrow('Failed to load font commit-mono weight 400');
      expect(font.fontLoading.value).toBe(false);
      expect(font.isFontLoaded('commit-mono')).toBe(false);

      const retry = font.loadFont('commit-mono');
      expect(linksFor('commit-mono')).toHaveLength(2);
      settle(linksFor('commit-mono'));
      await retry;
      expect(font.isFontLoaded('commit-mono')).toBe(true);
    });
  });

  describe('setFont', () => {
    it('loads the font before switching the preference', async () => {
      const { font } = await loadModule();
      const { preferences } = await import('@/preferences/store');
      const pending = font.setFont('comic-mono');
      expect(preferences.font.family).not.toBe('comic-mono');
      settle(linksFor('comic-mono'));
      await pending;
      expect(preferences.font.family).toBe('comic-mono');
      await nextTick();
      expect(document.documentElement.classList.contains('dd-font-comic-mono')).toBe(true);
    });
  });

  describe('startup', () => {
    it('lazy-loads a saved non-bundled font on import', async () => {
      setTestPreferences({ font: { family: 'source-code-pro' } });
      const { font } = await loadModule();
      expect(linksFor('source-code-pro')).toHaveLength(5);
      expect(font.fontLoading.value).toBe(true);
      settle(linksFor('source-code-pro'));
    });

    it('does not inject links for the bundled default on import', async () => {
      await loadModule();
      expect(document.querySelectorAll('link[data-font]')).toHaveLength(0);
    });
  });
});
