import type { Container } from '../../../model/container.js';

const mockGetContainer = vi.hoisted(() => vi.fn());
const mockGetOperations = vi.hoisted(() => vi.fn());
const mockEmit = vi.hoisted(() => vi.fn());

vi.mock('../../../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('../../../store/update-operation.js', () => ({
  getOperationsByContainerId: mockGetOperations,
}));
vi.mock('../../../event/index.js', () => ({ emitContainerStateAlert: mockEmit }));

import {
  ContainerStateAlertTracker,
  createContainerStateAlertTracker,
  getRestartLoopConfigurationSchema,
  isDrydockInitiatedStateChange,
  STATE_ALERT_SETTLE_MS,
} from './container-state-alerts.js';

const container = { id: 'c1', name: 'web', watcher: 'local' } as Container;

function dockerEvent(action: string, attributes: Record<string, string> = {}, id = 'c1') {
  return { Type: 'container', Action: action, Actor: { ID: id, Attributes: attributes } };
}

function build(
  overrides: Partial<ConstructorParameters<typeof ContainerStateAlertTracker>[0]> = {},
  options = {},
) {
  const emit = vi.fn().mockResolvedValue(undefined);
  const deps = {
    getContainer: vi.fn(() => container as Container | undefined),
    inspectContainer: vi.fn().mockResolvedValue({ State: {} }),
    isDrydockInitiated: vi.fn(() => false),
    emit,
    log: { debug: vi.fn() },
    ...overrides,
  };
  return { tracker: new ContainerStateAlertTracker(deps, options), deps, emit };
}

