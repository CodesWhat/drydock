import log from '../../log/index.js';
import { emptyDiff } from './diff.js';
import { resetConfigFileLayer } from './layer.js';

// Pins the reload queue state machine that Stryker flagged as unverified.

const mockWatchFn = vi.hoisted(() => vi.fn());
let capturedListener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (...args: unknown[]) => mockWatchFn(...args),
  };
});

const { startConfigFileWatch } = await import('./watch.js');

type ReloadResult = { applied: boolean; errors: unknown[]; diff: ReturnType<typeof emptyDiff> };

function deferredReloads() {
  const resolvers: Array<(result: ReloadResult) => void> = [];
  const reload = vi.fn(
    () =>
      new Promise<ReloadResult>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  return { reload, resolvers };
}

const applied = (): ReloadResult => ({ applied: true, errors: [], diff: emptyDiff() });

describe('startConfigFileWatch reload queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    capturedListener = undefined;
    mockWatchFn.mockReset();
    mockWatchFn.mockImplementation(
      (_path: string, listener: (eventType: string, filename: string | Buffer | null) => void) => {
        capturedListener = listener;
        return { close: vi.fn(), unref: vi.fn(), on: vi.fn() };
      },
    );
    resetConfigFileLayer();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetConfigFileLayer();
  });

  const fire = () => capturedListener?.('change', 'drydock.yml');

  test('a single change triggers exactly one reload, with no phantom follow-up', async () => {
    const reload = vi.fn().mockResolvedValue(applied());
    await startConfigFileWatch({ filePath: '/tmp/drydock.yml', reload, debounceMs: 10 });

    fire();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(1000);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('a change that arrives while a reload is in flight runs exactly one follow-up reload', async () => {
    const { reload, resolvers } = deferredReloads();
    await startConfigFileWatch({ filePath: '/tmp/drydock.yml', reload, debounceMs: 10 });

    fire();
    await vi.advanceTimersByTimeAsync(10);
    expect(reload).toHaveBeenCalledTimes(1);

    fire();
    fire();
    resolvers[0](applied());
    await vi.advanceTimersByTimeAsync(10);
    expect(reload).toHaveBeenCalledTimes(2);

    resolvers[1](applied());
    await vi.advanceTimersByTimeAsync(1000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  test('a change signalled after close does not trigger a follow-up reload', async () => {
    const { reload, resolvers } = deferredReloads();
    const handle = await startConfigFileWatch({
      filePath: '/tmp/drydock.yml',
      reload,
      debounceMs: 10,
    });

    fire();
    await vi.advanceTimersByTimeAsync(10);
    expect(reload).toHaveBeenCalledTimes(1);

    handle?.close();
    fire();
    resolvers[0](applied());
    await vi.advanceTimersByTimeAsync(1000);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('an applied reload does not log a refusal warning', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined as never);
    const reload = vi.fn().mockResolvedValue(applied());
    await startConfigFileWatch({ filePath: '/tmp/drydock.yml', reload, debounceMs: 10 });

    fire();
    await vi.advanceTimersByTimeAsync(10);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
