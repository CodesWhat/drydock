import { flushPromises } from '@vue/test-utils';

const api = vi.fn();
vi.mock('@/services/container', () => ({
  scanAllContainersApi: async (...args: unknown[]) => {
    const response = await api(...args);
    return response == null ? response : { ...response, requestId: args[1] };
  },
}));

const options = { scannerReady: true, runtimeLoading: false };
let progress: ReturnType<typeof import('@/composables/useScanProgress').useScanProgress>;
let stream: ReturnType<typeof import('@/stores/eventStream').useEventStreamStore>;
let Unavailable: typeof import('@/composables/useScanProgress').ScanProgressUnavailableError;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  const { createPinia, setActivePinia } = await import('pinia');
  setActivePinia(createPinia());
  stream = (await import('@/stores/eventStream')).useEventStreamStore();
  stream.status = 'open';
  const mod = await import('@/composables/useScanProgress');
  Unavailable = mod.ScanProgressUnavailableError;
  progress = mod.useScanProgress();
});

afterEach(async () => {
  vi.useRealTimers();
  progress.cancelScan();
  await flushPromises();
  stream.$dispose();
});

function payload(overrides: Record<string, unknown> = {}) {
  return {
    containerId: 'a',
    cycleId: 'accepted',
    status: 'passed',
    requestId: api.mock.calls[0]?.[1],
    completedCount: 1,
    scheduledCount: 3,
    ...overrides,
  };
}

async function startAccepted(scheduledCount = 3) {
  api.mockResolvedValue({ cycleId: 'accepted', scheduledCount });
  const run = progress.scanAllContainers(options);
  await flushPromises();
  return { run };
}

it('zero-pads every byte of the request id', async () => {
  const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: Uint8Array) => {
    array.fill(1);
    return array;
  }) as typeof crypto.getRandomValues);
  try {
    api.mockResolvedValue({ cycleId: 'accepted', scheduledCount: 0 });
    await progress.scanAllContainers(options);
    expect(api.mock.calls[0][1]).toBe('01'.repeat(16));
  } finally {
    random.mockRestore();
  }
});

it('ignores completions that arrive after the scan already failed', async () => {
  const { run } = await startAccepted();
  stream.publish('resync-required');
  stream.publish('scan-completed', payload());
  await expect(run).rejects.toBeInstanceOf(Unavailable);
  expect(progress.scanProgress.value).toEqual({ done: 0, total: 3 });
});

it('ignores completions that arrive after cancellation', async () => {
  const { run } = await startAccepted();
  expect(() => stream.publish('scan-completed', null)).not.toThrow();
  progress.cancelScan();
  stream.publish('scan-completed', payload());
  await run;
  expect(progress.scanProgress.value).toEqual({ done: 0, total: 3 });
});

it.each([
  ['missing cycle id', { cycleId: undefined }],
  ['numeric cycle id', { cycleId: 7 }],
  ['blank cycle id', { cycleId: '   ' }],
  ['different cycle id', { cycleId: 'other' }],
  ['fractional done', { completedCount: 1.5 }],
  ['negative done', { completedCount: -1 }],
  ['done above total', { completedCount: 4 }],
  ['different total', { scheduledCount: 4 }],
  ['fractional total', { scheduledCount: 2.5 }],
])('fails the scan on a completion with a %s', async (_name, overrides) => {
  const { run } = await startAccepted();
  stream.publish('scan-completed', payload(overrides));
  await expect(run).rejects.toBeInstanceOf(Unavailable);
});

it('accepts a completion that reports zero done', async () => {
  const { run } = await startAccepted();
  stream.publish('scan-completed', payload({ completedCount: 0 }));
  await flushPromises();
  expect(progress.scanning.value).toBe(true);
  expect(progress.scanProgress.value).toEqual({ done: 0, total: 3 });
  progress.cancelScan();
  await run;
});

