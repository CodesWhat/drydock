import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  cleanupDockerEventsStream,
  DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS,
  getDockerEventTimestamp,
  isRecoverableDockerEventParseError,
  parseDockerSystemTime,
  scheduleDockerEventsReconnect,
  shouldAttemptBufferedPayloadParse,
} from './docker-events.js';

function createState(overrides: Record<string, unknown> = {}) {
  return {
    configuration: { watchevents: true },
    isDockerEventsListenerActive: true,
    dockerEventsReconnectTimeout: undefined,
    dockerEventsReconnectDelayMs: DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS,
    dockerEventsReconnectAttempt: 0,
    dockerEventsStream: undefined,
    dockerEventsBuffer: '',
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    },
    ...overrides,
  } as never as Parameters<typeof scheduleDockerEventsReconnect>[0] & {
    log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
    dockerEventsReconnectAttempt: number;
    dockerEventsReconnectDelayMs: number;
  };
}

function createDependencies() {
  return {
    cleanupDockerEventsStream: vi.fn(),
    listenDockerEvents: vi.fn().mockResolvedValue(undefined),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('reconnect logging', () => {
  test('the first attempt logs at info with the error message in parentheses', () => {
    vi.useFakeTimers();
    const state = createState();
    scheduleDockerEventsReconnect(state, createDependencies(), 'stream closed', new Error('boom'));

    expect(state.log.info).toHaveBeenCalledTimes(1);
    expect(state.log.info).toHaveBeenCalledWith(
      'Docker event stream stream closed (boom); reconnect attempt #1 in 1000ms',
    );
    expect(state.log.warn).not.toHaveBeenCalled();
  });

  test('a reconnect without an error leaves no empty parentheses in the message', () => {
    vi.useFakeTimers();
    const state = createState();
    scheduleDockerEventsReconnect(state, createDependencies(), 'stream ended');
    expect(state.log.info).toHaveBeenCalledWith(
      'Docker event stream stream ended; reconnect attempt #1 in 1000ms',
    );
  });

  test('an error without a message is treated as no error', () => {
    vi.useFakeTimers();
    const state = createState();
    scheduleDockerEventsReconnect(state, createDependencies(), 'stream ended', { code: 'EPIPE' });
    expect(state.log.info).toHaveBeenCalledWith(
      'Docker event stream stream ended; reconnect attempt #1 in 1000ms',
    );
  });

  test('later attempts escalate to warn and report the doubled delay', async () => {
    vi.useFakeTimers();
    const state = createState();
    const dependencies = createDependencies();

    scheduleDockerEventsReconnect(state, dependencies, 'stream closed');
    await vi.advanceTimersByTimeAsync(1000);
    scheduleDockerEventsReconnect(state, dependencies, 'stream closed', new Error('again'));

    expect(state.log.info).toHaveBeenCalledTimes(1);
    expect(state.log.warn).toHaveBeenCalledTimes(1);
    expect(state.log.warn).toHaveBeenCalledWith(
      'Docker event stream stream closed (again); reconnect attempt #2 in 2000ms',
    );
  });

  test.each([
    ['first', 0],
    ['second', 1],
  ])('the %s attempt is logged without a logger present without throwing', (_label, attempts) => {
    vi.useFakeTimers();
    const state = createState({ log: undefined, dockerEventsReconnectAttempt: attempts });
    expect(() =>
      scheduleDockerEventsReconnect(state, createDependencies(), 'closed'),
    ).not.toThrow();
    expect(state.dockerEventsReconnectAttempt).toBe(attempts + 1);
  });

  test('a failed reconnect attempt is warned about and scheduled again as a reconnect failure', async () => {
    vi.useFakeTimers();
    const state = createState();
    const dependencies = createDependencies();
    dependencies.listenDockerEvents.mockRejectedValue(new Error('daemon down'));

    scheduleDockerEventsReconnect(state, dependencies, 'stream closed');
    await vi.advanceTimersByTimeAsync(1000);

    expect(dependencies.listenDockerEvents).toHaveBeenCalledTimes(1);
    expect(state.log.warn).toHaveBeenCalledWith(
      'Docker event stream reconnect attempt #1 failed (daemon down)',
    );
    expect(state.log.warn).toHaveBeenCalledWith(
      'Docker event stream reconnect failure (daemon down); reconnect attempt #2 in 2000ms',
    );
  });

  test('a failed reconnect without a message omits the parentheses', async () => {
    vi.useFakeTimers();
    const state = createState();
    const dependencies = createDependencies();
    dependencies.listenDockerEvents.mockRejectedValue('nope');

    scheduleDockerEventsReconnect(state, dependencies, 'stream closed');
    await vi.advanceTimersByTimeAsync(1000);

    expect(state.log.warn).toHaveBeenCalledWith('Docker event stream reconnect attempt #1 failed');
    expect(state.log.warn).toHaveBeenCalledWith(
      'Docker event stream reconnect failure; reconnect attempt #2 in 2000ms',
    );
  });
});

describe('cleanupDockerEventsStream', () => {
  function createStream() {
    return { removeAllListeners: vi.fn(), destroy: vi.fn() };
  }

  test('detaches every listener and keeps the stream alive by default', () => {
    const stream = createStream();
    const state = createState({ dockerEventsStream: stream });

    cleanupDockerEventsStream(state);

    expect(stream.removeAllListeners.mock.calls).toStrictEqual([
      ['data'],
      ['error'],
      ['close'],
      ['end'],
    ]);
    expect(stream.destroy).not.toHaveBeenCalled();
    expect((state as { dockerEventsStream?: unknown }).dockerEventsStream).toBeUndefined();
  });

  test('with no stream there is nothing to clean up', () => {
    const state = createState();
    expect(() => cleanupDockerEventsStream(state, true)).not.toThrow();
  });

  test('a stream without removeAllListeners or destroy is just forgotten', () => {
    const state = createState({ dockerEventsStream: {} });
    expect(() => cleanupDockerEventsStream(state, true)).not.toThrow();
    expect((state as { dockerEventsStream?: unknown }).dockerEventsStream).toBeUndefined();
  });

  test('a stream that can be detached but not destroyed survives a destroy request', () => {
    const stream = { removeAllListeners: vi.fn() };
    expect(() =>
      cleanupDockerEventsStream(createState({ dockerEventsStream: stream }), true),
    ).not.toThrow();
    expect(stream.removeAllListeners).toHaveBeenCalledTimes(4);
  });

  test('destroys the stream when asked to', () => {
    const stream = createStream();
    cleanupDockerEventsStream(createState({ dockerEventsStream: stream }), true);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('isRecoverableDockerEventParseError', () => {
  test.each([
    [new SyntaxError('Unexpected end of JSON input'), true],
    [new SyntaxError('Unterminated string in JSON at position 4'), true],
    [new SyntaxError('Unexpected token } in JSON at position 4'), false],
    [{}, false],
    [undefined, false],
  ])('%s', (error, expected) => {
    expect(isRecoverableDockerEventParseError(error)).toBe(expected);
  });
});

describe('shouldAttemptBufferedPayloadParse', () => {
  test.each([
    ['{"Action":"start"}', true],
    ['  {"Action":"start"}\r', true],
    ['{}', true],
    ['', false],
    ['   ', false],
    ['abc}', false],
    ['{abc', false],
    ['  abc}  ', false],
    ['{abc  ', false],
  ])('%j -> %s', (buffer, expected) => {
    expect(shouldAttemptBufferedPayloadParse(buffer)).toBe(expected);
  });
});

describe('getDockerEventTimestamp', () => {
  test('rejects a function even when it carries time fields', () => {
    const lookalike = Object.assign(() => undefined, { time: 1_700_000_000 });
    expect(getDockerEventTimestamp(lookalike)).toBeUndefined();
  });

  test.each([
    ['numeric zero', 0],
    ['string zero', '0'],
    ['negative', -5],
  ])('a %s timeNano falls back to time', (_label, timeNano) => {
    expect(getDockerEventTimestamp({ timeNano, time: 5 })).toStrictEqual({ seconds: 5 });
  });

  test('a positive timeNano wins over time and keeps nanosecond precision', () => {
    expect(getDockerEventTimestamp({ timeNano: '1700000000123456789', time: 5 })).toStrictEqual({
      nano: 1_700_000_000_123_456_789n,
      seconds: 1_700_000_000,
    });
  });

  test('a one nanosecond timeNano is accepted', () => {
    expect(getDockerEventTimestamp({ timeNano: 1 })).toStrictEqual({ nano: 1n, seconds: 0 });
  });

  test.each([
    ['zero', 0],
    ['negative', -1],
    ['not finite', Number.POSITIVE_INFINITY],
  ])('a %s time is not a timestamp', (_label, time) => {
    expect(getDockerEventTimestamp({ time })).toBeUndefined();
  });

  test('a time of exactly one second is accepted and truncated', () => {
    expect(getDockerEventTimestamp({ time: 1.9 })).toStrictEqual({ seconds: 1 });
  });
});

describe('parseDockerSystemTime', () => {
  const secondsOf = (value: string) => parseDockerSystemTime({ SystemTime: value })?.seconds;

  test('parses a Z timestamp with nanosecond fraction', () => {
    expect(parseDockerSystemTime({ SystemTime: '2026-03-14T12:00:00.123456789Z' })).toStrictEqual({
      nano: 1_773_489_600_123_456_789n,
      seconds: 1_773_489_600,
    });
  });

  test('pads a short fraction on the right', () => {
    expect(parseDockerSystemTime({ SystemTime: '2026-03-14T12:00:00.5Z' })?.nano).toBe(
      1_773_489_600_500_000_000n,
    );
  });

  test('surrounding whitespace is ignored', () => {
    expect(secondsOf('  2026-03-14T12:00:00Z \n')).toBe(1_773_489_600);
  });

  test.each([null, undefined, 'text', 42])('%s is not an info payload', (info) => {
    expect(parseDockerSystemTime(info)).toBeUndefined();
  });

  test('a function carrying a SystemTime is not an info payload', () => {
    const lookalike = Object.assign(() => undefined, { SystemTime: '2026-03-14T12:00:00Z' });
    expect(parseDockerSystemTime(lookalike)).toBeUndefined();
  });

  test('a non-string SystemTime is rejected', () => {
    expect(parseDockerSystemTime({ SystemTime: 1_773_489_600 })).toBeUndefined();
  });

  test.each([
    'x2026-03-14T12:00:00Z',
    '2026-03-14T12:00:00Zjunk',
    '2026-03-14T12:00:00+05:30 extra',
    'junk 2026-03-14T12:00:00Z',
    '2026-03-14 12:00:00Z',
    '2026-03-14T12:00:00',
  ])('%j is not a daemon timestamp', (value) => {
    expect(secondsOf(value)).toBeUndefined();
  });

  test('a numeric offset may omit the colon', () => {
    expect(secondsOf('2026-03-14T12:00:00+0530')).toBe(1_773_489_600 - (5 * 60 + 30) * 60);
  });

  test('the offset subtracts for positive zones and adds for negative ones, minutes included', () => {
    expect(secondsOf('2026-03-14T12:00:00+05:30')).toBe(1_773_489_600 - 19_800);
    expect(secondsOf('2026-03-14T12:00:00-05:30')).toBe(1_773_489_600 + 19_800);
    expect(secondsOf('2026-03-14T12:00:00-00:30')).toBe(1_773_489_600 + 1800);
  });

  test.each([
    ['month 0', '2026-00-10T10:00:00Z'],
    ['month 13', '2026-13-10T10:00:00Z'],
    ['day 0', '2026-03-00T10:00:00Z'],
    ['day 32', '2026-03-32T10:00:00Z'],
    ['hour 24', '2026-03-10T24:00:00Z'],
    ['minute 60', '2026-03-10T10:60:00Z'],
    ['second 60', '2026-03-10T10:00:60Z'],
    ['a day the month lacks', '2026-02-30T10:00:00Z'],
    ['an offset hour of 24', '2026-03-10T10:00:00+24:00'],
    ['an offset minute of 60', '2026-03-10T10:00:00+01:60'],
  ])('%s is rejected', (_label, value) => {
    expect(secondsOf(value)).toBeUndefined();
  });

  test.each([
    ['the first of a month', '2026-03-01T00:00:00Z', Date.UTC(2026, 2, 1) / 1000],
    ['the 31st', '2026-01-31T00:00:00Z', Date.UTC(2026, 0, 31) / 1000],
    ['December', '2026-12-31T23:59:59Z', Date.UTC(2026, 11, 31, 23, 59, 59) / 1000],
    ['hour 23', '2026-03-10T23:00:00Z', Date.UTC(2026, 2, 10, 23) / 1000],
    ['minute 59', '2026-03-10T10:59:00Z', Date.UTC(2026, 2, 10, 10, 59) / 1000],
    ['second 59', '2026-03-10T10:00:59Z', Date.UTC(2026, 2, 10, 10, 0, 59) / 1000],
    ['offset hour 23', '2026-03-10T10:00:00+23:00', Date.UTC(2026, 2, 10, 10) / 1000 - 23 * 3600],
    ['offset minute 59', '2026-03-10T10:00:00+00:59', Date.UTC(2026, 2, 10, 10) / 1000 - 59 * 60],
  ])('%s is accepted', (_label, value, expected) => {
    expect(secondsOf(value)).toBe(expected);
  });

  test('the Unix epoch itself is not a usable daemon clock', () => {
    expect(secondsOf('1970-01-01T00:00:00Z')).toBeUndefined();
    expect(secondsOf('1970-01-01T00:00:01Z')).toBe(1);
  });
});
