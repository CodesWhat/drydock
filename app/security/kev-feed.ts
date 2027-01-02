import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { getSecurityKevConfiguration } from '../configuration/index.js';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { withOutboundProxyFor } from '../registries/proxy.js';
import { resolveConfiguredPath } from '../runtime/paths.js';
import { getConfiguration as getStoreConfiguration } from '../store/index.js';
import { getErrorMessage } from '../util/error.js';
import {
  isKevCatalogActive,
  isKevCveId,
  KEV_MAX_FEED_BYTES,
  parseKevFeed,
  setKevCatalog,
} from './kev-catalog.js';

const logKev = log.child({ component: 'security.kev' });

const KEV_FETCH_TIMEOUT_MS = 30_000;
const KEV_MAX_REDIRECTS = 3;
const KEV_CACHE_DIRECTORY = 'kev';
const KEV_CACHE_FILE = 'known-exploited-vulnerabilities.json';

interface KevCacheDocument {
  url: string;
  fetchedAt: string;
  ids: string[];
}

interface KevFeedState {
  url: string;
  refreshMs: number;
}

let state: KevFeedState | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<boolean> | undefined;
/** Bumped on every init and shutdown, so a refresh that outlives its feed drops its result. */
let generation = 0;
let failureLogged = false;

function resolveCachePath(): string {
  const storePath = resolveConfiguredPath(getStoreConfiguration().path, { label: 'DD_STORE_PATH' });
  return path.join(storePath, KEV_CACHE_DIRECTORY, KEV_CACHE_FILE);
}

/**
 * The ids of the last good copy, or undefined when there is none, it is unreadable or it is
 * from another feed URL (a mirror switch must not reuse the old source's catalog).
 */
async function readCache(url: string): Promise<string[] | undefined> {
  try {
    // One handle, so the file that passes the size check is the file that gets read.
    const handle = await fs.promises.open(resolveCachePath(), 'r');
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > KEV_MAX_FEED_BYTES) {
        return undefined;
      }
      const document = JSON.parse(await handle.readFile('utf8')) as Partial<
        Record<keyof KevCacheDocument, unknown>
      >;
      if (document.url !== url || !Array.isArray(document.ids)) {
        return undefined;
      }
      const ids = document.ids.filter(isKevCveId);
      return ids.length > 0 ? ids : undefined;
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logKev.debug(`KEV cache not usable (${sanitizeLogParam(getErrorMessage(error))})`);
    }
    return undefined;
  }
}

async function writeCache(url: string, ids: string[]): Promise<void> {
  try {
    const cachePath = resolveCachePath();
    const document: KevCacheDocument = { url, fetchedAt: new Date().toISOString(), ids };
    const temporaryPath = `${cachePath}.${randomUUID()}.tmp`;
    await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
    try {
      await fs.promises.writeFile(temporaryPath, JSON.stringify(document), 'utf8');
      await fs.promises.rename(temporaryPath, cachePath);
    } catch (error: unknown) {
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  } catch (error: unknown) {
    logKev.debug(`KEV cache not written (${sanitizeLogParam(getErrorMessage(error))})`);
  }
}

async function fetchFeed(url: string): Promise<string[]> {
  const response = await axios.get<string>(
    url,
    withOutboundProxyFor(url, {
      timeout: KEV_FETCH_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: (data: unknown) => data,
      maxContentLength: KEV_MAX_FEED_BYTES,
      maxBodyLength: KEV_MAX_FEED_BYTES,
      maxRedirects: KEV_MAX_REDIRECTS,
      headers: { Accept: 'application/json' },
    }),
  );
  if (typeof response.data !== 'string') {
    throw new TypeError('KEV feed response is not text');
  }
  return parseKevFeed(response.data);
}

async function runRefresh(feed: KevFeedState, runGeneration: number): Promise<boolean> {
  try {
    const ids = await fetchFeed(feed.url);
    if (runGeneration !== generation) {
      return false;
    }
    setKevCatalog(ids);
    await writeCache(feed.url, ids);
    // A shutdown or re-init during the write: what follows belongs to the newer feed.
    if (runGeneration !== generation) {
      return false;
    }
    if (failureLogged) {
      logKev.info('KEV feed refresh succeeded again');
    }
    failureLogged = false;
    logKev.debug(`KEV catalog refreshed (${ids.length} entries)`);
    return true;
  } catch (error: unknown) {
    if (runGeneration !== generation) {
      return false;
    }
    const message = `KEV feed refresh failed (${sanitizeLogParam(getErrorMessage(error))}); ${
      isKevCatalogActive()
        ? 'keeping the last good copy'
        : 'no cached copy, KEV flags are unavailable'
    }`;
    // One warning per outage: the same failure on every cycle is noise.
    if (failureLogged) {
      logKev.debug(message);
    } else {
      failureLogged = true;
      logKev.warn(message);
    }
    return false;
  }
}

/**
 * Fetch the feed now and replace the catalog on success. Never rejects: a failed fetch keeps
 * whatever catalog is loaded. Joins a refresh already running. Resolves false when the feed
 * is off, the fetch failed or the feed was shut down meanwhile.
 */
export function refreshKevFeed(): Promise<boolean> {
  const feed = state;
  if (!feed) {
    return Promise.resolve(false);
  }
  if (!inFlight) {
    const running = runRefresh(feed, generation).finally(() => {
      if (inFlight === running) {
        inFlight = undefined;
      }
    });
    inFlight = running;
  }
  return inFlight;
}

function scheduleNextRefresh(feed: KevFeedState, scheduleGeneration: number): void {
  timer = setTimeout(() => {
    void refreshKevFeed().then(() => {
      if (scheduleGeneration === generation) {
        scheduleNextRefresh(feed, scheduleGeneration);
      }
    });
  }, feed.refreshMs);
  timer.unref();
}

/**
 * Start the KEV feed when `DD_SECURITY_KEV_ENABLED` is on: load the cached copy, then fetch on
 * start and on every refresh interval. With the feed off this does nothing, and in particular
 * makes no request. Never rejects. Resolves once the start fetch has finished, which can take
 * the fetch timeout, so callers that must not wait on it don't await this.
 */
export async function initKevFeed(): Promise<void> {
  shutdownKevFeed();
  let configuration: ReturnType<typeof getSecurityKevConfiguration>;
  try {
    configuration = getSecurityKevConfiguration();
  } catch (error: unknown) {
    logKev.error(`KEV feed disabled, invalid configuration (${getErrorMessage(error)})`);
    return;
  }
  if (!configuration.enabled) {
    return;
  }

  const feed: KevFeedState = { url: configuration.url, refreshMs: configuration.refreshMs };
  state = feed;
  const initGeneration = generation;
  const cached = await readCache(feed.url);
  if (initGeneration !== generation) {
    return;
  }
  if (cached) {
    setKevCatalog(cached);
    logKev.info(`KEV catalog loaded from cache (${cached.length} entries)`);
  }
  scheduleNextRefresh(feed, initGeneration);
  // The timer above covers the later refreshes; this is the one on start.
  await refreshKevFeed();
}

/** Stop refreshing and drop the catalog. */
export function shutdownKevFeed(): void {
  generation += 1;
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  state = undefined;
  inFlight = undefined;
  failureLogged = false;
  setKevCatalog(undefined);
}
