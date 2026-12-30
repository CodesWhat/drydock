import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  POST_START_LIVENESS_GRACE_MS,
  PostStartLivenessFailedError,
  PostStartUninspectableError,
  parsePostStartLivenessGraceMs,
  verifyContainerStillRunning,
  verifyReplacementStillRunning,
} from './post-start-liveness.js';

describe('parsePostStartLivenessGraceMs', () => {
  test('returns undefined for absent or empty values', () => {
    expect(parsePostStartLivenessGraceMs(undefined)).toBeUndefined();
    expect(parsePostStartLivenessGraceMs('')).toBeUndefined();
    expect(parsePostStartLivenessGraceMs('   ')).toBeUndefined();
  });

  test('returns 0 for explicit opt-out', () => {
    expect(parsePostStartLivenessGraceMs('0')).toBe(0);
  });

  test('returns parsed value at or above the minimum', () => {
    expect(parsePostStartLivenessGraceMs('100')).toBe(100);
    expect(parsePostStartLivenessGraceMs('5000')).toBe(5000);
  });

  test('throws for values below the minimum (and above 0)', () => {
    expect(() => parsePostStartLivenessGraceMs('99')).toThrow(
      'DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be 0 or at least 100',
    );
    expect(() => parsePostStartLivenessGraceMs('1')).toThrow(
      'DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be 0 or at least 100',
    );
  });

  test('throws for non-integer values', () => {
    expect(() => parsePostStartLivenessGraceMs('abc')).toThrow(
      'DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be a non-negative integer',
    );
    expect(() => parsePostStartLivenessGraceMs('-5')).toThrow(
      'DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be a non-negative integer',
    );
    expect(() => parsePostStartLivenessGraceMs('1.5')).toThrow(
      'DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be a non-negative integer',
    );
  });
});

describe('POST_START_LIVENESS_GRACE_MS module-level constant', () => {
  test('defaults to 2000 when env var is absent', () => {
    expect(typeof POST_START_LIVENESS_GRACE_MS).toBe('number');
    expect(POST_START_LIVENESS_GRACE_MS).toBe(2_000);
  });

  test('reflects the env-var value when DD_UPDATE_POST_START_LIVENESS_GRACE_MS is set', async () => {
    const prev = process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS;
    process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS = '5000';
    vi.resetModules();
    try {
      const mod = await import('./post-start-liveness.js?env5000');
      expect(mod.POST_START_LIVENESS_GRACE_MS).toBe(5000);
    } finally {
      if (prev === undefined) {
        delete process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS;
      } else {
        process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS = prev;
      }
      vi.resetModules();
    }
  });

  test('is 0 when DD_UPDATE_POST_START_LIVENESS_GRACE_MS is "0" (explicit disable)', async () => {
    const prev = process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS;
    process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS = '0';
    vi.resetModules();
    try {
      const mod = await import('./post-start-liveness.js?env0');
      expect(mod.POST_START_LIVENESS_GRACE_MS).toBe(0);
    } finally {
      if (prev === undefined) {
        delete process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS;
      } else {
        process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS = prev;
      }
      vi.resetModules();
    }
  });
});

describe('verifyContainerStillRunning', () => {
  let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  let sleep: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    logger = { info: vi.fn(), warn: vi.fn() };
    sleep = vi.fn().mockResolvedValue(undefined);
  });

  test('no-ops when graceMs is 0', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 0,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
    expect(sleep).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
  });

  test('no-ops when graceMs is negative', async () => {
    const inspect = vi.fn();
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: -1,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
  });

  test('throws when container exited with an exit code', async () => {
    const inspect = vi.fn().mockResolvedValue({
      State: { Running: false, ExitCode: 127, Status: 'exited' },
    });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).rejects.toBeInstanceOf(PostStartLivenessFailedError);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  test('throws with State.Error detail when present', async () => {
    const inspect = vi.fn().mockResolvedValue({
      State: { Running: false, ExitCode: 0, Error: 'OCI runtime create failed', Status: 'exited' },
    });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 1500,
        logger,
        sleep,
      }),
    ).rejects.toThrow(/OCI runtime create failed/);
  });

  test('throws with default detail when ExitCode is missing', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Running: false } });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 500,
        logger,
        sleep,
      }),
    ).rejects.toThrow(/exited within 500ms of start \(status: exited\)/);
  });

  test('passes when container is still running', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Running: true, ExitCode: 0 } });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
  });

  test('passes when inspection returns no State (cannot prove failure)', async () => {
    const inspect = vi.fn().mockResolvedValue({});
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
  });

  test('passes when inspect throws (warns but does not fail update)', async () => {
    const inspect = vi.fn().mockRejectedValue(new Error('connection lost'));
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'Unable to verify post-start liveness for container web (connection lost)',
    );
  });

  test('handles non-Error inspect rejection', async () => {
    const inspect = vi.fn().mockRejectedValue('string failure');
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'Unable to verify post-start liveness for container web (string failure)',
    );
  });

  test('uses shared error-message handling for object inspect rejection payloads', async () => {
    const inspect = vi.fn().mockRejectedValue({ message: 'inspect unavailable' });
    await expect(
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
      }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'Unable to verify post-start liveness for container web (inspect unavailable)',
    );
  });

  test('uses default sleep when not provided', async () => {
    vi.useFakeTimers();
    const inspect = vi.fn().mockResolvedValue({ State: { Running: true } });
    const promise = verifyContainerStillRunning({
      container: { inspect },
      containerName: 'web',
      graceMs: 100,
      logger,
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBeUndefined();
    vi.useRealTimers();
  });
});

