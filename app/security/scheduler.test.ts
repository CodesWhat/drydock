import { CronExpressionParser } from 'cron-parser';
import { vi } from 'vitest';
import { MS_PER_DAY } from '../model/maturity-policy.js';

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
const mockReapStaleScanInputs = vi.hoisted(() => vi.fn());

vi.mock('../configuration/index.js', () => ({
  getSecurityConfiguration: mockGetSecurityConfiguration,
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: mockLogInfo,
      warn: mockLogWarn,
      error: mockLogError,
      debug: mockLogDebug,
    }),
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

vi.mock('./scan-input-reaper.js', () => ({
  reapStaleScanInputs: (...args: unknown[]) => mockReapStaleScanInputs(...args),
}));

vi.mock('../event/index.js', () => ({
  emitSecurityAlert: (...args: unknown[]) => mockEmitSecurityAlert(...args),
  emitSecurityScanCycleComplete: (...args: unknown[]) => mockEmitSecurityScanCycleComplete(...args),
}));

import { _resetContainerScanStateForTesting, isContainerScanning } from './scan-state.js';
import {
  _isScanInProgress,
  _resetForTesting,
  init,
  isRunning,
  runScheduledScans,
  shutdown,
} from './scheduler.js';

// A lightweight in-memory store keyed by container id, used to back the
// default mockGetContainerRaw implementation without calling any other mock
// (which would disturb call-count assertions on mockGetContainers /
// mockGetContainersRaw in tests that check the scheduler uses the raw list API).
const testContainerById = new Map<string, unknown>();

function setMockContainersRaw(containers: Array<{ id: string }>) {
  testContainerById.clear();
  for (const c of containers) {
    testContainerById.set(c.id, c);
  }
  mockGetContainersRaw.mockReturnValue(containers);
}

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
      digest: {
        watch: true,
        value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      },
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

beforeEach(() => {
  vi.resetAllMocks();
  testContainerById.clear();
  _resetForTesting();
  mockGetContainersRaw.mockImplementation((...args: unknown[]) => {
    const result = mockGetContainers(...args) as Array<{ id: string }> | undefined;
    // Keep testContainerById in sync so mockGetContainerRaw can do id lookups
    // without calling any other mock (which would disturb call-count assertions
    // in tests that verify the scheduler uses only the raw list APIs).
    if (result) {
      testContainerById.clear();
      for (const c of result) {
        testContainerById.set(c.id, c);
      }
    }
    return result;
  });
  mockGetContainerRaw.mockImplementation((id: string) => testContainerById.get(id));
  mockGetState.mockReturnValue({ registry: {} });
  mockResolveContainerImageFullName.mockReturnValue('docker.io/library/nginx:1.25');
  mockResolveContainerRegistryAuth.mockResolvedValue(undefined);
  mockGetSecurityConfiguration.mockReturnValue(createEnabledConfiguration());
  mockGetTrivyDatabaseStatus.mockResolvedValue({ updatedAt: '2026-03-04T02:55:00.000Z' });
});

describe('init', () => {
  test('should create a cron schedule when cron is configured', () => {
    mockCronValidate.mockReturnValue(true);
    const mockTask = { stop: vi.fn() };
    mockCronSchedule.mockReturnValue(mockTask);

    init();

    expect(mockCronValidate).toHaveBeenCalledWith('0 3 * * *');
    expect(mockCronSchedule).toHaveBeenCalledWith('0 3 * * *', expect.any(Function), {
      maxRandomDelay: 60000,
    });
    expect(isRunning()).toBe(true);
  });

  test('should no-op when cron is not configured', () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '', jitter: 60000 },
    });

    init();

    expect(mockCronSchedule).not.toHaveBeenCalled();
    expect(isRunning()).toBe(false);
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scheduled security scanning not configured (DD_SECURITY_SCAN_CRON not set)',
    );
  });

  test('should warn and return when cron expression is invalid', () => {
    mockCronValidate.mockReturnValue(false);

    init();

    expect(mockCronValidate).toHaveBeenCalledWith('0 3 * * *');
    expect(mockCronSchedule).not.toHaveBeenCalled();
    expect(isRunning()).toBe(false);
    expect(mockLogWarn).toHaveBeenCalledWith(
      'Invalid cron expression for DD_SECURITY_SCAN_CRON: "0 3 * * *"',
    );
  });

  test('should no-op when scanner is disabled', () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      enabled: false,
      scanner: 'trivy',
      scan: { cron: '0 3 * * *', jitter: 60000 },
    });

    init();

    expect(mockCronSchedule).not.toHaveBeenCalled();
    expect(isRunning()).toBe(false);
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Security scanner not enabled, scheduled scanning disabled',
    );
  });

  test('should schedule scans when Grype is configured', () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
      scan: { cron: '0 3 * * *', jitter: 60000 },
    });
    mockCronValidate.mockReturnValue(true);
    mockCronSchedule.mockReturnValue({ stop: vi.fn() });

    init();

    expect(mockCronSchedule).toHaveBeenCalled();
    expect(isRunning()).toBe(true);
  });

  test('should invoke runScheduledScans when cron fires', async () => {
    mockCronValidate.mockReturnValue(true);
    let cronCallback: () => void;
    mockCronSchedule.mockImplementation((_expr: string, cb: () => void) => {
      cronCallback = cb;
      return { stop: vi.fn() };
    });
    mockGetContainers.mockReturnValue([]);

    init();

    // Fire the cron callback
    cronCallback!();

    // Wait for the async runScheduledScans to complete
    await vi.waitFor(() => {
      expect(mockGetContainers).toHaveBeenCalled();
    });
  });

  test('should catch errors thrown by runScheduledScans in the cron callback', async () => {
    mockCronValidate.mockReturnValue(true);
    let cronCallback: () => void;
    mockCronSchedule.mockImplementation((_expr: string, cb: () => void) => {
      cronCallback = cb;
      return { stop: vi.fn() };
    });
    mockGetContainersRaw.mockImplementation(() => {
      throw new Error('scan exploded');
    });

    init();
    // Should not throw
    cronCallback!();

    await vi.waitFor(() => {
      expect(mockLogWarn).toHaveBeenCalledWith('Scheduled scan run failed: scan exploded');
    });
  });

  test('should catch non-Error thrown by runScheduledScans in the cron callback', async () => {
    mockCronValidate.mockReturnValue(true);
    let cronCallback: () => void;
    mockCronSchedule.mockImplementation((_expr: string, cb: () => void) => {
      cronCallback = cb;
      return { stop: vi.fn() };
    });
    mockGetContainersRaw.mockImplementation(() => {
      throw 'string error';
    });

    init();
    cronCallback!();

    await vi.waitFor(() => {
      expect(mockLogWarn).toHaveBeenCalledWith('Scheduled scan run failed: string error');
    });
  });

  test('should include message from object-like errors thrown by runScheduledScans in the cron callback', async () => {
    mockCronValidate.mockReturnValue(true);
    let cronCallback: () => void;
    mockCronSchedule.mockImplementation((_expr: string, cb: () => void) => {
      cronCallback = cb;
      return { stop: vi.fn() };
    });
    mockGetContainersRaw.mockImplementation(() => {
      throw { message: 'scan exploded' };
    });

    init();
    cronCallback!();

    await vi.waitFor(() => {
      expect(mockLogWarn).toHaveBeenCalledWith('Scheduled scan run failed: scan exploded');
    });
  });
});