it('accepts an empty scan whose completion arrives before the POST response', async () => {
  const response = Promise.withResolvers<{ cycleId: string; scheduledCount: number }>();
  api.mockReturnValue(response.promise);
  const run = progress.scanAllContainers(options);
  await flushPromises();
  stream.publish('scan-completed', payload({ completedCount: 0, scheduledCount: 0 }));
  await flushPromises();
  response.resolve({ cycleId: 'accepted', scheduledCount: 0 });
  await run;
  expect(progress.scanProgress.value).toEqual({ done: 0, total: 0 });
});

it.each(['closed', 'connecting', 'error'] as const)(
  'fails the scan when the stream status changes to %s',
  async (status) => {
    const { run } = await startAccepted();
    stream.status = status;
    await expect(run).rejects.toBeInstanceOf(Unavailable);
  },
);

it('rejects a POST response with a numeric or blank cycle id', async () => {
  api.mockResolvedValue({ cycleId: 7, scheduledCount: 1 });
  await expect(progress.scanAllContainers(options)).rejects.toBeInstanceOf(Unavailable);
  api.mockResolvedValue({ cycleId: '  ', scheduledCount: 1 });
  await expect(progress.scanAllContainers(options)).rejects.toBeInstanceOf(Unavailable);
});

it('releases every subscription, timer and abort listener when the scan ends', async () => {
  vi.useFakeTimers();
  const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
  const originalSubscribe = stream.subscribe.bind(stream);
  vi.spyOn(stream, 'subscribe').mockImplementation((event, subscriber) => {
    const unsubscribe = vi.fn(originalSubscribe(event, subscriber));
    unsubscribes.push(unsubscribe);
    return unsubscribe as unknown as () => void;
  });
  const removed: unknown[][] = [];
  api.mockImplementation(async (signal: AbortSignal) => {
    const remove = signal.removeEventListener.bind(signal);
    signal.removeEventListener = ((...args: unknown[]) => {
      removed.push(args);
      return (remove as (...a: unknown[]) => void)(...args);
    }) as typeof signal.removeEventListener;
    return { cycleId: 'accepted', scheduledCount: 0 };
  });
  const abortListenerOptions: unknown[] = [];
  let owner: object = AbortSignal.prototype;
  while (!Object.hasOwn(owner, 'addEventListener')) owner = Object.getPrototypeOf(owner);
  const originalAdd = (owner as EventTarget).addEventListener;
  const addSpy = vi.spyOn(owner as EventTarget, 'addEventListener').mockImplementation(function (
    this: EventTarget,
    ...args: [string, never, never]
  ) {
    if (this instanceof AbortSignal && args[0] === 'abort') abortListenerOptions.push(args[2]);
    return originalAdd.apply(this, args);
  });

  try {
    const run = progress.scanAllContainers(options);
    await vi.advanceTimersByTimeAsync(0);
    await run;
    expect(unsubscribes).toHaveLength(2);
    for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toEqual([['abort', expect.any(Function)]]);
    expect(abortListenerOptions).toEqual([{ once: true }]);
  } finally {
    addSpy.mockRestore();
    vi.useRealTimers();
  }
});

it.each([
  ['blank cycle id', { cycleId: '   ' }],
  ['numeric cycle id', { cycleId: 7 }],
  ['missing cycle id', { cycleId: undefined }],
  ['done above total', { completedCount: 5 }],
])('fails immediately on a %s received before the POST response', async (_name, overrides) => {
  api.mockReturnValue(new Promise(() => {}));
  const run = progress.scanAllContainers(options);
  await flushPromises();
  stream.publish('scan-completed', payload(overrides));
  await expect(run).rejects.toBeInstanceOf(Unavailable);
});

it('explains why progress is unavailable', async () => {
  api.mockResolvedValue({ cycleId: '  ', scheduledCount: 1 });
  const error = await progress.scanAllContainers(options).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Unavailable);
  expect((error as Error).message.length).toBeGreaterThan(0);
  expect((error as Error).message).not.toContain('securityView.');
});
