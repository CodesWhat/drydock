/**
 * Lets a repeating failure write one audit row a minute instead of one per
 * attempt. A viewer probing admin routes, a script retrying a forbidden call, or
 * a broken handler hit in a loop would otherwise fill the audit table. The
 * Prometheus counters stay unthrottled, so the volume is never hidden.
 */

const AUDIT_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 1000;

interface RouteLike {
  method?: string;
  baseUrl?: string;
  route?: { path?: unknown };
}

/**
 * A bounded key for "the same route": the method plus the matched route pattern
 * (`POST /api/v1/containers/:id/update`), or the mount when nothing matched. It
 * never includes the concrete request path, which a caller controls, so a loop
 * over made-up URLs can't mint a throttle slot per request and can't churn the
 * tracked keys that guard other actors' rows.
 */
export function throttleRouteOf(req: RouteLike): string {
  const method = req.method ?? 'UNKNOWN';
  const mount = req.baseUrl ?? '';
  const pattern =
    typeof req.route?.path === 'string' && req.route.path !== '/' ? req.route.path : '';
  return `${method} ${mount}${pattern}`;
}

/**
 * Follows the route a request matches as it goes through the routers, and
 * returns a function that gives its throttle key at any later point.
 *
 * Reading `baseUrl` and `route` when the response finishes isn't enough: when a
 * handler throws, the error reaches the global handler after the router has put
 * `baseUrl` back to the outer mount while `route` still holds the inner route,
 * so every `DELETE /:id` in the API would share one key. The router assigns
 * `req.route` while `baseUrl` is still the mount the route matched in, so the
 * mount is captured on that assignment.
 */
export function trackThrottleRoute(req: RouteLike): () => string {
  let route = req.route;
  let baseUrl = req.baseUrl;
  Object.defineProperty(req, 'route', {
    configurable: true,
    enumerable: true,
    get: () => route,
    set: (matched: RouteLike['route']) => {
      route = matched;
      baseUrl = req.baseUrl;
    },
  });
  return () => throttleRouteOf({ method: req.method, baseUrl, route });
}

const lastAuditedAt = new Map<string, number>();

/**
 * True when `key` has not been audited in the last minute, and records it as
 * audited now. Callers build the key from whatever should count as "the same
 * failure": the actor and the route.
 */
export function shouldAuditWithinWindow(key: string, now: number = Date.now()): boolean {
  const last = lastAuditedAt.get(key);
  if (last !== undefined && now - last < AUDIT_WINDOW_MS) {
    return false;
  }
  // Re-insert so a re-audited key moves to the newest end of the eviction order.
  lastAuditedAt.delete(key);
  if (lastAuditedAt.size >= MAX_TRACKED_KEYS) {
    for (const [trackedKey, at] of lastAuditedAt) {
      if (now - at >= AUDIT_WINDOW_MS) {
        lastAuditedAt.delete(trackedKey);
      }
    }
    if (lastAuditedAt.size >= MAX_TRACKED_KEYS) {
      // Every tracked entry is still inside its window; drop the oldest.
      lastAuditedAt.delete(lastAuditedAt.keys().next().value as string);
    }
  }
  lastAuditedAt.set(key, now);
  return true;
}

export function _resetAuditThrottleForTests(): void {
  lastAuditedAt.clear();
}
