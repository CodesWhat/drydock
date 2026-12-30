import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
}));

vi.mock('./container-event-update.js', () => ({
  processDockerEvent: vi.fn(),
}));

import { processDockerEvent as processDockerEventState } from './container-event-update.js';
import {
  invalidateDockerEventStreamOrchestration,
  listenDockerEventsOrchestration,
  onDockerEventOrchestration,
  processDockerEventOrchestration,
  processDockerEventPayloadOrchestration,
} from './docker-event-orchestration.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createWatcher(overrides: Record<string, any> = {}) {
  const streamHandlers: Record<string, (...args: any[]) => unknown> = {};
  const stream = {
    on: vi.fn((eventName: string, handler: (...args: any[]) => unknown) => {
      streamHandlers[eventName] = handler;
    }),
    pause: vi.fn(),
    resume: vi.fn(),
    destroy: vi.fn(),
  };

  const watcher = {
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    configuration: { watchevents: true },
    dockerApi: {
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ State: { Status: 'running' } }),
      }),
      getEvents: vi.fn((_options, callback) => callback(undefined, stream)),
    },
    watchCronDebounced: vi.fn().mockResolvedValue(undefined),
    dockerEventsReconnectTimeout: undefined,
    isDockerEventsListenerActive: true,
    dockerEventsBuffer: '',
    dockerEventsStream: undefined,
    ensureLogger: vi.fn(),
    ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
    scheduleDockerEventsReconnect: vi.fn(),
    cleanupDockerEventsStream: vi.fn(),
    resetDockerEventsReconnectBackoff: vi.fn(),
    onDockerEventsStreamFailure: vi.fn(),
    onDockerEvent: vi.fn().mockResolvedValue(undefined),
    processDockerEventPayload: vi.fn().mockResolvedValue(true),
    processDockerEvent: vi.fn().mockResolvedValue(undefined),
    recordRecentDockerEvent: vi.fn(),
    updateContainerFromInspect: vi.fn(),
    isRecoverableDockerEventParseError: vi.fn().mockReturnValue(false),
    ...overrides,
  };

  return { watcher, stream, streamHandlers };
}

const BASELINE_SEC = 1_800_000_000;
const systemTime = (sec: number) => new Date(sec * 1000).toISOString();
const nano = (sec: number, frac = 0) => sec * 1_000_000_000 + frac;

function createInfoWatcher(overrides: Record<string, any> = {}) {
  const info = vi.fn().mockResolvedValue({ SystemTime: systemTime(BASELINE_SEC) });
  const created = createWatcher(overrides);
  (created.watcher.dockerApi as any).info = info;
  return { ...created, info };
}

async function captureStateDependencies(watcher: any, dockerEvent: unknown = { Action: 'start' }) {
  let dependencies: any;
  vi.mocked(processDockerEventState).mockImplementationOnce(async (_event, stateDependencies) => {
    dependencies = stateDependencies;
  });
  await processDockerEventOrchestration(watcher, dockerEvent, 0);
  return dependencies;
}

