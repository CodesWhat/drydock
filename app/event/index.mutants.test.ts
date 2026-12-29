/**
 * Mutation-testing pins for the event dispatcher: the logger it creates, the deterministic
 * handler order, the timeout warning text and timer cleanup, the update-applied name helper,
 * the legacy lifecycle emit arguments and the batch-completed emitter.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as event from './index.js';

const { warnMock, childCalls } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  childCalls: [] as unknown[],
}));
vi.mock('../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      childCalls.push(bindings);
      return { info: vi.fn(), warn: warnMock, error: vi.fn(), debug: vi.fn() };
    },
  },
}));

const childCallsAtImport = [...childCalls];

beforeEach(() => {
  event.clearAllListenersForTests();
  warnMock.mockClear();
  event.setHandlerTimeoutMsForTests(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('logger', () => {
  test('creates a child logger bound to the event component', () => {
    expect(childCallsAtImport).toContainEqual({ component: 'event' });
  });
});

describe('ordered handler sequencing', () => {
  test('handlers with the same order run by id even when registered in reverse id order', async () => {
    const calls: string[] = [];
    for (const id of ['c', 'a', 'b']) {
      event.registerContainerReport(
        async () => {
          calls.push(id);
        },
        { id, order: 10 },
      );
    }

    await event.emitContainerReport({} as never);

    expect(calls).toStrictEqual(['a', 'b', 'c']);
  });

  test('a lower order beats a higher one regardless of id', async () => {
    const calls: string[] = [];
    event.registerContainerReport(
      async () => {
        calls.push('a-late');
      },
      { id: 'a', order: 20 },
    );
    event.registerContainerReport(
      async () => {
        calls.push('z-early');
      },
      { id: 'z', order: 10 },
    );

    await event.emitContainerReport({} as never);

    expect(calls).toStrictEqual(['z-early', 'a-late']);
  });

  test('handlers sharing an order and id run in registration sequence among differing ids', async () => {
    const calls: string[] = [];
    const register = (label: string, id: string) =>
      event.registerContainerReport(
        async () => {
          calls.push(label);
        },
        { id, order: 10 },
      );
    register('b-1', 'b');
    register('a-1', 'a');
    register('b-2', 'b');
    register('a-2', 'a');
    register('b-3', 'b');
    register('anonymous-1', '');
    register('anonymous-2', '');

    await event.emitContainerReport({} as never);

    expect(calls).toStrictEqual(['anonymous-1', 'anonymous-2', 'a-1', 'a-2', 'b-1', 'b-2', 'b-3']);
  });
});

describe('handler timeout', () => {
  test('warns with the full timeout message and moves on to the next handler', async () => {
    vi.useFakeTimers();
    event.setHandlerTimeoutMsForTests(50);
    const next = vi.fn();
    event.registerContainerReport(() => new Promise<void>(() => {}), { id: 'slow', order: 5 });
    event.registerContainerReport(next, { id: 'next', order: 6 });

    const emitted = event.emitContainerReport({} as never);
    await vi.advanceTimersByTimeAsync(50);
    await emitted;

    expect(next).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      'Event handler timed out after 50ms (id=slow order=5); skipping to next handler. ' +
        'A hung notification provider should not stall the update lifecycle. ' +
        'Set DD_EVENT_HANDLER_TIMEOUT_MS to override the default.',
    );
  });

  test('names an unnamed handler as anonymous in the warning', async () => {
    vi.useFakeTimers();
    event.setHandlerTimeoutMsForTests(10);
    event.registerContainerReport(() => new Promise<void>(() => {}));

    const emitted = event.emitContainerReport({} as never);
    await vi.advanceTimersByTimeAsync(10);
    await emitted;

    expect(warnMock.mock.calls[0][0]).toContain('(id=<anonymous> order=100)');
  });

  test('clears the timeout timer once a handler finishes in time', async () => {
    vi.useFakeTimers();
    event.registerContainerReport(async () => {});

    await event.emitContainerReport({} as never);

    expect(vi.getTimerCount()).toBe(0);
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('clears the timeout timer when a handler rejects', async () => {
    vi.useFakeTimers();
    event.registerContainerReport(async () => {
      throw new Error('boom');
    });

    await expect(event.emitContainerReport({} as never)).rejects.toThrow('boom');

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('getContainerUpdateAppliedEventContainerName', () => {
  test.each([
    ['a plain string', 'web', 'web'],
    ['an object payload', { containerName: 'web' }, 'web'],
    ['an empty string', '', undefined],
    ['null', null, undefined],
    ['undefined', undefined, undefined],
    ['a number', 42, undefined],
    ['an empty containerName', { containerName: '' }, undefined],
    ['a numeric containerName', { containerName: 42 }, undefined],
    ['a missing containerName', {}, undefined],
    [
      'a function that carries a containerName',
      Object.assign(() => {}, { containerName: 'web' }),
      undefined,
    ],
  ])('%s', (_label, payload, expected) => {
    expect(
      event.getContainerUpdateAppliedEventContainerName(
        payload as unknown as event.ContainerUpdateAppliedEvent,
      ),
    ).toBe(expected);
  });
});

describe('legacy lifecycle emit arguments', () => {
  const payload = { id: 'abc', name: 'web' } as unknown as event.ContainerLifecycleEventPayload;
  const context = { source: 'test' } as unknown as event.ContainerLifecycleEventContext;

  test.each([
    ['added', event.registerContainerAdded, event.emitContainerAdded],
    ['updated', event.registerContainerUpdated, event.emitContainerUpdated],
    ['removed', event.registerContainerRemoved, event.emitContainerRemoved],
  ])(
    'container %s passes exactly the payload when there is no context',
    (_label, register, emit) => {
      const handler = vi.fn();
      register(handler);

      emit(payload);

      expect(handler.mock.calls).toStrictEqual([[payload]]);
    },
  );

  test.each([
    ['added', event.registerContainerAdded, event.emitContainerAdded],
    ['updated', event.registerContainerUpdated, event.emitContainerUpdated],
    ['removed', event.registerContainerRemoved, event.emitContainerRemoved],
  ])('container %s passes the context as the second argument', (_label, register, emit) => {
    const handler = vi.fn();
    register(handler);

    emit(payload, context);

    expect(handler.mock.calls).toStrictEqual([[payload, context]]);
  });
});

describe('batch update completed', () => {
  test('delivers the payload to registered handlers in order and honours unsubscribe', async () => {
    const calls: string[] = [];
    const batch = {
      batchId: 'b1',
      total: 1,
      succeeded: 1,
      failed: 0,
      durationMs: 5,
      items: [],
      timestamp: '2026-01-01T00:00:00.000Z',
    } as event.BatchUpdateCompletedEventPayload;
    const late = vi.fn(async () => {
      calls.push('late');
    });
    event.registerBatchUpdateCompleted(late, { id: 'late', order: 20 });
    const early = vi.fn(async () => {
      calls.push('early');
    });
    const unsubscribe = event.registerBatchUpdateCompleted(early, { id: 'early', order: 10 });

    await event.emitBatchUpdateCompleted(batch);

    expect(calls).toStrictEqual(['early', 'late']);
    expect(early).toHaveBeenCalledWith(batch);
    expect(late).toHaveBeenCalledWith(batch);

    unsubscribe();
    await event.emitBatchUpdateCompleted(batch);
    expect(early).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(2);
  });
});
