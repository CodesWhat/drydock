/**
 * The `from` and `to` bounds of an audit query.
 *
 * A bare date (`2026-11-29`) means the whole UTC day, so as a `to` bound it runs
 * to the last millisecond of that day instead of stopping at its midnight and
 * dropping everything that happened on the day the caller picked. Anything with
 * a time of day is taken exactly as written.
 */

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AuditDateRangeError = 'from' | 'to' | 'range';

export interface AuditDateRange {
  /** Set when the range is unusable; the bounds are then absent. */
  error?: AuditDateRangeError;
  fromMs?: number;
  toMs?: number;
}

function resolveBound(value: string | undefined, bound: 'from' | 'to'): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return Number.NaN;
  }
  return bound === 'to' && DATE_ONLY_PATTERN.test(value) ? parsed + DAY_MS - 1 : parsed;
}

/**
 * Resolve both bounds to epoch milliseconds, or say which one is unusable. An
 * unparseable bound names itself; a `from` after the `to` is a `range` error,
 * since it can only ever match nothing.
 */
export function resolveAuditDateRange(from?: string, to?: string): AuditDateRange {
  const fromMs = resolveBound(from, 'from');
  if (Number.isNaN(fromMs)) {
    return { error: 'from' };
  }
  const toMs = resolveBound(to, 'to');
  if (Number.isNaN(toMs)) {
    return { error: 'to' };
  }
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    return { error: 'range' };
  }
  return {
    ...(fromMs !== undefined ? { fromMs } : {}),
    ...(toMs !== undefined ? { toMs } : {}),
  };
}
