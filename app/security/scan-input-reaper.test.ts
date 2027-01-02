const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockResolveProviderExecution = vi.hoisted(() => vi.fn());
const mockReapStaleInputs = vi.hoisted(() => vi.fn());
const mockStaleInputAgeMs = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());

vi.mock('../configuration/index.js', () => ({
  getSecurityConfiguration: (...args: unknown[]) => mockGetSecurityConfiguration(...args),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: (...args: unknown[]) => mockLogInfo(...args),
      warn: (...args: unknown[]) => mockLogWarn(...args),
    }),
  },
}));

vi.mock('./backend-resolution.js', () => ({
  resolveProviderExecution: (...args: unknown[]) => mockResolveProviderExecution(...args),
}));

vi.mock('./scanner-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scanner-runtime.js')>()),
  getDefaultScannerRuntime: () => ({
    reapStaleInputs: mockReapStaleInputs,
    staleInputAgeMs: mockStaleInputAgeMs,
  }),
}));

import { cancelStaleScanInputFollowUp, reapStaleScanInputs } from './scan-input-reaper.js';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const commandScanner = {
  enabled: true,
  scanner: 'trivy',
  sbom: { enabled: false, generator: 'syft' },
};

beforeEach(() => {
  vi.resetAllMocks();
  mockGetSecurityConfiguration.mockReturnValue(commandScanner);
  mockResolveProviderExecution.mockReturnValue('worker');
  mockReapStaleInputs.mockResolvedValue({ containers: 0, volumes: 0 });
  mockStaleInputAgeMs.mockReturnValue(2 * HOUR);
});

describe('reapStaleScanInputs', () => {
  test('asks the scanner runtime to remove leftovers and logs what it removed', async () => {
    mockReapStaleInputs.mockResolvedValue({ containers: 2, volumes: 1 });

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Removed 1 leftover scan-input volume(s) and 2 leftover scanner worker container(s)',
    );
  });

  test('reports equal numbers of removed containers and volumes', async () => {
    mockReapStaleInputs.mockResolvedValue({ containers: 1, volumes: 1 });

    await reapStaleScanInputs();

    expect(mockLogInfo).toHaveBeenCalledWith(
      'Removed 1 leftover scan-input volume(s) and 1 leftover scanner worker container(s)',
    );
  });

  test('says nothing when there was nothing to remove', async () => {
    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
    expect(mockLogInfo).not.toHaveBeenCalled();
  });

  test('cleans up after Cosign when it is the only provider in a worker', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...commandScanner,
      signature: { verify: true },
    });
    mockResolveProviderExecution.mockImplementation((provider) =>
      provider === 'cosign' ? 'worker' : 'command',
    );

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
  });

  test('ignores Cosign when signature verification is off', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...commandScanner,
      signature: { verify: false },
    });
    mockResolveProviderExecution.mockImplementation((provider) =>
      provider === 'cosign' ? 'worker' : 'command',
    );

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
  });

  test('does nothing when the scanner is disabled', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ enabled: false });

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
  });

  test('does nothing when every provider runs as a local command', async () => {
    mockResolveProviderExecution.mockReturnValue('command');

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
  });

  test('skips Docker when only unused scanners and the disabled generator need workers', async () => {
    mockResolveProviderExecution.mockImplementation((provider) =>
      provider === 'trivy' ? 'command' : 'worker',
    );

    await reapStaleScanInputs({ onceMoreWhenAged: true });

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
    expect(mockStaleInputAgeMs).not.toHaveBeenCalled();
  });

  test('runs when only one provider uses a worker', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...commandScanner,
      sbom: { enabled: true, generator: 'syft' },
    });
    mockResolveProviderExecution.mockImplementation((provider: string) =>
      provider === 'syft' ? 'worker' : 'command',
    );

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
  });

  test('logs a Docker failure instead of throwing', async () => {
    mockReapStaleInputs.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));

    await expect(reapStaleScanInputs()).resolves.toBeUndefined();

    expect(mockLogWarn).toHaveBeenCalledWith(
      'Could not clean up leftover scanner workers and volumes (connect ENOENT /var/run/docker.sock)',
    );
  });

  test('logs a configuration failure instead of throwing', async () => {
    mockGetSecurityConfiguration.mockImplementation(() => {
      throw new Error('bad configuration');
    });

    await expect(reapStaleScanInputs()).resolves.toBeUndefined();

    expect(mockLogWarn).toHaveBeenCalledWith(
      'Could not clean up leftover scanner workers and volumes (bad configuration)',
    );
  });
});

describe('the follow-up pass after startup', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cancelStaleScanInputFollowUp();
    vi.useRealTimers();
  });

  test('runs once more, a minute after a worker left before the restart is old enough', async () => {
    await reapStaleScanInputs({ onceMoreWhenAged: true });

    await vi.advanceTimersByTimeAsync(2 * HOUR + MINUTE - 1);
    expect(mockReapStaleInputs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockReapStaleInputs).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(mockReapStaleInputs).toHaveBeenCalledTimes(2);
  });

  test('still runs when Docker could not be reached at startup', async () => {
    mockReapStaleInputs.mockRejectedValueOnce(new Error('daemon not ready'));

    await reapStaleScanInputs({ onceMoreWhenAged: true });
    await vi.advanceTimersByTimeAsync(2 * HOUR + MINUTE);

    expect(mockReapStaleInputs).toHaveBeenCalledTimes(2);
  });

  test('is not scheduled by an ordinary pass', async () => {
    await reapStaleScanInputs();

    expect(vi.getTimerCount()).toBe(0);
  });

  test('is not scheduled when nothing runs in a worker', async () => {
    mockResolveProviderExecution.mockReturnValue('command');

    await reapStaleScanInputs({ onceMoreWhenAged: true });

    expect(vi.getTimerCount()).toBe(0);
  });

  test('is dropped on shutdown', async () => {
    await reapStaleScanInputs({ onceMoreWhenAged: true });

    cancelStaleScanInputFollowUp();
    await vi.advanceTimersByTimeAsync(10 * HOUR);

    expect(mockReapStaleInputs).toHaveBeenCalledTimes(1);
  });

  test('keeps a very long scan timeout from firing at once', async () => {
    // Node runs a timer immediately when its delay does not fit in 32 bits.
    mockStaleInputAgeMs.mockReturnValue(2 ** 40);
    const setTimer = vi.spyOn(globalThis, 'setTimeout');

    await reapStaleScanInputs({ onceMoreWhenAged: true });

    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 2 ** 31 - 1);
    setTimer.mockRestore();
  });
});

test('the follow-up timer does not keep the process alive', async () => {
  const setTimer = vi.spyOn(globalThis, 'setTimeout');

  await reapStaleScanInputs({ onceMoreWhenAged: true });

  expect((setTimer.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);
  cancelStaleScanInputFollowUp();
  setTimer.mockRestore();
});
