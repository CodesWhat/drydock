import { describe, expect, test, vi } from 'vitest';
import { createGrypeDatabaseWarmup } from './grype-warmup.js';

function createClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('createGrypeDatabaseWarmup', () => {
  test('shares one in-flight update between concurrent callers', async () => {
    let finish!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const warmup = createGrypeDatabaseWarmup({ run, freshnessMs: 1000, failureCooldownMs: 1000 });

    const callers = [warmup(), warmup(), warmup(), warmup()];
    finish();

    await expect(Promise.all(callers)).resolves.toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('does not update again while the last success is fresh', async () => {
    const clock = createClock();
    const run = vi.fn(async () => undefined);
    const warmup = createGrypeDatabaseWarmup({
      run,
      freshnessMs: 1000,
      failureCooldownMs: 1000,
      now: clock.now,
    });

    await warmup();
    clock.advance(999);
    await expect(warmup()).resolves.toBe('ready');

    expect(run).toHaveBeenCalledTimes(1);
  });

  test('updates again once the last success is stale', async () => {
    const clock = createClock();
    const run = vi.fn(async () => undefined);
    const warmup = createGrypeDatabaseWarmup({
      run,
      freshnessMs: 1000,
      failureCooldownMs: 1000,
      now: clock.now,
    });

    await warmup();
    clock.advance(1000);
    await warmup();

    expect(run).toHaveBeenCalledTimes(2);
  });

  test('resolves failed, reports it and does not reject', async () => {
    const failure = new Error('registry unavailable');
    const onFailure = vi.fn();
    const warmup = createGrypeDatabaseWarmup({
      run: vi.fn(async () => {
        throw failure;
      }),
      freshnessMs: 1000,
      failureCooldownMs: 1000,
      onFailure,
    });

    await expect(warmup()).resolves.toBe('failed');
    expect(onFailure).toHaveBeenCalledWith(failure);
  });

  test('holds off retrying during the failure cooldown, then retries', async () => {
    const clock = createClock();
    const run = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('down'));
    run.mockResolvedValue(undefined);
    const warmup = createGrypeDatabaseWarmup({
      run,
      freshnessMs: 1000,
      failureCooldownMs: 500,
      now: clock.now,
    });

    await expect(warmup()).resolves.toBe('failed');
    clock.advance(499);
    await expect(warmup()).resolves.toBe('failed');
    expect(run).toHaveBeenCalledTimes(1);

    clock.advance(1);
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a failure observer that throws does not break the warm-up', async () => {
    const warmup = createGrypeDatabaseWarmup({
      run: vi.fn(async () => {
        throw new Error('down');
      }),
      freshnessMs: 1000,
      failureCooldownMs: 1000,
      onFailure: () => {
        throw new Error('observer failed');
      },
    });

    await expect(warmup()).resolves.toBe('failed');
  });

  test('uses the wall clock by default', async () => {
    const run = vi.fn(async () => undefined);
    const warmup = createGrypeDatabaseWarmup({
      run,
      freshnessMs: 60_000,
      failureCooldownMs: 60_000,
    });

    await warmup();
    await warmup();

    expect(run).toHaveBeenCalledTimes(1);
  });
});