describe('verifyContainerStillRunning failure detail', () => {
  const run = (inspection: unknown) =>
    verifyContainerStillRunning({
      container: { inspect: async () => inspection as never },
      containerName: 'web',
      graceMs: 500,
      logger: { info: vi.fn(), warn: vi.fn() },
      sleep: async () => {},
    });
  const prefix = 'Container web exited within 500ms of start';

  test.each([
    ['the exit code', { ExitCode: 127, Status: 'dead' }, '(status: dead) with exit code 127'],
    ['exit code zero', { ExitCode: 0 }, '(status: exited) with exit code 0'],
    ['no detail without an exit code', {}, '(status: exited)'],
    ['no detail for a null exit code', { ExitCode: null }, '(status: exited)'],
    [
      'the state error over the exit code',
      { ExitCode: 1, Error: 'boom' },
      '(status: exited) (boom)',
    ],
    [
      'the exit code for an empty state error',
      { ExitCode: 2, Error: '' },
      '(status: exited) with exit code 2',
    ],
    [
      'the exit code for a non-string error',
      { ExitCode: 3, Error: 42 },
      '(status: exited) with exit code 3',
    ],
  ])('reports %s', async (_label, state, suffix) => {
    const failure = await run({ State: { Running: false, ...state } }).catch((error) => error);

    expect(failure.name).toBe('PostStartLivenessFailedError');
    expect(failure.message).toBe(`${prefix} ${suffix}`);
  });

  test('passes when inspect resolves to nothing', async () => {
    await expect(run(undefined)).resolves.toBeUndefined();
  });
});

