import { CronExpressionParser } from 'cron-parser';
import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockGetContainers = vi.hoisted(() => vi.fn());
const mockGetContainersRaw = vi.hoisted(() => vi.fn());
const mockGetContainerRaw = vi.hoisted(() => vi.fn());
const mockUpdateContainer = vi.hoisted(() => vi.fn());
const mockScanImageWithDedup = vi.hoisted(() => vi.fn());
const mockClearDigestScanCache = vi.hoisted(() => vi.fn());
const mockGetTrivyDatabaseStatus = vi.hoisted(() => vi.fn());
const mockBroadcastScanStarted = vi.hoisted(() => vi.fn());
const mockBroadcastScanCompleted = vi.hoisted(() => vi.fn());
const mockResolveContainerImageFullName = vi.hoisted(() => vi.fn());
const mockResolveContainerRegistryAuth = vi.hoisted(() => vi.fn());
const mockGetState = vi.hoisted(() => vi.fn());
const mockCronSchedule = vi.hoisted(() => vi.fn());
const mockCronValidate = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());
const mockLogDebug = vi.hoisted(() => vi.fn());
const mockEmitSecurityAlert = vi.hoisted(() => vi.fn(async () => {}));
const mockEmitSecurityScanCycleComplete = vi.hoisted(() => vi.fn(async () => {}));
const mockScanFastLaneCandidates = vi.hoisted(() => vi.fn(async () => 0));
const mockResetFastLaneCandidateAttempts = vi.hoisted(() => vi.fn());
const logChildCalls = vi.hoisted(() => [] as unknown[][]);

vi.mock('../configuration/index.js', () => ({
  getSecurityConfiguration: mockGetSecurityConfiguration,
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (...args: unknown[]) => {
      logChildCalls.push(args);
      return {
        info: mockLogInfo,
        warn: mockLogWarn,
        error: mockLogError,
        debug: mockLogDebug,
      };
    },
  },
}));

vi.mock('../log/sanitize.js', () => ({
  sanitizeLogParam: (v: unknown) => v,
}));

vi.mock('node-cron', () => ({
  default: {
    schedule: (...args: unknown[]) => mockCronSchedule(...args),
    validate: (...args: unknown[]) => mockCronValidate(...args),
  },
}));

vi.mock('../registry/index.js', () => ({
  getState: (...args: unknown[]) => mockGetState(...args),
}));

vi.mock('../api/container/shared.js', async (importOriginal) => ({
  resolveCurrentImageScanTarget: (
    await importOriginal<typeof import('../api/container/shared.js')>()
  ).resolveCurrentImageScanTarget,
  getUnpinnedScanSkipReason: (await importOriginal<typeof import('../api/container/shared.js')>())
    .getUnpinnedScanSkipReason,
  resolveContainerImageFullName: (...args: unknown[]) => mockResolveContainerImageFullName(...args),
  resolveContainerRegistryAuth: (...args: unknown[]) => mockResolveContainerRegistryAuth(...args),
}));

vi.mock('../api/sse.js', () => ({
  broadcastScanStarted: (...args: unknown[]) => mockBroadcastScanStarted(...args),
  broadcastScanCompleted: (...args: unknown[]) => mockBroadcastScanCompleted(...args),
}));

vi.mock('../store/container.js', () => ({
  getContainers: (...args: unknown[]) => mockGetContainers(...args),
  getContainersRaw: (...args: unknown[]) => mockGetContainersRaw(...args),
  getContainerRaw: (...args: unknown[]) => mockGetContainerRaw(...args),
  cloneContainer: (container: unknown) => structuredClone(container),
  updateContainer: (...args: unknown[]) => mockUpdateContainer(...args),
}));

vi.mock('./scan.js', () => ({
  scanImageWithDedup: (...args: unknown[]) => mockScanImageWithDedup(...args),
  clearDigestScanCache: (...args: unknown[]) => mockClearDigestScanCache(...args),
}));

