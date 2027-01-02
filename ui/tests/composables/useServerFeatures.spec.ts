import { i18n } from '@/boot/i18n';

const mockGetServer = vi.fn();

vi.mock('@/services/server', () => ({
  getServer: (...args: unknown[]) => mockGetServer(...args),
}));

describe('useServerFeatures', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  async function loadComposable() {
    return await import('@/composables/useServerFeatures');
  }

  it('loads server feature flags and exposes reactive feature helpers', async () => {
    mockGetServer.mockResolvedValueOnce({
      configuration: {
        feature: {
          containeractions: true,
          delete: false,
        },
      },
    });

    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });
    await features.loadServerFeatures();

    expect(features.containerActionsEnabled.value).toBe(true);
    expect(features.deleteEnabled.value).toBe(false);
    expect(features.isFeatureEnabled('containeractions')).toBe(true);
    expect(features.isFeatureEnabled('delete')).toBe(false);
    expect(features.featureFlags.value).toEqual({
      containeractions: true,
      delete: false,
    });
    expect(features.containerActionsDisabledReason.value).toBe('');
    expect(features.error.value).toBeNull();
    expect(features.loaded.value).toBe(true);
  });

  it.each([
    ['<title>drydock</title>', 'Home Lab', 'drydock · Home Lab'],
    [
      '<title data-dd-base-title="drydock">drydock · Old Lab</title>',
      'New Lab',
      'drydock · New Lab',
    ],
    ['<title data-dd-base-title="drydock">drydock · Old Lab</title>', undefined, 'drydock'],
    ['<title>Containers · drydock</title>', '', 'Containers · drydock'],
  ])('applies the server instance name %j to the browser title', async (shell, name, expected) => {
    const template = document.createElement('template');
    template.innerHTML = shell;
    const title = template.content.firstElementChild!;
    document.head.append(title);
    mockGetServer.mockResolvedValueOnce({ configuration: { ui: { instancename: name } } });
    try {
      const { loadServerFeatures } = await loadComposable();
      await loadServerFeatures();
      expect(document.title).toBe(expected);
    } finally {
      title.remove();
    }
  });

  it('fails closed when feature configuration cannot be loaded', async () => {
    mockGetServer.mockRejectedValueOnce(new Error('server unavailable'));

    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });
    await features.loadServerFeatures();

    expect(features.containerActionsEnabled.value).toBe(false);
    expect(features.deleteEnabled.value).toBe(false);
    expect(features.containerActionsDisabledReason.value).toBe(
      i18n.global.t('sharedComponents.serverFeatures.actionsDisabledReason'),
    );
    expect(features.featureFlags.value).toEqual({});
    expect(features.error.value).toBe('server unavailable');
    expect(features.loaded.value).toBe(false);
  });

  it('retries loading after a failed fetch succeeds on next attempt', async () => {
    mockGetServer.mockRejectedValueOnce(new Error('401 Unauthorized')).mockResolvedValueOnce({
      configuration: {
        feature: { containeractions: true, delete: true },
      },
    });

    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });

    await features.loadServerFeatures();
    expect(features.loaded.value).toBe(false);
    expect(features.containerActionsEnabled.value).toBe(false);

    await features.loadServerFeatures();
    expect(features.loaded.value).toBe(true);
    expect(features.containerActionsEnabled.value).toBe(true);
    expect(mockGetServer).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent loads and caches the first successful payload', async () => {
    mockGetServer.mockResolvedValueOnce({
      configuration: {
        feature: {
          containeractions: false,
          delete: true,
        },
      },
    });

    const { useServerFeatures } = await loadComposable();
    const first = useServerFeatures({ autoLoad: false });
    const second = useServerFeatures({ autoLoad: false });

    await Promise.all([first.loadServerFeatures(), second.loadServerFeatures()]);
    await first.loadServerFeatures();

    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(first.containerActionsEnabled.value).toBe(false);
    expect(second.deleteEnabled.value).toBe(true);
  });

  it('shares one auto-load request across repeated composable mounts', async () => {
    let resolveServerRequest: ((value: unknown) => void) | null = null;
    mockGetServer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveServerRequest = resolve;
        }),
    );

    const { useServerFeatures } = await loadComposable();
    const first = useServerFeatures();
    const second = useServerFeatures();
    const third = useServerFeatures();

    expect(mockGetServer).toHaveBeenCalledTimes(1);

    resolveServerRequest?.({
      configuration: {
        feature: {
          containeractions: true,
          delete: true,
        },
      },
    });

    await Promise.all([
      first.loadServerFeatures(),
      second.loadServerFeatures(),
      third.loadServerFeatures(),
    ]);

    const fourth = useServerFeatures();
    await fourth.loadServerFeatures();

    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(fourth.containerActionsEnabled.value).toBe(true);
  });

  it('auto-loads by default and fail-closes invalid feature payloads', async () => {
    mockGetServer.mockResolvedValueOnce({
      configuration: {
        feature: 'disabled',
      },
    });

    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures();
    await features.loadServerFeatures();

    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(features.featureFlags.value).toEqual({});
    expect(features.containerActionsEnabled.value).toBe(false);
  });

  it('disables actions and delete with the connectivity reason while offline', async () => {
    mockGetServer.mockResolvedValueOnce({
      configuration: { feature: { containeractions: true, delete: true } },
    });
    const { useServerFeatures } = await loadComposable();
    const { installConnectivityMonitor, useConnectivity } = await import(
      '@/composables/useConnectivity'
    );
    const features = useServerFeatures({ autoLoad: false });
    await features.loadServerFeatures();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({ status: 200 }) as unknown as typeof fetch;
    const uninstall = installConnectivityMonitor();

    try {
      expect(features.containerActionsEnabled.value).toBe(true);
      expect(features.containerActionsDisabledReason.value).toBe('');

      globalThis.dispatchEvent(new Event('offline'));
      expect(features.containerActionsEnabled.value).toBe(false);
      expect(features.deleteEnabled.value).toBe(false);
      expect(features.containerActionsDisabledReason.value).toBe('Unavailable while offline');

      useConnectivity().markServerUnreachable();
      globalThis.dispatchEvent(new Event('online'));
      expect(features.containerActionsDisabledReason.value).toBe(
        'Unavailable while the Drydock server is unreachable',
      );
    } finally {
      uninstall();
      globalThis.fetch = originalFetch;
    }
  });
});
