import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isKevCatalogActive, isKevListed, KEV_MAX_FEED_BYTES } from './kev-catalog.js';
import { initKevFeed, refreshKevFeed, shutdownKevFeed } from './kev-feed.js';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  getSecurityKevConfiguration: vi.fn(),
  storeConfiguration: { path: '' },
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('axios', () => ({ default: { get: mocks.get } }));
vi.mock('../configuration/index.js', () => ({
  getSecurityKevConfiguration: mocks.getSecurityKevConfiguration,
}));
vi.mock('../store/index.js', () => ({
  getConfiguration: () => mocks.storeConfiguration,
}));
vi.mock('../registries/proxy.js', () => ({
  withOutboundProxyFor: (_url: string, options: Record<string, unknown>) => ({
    ...options,
    proxied: true,
  }),
}));
vi.mock('../log/index.js', () => ({ default: { child: () => mocks.logger } }));

const URL_A = 'https://kev.example/feed.json';
const feed = (...ids: string[]) =>
  JSON.stringify({ vulnerabilities: ids.map((cveID) => ({ cveID })) });

let storeDir: string;

function cachePath() {
  return path.join(storeDir, 'kev', 'known-exploited-vulnerabilities.json');
}

function configure(overrides: Partial<{ enabled: boolean; url: string; refreshMs: number }> = {}) {
  mocks.getSecurityKevConfiguration.mockReturnValue({
    enabled: true,
    url: URL_A,
    refreshMs: 24 * 60 * 60 * 1000,
    ...overrides,
  });
}

function writeCacheFile(document: unknown) {
  fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
  fs.writeFileSync(cachePath(), typeof document === 'string' ? document : JSON.stringify(document));
}

beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-kev-'));
  mocks.storeConfiguration.path = storeDir;
  mocks.get.mockReset();
  mocks.getSecurityKevConfiguration.mockReset();
  Object.values(mocks.logger).forEach((fn) => {
    fn.mockReset();
  });
  configure();
});