vi.mock('./fast-lane-candidates.js', () => ({
  scanFastLaneCandidates: (...args: unknown[]) => mockScanFastLaneCandidates(...args),
  resetFastLaneCandidateAttempts: (...args: unknown[]) =>
    mockResetFastLaneCandidateAttempts(...args),
}));

vi.mock('./runtime.js', () => ({
  getTrivyDatabaseStatus: (...args: unknown[]) => mockGetTrivyDatabaseStatus(...args),
}));

// The reaper is covered by its own spec. Left real, it resolves the scanner to a worker on a
// host without a trivy binary (the CI runner) and logs a Docker error, which tripped the
// "no warning" assertions only there.
vi.mock('./scan-input-reaper.js', () => ({
  reapStaleScanInputs: vi.fn(async () => undefined),
}));

vi.mock('../event/index.js', () => ({
  emitSecurityAlert: (...args: unknown[]) => mockEmitSecurityAlert(...args),
  emitSecurityScanCycleComplete: (...args: unknown[]) => mockEmitSecurityScanCycleComplete(...args),
}));

import {
  _resetForTesting,
  getSchedulerScanIntervalMs,
  init,
  isRunning,
  runScheduledScans,
  shutdown,
} from './scheduler.js';

const DIGEST_A = 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function createEnabledConfiguration() {
  return {
    enabled: true,
    scanner: 'trivy',
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: { server: '', command: 'trivy', timeout: 120000 },
    signature: {
      verify: false,
      cosign: { command: 'cosign', timeout: 60000, key: '', identity: '', issuer: '' },
    },
    sbom: { enabled: false, formats: ['spdx-json'] },
    scan: {
      cron: '0 3 * * *',
      jitter: 60000,
      concurrency: 1,
      batchTimeout: 0,
      notifications: true,
    },
  };
}

function configWithCron(cronExpression: string) {
  const base = createEnabledConfiguration();
  return { ...base, scan: { ...base.scan, cron: cronExpression } };
}

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'nginx',
    watcher: 'local',
    image: {
      id: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      registry: { name: 'hub', url: 'docker.io' },
      name: 'library/nginx',
      tag: { value: '1.25', semver: true },
      digest: { watch: true, value: DIGEST_A },
      architecture: 'amd64',
      os: 'linux',
    },
    security: {},
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
    ...overrides,
  };
}

function createScanResult(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: 'docker.io/library/nginx:1.25',
    scannedAt: '2026-03-04T03:00:00.000Z',
    status: 'passed',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    vulnerabilities: [],
    ...overrides,
  };
}

function useContainers(containers: Array<{ id: string }>) {
  mockGetContainers.mockReturnValue(containers);
  const byId = new Map(containers.map((container) => [container.id, container]));
  mockGetContainerRaw.mockImplementation((id: string) => byId.get(id));
}

function scanOk(overrides: Record<string, unknown> = {}, fromCache = false) {
  mockScanImageWithDedup.mockResolvedValue({
    scanResult: createScanResult(overrides),
    fromCache,
  });
}

function infoMessages(): string[] {
  return mockLogInfo.mock.calls.map((call) => String(call[0]));
}

function fakeIterator(gapsMs: (index: number) => number) {
  let calls = 0;
  let current = Date.UTC(2026, 0, 1);
  const next = vi.fn(() => {
    if (calls > 0) {
      current += gapsMs(calls - 1);
    }
    calls += 1;
    return { toDate: () => new Date(current) };
  });
  return { next };
}

