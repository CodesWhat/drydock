/**
 * Simple in-memory per-host token bucket rate limiter.
 *
 * Prevents Drydock from self-inflicting 429s by bursting too fast
 * within a cron cycle. Single Map — no cleanup needed in a long-running process.
 */

import { sleep } from '../util/sleep.js';

export interface BucketConfig {
  /** Unique key identifying the bucket (typically the hostname). */
  key: string;
  /** Token refill rate: tokens added per second. */
  ratePerSec: number;
  /** Maximum token capacity (burst size). */
  burst: number;
}

interface Bucket {
  tokens: number;
  lastRefillAt: number;
  ratePerSec: number;
  burst: number;
}

const buckets = new Map<string, Bucket>();

function getOrCreateBucket(config: BucketConfig): Bucket {
  if (config.ratePerSec <= 0) {
    throw new Error('BucketConfig.ratePerSec must be > 0');
  }
  let bucket = buckets.get(config.key);
  if (!bucket) {
    bucket = {
      tokens: config.burst,
      lastRefillAt: Date.now(),
      ratePerSec: config.ratePerSec,
      burst: config.burst,
    };
    buckets.set(config.key, bucket);
  }
  return bucket;
}

function refill(bucket: Bucket): void {
  const now = Date.now();
  const elapsed = (now - bucket.lastRefillAt) / 1000;
  const added = elapsed * bucket.ratePerSec;
  bucket.tokens = Math.min(bucket.burst, bucket.tokens + added);
  bucket.lastRefillAt = now;
}

/**
 * Sleep for one refill interval, ending early with the signal's reason when it
 * aborts. The timer and the listener each clear the other, so neither outlives
 * the wait.
 */
function sleepUntilRefill(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return sleep(ms);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Acquire one token for the given bucket, waiting if necessary.
 *
 * With a `signal`, the wait ends when it aborts: the promise rejects with the
 * signal's reason and no token is spent. An already-aborted signal rejects
 * before the bucket is touched, even when a token is available.
 */
export async function acquireToken(config: BucketConfig, signal?: AbortSignal): Promise<void> {
  const bucket = getOrCreateBucket(config);

  while (true) {
    signal?.throwIfAborted();
    refill(bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return;
    }

    // Wait for enough time to accumulate one token
    const waitMs = Math.ceil(((1 - bucket.tokens) / bucket.ratePerSec) * 1000);
    await sleepUntilRefill(waitMs, signal);
  }
}

/** Conservative per-host rate limits. */
const HOST_CONFIGS: Array<{ pattern: RegExp; ratePerSec: number; burst: number }> = [
  { pattern: /^(ghcr\.io|pkg-containers\.githubusercontent\.com)$/, ratePerSec: 2, burst: 10 },
  {
    pattern: /^(registry-1\.docker\.io|auth\.docker\.io|production\.cloudflare\.docker\.com)$/,
    ratePerSec: 2,
    burst: 10,
  },
  { pattern: /^api\.github\.com$/, ratePerSec: 1, burst: 3 },
  // AWS ECR Public throttles anonymous reads harder than the 5/s default
  // allows for. A compose stack pulled from one ECR namespace (Supabase
  // self-host is the common case) puts a dozen containers on this host in the
  // same cycle and drew widespread 429s at the default.
  { pattern: /^public\.ecr\.aws$/, ratePerSec: 2, burst: 10 },
];

const DEFAULT_RATE_PER_SEC = 5;
const DEFAULT_BURST = 10;

/**
 * Memoized BucketConfig by hostname. Keying by the full URL grew without bound, because every
 * registry path (and every signed CDN redirect URL) is unique.
 */
const bucketConfigCache = new Map<string, BucketConfig>();

/**
 * Map a full URL to its bucket config (key + rate limits).
 * Results are memoized by hostname, so URLs on the same host share one object instance.
 */
export function getBucketForUrl(url: string): BucketConfig {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = url;
  }

  const cached = bucketConfigCache.get(hostname);
  if (cached) {
    return cached;
  }

  let config: BucketConfig | undefined;
  for (const { pattern, ratePerSec, burst } of HOST_CONFIGS) {
    if (pattern.test(hostname)) {
      config = { key: hostname, ratePerSec, burst };
      break;
    }
  }

  if (!config) {
    config = { key: hostname, ratePerSec: DEFAULT_RATE_PER_SEC, burst: DEFAULT_BURST };
  }

  bucketConfigCache.set(hostname, config);
  return config;
}