describe('runScheduledScans', () => {
  test('should compute cron interval once across scan runs', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 15 * *', jitter: 60000, concurrency: 1, batchTimeout: 0 },
    });
    const parseExpressionSpy = vi.spyOn(CronExpressionParser, 'parse');
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    try {
      await runScheduledScans();
      await runScheduledScans();
      expect(parseExpressionSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseExpressionSpy.mockRestore();
    }
  });

  test('should cache security configuration across scan runs', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();
    await runScheduledScans();

    expect(mockGetSecurityConfiguration).toHaveBeenCalledTimes(1);
  });

  test('removes leftover scan-input volumes at the start of each scan cycle', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();
    await runScheduledScans();

    expect(mockReapStaleScanInputs).toHaveBeenCalledTimes(2);
  });

  test('does not look for leftover scan-input volumes when the scanner is disabled', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      enabled: false,
    });

    await runScheduledScans();

    expect(mockReapStaleScanInputs).not.toHaveBeenCalled();
  });

  test('should read containers from raw store API for scheduled scans', async () => {
    const container = createContainer();
    setMockContainersRaw([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockGetContainersRaw).toHaveBeenCalled();
    expect(mockGetContainers).not.toHaveBeenCalled();
  });

  test('scans fast lane candidates after the batch with the same worker count', async () => {
    const container = createContainer();
    setMockContainersRaw([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanFastLaneCandidates).toHaveBeenCalledTimes(1);
    expect(mockScanFastLaneCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        scanConcurrency: expect.any(Number),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  test('skips fast lane candidate scans when the batch was aborted', async () => {
    const container = createContainer();
    setMockContainersRaw([container]);
    mockScanImageWithDedup.mockImplementation(async () => {
      shutdown();
      return { scanResult: createScanResult(), fromCache: false };
    });

    await runScheduledScans();

    expect(mockScanFastLaneCandidates).not.toHaveBeenCalled();
  });

  test('shutdown forgets which fast lane candidates were attempted', () => {
    shutdown();
    expect(mockResetFastLaneCandidateAttempts).toHaveBeenCalled();
  });

  test('should process digest scans with configured concurrency', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 2, batchTimeout: 0 },
    });
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    const container3 = createContainer({
      id: 'c3',
      name: 'postgres',
      image: {
        ...createContainer().image,
        name: 'library/postgres',
        digest: {
          watch: true,
          value: 'sha256:5eb9480d37ff7490f465d5fad3b425fe4a4c65b46fd4eef160cb1b644df7f1e8',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2, container3]);

    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ scanResult: createScanResult(), fromCache: false });
          });
        }),
    );

    const scanPromise = runScheduledScans();

    await vi.waitFor(() => {
      expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    });
    expect(maxInFlight).toBe(2);

    resolvers[0]?.();
    resolvers[1]?.();

    await vi.waitFor(() => {
      expect(mockScanImageWithDedup).toHaveBeenCalledTimes(3);
    });

    resolvers[2]?.();
    await scanPromise;
    expect(mockUpdateContainer).toHaveBeenCalledTimes(3);
  });

  test('should cap worker count to the number of digests', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 5, batchTimeout: 0 },
    });
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);

    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ scanResult: createScanResult(), fromCache: false });
          });
        }),
    );

    const scanPromise = runScheduledScans();

    await vi.waitFor(() => {
      expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    });
    expect(maxInFlight).toBe(2);

    resolvers[0]?.();
    resolvers[1]?.();

    await scanPromise;
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
  });

  test('should clamp scan concurrency to at least one worker', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 0, batchTimeout: 0 },
    });
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);

    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ scanResult: createScanResult(), fromCache: false });
          });
        }),
    );

    const scanPromise = runScheduledScans();

    await vi.waitFor(() => {
      expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    });
    expect(maxInFlight).toBe(1);

    resolvers[0]?.();

    await vi.waitFor(() => {
      expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    });

    resolvers[1]?.();
    await scanPromise;
  });

  test('should stop queueing new digest scans once batch timeout elapses', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 1, batchTimeout: 30 },
    });
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({ scanResult: createScanResult(), fromCache: false });
          }, 100);
        }),
    );

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
    expect(mockBroadcastScanStarted).not.toHaveBeenCalledWith('c2');
    expect(mockBroadcastScanCompleted).toHaveBeenCalledTimes(1);
    expect(mockLogWarn).toHaveBeenCalledWith('Scheduled scan batch timed out after 30ms');
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scanning 2 unique digests across 2 containers (concurrency: 1, batch timeout: 30ms)',
    );
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scheduled scan complete: 2 digests, 0 cached, 0 scanned fresh, 0 errors, 1 aborted, 1 skipped, 0 alerts emitted',
    );
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    clearTimeoutSpy.mockRestore();
  });

  test('should keep the batch active until an aborted scanner acknowledges cancellation', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 1, batchTimeout: 10 },
    });
    mockGetContainers.mockReturnValue([createContainer()]);
    let cancellationReceived = false;
    let acknowledgeCancellation: (() => void) | undefined;
    mockScanImageWithDedup
      .mockImplementationOnce(
        (rawOptions: unknown) =>
          new Promise((_resolve, reject) => {
            const signal = (rawOptions as { signal?: AbortSignal }).signal;
            signal?.addEventListener(
              'abort',
              () => {
                cancellationReceived = true;
              },
              { once: true },
            );
            acknowledgeCancellation = () => reject(signal?.reason ?? new Error('aborted'));
          }),
      )
      .mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    const firstRun = runScheduledScans();
    await vi.waitFor(() => expect(cancellationReceived).toBe(true));

    await runScheduledScans();
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(_isScanInProgress()).toBe(true);

    acknowledgeCancellation?.();
    await firstRun;
    expect(_isScanInProgress()).toBe(false);

    await runScheduledScans();
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
  });

  test('should group containers by digest and scan unique digests', async () => {
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'nginx-replica',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
      },
    });
    const container3 = createContainer({
      id: 'c3',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2, container3]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // Two unique digests → two scan calls
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    // All three containers should get broadcasts
    expect(mockBroadcastScanStarted).toHaveBeenCalledTimes(3);
    expect(mockBroadcastScanCompleted).toHaveBeenCalledTimes(3);
    // All three containers should be updated
    expect(mockUpdateContainer).toHaveBeenCalledTimes(3);
  });

  test('should read the trivy db status for each digest scan', async () => {
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockGetTrivyDatabaseStatus).toHaveBeenCalledTimes(2);
    expect(mockScanImageWithDedup).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        trivyDbUpdatedAt: '2026-03-04T02:55:00.000Z',
      }),
      86400000,
    );
    expect(mockScanImageWithDedup).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        digest: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        trivyDbUpdatedAt: '2026-03-04T02:55:00.000Z',
      }),
      86400000,
    );
  });

  test('should return cached result when scanImageWithDedup returns fromCache', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: true });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c1',
        security: expect.objectContaining({ scan: scanResult }),
      }),
    );
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
    expect(mockLogInfo).toHaveBeenCalledWith(
      `Digest ${'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090'.slice(0, 12)} unchanged, using cached scan`,
    );
  });

  test('should preserve previously-stored scan result when scheduled scan returns an error and previous scan is recent (issue #357)', async () => {
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: new Date().toISOString(), // recent — within preservation window
      summary: { unknown: 0, low: 2, medium: 3, high: 0, critical: 0 },
    });
    const container = createContainer({
      id: 'c1',
      security: { scan: previousScan },
    });
    mockGetContainers.mockReturnValue([container]);
    const errorScan = createScanResult({
      status: 'error',
      summary: undefined,
      error: 'dial unix /var/run/docker.sock: ENOENT',
    });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    // The UI still hears the live error so the operator sees the failure...
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
    // ...but persisted state keeps the last-good scan record so prior
    // passed/blocked history isn't silently wiped by a transient Trivy hiccup.
    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c1',
        security: expect.objectContaining({
          scan: {
            ...previousScan,
            lastFailure: {
              failedAt: expect.any(String),
              error: 'dial unix /var/run/docker.sock: ENOENT',
            },
          },
        }),
      }),
    );
  });

  test('should record the scan time, not the write-back time, as failedAt when a stored error is reused', async () => {
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: new Date().toISOString(),
    });
    mockGetContainers.mockReturnValue([
      createContainer({ id: 'c1', security: { scan: previousScan } }),
    ]);
    const failedScanAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        status: 'error',
        summary: undefined,
        error: 'no space left on device',
        scannedAt: failedScanAt,
      }),
      fromCache: true,
    });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: expect.objectContaining({
          scan: expect.objectContaining({
            lastFailure: { failedAt: failedScanAt, error: 'no space left on device' },
          }),
        }),
      }),
    );
  });

  test('should fall back to the current time for failedAt when an errored scan has no scannedAt', async () => {
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: new Date().toISOString(),
    });
    mockGetContainers.mockReturnValue([
      createContainer({ id: 'c1', security: { scan: previousScan } }),
    ]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        status: 'error',
        summary: undefined,
        error: 'boom',
        scannedAt: undefined as unknown as string,
      }),
      fromCache: false,
    });
    const before = Date.now();

    await runScheduledScans();

    const stored = mockUpdateContainer.mock.calls.at(-1)?.[0];
    const failedAt = Date.parse(stored.security.scan.lastFailure.failedAt);
    expect(failedAt).toBeGreaterThanOrEqual(before);
    expect(failedAt).toBeLessThanOrEqual(Date.now());
  });

  test('should record a fallback failure reason when an errored scan carries no message', async () => {
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: new Date().toISOString(),
    });
    mockGetContainers.mockReturnValue([
      createContainer({ id: 'c1', security: { scan: previousScan } }),
    ]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({ status: 'error', summary: undefined, error: undefined }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: expect.objectContaining({
          scan: expect.objectContaining({
            lastFailure: { failedAt: expect.any(String), error: 'Unknown security scan error' },
          }),
        }),
      }),
    );
  });

  test('should overwrite previously-stored scan when it is older than MAX_PRESERVED_SCAN_AGE_MS even on error result (issue #357)', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const previousScan = createScanResult({
      status: 'passed',
      scannedAt: eightDaysAgo,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    });
    const container = createContainer({
      id: 'c1',
      security: { scan: previousScan },
    });
    mockGetContainers.mockReturnValue([container]);
    const errorScan = createScanResult({
      status: 'error',
      summary: undefined,
      error: 'trivy timeout after weeks of outage',
    });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    // Error is 8 days old → outside 7-day preservation window → overwrite
    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c1',
        security: expect.objectContaining({ scan: errorScan }),
      }),
    );
  });

  test('should still persist error result when no previous scan exists', async () => {
    const container = createContainer({ id: 'c1', security: {} });
    mockGetContainers.mockReturnValue([container]);
    const errorScan = createScanResult({
      status: 'error',
      summary: undefined,
      error: 'trivy timeout',
    });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c1',
        security: expect.objectContaining({ scan: errorScan }),
      }),
    );
  });

  test('should not keep a stored scan of another image digest when the scheduled scan fails', async () => {
    const previousScan = createScanResult({
      status: 'blocked',
      scannedAt: new Date().toISOString(),
      imageDigest: `sha256:${'0'.repeat(64)}`,
    });
    mockGetContainers.mockReturnValue([
      createContainer({ id: 'c1', security: { scan: previousScan } }),
    ]);
    const errorScan = createScanResult({
      status: 'error',
      imageDigest: `sha256:${'1'.repeat(64)}`,
      error: 'trivy timeout',
    });
    mockScanImageWithDedup.mockResolvedValue({ scanResult: errorScan, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer.mock.calls.at(-1)?.[0].security.scan).toEqual(errorScan);
  });

  test.each([false, true])(
    'should count every replica of a failed scan as failed, not scanned (cached: %s)',
    async (fromCache) => {
      mockGetContainers.mockReturnValue([
        createContainer({ id: 'c1' }),
        createContainer({ id: 'c2', name: 'nginx-replica' }),
      ]);
      mockScanImageWithDedup.mockResolvedValue({
        scanResult: createScanResult({
          status: 'error',
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
          error: 'database download failed',
        }),
        fromCache,
      });

      await runScheduledScans();

      expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 0, failedCount: 2, alertCount: 0 }),
      );
      expect(mockLogInfo).toHaveBeenCalledWith(
        'Scheduled scan complete: 1 digests, 0 cached, 0 scanned fresh, 1 errors, 0 aborted, 0 skipped, 0 alerts emitted',
      );
    },
  );

  test('should count scanned containers, not digests', async () => {
    mockGetContainers.mockReturnValue([
      createContainer({ id: 'c1' }),
      createContainer({ id: 'c2', name: 'nginx-replica' }),
    ]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult(),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ scannedCount: 2, failedCount: 0 }),
    );
  });

  test('should count a blocked scan with a partial scanner error as scanned', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({ status: 'blocked', error: 'Grype: timeout' }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ scannedCount: 1, failedCount: 0 }),
    );
  });

  test('should count the containers of a thrown scan as failed', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    mockScanImageWithDedup.mockRejectedValue(new Error('scan exploded'));

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ scannedCount: 0, failedCount: 1 }),
    );
  });

  test('should log the final summary counts for cached and scanned digests', async () => {
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);
    const scanResult = createScanResult();
    mockScanImageWithDedup
      .mockResolvedValueOnce({ scanResult, fromCache: true })
      .mockResolvedValueOnce({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scheduled scan complete: 2 digests, 1 cached, 1 scanned fresh, 0 errors, 0 aborted, 0 skipped, 0 alerts emitted',
    );
  });

  test('should continue scanning other digests when one fails', async () => {
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);

    const scanResult = createScanResult();
    mockScanImageWithDedup
      .mockRejectedValueOnce(new Error('trivy timeout'))
      .mockResolvedValueOnce({ scanResult, fromCache: false });

    await runScheduledScans();

    // Both digests attempted
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    // First container gets error broadcast, second gets success
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c2', 'passed');
    // Only second container gets store update
    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    expect(mockUpdateContainer).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scheduled scan complete: 2 digests, 0 cached, 1 scanned fresh, 1 errors, 0 aborted, 0 skipped, 0 alerts emitted',
    );
  });

  test('should handle non-Error thrown during scan', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockRejectedValue('string error');

    await runScheduledScans();

    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
  });

  test('should log object-like scan errors using their message property', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockRejectedValue({ message: 'trivy timeout' });

    await runScheduledScans();

    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('trivy timeout'));
  });

  test('should broadcast scan-started and scan-completed for each container', async () => {
    const container1 = createContainer({ id: 'c1' });
    const container2 = createContainer({
      id: 'c2',
      name: 'nginx-replica',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
    expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c2');
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c2', 'passed');
  });

  test('should skip when no containers have digest values', async () => {
    const container = createContainer({
      image: {
        ...createContainer().image,
        digest: { watch: true, value: undefined },
      },
    });
    mockGetContainers.mockReturnValue([container]);

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(mockBroadcastScanStarted).not.toHaveBeenCalled();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'No containers with digest values found, skipping scheduled scan',
    );
  });

  test('should skip when digest values are empty strings', async () => {
    const container = createContainer({
      image: {
        ...createContainer().image,
        digest: { watch: true, value: '' },
      },
    });
    const containerWithNullDigest = createContainer({
      id: 'c2',
      image: {
        ...createContainer().image,
        digest: { watch: true, value: null as unknown as string },
      },
    });
    mockGetContainers.mockReturnValue([container, containerWithNullDigest]);

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(mockBroadcastScanStarted).not.toHaveBeenCalled();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'No containers with digest values found, skipping scheduled scan',
    );
  });

  test('should skip when containers list is empty', async () => {
    mockGetContainers.mockReturnValue([]);

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });

  test('should skip when scan is already in progress', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();

    // Make the first call hang so the second call finds scanInProgress = true
    let resolveFirst: () => void;
    const firstCallPromise = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          firstCallPromise.then(() => resolve({ scanResult, fromCache: false }));
        }),
    );

    const firstScan = runScheduledScans();
    // The first call sets scanInProgress, now trigger a second
    const secondScan = runScheduledScans();

    // Resolve the first scan
    resolveFirst!();
    await firstScan;
    await secondScan;

    // Only one scan call was made (second was skipped)
    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockLogInfo).toHaveBeenCalledWith('Scheduled scan already in progress, skipping');
  });

  test('should skip when security scanner is disabled', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      enabled: false,
      scanner: 'trivy',
    });

    await runScheduledScans();

    expect(mockGetContainers).not.toHaveBeenCalled();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Security scanner not enabled, skipping scheduled scan',
    );
  });

  test('should run an empty scheduled Grype batch', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
    });
    setMockContainersRaw([]);

    await runScheduledScans();

    expect(mockGetContainersRaw).toHaveBeenCalled();
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalled();
  });

  test('should filter out containers with non-string digest values', async () => {
    const validContainer = createContainer({ id: 'c1' });
    const invalidContainer = createContainer({
      id: 'c2',
      image: {
        ...createContainer().image,
        digest: { watch: true, value: 12345 },
      },
    });
    mockGetContainers.mockReturnValue([validContainer, invalidContainer]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
  });

  test('should filter out containers that are missing image data', async () => {
    const validContainer = createContainer({ id: 'c1' });
    const containerWithoutImage = {
      ...createContainer({ id: 'c2' }),
      image: undefined,
    } as unknown as ReturnType<typeof createContainer>;
    mockGetContainers.mockReturnValue([validContainer, containerWithoutImage]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
    expect(mockBroadcastScanStarted).not.toHaveBeenCalledWith('c2');
  });

  test('should pass correct scanIntervalMs based on cron expression for every-N-minutes', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '*/30 * * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // */30 * * * * → 30 * 60 * 1000 = 1800000
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      1800000,
    );
  });

  test('should pass correct scanIntervalMs based on cron expression for every-N-hours', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 */6 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // 0 */6 * * * → 6 * 60 * 60 * 1000 = 21600000
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      21600000,
    );
  });

  test('should pass correct scanIntervalMs for daily cron (specific hour)', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // 0 3 * * * → 24h interval
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      MS_PER_DAY,
    );
  });

  test('should fallback to 24h interval for cron with fewer than 5 parts', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '* * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should use monthly-scale interval for cron with specific day pattern', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 15 * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    const [, intervalMs] = mockScanImageWithDedup.mock.calls[0];

    // 0 3 15 * * runs monthly, so interval should be longer than a day.
    expect(intervalMs).toBeGreaterThan(86400000);
  });

  test('should use shortest interval for cron with comma-separated hours', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3,9 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // 0 3,9 * * * runs at 03:00 and 09:00 each day, so the shortest interval is 6h.
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      21600000,
    );
  });

  test('should use wrap-around shortest interval for cron with two-digit comma-separated hours', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '15 2,10,22 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // 2 -> 10 -> 22 -> wrap to 2 gives a 4h gap.
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      14400000,
    );
  });

  test('should trim whitespace before parsing comma-separated hour lists', async () => {
    const parseExpressionSpy = vi.spyOn(CronExpressionParser, 'parse');
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: ' 15 2,10,22 * * * ', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    try {
      await runScheduledScans();
    } finally {
      parseExpressionSpy.mockRestore();
    }

    expect(parseExpressionSpy).not.toHaveBeenCalled();
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      14400000,
    );
  });

  test('should use the cron parser when extra suffix text prevents a simple hour list match', async () => {
    const parseExpressionSpy = vi.spyOn(CronExpressionParser, 'parse');
    parseExpressionSpy.mockReturnValue({
      next: vi.fn(() => ({
        toDate: () => new Date('2026-03-01T00:00:00.000Z'),
      })),
    } as any);
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '15 2,10,22 * * * extra', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    try {
      await runScheduledScans();
    } finally {
      parseExpressionSpy.mockRestore();
    }

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h for comma-separated hour cron when only one valid hour remains', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3,99 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h for comma-separated hour cron with duplicate hours', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3,3 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h when cron parser yields non-positive intervals', async () => {
    const parseExpressionSpy = vi.spyOn(CronExpressionParser, 'parse');
    parseExpressionSpy.mockReturnValue({
      next: vi.fn(() => ({
        toDate: () => new Date('2026-03-01T00:00:00.000Z'),
      })),
    } as any);
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 15 * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    try {
      await runScheduledScans();
    } finally {
      parseExpressionSpy.mockRestore();
    }

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should mark digest as error without scan-completed broadcast when auth resolution fails before start', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockResolveContainerRegistryAuth.mockRejectedValueOnce(new Error('auth resolution failed'));

    await runScheduledScans();

    expect(mockBroadcastScanStarted).not.toHaveBeenCalled();
    expect(mockBroadcastScanCompleted).not.toHaveBeenCalled();
    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });

  test('should abort an in-flight batch when shutdown is invoked during auth resolution', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockResolveContainerRegistryAuth.mockImplementation(async () => {
      shutdown();
      return undefined;
    });

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(mockBroadcastScanCompleted).not.toHaveBeenCalled();
    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(_isScanInProgress()).toBe(false);
  });

  test('should abort while asynchronous auth resolution is still pending', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    let resolveAuth: (value: undefined) => void = () => undefined;
    mockResolveContainerRegistryAuth.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveAuth = resolve;
      }),
    );

    const scans = runScheduledScans();
    await vi.waitFor(() => expect(mockResolveContainerRegistryAuth).toHaveBeenCalledOnce());
    shutdown();
    resolveAuth(undefined);
    await scans;

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(mockBroadcastScanCompleted).not.toHaveBeenCalled();
    expect(_isScanInProgress()).toBe(false);
  });

  test('should log the cron interval parse failure and fall back to 24h', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 15 * *', jitter: 60000 },
    });
    const parseExpressionSpy = vi.spyOn(CronExpressionParser, 'parse');
    parseExpressionSpy.mockImplementation(() => {
      throw new Error('cron parser exploded');
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    try {
      await runScheduledScans();
    } finally {
      parseExpressionSpy.mockRestore();
    }

    expect(mockLogDebug).toHaveBeenCalledWith(
      'Could not derive cron interval from "0 3 15 * *": cron parser exploded',
    );
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should log the exact batch preparation message when batch timeout is disabled', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockLogInfo).toHaveBeenCalledWith(
      'Scanning 1 unique digests across 1 containers (concurrency: 1, batch timeout: disabled)',
    );
  });

  test('should fallback to 24h for invalid */0 minute pattern', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '*/0 * * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // */0 → minutes = 0, not > 0 → falls through to hourField check → hourField is '*', starts with '*/' no → falls through
    // dayField is '*', hourField doesn't include '/' or ',' → daily 24h
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h for invalid */0 hour pattern', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 */0 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // */0 → hours = 0, not > 0 → falls through to daily check
    // dayField is '*', hourField includes '/' → does not match daily → fallback 24h
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h for */NaN minute pattern', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '*/abc * * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // parseInt('abc') = NaN, not finite → falls through
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should fallback to 24h for */NaN hour pattern', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 */abc * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      86400000,
    );
  });

  test('should re-read cached security configuration after shutdown', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();
    shutdown();
    await runScheduledScans();

    expect(mockGetSecurityConfiguration).toHaveBeenCalledTimes(2);
  });

  test('should pass image and auth to scanImageWithDedup', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockResolveContainerImageFullName.mockReturnValue('docker.io/library/nginx:1.25');
    mockResolveContainerRegistryAuth.mockResolvedValue({ username: 'user', password: 'pass' });
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'docker.io/library/nginx:1.25',
        auth: { username: 'user', password: 'pass' },
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        trivyDbUpdatedAt: '2026-03-04T02:55:00.000Z',
        // Scheduled scans wait behind update-gate and manual scans.
        background: true,
      }),
      86400000,
    );
  });

  test('scans the pinned running digest and stores the tag-form image per container', async () => {
    const digest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const container = createContainer({
      image: { ...createContainer().image, digest: { watch: true, value: digest } },
    });
    mockGetContainers.mockReturnValue([container]);
    mockGetContainerRaw.mockReturnValue(container);
    mockResolveContainerImageFullName.mockImplementation(
      (_c: unknown, _r: unknown, tagOverride?: string) =>
        tagOverride ? `docker.io/library/nginx@${tagOverride}` : 'docker.io/library/nginx:1.25',
    );
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({ image: `docker.io/library/nginx@${digest}` }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ image: `docker.io/library/nginx@${digest}`, digest }),
      expect.anything(),
    );
    const written = mockUpdateContainer.mock.calls[0][0];
    expect(written.security.scan.image).toBe('docker.io/library/nginx:1.25');
  });

  test('should preserve existing security state when updating container', async () => {
    const container = createContainer({
      security: { signature: { status: 'verified' } },
    });
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: {
          signature: { status: 'verified' },
          scan: scanResult,
        },
      }),
    );
  });

  test('should handle container with undefined security field', async () => {
    const container = createContainer({ security: undefined });
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: { scan: scanResult },
      }),
    );
  });

  test('scans the running image by its immutable digest, not the mutable tag', async () => {
    const digest = `sha256:${'e'.repeat(64)}`;
    const container = createContainer({
      image: { ...createContainer().image, digest: { watch: true, value: digest } },
    });
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockResolveContainerImageFullName).toHaveBeenCalledWith(container, {}, digest);
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest }),
      expect.any(Number),
    );
  });

  test('falls back to the tag when the running digest is not a real digest', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockResolveContainerImageFullName).toHaveBeenCalledWith(container, {}, undefined);
  });

  test('should use empty object fallback when registry state has no registry key', async () => {
    mockGetState.mockReturnValue({});
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockResolveContainerImageFullName).toHaveBeenCalledWith(container, {}, undefined);
    expect(mockResolveContainerRegistryAuth).toHaveBeenCalledWith(
      container,
      {},
      expect.any(Object),
    );
  });

  test('should reset scanInProgress even when an error occurs in the try block', async () => {
    mockGetContainers.mockImplementation(() => {
      throw new Error('store exploded');
    });

    await expect(runScheduledScans()).rejects.toThrow('store exploded');

    expect(_isScanInProgress()).toBe(false);
  });

  test('should derive every-N-minutes interval with non-wildcard hourField', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '*/15 3 * * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // */15 3 * * * runs every 15 minutes during hour 3.
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      900000,
    );
  });

  test('should derive every-N-hours interval with non-wildcard dayField', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 */4 1 * *', jitter: 60000 },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // 0 */4 1 * * runs every 4 hours on day 1 of each month.
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({
        digest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
      }),
      14400000,
    );
  });

  test('should emit a security alert for each container with critical or high findings', async () => {
    const container1 = createContainer({ id: 'c1', name: 'nginx' });
    const container2 = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: {
          watch: true,
          value: 'sha256:8f61ad5cfa0c471c8cbf810ea285cb1e5f9c2c5e5e5e4f58a3229667703e1587',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);
    mockScanImageWithDedup
      .mockResolvedValueOnce({
        scanResult: createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 1, medium: 2, high: 3, critical: 1 },
        }),
        fromCache: false,
      })
      .mockResolvedValueOnce({
        scanResult: createScanResult({
          summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
        }),
        fromCache: false,
      });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(2);
    expect(mockEmitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'local_nginx',
        details: 'critical=1, high=3, medium=2, low=1, unknown=0',
        status: 'blocked',
        cycleId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
      }),
    );
    expect(mockEmitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'local_redis',
        details: 'critical=0, high=2, medium=0, low=0, unknown=0',
        cycleId: expect.any(String),
      }),
    );
  });

  test('should share the same cycleId across every alert and the cycle-complete signal in one run', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    const alertCycleIds = mockEmitSecurityAlert.mock.calls.map(
      ([payload]) => (payload as { cycleId: string }).cycleId,
    );
    const completeCycleId = mockEmitSecurityScanCycleComplete.mock.calls[0]?.[0]?.cycleId;
    expect(alertCycleIds.every((id) => id === completeCycleId)).toBe(true);
    expect(completeCycleId).toEqual(expect.any(String));
  });

  test('should produce distinct cycleIds across two successive runs', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();
    await runScheduledScans();

    const cycleIds = mockEmitSecurityScanCycleComplete.mock.calls.map(
      ([payload]) => payload.cycleId,
    );
    expect(cycleIds).toHaveLength(2);
    expect(cycleIds[0]).not.toBe(cycleIds[1]);
  });

  test('should NOT emit a security alert when only low/medium findings are present and high/critical are absent', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 3, medium: 5 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'scheduled',
        scannedCount: 1,
        alertCount: 0,
      }),
    );
  });

  test('should NOT emit a security alert when summary is missing', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: { ...createScanResult(), summary: undefined },
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
  });

  test('should emit security scan cycle complete after every scheduled run', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'scheduled',
        scannedCount: 1,
        alertCount: 1,
      }),
    );
  });

  test('should emit cycle complete with zero counts when no containers qualify for scanning', async () => {
    mockGetContainers.mockReturnValue([]);

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'scheduled',
        scannedCount: 0,
        alertCount: 0,
      }),
    );
  });

  test('should emit cycle complete even when the scan batch throws partway through', async () => {
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockRejectedValue(new Error('scan exploded'));

    await runScheduledScans();

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'scheduled' }),
    );
  });

  test('should NOT emit alerts when scan.notifications is disabled, but still emit cycle complete', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: {
        ...createEnabledConfiguration().scan,
        notifications: false,
      },
    });
    const container = createContainer();
    mockGetContainers.mockReturnValue([container]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 5, critical: 2 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'scheduled', alertCount: 0 }),
    );
  });

  test('should dispatch security alerts for all containers in a group concurrently', async () => {
    // Three containers share the same digest (one scan → three alerts)
    const container1 = createContainer({ id: 'c1', name: 'nginx' });
    const container2 = createContainer({
      id: 'c2',
      name: 'nginx-replica',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
      },
    });
    const container3 = createContainer({
      id: 'c3',
      name: 'nginx-sidecar',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2, container3]);

    // Track concurrency: record max in-flight count
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    mockEmitSecurityAlert.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve();
          });
        }),
    );

    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 3, critical: 1 },
      }),
      fromCache: false,
    });

    const scanPromise = runScheduledScans();

    // Wait until all three alerts are in-flight simultaneously
    await vi.waitFor(() => {
      expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(3);
    });

    // All three should be in-flight at the same time (concurrent, not serial)
    expect(maxInFlight).toBe(3);

    resolvers.forEach((r) => r());
    await scanPromise;

    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ alertCount: 3 }),
    );
  });

  test('should count only fulfilled alerts when one alert rejects', async () => {
    const container1 = createContainer({ id: 'c1', name: 'nginx' });
    const container2 = createContainer({
      id: 'c2',
      name: 'nginx-replica',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
      },
    });
    mockGetContainers.mockReturnValue([container1, container2]);

    mockEmitSecurityAlert
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('notification channel down'));

    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
      }),
      fromCache: false,
    });

    // Should not throw even though one alert rejects
    await runScheduledScans();

    expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(2);
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalledWith(
      expect.objectContaining({ alertCount: 1 }),
    );
  });

  test('should skip write-back and not create a zombie record when the container is gone by write-back time', async () => {
    // The container is in the snapshot at batch-prep time but has been removed
    // (or recreated under a new id) before write-back completes. The fixed
    // write-back must call getContainerRaw and skip updateContainer entirely
    // when it returns undefined — otherwise a ghost record is created in the
    // store for a container id that no longer exists.
    const snapshotContainer = createContainer({ id: 'c1' });
    mockGetContainers.mockReturnValue([snapshotContainer]);
    // Container is gone by the time write-back runs
    mockGetContainerRaw.mockReturnValue(undefined);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    // broadcastScanCompleted still fires (we still tell the UI the scan finished)
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
    // But no zombie write must be issued for the gone container
    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });

  test('should discard a scan that completes after the container moved to a newer image digest', async () => {
    // The scan started against sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090, but the container was updated to
    // a new image while the scan ran. Its result describes a superseded image:
    // it must not overwrite the stored scan state or raise alerts.
    const snapshotContainer = createContainer({ id: 'c1' });
    const movedRecord = createContainer({
      id: 'c1',
      image: {
        ...createContainer().image,
        id: 'sha256:6c1aa50442a93e42c0eb2907cf4e017cd19547891fa190f3ea473582b0479290',
        digest: {
          watch: true,
          value: 'sha256:7b7c96e146086bf53da524c078305000db39a6450534e3521ff5b666a70bede6',
        },
      },
    });
    mockGetContainers.mockReturnValue([snapshotContainer]);
    mockGetContainerRaw.mockReturnValue(movedRecord);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
    expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
  });

  test('should skip a tag-resolved image that cannot be bound to the running image before scanning', async () => {
    // The registry omitted Docker-Content-Digest, so digest.value is the tag. A scan would
    // resolve the mutable tag and be discarded, so the container is skipped up front.
    const tagOnly = createContainer({
      id: 'c1',
      image: { ...createContainer().image, digest: { watch: true, value: 'latest' } },
    });
    mockGetContainers.mockReturnValue([tagOnly]);
    mockGetContainerRaw.mockReturnValue(tagOnly);

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(mockBroadcastScanStarted).not.toHaveBeenCalled();
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('image-not-pinned'));
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('c1'));
  });

  test('should scan the pinned containers and skip the unpinned one in a mixed batch', async () => {
    const pinned = createContainer({ id: 'c1' });
    const tagOnly = createContainer({
      id: 'c2',
      image: { ...createContainer().image, digest: { watch: true, value: 'latest' } },
    });
    mockGetContainers.mockReturnValue([pinned, tagOnly]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
    expect(mockBroadcastScanStarted).not.toHaveBeenCalledWith('c2');
  });

  test('scans each distinct pinned digest separately when containers share a tag-valued digest', async () => {
    // Two different images whose digest.value fell back to the same tag must not share a
    // group: each pins its own repo digest, gets its own scan and its own write-back.
    const pinned = `sha256:${'d'.repeat(64)}`;
    const otherPinned = `sha256:${'f'.repeat(64)}`;
    const nginx = createContainer({
      id: 'c1',
      image: {
        ...createContainer().image,
        digest: { watch: true, value: 'latest', repoDigests: [pinned] },
      },
    });
    const redis = createContainer({
      id: 'c2',
      name: 'redis',
      image: {
        ...createContainer().image,
        name: 'library/redis',
        digest: { watch: true, value: 'latest', repoDigests: [otherPinned] },
      },
    });
    mockGetContainers.mockReturnValue([nginx, redis]);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(2);
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest: pinned }),
      expect.any(Number),
    );
    expect(mockScanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest: otherPinned }),
      expect.any(Number),
    );
    expect(mockUpdateContainer).toHaveBeenCalledTimes(2);
    expect(mockUpdateContainer).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
    expect(mockUpdateContainer).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
  });

  test('should keep a scan when the digest was normalized but the image id is unchanged', async () => {
    const snapshotContainer = createContainer({ id: 'c1' });
    const normalizedRecord = createContainer({
      id: 'c1',
      image: {
        ...createContainer().image,
        digest: {
          watch: true,
          value: 'sha256:5ac1f4bb10d8f3ff7dc7c77ee590dbff179f348ce71296b15b8b5585dbd4d2ad',
        },
      },
    });
    mockGetContainers.mockReturnValue([snapshotContainer]);
    mockGetContainerRaw.mockReturnValue(normalizedRecord);
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult(),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
  });

  test('should only write and alert for containers still on the scanned digest in a shared group', async () => {
    const stale = createContainer({ id: 'c1' });
    const fresh = createContainer({ id: 'c2', name: 'nginx2' });
    mockGetContainers.mockReturnValue([stale, fresh]);
    mockGetContainerRaw.mockImplementation((id: string) =>
      id === 'c1'
        ? createContainer({
            id: 'c1',
            image: {
              ...createContainer().image,
              id: 'sha256:6c1aa50442a93e42c0eb2907cf4e017cd19547891fa190f3ea473582b0479290',
              digest: {
                watch: true,
                value: 'sha256:7b7c96e146086bf53da524c078305000db39a6450534e3521ff5b666a70bede6',
              },
            },
          })
        : fresh,
    );
    mockScanImageWithDedup.mockResolvedValue({
      scanResult: createScanResult({
        summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
      }),
      fromCache: false,
    });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    expect(mockUpdateContainer.mock.calls[0][0].id).toBe('c2');
    expect(mockEmitSecurityAlert).toHaveBeenCalledTimes(1);
    expect(mockEmitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({ container: expect.objectContaining({ id: 'c2' }) }),
    );
  });

  test('should merge security field onto the CURRENT store record, not the stale snapshot, to avoid re-raising cleared update-state', async () => {
    // The snapshot captured at batch-prep time has updateAvailable:true and a
    // stale result tag. By write-back time the container was updated (same id,
    // same name) and the current store record has updateAvailable:false with a
    // newer tag. The fixed write-back must spread the CURRENT record and only
    // overlay security, so the update-state stays cleared.
    const staleSnapshotContainer = createContainer({
      id: 'c1',
      updateAvailable: true,
      result: {
        tag: '1.24',
        digest: 'sha256:cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4',
      },
      image: {
        id: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        registry: { name: 'hub', url: 'docker.io' },
        name: 'library/nginx',
        tag: { value: '1.24', semver: true },
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
        architecture: 'amd64',
        os: 'linux',
      },
    });
    const currentStoreRecord = createContainer({
      id: 'c1',
      updateAvailable: false,
      result: undefined,
      image: {
        id: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        registry: { name: 'hub', url: 'docker.io' },
        name: 'library/nginx',
        tag: { value: '1.25', semver: true },
        digest: {
          watch: true,
          value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        },
        architecture: 'amd64',
        os: 'linux',
      },
    });
    mockGetContainers.mockReturnValue([staleSnapshotContainer]);
    // Current store record reflects the already-updated container
    mockGetContainerRaw.mockReturnValue(currentStoreRecord);
    const scanResult = createScanResult();
    mockScanImageWithDedup.mockResolvedValue({ scanResult, fromCache: false });

    await runScheduledScans();

    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    const written = mockUpdateContainer.mock.calls[0][0];
    // Must NOT re-raise the stale update-available flag
    expect(written.updateAvailable).toBe(false);
    // Must NOT revert the tag to the stale snapshot value
    expect(written.image.tag.value).toBe('1.25');
    // Must still carry the new scan result
    expect(written.security).toEqual(expect.objectContaining({ scan: scanResult }));
  });
});

