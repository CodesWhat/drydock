const mockGetSettings = vi.fn();
const mockUpdateSettings = vi.fn();

vi.mock('@/services/settings', () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
  updateSettings: (...args: unknown[]) => mockUpdateSettings(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function load() {
  return import('@/composables/useUpdateMode');
}

describe('useUpdateMode mutants', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('setUpdateMode', () => {
    it('marks saving while the request is in flight and clears it afterwards', async () => {
      const pending = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockUpdateSettings.mockReturnValue(pending.promise);
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      expect(state.saving.value).toBe(false);
      const saving = state.setUpdateMode('auto');
      expect(state.saving.value).toBe(true);
      expect(mockUpdateSettings).toHaveBeenCalledWith({ updateMode: 'auto' });

      pending.resolve({ internetlessMode: false, updateMode: 'auto' });
      await saving;
      expect(state.saving.value).toBe(false);
      expect(state.updateMode.value).toBe('auto');
      expect(state.loaded.value).toBe(true);
      expect(state.error.value).toBeNull();
    });

    it('clears a previous error when a new save starts', async () => {
      mockGetSettings.mockRejectedValueOnce(new Error('boom'));
      const pending = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockUpdateSettings.mockReturnValue(pending.promise);
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });
      await state.loadUpdateMode();
      expect(state.error.value).toBe('boom');

      const saving = state.setUpdateMode('notify');
      expect(state.error.value).toBeNull();
      pending.resolve({ internetlessMode: false, updateMode: 'notify' });
      await saving;
    });

    it('records the error, rethrows, and clears saving on failure', async () => {
      mockUpdateSettings.mockRejectedValueOnce(new Error('nope'));
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      await expect(state.setUpdateMode('auto')).rejects.toThrow('nope');
      expect(state.error.value).toBe('nope');
      expect(state.saving.value).toBe(false);
      expect(state.updateMode.value).toBe('manual');
      expect(state.loaded.value).toBe(false);

      mockUpdateSettings.mockResolvedValueOnce({ internetlessMode: false, updateMode: 'auto' });
      await state.setUpdateMode('auto');
      expect(mockUpdateSettings).toHaveBeenCalledTimes(2);
    });

    it('shares one in-flight save between concurrent callers', async () => {
      const pending = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockUpdateSettings.mockReturnValue(pending.promise);
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      const first = state.setUpdateMode('auto');
      const second = state.setUpdateMode('notify');
      expect(mockUpdateSettings).toHaveBeenCalledTimes(1);
      pending.resolve({ internetlessMode: false, updateMode: 'auto' });
      await Promise.all([first, second]);
      expect(state.updateMode.value).toBe('auto');
    });

    it('discards an older in-flight load that resolves after a save', async () => {
      const load1 = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockGetSettings.mockReturnValue(load1.promise);
      mockUpdateSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      const loading = state.loadUpdateMode();
      await state.setUpdateMode('auto');
      load1.resolve({ internetlessMode: true, updateMode: 'manual' });
      await loading;

      expect(state.updateMode.value).toBe('auto');
      expect(state.internetlessMode.value).toBe(false);
    });

    it('discards an older in-flight load failure that arrives after a save', async () => {
      const load1 = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockGetSettings.mockReturnValue(load1.promise);
      mockUpdateSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      const loading = state.loadUpdateMode();
      await state.setUpdateMode('auto');
      load1.reject(new Error('late failure'));
      await loading;
      expect(state.error.value).toBeNull();
    });

    it('keeps ignoring stale loads after several saves', async () => {
      const load1 = deferred<{ internetlessMode: boolean; updateMode: string }>();
      mockGetSettings.mockReturnValue(load1.promise);
      mockUpdateSettings
        .mockResolvedValueOnce({ internetlessMode: false, updateMode: 'auto' })
        .mockResolvedValueOnce({ internetlessMode: false, updateMode: 'notify' });
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });

      const loading = state.loadUpdateMode();
      await state.setUpdateMode('auto');
      await state.setUpdateMode('notify');
      load1.resolve({ internetlessMode: false, updateMode: 'manual' });
      await loading;
      expect(state.updateMode.value).toBe('notify');
    });
  });

  describe('revalidation listeners', () => {
    function spies() {
      return {
        winAdd: vi.spyOn(window, 'addEventListener'),
        winRemove: vi.spyOn(window, 'removeEventListener'),
        docAdd: vi.spyOn(document, 'addEventListener'),
        docRemove: vi.spyOn(document, 'removeEventListener'),
      };
    }
    const count = (spy: ReturnType<typeof vi.spyOn>, type: string) =>
      spy.mock.calls.filter((call) => call[0] === type).length;

    it('registers listeners once for the first consumer only', async () => {
      const { startUpdateModeRevalidation } = await load();
      const s = spies();
      const stopA = startUpdateModeRevalidation();
      const stopB = startUpdateModeRevalidation();
      expect(count(s.winAdd, 'focus')).toBe(1);
      expect(count(s.docAdd, 'visibilitychange')).toBe(1);
      stopA();
      stopB();
    });

    it('keeps the listeners until the last consumer stops', async () => {
      const { startUpdateModeRevalidation } = await load();
      const s = spies();
      const stopA = startUpdateModeRevalidation();
      const stopB = startUpdateModeRevalidation();

      stopA();
      expect(count(s.winRemove, 'focus')).toBe(0);
      expect(count(s.docRemove, 'visibilitychange')).toBe(0);

      stopB();
      expect(count(s.winRemove, 'focus')).toBe(1);
      expect(count(s.docRemove, 'visibilitychange')).toBe(1);
    });

    it('treats a repeated stop as a no-op so another consumer keeps its listeners', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { startUpdateModeRevalidation } = await load();
      const s = spies();
      const stopA = startUpdateModeRevalidation();
      const stopB = startUpdateModeRevalidation();

      stopA();
      stopA();
      stopA();
      expect(count(s.winRemove, 'focus')).toBe(0);

      window.dispatchEvent(new Event('focus'));
      expect(mockGetSettings).toHaveBeenCalledTimes(1);

      stopB();
      expect(count(s.winRemove, 'focus')).toBe(1);
    });

    it('re-registers after every consumer has stopped', async () => {
      const { startUpdateModeRevalidation } = await load();
      const s = spies();
      startUpdateModeRevalidation()();
      startUpdateModeRevalidation()();
      expect(count(s.winAdd, 'focus')).toBe(2);
      expect(count(s.winRemove, 'focus')).toBe(2);
    });

    it('force-reloads on focus and on becoming visible, but not while hidden', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { startUpdateModeRevalidation, useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });
      await state.loadUpdateMode();
      expect(mockGetSettings).toHaveBeenCalledTimes(1);

      const stop = startUpdateModeRevalidation();
      window.dispatchEvent(new Event('focus'));
      expect(mockGetSettings).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await Promise.resolve();

      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(mockGetSettings).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(mockGetSettings).toHaveBeenCalledTimes(3);
      stop();
    });

    it('stops reacting to focus after the last consumer stops', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { startUpdateModeRevalidation } = await load();
      const stop = startUpdateModeRevalidation();
      stop();
      window.dispatchEvent(new Event('focus'));
      expect(mockGetSettings).not.toHaveBeenCalled();
    });
  });

  describe('useUpdateMode', () => {
    it('starts unloaded, manual, offline-off, idle and error free', async () => {
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });
      expect(state.updateMode.value).toBe('manual');
      expect(state.internetlessMode.value).toBe(false);
      expect(state.loaded.value).toBe(false);
      expect(state.saving.value).toBe(false);
      expect(state.error.value).toBeNull();
    });

    it('registers revalidation only inside an effect scope and stops it on dispose', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { useUpdateMode } = await load();
      const winAdd = vi.spyOn(window, 'addEventListener');
      const winRemove = vi.spyOn(window, 'removeEventListener');
      const names = (spy: typeof winAdd) => spy.mock.calls.filter((c) => c[0] === 'focus').length;

      useUpdateMode({ autoLoad: false });
      expect(names(winAdd)).toBe(0);

      const { effectScope } = await import('vue');
      const scope = effectScope();
      scope.run(() => useUpdateMode({ autoLoad: false }));
      expect(names(winAdd)).toBe(1);
      scope.stop();
      expect(names(winRemove)).toBe(1);
    });

    it('autoloads by default and skips the load with autoLoad false', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { useUpdateMode } = await load();
      useUpdateMode({ autoLoad: false });
      expect(mockGetSettings).not.toHaveBeenCalled();
      useUpdateMode();
      expect(mockGetSettings).toHaveBeenCalledTimes(1);
      useUpdateMode({});
      expect(mockGetSettings).toHaveBeenCalledTimes(1);
    });

    it('does not reload when already loaded unless forced', async () => {
      mockGetSettings.mockResolvedValue({ internetlessMode: false, updateMode: 'auto' });
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });
      await state.loadUpdateMode();
      await state.loadUpdateMode();
      expect(mockGetSettings).toHaveBeenCalledTimes(1);
      await state.loadUpdateMode({ force: true });
      expect(mockGetSettings).toHaveBeenCalledTimes(2);
    });

    it('exposes read-only refs', async () => {
      const { useUpdateMode } = await load();
      const state = useUpdateMode({ autoLoad: false });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      (state.updateMode as { value: string }).value = 'auto';
      (state.saving as { value: boolean }).value = true;
      expect(state.updateMode.value).toBe('manual');
      expect(state.saving.value).toBe(false);
      warn.mockRestore();
    });
  });
});
