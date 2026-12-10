import { i18n } from '@/boot/i18n';

const mockGetServer = vi.fn();

vi.mock('@/services/server', () => ({
  getServer: (...args: unknown[]) => mockGetServer(...args),
}));

describe('useServerFeatures mutation guards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  async function loadComposable() {
    return await import('@/composables/useServerFeatures');
  }

  it('starts idle: not loading, not loaded, no error', async () => {
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });
    expect(features.loading.value).toBe(false);
    expect(features.loaded.value).toBe(false);
    expect(features.error.value).toBeNull();
  });

  it('is loading while the request is in flight and idle once it settles', async () => {
    let resolveServer: (value: unknown) => void = () => {};
    mockGetServer.mockReturnValueOnce(new Promise((resolve) => (resolveServer = resolve)));
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });

    const pending = features.loadServerFeatures();
    expect(features.loading.value).toBe(true);

    resolveServer({ configuration: { feature: { delete: true } } });
    await pending;
    expect(features.loading.value).toBe(false);
    expect(features.loaded.value).toBe(true);
  });

  it('clears the loading flag after a failed request', async () => {
    mockGetServer.mockRejectedValueOnce(new Error('down'));
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });

    await features.loadServerFeatures();
    expect(features.loading.value).toBe(false);
    expect(features.loaded.value).toBe(false);
    expect(features.error.value).toBe('down');
  });

  it('uses the translated fallback when the failure carries no message', async () => {
    mockGetServer.mockRejectedValueOnce(undefined);
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });

    await features.loadServerFeatures();
    const expected = i18n.global.t('sharedComponents.serverFeatures.loadFailed');
    expect(expected).not.toBe('');
    expect(features.error.value).toBe(expected);
  });

  it.each([
    ['no server payload', undefined],
    ['a payload without configuration', {}],
    ['a configuration without features', { configuration: {} }],
  ])('treats %s as no features, not as a failure', async (_label, payload) => {
    mockGetServer.mockResolvedValueOnce(payload);
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });

    await features.loadServerFeatures();
    expect(features.error.value).toBeNull();
    expect(features.loaded.value).toBe(true);
    expect(features.featureFlags.value).toEqual({});
  });

  it('does not fetch when autoLoad is false', async () => {
    const { useServerFeatures } = await loadComposable();
    const features = useServerFeatures({ autoLoad: false });
    await Promise.resolve();

    expect(mockGetServer).not.toHaveBeenCalled();
    expect(features.loading.value).toBe(false);
  });

  it('fetches once on creation by default and shares the request between consumers', async () => {
    mockGetServer.mockResolvedValue({ configuration: { feature: { containeractions: true } } });
    const { useServerFeatures } = await loadComposable();

    const first = useServerFeatures();
    useServerFeatures();
    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(first.loading.value).toBe(true);

    await first.loadServerFeatures();
    expect(first.isFeatureEnabled('containeractions')).toBe(true);

    useServerFeatures();
    expect(mockGetServer).toHaveBeenCalledTimes(1);
  });
});