const settle = () => vi.advanceTimersByTimeAsync(STATE_ALERT_SETTLE_MS + 10);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ContainerStateAlertTracker', () => {
  test('a non-zero exit alerts container-exited with the exit code', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'container-exited',
        exitCode: 1,
        reason: 'exit code 1',
        containerName: 'web',
      }),
    );
  });

  test('a clean exit alerts container-stopped', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '0' }));
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-stopped', exitCode: 0 }),
    );
  });

  test('an explicit stop is container-stopped even with a signal exit code, and is not a crash', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '137' }));
    tracker.observe(dockerEvent('stop'));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-stopped', exitCode: 137 }),
    );
  });

  test.each(['137', '143'])(
    'a stop before die with exit %s is still an explicit stop',
    async (exitCode) => {
      const { tracker, emit } = build();
      tracker.observe(dockerEvent('stop'));
      tracker.observe(dockerEvent('die', { exitCode }));
      await settle();
      expect(emit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: 'container-stopped', exitCode: Number(exitCode) }),
      );
    },
  );

  test('a stop that arrives before its die is still container-stopped, and is not a crash', async () => {
    const { tracker, emit } = build({}, { restartLoopThreshold: 2 });
    for (let i = 0; i < 2; i += 1) {
      tracker.observe(dockerEvent('stop'));
      await vi.advanceTimersByTimeAsync(20);
      tracker.observe(dockerEvent('die', { exitCode: '143' }));
      await settle();
    }
    expect(emit.mock.calls.map(([payload]) => [payload.kind, payload.exitCode])).toEqual([
      ['container-stopped', 143],
      ['container-stopped', 143],
    ]);
  });

  test.each([
    ['stop first', ['stop', 'die']],
    ['die first', ['die', 'stop']],
  ])('a crash right after a restart is not read as the stop (%s)', async (_order, actions) => {
    const { tracker, emit } = build();
    for (const action of actions) {
      tracker.observe(dockerEvent(action, { exitCode: '143' }));
    }
    tracker.observe(dockerEvent('start'));
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit.mock.calls.map(([payload]) => [payload.kind, payload.exitCode])).toEqual([
      ['container-stopped', 143],
      ['container-exited', 1],
    ]);
  });

  test('a start drops a lone stop, and leaves a pending crash alone', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('start'));
    tracker.observe(dockerEvent('stop'));
    tracker.observe(dockerEvent('start'));
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    tracker.observe(dockerEvent('start'));
    expect(vi.getTimerCount()).toBe(1);
    await settle();
    expect(emit.mock.calls.map(([payload]) => payload.kind)).toEqual(['container-exited']);
  });

  test('a lone stop expires without masking a later crash', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('stop'));
    await settle();
    expect(emit).not.toHaveBeenCalled();
    tracker.observe(dockerEvent('die', { exitCode: '137' }));
    await settle();
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'container-exited' }),
    );
  });

  test('oom and die for one crash produce a single container-oom-killed alert', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('oom'));
    tracker.observe(dockerEvent('die', { exitCode: '137' }));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-oom-killed', exitCode: 137 }),
    );
  });

  test('die alone is upgraded to oom-killed when inspect reports State.OOMKilled', async () => {
    const { tracker, emit } = build({
      inspectContainer: vi.fn().mockResolvedValue({ State: { OOMKilled: true, ExitCode: 137 } }),
    });
    tracker.observe(dockerEvent('die'));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-oom-killed', exitCode: 137 }),
    );
  });

  test('falls back to the event data when inspect fails', async () => {
    const { tracker, emit } = build({
      inspectContainer: vi.fn().mockRejectedValue(new Error('no such container')),
    });
    tracker.observe(dockerEvent('die', { exitCode: '2' }));
    await settle();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-exited' }));
  });

  test('an exit with no code anywhere is still reported, with a generic reason', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die'));
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-exited', exitCode: undefined, reason: 'exited' }),
    );
  });

  test('containers Drydock does not watch never alert', async () => {
    const { tracker, emit, deps } = build({ getContainer: vi.fn(() => undefined) });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
    expect(deps.inspectContainer).not.toHaveBeenCalled();
    expect(deps.log.debug).not.toHaveBeenCalled();
  });

  test('stops Drydock performs during an update or rollback are suppressed', async () => {
    const { tracker, emit } = build({ isDrydockInitiated: vi.fn(() => true) });
    tracker.observe(dockerEvent('die', { exitCode: '137' }));
    tracker.observe(dockerEvent('stop'));
    await settle();
    expect(emit).not.toHaveBeenCalled();
  });

  test('rollback-renamed containers are suppressed', async () => {
    const { tracker, emit } = build({
      getContainer: vi.fn(() => ({ ...container, name: 'web-old-1700000000000' }) as Container),
    });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
  });

  test('suppressed update-time crashes do not count toward a restart loop', async () => {
    let initiated = true;
    const { tracker, emit } = build({ isDrydockInitiated: vi.fn(() => initiated) });
    for (let i = 0; i < 4; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
    }
    initiated = false;
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-exited' }));
  });

  test('three crashes inside the window alert once as a restart loop, then pause per-crash alerts', async () => {
    const { tracker, emit } = build();
    for (let i = 0; i < 5; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
    }
    const kinds = emit.mock.calls.map(([payload]) => payload.kind);
    expect(kinds).toEqual(['container-exited', 'container-exited', 'container-restart-loop']);
    expect(emit.mock.calls[2][0]).toMatchObject({
      restartCount: 3,
      windowSeconds: 300,
      exitCode: 1,
    });
  });

  test('crashes spread beyond the window do not make a loop', async () => {
    const { tracker, emit } = build();
    for (let i = 0; i < 4; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
      await vi.advanceTimersByTimeAsync(200_000);
    }
    expect(emit.mock.calls.every(([payload]) => payload.kind === 'container-exited')).toBe(true);
  });

  test('threshold and window are configurable', async () => {
    const { tracker, emit } = build({}, { restartLoopThreshold: 2, restartLoopWindowSeconds: 60 });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'container-restart-loop',
        restartCount: 2,
        windowSeconds: 60,
      }),
    );
  });

  test('a loop is reported again after the window passes', async () => {
    const { tracker, emit } = build({}, { restartLoopThreshold: 2, restartLoopWindowSeconds: 60 });
    const crash = async () => {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
    };
    await crash();
    await crash();
    await vi.advanceTimersByTimeAsync(61_000);
    await crash();
    await crash();
    const loops = emit.mock.calls.filter(([p]) => p.kind === 'container-restart-loop');
    expect(loops).toHaveLength(2);
  });

  test('ignores unrelated events, a lone stop, and events without a container id', async () => {
    const { tracker, emit } = build();
    tracker.observe(null);
    tracker.observe('die');
    tracker.observe(dockerEvent('pause'));
    tracker.observe(dockerEvent('start'));
    tracker.observe(dockerEvent('stop'));
    tracker.observe({ Action: 'die', Actor: {} });
    await settle();
    expect(emit).not.toHaveBeenCalled();
  });

  test('reads the top-level id and status fields used by older engines', async () => {
    const { tracker, emit } = build();
    tracker.observe({ status: 'die', id: 'c1', Actor: { Attributes: { exitCode: '3' } } });
    await settle();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 3 }));
  });

  test('an evaluation failure is logged and swallowed', async () => {
    const { tracker, emit, deps } = build({ emit: vi.fn().mockRejectedValue(new Error('boom')) });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
    expect(deps.log.debug).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  test('dispose cancels pending alerts and ignores later events', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    tracker.dispose();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
  });

  test('uses the injected clock', async () => {
    const now = vi.fn(() => 1000);
    const { tracker, emit } = build({ now }, { restartLoopThreshold: 2 });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(now).toHaveBeenCalled();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
  });
});