beforeEach(() => {
  vi.resetAllMocks();
  _resetForTesting();
  mockGetContainersRaw.mockImplementation((...args: unknown[]) => mockGetContainers(...args));
  mockGetState.mockReturnValue({ registry: {} });
  mockResolveContainerImageFullName.mockReturnValue('docker.io/library/nginx:1.25');
  mockResolveContainerRegistryAuth.mockResolvedValue(undefined);
  mockGetSecurityConfiguration.mockReturnValue(createEnabledConfiguration());
  mockGetTrivyDatabaseStatus.mockResolvedValue({ updatedAt: '2026-03-04T02:55:00.000Z' });
  mockEmitSecurityAlert.mockResolvedValue(undefined);
  mockEmitSecurityScanCycleComplete.mockResolvedValue(undefined);
  mockScanFastLaneCandidates.mockResolvedValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('module wiring', () => {
  test('logs under the security.scheduler component', () => {
    expect(logChildCalls).toContainEqual([{ component: 'security.scheduler' }]);
  });

  test('is not running before init has scheduled anything', async () => {
    vi.resetModules();
    const freshScheduler = await import('./scheduler.js');
    expect(freshScheduler.isRunning()).toBe(false);
  });

  test('logs the cron expression and jitter once scheduling is enabled', () => {
    mockCronValidate.mockReturnValue(true);
    mockCronSchedule.mockReturnValue({ stop: vi.fn() });

    init();

    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scheduled security scanning enabled (cron: 0 3 * * *, jitter: 60000ms)',
    );
    expect(isRunning()).toBe(true);
  });
});

describe('cron interval derivation: simple hour lists', () => {
  function intervalFor(cronExpression: string): number {
    mockGetSecurityConfiguration.mockReturnValue(configWithCron(cronExpression));
    _resetForTesting();
    return getSchedulerScanIntervalMs();
  }

  test.each([
    ['0 3,15 * * *', 12 * HOUR_MS],
    ['30 3,15 * * *', 12 * HOUR_MS],
    ['0  3,15 * * *', 12 * HOUR_MS],
    ['0 3,15  *  *  *', 12 * HOUR_MS],
    ['0 10,22 * * *', 12 * HOUR_MS],
    ['0 1,5,9 * * *', 4 * HOUR_MS],
    ['0 2,23 * * *', 3 * HOUR_MS],
    ['0 0,12 * * *', 12 * HOUR_MS],
    ['0 22,12,2 * * *', 4 * HOUR_MS],
    ['0 2,23,30 * * *', 3 * HOUR_MS],
    ['0 2,5,14 * * *', 3 * HOUR_MS],
    ['0 3,3,15 * * *', 12 * HOUR_MS],
    ['  0 3,15 * * *  ', 12 * HOUR_MS],
  ])('derives %j without consulting the cron parser', (cronExpression, expectedMs) => {
    const parseSpy = vi.spyOn(CronExpressionParser, 'parse');

    expect(intervalFor(cronExpression)).toBe(expectedMs);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['0 0 3,15 * * *', 12 * HOUR_MS],
    ['0 3,3 * * *', DAY_MS],
    ['0 3,99 * * *', DAY_MS],
    ['0 3 * * *', DAY_MS],
  ])('hands %j to the cron parser', (cronExpression, expectedMs) => {
    const parseSpy = vi.spyOn(CronExpressionParser, 'parse');

    expect(intervalFor(cronExpression)).toBe(expectedMs);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('cron interval derivation: parser sampling', () => {
  function intervalFor(cronExpression: string): number {
    mockGetSecurityConfiguration.mockReturnValue(configWithCron(cronExpression));
    _resetForTesting();
    return getSchedulerScanIntervalMs();
  }

  test('parses in UTC from the current date', () => {
    const parseSpy = vi.spyOn(CronExpressionParser, 'parse');

    expect(intervalFor('*/10 * * * *')).toBe(10 * 60 * 1000);

    expect(parseSpy).toHaveBeenCalledWith('*/10 * * * *', {
      currentDate: expect.any(Date),
      tz: 'UTC',
    });
  });

  test.each([['*/5 * * *'], ['  */5 * * *  '], ['*/5  *  *  *']])(
    'treats %j as fewer than five fields and falls back to a day',
    (cronExpression) => {
      const parseSpy = vi.spyOn(CronExpressionParser, 'parse');

      expect(intervalFor(cronExpression)).toBe(DAY_MS);
      expect(parseSpy).not.toHaveBeenCalled();
    },
  );

  test('trims padding before counting fields of a valid five field expression', () => {
    expect(intervalFor('  */5  *  *  *  *  ')).toBe(5 * 60 * 1000);
  });

  test('samples exactly 64 gaps after the first run and keeps the smallest', () => {
    const iterator = fakeIterator((index) => (index === 64 ? 60_000 : 600_000));
    vi.spyOn(CronExpressionParser, 'parse').mockReturnValue(iterator as never);

    expect(intervalFor('*/10 * * * *')).toBe(600_000);
    expect(iterator.next).toHaveBeenCalledTimes(65);
  });

  test('ignores zero and negative gaps and keeps the smallest positive one', () => {
    const gaps = [600_000, 0, -1000, 300_000, 120_000, 480_000];
    const iterator = fakeIterator((index) => gaps[index] ?? 600_000);
    vi.spyOn(CronExpressionParser, 'parse').mockReturnValue(iterator as never);

    expect(intervalFor('*/10 * * * *')).toBe(120_000);
  });

  test('ignores a zero gap when positive gaps follow it', () => {
    const gaps = [0, 900_000, 420_000];
    const iterator = fakeIterator((index) => gaps[index] ?? 900_000);
    vi.spyOn(CronExpressionParser, 'parse').mockReturnValue(iterator as never);

    expect(intervalFor('*/15 * * * *')).toBe(420_000);
  });

  test('ignores a negative gap when positive gaps follow it', () => {
    const gaps = [-5000, 900_000, 420_000];
    const iterator = fakeIterator((index) => gaps[index] ?? 900_000);
    vi.spyOn(CronExpressionParser, 'parse').mockReturnValue(iterator as never);

    expect(intervalFor('*/15 * * * *')).toBe(420_000);
  });

  test('skips gaps that are not finite numbers', () => {
    let calls = 0;
    const iterator = {
      next: () => {
        calls += 1;
        const date =
          calls === 2 ? new Date(Number.NaN) : new Date(Date.UTC(2026, 0, 1) + calls * 900_000);
        return { toDate: () => date };
      },
    };
    vi.spyOn(CronExpressionParser, 'parse').mockReturnValue(iterator as never);

    expect(intervalFor('*/15 * * * *')).toBe(900_000);
  });
});

describe('preservation window for a stored scan when a scheduled scan errors', () => {
  const NOW = new Date('2026-06-15T12:00:00.000Z');
  const DAY = DAY_MS;

  async function runWithPreviousScan(ageMs: number) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: new Date(NOW.getTime() - ageMs).toISOString(),
    });
    useContainers([createContainer({ security: { scan: previousScan } })]);
    const errorScan = createScanResult({
      status: 'error',
      scannedAt: NOW.toISOString(),
      summary: undefined,
      error: 'trivy exploded',
    });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    return { previousScan, errorScan };
  }

  test('keeps a scan that is six days old', async () => {
    const { previousScan } = await runWithPreviousScan(6 * DAY);

    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    expect(mockUpdateContainer.mock.calls[0][0].security.scan).toEqual({
      ...previousScan,
      lastFailure: { failedAt: NOW.toISOString(), error: 'trivy exploded' },
    });
  });

  test('keeps a scan that is a millisecond short of seven days old', async () => {
    const { previousScan } = await runWithPreviousScan(7 * DAY - 1);

    expect(mockUpdateContainer.mock.calls[0][0].security.scan).toEqual({
      ...previousScan,
      lastFailure: { failedAt: NOW.toISOString(), error: 'trivy exploded' },
    });
  });

  test('overwrites a scan that is exactly seven days old', async () => {
    const { errorScan } = await runWithPreviousScan(7 * DAY);

    expect(mockUpdateContainer.mock.calls[0][0].security.scan).toEqual({
      ...errorScan,
      image: 'docker.io/library/nginx:1.25',
    });
  });

  test('overwrites a scan that is eight days old', async () => {
    const { errorScan } = await runWithPreviousScan(8 * DAY);

    expect(mockUpdateContainer.mock.calls[0][0].security.scan).toEqual({
      ...errorScan,
      image: 'docker.io/library/nginx:1.25',
    });
  });

  test('replaces a stored scan with a successful result instead of keeping it', async () => {
    const previousScan = createScanResult({
      status: 'blocked',
      scannedAt: new Date().toISOString(),
    });
    useContainers([createContainer({ security: { scan: previousScan } })]);
    const freshScan = createScanResult({ status: 'passed', scannedAt: '2026-03-05T03:00:00.000Z' });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: freshScan, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer.mock.calls[0][0].security.scan).toEqual({
      ...freshScan,
      image: 'docker.io/library/nginx:1.25',
    });
  });

  test('stores an error result as is when there is no earlier scan to keep', async () => {
    useContainers([createContainer({ security: {} })]);
    const errorScan = createScanResult({ status: 'error', summary: undefined, error: 'boom' });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    const stored = mockUpdateContainer.mock.calls[0][0].security.scan;
    expect(stored).toEqual({ ...errorScan, image: 'docker.io/library/nginx:1.25' });
    expect(stored).not.toHaveProperty('lastFailure');
  });
});

describe('what gets scanned', () => {
  test('does not scan a container whose running image has no immutable digest', async () => {
    const tagOnly = createContainer({
      image: {
        ...createContainer().image,
        digest: { watch: true, value: 'mutable-tag-value-xyz' },
      },
    });
    useContainers([tagOnly]);
    scanOk();

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });

  test('keys the scan by the pinned running digest', async () => {
    useContainers([createContainer()]);
    scanOk();

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest: DIGEST_A }),
      expect.any(Number),
    );
  });

  test('skips a container whose image carries no digest object', async () => {
    useContainers([createContainer({ image: { ...createContainer().image, digest: undefined } })]);
    scanOk();

    await expect(runScheduledScans()).resolves.toBeUndefined();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(infoMessages()).toContain(
      'No containers with digest values found, skipping scheduled scan',
    );
  });

  test('still scans when the trivy database status is unavailable', async () => {
    mockGetTrivyDatabaseStatus.mockResolvedValue(undefined);
    useContainers([createContainer()]);
    scanOk();

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest: DIGEST_A, trivyDbUpdatedAt: undefined }),
      expect.any(Number),
    );
  });

  test('does not claim a cached scan when the result was scanned fresh', async () => {
    useContainers([createContainer()]);
    scanOk({}, false);

    await runScheduledScans();

    expect(infoMessages().some((message) => message.includes('using cached scan'))).toBe(false);
  });
});

