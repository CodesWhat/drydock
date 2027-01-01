import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockGetContainer = vi.hoisted(() => vi.fn());
const mockGetOperations = vi.hoisted(() => vi.fn(() => []));
const mockEmit = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('../store/update-operation.js', () => ({ getOperationsByContainerId: mockGetOperations }));
vi.mock('../event/index.js', () => ({ emitContainerStateAlert: mockEmit }));

import { STATE_ALERT_SETTLE_MS } from '../watchers/providers/docker/container-state-alerts.js';
import {
  CAPABILITY_EVENT_REPLAY,
  PORTWING_EVENT_DEDUPE_CAPACITY,
  PortwingStateAlerts,
} from './portwing-container-events.js';

const container = { id: 'c1', name: 'web', watcher: 'docker', agent: 'edge-1' };
const log = { debug: vi.fn() };
const settle = () => vi.advanceTimersByTimeAsync(STATE_ALERT_SETTLE_MS + 10);
const ev = (action: string, extra: Record<string, unknown> = {}) => ({
  containerId: 'c1',
  name: 'web',
  action,
  time: 1,
  ...extra,
});

describe('PortwingStateAlerts', () => {
  let alerts: PortwingStateAlerts;

  beforeEach(() => {
    vi.useFakeTimers();
    mockEmit.mockClear();
    mockGetContainer.mockReset().mockReturnValue(container);
    mockGetOperations.mockReset().mockReturnValue([]);
    alerts = new PortwingStateAlerts('edge-1', log);
  });

  afterEach(() => {
    alerts.dispose();
    vi.useRealTimers();
  });

  test('raises container-exited for a die with a non-zero exit code', async () => {
    alerts.observe(ev('die', { exitCode: 2 }));
    await settle();
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'container-exited',
        containerName: 'web',
        exitCode: 2,
        container,
      }),
    );
  });

  test('die then stop is one container-stopped alert', async () => {
    alerts.observe(ev('die', { exitCode: 137 }));
    alerts.observe(ev('stop'));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-stopped' }));
  });

  test.each([false, true])(
    'a crash right after a restart is not read as the stop (replay capable: %s)',
    async (replayCapable) => {
      alerts.observe(ev('stop'), replayCapable);
      alerts.observe(ev('die', { exitCode: 143 }), replayCapable);
      alerts.observe(ev('start'), replayCapable);
      alerts.observe(ev('die', { exitCode: 1 }), replayCapable);
      await settle();
      expect(mockEmit.mock.calls.map(([payload]) => payload.kind)).toEqual([
        'container-stopped',
        'container-exited',
      ]);
    },
  );

  test('oom raises container-oom-killed once with the die that follows', async () => {
    alerts.observe(ev('oom', { oomKilled: true }));
    alerts.observe(ev('die', { exitCode: 137 }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-oom-killed', exitCode: 137 }),
    );
  });

  test('repeated crashes raise a restart loop; start and restart are not counted', async () => {
    for (let i = 0; i < 3; i += 1) {
      alerts.observe(ev('die', { exitCode: 1 }));
      alerts.observe(ev('start'));
      alerts.observe(ev('restart'));
      await settle();
    }
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop', restartCount: 3 }),
    );
  });

  test('a stop with no die raises nothing (die was dropped)', async () => {
    alerts.observe(ev('stop'));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('omits a non-integer exit code', async () => {
    alerts.observe(ev('die', { exitCode: 'x' }));
    await settle();
    expect(mockEmit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: undefined }));
  });

  test('ignores containers the store does not hold (unwatched)', async () => {
    mockGetContainer.mockReturnValue(undefined);
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('ignores a container id owned by another agent', async () => {
    mockGetContainer.mockReturnValue({ ...container, agent: 'other' });
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('suppresses changes Drydock initiated', async () => {
    mockGetOperations.mockReturnValue([{ status: 'in-progress' }]);
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test.each([
    ['null', null],
    ['string', 'x'],
    ['missing id', { action: 'die' }],
    ['empty id', { containerId: '', action: 'die' }],
    ['non-string action', { containerId: 'c1', action: 5 }],
    ['unknown action', { containerId: 'c1', action: 'kill' }],
    ['start', { containerId: 'c1', action: 'start' }],
  ])('ignores %s', async (_label, data) => {
    alerts.observe(data);
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });
});

describe('PortwingStateAlerts catch-up events (event-replay capable agents)', () => {
  const NOW = 1_700_000_000_000;
  const nano = (ms: number) => `${ms}000000`;
  let alerts: PortwingStateAlerts;

  const die = (ms: number, extra: Record<string, unknown> = {}) => {
    const timeNano = nano(ms);
    return {
      containerId: 'c1',
      name: 'web',
      action: 'die',
      exitCode: 1,
      timeNano,
      dedupeKey: `c1:${timeNano}:die`,
      ...extra,
    };
  };
  const observe = (data: unknown) => alerts.observe(data, true);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockEmit.mockClear();
    mockGetContainer
      .mockReset()
      .mockImplementation((id: string) => (id === 'c1' ? container : undefined));
    mockGetOperations.mockReset().mockReturnValue([]);
    log.debug.mockClear();
    alerts = new PortwingStateAlerts('edge-1', log);
  });

  afterEach(() => {
    alerts.dispose();
    vi.useRealTimers();
  });

  test('advertises the event-replay capability name', () => {
    expect(CAPABILITY_EVENT_REPLAY).toBe('event-replay');
  });

  test('a burst spread over more than the window, received in one tick, is not a restart loop', async () => {
    for (let i = 0; i < 4; i += 1) {
      observe(die(NOW - 14 * 60_000 + i * 4 * 60_000, { replayed: true }));
    }
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(4);
    expect(mockEmit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });

  test('a burst inside the window, by event time, is a restart loop', async () => {
    for (let i = 0; i < 3; i += 1) {
      observe(die(NOW - 120_000 + i * 30_000, { replayed: true }));
    }
    await settle();
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop', restartCount: 3 }),
    );
  });

  test('a replayed crash alerts once and says it was caught up', async () => {
    observe(die(NOW - 60_000, { replayed: true }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'container-exited',
        reason: 'exit code 1 (caught up after reconnect)',
        replayed: true,
      }),
    );
  });

  test('a replayed oom kill alerts once and says it was caught up', async () => {
    observe({
      ...die(NOW - 60_000, { replayed: true, action: 'oom', dedupeKey: 'c1:o:oom' }),
      exitCode: undefined,
    });
    observe(die(NOW - 59_999, { replayed: true, exitCode: 137 }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'container-oom-killed',
        reason: 'out of memory (caught up after reconnect)',
        replayed: true,
      }),
    );
  });

  test('the replayed flag is advisory: an unflagged event carries no marker', async () => {
    observe(die(NOW - 1_000));
    await settle();
    const payload = (mockEmit.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(payload.reason).toBe('exit code 1');
    expect(payload).not.toHaveProperty('replayed');
  });

  test('the same dedupeKey twice alerts once', async () => {
    observe(die(NOW - 60_000));
    observe(die(NOW - 60_000));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('overlap redelivery after a reconnect is dropped, whatever replayed says', async () => {
    observe(die(NOW - 60_000));
    await settle();
    // reconnect: the agent replays from its watermark and re-sends the same event
    observe(die(NOW - 60_000, { replayed: true }));
    observe(die(NOW - 60_000, { replayed: false }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('a redelivered duplicate does not count toward a restart loop', async () => {
    observe(die(NOW - 60_000));
    await settle();
    observe(die(NOW - 60_000));
    await settle();
    observe(die(NOW - 40_000));
    await settle();
    expect(mockEmit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });

  test('the dedupe window evicts the least recently seen key at capacity', async () => {
    observe(die(NOW - 3_000_000));
    await settle();
    for (let i = 1; i <= PORTWING_EVENT_DEDUPE_CAPACITY; i += 1) {
      observe(die(NOW - 3_000_000 + i * 1_000, { containerId: 'other' }));
    }
    mockEmit.mockClear();
    // the first key was evicted, so it is processed again
    observe(die(NOW - 3_000_000));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('a duplicate hit refreshes its position so it outlives older keys', async () => {
    observe(die(NOW - 3_000_000));
    await settle();
    for (let i = 1; i < PORTWING_EVENT_DEDUPE_CAPACITY; i += 1) {
      observe(die(NOW - 3_000_000 + i * 1_000, { containerId: 'other' }));
    }
    observe(die(NOW - 3_000_000)); // refresh
    observe(die(NOW - 1_000_000, { containerId: 'other' })); // pushes one key out
    await settle();
    mockEmit.mockClear();
    observe(die(NOW - 3_000_000));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['non-string', 7],
    ['oversized', 'k'.repeat(600)],
  ])('a %s dedupeKey is processed without dedupe', async (_label, dedupeKey) => {
    observe(die(NOW - 60_000, { dedupeKey }));
    observe(die(NOW - 60_000, { dedupeKey }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1); // coalesced as one crash by the tracker
    expect(log.debug).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', undefined],
    ['non-numeric', 'abc'],
    ['negative', '-5'],
    ['too long', '1'.repeat(26)],
    ['a number', 12345],
    ['empty', ''],
  ])('a %s timeNano falls back to receive time and still alerts', async (_label, timeNano) => {
    observe(die(NOW - 60_000, { timeNano, dedupeKey: 'x:1:die' }));
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('malformed timeNano events window on receive time like an old agent', async () => {
    for (let i = 0; i < 3; i += 1) {
      observe(die(0, { timeNano: 'bad', dedupeKey: `k${i}` }));
      await settle();
    }
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });

  test('an event time more than 5 minutes ahead falls back to receive time', async () => {
    for (let i = 0; i < 3; i += 1) {
      // far-future event times, 10 minutes apart, would never loop by event time
      observe(die(NOW + 6 * 60_000 + i * 10 * 60_000));
      await settle();
    }
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });

  test('an event time inside the 5 minute skew allowance is used as is', async () => {
    // by event time the third crash is 6 minutes after the first two, so no loop
    observe(die(NOW - 2 * 60_000));
    await settle();
    observe(die(NOW - 60_000));
    await settle();
    observe(die(NOW + 4 * 60_000));
    await settle();
    expect(mockEmit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });

  test('an agent without event-replay ignores timeNano, dedupeKey and replayed', async () => {
    const event = die(NOW - 60_000, { replayed: true });
    alerts.observe(event);
    alerts.observe(event);
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
    const payload = (mockEmit.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(payload.reason).toBe('exit code 1');
    expect(payload).not.toHaveProperty('replayed');
    // not deduped: a second crash with the same key is a second crash
    mockEmit.mockClear();
    alerts.observe(event);
    await settle();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('start and restart events are not deduped or counted', async () => {
    observe({ ...die(NOW), action: 'start', dedupeKey: 'c1:1:start' });
    observe({ ...die(NOW), action: 'start', dedupeKey: 'c1:1:start' });
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });
});