describe('ContainerStateAlertTracker event time (catch-up events)', () => {
  const MINUTE = 60_000;
  const T0 = 1_700_000_000_000;
  const at = (offsetMs: number) => ({ eventTimeMs: T0 + offsetMs });

  test('one tick of crashes spread over more than the window is not a restart loop', async () => {
    const { tracker, emit } = build();
    for (let i = 0; i < 4; i += 1) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }), at(i * 10 * MINUTE));
    }
    await settle();
    expect(emit).toHaveBeenCalledTimes(4);
    expect(emit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop' }),
    );
    tracker.dispose();
  });

  test.each([
    { label: 'exactly the settle delay apart', offsets: [0, STATE_ALERT_SETTLE_MS] },
    { label: 'measured from the latest of out-of-order times', offsets: [1000, 0, 2000] },
  ])('events $label belong to one crash', async ({ offsets }) => {
    const { tracker, emit } = build();
    for (const offset of offsets) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }), at(offset));
    }
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    tracker.dispose();
  });

  test('one tick of crashes inside the window, by event time, is a restart loop', async () => {
    const { tracker, emit } = build();
    for (let i = 0; i < 3; i += 1) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }), at(i * 30_000));
    }
    await settle();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop', restartCount: 3 }),
    );
    tracker.dispose();
  });

  test('oom, die and stop for one crash stay one alert when their event times are close', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('oom'), at(0));
    tracker.observe(dockerEvent('die', { exitCode: '137' }), at(5));
    tracker.observe(dockerEvent('stop'), at(9));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-oom-killed' }));
    tracker.dispose();
  });

  test('a start from before the stop does not close it', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('stop'), { eventTimeMs: 2000 });
    tracker.observe(dockerEvent('start'), { eventTimeMs: 1000 });
    tracker.observe(dockerEvent('die', { exitCode: '143' }), { eventTimeMs: 2010 });
    await settle();
    expect(emit.mock.calls.map(([payload]) => payload.kind)).toEqual(['container-stopped']);
  });

  test('a stop after its crash was already flushed is ignored', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }), at(0));
    tracker.observe(dockerEvent('stop'), at(10 * MINUTE));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-exited' }));
    tracker.dispose();
  });

  test('an older event arriving after a newer one merges into the same crash', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }), at(100));
    tracker.observe(dockerEvent('oom'), at(0));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    tracker.dispose();
  });

  test('an event without an event time merges into a pending crash that has one', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }), at(0));
    tracker.observe(dockerEvent('stop'));
    await settle();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'container-stopped' }));
    tracker.dispose();
  });

  test('a caught-up crash is marked and its reason says so', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '2' }), { ...at(0), replayed: true });
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'container-exited',
        reason: 'exit code 2 (caught up after reconnect)',
        replayed: true,
      }),
    );
    tracker.dispose();
  });

  test('a live crash carries no replayed field and an unchanged reason', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '2' }), { ...at(0), replayed: false });
    await settle();
    const payload = emit.mock.calls[0][0];
    expect(payload.reason).toBe('exit code 2');
    expect(payload).not.toHaveProperty('replayed');
    tracker.dispose();
  });

  test('a caught-up oom kill and restart loop are marked too', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('oom'), { ...at(0), replayed: true });
    tracker.observe(dockerEvent('die', { exitCode: '137' }), { ...at(1), replayed: true });
    await settle();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'container-oom-killed',
        reason: 'out of memory (caught up after reconnect)',
        replayed: true,
      }),
    );
    for (let i = 1; i < 3; i += 1) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }), {
        eventTimeMs: T0 + i * 10_000,
        replayed: true,
      });
    }
    await settle();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'container-restart-loop',
        reason: 'restart loop (caught up after reconnect)',
        replayed: true,
      }),
    );
    tracker.dispose();
  });
});

