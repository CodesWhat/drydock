import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createTrivyDatabaseWarmup, type TrivyDatabaseWarmupOptions } from './trivy-warmup.js';

type Configuration = ReturnType<TrivyDatabaseWarmupOptions['getConfiguration']>;

const enabled: Configuration = { enabled: true, scanner: 'trivy', trivy: {} };

function build(overrides: Partial<TrivyDatabaseWarmupOptions> = {}) {
  const run = vi.fn().mockResolvedValue(undefined);
  const warmup = createTrivyDatabaseWarmup({
    getConfiguration: () => enabled,
    run,
    timeoutMs: 30_000,
    ...overrides,
  });
  return { run, warmup };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('failure cooldown', () => {
  test('retries immediately after a failure when no cooldown is configured', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { warmup } = build({ run });
    await expect(warmup()).resolves.toBe('failed');
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a configured cooldown does not delay the first attempt', async () => {
    const { warmup, run } = build({ failureCooldownMs: 60_000 });
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('a zero cooldown never blocks a retry', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { warmup } = build({ run, failureCooldownMs: 0 });
    await expect(warmup()).resolves.toBe('failed');
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('answers failed without running while inside the cooldown, and retries exactly at its end', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { warmup } = build({ run, failureCooldownMs: 1_000 });
    await expect(warmup()).resolves.toBe('failed');
    expect(run).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(999);
    await expect(warmup()).resolves.toBe('failed');
    expect(run).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a success clears the failure and stays ready', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { warmup } = build({ run, failureCooldownMs: 1_000 });
    await warmup();
    vi.advanceTimersByTime(1_000);
    await expect(warmup()).resolves.toBe('ready');
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('configuration gate', () => {
  test.each(['trivy', 'both'])('runs for scanner %s', async (scanner) => {
    const { warmup, run } = build({
      getConfiguration: () => ({ enabled: true, scanner, trivy: {} }),
    });
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(1);
  });

  test.each(['grype', '', 'trivyx', 'Trivy'])('skips for scanner %j', async (scanner) => {
    const { warmup, run } = build({
      getConfiguration: () => ({ enabled: true, scanner, trivy: {} }),
    });
    await expect(warmup()).resolves.toBe('skipped');
    expect(run).not.toHaveBeenCalled();
  });

  test('skips when disabled or when a trivy server is configured', async () => {
    const disabled = build({
      getConfiguration: () => ({ enabled: false, scanner: 'trivy', trivy: {} }),
    });
    await expect(disabled.warmup()).resolves.toBe('skipped');
    const server = build({
      getConfiguration: () => ({
        enabled: true,
        scanner: 'both',
        trivy: { server: 'http://t:4954' },
      }),
    });
    await expect(server.warmup()).resolves.toBe('skipped');
    expect(disabled.run).not.toHaveBeenCalled();
    expect(server.run).not.toHaveBeenCalled();
  });

  test('an empty server string does not count as a server', async () => {
    const { warmup, run } = build({
      getConfiguration: () => ({ enabled: true, scanner: 'trivy', trivy: { server: '' } }),
    });
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('a skip is not remembered as ready', async () => {
    let configuration: Configuration = { enabled: false, scanner: 'trivy', trivy: {} };
    const { warmup, run } = build({ getConfiguration: () => configuration });
    await expect(warmup()).resolves.toBe('skipped');
    configuration = enabled;
    await expect(warmup()).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('command construction', () => {
  test('defaults to trivy and downloads the database only', async () => {
    const { warmup, run } = build({ timeoutMs: 30_000 });
    await warmup();
    expect(run).toHaveBeenCalledWith({
      command: 'trivy',
      args: ['image', '--download-db-only', '--timeout', '30s'],
      timeoutMs: 30_000,
    });
  });

  test('uses a configured command, trimmed', async () => {
    const { warmup, run } = build({
      getConfiguration: () => ({
        enabled: true,
        scanner: 'trivy',
        trivy: { command: '  /opt/bin/trivy  ' },
      }),
    });
    await warmup();
    expect(run.mock.calls[0][0].command).toBe('/opt/bin/trivy');
  });

  test('a blank command falls back to trivy', async () => {
    const { warmup, run } = build({
      getConfiguration: () => ({ enabled: true, scanner: 'trivy', trivy: { command: '   ' } }),
    });
    await warmup();
    expect(run.mock.calls[0][0].command).toBe('trivy');
  });

  test.each([
    [1, '1s'],
    [1_000, '1s'],
    [1_001, '2s'],
    [0, '1s'],
    [-5_000, '1s'],
  ])('timeout %dms becomes %s', async (timeoutMs, expected) => {
    const { warmup, run } = build({ timeoutMs });
    await warmup();
    expect(run.mock.calls[0][0].args).toEqual([
      'image',
      '--download-db-only',
      '--timeout',
      expected,
    ]);
    expect(run.mock.calls[0][0].timeoutMs).toBe(timeoutMs);
  });

  test('runs through the execute wrapper when one is supplied', async () => {
    const execute = vi.fn(async (operation: () => Promise<void>) => operation());
    const { warmup, run } = build({ execute });
    await expect(warmup()).resolves.toBe('ready');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('failure handling', () => {
  test('reports the failure to onFailure and survives an observer that throws', async () => {
    const error = new Error('offline');
    const onFailure = vi.fn(() => {
      throw new Error('observer broke');
    });
    const { warmup } = build({ run: vi.fn().mockRejectedValue(error), onFailure });
    await expect(warmup()).resolves.toBe('failed');
    expect(onFailure).toHaveBeenCalledWith(error);
  });

  test('a configuration read failure is a failed warm-up', async () => {
    const onFailure = vi.fn();
    const { warmup, run } = build({
      getConfiguration: () => {
        throw new Error('bad config');
      },
      onFailure,
    });
    await expect(warmup()).resolves.toBe('failed');
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  test('shares one in-flight attempt between concurrent callers', async () => {
    let release!: () => void;
    const run = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { warmup } = build({ run });
    const first = warmup();
    const second = warmup();
    expect(second).toBe(first);
    release();
    await expect(first).resolves.toBe('ready');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