describe('verifyContainerStillRunning restart evidence', () => {
  const restarting = { RestartCount: 1, State: { Running: true, Restarting: true, ExitCode: 3 } };
  const settled = { RestartCount: 1, State: { Running: true, Restarting: false, ExitCode: 0 } };

  const setup = (...inspections: unknown[]) => {
    const inspect = vi.fn();
    for (const inspection of inspections) {
      if (inspection instanceof Error) {
        inspect.mockRejectedValueOnce(inspection);
      } else {
        inspect.mockResolvedValueOnce(inspection);
      }
    }
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sleep = vi.fn().mockResolvedValue(undefined);
    const run = (extra: Record<string, unknown> = {}) =>
      verifyContainerStillRunning({
        container: { inspect },
        containerName: 'web',
        graceMs: 2000,
        logger,
        sleep,
        ...extra,
      });
    return { inspect, logger, sleep, run };
  };

  test('passes a single restart that settles, after a longer second wait', async () => {
    const { inspect, sleep, run } = setup(settled, settled);

    await expect(run()).resolves.toBeUndefined();

    expect(sleep.mock.calls).toEqual([[2000], [5000]]);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  test('waits the grace period again when it is longer than five seconds', async () => {
    const { sleep, run } = setup(restarting, settled);

    await expect(run({ graceMs: 8000 })).resolves.toBeUndefined();

    expect(sleep.mock.calls).toEqual([[8000], [8000]]);
  });

  test.each([
    [
      'is still restarting',
      restarting,
      restarting,
      'Container web is restarting repeatedly after start (restart count 1) with exit code 3',
    ],
    [
      'restarted again',
      settled,
      { ...settled, RestartCount: 4 },
      'Container web is restarting repeatedly after start (restart count 4)',
    ],
    [
      'exited after the restart',
      settled,
      { RestartCount: 1, State: { Running: false, ExitCode: 137 } },
      'Container web is restarting repeatedly after start (restart count 1) with exit code 137',
    ],
    [
      'restarted again after showing the exit code',
      restarting,
      { RestartCount: 2, State: { Running: true, ExitCode: 0 } },
      'Container web is restarting repeatedly after start (restart count 2) with exit code 3',
    ],
    [
      'is restarting without a restart count',
      { State: { Running: true, Restarting: true } },
      { State: { Running: true, Restarting: true } },
      'Container web is restarting repeatedly after start',
    ],
  ])('fails when the container %s', async (_label, first, second, message) => {
    const { run } = setup(first, second);

    const failure = await run().catch((error) => error);

    expect(failure).toBeInstanceOf(PostStartLivenessFailedError);
    expect(failure.message).toBe(message);
  });

  test.each([
    ['no State on the second inspect', restarting, { RestartCount: 1 }],
    ['nothing on the second inspect', restarting, undefined],
    [
      'no restart count on the second inspect',
      settled,
      { State: { Running: true, Restarting: false } },
    ],
    [
      'no restart count on the first inspect',
      { State: { Running: true, Restarting: true } },
      { RestartCount: 1, State: { Running: true } },
    ],
    ['a failed second inspect', restarting, new Error('gone')],
  ])('treats %s as no evidence', async (_label, first, second) => {
    const { run } = setup(first, second);

    await expect(run()).resolves.toBeUndefined();
  });

  test('counts a restart without a State as evidence', async () => {
    const { run } = setup({ RestartCount: 1 }, { RestartCount: 2 });

    await expect(run()).rejects.toThrow('restarting repeatedly after start (restart count 2)');
  });

  test('ignores restarts at or below the baseline of a reused container', async () => {
    const { inspect, sleep, run } = setup({ RestartCount: 4, State: { Running: true } });

    await expect(run({ baselineRestartCount: 4 })).resolves.toBeUndefined();

    expect(inspect).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls).toEqual([[2000]]);
  });

  describe('when the inspection is required', () => {
    test('retries a failed inspect and passes once it answers', async () => {
      const { inspect, sleep, run } = setup(new Error('busy'), {
        State: { Running: true },
      });

      await expect(run({ requireInspection: true })).resolves.toBeUndefined();

      expect(inspect).toHaveBeenCalledTimes(2);
      expect(sleep.mock.calls).toEqual([[2000], [1000]]);
    });

    test('fails after the last retry', async () => {
      const { inspect, run } = setup(new Error('a'), new Error('b'), new Error('down'));

      const failure = await run({ requireInspection: true }).catch((error) => error);

      expect(failure).toBeInstanceOf(PostStartLivenessFailedError);
      expect(failure.message).toBe('Unable to verify post-start liveness for container web (down)');
      expect(inspect).toHaveBeenCalledTimes(3);
    });

    test('requires Docker to report running even when the grace is disabled', async () => {
      const { inspect, sleep } = setup(undefined, {}, { State: {} });

      await expect(
        verifyReplacementStillRunning({
          container: { inspect },
          containerName: 'web',
          logger: { info: vi.fn(), warn: vi.fn() },
          graceMs: 0,
          sleep,
        }),
      ).rejects.toThrow('Docker did not report whether the container is running');
      expect(inspect).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[1000], [1000]]);
    });

    test('also requires the second inspect', async () => {
      const { run } = setup(restarting, new Error('a'), new Error('b'), new Error('down'));

      await expect(run({ requireInspection: true })).rejects.toThrow(
        'Unable to verify post-start liveness for container web (down)',
      );
    });
  });
});