afterEach(() => {
  shutdownKevFeed();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('the feed is off by default', () => {
  test('makes no request, reads no cache and flags nothing', async () => {
    configure({ enabled: false });
    writeCacheFile({ url: URL_A, fetchedAt: 'x', ids: ['CVE-2021-44228'] });

    await initKevFeed();
    await refreshKevFeed();

    expect(mocks.get).not.toHaveBeenCalled();
    expect(isKevCatalogActive()).toBe(false);
    await expect(refreshKevFeed()).resolves.toBe(false);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  test('an invalid configuration logs an error, disables the feed and fetches nothing', async () => {
    mocks.getSecurityKevConfiguration.mockImplementation(() => {
      throw new Error('"DD_SECURITY_KEV_REFRESH" contains an invalid value');
    });

    await initKevFeed();

    expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('invalid value'));
    expect(mocks.get).not.toHaveBeenCalled();
    expect(isKevCatalogActive()).toBe(false);
  });
});

describe('fetching', () => {
  test('fetches on start, sets the catalog and writes the cache', async () => {
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228', 'CVE-2022-0001') });

    await initKevFeed();

    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(isKevListed('CVE-2022-0001')).toBe(true);
    const cached = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    expect(cached).toMatchObject({ url: URL_A });
    expect([...cached.ids].sort()).toEqual(['CVE-2021-44228', 'CVE-2022-0001']);
    expect(mocks.logger.debug).toHaveBeenCalledWith(expect.stringContaining('2 entries'));
    // Nothing had failed, so there is no recovery to announce.
    expect(mocks.logger.info).not.toHaveBeenCalled();
  });

  test('requests the configured mirror URL as text with a timeout and the size cap', async () => {
    configure({ url: 'http://mirror.internal:8080/kev.json' });
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    await initKevFeed();

    const [url, options] = mocks.get.mock.calls[0];
    expect(url).toBe('http://mirror.internal:8080/kev.json');
    expect(options).toMatchObject({
      proxied: true,
      responseType: 'text',
      timeout: 30_000,
      maxContentLength: KEV_MAX_FEED_BYTES,
      maxBodyLength: KEV_MAX_FEED_BYTES,
      headers: { Accept: 'application/json' },
    });
    expect(options.transformResponse('raw')).toBe('raw');
  });

  test('joins a refresh that is already running instead of fetching twice', async () => {
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });
    await initKevFeed();

    await Promise.all([refreshKevFeed(), refreshKevFeed()]);

    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  test('fetches again on every refresh interval until shut down', async () => {
    configure({ refreshMs: 25 });
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    await initKevFeed();

    await vi.waitFor(() => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(3));
    shutdownKevFeed();
    const calls = mocks.get.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(mocks.get).toHaveBeenCalledTimes(calls);
  });

  test('a response that is not text is a failed refresh', async () => {
    mocks.get.mockResolvedValue({ data: { vulnerabilities: [] } });

    await initKevFeed();

    expect(isKevCatalogActive()).toBe(false);
    expect(await refreshKevFeed()).toBe(false);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('KEV feed response is not text'),
    );
  });

  test('a payload that fails validation keeps the last good catalog', async () => {
    mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
    mocks.get.mockResolvedValueOnce({ data: '<html>maintenance</html>' });
    mocks.get.mockResolvedValueOnce({ data: '{"vulnerabilities":[{"cveID":"bogus"}]}' });

    await initKevFeed();
    expect(await refreshKevFeed()).toBe(false);
    expect(await refreshKevFeed()).toBe(false);

    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(JSON.parse(fs.readFileSync(cachePath(), 'utf8')).ids).toEqual(['CVE-2021-44228']);
  });

  test('a later good feed replaces the catalog', async () => {
    mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
    mocks.get.mockResolvedValueOnce({ data: feed('CVE-2022-0001') });

    await initKevFeed();
    expect(await refreshKevFeed()).toBe(true);

    expect(isKevListed('CVE-2021-44228')).toBe(false);
    expect(isKevListed('CVE-2022-0001')).toBe(true);
    expect(JSON.parse(fs.readFileSync(cachePath(), 'utf8')).ids).toEqual(['CVE-2022-0001']);
  });
});

describe('outages', () => {
  test('reuses the cached copy when the start fetch fails', async () => {
    writeCacheFile({ url: URL_A, fetchedAt: '2026-12-01T00:00:00.000Z', ids: ['CVE-2021-44228'] });
    mocks.get.mockRejectedValue(new Error('getaddrinfo ENOTFOUND www.cisa.gov'));

    await initKevFeed();

    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('keeping the last good copy'),
    );
    expect(mocks.logger.info).toHaveBeenCalledWith(expect.stringContaining('1 entries'));
  });

  test('with no cache and no network there are no flags, and nothing throws', async () => {
    mocks.get.mockRejectedValue(new Error('timeout of 30000ms exceeded'));

    await expect(initKevFeed()).resolves.toBeUndefined();

    expect(isKevCatalogActive()).toBe(false);
    expect(isKevListed('CVE-2021-44228')).toBe(false);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no cached copy, KEV flags are unavailable'),
    );
    // A cache that was never written is normal and says nothing.
    expect(mocks.logger.debug).not.toHaveBeenCalled();
  });

  test('logs the failure once at warn, not on every cycle', async () => {
    mocks.get.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await initKevFeed();
    await refreshKevFeed();
    await refreshKevFeed();
    await refreshKevFeed();

    expect(mocks.get).toHaveBeenCalledTimes(4);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    expect(mocks.logger.debug).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  test('warns again for a new outage after the feed recovered', async () => {
    mocks.get.mockRejectedValueOnce(new Error('down'));
    mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
    mocks.get.mockRejectedValueOnce(new Error('down again'));

    await initKevFeed();
    expect(await refreshKevFeed()).toBe(true);
    expect(mocks.logger.info).toHaveBeenCalledWith('KEV feed refresh succeeded again');
    expect(await refreshKevFeed()).toBe(false);

    expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
  });

  test('ignores a cache written for another feed URL', async () => {
    writeCacheFile({
      url: 'https://other.example/kev.json',
      fetchedAt: 'x',
      ids: ['CVE-2021-44228'],
    });
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevCatalogActive()).toBe(false);
  });

  test.each([
    ['unparseable', '{not json'],
    ['without ids', { url: URL_A }],
    ['with only invalid ids', { url: URL_A, ids: ['nope', 7] }],
  ])('ignores a cache that is %s', async (_name, document) => {
    writeCacheFile(document);
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevCatalogActive()).toBe(false);
    expect(mocks.logger.info).not.toHaveBeenCalled();
  });

  test('keeps only the valid ids of a cache', async () => {
    writeCacheFile({ url: URL_A, ids: ['CVE-2021-44228', 'junk', 5] });
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(isKevListed('junk')).toBe(false);
  });

  test.each([
    ['loads a cache of exactly the size cap', 0, true],
    ['ignores a cache one byte over the size cap', 1, false],
  ])('%s', async (_name, excess, loaded) => {
    const document = JSON.stringify({ url: URL_A, ids: ['CVE-2021-44228'] });
    writeCacheFile(document.padEnd(KEV_MAX_FEED_BYTES + excess, ' '));
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevListed('CVE-2021-44228')).toBe(loaded);
  });

  test('logs why an unreadable cache was not used, once and sanitised', async () => {
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockRejectedValueOnce(
        Object.assign(new Error('EACCES: permission\ndenied'), { code: 'EACCES' }),
      );
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    try {
      await initKevFeed();
    } finally {
      open.mockRestore();
    }

    const causes = mocks.logger.debug.mock.calls.filter(([message]) => message.includes('EACCES'));
    expect(causes).toEqual([[expect.stringContaining('EACCES: permissiondenied')]]);
    expect(isKevListed('CVE-2021-44228')).toBe(true);
  });

  test('logs why the cache was not written, once and sanitised', async () => {
    const previous = { url: URL_A, fetchedAt: 'x', ids: ['CVE-2022-0001'] };
    writeCacheFile(previous);
    const rename = vi
      .spyOn(fs.promises, 'rename')
      .mockRejectedValueOnce(new Error('EROFS: read-only\nfile system'));
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    try {
      await initKevFeed();
    } finally {
      rename.mockRestore();
    }

    const causes = mocks.logger.debug.mock.calls.filter(([message]) => message.includes('EROFS'));
    expect(causes).toEqual([[expect.stringContaining('EROFS: read-onlyfile system')]]);
    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(JSON.parse(fs.readFileSync(cachePath(), 'utf8'))).toEqual(previous);
    expect(fs.readdirSync(path.dirname(cachePath()))).toEqual([path.basename(cachePath())]);
  });

  test('cleans up a partial cache write and keeps the existing copy', async () => {
    const previous = { url: URL_A, fetchedAt: 'x', ids: ['CVE-2022-0001'] };
    writeCacheFile(previous);
    const originalWrite = fs.promises.writeFile;
    const write = vi
      .spyOn(fs.promises, 'writeFile')
      .mockImplementationOnce(async (file, _data, options) => {
        await originalWrite(file, 'partial write', options);
        throw new Error('ENOSPC: disk full');
      });
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    try {
      await initKevFeed();
    } finally {
      write.mockRestore();
    }

    expect(mocks.logger.debug).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'));
    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(JSON.parse(fs.readFileSync(cachePath(), 'utf8'))).toEqual(previous);
    expect(fs.readdirSync(path.dirname(cachePath()))).toEqual([path.basename(cachePath())]);
  });

  test('logs the original cache error when cleanup also fails', async () => {
    const rename = vi
      .spyOn(fs.promises, 'rename')
      .mockRejectedValueOnce(new Error('rename failed'));
    const cleanup = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    try {
      await initKevFeed();
    } finally {
      cleanup.mockRestore();
      rename.mockRestore();
    }

    expect(mocks.logger.debug).toHaveBeenCalledWith('KEV cache not written (rename failed)');
    expect(isKevListed('CVE-2021-44228')).toBe(true);
  });

  test('a cache that cannot be written does not fail the refresh', async () => {
    mocks.storeConfiguration.path = path.join(storeDir, 'missing', '\0bad');
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    await initKevFeed();

    expect(isKevListed('CVE-2021-44228')).toBe(true);
    // The cause names the setting the operator has to fix.
    expect(mocks.logger.debug).toHaveBeenCalledWith(expect.stringContaining('DD_STORE_PATH'));
  });
});

