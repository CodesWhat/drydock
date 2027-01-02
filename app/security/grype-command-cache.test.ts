import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pruneStaleGrypeCommandDownloads } from './grype-command-cache.js';

const WARMUP_TIMEOUT_MS = 10 * 60 * 1000;
const OLD_AGE_MS = 16 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 2, 12);

let root: string;
let cache: string;
let warn: ReturnType<typeof vi.fn<(message: string) => void>>;

async function backdate(filename: string, ageMs = OLD_AGE_MS) {
  const stamp = new Date(NOW - ageMs);
  await fs.utimes(filename, stamp, stamp);
}

async function download(cacheDir: string, name = 'grype-db-download42') {
  const dir = path.join(cacheDir, name);
  await fs.mkdir(dir, { recursive: true });
  const db = path.join(dir, 'vulnerability.db');
  await fs.writeFile(db, 'partial');
  await backdate(db);
  await backdate(dir);
  return dir;
}

function missingPath(code = 'ENOENT') {
  return Object.assign(new Error('path disappeared'), { code });
}

function prune(env: NodeJS.ProcessEnv = { GRYPE_DB_CACHE_DIR: cache }, hasExplicitConfig = false) {
  return pruneStaleGrypeCommandDownloads({
    env,
    hasExplicitConfig,
    warmupTimeoutMs: WARMUP_TIMEOUT_MS,
    warn,
  });
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dd-grype-command-cache-')));
  cache = path.join(root, 'cache');
  warn = vi.fn<(message: string) => void>();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

test('removes only old, inactive Grype download directories directly in the selected cache', async () => {
  await download(cache);
  const validDatabase = await download(cache, '6');
  await download(validDatabase, 'grype-db-download6');
  const recentDirectory = await download(cache, 'grype-db-download1');
  await backdate(recentDirectory, 14 * 60 * 1000);
  const active = await download(cache, 'grype-db-download2');
  await backdate(path.join(active, 'vulnerability.db'), 1_000);
  const exactCutoff = await download(cache, 'grype-db-download3');
  await backdate(exactCutoff, 15 * 60 * 1000);
  const unknown = await download(cache, 'grype-db-download4');
  await fs.mkdir(path.join(unknown, 'unexpected'));
  await backdate(unknown);
  const linkedTarget = await download(root);
  await fs.symlink(linkedTarget, path.join(cache, 'grype-db-download5'), 'junction');
  const file = path.join(cache, 'grype-db-download6');
  await fs.writeFile(file, 'unrelated');
  await backdate(file);
  await download(cache, 'grype-db-download');
  await download(cache, 'grype-db-download01234567890');
  await download(cache, 'grype-db-download7-extra');

  await prune();

  expect((await fs.readdir(cache)).sort()).toEqual([
    '6',
    'grype-db-download',
    'grype-db-download01234567890',
    'grype-db-download1',
    'grype-db-download2',
    'grype-db-download3',
    'grype-db-download4',
    'grype-db-download5',
    'grype-db-download6',
    'grype-db-download7-extra',
  ]);
  expect(await fs.readFile(path.join(validDatabase, 'vulnerability.db'), 'utf8')).toBe('partial');
  await expect(fs.stat(linkedTarget)).resolves.toBeDefined();
  await expect(fs.stat(path.join(validDatabase, 'grype-db-download6'))).resolves.toBeDefined();
  expect(warn).not.toHaveBeenCalled();
});

test('does not follow a symlink at the configured cache root or complain if the root is missing', async () => {
  const target = await download(cache);
  const link = path.join(root, 'link');
  await fs.symlink(cache, link, 'junction');

  await prune({ GRYPE_DB_CACHE_DIR: link });
  await prune({ GRYPE_DB_CACHE_DIR: path.join(root, 'missing') });

  await expect(fs.stat(target)).resolves.toBeDefined();
  expect(warn).not.toHaveBeenCalled();
});

test.each([
  { platform: 'darwin', cacheHome: ['Library', 'Caches'] },
  { platform: 'linux', cacheHome: ['.cache'] },
  { platform: 'win32', cacheHome: ['AppData', 'Local', 'cache'] },
] as const)(
  'uses the Grype $platform default when no cache or config was selected',
  async ({ platform, cacheHome }) => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.spyOn(os, 'platform').mockReturnValue(platform);
    const dir = await download(path.join(root, ...cacheHome, 'grype', 'db'));

    await prune({ XDG_CONFIG_DIRS: path.join(root, 'xdg-config-dirs') });

    await expect(fs.lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(warn).not.toHaveBeenCalled();
  },
);

test('uses the XDG cache when present and gives an explicit cache precedence', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const xdgCache = path.join(root, 'xdg-cache');
  const xdgDownload = await download(path.join(xdgCache, 'grype', 'db'));
  const explicitDownload = await download(cache);
  const env = { XDG_CACHE_HOME: '~/xdg-cache', XDG_CONFIG_HOME: path.join(root, 'configs') };

  await prune({ ...env, GRYPE_DB_CACHE_DIR: '~/cache', GRYPE_CONFIG: '/custom/config.yaml' }, true);

  await expect(fs.lstat(explicitDownload)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(xdgDownload)).resolves.toBeDefined();
  await prune(env);
  await expect(fs.lstat(xdgDownload)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('preserves the default cache if a config flag, environment var, or discovered config may select another', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const xdgHome = path.join(root, 'xdg-cache');
  const configDirs = path.join(root, 'xdg-config-dirs');
  const env = { XDG_CACHE_HOME: xdgHome, XDG_CONFIG_DIRS: configDirs };
  const dir = await download(path.join(xdgHome, 'grype', 'db'));
  await prune(env, true);
  await prune({ ...env, GRYPE_CONFIG: '/custom/config.yaml' });

  await fs.mkdir(path.join(configDirs, 'grype'), { recursive: true });
  await fs.writeFile(path.join(configDirs, 'grype', 'config.yml'), 'db: {cache-dir: /custom}');
  await prune(env);

  await expect(fs.lstat(dir)).resolves.toBeDefined();
  expect(warn).not.toHaveBeenCalled();
});

test('leaves unsupported tilde paths alone', async () => {
  await prune({ GRYPE_DB_CACHE_DIR: '~someone/cache' });
  expect(warn).not.toHaveBeenCalled();
});

test('does not treat the filesystem root or the user home as a Grype cache', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const dir = await download(root);
  const stat = vi.spyOn(fs, 'lstat');

  await prune({ GRYPE_DB_CACHE_DIR: root });
  await prune({ GRYPE_DB_CACHE_DIR: path.parse(root).root });

  expect(stat).not.toHaveBeenCalled();
  await expect(fs.lstat(dir)).resolves.toBeDefined();
});

test('does not treat an alias of the home directory as a Grype cache', async () => {
  const home = path.join(root, 'users', 'example');
  const dir = await download(home);
  const alias = path.join(root, 'alias');
  await fs.symlink(path.dirname(home), alias, 'junction');
  vi.spyOn(os, 'homedir').mockReturnValue(home);

  await prune({ GRYPE_DB_CACHE_DIR: path.join(alias, 'example') });

  await expect(fs.lstat(dir)).resolves.toBeDefined();
});

test('an absent home directory does not block cleanup at an explicit cache path', async () => {
  const dir = await download(cache);
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'no-home'));

  await prune();

  await expect(fs.lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('quietly skips a cache whose path disappears during canonicalization', async () => {
  const dir = await download(cache);
  vi.spyOn(fs, 'realpath').mockRejectedValueOnce(missingPath());

  await prune();

  await expect(fs.lstat(dir)).resolves.toBeDefined();
  expect(warn).not.toHaveBeenCalled();
});

test('quietly skips a cache or download whose directory disappears during listing', async () => {
  const dir = await download(cache);
  const readdir = fs.readdir.bind(fs);
  vi.spyOn(fs, 'readdir')
    .mockRejectedValueOnce(missingPath())
    .mockImplementationOnce(readdir)
    .mockRejectedValueOnce(missingPath('ENOTDIR'));

  await prune();
  await prune();

  await expect(fs.lstat(dir)).resolves.toBeDefined();
  expect(warn).not.toHaveBeenCalled();
});

test('warns about a deletion error and still checks the other downloads', async () => {
  const locked = await download(cache, 'grype-db-download1');
  const other = await download(cache, 'grype-db-download2');
  const rm = fs.rm.bind(fs);
  vi.spyOn(fs, 'rm').mockImplementation((filename, options) =>
    filename === locked ? Promise.reject(new Error('permission denied')) : rm(filename, options),
  );

  await prune();

  await expect(fs.lstat(locked)).resolves.toBeDefined();
  await expect(fs.lstat(other)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('grype-db-download1'));
});

test('warns if it cannot inspect the cache and lets command warm-up continue', async () => {
  vi.spyOn(fs, 'lstat').mockRejectedValue(new Error('cannot inspect'));

  await expect(prune()).resolves.toBeUndefined();

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot inspect'));
});

test('warns when probing for a custom config fails and leaves the default cache alone', async () => {
  const cacheHome = path.join(root, 'xdg-cache');
  const dir = await download(path.join(cacheHome, 'grype', 'db'));
  vi.spyOn(fs, 'readdir').mockRejectedValueOnce(new Error('permission denied'));

  await prune({ XDG_CACHE_HOME: cacheHome });

  await expect(fs.lstat(dir)).resolves.toBeDefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
});

test.each(['cache', 'candidate'])(
  'does not continue after a stalled %s read exceeds the deadline',
  async (which) => {
    const dir = await download(cache);
    const stalledPath = which === 'cache' ? cache : dir;
    vi.useFakeTimers();
    const stat = await fs.lstat(stalledPath);
    const stalled = Promise.withResolvers<typeof stat>();
    const started = Promise.withResolvers<void>();
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation((filename) => {
      if (filename === stalledPath) {
        started.resolve();
        return stalled.promise;
      }
      return lstat(filename);
    });
    const rm = vi.spyOn(fs, 'rm');
    const cleanup = prune();
    await started.promise;

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(cleanup).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup timed out'));
    stalled.resolve(stat);
    await vi.advanceTimersByTimeAsync(0);
    expect(rm).not.toHaveBeenCalled();
  },
);