describe('discarded scans and failures are logged with a trimmed digest', () => {
  test('logs the skipped unpinned container with its reason before any scan runs', async () => {
    const tagOnly = createContainer({
      image: {
        ...createContainer().image,
        digest: { watch: true, value: 'mutable-tag-value-xyz' },
      },
    });
    useContainers([tagOnly]);
    scanOk();

    await runScheduledScans();

    expect(mockLogDebug).toHaveBeenCalledWith(
      'Skipping scheduled scan for container c1 (image-not-pinned): running image is not pinned by digest',
    );
    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });

  test('logs the superseded scan with the first twelve characters of the digest', async () => {
    const snapshot = createContainer();
    const moved = createContainer({
      image: {
        ...createContainer().image,
        id: 'sha256:6c1aa50442a93e42c0eb2907cf4e017cd19547891fa190f3ea473582b0479290',
        digest: {
          watch: true,
          value: 'sha256:7b7c96e146086bf53da524c078305000db39a6450534e3521ff5b666a70bede6',
        },
      },
    });
    mockGetContainers.mockReturnValue([snapshot]);
    mockGetContainerRaw.mockReturnValue(moved);
    scanOk();

    await runScheduledScans();

    expect(infoMessages()).toContain(
      'Discarding scan for container c1: image changed from sha256:6ca13 during the scan',
    );
    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });

  test('warns with the first twelve characters of the digest when a scan fails', async () => {
    useContainers([createContainer()]);
    mockScanImageWithDedup.mockRejectedValue(new Error('registry timeout'));

    await runScheduledScans();

    expect(mockLogWarn).toHaveBeenCalledWith(
      'Scheduled scan failed for digest sha256:6ca13: registry timeout',
    );
  });
});