describe('reading the cache through one handle', () => {
  const spies: { mockRestore: () => void }[] = [];

  afterEach(() => {
    spies.splice(0).forEach((spy) => {
      spy.mockRestore();
    });
  });

  /** Records every handle the module opens and runs `afterStat` once its size is checked. */
  function watchHandles(afterStat: () => void = () => undefined) {
    const closes: ReturnType<typeof vi.fn>[] = [];
    const realOpen = fs.promises.open.bind(fs.promises);
    spies.push(
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const realStat = handle.stat.bind(handle);
        const realClose = handle.close.bind(handle);
        const close = vi.fn(realClose);
        closes.push(close);
        handle.close = close;
        handle.stat = (async () => {
          const stats = await realStat();
          afterStat();
          return stats;
        }) as typeof handle.stat;
        return handle;
      }),
    );
    return closes;
  }

  test.each([
    ['oversized', ' '.repeat(KEV_MAX_FEED_BYTES)],
    ['different', ''],
  ])('a file swapped to %s content after the size check is not read', async (_name, padding) => {
    writeCacheFile({ url: URL_A, ids: ['CVE-2021-44228'] });
    const replacement = `${cachePath()}.swap`;
    fs.writeFileSync(
      replacement,
      `${JSON.stringify({ url: URL_A, ids: ['CVE-2022-0001'] })}${padding}`,
    );
    let swapped = false;
    const swap = () => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(replacement, cachePath());
      }
    };
    // Covers a size check made by path as well as one made on the handle.
    const realStat = fs.promises.stat.bind(fs.promises);
    spies.push(
      vi.spyOn(fs.promises, 'stat').mockImplementation(async (...args) => {
        const stats = await realStat(...args);
        swap();
        return stats;
      }),
    );
    watchHandles(swap);
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(swapped).toBe(true);
    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(isKevListed('CVE-2022-0001')).toBe(false);
  });

  test.each([
    ['a good cache', JSON.stringify({ url: URL_A, ids: ['CVE-2021-44228'] }), true],
    ['an oversized cache', ' '.repeat(KEV_MAX_FEED_BYTES + 1), false],
    ['invalid JSON', '{not json', false],
  ])('closes the handle after %s', async (_name, content, loaded) => {
    writeCacheFile(content);
    const closes = watchHandles();
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevCatalogActive()).toBe(loaded);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  });

  test('ignores a cache path that is not a file', async () => {
    fs.mkdirSync(cachePath(), { recursive: true });
    const closes = watchHandles();
    mocks.get.mockRejectedValue(new Error('down'));

    await initKevFeed();

    expect(isKevCatalogActive()).toBe(false);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  });
});