describe('docker event orchestration mutation coverage', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('serialized chunk processing', () => {
    test('a queued chunk is dropped and the stream left paused once the watcher moved to another stream', async () => {
      const firstChunk = createDeferred<void>();
      const onDockerEvent = vi
        .fn()
        .mockImplementationOnce(() => firstChunk.promise)
        .mockResolvedValue(undefined);
      const { watcher, stream, streamHandlers } = createWatcher({ onDockerEvent });
      await listenDockerEventsOrchestration(watcher as any);

      const first = streamHandlers.data(Buffer.from('first'));
      const second = streamHandlers.data(Buffer.from('second'));
      await vi.waitFor(() => expect(onDockerEvent).toHaveBeenCalledTimes(1));
      watcher.dockerEventsStream = { on: vi.fn() } as any;
      firstChunk.resolve();
      await Promise.all([first, second]);

      expect(onDockerEvent).toHaveBeenCalledTimes(1);
      expect(stream.resume).not.toHaveBeenCalled();
    });

    test('resumes the stream only when the last queued chunk settles', async () => {
      const firstChunk = createDeferred<void>();
      const secondChunk = createDeferred<void>();
      const onDockerEvent = vi
        .fn()
        .mockImplementationOnce(() => firstChunk.promise)
        .mockImplementationOnce(() => secondChunk.promise);
      const { watcher, stream, streamHandlers } = createWatcher({ onDockerEvent });
      await listenDockerEventsOrchestration(watcher as any);

      const first = streamHandlers.data(Buffer.from('first'));
      const second = streamHandlers.data(Buffer.from('second'));
      firstChunk.resolve();
      await first;
      await vi.waitFor(() => expect(onDockerEvent).toHaveBeenCalledTimes(2));

      expect(stream.resume).not.toHaveBeenCalled();

      secondChunk.resolve();
      await second;
      expect(stream.resume).toHaveBeenCalledTimes(1);
    });
  });

  describe('daemon clock baseline', () => {
    test('a processed event is the cursor, so the daemon clock is not read again', async () => {
      const { watcher, info } = createInfoWatcher({ dockerEventsReconnectAttempt: 0 });
      info.mockResolvedValue({});
      await listenDockerEventsOrchestration(watcher as any);
      await processDockerEventOrchestration(watcher as any, {
        Action: 'start',
        timeNano: nano(100),
      });

      watcher.dockerEventsReconnectAttempt = 1;
      await listenDockerEventsOrchestration(watcher as any);

      expect(info).toHaveBeenCalledTimes(1);
      expect(watcher.dockerApi.getEvents.mock.calls[1][0].since).toBe('100.000000000');
    });

    test('logs when the daemon info has no usable SystemTime', async () => {
      const { watcher, info } = createInfoWatcher();
      info.mockResolvedValue({});

      await listenDockerEventsOrchestration(watcher as any);

      expect(watcher.log.debug).toHaveBeenCalledWith(
        'Docker daemon info carried no usable SystemTime',
      );
    });

    test('stays quiet when the daemon info carries a usable SystemTime', async () => {
      const { watcher } = createInfoWatcher();

      await listenDockerEventsOrchestration(watcher as any);

      expect(watcher.log.debug).not.toHaveBeenCalled();
    });

    test('clears the read timeout once the clock read settles', async () => {
      vi.useFakeTimers();
      const resolved = createInfoWatcher();
      await listenDockerEventsOrchestration(resolved.watcher as any);
      expect(vi.getTimerCount()).toBe(0);

      const rejected = createInfoWatcher();
      rejected.info.mockRejectedValue(new Error('boom'));
      await listenDockerEventsOrchestration(rejected.watcher as any);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('a watcher deregistered while auth is pending never reads the daemon clock', async () => {
      const auth = createDeferred<void>();
      const { watcher, info } = createInfoWatcher({
        ensureRemoteAuthHeaders: vi.fn().mockReturnValue(auth.promise),
      });
      const listening = listenDockerEventsOrchestration(watcher as any);
      await vi.waitFor(() => expect(watcher.ensureRemoteAuthHeaders).toHaveBeenCalled());

      watcher.isDockerEventsListenerActive = false;
      auth.resolve();
      await listening;

      expect(info).not.toHaveBeenCalled();
      expect(watcher.dockerApi.getEvents).not.toHaveBeenCalled();
    });
  });

  describe('listening', () => {
    test('does not touch timers when no reconnect is pending and no clock is read', async () => {
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
      const { watcher } = createWatcher();

      await listenDockerEventsOrchestration(watcher as any);

      expect(clearTimeoutSpy).not.toHaveBeenCalled();
    });

    test('a failed subscription without since does not poison the next replay', async () => {
      const { watcher } = createWatcher({ dockerEventsReconnectAttempt: 0 });
      await listenDockerEventsOrchestration(watcher as any);
      watcher.dockerApi.getEvents.mockImplementationOnce((_o: unknown, cb: any) =>
        cb(new Error('refused')),
      );
      await listenDockerEventsOrchestration(watcher as any);
      expect(watcher.dockerApi.getEvents.mock.calls[1][0]).not.toHaveProperty('since');

      await processDockerEventOrchestration(watcher as any, {
        Action: 'start',
        timeNano: nano(100),
      });
      await listenDockerEventsOrchestration(watcher as any);

      expect(watcher.dockerApi.getEvents.mock.calls[2][0].since).toBe('100.000000000');
    });

    test('a stale stream that has no destroy method is abandoned without throwing', async () => {
      const { watcher } = createWatcher();
      watcher.dockerApi.getEvents = vi.fn((_o: unknown, cb: any) => {
        invalidateDockerEventStreamOrchestration(watcher as any);
        cb(undefined, { on: vi.fn() });
      });

      await expect(listenDockerEventsOrchestration(watcher as any)).resolves.toBeUndefined();
      expect(watcher.dockerEventsStream).toBeUndefined();
    });

    test('the first connect tolerates a watcher with no debounced scan hook', async () => {
      const { watcher, stream } = createInfoWatcher({ watchCronDebounced: undefined });

      await expect(listenDockerEventsOrchestration(watcher as any)).resolves.toBeUndefined();
      expect(watcher.dockerEventsStream).toBe(stream);
    });

    test('announces the reconcile scan only on an untrusted reconnect', async () => {
      const { watcher } = createWatcher({ dockerEventsReconnectAttempt: 0 });
      await listenDockerEventsOrchestration(watcher as any);
      expect(watcher.log.info).not.toHaveBeenCalledWith(
        'Docker events stream re-established; scheduling a reconcile scan',
      );

      watcher.dockerEventsReconnectAttempt = 2;
      await listenDockerEventsOrchestration(watcher as any);

      expect(watcher.log.info).toHaveBeenCalledWith(
        'Docker events stream re-established; scheduling a reconcile scan',
      );
    });
  });

  describe('payload parsing', () => {
    test('treats recoverable parse errors as final unless the caller opts in to partial handling', async () => {
      const { watcher } = createWatcher({
        isRecoverableDockerEventParseError: vi.fn().mockReturnValue(true),
      });

      const processed = await processDockerEventPayloadOrchestration(
        watcher as any,
        '{"Action":"sta',
      );

      expect(processed).toBe(true);
      expect(watcher.isRecoverableDockerEventParseError).not.toHaveBeenCalled();
      expect(watcher.log.debug).toHaveBeenCalledWith(
        expect.stringContaining('Unable to process Docker event'),
      );
    });

    test('a blank payload is consumed without parsing, logging or a partial verdict', async () => {
      const { watcher } = createWatcher({
        isRecoverableDockerEventParseError: vi.fn().mockReturnValue(true),
      });

      const processed = await processDockerEventPayloadOrchestration(
        watcher as any,
        ' \n\t ',
        true,
      );

      expect(processed).toBe(true);
      expect(watcher.isRecoverableDockerEventParseError).not.toHaveBeenCalled();
      expect(watcher.processDockerEvent).not.toHaveBeenCalled();
      expect(watcher.log.debug).not.toHaveBeenCalled();
    });
  });

  describe('inspect label filtering', () => {
    test('an inspect that resolves to nothing passes through as nothing', async () => {
      const inspect = vi.fn().mockResolvedValue(undefined);
      const { watcher } = createWatcher({
        dockerApi: { getContainer: vi.fn().mockReturnValue({ inspect }), getEvents: vi.fn() },
      });
      const dependencies = await captureStateDependencies(watcher);

      await expect(dependencies.inspectContainer('c1')).resolves.toBeUndefined();
    });

    test('an inspect with nothing to strip is returned as the same object', async () => {
      const payload = { Image: 'sha256:abc', Config: { Labels: { 'dd.watch': 'true' } } };
      const inspect = vi.fn().mockResolvedValue(payload);
      const { watcher } = createWatcher({
        dockerApi: {
          getContainer: vi.fn().mockReturnValue({ inspect }),
          getImage: vi.fn(),
          getEvents: vi.fn(),
        },
      });
      const dependencies = await captureStateDependencies(watcher);

      const inspected = await dependencies.inspectContainer('c1');

      expect(inspected).toBe(payload);
      expect(watcher.dockerApi.getImage).not.toHaveBeenCalled();
    });
  });

  describe('replay filtering and cursor tracking', () => {
    async function reconnectedWatcher(firstEvent?: Record<string, unknown>) {
      const created = createWatcher({ dockerEventsReconnectAttempt: 1 });
      await listenDockerEventsOrchestration(created.watcher as any);
      if (firstEvent) {
        await processDockerEventOrchestration(created.watcher as any, firstEvent);
      }
      await listenDockerEventsOrchestration(created.watcher as any);
      vi.mocked(processDockerEventState).mockClear();
      return created.watcher;
    }

    async function sinceAfter(events: Record<string, unknown>[]) {
      const { watcher } = createWatcher({ dockerEventsReconnectAttempt: 1 });
      await listenDockerEventsOrchestration(watcher as any);
      for (const event of events) {
        await processDockerEventOrchestration(watcher as any, event);
      }
      await listenDockerEventsOrchestration(watcher as any);
      return watcher.dockerApi.getEvents.mock.calls[1][0].since;
    }

    const processedActions = () =>
      vi.mocked(processDockerEventState).mock.calls.map((call: any) => call[0].Action);

    test('a nanosecond event is checked against a seconds-only replay floor by seconds', async () => {
      const watcher = await reconnectedWatcher({ Action: 'seed', time: 100 });

      await processDockerEventOrchestration(watcher as any, {
        Action: 'before',
        timeNano: nano(99, 5),
      });
      await processDockerEventOrchestration(watcher as any, {
        Action: 'boundary',
        timeNano: nano(100, 5),
      });

      expect(processedActions()).toEqual(['boundary']);
    });

    test('an event with no timestamp leaves the cursor alone', async () => {
      const since = await sinceAfter([
        { Action: 'start', timeNano: nano(100, 5) },
        { Action: 'untimed' },
      ]);

      expect(since).toBe('100.000000005');
    });

    test('an older nanosecond event in the same second does not move the cursor back', async () => {
      const since = await sinceAfter([
        { Action: 'a', timeNano: nano(100, 9) },
        { Action: 'b', timeNano: nano(100, 2) },
      ]);

      expect(since).toBe('100.000000009');
    });

    test('a newer nanosecond event moves the cursor forward within and across seconds', async () => {
      expect(
        await sinceAfter([
          { Action: 'a', timeNano: nano(100, 2) },
          { Action: 'b', timeNano: nano(100, 9) },
        ]),
      ).toBe('100.000000009');
      expect(
        await sinceAfter([
          { Action: 'a', timeNano: nano(100, 9) },
          { Action: 'b', timeNano: nano(101, 1) },
        ]),
      ).toBe('101.000000001');
    });

    test('a newer seconds-only event replaces a nanosecond cursor', async () => {
      const since = await sinceAfter([
        { Action: 'a', timeNano: nano(100, 5) },
        { Action: 'b', time: 101 },
      ]);

      expect(since).toBe(101);
    });

    test('a newer nanosecond event replaces a seconds-only cursor', async () => {
      const since = await sinceAfter([
        { Action: 'a', time: 100 },
        { Action: 'b', timeNano: nano(101) },
      ]);

      expect(since).toBe('101.000000000');
    });

    test('a nanosecond event in the same second sharpens a seconds-only cursor', async () => {
      const since = await sinceAfter([
        { Action: 'a', time: 100 },
        { Action: 'b', timeNano: nano(100, 7) },
      ]);

      expect(since).toBe('100.000000007');
    });

    test('an older seconds-only event does not move a seconds-only cursor back', async () => {
      const since = await sinceAfter([
        { Action: 'a', time: 100 },
        { Action: 'b', time: 99 },
      ]);

      expect(since).toBe(100);
    });
  });

  describe('stale generation guards', () => {
    test('a delayed debounced scan from an invalidated stream is dropped', async () => {
      const { watcher } = createWatcher();
      const dependencies = await captureStateDependencies(watcher);
      invalidateDockerEventStreamOrchestration(watcher as any);

      await dependencies.watchCronDebounced();

      expect(watcher.watchCronDebounced).not.toHaveBeenCalled();
    });

    test('onDockerEvent exits before reading the chunk when its stream is already stale', async () => {
      const { watcher } = createWatcher();
      invalidateDockerEventStreamOrchestration(watcher as any);
      const chunkToString = vi.fn(() => '{"Action":"start"}\n');

      await onDockerEventOrchestration(watcher as any, { toString: chunkToString }, 1024, 0);

      expect(chunkToString).not.toHaveBeenCalled();
      expect(watcher.dockerEventsBuffer).toBe('');
    });

    test('stops processing queued payloads once the stream goes stale mid-chunk', async () => {
      const { watcher } = createWatcher();
      watcher.processDockerEventPayload.mockImplementationOnce(async () => {
        invalidateDockerEventStreamOrchestration(watcher as any);
        return true;
      });

      await onDockerEventOrchestration(
        watcher as any,
        Buffer.from('{"Action":"a"}\n{"Action":"b"}\n'),
        1024,
        0,
      );

      expect(watcher.processDockerEventPayload).toHaveBeenCalledTimes(1);
    });

    test('a buffer written by a newer stream survives a stale buffered parse', async () => {
      const { watcher } = createWatcher();
      watcher.processDockerEventPayload.mockImplementationOnce(async () => {
        invalidateDockerEventStreamOrchestration(watcher as any);
        watcher.dockerEventsBuffer = '{"Action":"next-stream"';
        return true;
      });

      await onDockerEventOrchestration(watcher as any, Buffer.from('{"Action":"a"}'), 1024, 0);

      expect(watcher.dockerEventsBuffer).toBe('{"Action":"next-stream"');
    });
  });

  describe('chunk splitting', () => {
    test('hands the stream generation to each complete payload without partial handling', async () => {
      const { watcher } = createWatcher();

      await onDockerEventOrchestration(watcher as any, Buffer.from('{"Action":"a"}\n'), 1024, 0);

      expect(watcher.processDockerEventPayload).toHaveBeenCalledExactlyOnceWith(
        '{"Action":"a"}',
        false,
        0,
      );
    });

    test('reconnects only when the buffer is strictly larger than the limit', async () => {
      const atLimit = createWatcher().watcher;
      await onDockerEventOrchestration(atLimit as any, Buffer.from('abcde'), 5);
      expect(atLimit.scheduleDockerEventsReconnect).not.toHaveBeenCalled();
      expect(atLimit.dockerEventsBuffer).toBe('abcde');

      const overLimit = createWatcher().watcher;
      await onDockerEventOrchestration(overLimit as any, Buffer.from('abcdef'), 5);
      expect(overLimit.scheduleDockerEventsReconnect).toHaveBeenCalledWith(
        'buffer overflow (> 5 bytes)',
      );
    });

    test('measures the buffer limit in bytes, not characters', async () => {
      const { watcher } = createWatcher();

      await onDockerEventOrchestration(watcher as any, Buffer.from('ééé'), 5);

      expect(watcher.scheduleDockerEventsReconnect).toHaveBeenCalledWith(
        'buffer overflow (> 5 bytes)',
      );
    });

    test('parses the trimmed buffered payload', async () => {
      const untagged = createWatcher().watcher;
      await onDockerEventOrchestration(untagged as any, Buffer.from('  {"Action":"a"}  '), 1024);
      expect(untagged.processDockerEventPayload).toHaveBeenCalledExactlyOnceWith(
        '{"Action":"a"}',
        true,
      );

      const tagged = createWatcher().watcher;
      await onDockerEventOrchestration(tagged as any, Buffer.from('  {"Action":"a"}  '), 1024, 0);
      expect(tagged.processDockerEventPayload).toHaveBeenCalledExactlyOnceWith(
        '{"Action":"a"}',
        true,
        0,
      );
    });
  });
});
