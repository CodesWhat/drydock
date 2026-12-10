import path from 'node:path';

const {
  mockGetStoreConfiguration,
  mockAccess,
  mockMkdir,
  mockWriteFile,
  mockRename,
  mockUnlink,
  mockReaddir,
  mockStat,
  mockTtl,
  mockMaxFiles,
  mockMaxBytes,
  mockInterval,
} = vi.hoisted(() => ({
  mockGetStoreConfiguration: vi.fn(),
  mockAccess: vi.fn(),
  mockMkdir: vi.fn(),
  mockWriteFile: vi.fn(),
  mockRename: vi.fn(),
  mockUnlink: vi.fn(),
  mockReaddir: vi.fn(),
  mockStat: vi.fn(),
  mockTtl: vi.fn(),
  mockMaxFiles: vi.fn(),
  mockMaxBytes: vi.fn(),
  mockInterval: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  default: {
    access: mockAccess,
    mkdir: mockMkdir,
    writeFile: mockWriteFile,
    rename: mockRename,
    unlink: mockUnlink,
    readdir: mockReaddir,
    stat: mockStat,
  },
}));

vi.mock('../../store/index.js', () => ({
  getConfiguration: mockGetStoreConfiguration,
}));

vi.mock('./settings.js', () => ({
  getIconCacheTtlMs: mockTtl,
  getIconCacheMaxFiles: mockMaxFiles,
  getIconCacheMaxBytes: mockMaxBytes,
  getIconCacheEnforcementIntervalMs: mockInterval,
}));

import { resolveFromRuntimeRoot } from '../../runtime/paths.js';
import {
  clearIconCache,
  enforceIconCacheLimits,
  findBundledIconPath,
  getIconCachePath,
  isCachedIconUsable,
  resetIconCacheEnforcementStateForTests,
} from './storage.js';

const NOW = 2_000_000_000_000;
const TTL = 1_000_000;
const MB = 1024 * 1024;

function file(name: string, ageMs: number, size = 1) {
  return { name, ageMs, size };
}

/** Arrange one provider directory ("simple") holding the given files, in the given order. */
function arrangeProviderFiles(files: ReturnType<typeof file>[]) {
  mockReaddir.mockImplementation(async (target: string, options?: unknown) => {
    if (target === '/store/icons') {
      return (options as { withFileTypes?: boolean } | undefined)?.withFileTypes
        ? [{ name: 'simple', isDirectory: () => true }]
        : ['simple'];
    }
    if (target === '/store/icons/simple') {
      return files.map((entry) => entry.name);
    }
    return [];
  });
  mockStat.mockImplementation(async (target: string) => {
    const entry = files.find((candidate) => `/store/icons/simple/${candidate.name}` === target);
    if (!entry) {
      throw new Error(`unexpected stat ${target}`);
    }
    return { mtimeMs: NOW - entry.ageMs, size: entry.size, isFile: () => true };
  });
}

