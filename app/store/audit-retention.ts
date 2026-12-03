/**
 * How long audit rows are kept. Read from DD_AUDIT_RETENTION_DAYS on every
 * call, so the prune timer, the startup warning and the API all agree on one
 * value without a copy to keep in sync.
 */
import { ddEnvVars } from '../configuration/index.js';
import { toPositiveInteger } from '../util/parse.js';

export const DEFAULT_AUDIT_RETENTION_DAYS = 30;
export const MAX_AUDIT_RETENTION_DAYS = 3650;

/**
 * Days to keep audit rows, from DD_AUDIT_RETENTION_DAYS. Anything that is not a
 * whole number from 1 to 3650 falls back to the 30-day default, so a typo can't
 * silently disable pruning or wipe the log. `invalid` lets startup say so once.
 */
export function readAuditRetention(): { days: number; invalid: boolean } {
  const rawValue = ddEnvVars.DD_AUDIT_RETENTION_DAYS;
  if (rawValue === undefined || rawValue.trim() === '') {
    return { days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: false };
  }
  const days = toPositiveInteger(rawValue, Number.NaN);
  if (Number.isNaN(days) || days > MAX_AUDIT_RETENTION_DAYS) {
    return { days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: true };
  }
  return { days, invalid: false };
}

export function getAuditRetentionDays(): number {
  return readAuditRetention().days;
}
