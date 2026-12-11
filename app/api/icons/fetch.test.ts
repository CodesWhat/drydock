const {
  mockAxiosGet,
  mockIsCachedIconUsable,
  mockWriteIconAtomically,
  mockEnforceIconCacheLimits,
  mockGetIconInFlightTimeoutMs,
} = vi.hoisted(() => ({
  mockAxiosGet: vi.fn(),
  mockIsCachedIconUsable: vi.fn(),
  mockWriteIconAtomically: vi.fn(),
  mockEnforceIconCacheLimits: vi.fn(),
  mockGetIconInFlightTimeoutMs: vi.fn(() => 15_000),
}));

vi.mock('axios', () => ({
  default: {
    get: mockAxiosGet,
  },
}));

vi.mock('./storage.js', () => ({
  isCachedIconUsable: mockIsCachedIconUsable,
  writeIconAtomically: mockWriteIconAtomically,
  enforceIconCacheLimits: mockEnforceIconCacheLimits,
}));

vi.mock('./settings.js', async () => {
  const actual = await vi.importActual<typeof import('./settings.js')>('./settings.js');
  return {
    ...actual,
    getIconInFlightTimeoutMs: mockGetIconInFlightTimeoutMs,
  };
});

import { clearInFlightIconFetchesForTests, fetchAndCacheIconOnce } from './fetch.js';
import { providers } from './providers.js';