describe('icons/storage mutation guards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetIconCacheEnforcementStateForTests();
    mockGetStoreConfiguration.mockReturnValue({ path: '/store', file: 'dd.json' });
    mockAccess.mockResolvedValue(undefined);
    mockMkdir.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
    mockRename.mockResolvedValue(undefined);
    mockUnlink.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue([]);
    mockTtl.mockReturnValue(TTL);
    mockMaxFiles.mockReturnValue(1000);
    mockMaxBytes.mockReturnValue(1000 * MB);
    mockInterval.mockReturnValue(10_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('cache path confinement', () => {
    test('resolves inside the icon cache under the store directory', () => {
      expect(getIconCachePath('simple', 'docker', 'svg')).toBe(
        path.resolve('/store/icons/simple/docker.svg'),
      );
    });

    test('an empty store path names DD_STORE_PATH', () => {
      mockGetStoreConfiguration.mockReturnValue({ path: '  ', file: 'dd.json' });
      expect(() => getIconCachePath('simple', 'docker', 'svg')).toThrow(
        'DD_STORE_PATH cannot be empty',
      );
    });

    test('a provider that climbs out of the cache is rejected', () => {
      expect(() => getIconCachePath('../escape', 'docker', 'svg')).toThrow(
        'Icon provider path must stay inside',
      );
    });

    test('an absolute provider is rejected', () => {
      expect(() => getIconCachePath('/etc', 'docker', 'svg')).toThrow(
        'Icon provider path must be a relative path',
      );
    });

    test('a slug that climbs out of the provider directory is rejected', () => {
      expect(() => getIconCachePath('simple', '../evil', 'svg')).toThrow(
        'Icon slug path must stay inside',
      );
    });

    test('an absolute slug is rejected', () => {
      expect(() => getIconCachePath('simple', '/etc/passwd', 'svg')).toThrow(
        'Icon slug path must be a relative path',
      );
    });
  });

  describe('bundled icon lookup', () => {
    test('probes the runtime assets directory, then the source-tree fallback', async () => {
      mockAccess.mockRejectedValue(new Error('ENOENT'));
      await expect(findBundledIconPath('selfhst', 'docker', 'svg')).resolves.toBeNull();
      expect(mockAccess.mock.calls.map((call) => call[0])).toEqual([
        resolveFromRuntimeRoot('assets', 'icons', 'selfhst', 'docker.svg'),
        resolveFromRuntimeRoot('..', 'assets', 'icons', 'selfhst', 'docker.svg'),
      ]);
    });

    test('returns the fallback candidate when only it exists', async () => {
      const fallback = resolveFromRuntimeRoot('..', 'assets', 'icons', 'selfhst', 'docker.svg');
      mockAccess.mockImplementation(async (target: string) => {
        if (target !== fallback) {
          throw new Error('ENOENT');
        }
      });
      await expect(findBundledIconPath('selfhst', 'docker', 'svg')).resolves.toBe(fallback);
    });

    test('providers without bundled assets are not probed', async () => {
      await expect(findBundledIconPath('simple', 'docker', 'svg')).resolves.toBeNull();
      expect(mockAccess).not.toHaveBeenCalled();
    });
  });

  describe('cached icon freshness', () => {
    test('an icon exactly at the ttl is still usable', async () => {
      mockStat.mockResolvedValue({ mtimeMs: NOW - TTL, size: 1, isFile: () => true });
      await expect(isCachedIconUsable('/store/icons/simple/a.svg')).resolves.toBe(true);
      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('an icon a millisecond past the ttl is removed', async () => {
      mockStat.mockResolvedValue({ mtimeMs: NOW - TTL - 1, size: 1, isFile: () => true });
      await expect(isCachedIconUsable('/store/icons/simple/a.svg')).resolves.toBe(false);
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/a.svg');
    });

    test('a failed stat reads as unusable', async () => {
      mockStat.mockRejectedValue(new Error('ENOENT'));
      await expect(isCachedIconUsable('/store/icons/simple/a.svg')).resolves.toBe(false);
    });

    test('a directory is not a usable icon', async () => {
      mockStat.mockResolvedValue({ mtimeMs: NOW, size: 1, isFile: () => false });
      await expect(isCachedIconUsable('/store/icons/simple/a.svg')).resolves.toBe(false);
    });
  });

  describe('cache scan', () => {
    test('a directory entry is not counted as a cached icon', async () => {
      mockMaxBytes.mockReturnValue(10 * MB);
      mockReaddir.mockImplementation(async (target: string, options?: unknown) => {
        if (target === '/store/icons') {
          return (options as { withFileTypes?: boolean } | undefined)?.withFileTypes
            ? [{ name: 'simple', isDirectory: () => true }]
            : ['simple'];
        }
        return ['nested', 'a.svg'];
      });
      mockStat.mockImplementation(async (target: string) =>
        target.endsWith('nested')
          ? { mtimeMs: NOW - 5, size: 500 * MB, isFile: () => false }
          : { mtimeMs: NOW - 1, size: 1, isFile: () => true },
      );

      await enforceIconCacheLimits();

      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('an unreadable provider directory contributes no entries', async () => {
      mockReaddir.mockImplementation(async (target: string, options?: unknown) => {
        if (target === '/store/icons') {
          return (options as { withFileTypes?: boolean } | undefined)?.withFileTypes
            ? [{ name: 'simple', isDirectory: () => true }]
            : ['simple'];
        }
        throw new Error('EACCES');
      });

      await enforceIconCacheLimits();

      expect(mockStat).not.toHaveBeenCalled();
    });

    test('an unreadable cache directory is an empty cache', async () => {
      mockReaddir.mockRejectedValue(new Error('ENOENT'));
      await expect(enforceIconCacheLimits()).resolves.toBeUndefined();
      expect(mockStat).not.toHaveBeenCalled();
      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('loose files in the cache directory are not scanned as providers', async () => {
      mockReaddir.mockImplementation(async (target: string, options?: unknown) => {
        if (target === '/store/icons') {
          return (options as { withFileTypes?: boolean } | undefined)?.withFileTypes
            ? [{ name: 'stray.txt', isDirectory: () => false }]
            : ['stray.txt'];
        }
        return [];
      });

      await enforceIconCacheLimits();

      expect(mockReaddir).toHaveBeenCalledTimes(1);
    });

    test('every entry is statted exactly once across stat batches', async () => {
      const files = Array.from({ length: 130 }, (_, index) => file(`icon-${index}.svg`, 10));
      arrangeProviderFiles(files);

      await enforceIconCacheLimits();

      expect(mockStat).toHaveBeenCalledTimes(130);
      expect(new Set(mockStat.mock.calls.map((call) => call[0])).size).toBe(130);
    });

    test('a provider directory of exactly one batch is statted once per entry', async () => {
      const files = Array.from({ length: 64 }, (_, index) => file(`icon-${index}.svg`, 10));
      arrangeProviderFiles(files);

      await enforceIconCacheLimits();

      expect(mockStat).toHaveBeenCalledTimes(64);
    });
  });

  describe('enforcement', () => {
    test('an entry exactly at the ttl survives and one past it is removed', async () => {
      arrangeProviderFiles([file('edge.svg', TTL), file('expired.svg', TTL + 1)]);

      await enforceIconCacheLimits();

      expect(mockUnlink).toHaveBeenCalledTimes(1);
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/expired.svg');
    });

    test('evicts oldest first regardless of directory order', async () => {
      mockMaxFiles.mockReturnValue(2);
      arrangeProviderFiles([
        file('newest.svg', 10),
        file('middle.svg', 20),
        file('oldest.svg', 30),
      ]);

      await enforceIconCacheLimits();

      expect(mockUnlink.mock.calls.map((call) => call[0])).toEqual([
        '/store/icons/simple/oldest.svg',
      ]);
    });

    test('evicts several oldest entries in age order until the file count fits', async () => {
      mockMaxFiles.mockReturnValue(1);
      arrangeProviderFiles([file('c.svg', 10), file('a.svg', 30), file('b.svg', 20)]);

      await enforceIconCacheLimits();

      expect(mockUnlink.mock.calls.map((call) => call[0])).toEqual([
        '/store/icons/simple/a.svg',
        '/store/icons/simple/b.svg',
      ]);
    });

    test('a file count exactly at the limit is kept', async () => {
      mockMaxFiles.mockReturnValue(2);
      arrangeProviderFiles([file('a.svg', 10), file('b.svg', 20)]);

      await enforceIconCacheLimits();

      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('a file count over the limit evicts even when the bytes fit', async () => {
      mockMaxFiles.mockReturnValue(2);
      arrangeProviderFiles([file('a.svg', 10), file('b.svg', 20), file('c.svg', 30)]);

      await enforceIconCacheLimits();

      expect(mockUnlink).toHaveBeenCalledTimes(1);
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/c.svg');
    });

    test('a byte total exactly at the limit is kept', async () => {
      mockMaxBytes.mockReturnValue(100);
      arrangeProviderFiles([file('a.svg', 10, 60), file('b.svg', 20, 40)]);

      await enforceIconCacheLimits();

      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('keeps evicting until the running byte total fits', async () => {
      mockMaxBytes.mockReturnValue(100);
      arrangeProviderFiles([
        file('newest.svg', 10, 60),
        file('middle.svg', 20, 60),
        file('oldest.svg', 30, 60),
      ]);

      await enforceIconCacheLimits();

      expect(mockUnlink.mock.calls.map((call) => call[0])).toEqual([
        '/store/icons/simple/oldest.svg',
        '/store/icons/simple/middle.svg',
      ]);
    });
  });

  describe('enforcement throttle', () => {
    test('a call during a running pass waits for it instead of starting another', async () => {
      let releaseScan: (entries: string[]) => void = () => undefined;
      mockReaddir.mockImplementationOnce(
        () => new Promise<string[]>((resolve) => (releaseScan = resolve)),
      );
      let secondDone = false;
      const first = enforceIconCacheLimits();
      const second = enforceIconCacheLimits().then(() => {
        secondDone = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(secondDone).toBe(false);

      releaseScan([]);
      await Promise.all([first, second]);
      expect(secondDone).toBe(true);
      expect(mockReaddir).toHaveBeenCalledTimes(1);
    });

    test('runs again once the interval has fully elapsed', async () => {
      arrangeProviderFiles([file('a.svg', 10)]);
      await enforceIconCacheLimits();
      const scansAfterFirst = mockReaddir.mock.calls.length;

      vi.setSystemTime(NOW + 10_000 - 1);
      await enforceIconCacheLimits();
      expect(mockReaddir.mock.calls.length).toBe(scansAfterFirst);

      vi.setSystemTime(NOW + 10_000);
      await enforceIconCacheLimits();
      expect(mockReaddir.mock.calls.length).toBeGreaterThan(scansAfterFirst);
    });

    test('a throttled call does not leave its protected path protected', async () => {
      mockMaxFiles.mockReturnValue(1);
      arrangeProviderFiles([file('keep.svg', 10), file('guarded.svg', 20)]);
      await enforceIconCacheLimits();
      expect(mockUnlink).toHaveBeenCalledTimes(1);
      mockUnlink.mockClear();

      vi.setSystemTime(NOW + 1);
      await enforceIconCacheLimits({ protectedPath: '/store/icons/simple/guarded.svg' });
      expect(mockUnlink).not.toHaveBeenCalled();

      // The next real pass is free to evict it: nothing is protecting it any more.
      vi.setSystemTime(NOW + 10_000);
      await enforceIconCacheLimits();
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/guarded.svg');
    });
  });

  describe('clearing the cache', () => {
    test('an unreadable cache directory clears nothing', async () => {
      mockReaddir.mockRejectedValue(new Error('ENOENT'));
      await expect(clearIconCache()).resolves.toBe(0);
      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('an unreadable provider directory clears nothing', async () => {
      mockReaddir.mockImplementation(async (target: string) => {
        if (target === '/store/icons') {
          return [{ name: 'simple', isDirectory: () => true }];
        }
        throw new Error('EACCES');
      });
      await expect(clearIconCache()).resolves.toBe(0);
      expect(mockUnlink).not.toHaveBeenCalled();
    });

    test('reads the cache directory with entry types and counts only provider files', async () => {
      mockReaddir.mockImplementation(async (target: string) => {
        if (target === '/store/icons') {
          return [
            { name: 'simple', isDirectory: () => true },
            { name: 'stray.txt', isDirectory: () => false },
          ];
        }
        return ['a.svg', 'b.svg'];
      });

      await expect(clearIconCache()).resolves.toBe(2);

      expect(mockReaddir).toHaveBeenCalledWith('/store/icons', { withFileTypes: true });
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/a.svg');
      expect(mockUnlink).toHaveBeenCalledWith('/store/icons/simple/b.svg');
      expect(mockUnlink).not.toHaveBeenCalledWith('/store/icons/stray.txt');
    });
  });
});
