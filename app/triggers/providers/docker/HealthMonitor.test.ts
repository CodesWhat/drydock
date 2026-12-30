import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import Dockercompose from '../dockercompose/Dockercompose.js';
import { attachCreatedContainerCandidate } from './created-container-candidate.js';
import Docker from './Docker.js';
import { startHealthMonitor } from './HealthMonitor.js';

var mockGetState = vi.hoisted(() => vi.fn());
vi.mock('../../../registry/index.js', () => ({
  getState: mockGetState,
}));

var mockInsertAudit = vi.hoisted(() => vi.fn());
vi.mock('../../../store/audit.js', () => ({
  insertAudit: mockInsertAudit,
}));

var mockGetBackupsByName = vi.hoisted(() => vi.fn());
vi.mock('../../../store/backup.js', () => ({
  getBackupsByName: mockGetBackupsByName,
  getBackupsForContainer: mockGetBackupsByName,
  pruneOldBackups: vi.fn(),
}));

var mockAuditCounterInc = vi.hoisted(() => vi.fn());
var mockGetAuditCounter = vi.hoisted(() => vi.fn());
vi.mock('../../../prometheus/audit.js', () => ({
  getAuditCounter: mockGetAuditCounter,
}));

var mockEmitRolledBack = vi.hoisted(() => vi.fn());
var mockEmitRollbackFailed = vi.hoisted(() => vi.fn());
vi.mock('../../../event/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../event/index.js')>()),
  emitContainerRolledBack: mockEmitRolledBack,
  emitContainerRollbackFailed: mockEmitRollbackFailed,
}));

function createMockLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

// `imageInspect` stands in for dockerApi.getImage(ref).inspect(): a resolving
// one is the backup image on the host; a rejecting one simulates a missing image.
function createMockDockerApi(
  inspectResult,
  imageInspect = vi.fn().mockResolvedValue({ Id: 'sha256:previous' }),
) {
  return {
    getContainer: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Image: 'sha256:failed', ...inspectResult }),
    }),
    getImage: vi.fn().mockReturnValue({ inspect: imageInspect }),
  } as Record<string, any>;
}

function createImageNotOnHostInspect() {
  return vi.fn().mockRejectedValue(Object.assign(new Error('no such image'), { statusCode: 404 }));
}

// The watcher-discovered container the update ran against. Its own id is the
// container the update replaced, which is why the monitor has to carry the
// replacement's id separately.
function createMonitoredContainer(overrides = {}) {
  return {
    id: 'container-000',
    name: 'test-container',
    watcher: 'local',
    labels: {
      'dd.compose.file': '/opt/drydock/stack.yml',
      'com.docker.compose.service': 'web',
    },
    image: {
      id: 'sha256:previous',
      registry: { name: 'hub' },
      name: 'test-image',
      tag: { value: '2.0.0' },
    },
    updateKind: { kind: 'tag', remoteValue: '2.0.0' },
    ...overrides,
  };
}

