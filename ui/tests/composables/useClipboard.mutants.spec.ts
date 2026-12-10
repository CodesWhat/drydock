describe('useClipboard mutation guards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'execCommand');
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  async function load() {
    return await import('@/composables/useClipboard');
  }

  function noAsyncClipboard() {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  }

  it('only clears a pending reset timer when one is actually pending', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { useClipboard } = await load();
    const { copyToClipboard } = useClipboard();

    await copyToClipboard('first');
    expect(clearSpy).not.toHaveBeenCalled();

    await copyToClipboard('second');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy.mock.calls[0][0]).toBeTruthy();

    vi.advanceTimersByTime(1500);
    await copyToClipboard('third');
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('does not touch the DOM when execCommand is unavailable', async () => {
    noAsyncClipboard();
    Reflect.deleteProperty(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', { value: undefined, configurable: true });
    const appendSpy = vi.spyOn(document.body, 'appendChild');
    const createSpy = vi.spyOn(document, 'createElement');
    const { writeToClipboard } = await load();

    await expect(writeToClipboard('text')).resolves.toBe(false);
    expect(createSpy).not.toHaveBeenCalled();
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('copies through a hidden, read-only, off-screen textarea', async () => {
    noAsyncClipboard();
    let seen: HTMLTextAreaElement | null = null;
    let snapshot: Record<string, string | null> = {};
    document.execCommand = vi.fn(() => {
      seen = document.querySelector('textarea');
      snapshot = {
        value: seen?.value ?? null,
        readonly: seen?.getAttribute('readonly') ?? null,
        position: seen?.style.position ?? null,
        top: seen?.style.top ?? null,
        left: seen?.style.left ?? null,
        opacity: seen?.style.opacity ?? null,
      };
      return true;
    });
    const { writeToClipboard } = await load();

    await expect(writeToClipboard('payload')).resolves.toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(snapshot).toEqual({
      value: 'payload',
      readonly: '',
      position: 'fixed',
      top: '-9999px',
      left: '-9999px',
      opacity: '0',
    });
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('returns false and cleans up when execCommand reports failure', async () => {
    noAsyncClipboard();
    document.execCommand = vi.fn(() => false);
    const { writeToClipboard } = await load();

    await expect(writeToClipboard('x')).resolves.toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('returns false and cleans up when execCommand throws', async () => {
    noAsyncClipboard();
    document.execCommand = vi.fn(() => {
      throw new Error('denied');
    });
    const { writeToClipboard } = await load();

    await expect(writeToClipboard('x')).resolves.toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
  });
});
