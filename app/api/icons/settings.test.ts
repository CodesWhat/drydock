import { ddEnvVars } from '../../configuration/index.js';
import { daysToMs } from '../../model/maturity-policy.js';
import * as settings from './settings.js';

const ICON_ENV_KEYS = [
  'DD_ICON_CACHE_TTL_MS',
  'DD_ICON_CACHE_MAX_FILES',
  'DD_ICON_CACHE_MAX_BYTES',
  'DD_ICON_CACHE_ENFORCEMENT_INTERVAL_MS',
  'DD_ICON_IN_FLIGHT_TIMEOUT_MS',
  'DD_ICON_PROXY_RATE_LIMIT_WINDOW_MS',
  'DD_ICON_PROXY_RATE_LIMIT_MAX',
] as const;

let originalEnvValues: Record<string, string | undefined> = {};

describe('icons/settings', () => {
  beforeEach(() => {
    originalEnvValues = {};
    for (const key of ICON_ENV_KEYS) {
      originalEnvValues[key] = ddEnvVars[key];
      delete ddEnvVars[key];
    }
  });

  afterEach(() => {
    for (const key of ICON_ENV_KEYS) {
      const value = originalEnvValues[key];
      if (value === undefined) {
        delete ddEnvVars[key];
      } else {
        ddEnvVars[key] = value;
      }
    }
  });

  test('uses documented defaults when icon cache env vars are unset', () => {
    expect(settings.getIconCacheTtlMs()).toBe(daysToMs(30));
    expect(settings.getIconCacheMaxFiles()).toBe(5000);
    expect(settings.getIconCacheMaxBytes()).toBe(100 * 1024 * 1024);
    expect(settings.getIconCacheEnforcementIntervalMs()).toBe(10 * 1000);
    expect(settings.getIconProxyRateLimitWindowMs()).toBe(60 * 1000);
    expect(settings.getIconProxyRateLimitMax()).toBe(100);
  });

  test('applies positive integer overrides from environment', () => {
    ddEnvVars.DD_ICON_CACHE_TTL_MS = '9000';
    ddEnvVars.DD_ICON_CACHE_MAX_FILES = '7';
    ddEnvVars.DD_ICON_CACHE_MAX_BYTES = '4096';
    ddEnvVars.DD_ICON_CACHE_ENFORCEMENT_INTERVAL_MS = '250';
    ddEnvVars.DD_ICON_PROXY_RATE_LIMIT_WINDOW_MS = '1234';
    ddEnvVars.DD_ICON_PROXY_RATE_LIMIT_MAX = '9';

    expect(settings.getIconCacheTtlMs()).toBe(9000);
    expect(settings.getIconCacheMaxFiles()).toBe(7);
    expect(settings.getIconCacheMaxBytes()).toBe(4096);
    expect(settings.getIconCacheEnforcementIntervalMs()).toBe(250);
    expect(settings.getIconProxyRateLimitWindowMs()).toBe(1234);
    expect(settings.getIconProxyRateLimitMax()).toBe(9);
  });

  test('falls back to defaults when env overrides are non-positive or invalid', () => {
    ddEnvVars.DD_ICON_CACHE_TTL_MS = '0';
    ddEnvVars.DD_ICON_CACHE_MAX_FILES = '-1';
    ddEnvVars.DD_ICON_CACHE_MAX_BYTES = 'not-a-number';
    ddEnvVars.DD_ICON_CACHE_ENFORCEMENT_INTERVAL_MS = '';
    ddEnvVars.DD_ICON_PROXY_RATE_LIMIT_WINDOW_MS = '-100';
    ddEnvVars.DD_ICON_PROXY_RATE_LIMIT_MAX = '0';

    expect(settings.getIconCacheTtlMs()).toBe(daysToMs(30));
    expect(settings.getIconCacheMaxFiles()).toBe(5000);
    expect(settings.getIconCacheMaxBytes()).toBe(100 * 1024 * 1024);
    expect(settings.getIconCacheEnforcementIntervalMs()).toBe(10 * 1000);
    expect(settings.getIconProxyRateLimitWindowMs()).toBe(60 * 1000);
    expect(settings.getIconProxyRateLimitMax()).toBe(100);
  });

  test('reads in-flight timeout from env at call time', () => {
    expect(settings.getIconInFlightTimeoutMs()).toBe(15 * 1000);

    ddEnvVars.DD_ICON_IN_FLIGHT_TIMEOUT_MS = '22';
    expect(settings.getIconInFlightTimeoutMs()).toBe(22);

    ddEnvVars.DD_ICON_IN_FLIGHT_TIMEOUT_MS = '-1';
    expect(settings.getIconInFlightTimeoutMs()).toBe(15 * 1000);
  });

  test('treats 403 and 404 as missing upstream icon statuses', () => {
    expect(settings.MISSING_UPSTREAM_STATUS_CODES.has(403)).toBe(true);
    expect(settings.MISSING_UPSTREAM_STATUS_CODES.has(404)).toBe(true);
    expect(settings.MISSING_UPSTREAM_STATUS_CODES.has(500)).toBe(false);
  });
});
