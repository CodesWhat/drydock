import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getErrorMessage } from '../util/error.js';

const DOWNLOAD_DIRECTORY = /^grype-db-download[0-9]{1,10}$/;
const DOWNLOAD_AGE_MARGIN_MS = 5 * 60 * 1000;
const CLEANUP_TIMEOUT_MS = 2_000;
const CONFIG_EXTENSIONS = [
  'json',
  'toml',
  'yaml',
  'yml',
  'properties',
  'props',
  'prop',
  'hcl',
  'tfvars',
  'dotenv',
  'env',
  'ini',
];

interface CleanupOptions {
  env: NodeJS.ProcessEnv;
  hasExplicitConfig: boolean;
  warmupTimeoutMs: number;
  warn: (message: string) => void;
}

function expandHome(value: string, home: string): string {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\')
    ? path.join(home, value.slice(1))
    : value;
}

function isRootOrHome(directory: string, home: string): boolean {
  return directory === path.parse(directory).root || path.relative(home, directory) === '';
}

function defaultLocations(env: NodeJS.ProcessEnv, home: string) {
  const platform = os.platform();
  if (platform === 'darwin') {
    return {
      cacheHome: path.join(home, 'Library', 'Caches'),
      configHome: path.join(home, 'Library', 'Application Support'),
      configDirs: [
        path.join(home, 'Library', 'Preferences'),
        '/Library/Application Support',
        '/Library/Preferences',
        path.join(home, '.config'),
      ],
    };
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return {
      cacheHome: path.join(local, 'cache'),
      configHome: local,
      configDirs: [
        env.ProgramData || path.resolve(path.parse(home).root, 'ProgramData'),
        env.APPDATA || path.join(home, 'AppData', 'Roaming'),
      ],
    };
  }
  return {
    cacheHome: path.join(home, '.cache'),
    configHome: path.join(home, '.config'),
    configDirs: ['/etc/xdg'],
  };
}

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return undefined;
  }
}

async function resolveCacheDir(options: CleanupOptions, signal: AbortSignal) {
  const { env, hasExplicitConfig } = options;
  const home = os.homedir();
  if (env.GRYPE_DB_CACHE_DIR) {
    const explicit = expandHome(env.GRYPE_DB_CACHE_DIR, home);
    // Grype rejects user-specific home expansion.
    if (explicit.startsWith('~')) return undefined;
    const directory = path.resolve(explicit);
    return isRootOrHome(directory, home) ? undefined : directory;
  }
  if (hasExplicitConfig || env.GRYPE_CONFIG) return undefined;

  const defaults = defaultLocations(env, home);
  const xdgPath = (value = '') => expandHome(value, home);
  const cacheHome = xdgPath(env.XDG_CACHE_HOME);
  const configHome = xdgPath(env.XDG_CONFIG_HOME);
  const configDirs = (env.XDG_CONFIG_DIRS ?? '')
    .split(path.delimiter)
    .map(xdgPath)
    .filter(path.isAbsolute);
  const configFiles = [
    '.grype',
    path.join('.grype', 'config'),
    path.join(home, '.grype'),
    ...(configDirs.length ? configDirs : defaults.configDirs)
      .concat(path.isAbsolute(configHome) ? configHome : defaults.configHome)
      .map((directory) => path.join(directory, 'grype', 'config')),
  ];
  for (const configFile of configFiles) {
    signal.throwIfAborted();
    const names = (await ifPresent(fs.readdir(path.dirname(configFile)))) ?? [];
    const expected = new Set(CONFIG_EXTENSIONS.map((ext) => `${path.basename(configFile)}.${ext}`));
    if (names.some((name) => expected.has(name.toLowerCase()))) {
      return undefined;
    }
  }
  return path.join(path.isAbsolute(cacheHome) ? cacheHome : defaults.cacheHome, 'grype', 'db');
}

function cleanupWarning(options: CleanupOptions, location: string, error: unknown) {
  options.warn(
    `Could not clean abandoned Grype database downloads at "${sanitizeLogParam(location)}" (${sanitizeLogParam(getErrorMessage(error))}); check the cache path and its permissions if temporary downloads keep accumulating`,
  );
}

async function isAbandonedDownload(candidate: string, cutoff: number, signal: AbortSignal) {
  const info = await ifPresent(fs.lstat(candidate));
  signal.throwIfAborted();
  if (!info?.isDirectory() || info.mtimeMs >= cutoff) return false;

  // Extracting into an existing file does not necessarily touch the directory.
  const entries = await ifPresent(fs.readdir(candidate));
  if (!entries) return false;
  for (const entry of entries) {
    signal.throwIfAborted();
    const file = await ifPresent(fs.lstat(path.join(candidate, entry)));
    if (!file?.isFile() || file.mtimeMs >= cutoff) return false;
  }
  return true;
}

async function listDownloadCandidates(cacheDir: string, signal: AbortSignal): Promise<string[]> {
  const root = await ifPresent(fs.lstat(cacheDir));
  signal.throwIfAborted();
  if (!root?.isDirectory()) return [];
  const realCache = await ifPresent(fs.realpath(cacheDir));
  signal.throwIfAborted();
  const home = os.homedir();
  const realHome = (await ifPresent(fs.realpath(home))) ?? home;
  signal.throwIfAborted();
  if (!realCache || isRootOrHome(realCache, realHome)) return [];
  const names = (await ifPresent(fs.readdir(realCache))) ?? [];
  return names
    .filter((name) => DOWNLOAD_DIRECTORY.test(name))
    .map((name) => path.join(realCache, name));
}

async function pruneDownloads(options: CleanupOptions, signal: AbortSignal) {
  const cutoff = Date.now() - options.warmupTimeoutMs - DOWNLOAD_AGE_MARGIN_MS;
  const cacheDir = await resolveCacheDir(options, signal);
  signal.throwIfAborted();
  if (!cacheDir) return;

  try {
    for (const candidate of await listDownloadCandidates(cacheDir, signal)) {
      signal.throwIfAborted();
      try {
        const abandoned = await isAbandonedDownload(candidate, cutoff, signal);
        signal.throwIfAborted();
        if (abandoned) await fs.rm(candidate, { recursive: true, force: true });
      } catch (error: unknown) {
        if (signal.aborted) return;
        cleanupWarning(options, candidate, error);
      }
    }
  } catch (error: unknown) {
    if (!signal.aborted) cleanupWarning(options, cacheDir, error);
  }
}

/** Reap only known download directories before the command warm-up can start a new one. */
export async function pruneStaleGrypeCommandDownloads(options: CleanupOptions): Promise<void> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`cleanup timed out after ${CLEANUP_TIMEOUT_MS}ms`);
      abort.abort(error);
      reject(error);
    }, CLEANUP_TIMEOUT_MS);
  });
  try {
    await Promise.race([pruneDownloads(options, abort.signal), deadline]);
  } catch (error: unknown) {
    cleanupWarning(options, options.env.GRYPE_DB_CACHE_DIR || 'the default Grype cache', error);
  } finally {
    clearTimeout(timer);
  }
}