describe('verifyContainerStillRunning final exit and deadline', () => {
  const restarting = { RestartCount: 1, State: { Running: true, Restarting: true } };
  const logger = { info: vi.fn(), warn: vi.fn() };

  afterEach(() => {
    vi.useRealTimers();
  });

  const check = (inspect, extra: Record<string, unknown> = {}) => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const run = verifyContainerStillRunning({
      container: { inspect },
      containerName: 'web',
      graceMs: 2000,
      logger,
      sleep,
      ...extra,
    });
    return { run, sleep };
  };

  test('fails at once on an exit Docker will not restart, whatever the restart count', async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({
        RestartCount: 1,
        State: { Running: false, Restarting: false, ExitCode: 7 },
      })
      .mockRejectedValue(new Error('socket hang up'));

    const { run } = check(inspect);

    await expect(run).rejects.toThrow('exited within 2000ms of start (status: exited)');
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  test('cuts both waits short at the deadline', async () => {
    vi.useFakeTimers({ now: 0 });
    const inspect = vi.fn().mockResolvedValue({ RestartCount: 1, State: { Running: true } });

    const { run, sleep } = check(inspect, { deadlineAt: 1500 });

    await expect(run).resolves.toBeUndefined();
    expect(sleep.mock.calls).toEqual([[1500], [1500]]);
  });

  test('stops retrying a required inspect once the deadline has passed', async () => {
    vi.useFakeTimers({ now: 5000 });
    const inspect = vi.fn().mockRejectedValue(new Error('down'));

    const { run } = check(inspect, { requireInspection: true, deadlineAt: 5000 });

    await expect(run).rejects.toThrow('Unable to verify post-start liveness');
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  test('fails a required check that has no time left to watch a restart', async () => {
    vi.useFakeTimers({ now: 5000 });
    const inspect = vi.fn().mockResolvedValue(restarting);

    const { run } = check(inspect, { requireInspection: true, deadlineAt: 4000 });

    await expect(run).rejects.toThrow(
      'Container web restarted after start and there is no time left to watch it',
    );
  });
});

describe('verifyContainerStillRunning with an inspect that never answers', () => {
  const STALLED = 'Inspect of container web did not answer within 30000ms';
  const running = { State: { Running: true } };
  const stalled = () => new Promise<never>(() => {});
  const check = (inspect: () => Promise<unknown>, extra: Record<string, unknown> = {}) => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const run = verifyContainerStillRunning({
      container: { inspect: inspect as never },
      containerName: 'web',
      graceMs: 2000,
      logger,
      sleep: async () => {},
      ...extra,
    });
    return { run, logger };
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('asks again and passes a container that is up', async () => {
    const inspect = vi.fn(async (): Promise<unknown> => running).mockImplementationOnce(stalled);
    const { run, logger } = check(inspect);

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(run).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('asks again and still fails a container that exited', async () => {
    const inspect = vi
      .fn(async (): Promise<unknown> => ({ State: { Running: false, ExitCode: 1 } }))
      .mockImplementationOnce(stalled);
    const { run } = check(inspect);
    const refused = expect(run).rejects.toThrow('exited within 2000ms of start');

    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
  });

  test('only warns after three tries, like any failed inspect', async () => {
    const inspect = vi.fn(stalled);
    const { run, logger } = check(inspect);

    await vi.advanceTimersByTimeAsync(90_000);

    await expect(run).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      `Unable to verify post-start liveness for container web (${STALLED})`,
    );
  });

  test('fails a required check after three tries', async () => {
    const inspect = vi.fn(stalled);
    const { run } = check(inspect, { requireInspection: true });
    const refused = expect(run).rejects.toThrow(
      `Unable to verify post-start liveness for container web (${STALLED})`,
    );

    await vi.advanceTimersByTimeAsync(90_000);

    await refused;
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  test('gives a retry only the time left before the deadline', async () => {
    const inspect = vi.fn(stalled);
    const { run } = check(inspect, { requireInspection: true, deadlineAt: 40_000 });
    const refused = expect(run).rejects.toThrow('did not answer within 10000ms');

    await vi.advanceTimersByTimeAsync(40_000);

    await refused;
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  test('does not ask again once the deadline has passed', async () => {
    const inspect = vi.fn(stalled);
    const { run } = check(inspect, { requireInspection: true, deadlineAt: 10_000 });
    const refused = expect(run).rejects.toThrow('Unable to verify post-start liveness');

    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
    expect(inspect).toHaveBeenCalledTimes(1);
  });
});

describe('verifyContainerStillRunning on a container that is gone', () => {
  const gone = Object.assign(new Error('(HTTP code 404) no such container'), { statusCode: 404 });
  const run = (inspect: () => Promise<unknown>, requireInspection = false) =>
    verifyContainerStillRunning({
      container: { inspect } as never,
      containerName: 'web',
      graceMs: 2000,
      logger: { info: vi.fn(), warn: vi.fn() },
      sleep: vi.fn().mockResolvedValue(undefined),
      requireInspection,
    });

  test('fails when the first look finds no such container', async () => {
    await expect(run(vi.fn().mockRejectedValue(gone))).rejects.toThrow(
      new PostStartLivenessFailedError(
        'Container web was removed within 2000ms of start (an AutoRemove container that exits is removed too)',
      ),
    );
  });

  test('fails when it is removed while a restart is being watched', async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ State: { Running: true }, RestartCount: 1 })
      .mockRejectedValueOnce(gone);

    await expect(run(inspect)).rejects.toThrow(PostStartLivenessFailedError);
  });

  test('stays a check that could not be made for a caller that requires one', async () => {
    const inspect = vi.fn().mockRejectedValue(gone);

    await expect(run(inspect, true)).rejects.toThrow(PostStartUninspectableError);
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  test('still tolerates any other inspect error', async () => {
    const inspect = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 500 }));

    await expect(run(inspect)).resolves.toBeUndefined();
  });
});