describe('shutdown', () => {
  test('should stop cron task, clear cache, and reset state', () => {
    mockCronValidate.mockReturnValue(true);
    const mockTask = { stop: vi.fn() };
    mockCronSchedule.mockReturnValue(mockTask);

    init();
    expect(isRunning()).toBe(true);

    shutdown();

    expect(mockTask.stop).toHaveBeenCalled();
    expect(mockClearDigestScanCache).toHaveBeenCalled();
    expect(isRunning()).toBe(false);
  });

  test('should be safe to call when no cron task is active', () => {
    shutdown();

    expect(mockClearDigestScanCache).toHaveBeenCalled();
    expect(isRunning()).toBe(false);
  });
});

describe('_resetForTesting', () => {
  test('should fully reset scheduler state', () => {
    mockCronValidate.mockReturnValue(true);
    const mockTask = { stop: vi.fn() };
    mockCronSchedule.mockReturnValue(mockTask);

    init();
    expect(isRunning()).toBe(true);

    _resetForTesting();

    expect(isRunning()).toBe(false);
    expect(mockTask.stop).toHaveBeenCalled();
    expect(mockClearDigestScanCache).toHaveBeenCalled();
  });
});

describe('transient container scanning state', () => {
  beforeEach(() => {
    _resetContainerScanStateForTesting();
  });

  function sameDigestPair() {
    return [createContainer({ id: 'c1' }), createContainer({ id: 'c2', name: 'nginx-replica' })];
  }

  test('marks every container sharing a digest while the scan runs and clears them on success', async () => {
    mockGetContainers.mockReturnValue(sameDigestPair());
    let finishScan: (() => void) | undefined;
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishScan = () => resolve({ scanResult: createScanResult(), fromCache: false });
        }),
    );

    const run = runScheduledScans();
    await vi.waitFor(() => expect(mockScanImageWithDedup).toHaveBeenCalled());
    expect(isContainerScanning('c1')).toBe(true);
    expect(isContainerScanning('c2')).toBe(true);

    finishScan?.();
    await run;
    expect(isContainerScanning('c1')).toBe(false);
    expect(isContainerScanning('c2')).toBe(false);
  });

  test('clears the state when the scan fails', async () => {
    mockGetContainers.mockReturnValue(sameDigestPair());
    mockScanImageWithDedup.mockRejectedValue(new Error('trivy exploded'));

    await runScheduledScans();

    expect(isContainerScanning('c1')).toBe(false);
    expect(isContainerScanning('c2')).toBe(false);
  });

  test('clears the state when the batch timeout aborts the scan', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scan: { cron: '0 3 * * *', jitter: 60000, concurrency: 1, batchTimeout: 10 },
    });
    mockGetContainers.mockReturnValue([createContainer()]);
    let scanningWhileRunning = false;
    mockScanImageWithDedup.mockImplementation(
      (rawOptions: unknown) =>
        new Promise((_resolve, reject) => {
          scanningWhileRunning = isContainerScanning('c1');
          const signal = (rawOptions as { signal: AbortSignal }).signal;
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
            once: true,
          });
        }),
    );

    await runScheduledScans();

    expect(scanningWhileRunning).toBe(true);

    expect(isContainerScanning('c1')).toBe(false);
  });

  test('keeps a container scanning until an overlapping scan of it also finishes', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    let finishScan: (() => void) | undefined;
    mockScanImageWithDedup.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishScan = () => resolve({ scanResult: createScanResult(), fromCache: false });
        }),
    );

    const { beginContainerScan } = await import('./scan-state.js');
    const releaseOnDemand = beginContainerScan('c1');
    const run = runScheduledScans();
    await vi.waitFor(() => expect(mockScanImageWithDedup).toHaveBeenCalled());

    finishScan?.();
    await run;
    expect(isContainerScanning('c1')).toBe(true);

    releaseOnDemand();
    expect(isContainerScanning('c1')).toBe(false);
  });

  test('does not mark containers that never reach the scan', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    mockResolveContainerRegistryAuth.mockRejectedValue(new Error('auth lookup failed'));

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
    expect(isContainerScanning('c1')).toBe(false);
  });
});