describe('icons/fetch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
    clearInFlightIconFetchesForTests();
    mockGetIconInFlightTimeoutMs.mockReturnValue(15_000);
    mockIsCachedIconUsable.mockResolvedValue(false);
    mockWriteIconAtomically.mockResolvedValue(undefined);
    mockEnforceIconCacheLimits.mockResolvedValue(undefined);
    mockAxiosGet.mockResolvedValue({ data: Buffer.from('<svg />') });
    delete (providers as Record<string, unknown>).custom;
  });

  test('skips upstream fetch when cached icon is already usable', async () => {
    mockIsCachedIconUsable.mockResolvedValue(true);

    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker',
      cachePath: '/store/icons/simple/docker.svg',
    });

    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockWriteIconAtomically).not.toHaveBeenCalled();
    expect(mockEnforceIconCacheLimits).not.toHaveBeenCalled();
  });

  test('fetches upstream icon, writes atomically, and enforces cache limits', async () => {
    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker',
      cachePath: '/store/icons/simple/docker.svg',
    });

    expect(mockAxiosGet).toHaveBeenCalledWith(
      'https://cdn.jsdelivr.net/npm/simple-icons@16.21.0/icons/docker.svg',
      {
        responseType: 'arraybuffer',
        timeout: 10000,
        maxContentLength: 2 * 1024 * 1024,
        maxBodyLength: 2 * 1024 * 1024,
      },
    );
    expect(mockWriteIconAtomically).toHaveBeenCalledWith(
      '/store/icons/simple/docker.svg',
      expect.any(Buffer),
    );
    expect(mockEnforceIconCacheLimits).toHaveBeenCalledWith({
      protectedPath: '/store/icons/simple/docker.svg',
    });
  });

  test('rejects upstream payload when png bytes are invalid', async () => {
    mockAxiosGet.mockResolvedValue({ data: Buffer.from('not-a-png') });

    await expect(
      fetchAndCacheIconOnce({
        provider: 'homarr',
        slug: 'docker',
        cachePath: '/store/icons/homarr/docker.png',
      }),
    ).rejects.toThrow(/expected png bytes/i);

    expect(mockWriteIconAtomically).not.toHaveBeenCalled();
    expect(mockEnforceIconCacheLimits).not.toHaveBeenCalled();
  });

  test('accepts png payloads with a valid png signature', async () => {
    const validPngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    mockAxiosGet.mockResolvedValue({ data: validPngPayload });

    await fetchAndCacheIconOnce({
      provider: 'homarr',
      slug: 'valid-png',
      cachePath: '/store/icons/homarr/valid-png.png',
    });

    expect(mockWriteIconAtomically).toHaveBeenCalledWith(
      '/store/icons/homarr/valid-png.png',
      validPngPayload,
    );
  });

  test('rejects upstream payload when icon size exceeds limit', async () => {
    mockAxiosGet.mockResolvedValue({ data: Buffer.alloc(2 * 1024 * 1024 + 1, 0x41) });

    await expect(
      fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'oversize',
        cachePath: '/store/icons/simple/oversize.svg',
      }),
    ).rejects.toThrow(/size is out of bounds/i);

    expect(mockWriteIconAtomically).not.toHaveBeenCalled();
    expect(mockEnforceIconCacheLimits).not.toHaveBeenCalled();
  });

  test('accepts XML-prefixed svg payloads', async () => {
    mockAxiosGet.mockResolvedValue({
      data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?><svg viewBox="0 0 1 1"></svg>'),
    });

    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'xml-svg',
      cachePath: '/store/icons/simple/xml-svg.svg',
    });

    expect(mockWriteIconAtomically).toHaveBeenCalledWith(
      '/store/icons/simple/xml-svg.svg',
      expect.any(Buffer),
    );
  });

  test('sanitizes active content from upstream svg payloads before caching', async () => {
    mockAxiosGet.mockResolvedValue({
      data: Buffer.from(
        '<svg viewBox="0 0 1 1" onload="alert(1)"><script>alert(1)</script><path d="M0 0h1v1z" onclick="alert(1)" /></svg>',
      ),
    });

    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'unsafe-svg',
      cachePath: '/store/icons/simple/unsafe-svg.svg',
    });

    const cachedPayload = mockWriteIconAtomically.mock.calls[0]?.[1] as Buffer;
    const cachedSvg = cachedPayload.toString('utf8');
    expect(cachedSvg).toContain('<svg');
    expect(cachedSvg).toContain('<path');
    expect(cachedSvg).not.toContain('<script');
    expect(cachedSvg).not.toContain('onload');
    expect(cachedSvg).not.toContain('onclick');
  });

  test('rejects upstream payload when response cannot be converted to a buffer', async () => {
    mockAxiosGet.mockResolvedValue({ data: Symbol('not-binary') });

    await expect(
      fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'bad-buffer',
        cachePath: '/store/icons/simple/bad-buffer.svg',
      }),
    ).rejects.toThrow(/not binary/i);
  });

  test('rejects upstream payload when svg bytes are invalid', async () => {
    mockAxiosGet.mockResolvedValue({ data: Buffer.from('not-an-svg') });

    await expect(
      fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'invalid-svg',
        cachePath: '/store/icons/simple/invalid-svg.svg',
      }),
    ).rejects.toThrow(/expected svg bytes/i);
  });

  test('rejects upstream payload for unsupported provider extension', async () => {
    (
      providers as unknown as Record<string, { extension: string; url: (slug: string) => string }>
    ).custom = {
      extension: 'gif',
      url: (slug: string) => `https://example.invalid/${slug}.gif`,
    };

    await expect(
      fetchAndCacheIconOnce({
        provider: 'custom',
        slug: 'unsupported',
        cachePath: '/store/icons/custom/unsupported.gif',
      }),
    ).rejects.toThrow(/unsupported icon extension/i);

    expect(mockWriteIconAtomically).not.toHaveBeenCalled();
  });

  test('deduplicates concurrent fetches for the same provider and slug', async () => {
    let resolveFetch: ((value: { data: Buffer }) => void) | undefined;
    mockAxiosGet.mockReturnValue(
      new Promise<{ data: Buffer }>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const firstPromise = fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker-dedupe',
      cachePath: '/store/icons/simple/docker-dedupe.svg',
    });
    const secondPromise = fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker-dedupe',
      cachePath: '/store/icons/simple/docker-dedupe.svg',
    });

    expect(firstPromise).toBe(secondPromise);
    await vi.waitFor(() => {
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    resolveFetch?.({ data: Buffer.from('<svg />') });
    await Promise.all([firstPromise, secondPromise]);
  });

  test('releases in-flight lock after request completes', async () => {
    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker-release',
      cachePath: '/store/icons/simple/docker-release.svg',
    });
    await fetchAndCacheIconOnce({
      provider: 'simple',
      slug: 'docker-release',
      cachePath: '/store/icons/simple/docker-release.svg',
    });

    expect(mockAxiosGet).toHaveBeenCalledTimes(2);
  });

  test('times out fetches and allows a later retry for the same icon', async () => {
    vi.useFakeTimers();
    mockGetIconInFlightTimeoutMs.mockReturnValue(20);
    mockAxiosGet
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({ data: Buffer.from('<svg />') });

    const request = {
      provider: 'simple',
      slug: 'docker-timeout',
      cachePath: '/store/icons/simple/docker-timeout.svg',
    } as const;

    const firstPromise = fetchAndCacheIconOnce(request);
    const secondPromise = fetchAndCacheIconOnce(request);

    expect(firstPromise).toBe(secondPromise);
    void secondPromise.catch(() => {});
    await vi.waitFor(() => {
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    const timeoutErrorPromise = firstPromise.catch((error) => error as Error);
    await vi.advanceTimersByTimeAsync(25);
    const timeoutError = await timeoutErrorPromise;

    expect(timeoutError.message).toBe('Icon fetch timed out after 20ms');

    await fetchAndCacheIconOnce(request);

    expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    expect(mockWriteIconAtomically).toHaveBeenCalledTimes(1);
  });

  describe('payload validation edges', () => {
    const fetchSvg = (slug: string) =>
      fetchAndCacheIconOnce({
        provider: 'simple',
        slug,
        cachePath: `/store/icons/simple/${slug}.svg`,
      });

    test('accepts an svg payload that starts with a byte order mark', async () => {
      mockAxiosGet.mockResolvedValue({ data: Buffer.from('\uFEFF<svg viewBox="0 0 1 1"></svg>') });

      await fetchSvg('bom');

      expect(mockWriteIconAtomically).toHaveBeenCalledTimes(1);
    });

    test('rejects a payload with a byte order mark inside the svg tag name', async () => {
      mockAxiosGet.mockResolvedValue({ data: Buffer.from('<\uFEFFsvg></svg>') });

      await expect(fetchSvg('inner-bom')).rejects.toThrow(/expected svg bytes/i);
    });

    test('rejects an svg tag that is not at the start of a non-xml payload', async () => {
      mockAxiosGet.mockResolvedValue({ data: Buffer.from('hello <svg></svg>') });

      await expect(fetchSvg('leading-text')).rejects.toThrow(/expected svg bytes/i);
    });

    test('rejects an xml prolog with no svg element', async () => {
      mockAxiosGet.mockResolvedValue({ data: Buffer.from('<?xml version="1.0"?><html></html>') });

      await expect(fetchSvg('xml-only')).rejects.toThrow(/expected svg bytes/i);
    });

    test('only looks for the svg element in the first 2048 bytes', async () => {
      mockAxiosGet.mockResolvedValue({
        data: Buffer.from(`<?xml version="1.0"?><!-- ${'a'.repeat(3000)} --><svg></svg>`),
      });

      await expect(fetchSvg('late-svg')).rejects.toThrow(/expected svg bytes/i);
    });

    test('reports an empty payload as out of bounds', async () => {
      mockAxiosGet.mockResolvedValue({ data: Buffer.alloc(0) });

      await expect(fetchSvg('empty')).rejects.toThrow(/size is out of bounds/i);
    });

    test('accepts a payload of exactly the download limit', async () => {
      const payload = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(2 * 1024 * 1024 - 8),
      ]);
      mockAxiosGet.mockResolvedValue({ data: payload });

      await fetchAndCacheIconOnce({
        provider: 'homarr',
        slug: 'exact-limit',
        cachePath: '/store/icons/homarr/exact-limit.png',
      });

      // Compare the 2 MiB buffer by identity: a deep equality walk over every
      // byte outlasts the test timeout under CI coverage instrumentation.
      expect(mockWriteIconAtomically).toHaveBeenCalledTimes(1);
      const [writtenPath, writtenPayload] = mockWriteIconAtomically.mock.calls[0];
      expect(writtenPath).toBe('/store/icons/homarr/exact-limit.png');
      expect(writtenPayload).toBe(payload);
    });
  });

  describe('in-flight tracking', () => {
    test('fetches different slugs of one provider independently', async () => {
      mockAxiosGet.mockReturnValue(new Promise(() => {}));
      mockGetIconInFlightTimeoutMs.mockReturnValue(10);

      const first = fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'one',
        cachePath: '/store/icons/simple/one.svg',
      });
      const second = fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'two',
        cachePath: '/store/icons/simple/two.svg',
      });

      const outcomes = Promise.allSettled([first, second]);

      expect(first).not.toBe(second);
      await vi.waitFor(() => expect(mockAxiosGet).toHaveBeenCalledTimes(2));
      expect((await outcomes).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    });

    test('clears the timeout timer once the fetch settles', async () => {
      vi.useFakeTimers();

      await fetchAndCacheIconOnce({
        provider: 'simple',
        slug: 'timer-cleanup',
        cachePath: '/store/icons/simple/timer-cleanup.svg',
      });

      expect(vi.getTimerCount()).toBe(0);
    });

    test('forgets pending fetches when the in-flight map is cleared', async () => {
      mockAxiosGet.mockReturnValue(new Promise(() => {}));
      mockGetIconInFlightTimeoutMs.mockReturnValue(10);
      const request = {
        provider: 'simple',
        slug: 'cleared',
        cachePath: '/store/icons/simple/cleared.svg',
      } as const;

      const first = fetchAndCacheIconOnce(request);
      clearInFlightIconFetchesForTests();
      const second = fetchAndCacheIconOnce(request);

      const outcomes = Promise.allSettled([first, second]);

      expect(second).not.toBe(first);
      expect((await outcomes).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    });
  });
});