function createMockTriggerInstance() {
  return {
    pullRollbackImage: vi.fn().mockResolvedValue(undefined),
    getCurrentContainer: vi.fn().mockResolvedValue({
      inspect: vi.fn(),
      stop: vi.fn(),
      remove: vi.fn(),
      start: vi.fn(),
    }),
    inspectContainer: vi.fn().mockResolvedValue({
      Name: '/test-container',
      Id: 'container-123',
      State: { Running: true },
      Config: {},
      HostConfig: {},
      NetworkSettings: { Networks: {} },
    }),
    stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
    recreateContainer: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mockGetAuditCounter.mockReturnValue({ inc: mockAuditCounterInc });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HealthMonitor', () => {
  test('should stop monitoring with warning when container has no HEALTHCHECK', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true },
    });

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('has no HEALTHCHECK defined'));

    abortController.abort();
  });

  test('reports an inspect failure at window end instead of claiming healthy', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({});
    dockerApi.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('socket hang up')),
    });

    startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 30000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    await vi.advanceTimersByTimeAsync(30000);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be inspected at the end of the window (socket hang up)'),
    );
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('container is healthy'));
  });

  test('reports that no health status was seen when the window ends before any poll', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'healthy' } },
    });

    startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 5000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('container never reported a health status'),
    );
  });

  test('should stop monitoring after window expires when container stays healthy', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'healthy' } },
    });

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 30000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    // Advance through all intervals
    await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(10000);

    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('window expired'));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('container is healthy'));
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('unhealthy'));

    abortController.abort();
  });

  test('should close the window without a rollback when the healthcheck is still starting', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'starting' } },
    });

    startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 30000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(30000);

    const inspect = dockerApi.getContainer.mock.results[0].value.inspect;
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('container is still starting'));
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('container is healthy'));
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();

    // The window is closed, so the poll has stopped.
    await vi.advanceTimersByTimeAsync(30000);
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  test('should treat a non-string health status as not unhealthy and keep polling', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 42 } },
    });

    startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 30000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(30000);

    const inspect = dockerApi.getContainer.mock.results[0].value.inspect;
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
  });

  test('should poll through the whole window when every inspect fails, then close it without a rollback', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var inspect = vi.fn().mockRejectedValue(new Error('connection refused'));

    startHealthMonitor({
      dockerApi: {
        listContainers: async () => [],
        getContainer: vi.fn().mockReturnValue({ inspect }),
      },
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 30000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(30000);

    expect(inspect).toHaveBeenCalledTimes(3);
    // Three failed polls plus the window-end report of the real outcome.
    expect(log.warn).toHaveBeenCalledTimes(4);
    expect(log.warn).toHaveBeenCalledWith(
      'Error inspecting container test-container during health monitoring: connection refused',
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be inspected at the end of the window'),
    );
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30000);
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  test('should trigger rollback when container becomes unhealthy', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();

    // First poll: healthy, second poll: unhealthy
    var pollCount = 0;
    var dockerApi = createMockDockerApi({});
    dockerApi.getContainer.mockReturnValue({
      inspect: vi.fn().mockImplementation(async () => {
        pollCount++;
        if (pollCount === 1) {
          return {
            Image: 'sha256:failed',
            State: { Running: true, Health: { Status: 'healthy' } },
          };
        }
        return {
          Image: 'sha256:failed',
          State: { Running: true, Health: { Status: 'unhealthy' } },
        };
      }),
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    // First poll: healthy
    await vi.advanceTimersByTimeAsync(10000);
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('unhealthy'));

    // Second poll: unhealthy
    await vi.advanceTimersByTimeAsync(10000);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('became unhealthy'));

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
      dockerApi,
      expect.anything(),
      'registry/test-image:1.0.0',
      expect.objectContaining({ id: 'container-123', name: 'test-container' }),
      log,
      undefined,
      undefined,
    );

    abortController.abort();
  });

  test('should repoint shared-namespace dependents to the restored container after auto-rollback', async () => {
    var log = createMockLog();
    var triggerInstance = {
      ...createMockTriggerInstance(),
      recreateSharedNamespaceDependents: vi.fn().mockResolvedValue([]),
    };
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });
    await vi.advanceTimersByTimeAsync(10000);

    expect(triggerInstance.recreateSharedNamespaceDependents).toHaveBeenCalledWith(
      dockerApi,
      'container-123',
      'test-container',
      log,
      {
        container: expect.objectContaining({ id: 'container-123' }),
        record: expect.objectContaining({ sharers: expect.any(Map) }),
        restored: true,
      },
    );

    abortController.abort();
  });

  test('should read shared-namespace containers before it stops the container', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });
    var listContainers = vi.fn().mockResolvedValue([]);
    dockerApi.listContainers = listContainers;
    triggerInstance.recreateSharedNamespaceDependents = vi.fn().mockResolvedValue([]);
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });
    await vi.advanceTimersByTimeAsync(10000);

    expect(listContainers.mock.invocationCallOrder[0]).toBeLessThan(
      triggerInstance.stopAndRemoveContainer.mock.invocationCallOrder[0],
    );
    expect(triggerInstance.recreateSharedNamespaceDependents.mock.calls[0][4]).toMatchObject({
      record: { sharers: expect.any(Map) },
    });

    abortController.abort();
  });

  test('should create audit entry on successful auto-rollback', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        containerName: 'test-container',
        fromVersion: '2.0.0',
        toVersion: '1.0.0',
        status: 'success',
        details: 'Automatic rollback triggered by health check failure',
      }),
    );
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'auto-rollback' });

    abortController.abort();
  });

  test('should use correct backup image for rollback', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-latest',
        containerId: 'container-123',
        containerName: 'test-container',
        containerIdentityKey: '::watcher-a::test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'v3.2.1',
        imageDigest: 'sha256:old',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
      {
        id: 'backup-older',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'v3.1.0',
        timestamp: new Date(Date.now() - 86400000).toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: 'v3.3.0',
      backupImageDigest: 'sha256:fallback',
      backupScope: {
        containerName: 'test-container',
        containerIdentityKey: '::watcher-a::test-container',
      },
      window: 300000,
      interval: 5000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(mockGetBackupsByName).toHaveBeenCalledWith({
      containerName: 'test-container',
      containerIdentityKey: '::watcher-a::test-container',
    });
    // Should use the most recent backup (first in array) pinned to its stored digest.
    expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
      dockerApi,
      expect.anything(),
      'myregistry/myapp:v3.2.1@sha256:old',
      expect.anything(),
      log,
      undefined,
      undefined,
    );

    abortController.abort();
  });

  test('should use the propagated pre-update digest when a legacy backup has no digest', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'legacy-backup',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'latest',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: 'latest',
      backupImageDigest: 'sha256:old',
      backupScope: {
        containerName: 'test-container',
        containerIdentityKey: '::watcher-a::test-container',
      },
      window: 300000,
      interval: 5000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
      dockerApi,
      expect.anything(),
      'myregistry/myapp:latest@sha256:old',
      expect.anything(),
      log,
      undefined,
      undefined,
    );

    abortController.abort();
  });

  // Auto-rollback used to fall back to the mutable tag on any legacy backup
  // regardless of policy. It now resolves through resolveRollbackImageReference,
  // the same helper the manual rollback API uses, so it inherits the
  // required/optional/disabled identity-binding policy (DR-59).
  test('should refuse auto-rollback under a required identity policy when no digest can be established', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.bindPulledImageIdentity = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'Unable to bind security gate to the pulled image for test-container: no matching digest',
        ),
      );
    triggerInstance.getRollbackIdentityBindingPolicy = vi.fn().mockReturnValue('required');
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'v3.1.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: 'v3.3.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 5000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    // A required policy that cannot establish a digest refuses the rollback
    // rather than deploying the mutable tag; nothing destructive runs.
    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Auto-rollback failed for container test-container'),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
        details: expect.stringContaining('Cannot roll back'),
      }),
    );

    abortController.abort();
  });

  test('should pin auto-rollback to the digest the identity binder resolves', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.bindPulledImageIdentity = vi
      .fn()
      .mockResolvedValue({ imageIdentity: 'myregistry/myapp:v3.1.0@sha256:resolved' });
    triggerInstance.getRollbackIdentityBindingPolicy = vi.fn().mockReturnValue('required');
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'v3.1.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: 'v3.3.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 5000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
      dockerApi,
      expect.anything(),
      'myregistry/myapp:v3.1.0@sha256:resolved',
      expect.anything(),
      log,
      undefined,
      undefined,
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );

    abortController.abort();
  });

  test('should fall back to the mutable tag when the identity binder cannot bind under a non-required policy', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.bindPulledImageIdentity = vi.fn().mockResolvedValue({ skipSecurityGate: true });
    triggerInstance.getRollbackIdentityBindingPolicy = vi.fn().mockReturnValue('optional');
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'myregistry/myapp',
        imageTag: 'v3.1.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: 'v3.3.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 5000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
      dockerApi,
      expect.anything(),
      'myregistry/myapp:v3.1.0',
      expect.anything(),
      log,
      undefined,
      undefined,
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'No digest could be established for the rollback of myregistry/myapp:v3.1.0',
      ),
    );

    abortController.abort();
  });

  test('should respect custom window and interval', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'healthy' } },
    });

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 20000,
      interval: 5000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    // At 5s: first poll
    await vi.advanceTimersByTimeAsync(5000);
    expect(dockerApi.getContainer).toHaveBeenCalledTimes(1);

    // At 10s: second poll
    await vi.advanceTimersByTimeAsync(5000);
    expect(dockerApi.getContainer).toHaveBeenCalledTimes(2);

    // At 15s: third poll
    await vi.advanceTimersByTimeAsync(5000);
    expect(dockerApi.getContainer).toHaveBeenCalledTimes(3);

    // At 20s: window expires
    await vi.advanceTimersByTimeAsync(5000);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('window expired'));

    abortController.abort();
  });

  test('should stop monitoring when aborted via AbortController', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'healthy' } },
    });

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);
    expect(dockerApi.getContainer).toHaveBeenCalledTimes(1);

    // Abort monitoring
    abortController.abort();

    // Further time advances should not trigger additional polls
    await vi.advanceTimersByTimeAsync(10000);
    expect(dockerApi.getContainer).toHaveBeenCalledTimes(1);
  });

  test('should no-op poll and window callbacks after abort', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'healthy' } },
    });
    var triggerInstance = createMockTriggerInstance();

    var intervalCallback;
    var windowCallback;
    var intervalHandle = Symbol('interval');
    var timeoutHandle = Symbol('timeout');

    var setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((fn) => {
      intervalCallback = fn;
      return intervalHandle as ReturnType<typeof setInterval>;
    });
    var setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn) => {
      windowCallback = fn;
      return timeoutHandle as ReturnType<typeof setTimeout>;
    });
    var clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
    var clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    abortController.abort();
    await intervalCallback();
    windowCallback();

    expect(dockerApi.getContainer).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('window expired'));
    expect(clearIntervalSpy).toHaveBeenCalledWith(intervalHandle);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutHandle);

    setIntervalSpy.mockRestore();
    setTimeoutSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  test('should warn when no backups found for auto-rollback', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No backups found'));
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();

    abortController.abort();
  });

  test('should warn when current container is missing during auto-rollback', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.getCurrentContainer.mockResolvedValue(undefined);
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('not found'));
    expect(triggerInstance.inspectContainer).not.toHaveBeenCalled();
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();

    abortController.abort();
  });

  test('should handle inspect error gracefully during health check', async () => {
    var log = createMockLog();
    var dockerApi = {
      listContainers: async () => [],
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('connection refused')),
      }),
    };

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Error inspecting container'));

    abortController.abort();
  });

  test('should create error audit entry when rollback fails', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.stopAndRemoveContainer.mockRejectedValue(new Error('stop failed'));

    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
        details: expect.stringContaining('stop failed'),
      }),
    );
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'auto-rollback' });

    abortController.abort();
  });

  test('should succeed when audit counter is unavailable during rollback success', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetAuditCounter.mockReturnValue(undefined);
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'success',
      }),
    );
    expect(mockAuditCounterInc).not.toHaveBeenCalled();

    abortController.abort();
  });

  test('should record rollback error when audit counter is unavailable', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.stopAndRemoveContainer.mockRejectedValue(new Error('stop failed'));
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetAuditCounter.mockReturnValue(undefined);
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
      }),
    );
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Auto-rollback failed'));
    expect(mockAuditCounterInc).not.toHaveBeenCalled();

    abortController.abort();
  });

  test('should clean up an orphaned candidate attached to a recreateContainer failure', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var orphanCandidate = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    var connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    triggerInstance.recreateContainer.mockRejectedValue(connectError);
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(orphanCandidate.stop).toHaveBeenCalledTimes(1);
    expect(orphanCandidate.remove).toHaveBeenCalledWith({ force: true });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Auto-rollback failed'));

    abortController.abort();
  });

  test('should warn but still record rollback error when orphaned-candidate cleanup itself fails', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var orphanCandidate = {
      stop: vi.fn().mockRejectedValue(new Error('stop exploded')),
      remove: vi.fn().mockRejectedValue('remove exploded as string'),
    };
    var connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    triggerInstance.recreateContainer.mockRejectedValue(connectError);
    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to stop orphaned replacement container test-container (stop exploded)',
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to remove orphaned replacement container test-container (remove exploded as string)',
    );
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Auto-rollback failed'));

    abortController.abort();
  });

  test('an unverifiable signing label stops rollback before the current container is removed', async () => {
    const log = createMockLog();
    const realDocker = new Docker();
    const stop = vi.spyOn(realDocker, 'stopContainer').mockResolvedValue(undefined);
    const remove = vi.spyOn(realDocker, 'removeContainer').mockResolvedValue(undefined);
    const triggerInstance = createMockTriggerInstance();
    triggerInstance.inspectContainer.mockResolvedValue({
      Name: '/test-container',
      Id: 'container-123',
      Image: 'sha256:current',
      State: { Running: true },
      Config: { Labels: { 'dd.security.cosign.issuer': 'https://issuer.example' } },
      HostConfig: {},
      NetworkSettings: { Networks: {} },
    });
    triggerInstance.stopAndRemoveContainer = vi.fn(
      realDocker.stopAndRemoveContainer.bind(realDocker),
    );
    triggerInstance.recreateContainer = vi.fn(realDocker.recreateContainer.bind(realDocker));
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);
    const abortController = startHealthMonitor({
      dockerApi: createMockDockerApi({ State: { Running: true, Health: { Status: 'unhealthy' } } }),
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Cannot verify the source'));
    expect(stop).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    abortController.abort();
  });

  test('recovers the orphan through the REAL Docker.recreateContainer create-then-start path when start fails', async () => {
    var log = createMockLog();
    var realDocker = new Docker();
    const prepareRuntimeConfig = vi.spyOn(
      realDocker.runtimeConfigManager,
      'getCloneRuntimeConfigOptions',
    );
    vi.spyOn(realDocker, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(realDocker, 'removeContainer').mockResolvedValue(undefined);
    vi.spyOn(realDocker, 'cloneContainer').mockReturnValue({ Name: '/test-container' });

    var newContainerHandle = {
      start: vi.fn().mockRejectedValue(new Error('start failed: denied by socket proxy')),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    var dockerApi = createMockDockerApi(
      { State: { Running: true, Health: { Status: 'unhealthy' } } },
      vi.fn().mockResolvedValue({ Id: 'sha256:previous' }),
    );
    dockerApi.createContainer = vi.fn().mockResolvedValue(newContainerHandle);

    var triggerInstance = createMockTriggerInstance();
    triggerInstance.stopAndRemoveContainer = vi.fn(
      realDocker.stopAndRemoveContainer.bind(realDocker),
    );
    triggerInstance.recreateContainer = realDocker.recreateContainer.bind(realDocker);

    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-123',
        containerName: 'test-container',
        imageName: 'registry/test-image',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    expect(prepareRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(dockerApi.createContainer).toHaveBeenCalledTimes(1);
    expect(newContainerHandle.start).toHaveBeenCalledTimes(1);
    expect(newContainerHandle.stop).toHaveBeenCalledTimes(1);
    expect(newContainerHandle.remove).toHaveBeenCalledWith({ force: true });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Auto-rollback failed'));

    abortController.abort();
  });

  test('rolls back through the REAL Dockercompose.recreateContainer, which resolves its service from the container', async () => {
    var log = createMockLog();
    var dockerApi = createMockDockerApi(
      { Id: 'container-123', State: { Running: true, Health: { Status: 'unhealthy' } } },
      // Backup image gone from the host, which is the only state where the
      // rollback still has a pull to do.
      createImageNotOnHostInspect(),
    );
    const resyncRecreatedContainer = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getImageFullName: (image, tag) => `${image.name}:${tag}`,
          getAuthPull: vi.fn().mockResolvedValue({ username: 'u', password: 'p' }),
        },
      },
      watcher: { 'docker.local': { dockerApi, resyncRecreatedContainer } },
    });
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-000',
        containerName: 'test-container',
        imageName: 'library/nginx',
        imageTag: '1.0.0',
        imageDigest: 'sha256:kept',
        timestamp: new Date().toISOString(),
        triggerName: 'dockercompose.default',
      },
    ]);

    var composeTrigger = new Dockercompose();
    composeTrigger.postStartLivenessGraceMs = 0;
    var pullImageSpy = vi.spyOn(composeTrigger, 'pullImage').mockResolvedValue(undefined);
    composeTrigger.log = { ...createMockLog(), child: vi.fn().mockReturnThis() } as any;
    composeTrigger.configuration = {
      dryrun: false,
      backup: false,
      composeFileLabel: 'dd.compose.file',
    } as any;
    vi.spyOn(composeTrigger, 'resolveComposeServiceContext').mockResolvedValue({
      composeFile: '/opt/drydock/stack.yml',
      composeFiles: ['/opt/drydock/stack.yml'],
      service: 'web',
    } as any);
    var mutateComposeFileSpy = vi
      .spyOn(composeTrigger, 'mutateComposeFile')
      .mockResolvedValue({} as any);
    var refreshSpy = vi
      .spyOn(composeTrigger as any, 'refreshComposeServiceWithDockerApi')
      .mockResolvedValue(undefined);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance: composeTrigger,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    // An { id, name } stand-in threw a TypeError on container.image.registry
    // before the compose file was ever read, and the failure only showed up as
    // an auto-rollback error audit row.
    expect(log.error).not.toHaveBeenCalled();
    // The compose recreate runs with skipPull, so the backup image only ever
    // reaches the host because the monitor pulled it first (DR-110).
    expect(pullImageSpy).toHaveBeenCalledWith(
      dockerApi,
      { username: 'u', password: 'p' },
      'library/nginx:1.0.0@sha256:kept',
      log,
    );
    expect(resyncRecreatedContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123', name: 'test-container' }),
    );
    expect(mutateComposeFileSpy).toHaveBeenCalledWith(
      '/opt/drydock/stack.yml',
      expect.any(Function),
      expect.anything(),
    );
    expect(refreshSpy).toHaveBeenCalledWith(
      '/opt/drydock/stack.yml',
      'web',
      expect.objectContaining({ id: 'container-123', name: 'test-container' }),
      expect.objectContaining({
        runtimeContext: {
          newImage: 'library/nginx:1.0.0@sha256:kept',
          // The rollback is caller-pinned regardless of whether the backup
          // reference carries a digest: selectPulledRepoDigest matches a
          // digest-pinned pull off the reference itself, so nothing here
          // needs to re-parse and hand back the digest (DR-64).
          preferredDigest: null,
        },
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );

    abortController.abort();
  });

  test.each([
    ['digest-pinned', 'sha256:kept', 'library/nginx:1.0.0@sha256:kept'],
    ['tag-only', undefined, 'library/nginx:1.0.0'],
  ])(
    'rolls back from a retained %s backup without reaching the registry',
    async (_kind, imageDigest, reference) => {
      var log = createMockLog();
      var dockerApi = createMockDockerApi(
        { Id: 'container-123', State: { Running: true, Health: { Status: 'unhealthy' } } },
        vi.fn().mockResolvedValue({ Id: 'sha256:previous' }),
      );
      // Airgapped host, or a Docker Hub anonymous 429: anything that touches the
      // registry fails. The retained backup image is all this rollback needs.
      var getAuthPull = vi.fn().mockRejectedValue(new Error('registry unreachable'));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getImageFullName: (image, tag) => `${image.name}:${tag}`,
            getAuthPull,
          },
        },
        watcher: { 'docker.local': { dockerApi } },
      });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'backup-1',
          containerId: 'container-000',
          containerName: 'test-container',
          imageName: 'library/nginx',
          imageTag: '1.0.0',
          imageDigest,
          timestamp: new Date().toISOString(),
          triggerName: 'dockercompose.default',
        },
      ]);

      var composeTrigger = new Dockercompose();
      composeTrigger.postStartLivenessGraceMs = 0;
      vi.spyOn(composeTrigger, 'bindPulledImageIdentity').mockResolvedValue({});
      var pullImageSpy = vi.spyOn(composeTrigger, 'pullImage').mockResolvedValue(undefined);
      composeTrigger.log = { ...createMockLog(), child: vi.fn().mockReturnThis() } as any;
      composeTrigger.configuration = {
        dryrun: false,
        backup: false,
        composeFileLabel: 'dd.compose.file',
      } as any;
      vi.spyOn(composeTrigger, 'resolveComposeServiceContext').mockResolvedValue({
        composeFile: '/opt/drydock/stack.yml',
        composeFiles: ['/opt/drydock/stack.yml'],
        service: 'web',
      } as any);
      vi.spyOn(composeTrigger, 'mutateComposeFile').mockResolvedValue({} as any);
      var refreshSpy = vi
        .spyOn(composeTrigger as any, 'refreshComposeServiceWithDockerApi')
        .mockResolvedValue(undefined);

      var abortController = startHealthMonitor({
        dockerApi,
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 300000,
        interval: 10000,
        triggerInstance: composeTrigger,
        log,
      });

      await vi.advanceTimersByTimeAsync(10000);

      // Prune retains the backup image, so the pull that DR-110 added is
      // redundant in exactly the case where it fails. Skipping it keeps the
      // offline rollback working, and the credential lookup has to sit behind
      // the same check because it is a network call of its own.
      expect(dockerApi.getImage).toHaveBeenCalledWith(reference);
      expect(pullImageSpy).not.toHaveBeenCalled();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining(`Backup image ${reference} is already on the host`),
      );
      expect(refreshSpy).toHaveBeenCalledWith(
        '/opt/drydock/stack.yml',
        'web',
        expect.objectContaining({ id: 'container-123', name: 'test-container' }),
        expect.objectContaining({
          runtimeContext: {
            newImage: reference,
            ...(imageDigest ? {} : { pulledImageId: 'sha256:previous' }),
            preferredDigest: null,
          },
        }),
      );
      expect(log.error).not.toHaveBeenCalled();
      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
      );

      abortController.abort();
    },
  );

  test('should pull the digest-pinned backup reference before any destructive step', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    var callOrder: string[] = [];
    triggerInstance.pullRollbackImage.mockImplementation(async () => {
      callOrder.push('pullRollbackImage');
    });
    triggerInstance.getCurrentContainer.mockImplementation(async () => {
      callOrder.push('getCurrentContainer');
      return { inspect: vi.fn() };
    });
    triggerInstance.stopAndRemoveContainer.mockImplementation(async () => {
      callOrder.push('stopAndRemoveContainer');
    });
    triggerInstance.recreateContainer.mockImplementation(async () => {
      callOrder.push('recreateContainer');
    });
    triggerInstance.inspectContainer.mockResolvedValue({
      Name: '/test-container',
      Id: 'container-123',
      State: { Running: true },
      Config: {},
      HostConfig: {},
      NetworkSettings: { Networks: {} },
    });

    var dockerApi = createMockDockerApi(
      { State: { Running: true, Health: { Status: 'unhealthy' } } },
      // The api the monitor hands to the trigger reports the backup image as
      // gone, so this is the ordering on the path that still pulls; the trigger
      // skips the pull outright when the image is already on the host.
      createImageNotOnHostInspect(),
    );
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-000',
        containerName: 'test-container',
        imageName: 'library/nginx',
        imageTag: '1.0.0',
        imageDigest: 'sha256:kept',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var containerRef = createMonitoredContainer();
    var abortController = startHealthMonitor({
      dockerApi,
      container: containerRef,
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    // The retained image is pulled by digest, not by the tag a registry retag
    // could have moved since the backup was written.
    expect(triggerInstance.pullRollbackImage).toHaveBeenCalledWith(
      dockerApi,
      'library/nginx:1.0.0@sha256:kept',
      expect.objectContaining({ id: 'container-123', name: 'test-container' }),
      log,
    );
    expect(callOrder).toEqual([
      'pullRollbackImage',
      'getCurrentContainer',
      'stopAndRemoveContainer',
      'recreateContainer',
      // The restored container is looked up again to confirm it is running.
      'getCurrentContainer',
    ]);
    expect(log.error).not.toHaveBeenCalled();

    abortController.abort();
  });

  test('should leave the running container alone when the backup image cannot be pulled', async () => {
    var log = createMockLog();
    var triggerInstance = createMockTriggerInstance();
    triggerInstance.pullRollbackImage.mockRejectedValue(
      new Error(
        'Backup image library/nginx:1.0.0 is neither on the host nor pullable: (HTTP code 404) no such image: library/nginx:1.0.0 not found',
      ),
    );

    var dockerApi = createMockDockerApi({
      State: { Running: true, Health: { Status: 'unhealthy' } },
    });
    mockGetBackupsByName.mockReturnValue([
      {
        id: 'backup-1',
        containerId: 'container-000',
        containerName: 'test-container',
        imageName: 'library/nginx',
        imageTag: '1.0.0',
        timestamp: new Date().toISOString(),
        triggerName: 'docker.update',
      },
    ]);

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 10000,
      triggerInstance,
      log,
    });

    await vi.advanceTimersByTimeAsync(10000);

    // A missing backup image is a refusal, not a half-done rollback: nothing
    // past the pull runs, so the unhealthy-but-running container is still
    // there for the operator to deal with (DR-110).
    expect(triggerInstance.getCurrentContainer).not.toHaveBeenCalled();
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Auto-rollback failed for container test-container'),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
        details: expect.stringContaining('neither on the host nor pullable'),
      }),
    );

    abortController.abort();
  });

  test('should prevent overlapping health checks when previous check is still in flight', async () => {
    const log = createMockLog();
    let inspectCallCount = 0;
    let resolveInspect: (() => void) | undefined;

    // First inspect hangs until we resolve it; second resolves immediately
    const dockerApi = {
      listContainers: async () => [],
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockImplementation(() => {
          inspectCallCount++;
          if (inspectCallCount === 1) {
            return new Promise((resolve) => {
              resolveInspect = () =>
                resolve({ State: { Running: true, Health: { Status: 'healthy' } } });
            });
          }
          return Promise.resolve({ State: { Running: true, Health: { Status: 'healthy' } } });
        }),
      }),
    };

    var abortController = startHealthMonitor({
      dockerApi,
      container: createMonitoredContainer(),
      containerId: 'container-123',
      containerName: 'test-container',
      backupImageTag: '1.0.0',
      backupScope: { containerName: 'test-container' },
      window: 300000,
      interval: 5000,
      triggerInstance: createMockTriggerInstance(),
      log,
    });

    // First interval fires — inspect starts but hangs
    await vi.advanceTimersByTimeAsync(5000);
    expect(inspectCallCount).toBe(1);

    // Second interval fires while first is still in-flight — should be skipped
    await vi.advanceTimersByTimeAsync(5000);
    expect(inspectCallCount).toBe(1);

    // Third interval fires while first is still in-flight — should also be skipped
    await vi.advanceTimersByTimeAsync(5000);
    expect(inspectCallCount).toBe(1);

    // Resolve the first inspect
    if (resolveInspect) resolveInspect();
    await vi.advanceTimersByTimeAsync(0);

    // Fourth interval fires — first is done, so this should proceed
    await vi.advanceTimersByTimeAsync(5000);
    expect(inspectCallCount).toBe(2);

    abortController.abort();
  });

  describe('liveness mode (no HEALTHCHECK)', () => {
    const backup = {
      id: 'backup-1',
      containerId: 'container-123',
      containerName: 'test-container',
      imageName: 'registry/test-image',
      imageTag: '1.0.0',
      timestamp: new Date().toISOString(),
      triggerName: 'docker.update',
    };

    function startLiveness(inspectResults: Record<string, unknown>[], overrides = {}) {
      const log = createMockLog();
      const triggerInstance = createMockTriggerInstance();
      const inspect = vi.fn();
      for (const result of inspectResults.slice(0, -1)) {
        inspect.mockResolvedValueOnce({ Image: 'sha256:failed', ...result });
      }
      inspect.mockResolvedValue({
        Image: 'sha256:failed',
        ...inspectResults[inspectResults.length - 1],
      });
      const dockerApi = createMockDockerApi({});
      dockerApi.getContainer.mockReturnValue({ inspect });
      mockGetBackupsByName.mockReturnValue([backup]);
      const abortController = startHealthMonitor({
        dockerApi,
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 60_000,
        interval: 10_000,
        mode: 'liveness',
        baselineRestartCount: 0,
        triggerInstance,
        log,
        ...overrides,
      });
      return { log, triggerInstance, abortController };
    }

    test('rolls back and audits when the container exits inside the window', async () => {
      const { log, triggerInstance, abortController } = startLiveness([
        { RestartCount: 0, State: { Running: true } },
        { RestartCount: 0, State: { Running: false, ExitCode: 137 } },
      ]);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('exited with exit code 137'));
      expect(triggerInstance.recreateContainer).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'registry/test-image:1.0.0',
        expect.objectContaining({ id: 'container-123' }),
        log,
        undefined,
        undefined,
      );
      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'auto-rollback',
          status: 'success',
          details: expect.stringContaining('liveness failure'),
        }),
      );
      abortController.abort();
    });

    test('rolls back when the restart count rises above the baseline', async () => {
      const { log, triggerInstance, abortController } = startLiveness(
        [{ RestartCount: 3, State: { Running: true } }],
        { baselineRestartCount: 2 },
      );

      await vi.advanceTimersByTimeAsync(10_000);

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('restart count 2 -> 3'));
      expect(triggerInstance.recreateContainer).toHaveBeenCalled();
      abortController.abort();
    });

    test.each([false, true])(
      'ignores a restart that rejoins a restarted owner (before first poll: %s)',
      async (beforeFirstPoll) => {
        const ownerBefore = '2026-01-01T00:00:00Z';
        const sharerBefore = '2026-01-01T00:00:01Z';
        const ownerAfter = '2026-01-01T00:00:10Z';
        const sharerAfter = '2026-01-01T00:00:11Z';
        const ownerInspect = vi.fn().mockResolvedValue({
          Name: '/vpn',
          State: { Running: true, StartedAt: ownerBefore },
        });
        const sharerInspect = vi.fn();
        const hostConfig = { PidMode: 'container:vpn' };
        const reportSharer = (RestartCount: number, StartedAt: string) =>
          sharerInspect.mockResolvedValue({
            HostConfig: hostConfig,
            RestartCount,
            State: { Running: true, StartedAt },
          });
        reportSharer(0, sharerBefore);
        const dockerApi = {
          listContainers: async () => [],
          getContainer: vi.fn((id: string) => ({
            inspect: id === 'vpn' ? ownerInspect : sharerInspect,
          })),
        };
        const { triggerInstance, abortController } = startLiveness([], {
          dockerApi,
          ...(beforeFirstPoll ? { baselineStartedAt: sharerBefore } : {}),
        });

        if (!beforeFirstPoll) {
          await vi.advanceTimersByTimeAsync(10_000);
        }
        ownerInspect.mockResolvedValue({
          Name: '/vpn',
          State: { Running: true, StartedAt: ownerAfter },
        });
        reportSharer(1, sharerAfter);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();

        reportSharer(2, '2026-01-01T00:00:12Z');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(triggerInstance.recreateContainer).toHaveBeenCalledTimes(1);
        abortController.abort();
      },
    );

    test('rolls back when the container was OOM-killed', async () => {
      const { log, triggerInstance, abortController } = startLiveness([
        { RestartCount: 0, State: { Running: true, OOMKilled: true } },
      ]);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('was OOM-killed'));
      expect(triggerInstance.recreateContainer).toHaveBeenCalled();
      abortController.abort();
    });

    test('keeps the update when the container stays up for the whole window', async () => {
      const { log, triggerInstance } = startLiveness([
        { RestartCount: 0, State: { Running: true } },
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining('Liveness watch window expired'),
      );
      expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });

    test('polls through the whole window when every inspect fails, then closes the window without a rollback', async () => {
      const inspect = vi.fn().mockRejectedValue(new Error('No such container'));
      const log = createMockLog();
      const triggerInstance = createMockTriggerInstance();
      mockGetBackupsByName.mockReturnValue([backup]);
      startHealthMonitor({
        dockerApi: {
          listContainers: async () => [],
          getContainer: vi.fn().mockReturnValue({ inspect }),
        },
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 60_000,
        interval: 10_000,
        mode: 'liveness',
        baselineRestartCount: 0,
        triggerInstance,
        log,
      });

      await vi.advanceTimersByTimeAsync(60_000);

      // Every tick before the window closed tried and failed to inspect.
      expect(inspect).toHaveBeenCalledTimes(6);
      // Six failed polls plus the window-end report of the real outcome.
      expect(log.warn).toHaveBeenCalledTimes(7);
      expect(log.warn).toHaveBeenCalledWith(
        'Error inspecting container test-container during health monitoring: No such container',
      );
      // Expiry closed the window and stopped the poll: nothing more is inspected.
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Liveness watch window expired'),
      );
      expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('stayed up'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(inspect).toHaveBeenCalledTimes(6);
      // The failing inspects never produced a verdict, so no rollback ran.
      expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
      expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });

    test('a failing inspect does not block a later poll from detecting the exit', async () => {
      const inspect = vi
        .fn()
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValue({
          Image: 'sha256:failed',
          RestartCount: 0,
          State: { Running: false, ExitCode: 1 },
        });
      const dockerApi = createMockDockerApi({});
      dockerApi.getContainer.mockReturnValue({ inspect });
      const log = createMockLog();
      const triggerInstance = createMockTriggerInstance();
      mockGetBackupsByName.mockReturnValue([backup]);
      const abortController = startHealthMonitor({
        dockerApi,
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 60_000,
        interval: 10_000,
        mode: 'liveness',
        baselineRestartCount: 0,
        triggerInstance,
        log,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('transient'));
      expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('exited with exit code 1'));
      expect(triggerInstance.recreateContainer).toHaveBeenCalled();
      abortController.abort();
    });

    test('keeps watching when the inspection carries no State', async () => {
      const { triggerInstance, abortController } = startLiveness([{}]);

      await vi.advanceTimersByTimeAsync(20_000);

      expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
      abortController.abort();
    });

    test('reports an exit without an exit code', async () => {
      const { log, triggerInstance, abortController } = startLiveness([
        { State: { Running: false } },
      ]);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(log.warn).toHaveBeenCalledWith(
        'Container test-container exited — initiating automatic rollback',
      );
      expect(triggerInstance.recreateContainer).toHaveBeenCalled();
      abortController.abort();
    });

    test('does not treat a missing Health state as the end of monitoring', async () => {
      const { log, abortController } = startLiveness([
        { RestartCount: 0, State: { Running: true } },
      ]);

      await vi.advanceTimersByTimeAsync(20_000);

      expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('no HEALTHCHECK'));
      abortController.abort();
    });
  });

  describe('rollback events', () => {
    const backup = {
      id: 'backup-1',
      containerId: 'container-123',
      containerName: 'test-container',
      imageName: 'registry/test-image',
      imageTag: '1.0.0',
      timestamp: new Date().toISOString(),
      triggerName: 'docker.update',
    };

    function startMonitor(inspectResult: unknown, triggerInstance = createMockTriggerInstance()) {
      const log = createMockLog();
      const abortController = startHealthMonitor({
        dockerApi: createMockDockerApi(inspectResult),
        container: createMonitoredContainer({ agent: 'edge-1' }),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 300000,
        interval: 10000,
        triggerInstance,
        log,
      });
      return { abortController, triggerInstance };
    }

    test('emits ContainerRolledBack with the window trigger once the previous version is back', async () => {
      mockGetBackupsByName.mockReturnValue([backup]);
      const { abortController } = startMonitor({
        State: { Running: true, Health: { Status: 'unhealthy' } },
      });

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockEmitRolledBack).toHaveBeenCalledTimes(1);
      expect(mockEmitRolledBack).toHaveBeenCalledWith({
        containerId: 'container-000',
        containerName: 'test-container',
        watcher: 'local',
        agent: 'edge-1',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        trigger: 'health-window',
        reason: 'the health check reported unhealthy',
        timestamp: expect.any(String),
      });
      expect(mockEmitRollbackFailed).not.toHaveBeenCalled();
      abortController.abort();
    });

    test('names the liveness failure in the reason', async () => {
      mockGetBackupsByName.mockReturnValue([backup]);
      const log = createMockLog();
      const livenessController = startHealthMonitor({
        dockerApi: createMockDockerApi({
          RestartCount: 0,
          State: { Running: false, ExitCode: 137 },
        }),
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'test-container' },
        window: 60_000,
        interval: 10_000,
        mode: 'liveness',
        baselineRestartCount: 0,
        triggerInstance: createMockTriggerInstance(),
        log,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(mockEmitRolledBack).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: 'health-window',
          reason: 'the container exited with exit code 137',
        }),
      );
      livenessController.abort();
    });

    test('emits ContainerRollbackFailed when the rollback throws and the new version stays', async () => {
      mockGetBackupsByName.mockReturnValue([backup]);
      const triggerInstance = createMockTriggerInstance();
      triggerInstance.stopAndRemoveContainer.mockRejectedValue(new Error('stop failed'));
      const { abortController } = startMonitor(
        { State: { Running: true, Health: { Status: 'unhealthy' } } },
        triggerInstance,
      );

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockEmitRollbackFailed).toHaveBeenCalledTimes(1);
      expect(mockEmitRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          containerId: 'container-000',
          containerName: 'test-container',
          fromVersion: '1.0.0',
          toVersion: '2.0.0',
          trigger: 'health-window',
          reason: 'stop failed',
        }),
      );
      expect(mockEmitRolledBack).not.toHaveBeenCalled();
      abortController.abort();
    });

    test('emits ContainerRollbackFailed with an empty restored version when the rollback fails before a backup is chosen', async () => {
      mockGetBackupsByName.mockImplementation(() => {
        throw new Error('backup store offline');
      });
      const { abortController } = startMonitor({
        State: { Running: true, Health: { Status: 'unhealthy' } },
      });

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockEmitRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          fromVersion: '',
          toVersion: '2.0.0',
          reason: 'backup store offline',
        }),
      );
      abortController.abort();
    });

    test('emits ContainerRollbackFailed when there is no backup to roll back to', async () => {
      mockGetBackupsByName.mockReturnValue([]);
      const { abortController } = startMonitor({
        State: { Running: true, Health: { Status: 'unhealthy' } },
      });

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockEmitRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          fromVersion: '',
          toVersion: '2.0.0',
          trigger: 'health-window',
          reason: 'no backup is available to roll back to',
        }),
      );
      expect(mockEmitRolledBack).not.toHaveBeenCalled();
      abortController.abort();
    });

    test('emits ContainerRollbackFailed when the container can no longer be found', async () => {
      mockGetBackupsByName.mockReturnValue([backup]);
      const triggerInstance = createMockTriggerInstance();
      triggerInstance.getCurrentContainer.mockResolvedValue(undefined);
      const { abortController } = startMonitor(
        { State: { Running: true, Health: { Status: 'unhealthy' } } },
        triggerInstance,
      );

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockEmitRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          fromVersion: '1.0.0',
          reason: 'the container could not be found to roll back',
        }),
      );
      abortController.abort();
    });
  });
});

describe('HealthMonitor inspect that never answers', () => {
  test.each(['health', 'liveness'] as const)(
    'records it as a failed inspect and polls again in %s mode',
    async (mode) => {
      const log = createMockLog();
      const inspect = vi
        .fn()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValue({ State: { Running: true, Health: { Status: 'healthy' } } });
      const dockerApi = {
        listContainers: async () => [],
        getContainer: vi.fn().mockReturnValue({ inspect }),
      };
      const controller = startHealthMonitor({
        dockerApi,
        container: createMonitoredContainer(),
        containerId: 'container-123',
        containerName: 'test-container',
        backupImageTag: '1.0.0',
        backupScope: { containerName: 'test-container' },
        window: 300000,
        interval: 10000,
        mode,
        triggerInstance: createMockTriggerInstance(),
        log,
      });

      await vi.advanceTimersByTimeAsync(40_000);

      expect(log.warn).toHaveBeenCalledWith(
        'Error inspecting container test-container during health monitoring: Inspect of container test-container did not answer within 30000ms',
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(inspect).toHaveBeenCalledTimes(2);
      controller.abort();
    },
  );
});