describe('shutdown', () => {
  test('drops the catalog and stops refreshing', async () => {
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });
    await initKevFeed();

    shutdownKevFeed();

    expect(isKevCatalogActive()).toBe(false);
    expect(await refreshKevFeed()).toBe(false);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  test('a fetch that fails after shutdown is dropped without a warning', async () => {
    let fail: (error: Error) => void = () => undefined;
    mocks.get.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const starting = initKevFeed();
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));

    shutdownKevFeed();
    fail(new Error('socket hang up'));
    await starting;

    expect(mocks.logger.warn).not.toHaveBeenCalled();
    expect(mocks.logger.debug).not.toHaveBeenCalled();
  });

  test('a shutdown while the cache is being read neither loads it nor fetches', async () => {
    writeCacheFile({ url: URL_A, fetchedAt: 'x', ids: ['CVE-2021-44228'] });
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });

    const starting = initKevFeed();
    shutdownKevFeed();
    await starting;

    expect(isKevCatalogActive()).toBe(false);
    expect(mocks.logger.info).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  test('a scheduled refresh that finishes after shutdown leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let finish: (value: { data: string }) => void = () => undefined;
      mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
      mocks.get.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await initKevFeed();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(mocks.get).toHaveBeenCalledTimes(2);

      shutdownKevFeed();
      finish({ data: feed('CVE-2022-0001') });
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      expect(isKevCatalogActive()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a fetch that finishes after shutdown does not bring the catalog back', async () => {
    let finish: (value: { data: string }) => void = () => undefined;
    mocks.get.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const starting = initKevFeed();
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));

    shutdownKevFeed();
    finish({ data: feed('CVE-2021-44228') });
    await starting;

    expect(isKevCatalogActive()).toBe(false);
  });

  test('clears the scheduled refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });
      await initKevFeed();
      expect(vi.getTimerCount()).toBe(1);

      shutdownKevFeed();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(['succeeds', 'fails'])(
    'a refresh that %s after shutdown resolves false',
    async (outcome) => {
      mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
      await initKevFeed();
      const response = Promise.withResolvers<{ data: string }>();
      mocks.get.mockReturnValueOnce(response.promise);
      const refreshing = refreshKevFeed();

      shutdownKevFeed();
      if (outcome === 'succeeds') {
        response.resolve({ data: feed('CVE-2022-0001') });
      } else {
        response.reject(new Error('socket hang up'));
      }

      await expect(refreshing).resolves.toBe(false);
    },
  );

  /** Holds the next cache write at its final rename until the returned `release` is called. */
  function holdNextCacheWrite() {
    const held = Promise.withResolvers<void>();
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(() => held.promise);
    return { rename, release: held.resolve };
  }

  test('a shutdown while the cache is being written resolves false', async () => {
    mocks.get.mockResolvedValue({ data: feed('CVE-2021-44228') });
    await initKevFeed();
    const write = holdNextCacheWrite();
    try {
      const refreshing = refreshKevFeed();
      await vi.waitFor(() => expect(write.rename).toHaveBeenCalledTimes(1));
      mocks.logger.debug.mockClear();

      shutdownKevFeed();
      write.release();

      await expect(refreshing).resolves.toBe(false);
      expect(mocks.logger.debug).not.toHaveBeenCalled();
    } finally {
      write.rename.mockRestore();
    }
  });

  test('overlapping feed generations stage independent cache files', async () => {
    const URL_B = 'https://mirror.example/feed.json';
    mocks.get
      .mockResolvedValueOnce({ data: feed('CVE-2021-44228') })
      .mockResolvedValueOnce({ data: feed('CVE-2022-0001') });
    const oldRename = Promise.withResolvers<void>();
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(() => oldRename.promise);
    const first = initKevFeed();

    try {
      await vi.waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
      configure({ url: URL_B });
      await initKevFeed();

      const [[oldTemporary], [newTemporary]] = rename.mock.calls;
      expect(oldTemporary).not.toBe(newTemporary);
      expect(fs.existsSync(oldTemporary)).toBe(true);
      expect(fs.existsSync(newTemporary)).toBe(false);
    } finally {
      oldRename.reject(new Error('stale write failed'));
      await first;
      rename.mockRestore();
    }

    expect(isKevListed('CVE-2022-0001')).toBe(true);
    expect(JSON.parse(fs.readFileSync(cachePath(), 'utf8'))).toMatchObject({
      url: URL_B,
      ids: ['CVE-2022-0001'],
    });
    expect(fs.readdirSync(path.dirname(cachePath()))).toEqual([path.basename(cachePath())]);
  });

  test('a stale cache write does not reset the outage state of the new feed', async () => {
    mocks.get.mockResolvedValueOnce({ data: feed('CVE-2021-44228') });
    mocks.get.mockRejectedValue(new Error('down'));
    const write = holdNextCacheWrite();
    try {
      const first = initKevFeed();
      await vi.waitFor(() => expect(write.rename).toHaveBeenCalledTimes(1));
      configure({ url: 'https://mirror.example/feed.json' });
      await initKevFeed();

      write.release();
      await first;
      await refreshKevFeed();

      // Still the same outage: one warning, the repeat goes to debug.
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('KEV feed refresh failed (down)'),
      );
      expect(mocks.logger.info).not.toHaveBeenCalled();
    } finally {
      write.rename.mockRestore();
    }
  });

  test('a stale refresh finishing does not detach the one running for the new feed', async () => {
    const stale = Promise.withResolvers<{ data: string }>();
    const current = Promise.withResolvers<{ data: string }>();
    mocks.get.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
    const first = initKevFeed();
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    const second = initKevFeed();
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));

    stale.resolve({ data: feed('CVE-2021-44228') });
    await first;
    const joined = refreshKevFeed();

    expect(mocks.get).toHaveBeenCalledTimes(2);
    current.resolve({ data: feed('CVE-2022-0001') });
    await expect(joined).resolves.toBe(true);
    await second;
  });
});
