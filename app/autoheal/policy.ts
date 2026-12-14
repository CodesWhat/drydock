import { logWarn } from '../log/warn.js';
import { ddAutoheal, ddAutohealCooldown, ddAutohealDelay, ddAutohealMaxRetries } from './labels.js';

/** Default wait after a container goes unhealthy, before a restart: 30s. */
export const AUTOHEAL_DEFAULT_DELAY_MS = 30 * 1000;
/** Default restarts per unhealthy episode before giving up. */
export const AUTOHEAL_DEFAULT_MAX_RETRIES = 3;
/** Default minimum time between restarts: 5m. */
export const AUTOHEAL_DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

/** Upper bound for delay and cooldown: 24h. */
export const AUTOHEAL_MAX_DURATION_MS = 24 * 60 * 60 * 1000;
/** Upper bound for max-retries. */
export const AUTOHEAL_MAX_RETRIES_LIMIT = 100;

export interface AutohealDefaults {
  enabled: boolean;
  delayMs: number;
  maxRetries: number;
  cooldownMs: number;
}

export type AutohealPolicy = AutohealDefaults;

export const BUILT_IN_AUTOHEAL_DEFAULTS: Readonly<AutohealDefaults> = Object.freeze({
  enabled: false,
  delayMs: AUTOHEAL_DEFAULT_DELAY_MS,
  maxRetries: AUTOHEAL_DEFAULT_MAX_RETRIES,
  cooldownMs: AUTOHEAL_DEFAULT_COOLDOWN_MS,
});

const DURATION_PATTERN = /^(\d+)([smh]?)$/;
const DURATION_UNIT_MS: Record<string, number> = { '': 1000, s: 1000, m: 60_000, h: 3_600_000 };

/**
 * Parse an auto-heal duration into milliseconds. The app has no shared
 * duration format (rollback labels are plain milliseconds), so this accepts a
 * non-negative integer plus an optional unit: `s`, `m` or `h`. A bare integer
 * is seconds ("30" and "30s" are the same). Returns undefined when the value
 * is malformed or above the 24h bound.
 */
export function parseAutohealDuration(raw: string): number | undefined {
  const match = DURATION_PATTERN.exec(raw.trim().toLowerCase());
  if (!match) {
    return undefined;
  }
  const ms = Number(match[1]) * DURATION_UNIT_MS[match[2]];
  return Number.isSafeInteger(ms) && ms <= AUTOHEAL_MAX_DURATION_MS ? ms : undefined;
}

/** Parse a max-retries value: an integer from 0 to 100, else undefined. */
export function parseAutohealMaxRetries(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const value = Number(trimmed);
  return value <= AUTOHEAL_MAX_RETRIES_LIMIT ? value : undefined;
}

/** Parse a boolean label the way dd.watch is read: case-insensitive true/false. */
export function parseAutohealBoolean(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  return undefined;
}

// An invalid label would otherwise warn on every poll. Warn once per
// container, label and bad value for the life of the process.
const warnedInvalidLabels = new Set<string>();

function readLabel<T>(
  labels: Record<string, string> | undefined,
  labelName: string,
  parse: (raw: string) => T | undefined,
  fallback: T,
  containerName: string | undefined,
): T {
  const raw = labels?.[labelName];
  if (raw === undefined) {
    return fallback;
  }
  const parsed = parse(raw);
  if (parsed !== undefined) {
    return parsed;
  }
  const key = `${containerName ?? ''}\u0000${labelName}\u0000${raw}`;
  if (!warnedInvalidLabels.has(key)) {
    warnedInvalidLabels.add(key);
    logWarn(
      `Container ${containerName ?? '(unknown)'}: invalid value "${raw}" for label ${labelName}, using ${String(fallback)}`,
    );
  }
  return fallback;
}

/**
 * Resolve a container's auto-heal policy. Each field comes from its label when
 * the label is valid, else from `defaults` (the env/built-in values). Off
 * unless `dd.autoheal=true` or `defaults.enabled`, and `dd.autoheal=false`
 * opts a container out of a global enable.
 */
export function resolveAutohealPolicy(
  labels: Record<string, string> | undefined,
  defaults: AutohealDefaults,
  context: { containerName?: string } = {},
): AutohealPolicy {
  const { containerName } = context;
  return {
    enabled: readLabel(labels, ddAutoheal, parseAutohealBoolean, defaults.enabled, containerName),
    delayMs: readLabel(
      labels,
      ddAutohealDelay,
      parseAutohealDuration,
      defaults.delayMs,
      containerName,
    ),
    maxRetries: readLabel(
      labels,
      ddAutohealMaxRetries,
      parseAutohealMaxRetries,
      defaults.maxRetries,
      containerName,
    ),
    cooldownMs: readLabel(
      labels,
      ddAutohealCooldown,
      parseAutohealDuration,
      defaults.cooldownMs,
      containerName,
    ),
  };
}
