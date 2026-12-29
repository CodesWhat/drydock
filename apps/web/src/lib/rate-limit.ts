/**
 * Fixed-window in-memory rate limiter. State lives in one server instance, so on
 * a multi-instance deploy each instance counts separately and a cold start
 * resets it. That is best effort: enough to blunt a single crawler hammering
 * /api/search, not a security boundary.
 */
export type RateLimiter = (key: string, now?: number) => boolean;

function evictExpired(hits: Map<string, { start: number }>, cutoff: number, maxKeys: number) {
  for (const [key, entry] of hits) {
    if (entry.start <= cutoff) hits.delete(key);
  }
  if (hits.size >= maxKeys) hits.clear();
}

export function createRateLimiter(limit: number, windowMs: number, maxKeys = 5000): RateLimiter {
  const hits = new Map<string, { start: number; count: number }>();

  return (key, now = Date.now()) => {
    const entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      if (hits.size >= maxKeys) {
        evictExpired(hits, now - windowMs, maxKeys);
      }
      hits.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

export function clientIp(headers: Headers): string {
  return (
    headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
  );
}
