import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// A stream's session is asked about again on a timer. Every session here has
// a live row unless a test takes it away; an OIDC user needs no factor store.
const { mockGetSession } = vi.hoisted(() => ({
  mockGetSession: vi.fn((sid: string) => ({
    sid,
    expiresAt: Number.MAX_SAFE_INTEGER,
    data: JSON.stringify({
      passport: { user: JSON.stringify({ v: 2, kind: 'oidc', username: 'alice' }) },
    }),
  })),
}));
vi.mock('../../store/session.js', () => ({ getSession: mockGetSession }));

// A key's standing is read from the store on the same timer; every key is live
// unless a test ends it.
const { mockIsApiKeyLive } = vi.hoisted(() => ({ mockIsApiKeyLive: vi.fn(() => true) }));
vi.mock('../../store/api-key.js', () => ({ isApiKeyLive: mockIsApiKeyLive }));

import logger from '../../log/index.js';
import { validateOpenApiJsonResponse } from '../openapi-contract.js';
import {
  closeStreamsForLocalSubjects,
  closeStreamsForRevokedApiKeys,
  closeStreamsForRevokedSessions,
} from '../session-streams.js';
import { createStatsHandlers, createSummaryStatsHandlers } from './stats.js';

function createResponse() {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  const response = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    writeHead: vi.fn(),
    write: vi.fn().mockReturnValue(true),
    flushHeaders: vi.fn(),
    flush: vi.fn(),
    destroy: vi.fn(),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners[event] = handler;
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (listeners[event] === handler) {
        delete listeners[event];
      }
    }),
    emit(event: string, ...args: unknown[]) {
      listeners[event]?.(...args);
    },
    listenerCount(event: string) {
      return listeners[event] ? 1 : 0;
    },
  };
  return response;
}

function createRequest(overrides: Record<string, unknown> = {}) {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  return {
    params: {},
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners[event] = handler;
    }),
    emit(event: string, ...args: unknown[]) {
      listeners[event]?.(...args);
    },
    ...overrides,
  };
}

const HEADER_SUBJECT = 'a'.repeat(64);

/** What an `Authorization: Basic` header resolves to: a local account and its stable subject. */
function basicPrincipal(subjectId = HEADER_SUBJECT) {
  return {
    kind: 'basic',
    username: 'alice',
    identity: {
      subjectId,
      providerId: 'basic.default',
      assurance: 'password',
      factorVersion: 0,
      issuedAt: 1,
    },
  };
}

function createHarness() {
  const containersById = new Map([
    ['c1', { id: 'c1', name: 'web', status: 'running', watcher: 'local' }],
    ['c2', { id: 'c2', name: 'db', watcher: 'local' }],
  ]);
  const getContainer = vi.fn((id: string) => containersById.get(id));
  const watch = vi.fn(() => vi.fn());
  const touch = vi.fn();
  let subscriptionHandler: ((snapshot: unknown) => void) | undefined;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((_containerId: string, handler: (snapshot: unknown) => void) => {
    subscriptionHandler = handler;
    return unsubscribe;
  });
  const getLatest = vi.fn((id: string) =>
    id === 'c1'
      ? {
          containerId: 'c1',
          cpuPercent: 10,
        }
      : undefined,
  );
  const getHistory = vi.fn((id: string) =>
    id === 'c1' ? [{ containerId: 'c1', cpuPercent: 8 }] : [],
  );

  const handlers = createStatsHandlers({
    storeContainer: {
      getContainer,
    },
    statsCollector: {
      watch,
      touch,
      subscribe,
      getLatest,
      getHistory,
    },
  });

  return {
    handlers,
    getContainer,
    watch,
    touch,
    subscribe,
    getLatest,
    getHistory,
    unsubscribe,
    emitSnapshot(snapshot: unknown) {
      subscriptionHandler?.(snapshot);
    },
  };
}