describe('isDrydockInitiatedStateChange', () => {
  const now = Date.parse('2026-11-17T12:00:00.000Z');

  test.each([
    { label: 'an in-progress operation', ops: [{ status: 'in-progress' }], expected: true },
    { label: 'a queued operation', ops: [{ status: 'queued' }], expected: false },
    {
      label: 'a rollback that just finished',
      ops: [{ status: 'rolled-back', completedAt: '2026-11-17T11:59:30.000Z' }],
      expected: true,
    },
    {
      label: 'an old terminal operation',
      ops: [{ status: 'succeeded', completedAt: '2026-11-17T11:00:00.000Z' }],
      expected: false,
    },
    {
      label: 'a terminal operation that finished exactly one grace period ago',
      ops: [{ status: 'succeeded', completedAt: '2026-11-17T11:59:00.000Z' }],
      expected: false,
    },
    { label: 'no operations', ops: [], expected: false },
  ])('$label => $expected', ({ ops, expected }) => {
    mockGetOperations.mockReturnValue(ops);
    expect(isDrydockInitiatedStateChange(container, now)).toBe(expected);
  });
});

describe('createContainerStateAlertTracker', () => {
  test('wires the store, the inspect call, operations and the event emitter', async () => {
    mockGetContainer.mockReturnValue(container);
    mockGetOperations.mockReturnValue([]);
    mockEmit.mockResolvedValue(undefined);
    const inspect = vi.fn().mockResolvedValue({ State: { OOMKilled: false } });
    const tracker = createContainerStateAlertTracker({
      dockerApi: { getContainer: () => ({ inspect }) },
      log: { debug: vi.fn() },
      configuration: { restartloop: { threshold: 2, window: 30 } },
    });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(inspect).toHaveBeenCalled();
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop', windowSeconds: 30 }),
    );
    tracker.dispose();
  });
});

test('the wired tracker logs evaluation failures through the watcher logger', async () => {
  mockGetContainer.mockReturnValue(container);
  mockGetOperations.mockReturnValue([]);
  mockEmit.mockRejectedValue(new Error('emit failed'));
  const debug = vi.fn();
  const tracker = createContainerStateAlertTracker({
    dockerApi: { getContainer: () => ({ inspect: vi.fn().mockResolvedValue({}) }) },
    log: { debug },
    configuration: {},
  });
  tracker.observe(dockerEvent('die', { exitCode: '1' }));
  await settle();
  expect(debug).toHaveBeenCalledWith(expect.stringContaining('emit failed'));
  tracker.dispose();
});

test('restart loop configuration schema enforces sane bounds', async () => {
  const { default: Joi } = await import('joi');
  const schema = getRestartLoopConfigurationSchema(Joi);
  expect(schema.validate({ threshold: 3, window: 300 }).error).toBeUndefined();
  expect(schema.validate({ threshold: 1 }).error).toBeDefined();
  expect(schema.validate({ window: 0 }).error).toBeDefined();
});

describe('ContainerStateAlertTracker event parsing', () => {
  test('an empty top-level id falls back to the actor id', async () => {
    const { tracker, deps } = build();
    tracker.observe({ Action: 'die', id: '', Actor: { ID: 'c1', Attributes: {} } });
    await settle();
    expect(deps.getContainer).toHaveBeenCalledWith('c1');
  });

  test('a non-string top-level id falls back to the actor id', async () => {
    const { tracker, deps } = build();
    tracker.observe({ Action: 'die', id: 42, Actor: { ID: 'c1', Attributes: {} } });
    await settle();
    expect(deps.getContainer).toHaveBeenCalledTimes(1);
    expect(deps.getContainer).toHaveBeenCalledWith('c1');
  });

  test('a non-string or empty actor id is not a container id', async () => {
    const { tracker, deps } = build();
    tracker.observe({ Action: 'die', Actor: { ID: 7 } });
    tracker.observe({ Action: 'die', Actor: { ID: '' } });
    await settle();
    expect(deps.getContainer).not.toHaveBeenCalled();
  });

  test('an event with neither an id nor an actor is ignored without throwing', async () => {
    const { tracker, deps } = build();
    expect(() => tracker.observe({ Action: 'die' })).not.toThrow();
    await settle();
    expect(deps.getContainer).not.toHaveBeenCalled();
  });

  test('a die event without an actor still alerts with no exit code', async () => {
    const { tracker, emit } = build();
    expect(() => tracker.observe({ Action: 'die', id: 'c1' })).not.toThrow();
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-exited', exitCode: undefined }),
    );
  });

  test('a die event whose actor has no attributes still alerts with no exit code', async () => {
    const { tracker, emit } = build();
    expect(() => tracker.observe({ Action: 'die', Actor: { ID: 'c1' } })).not.toThrow();
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-exited', exitCode: undefined }),
    );
  });
});

