import { beforeEach, describe, expect, test } from 'vitest';
import {
  _resetAuditThrottleForTests,
  shouldAuditWithinWindow,
  throttleRouteOf,
  trackThrottleRoute,
} from './audit-throttle.js';

describe('shouldAuditWithinWindow', () => {
  beforeEach(() => {
    _resetAuditThrottleForTests();
  });

  test('lets the first failure through and holds repeats for a minute', () => {
    expect(shouldAuditWithinWindow('a', 1000)).toBe(true);
    expect(shouldAuditWithinWindow('a', 1000 + 59_999)).toBe(false);
    expect(shouldAuditWithinWindow('a', 1000 + 60_000)).toBe(true);
  });

  test('tracks each key on its own', () => {
    expect(shouldAuditWithinWindow('a', 1000)).toBe(true);
    expect(shouldAuditWithinWindow('b', 1000)).toBe(true);
  });

  test('sweeps expired keys when the table is full', () => {
    for (let i = 0; i < 1000; i += 1) {
      shouldAuditWithinWindow(`old-${i}`, 0);
    }
    expect(shouldAuditWithinWindow('fresh', 120_000)).toBe(true);
    // The swept keys are gone, so one of them is audited again.
    expect(shouldAuditWithinWindow('old-0', 120_001)).toBe(true);
  });

  test('drops the oldest key when every tracked key is still inside its window', () => {
    for (let i = 0; i < 1000; i += 1) {
      shouldAuditWithinWindow(`k-${i}`, 5000 + i);
    }
    expect(shouldAuditWithinWindow('extra', 6100)).toBe(true);
    expect(shouldAuditWithinWindow('k-0', 6101)).toBe(true);
    expect(shouldAuditWithinWindow('k-999', 6102)).toBe(false);
  });
});

describe('throttleRouteOf', () => {
  test('keys a matched route on its pattern, never the concrete path', () => {
    expect(
      throttleRouteOf({
        method: 'POST',
        baseUrl: '/api/v1/containers',
        route: { path: '/:id/update' },
      }),
    ).toBe('POST /api/v1/containers/:id/update');
  });

  test('keys an unmatched request on its mount', () => {
    expect(throttleRouteOf({ method: 'PUT', baseUrl: '/api/v1' })).toBe('PUT /api/v1');
  });

  test('treats a root route as the mount itself', () => {
    expect(throttleRouteOf({ method: 'GET', baseUrl: '/x', route: { path: '/' } })).toBe('GET /x');
  });

  test('copes with a request that has no method, mount or route', () => {
    expect(throttleRouteOf({})).toBe('UNKNOWN ');
  });

  test('ignores a non-string route path', () => {
    expect(throttleRouteOf({ method: 'POST', route: { path: /x/ } })).toBe('POST ');
  });
});

describe('trackThrottleRoute', () => {
  test('keeps the mount the route was matched in after the router restores it', () => {
    const req: { method: string; baseUrl: string; route?: { path: string } } = {
      method: 'DELETE',
      baseUrl: '',
    };
    const keyOf = trackThrottleRoute(req);
    req.baseUrl = '/api/v1/groups';
    req.route = { path: '/:id' };
    req.baseUrl = '';
    expect(keyOf()).toBe('DELETE /api/v1/groups/:id');
    expect(req.route).toEqual({ path: '/:id' });
  });

  test('uses what the request already carried when nothing is matched later', () => {
    const req = { method: 'POST', baseUrl: '/api/v1', route: { path: '/x' } };
    expect(trackThrottleRoute(req)()).toBe('POST /api/v1/x');
  });
});
