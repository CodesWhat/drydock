import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  _resetAuditThrottleForTests,
  shouldAuditWithinWindow,
  trackThrottleRoute,
} from './audit-throttle.js';

const WINDOW = 60_000;

describe('audit throttle mutant coverage', () => {
  beforeEach(() => {
    _resetAuditThrottleForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('defaults the clock to Date.now()', () => {
    expect(shouldAuditWithinWindow('clock')).toBe(true);
    vi.setSystemTime(Date.now() + WINDOW - 1);
    expect(shouldAuditWithinWindow('clock')).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect(shouldAuditWithinWindow('clock')).toBe(true);
  });

  test('a throttled call does not extend the window', () => {
    expect(shouldAuditWithinWindow('k', 0)).toBe(true);
    expect(shouldAuditWithinWindow('k', WINDOW - 1)).toBe(false);
    expect(shouldAuditWithinWindow('k', WINDOW)).toBe(true);
  });

  test('a full table sweep keeps entries that are still inside their window', () => {
    // k-0 is first in insertion order and still fresh; the other 999 are long expired.
    shouldAuditWithinWindow('k-0', 100_000);
    for (let i = 1; i < 1000; i += 1) {
      shouldAuditWithinWindow(`k-${i}`, 0);
    }
    expect(shouldAuditWithinWindow('extra', 120_000)).toBe(true);
    // k-0 survived the sweep, so it is still throttled.
    expect(shouldAuditWithinWindow('k-0', 120_001)).toBe(false);
    // The expired ones were swept, so they are audited again.
    expect(shouldAuditWithinWindow('k-1', 120_002)).toBe(true);
  });

  test('a full table sweep treats an entry exactly one window old as expired', () => {
    shouldAuditWithinWindow('k-0', 119_999);
    shouldAuditWithinWindow('k-1', 60_000);
    for (let i = 2; i < 1000; i += 1) {
      shouldAuditWithinWindow(`k-${i}`, 119_999);
    }
    expect(shouldAuditWithinWindow('extra', 120_000)).toBe(true);
    // k-1 (age == window) was swept, which freed room, so the oldest key k-0 was not dropped.
    expect(shouldAuditWithinWindow('k-0', 120_001)).toBe(false);
  });

  test('a full table sweep keeps an entry one millisecond short of the window', () => {
    shouldAuditWithinWindow('k-0', 60_002);
    for (let i = 1; i < 1000; i += 1) {
      shouldAuditWithinWindow(`k-${i}`, 0);
    }
    expect(shouldAuditWithinWindow('extra', 120_000)).toBe(true);
    expect(shouldAuditWithinWindow('k-0', 120_001)).toBe(false);
  });

  test('a table below the cap is not swept or trimmed', () => {
    for (let i = 0; i < 999; i += 1) {
      shouldAuditWithinWindow(`k-${i}`, 1000 + i);
    }
    expect(shouldAuditWithinWindow('extra', 3000)).toBe(true);
    expect(shouldAuditWithinWindow('k-0', 3001)).toBe(false);
  });
});

describe('trackThrottleRoute property descriptor', () => {
  test('exposes route as an enumerable, configurable accessor', () => {
    const req: Record<string, unknown> = { method: 'GET', baseUrl: '/a' };
    trackThrottleRoute(req);
    const descriptor = Object.getOwnPropertyDescriptor(req, 'route');
    expect(descriptor?.enumerable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
    expect(Object.keys(req)).toContain('route');
  });

  test('can be tracked twice on the same request', () => {
    const req: Record<string, unknown> = { method: 'GET', baseUrl: '/a' };
    trackThrottleRoute(req);
    expect(() => trackThrottleRoute(req)).not.toThrow();
  });

  test('a key re-audited after its window moves to the newest end, so eviction drops a truly older key', () => {
    _resetAuditThrottleForTests();
    expect(shouldAuditWithinWindow('x', 0)).toBe(true);
    for (let i = 0; i < 998; i += 1) {
      shouldAuditWithinWindow(`other-${i}`, 65_000);
    }
    expect(shouldAuditWithinWindow('x', 70_000)).toBe(true);
    expect(shouldAuditWithinWindow('extra', 70_001)).toBe(true);
    expect(shouldAuditWithinWindow('extra-2', 70_001)).toBe(true);
    expect(shouldAuditWithinWindow('x', 70_002)).toBe(false);
    expect(shouldAuditWithinWindow('other-0', 70_003)).toBe(true);
  });
});