describe('api/container/stats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  test('returns latest snapshot and history for a container', () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'c1' },
    });
    const res = createResponse();

    harness.handlers.getContainerStats(req as any, res as any);

    expect(harness.touch).toHaveBeenCalledWith('c1');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: { containerId: 'c1', cpuPercent: 10 },
      history: [{ containerId: 'c1', cpuPercent: 8 }],
    });
  });

  test('returns 404 when container does not exist', () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'missing' },
    });
    const res = createResponse();

    harness.handlers.getContainerStats(req as any, res as any);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
  });

  test('returns null stats when no latest snapshot is available yet', () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'c2' },
    });
    const res = createResponse();

    harness.handlers.getContainerStats(req as any, res as any);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: null,
      history: [],
    });
  });

  test('streams container stats over SSE with heartbeat and cleans up on disconnect', async () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'c1' },
    });
    const res = createResponse();
    const releaseWatch = vi.fn();
    harness.watch.mockReturnValue(releaseWatch);

    harness.handlers.streamContainerStats(req as any, res as any);

    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    expect(harness.watch).toHaveBeenCalledWith('c1');
    expect(harness.subscribe).toHaveBeenCalledWith('c1', expect.any(Function));
    expect(res.write).toHaveBeenCalledWith(
      `event: dd:container-stats\ndata: ${JSON.stringify({
        containerId: 'c1',
        cpuPercent: 10,
      })}\n\n`,
    );

    harness.emitSnapshot({ containerId: 'c1', cpuPercent: 22 });
    expect(res.write).toHaveBeenCalledWith(
      `event: dd:container-stats\ndata: ${JSON.stringify({
        containerId: 'c1',
        cpuPercent: 22,
      })}\n\n`,
    );

    await vi.advanceTimersByTimeAsync(15_000);
    expect(res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');

    const writeCountBeforeDrain = res.write.mock.calls.length;
    res.emit('drain');
    expect(res.write).toHaveBeenCalledTimes(writeCountBeforeDrain);

    req.emit('close');
    req.emit('aborted');
    expect(harness.unsubscribe).toHaveBeenCalledTimes(1);
    expect(releaseWatch).toHaveBeenCalledTimes(1);
  });

  test('streams container stats without an initial event when no snapshot exists yet', () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'c2' },
    });
    const res = createResponse();

    harness.handlers.streamContainerStats(req as any, res as any);

    expect(harness.watch).toHaveBeenCalledWith('c2');
    expect(harness.subscribe).toHaveBeenCalledWith('c2', expect.any(Function));
    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('dd:container-stats'));
  });

  test('coalesces blocked container snapshots and resumes with only the latest on drain', async () => {
    const harness = createHarness();
    const req = createRequest({ params: { id: 'c1' } });
    const res = createResponse();
    const releaseWatch = vi.fn();
    harness.watch.mockReturnValue(releaseWatch);
    res.write.mockImplementation((event: string) => !event.includes('"cpuPercent":20'));

    harness.handlers.streamContainerStats(req as any, res as any);
    harness.emitSnapshot({ containerId: 'c1', cpuPercent: 20 });
    const blockedWriteCount = res.write.mock.calls.length;
    harness.emitSnapshot({ containerId: 'c1', cpuPercent: 30 });
    harness.emitSnapshot({ containerId: 'c1', cpuPercent: 40 });
    await vi.advanceTimersByTimeAsync(15_000);

    expect(res.write).toHaveBeenCalledTimes(blockedWriteCount);
    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('"cpuPercent":30'));
    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('dd:heartbeat'));

    res.emit('drain');

    expect(res.write).toHaveBeenCalledTimes(blockedWriteCount + 1);
    expect(res.write).toHaveBeenLastCalledWith(expect.stringContaining('"cpuPercent":40'));

    req.emit('close');
    expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
    expect(res.listenerCount('drain')).toBe(0);
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(releaseWatch).toHaveBeenCalledOnce();
  });

  test('closes and fully cleans a container stats stream that stays blocked', async () => {
    const harness = createHarness();
    const req = createRequest({ params: { id: 'c1' } });
    const res = createResponse();
    const releaseWatch = vi.fn();
    harness.watch.mockReturnValue(releaseWatch);
    res.write.mockImplementation((event: string) => !event.includes('dd:heartbeat'));

    harness.handlers.streamContainerStats(req as any, res as any);
    await vi.advanceTimersByTimeAsync(15_000);
    res.emit('drain');
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(res.destroy).toHaveBeenCalledOnce();
    expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
    expect(res.listenerCount('drain')).toBe(0);
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(releaseWatch).toHaveBeenCalledOnce();
    const writeCountAfterStall = res.write.mock.calls.length;
    harness.emitSnapshot({ containerId: 'c1', cpuPercent: 99 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(res.write).toHaveBeenCalledTimes(writeCountAfterStall);
  });

  test('cleanup continues when unsubscribe throws', () => {
    const harness = createHarness();
    const req = createRequest({ params: { id: 'c1' } });
    const res = createResponse();
    const releaseWatch = vi.fn();
    harness.watch.mockReturnValue(releaseWatch);
    harness.unsubscribe.mockImplementation(() => {
      throw new Error('unsubscribe boom');
    });

    harness.handlers.streamContainerStats(req as any, res as any);
    req.emit('close');

    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(releaseWatch).toHaveBeenCalledOnce();
  });

  test('cleanup logs debug messages when cleanup steps throw', () => {
    const harness = createHarness();
    const req = createRequest({ params: { id: 'c1' } });
    const res = createResponse();
    const debug = vi.fn();
    const childSpy = vi.spyOn(logger, 'child').mockReturnValue({ debug } as any);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {
      throw new Error('clear interval boom');
    });
    const releaseWatch = vi.fn(() => {
      throw new Error('release watch boom');
    });
    harness.watch.mockReturnValue(releaseWatch);
    harness.unsubscribe.mockImplementation(() => {
      throw new Error('unsubscribe boom');
    });

    try {
      harness.handlers.streamContainerStats(req as any, res as any);
      req.emit('close');
    } finally {
      clearIntervalSpy.mockRestore();
      childSpy.mockRestore();
    }

    expect(debug).toHaveBeenCalledTimes(3);
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clear stats stream heartbeat interval for c1'),
    );
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('Failed to unsubscribe stats stream listener for c1'),
    );
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('Failed to release stats stream watch for c1'),
    );
  });

  describe('a stats stream whose session ends', () => {
    const sessionRequest = (sessionID: string) =>
      createRequest({
        params: { id: 'c1' },
        sessionID,
        principal: { kind: 'session', username: 'alice' },
      });

    test('is closed and fully cleaned up when the session that opened it is revoked', async () => {
      const harness = createHarness();
      const req = sessionRequest('stats-revoked');
      const res = createResponse();
      const releaseWatch = vi.fn();
      harness.watch.mockReturnValue(releaseWatch);

      harness.handlers.streamContainerStats(req as any, res as any);

      expect(closeStreamsForRevokedSessions(['someone-else'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForRevokedSessions(['stats-revoked'])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(releaseWatch).toHaveBeenCalledOnce();
      const writesAfterRevocation = res.write.mock.calls.length;
      harness.emitSnapshot({ containerId: 'c1', cpuPercent: 99 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.write).toHaveBeenCalledTimes(writesAfterRevocation);
      // Closed once: the session ending a second time has nothing left to close.
      expect(closeStreamsForRevokedSessions(['stats-revoked'])).toBe(0);
    });

    test('is closed by the periodic re-check once its session row is gone, with no event stream open', async () => {
      const harness = createHarness();
      const req = sessionRequest('stats-row-gone');
      const res = createResponse();

      harness.handlers.streamContainerStats(req as any, res as any);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mockGetSession).toHaveBeenCalledWith('stats-row-gone');
      expect(res.destroy).not.toHaveBeenCalled();

      mockGetSession.mockReturnValueOnce(undefined as never);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(closeStreamsForRevokedSessions(['stats-row-gone'])).toBe(0);
    });

    test('is forgotten once the client has gone, so a later revocation finds nothing', () => {
      const harness = createHarness();
      const req = sessionRequest('stats-gone');
      const res = createResponse();

      harness.handlers.streamContainerStats(req as any, res as any);
      req.emit('close');

      expect(closeStreamsForRevokedSessions(['stats-gone'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });

    test('is forgotten when backpressure already closed it', async () => {
      const harness = createHarness();
      const req = sessionRequest('stats-stalled');
      const res = createResponse();
      res.write.mockReturnValue(false);

      harness.handlers.streamContainerStats(req as any, res as any);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(res.destroy).toHaveBeenCalledOnce();

      expect(closeStreamsForRevokedSessions(['stats-stalled'])).toBe(0);
      expect(res.destroy).toHaveBeenCalledOnce();
    });

    test.each([
      ['an API key', { kind: 'api-key', username: 'ci', keyId: 'key-1', scopes: ['read'] }],
      ['anonymous access', { kind: 'anonymous', username: 'anonymous' }],
      ['no principal at all', undefined],
    ])(
      'a stream opened with %s is left open when the session id it rode in on is revoked',
      (_name, principal) => {
        const harness = createHarness();
        // express-session gives every request a session id, signed in or not.
        const req = createRequest({
          params: { id: 'c1' },
          sessionID: 'stats-not-a-session',
          principal,
        });
        const res = createResponse();

        harness.handlers.streamContainerStats(req as any, res as any);

        expect(closeStreamsForRevokedSessions(['stats-not-a-session'])).toBe(0);
        expect(res.destroy).not.toHaveBeenCalled();
        harness.emitSnapshot({ containerId: 'c1', cpuPercent: 42 });
        expect(res.write).toHaveBeenLastCalledWith(expect.stringContaining('"cpuPercent":42'));
        req.emit('close');
      },
    );
  });

  describe('a stats stream opened with an API key', () => {
    const keyRequest = (keyId = 'key-1') =>
      createRequest({
        params: { id: 'c1' },
        sessionID: 'stats-key-rode-in',
        principal: { kind: 'api-key', username: 'ci', keyId, scopes: ['read'], parentKeyId: null },
      });

    test('is closed and fully cleaned up when its key is revoked, and no other key’s stream', async () => {
      const harness = createHarness();
      const req = keyRequest('key-1');
      const res = createResponse();
      const otherReq = keyRequest('key-2');
      const otherRes = createResponse();
      const releaseWatch = vi.fn();
      harness.watch.mockReturnValue(releaseWatch);

      harness.handlers.streamContainerStats(req as any, res as any);
      harness.handlers.streamContainerStats(otherReq as any, otherRes as any);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(releaseWatch).toHaveBeenCalledTimes(1);
      expect(otherRes.destroy).not.toHaveBeenCalled();
      const writesAfterRevocation = res.write.mock.calls.length;
      harness.emitSnapshot({ containerId: 'c1', cpuPercent: 99 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.write).toHaveBeenCalledTimes(writesAfterRevocation);
      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(0);
      otherReq.emit('close');
    });

    test('is closed by the periodic re-check once its key has expired or gone, with nothing saying so', async () => {
      const harness = createHarness();
      const req = keyRequest();
      const res = createResponse();

      harness.handlers.streamContainerStats(req as any, res as any);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.destroy).not.toHaveBeenCalled();

      mockIsApiKeyLive.mockReturnValueOnce(false);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(0);
    });

    test('is forgotten once the client has gone, so a later revocation finds nothing', () => {
      const harness = createHarness();
      const req = keyRequest();
      const res = createResponse();

      harness.handlers.streamContainerStats(req as any, res as any);
      req.emit('close');

      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });
  });

  describe('a stats stream opened with an Authorization: Basic header', () => {
    const headerRequest = (subjectId?: string) =>
      createRequest({
        params: { id: 'c1' },
        // express-session gives every request a session id, signed in or not.
        sessionID: 'stats-header-rode-in',
        principal: basicPrincipal(subjectId),
      });

    test('is closed and fully cleaned up when its account stops being let in on a password', () => {
      const harness = createHarness();
      const req = headerRequest();
      const res = createResponse();
      const otherReq = headerRequest('b'.repeat(64));
      const otherRes = createResponse();
      const releaseWatch = vi.fn();
      harness.watch.mockReturnValue(releaseWatch);

      harness.handlers.streamContainerStats(req as any, res as any);
      harness.handlers.streamContainerStats(otherReq as any, otherRes as any);
      expect(closeStreamsForRevokedSessions(['stats-header-rode-in'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(releaseWatch).toHaveBeenCalledTimes(1);
      expect(otherRes.destroy).not.toHaveBeenCalled();
      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(0);
      otherReq.emit('close');
    });

    test('is forgotten once the client has gone, so a later enrollment finds nothing', () => {
      const harness = createHarness();
      const req = headerRequest();
      const res = createResponse();

      harness.handlers.streamContainerStats(req as any, res as any);
      req.emit('close');

      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });
  });

  test('returns 404 when trying to stream a missing container', () => {
    const harness = createHarness();
    const req = createRequest({
      params: { id: 'missing' },
    });
    const res = createResponse();

    harness.handlers.streamContainerStats(req as any, res as any);

    expect(harness.watch).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
  });
});

describe('api/container/stats — summary handlers', () => {
  const emptySummary = {
    timestamp: '2026-01-01T00:00:00.000Z',
    watchedCount: 0,
    avgCpuPercent: 0,
    totalMemoryUsageBytes: 0,
    totalMemoryLimitBytes: 0,
    totalMemoryPercent: 0,
    topCpu: [],
    topMemory: [],
  };

  function createSummaryHarness() {
    let subscriptionListener: ((summary: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((listener: (summary: unknown) => void) => {
      subscriptionListener = listener;
      return unsubscribe;
    });
    const getCurrent = vi.fn(() => emptySummary);

    const aggregator = { getCurrent, subscribe, start: vi.fn(), stop: vi.fn() };
    const handlers = createSummaryStatsHandlers({ aggregator });

    return {
      handlers,
      aggregator,
      getCurrent,
      subscribe,
      unsubscribe,
      emitSummary(summary: unknown) {
        subscriptionListener?.(summary);
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  test('GET summary returns current aggregator state with status 200', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.getStatsSummary(req as any, res as any);

    expect(harness.getCurrent).toHaveBeenCalledOnce();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ data: emptySummary });

    const contractValidation = validateOpenApiJsonResponse({
      path: '/api/v1/stats/summary',
      method: 'get',
      statusCode: '200',
      payload: res.json.mock.calls[0][0],
    });
    expect(contractValidation.valid).toBe(true);
    expect(contractValidation.errors).toStrictEqual([]);
  });

  test('SSE stream sets correct headers', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  });

  test('SSE stream writes initial snapshot on connect', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    expect(res.write).toHaveBeenCalledWith(
      `event: dd:stats-summary\ndata: ${JSON.stringify(emptySummary)}\n\n`,
    );
    expect(res.flush).toHaveBeenCalled();
  });

  test('SSE stream writes subsequent snapshots when subscriber fires', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();
    const updatedSummary = { ...emptySummary, watchedCount: 2, avgCpuPercent: 42 };

    harness.handlers.streamStatsSummary(req as any, res as any);

    harness.emitSummary(updatedSummary);

    expect(res.write).toHaveBeenCalledWith(
      `event: dd:stats-summary\ndata: ${JSON.stringify(updatedSummary)}\n\n`,
    );
  });

  test('coalesces blocked summary snapshots and resumes with only the latest on drain', async () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();
    res.write.mockImplementation((event: string) => !event.includes('"watchedCount":2'));

    harness.handlers.streamStatsSummary(req as any, res as any);
    harness.emitSummary({ ...emptySummary, watchedCount: 2 });
    const blockedWriteCount = res.write.mock.calls.length;
    harness.emitSummary({ ...emptySummary, watchedCount: 3 });
    harness.emitSummary({ ...emptySummary, watchedCount: 4 });
    await vi.advanceTimersByTimeAsync(15_000);

    expect(res.write).toHaveBeenCalledTimes(blockedWriteCount);
    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('"watchedCount":3'));
    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('dd:heartbeat'));

    res.emit('drain');

    expect(res.write).toHaveBeenCalledTimes(blockedWriteCount + 1);
    expect(res.write).toHaveBeenLastCalledWith(expect.stringContaining('"watchedCount":4'));

    req.emit('close');
    expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
    expect(res.listenerCount('drain')).toBe(0);
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  test('closes and fully cleans a summary stats stream that stays blocked', async () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();
    res.write.mockReturnValue(false);

    harness.handlers.streamStatsSummary(req as any, res as any);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(res.destroy).toHaveBeenCalledOnce();
    expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
    expect(res.listenerCount('drain')).toBe(0);
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    const writeCountAfterStall = res.write.mock.calls.length;
    harness.emitSummary({ ...emptySummary, watchedCount: 99 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(res.write).toHaveBeenCalledTimes(writeCountAfterStall);
  });

  test('SSE stream writes heartbeat at interval', async () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
  });

  test('SSE stream sweeps destroyed responses and unsubscribes stale listeners', async () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse() as ReturnType<typeof createResponse> & { destroyed?: boolean };

    harness.handlers.streamStatsSummary(req as any, res as any);

    res.destroyed = true;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(harness.unsubscribe).toHaveBeenCalledOnce();

    const writeCallCountAfterSweep = (res.write as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect((res.write as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      writeCallCountAfterSweep,
    );
  });

  test('SSE stale sweep handles writable-ended responses while active clients remain', async () => {
    const harness = createSummaryHarness();
    const firstReq = createRequest();
    const secondReq = createRequest();
    const firstRes = createResponse() as ReturnType<typeof createResponse> & {
      writableEnded?: boolean;
    };
    const secondRes = createResponse();

    harness.handlers.streamStatsSummary(firstReq as any, firstRes as any);
    harness.handlers.streamStatsSummary(secondReq as any, secondRes as any);

    firstRes.writableEnded = true;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(harness.unsubscribe).toHaveBeenCalledOnce();

    const secondWriteCountAfterSweep = (secondRes.write as ReturnType<typeof vi.fn>).mock.calls
      .length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect((secondRes.write as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
      secondWriteCountAfterSweep,
    );
  });

  test('cleanup on req.close unsubscribes and clears heartbeat', async () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    req.emit('close');

    // Verify unsubscribed
    expect(harness.unsubscribe).toHaveBeenCalledOnce();

    // Verify heartbeat was cleared (advancing time should not write another heartbeat)
    const writeCallCountAfterClose = (res.write as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect((res.write as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      writeCallCountAfterClose,
    );
  });

  test('cleanup is idempotent — second call does not double-unsubscribe', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    req.emit('close');
    req.emit('close');
    req.emit('aborted');

    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  test('cleanup fires on res.close', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    res.emit('close');

    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  test('cleanup fires on res.error', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();

    harness.handlers.streamStatsSummary(req as any, res as any);

    res.emit('error');

    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  test('cleanup continues when unsubscribe throws', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();
    harness.unsubscribe.mockImplementation(() => {
      throw new Error('unsubscribe boom');
    });

    harness.handlers.streamStatsSummary(req as any, res as any);
    req.emit('close');

    // Should not throw and unsubscribe was still attempted
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  test('cleanup logs debug messages when cleanup steps throw', () => {
    const harness = createSummaryHarness();
    const req = createRequest();
    const res = createResponse();
    const debug = vi.fn();
    const childSpy = vi.spyOn(logger, 'child').mockReturnValue({ debug } as any);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {
      throw new Error('clear interval boom');
    });
    harness.unsubscribe.mockImplementation(() => {
      throw new Error('unsubscribe boom');
    });

    try {
      harness.handlers.streamStatsSummary(req as any, res as any);
      req.emit('close');
    } finally {
      clearIntervalSpy.mockRestore();
      childSpy.mockRestore();
    }

    expect(debug).toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clear stats summary stream heartbeat interval'),
    );
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('Failed to unsubscribe stats summary stream listener'),
    );
  });

  describe('a summary stream opened with an Authorization: Basic header', () => {
    const headerRequest = () =>
      createRequest({ sessionID: 'summary-header-rode-in', principal: basicPrincipal() });

    test('is closed and fully cleaned up when its account stops being let in on a password', () => {
      const harness = createSummaryHarness();
      const req = headerRequest();
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      expect(closeStreamsForRevokedSessions(['summary-header-rode-in'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(0);
    });

    test('is forgotten once the client has gone, so a later enrollment finds nothing', () => {
      const harness = createSummaryHarness();
      const req = headerRequest();
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      res.emit('close');

      expect(closeStreamsForLocalSubjects([HEADER_SUBJECT])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });
  });

  describe('a summary stream opened with an API key', () => {
    const keyRequest = (keyId = 'key-1') =>
      createRequest({
        sessionID: 'summary-key-rode-in',
        principal: { kind: 'api-key', username: 'ci', keyId, scopes: ['read'], parentKeyId: null },
      });

    test('is closed and fully cleaned up when its key is revoked, and no other key’s stream', () => {
      const harness = createSummaryHarness();
      const req = keyRequest('key-1');
      const res = createResponse();
      const otherReq = keyRequest('key-2');
      const otherRes = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      harness.handlers.streamStatsSummary(otherReq as any, otherRes as any);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(otherRes.destroy).not.toHaveBeenCalled();
      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(0);
      otherRes.emit('close');
    });

    test('is closed by the periodic re-check once its key has expired or gone, with nothing saying so', async () => {
      const harness = createSummaryHarness();
      const req = keyRequest();
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.destroy).not.toHaveBeenCalled();

      mockIsApiKeyLive.mockReturnValueOnce(false);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
    });

    test('is forgotten once the client has gone, so a later revocation finds nothing', () => {
      const harness = createSummaryHarness();
      const req = keyRequest();
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      res.emit('close');

      expect(closeStreamsForRevokedApiKeys(['key-1'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });
  });

  describe('a summary stream whose session ends', () => {
    const sessionRequest = (sessionID: string) =>
      createRequest({ sessionID, principal: { kind: 'session', username: 'alice' } });

    test('is closed and fully cleaned up when the session that opened it is revoked', async () => {
      const harness = createSummaryHarness();
      const req = sessionRequest('summary-revoked');
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);

      expect(closeStreamsForRevokedSessions(['someone-else'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();

      expect(closeStreamsForRevokedSessions(['summary-revoked'])).toBe(1);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      const writesAfterRevocation = res.write.mock.calls.length;
      harness.emitSummary({ ...emptySummary, watchedCount: 9 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.write).toHaveBeenCalledTimes(writesAfterRevocation);
      expect(closeStreamsForRevokedSessions(['summary-revoked'])).toBe(0);
    });

    test('is closed by the periodic re-check once its session row is gone, with no event stream open', async () => {
      const harness = createSummaryHarness();
      const req = sessionRequest('summary-row-gone');
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mockGetSession).toHaveBeenCalledWith('summary-row-gone');
      expect(res.destroy).not.toHaveBeenCalled();

      mockGetSession.mockReturnValueOnce(undefined as never);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(res.destroy).toHaveBeenCalledOnce();
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(closeStreamsForRevokedSessions(['summary-row-gone'])).toBe(0);
    });

    test('is forgotten once the client has gone, so a later revocation finds nothing', () => {
      const harness = createSummaryHarness();
      const req = sessionRequest('summary-gone');
      const res = createResponse();

      harness.handlers.streamStatsSummary(req as any, res as any);
      res.emit('close');

      expect(closeStreamsForRevokedSessions(['summary-gone'])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
    });

    test.each([
      ['an API key', { kind: 'api-key', username: 'ci', keyId: 'key-1', scopes: ['read'] }],
      ['anonymous access', { kind: 'anonymous', username: 'anonymous' }],
      ['no principal at all', undefined],
    ])(
      'a stream opened with %s is left open when the session id it rode in on is revoked',
      (_name, principal) => {
        const harness = createSummaryHarness();
        const req = createRequest({ sessionID: 'summary-not-a-session', principal });
        const res = createResponse();

        harness.handlers.streamStatsSummary(req as any, res as any);

        expect(closeStreamsForRevokedSessions(['summary-not-a-session'])).toBe(0);
        expect(res.destroy).not.toHaveBeenCalled();
        harness.emitSummary({ ...emptySummary, watchedCount: 7 });
        expect(res.write).toHaveBeenLastCalledWith(expect.stringContaining('"watchedCount":7'));
        req.emit('close');
      },
    );
  });
});