describe('locally built images', () => {
  // Built from parts so the fixtures never look like real digests.
  const localImageId = ['sha256', '7'.repeat(64)].join(':');

  function createLocalContainer(overrides: Record<string, unknown> = {}) {
    const base = createContainer();
    return createContainer({
      id: 'local-1',
      name: 'app1',
      image: {
        ...base.image,
        id: localImageId,
        name: 'app1',
        isLocalImage: true,
        digest: { watch: false },
      },
      ...overrides,
    });
  }

  test('scans a local image that reports no registry digest, keyed by its image id', async () => {
    const get = vi.fn(async () => 'archive-stream');
    const getImage = vi.fn(() => ({ get }));
    mockGetState.mockReturnValue({
      registry: {},
      watcher: { 'docker.local': { dockerApi: { getImage } } },
    });
    mockGetContainers.mockReturnValue([createLocalContainer()]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    const [options] = mockScanImageWithDedup.mock.calls[0];
    expect(options.digest).toBe(localImageId);
    expect(options.image).toBe('docker.io/library/nginx:1.25');
    expect(options.localImage.imageId).toBe(localImageId);
    expect(getImage).not.toHaveBeenCalled();
    await expect(options.localImage.exportImage()).resolves.toBe('archive-stream');
    expect(getImage).toHaveBeenCalledWith(localImageId);
    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
  });

  test('two containers on one local image share a single scan', async () => {
    mockGetState.mockReturnValue({
      registry: {},
      watcher: { 'docker.local': { dockerApi: { getImage: vi.fn() } } },
    });
    mockGetContainers.mockReturnValue([
      createLocalContainer(),
      createLocalContainer({ id: 'local-2', name: 'app1-replica' }),
    ]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    expect(mockScanImageWithDedup).toHaveBeenCalledTimes(1);
    expect(mockUpdateContainer).toHaveBeenCalledTimes(2);
  });

  test('hands over an unsupported source when the registry has no watchers at all', async () => {
    mockGetState.mockReturnValue({});
    mockGetContainers.mockReturnValue([createLocalContainer()]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    const [options] = mockScanImageWithDedup.mock.calls[0];
    await expect(options.localImage.exportImage()).rejects.toThrow(/no engine connection/);
  });

  test('a registry image is scanned from the registry with no local source', async () => {
    mockGetContainers.mockReturnValue([createContainer()]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    const [options] = mockScanImageWithDedup.mock.calls[0];
    expect(options.localImage).toBeUndefined();
    expect(options.digest).toBe(
      'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
    );
  });

  test('a local image on an agent is handed over as unsupported, not as a registry pull', async () => {
    mockGetContainers.mockReturnValue([createLocalContainer({ agent: 'edge' })]);
    mockScanImageWithDedup.mockResolvedValue({ scanResult: createScanResult(), fromCache: false });

    await runScheduledScans();

    const [options] = mockScanImageWithDedup.mock.calls[0];
    await expect(options.localImage.exportImage()).rejects.toThrow(/agent "edge"/);
  });

  test('skips a container that is neither a registry image with a digest nor a local image', async () => {
    mockGetContainers.mockReturnValue([
      createLocalContainer({
        image: { ...createLocalContainer().image, isLocalImage: false },
      }),
    ]);

    await runScheduledScans();

    expect(mockScanImageWithDedup).not.toHaveBeenCalled();
  });
});
