import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetOperationById } = vi.hoisted(() => ({ mockGetOperationById: vi.fn() }));

vi.mock('../store/update-operation.js', () => ({
  getOperationById: mockGetOperationById,
}));

import * as event from '../event/index.js';
import { awaitOperationTerminal } from './operation-terminal-wait.js';

function row(status: string, id = 'op-1') {
  return { id, status, phase: status };
}

function changed(operationId: string, status: string) {
  return event.emitUpdateOperationChanged({
    operationId,
    containerName: 'tdarr',
    status,
    phase: status,
  });
}

describe('awaitOperationTerminal', () => {
  beforeEach(() => {
    event.clearAllListenersForTests();
    mockGetOperationById.mockReset();
    mockGetOperationById.mockReturnValue(row('in-progress'));
  });

  afterEach(() => {
    vi.useRealTimers();
    event.clearAllListenersForTests();
  });

  test('resolves with the operation when a terminal event arrives', async () => {
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000 });

    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');

    await expect(wait).resolves.toEqual({ timedOut: false, operation: row('succeeded') });
  });

  test('settles once when two terminal events are dispatched together', async () => {
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000 });

    mockGetOperationById.mockReturnValue(row('succeeded'));
    await Promise.all([changed('op-1', 'succeeded'), changed('op-1', 'succeeded')]);

    await expect(wait).resolves.toEqual({ timedOut: false, operation: row('succeeded') });
  });

  test.each(['rolled-back', 'failed', 'expired', 'skipped-dependency'])(
    'resolves on a %s event',
    async (status) => {
      const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000 });

      mockGetOperationById.mockReturnValue(row(status));
      await changed('op-1', status);

      await expect(wait).resolves.toEqual({ timedOut: false, operation: row(status) });
    },
  );

  test('resolves immediately when the row is already terminal', async () => {
    mockGetOperationById.mockReturnValue(row('failed'));

    await expect(awaitOperationTerminal('op-1', { timeoutMs: 10_000 })).resolves.toEqual({
      timedOut: false,
      operation: row('failed'),
    });
  });

  test('ignores events for other operation ids', async () => {
    vi.useFakeTimers();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 1000 });

    mockGetOperationById.mockReturnValue(row('succeeded', 'op-2'));
    await changed('op-2', 'succeeded');
    mockGetOperationById.mockClear();

    await vi.advanceTimersByTimeAsync(1000);
    await expect(wait).resolves.toEqual({ timedOut: true });
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('ignores non-terminal phases for the same operation', async () => {
    vi.useFakeTimers();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 1000 });
    mockGetOperationById.mockClear();

    await changed('op-1', 'queued');
    await changed('op-1', 'in-progress');
    expect(mockGetOperationById).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await expect(wait).resolves.toEqual({ timedOut: true });
  });

  test('keeps waiting when an event says terminal but the row has not caught up', async () => {
    vi.useFakeTimers();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 1000 });

    await changed('op-1', 'succeeded');

    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    await expect(wait).resolves.toEqual({ timedOut: false, operation: row('succeeded') });
  });

  test('keeps waiting when the row is missing', async () => {
    vi.useFakeTimers();
    mockGetOperationById.mockReturnValue(undefined);
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 1000 });

    await vi.advanceTimersByTimeAsync(1000);
    await expect(wait).resolves.toEqual({ timedOut: true });
  });

  test('resolves timedOut without rejecting when the deadline passes', async () => {
    vi.useFakeTimers();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 5000 });
    const settled = vi.fn();
    void wait.then(settled);

    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(wait).resolves.toEqual({ timedOut: true });
  });

  test('clamps a huge timeout to the maximum timer delay instead of firing immediately', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const wait = awaitOperationTerminal('op-1', { timeoutMs: Number.MAX_SAFE_INTEGER });

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);

    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    await expect(wait).resolves.toMatchObject({ timedOut: false });
    setTimeoutSpy.mockRestore();
  });

  test('resolves timedOut when the signal aborts, and detaches the abort listener', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000, signal: controller.signal });

    controller.abort();

    await expect(wait).resolves.toEqual({ timedOut: true });
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('resolves timedOut at once for an already-aborted signal without reading the store', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      awaitOperationTerminal('op-1', { timeoutMs: 10_000, signal: controller.signal }),
    ).resolves.toEqual({ timedOut: true });
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('unsubscribes after resolving on an event', async () => {
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000 });
    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    await wait;

    mockGetOperationById.mockClear();
    await changed('op-1', 'succeeded');
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('unsubscribes after resolving immediately', async () => {
    mockGetOperationById.mockReturnValue(row('succeeded'));
    await awaitOperationTerminal('op-1', { timeoutMs: 10_000 });

    mockGetOperationById.mockClear();
    await changed('op-1', 'succeeded');
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('unsubscribes after a timeout', async () => {
    vi.useFakeTimers();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await wait;

    mockGetOperationById.mockClear();
    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('unsubscribes after an abort', async () => {
    const controller = new AbortController();
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000, signal: controller.signal });
    controller.abort();
    await wait;

    mockGetOperationById.mockClear();
    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('a second terminal event after settling does not resolve twice or re-read the row', async () => {
    const wait = awaitOperationTerminal('op-1', { timeoutMs: 10_000 });
    mockGetOperationById.mockReturnValue(row('succeeded'));
    await changed('op-1', 'succeeded');
    await wait;
    mockGetOperationById.mockClear();

    await changed('op-1', 'failed');
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });
});