describe('ContainerStateAlertTracker timing and payloads', () => {
  test('waits the default settle window before classifying', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await vi.advanceTimersByTimeAsync(STATE_ALERT_SETTLE_MS - 1);
    expect(emit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('honours a configured settle window', async () => {
    const { tracker, emit } = build({}, { settleMs: 100 });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await vi.advanceTimersByTimeAsync(99);
    expect(emit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('dispose clears the pending settle timers and nothing is evaluated afterwards', async () => {
    const { tracker, emit, deps } = build();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    expect(vi.getTimerCount()).toBe(1);
    tracker.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await settle();
    expect(emit).not.toHaveBeenCalled();
    expect(deps.log.debug).not.toHaveBeenCalled();
  });

  test('the restart loop alert carries its reason', async () => {
    const { tracker, emit } = build({}, { restartLoopThreshold: 2 });
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    tracker.observe(dockerEvent('die', { exitCode: '1' }));
    await settle();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-restart-loop', reason: 'restart loop' }),
    );
  });

  test('the oom alert carries its reason', async () => {
    const { tracker, emit } = build();
    tracker.observe(dockerEvent('oom'));
    tracker.observe(dockerEvent('die', { exitCode: '137' }));
    await settle();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-oom-killed', reason: 'out of memory' }),
    );
  });

  test('explicit stops never count toward a restart loop', async () => {
    const { tracker, emit } = build({}, { restartLoopThreshold: 2 });
    for (let i = 0; i < 3; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '143' }));
      tracker.observe(dockerEvent('stop'));
      await settle();
    }
    expect(emit.mock.calls.map(([payload]) => payload.kind)).toEqual([
      'container-stopped',
      'container-stopped',
      'container-stopped',
    ]);
  });

  test('a crash exactly one window after the previous one is not part of the same loop', async () => {
    const times = [0, 60_000];
    const now = vi.fn(() => times.shift() as number);
    const { tracker, emit } = build(
      { now },
      { restartLoopThreshold: 2, restartLoopWindowSeconds: 60 },
    );
    for (let i = 0; i < 2; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
    }
    expect(emit.mock.calls.map(([payload]) => payload.kind)).toEqual([
      'container-exited',
      'container-exited',
    ]);
  });

  test('per-crash alerts resume exactly one window after a loop was reported', async () => {
    const times = [0, 1000, 61_000];
    const now = vi.fn(() => times.shift() as number);
    const { tracker, emit } = build(
      { now },
      { restartLoopThreshold: 2, restartLoopWindowSeconds: 60 },
    );
    for (let i = 0; i < 3; i++) {
      tracker.observe(dockerEvent('die', { exitCode: '1' }));
      await settle();
    }
    expect(emit.mock.calls.map(([payload]) => payload.kind)).toEqual([
      'container-exited',
      'container-restart-loop',
      'container-exited',
    ]);
  });
});

test('the wired tracker suppresses alerts for a container Drydock is updating', async () => {
  mockGetContainer.mockReturnValue(container);
  mockGetOperations.mockReturnValue([{ status: 'in-progress' }]);
  mockEmit.mockClear();
  const tracker = createContainerStateAlertTracker({
    dockerApi: { getContainer: () => ({ inspect: vi.fn().mockResolvedValue({}) }) },
    log: { debug: vi.fn() },
    configuration: {},
  });
  tracker.observe(dockerEvent('die', { exitCode: '137' }));
  await settle();
  expect(mockEmit).not.toHaveBeenCalled();
  tracker.dispose();
});
