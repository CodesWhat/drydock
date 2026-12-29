import { describe, expect, test, vi } from 'vitest';
import { createScanLimiter, normalizeScanConcurrency } from './scan-concurrency.js';

describe('normalizeScanConcurrency', () => {
  test.each([
    [1, 1],
    [4, 4],
    [2.9, 2],
    ['3', 3],
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [undefined, 1],
    ['abc', 1],
  ])('maps %j to %i', (input, expected) => {
    expect(normalizeScanConcurrency(input)).toBe(expected);
  });
});

describe('createScanLimiter', () => {
  const later = () => false;

  /** Takes the only slot until the returned function is called. */
  function holdSlot(runInSlot: ReturnType<typeof createScanLimiter>) {
    let release: () => void = () => undefined;
    const held = runInSlot(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { limit: 1, isUrgent: later },
    );
    return async () => {
      release();
      await held;
    };
  }

  test.each([
    ['a free', false],
    ['a taken', true],
  ])('never runs an operation whose signal is already aborted, with %s slot', async (_, taken) => {
    const runInSlot = createScanLimiter();
    const release = taken ? holdSlot(runInSlot) : undefined;
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    const operation = vi.fn(async () => 'ran');

    await expect(
      runInSlot(operation, { limit: 1, signal: controller.signal, isUrgent: later }),
    ).rejects.toThrow('gone');
    expect(operation).not.toHaveBeenCalled();
    await release?.();
  });

  test('skips an operation aborted as its slot is granted, and frees the slot', async () => {
    const runInSlot = createScanLimiter();
    const release = holdSlot(runInSlot);
    const controller = new AbortController();
    const signal = controller.signal;
    const remove = signal.removeEventListener.bind(signal);
    vi.spyOn(signal, 'removeEventListener').mockImplementation((type, listener) => {
      remove(type, listener);
      controller.abort(new Error('gone'));
    });
    const operation = vi.fn(async () => 'ran');
    const aborted = runInSlot(operation, { limit: 1, signal, isUrgent: later });
    const rejected = expect(aborted).rejects.toThrow('gone');

    await release();
    await rejected;
    expect(operation).not.toHaveBeenCalled();
    await expect(runInSlot(async () => 'next', { limit: 1, isUrgent: later })).resolves.toBe(
      'next',
    );
  });

  test('frees the slot when an operation throws', async () => {
    const runInSlot = createScanLimiter();
    const failing = runInSlot(
      () => {
        throw new Error('sync failure');
      },
      { limit: 1, isUrgent: later },
    );
    const next = runInSlot(async () => 'next', { limit: 1, isUrgent: later });

    await expect(failing).rejects.toThrow('sync failure');
    await expect(next).resolves.toBe('next');
  });
});