describe('security alerts', () => {
  test('alerts on a critical-only result', async () => {
    useContainers([createContainer()]);
    scanOk({ summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 3 } });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(1);
    expect(mockEmitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        details: 'critical=3, high=0, medium=0, low=0, unknown=0',
      }),
    );
  });

  test('alerts on a high-only result', async () => {
    useContainers([createContainer()]);
    scanOk({ summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 } });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(1);
  });

  test('treats a missing summary as a clean scan, not an error', async () => {
    useContainers([createContainer()]);
    scanOk({ summary: undefined });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockBroadcastScanCompleted.mock.calls).toEqual([['c1', 'passed']]);
    expect(infoMessages().at(-1)).toContain('0 errors');
  });
});

describe('batch teardown', () => {
  test('does not abort an already finished batch when shutdown runs afterwards', async () => {
    useContainers([createContainer()]);
    scanOk();
    const abortSpy = vi.spyOn(AbortController.prototype, 'abort');

    await runScheduledScans();
    abortSpy.mockClear();
    shutdown();

    expect(abortSpy).not.toHaveBeenCalled();
  });

  test('does not clear a timeout when the batch timeout is disabled', async () => {
    useContainers([createContainer()]);
    scanOk();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    await runScheduledScans();

    expect(clearSpy).not.toHaveBeenCalledWith(undefined);
  });

  test('clears the batch timeout once the batch finishes', async () => {
    const base = createEnabledConfiguration();
    mockGetSecurityConfiguration.mockReturnValue({
      ...base,
      scan: { ...base.scan, batchTimeout: 600000 },
    });
    useContainers([createContainer()]);
    scanOk();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    await runScheduledScans();

    expect(clearSpy).toHaveBeenCalledWith(expect.anything());
  });

  test('labels the shutdown abort so the aborted scan can tell why it stopped', async () => {
    useContainers([createContainer()]);
    let scanSignal: AbortSignal | undefined;
    mockScanImageWithDedup.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          scanSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );

    const scans = runScheduledScans();
    await vi.waitFor(() => expect(scanSignal).toBeDefined());
    shutdown();
    await scans;

    const reason = scanSignal?.reason as Error;
    expect(reason).toBeInstanceOf(Error);
    expect(reason.name).toBe('AbortError');
    expect(reason.message).toBe('Scheduled scan aborted during shutdown');
  });
});

describe('abort listener lifecycle around registry auth', () => {
  function abortListenerCalls(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls.filter((call) => call[0] === 'abort');
  }

  test('registers a one-shot abort listener and removes the same listener after auth resolves', async () => {
    useContainers([createContainer()]);
    scanOk();
    const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener');
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener');

    await runScheduledScans();

    const added = abortListenerCalls(addSpy);
    const removed = abortListenerCalls(removeSpy);
    expect(added.length).toBeGreaterThan(0);
    expect(added[0][2]).toEqual({ once: true });
    expect(removed.map((call) => call[1])).toContain(added[0][1]);
  });

  test('removes the abort listener when auth rejects', async () => {
    useContainers([createContainer()]);
    mockResolveContainerRegistryAuth.mockRejectedValue(new Error('auth failed'));
    const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener');
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener');

    await runScheduledScans();

    const added = abortListenerCalls(addSpy);
    const removed = abortListenerCalls(removeSpy);
    expect(added.length).toBeGreaterThan(0);
    expect(removed.map((call) => call[1])).toContain(added[0][1]);
    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });
});
