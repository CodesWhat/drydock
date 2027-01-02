import { watch } from 'node:fs';
import { emitBatchUpdateCompleted, emitContainerUpdateFailed } from '../../../event/index.js';
import { getState } from '../../../registry/index.js';
import type { Database } from '../../../store/db/driver.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import Dockercompose from './Dockercompose.js';
import {
  makeCompose,
  makeContainer,
  makeDockerContainerHandle,
  setupDockercomposeTestContext,
} from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSelfUpdateStarting: vi.fn(),
  emitUpdateOperationChanged: vi.fn(),
}));

vi.mock('../../../model/container.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fullName: vi.fn((c) => `test_${c.name}`),
  };
});

vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));

vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual('../../../configuration/index.js');
  return { ...actual, getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }) };
});
vi.mock('../../../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: vi.fn().mockReturnValue(null) }));
vi.mock('../../../security/scan.js', () => ({
  scanImageForVulnerabilities: vi.fn(),
  verifyImageSignature: vi.fn(),
  generateImageSbom: vi.fn(),
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  scanImageWithDedup: vi.fn(),
}));
vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn().mockReturnValue([]),
  updateContainer: vi.fn(),
  cacheSecurityState: vi.fn(),
}));
vi.mock('../../hooks/HookRunner.js', () => ({ runHook: vi.fn() }));
vi.mock('../docker/HealthMonitor.js', () => ({ startHealthMonitor: vi.fn() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    watch: vi.fn(),
  };
});

vi.mock('../../../util/sleep.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      access: vi.fn().mockResolvedValue(undefined),
      copyFile: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      writeFile: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
    },
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
});

describe('Dockercompose compose restore operation records', () => {
  let trigger;
  let mockDockerApi;
  let db: Database | undefined;
  const composeFile = '/opt/drydock/test/stack.yml';
  const restoreFailureError =
    'runtime refresh failed (compose file restore failed: Failed to restore compose file ' +
    'mutations (/opt/drydock/test/stack.yml: compose restore write failed))';

  beforeEach(() => {
    ({ trigger, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
  });

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  /**
   * A runtime refresh that fails after the compose file was mutated, with the
   * restore write failing too. `rollbackSucceeds` picks whether the container
   * rollback recovers (operation ends `rolled-back`) or fails as well
   * (operation ends `failed` / `rollback-failed`).
   */
  function arrangeRestoreFailure({ rollbackSucceeds = true } = {}) {
    trigger.configuration.dryrun = false;
    const composeFileContent = ['services:', '  nginx:', '    image: nginx:1.0.0', ''].join('\n');
    const container = makeContainer({
      id: 'nginx-1',
      name: 'nginx',
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'nginx' },
    });

    let currentText = composeFileContent;
    vi.spyOn(trigger, 'getComposeFile').mockImplementation(async () => Buffer.from(currentText));
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(
      makeCompose({ nginx: { image: 'nginx:1.0.0' } }),
    );
    // First write is the compose mutation, second is the restore that fails.
    vi.spyOn(trigger, 'writeComposeFile')
      .mockImplementationOnce(async (_file, text) => {
        currentText = text;
      })
      .mockRejectedValueOnce(new Error('compose restore write failed'));
    vi.spyOn(trigger, 'pullImage').mockResolvedValue();
    vi.spyOn(trigger, 'stopContainer').mockResolvedValue();
    vi.spyOn(trigger, 'removeContainer').mockResolvedValue();
    // The replacement fails to start, then the old container gets its name back.
    vi.spyOn(trigger, 'createContainer').mockResolvedValueOnce({
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    } as never);
    if (!rollbackSucceeds) {
      const previous = makeDockerContainerHandle();
      previous.rename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('rename back failed'));
      mockDockerApi.getContainer.mockReturnValue(previous);
    }
    vi.spyOn(trigger, 'startContainer').mockRejectedValueOnce(new Error('runtime refresh failed'));
    vi.spyOn(trigger, 'maybeStartAutoRollbackMonitor').mockResolvedValue();

    return { container };
  }

  function runComposeUpdate(container, operationId: string) {
    return trigger
      .processComposeFile(composeFile, [container], undefined, {
        operationIds: new Map([['nginx-1', operationId]]),
      })
      .catch((error) => error);
  }

  function insertInProgressOperation(id: string) {
    updateOperationStore.insertOperation({
      id,
      containerName: 'nginx',
      containerId: 'nginx-1',
      status: 'in-progress',
      phase: 'prepare',
      batchId: 'batch-1',
      queuePosition: 1,
      queueTotal: 1,
    } as never);
  }

  test('a failed compose restore corrects an operation already terminalized as rolled-back', async () => {
    const { container } = arrangeRestoreFailure();
    insertInProgressOperation('op-nginx');

    const thrownError = await runComposeUpdate(container, 'op-nginx');

    expect(thrownError.message).toBe(restoreFailureError);
    expect(updateOperationStore.getOperationById('op-nginx')).toMatchObject({
      status: 'failed',
      phase: 'rollback-failed',
      rollbackReason: 'compose_runtime_refresh_failed',
      lastError: restoreFailureError,
      // The correction reopens the row, which clears the batch fields unless
      // they are carried across.
      batchId: 'batch-1',
      queuePosition: 1,
      queueTotal: 1,
    });
    expect(emitContainerUpdateFailed).toHaveBeenCalledTimes(2);
    expect(vi.mocked(emitContainerUpdateFailed).mock.calls[0][0]).toMatchObject({
      phase: 'rolled-back',
      error: 'runtime refresh failed',
      batchId: 'batch-1',
    });
    expect(vi.mocked(emitContainerUpdateFailed).mock.calls[1][0]).toMatchObject({
      phase: 'rollback-failed',
      error: restoreFailureError,
      batchId: 'batch-1',
    });
    // The batch completed once, when the rollback terminalized the row. The
    // correction re-terminalizes it, which must not complete the batch again.
    expect(emitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
  });

  test('an operation that already records a failed rollback is left alone', async () => {
    const { container } = arrangeRestoreFailure({ rollbackSucceeds: false });
    insertInProgressOperation('op-nginx');

    const thrownError = await runComposeUpdate(container, 'op-nginx');

    expect(thrownError.message).toBe(restoreFailureError);
    const operation = updateOperationStore.getOperationById('op-nginx');
    expect(operation).toMatchObject({ status: 'failed', phase: 'rollback-failed' });
    expect(operation?.lastError).not.toBe(restoreFailureError);
    // No second terminal event: the record already says the rollback failed.
    expect(emitContainerUpdateFailed).toHaveBeenCalledTimes(1);
  });

  test('an operation an agent had no row for is inserted and records the restore failure', async () => {
    const { container } = arrangeRestoreFailure();

    const thrownError = await runComposeUpdate(container, 'op-missing');

    expect(thrownError.message).toBe(restoreFailureError);
    expect(updateOperationStore.getOperationById('op-missing')).toMatchObject({
      status: 'failed',
      phase: 'rollback-failed',
      lastError: restoreFailureError,
    });
  });

  /**
   * A single-container update request carries a bare `operationId` that every
   * mapping in the compose batch resolves to, so the correction has to identify
   * the row by container rather than trust the id it was handed.
   */
  describe('under an operation id shared by every mapping', () => {
    const sharedRuntimeContext = { operationId: 'op-shared' };

    function makeReplicaMapping(id: string) {
      return {
        service: 'nginx',
        container: makeContainer({
          id,
          name: id,
          labels: { 'com.docker.compose.service': 'nginx' },
        }),
      };
    }

    function insertRolledBackOperation(overrides: Record<string, unknown>) {
      updateOperationStore.insertOperation({
        id: 'op-shared',
        containerName: 'nginx',
        containerId: 'nginx-2',
        status: 'rolled-back',
        phase: 'rolled-back',
        rollbackReason: 'compose_runtime_refresh_failed',
        lastError: 'runtime refresh failed',
        completedAt: new Date().toISOString(),
        ...overrides,
      } as never);
    }

    function correct() {
      trigger.correctRolledBackOperationsAfterComposeRestoreFailure(
        [makeReplicaMapping('nginx-1'), makeReplicaMapping('nginx-2')],
        sharedRuntimeContext,
        new Error(restoreFailureError),
      );
    }

    test('the record is matched to its own container rather than the first mapping', () => {
      // Two different operation ids for two different containers, so a match
      // that ignores container identity (first-mapping order or status alone)
      // is distinguishable from one that checks it. The first mapping's
      // operation ("op-1") is stamped with a containerId that belongs to
      // neither its own container (nginx-1) nor the container that is
      // actually corrected (nginx-2), so a container-identity-aware match
      // must leave it alone while still correcting "op-2".
      const perContainerRuntimeContext = {
        operationIds: new Map([
          ['nginx-1', 'op-1'],
          ['nginx-2', 'op-2'],
        ]),
      };
      updateOperationStore.insertOperation({
        id: 'op-1',
        containerName: 'nginx',
        containerId: 'redis-1',
        status: 'rolled-back',
        phase: 'rolled-back',
        rollbackReason: 'compose_runtime_refresh_failed',
        lastError: 'runtime refresh failed',
        completedAt: new Date().toISOString(),
      } as never);
      updateOperationStore.insertOperation({
        id: 'op-2',
        containerName: 'nginx',
        containerId: 'nginx-2',
        status: 'rolled-back',
        phase: 'rolled-back',
        rollbackReason: 'compose_runtime_refresh_failed',
        lastError: 'runtime refresh failed',
        completedAt: new Date().toISOString(),
      } as never);

      trigger.correctRolledBackOperationsAfterComposeRestoreFailure(
        [makeReplicaMapping('nginx-1'), makeReplicaMapping('nginx-2')],
        perContainerRuntimeContext,
        new Error(restoreFailureError),
      );

      expect(updateOperationStore.getOperationById('op-2')).toMatchObject({
        status: 'failed',
        phase: 'rollback-failed',
        lastError: restoreFailureError,
      });
      expect(updateOperationStore.getOperationById('op-1')).toMatchObject({
        status: 'rolled-back',
        phase: 'rolled-back',
        lastError: 'runtime refresh failed',
      });
    });

    test('a rollback this provider did not perform is left alone', () => {
      insertRolledBackOperation({ rollbackReason: 'health_check_failed' });

      correct();

      expect(updateOperationStore.getOperationById('op-shared')).toMatchObject({
        status: 'rolled-back',
        lastError: 'runtime refresh failed',
      });
      expect(emitContainerUpdateFailed).not.toHaveBeenCalled();
    });

    test('a self-update record is left alone', () => {
      insertRolledBackOperation({ kind: 'self-update' });

      correct();

      expect(updateOperationStore.getOperationById('op-shared')).toMatchObject({
        status: 'rolled-back',
        lastError: 'runtime refresh failed',
      });
    });

    test('a record for a container outside the batch is left alone', () => {
      insertRolledBackOperation({ containerId: 'redis-1' });

      correct();

      expect(updateOperationStore.getOperationById('op-shared')).toMatchObject({
        status: 'rolled-back',
        lastError: 'runtime refresh failed',
      });
    });
  });
});

describe('Dockercompose update operation record details', () => {
  let trigger;
  let db: Database | undefined;
  const composeCtx = (operationId?: string) => ({
    composeFile: '/opt/drydock/test/stack.yml',
    service: 'nginx',
    serviceDefinition: {},
    composeFileOnceApplied: false,
    ...(operationId ? { runtimeContext: { operationId } } : {}),
  });

  beforeEach(() => {
    ({ trigger } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    trigger.configuration.dryrun = false;
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
    vi.spyOn(trigger, 'maybeRunPerServiceComposeRefresh').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
  });

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function insertQueued(id: string, containerId: string, containerName: string) {
    updateOperationStore.insertOperation({
      id,
      containerName,
      containerId,
      status: 'queued',
      phase: 'queued',
    } as never);
  }

  test('fills triggerName, fromVersion, toVersion and targetImage like the docker action', async () => {
    insertQueued('op-1', 'nginx-1', 'nginx');
    const container = makeContainer({ id: 'nginx-1', name: 'nginx' });

    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      container,
      undefined,
      composeCtx('op-1'),
    );

    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({
      triggerName: trigger.getId(),
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      targetImage: 'nginx:1.1.0',
    });
  });

  test('falls back to the current tag when the update kind carries no values', async () => {
    insertQueued('op-1', 'nginx-1', 'nginx');
    const container = makeContainer({ id: 'nginx-1', name: 'nginx' });
    container.updateKind = { kind: 'digest' };

    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.0.0' },
      container,
      undefined,
      composeCtx('op-1'),
    );

    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({
      fromVersion: '1.0.0',
      toVersion: '1.0.0',
      targetImage: 'nginx:1.0.0',
    });
  });

  test('each service in a batch gets its own values', async () => {
    insertQueued('op-nginx', 'nginx-1', 'nginx');
    insertQueued('op-redis', 'redis-1', 'redis');
    const nginx = makeContainer({ id: 'nginx-1', name: 'nginx' });
    const redis = makeContainer({
      id: 'redis-1',
      name: 'redis',
      imageName: 'redis',
      tagValue: '7.0.0',
      remoteValue: '7.2.0',
    });
    const context = (operationIds: Record<string, string>) => ({
      ...composeCtx(),
      runtimeContext: { operationIds },
    });
    const operationIds = { 'nginx-1': 'op-nginx', 'redis-1': 'op-redis' };

    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      nginx,
      undefined,
      context(operationIds),
    );
    await trigger.performContainerUpdate({ newImage: 'redis:7.2.0' }, redis, undefined, {
      ...context(operationIds),
      service: 'redis',
    });

    expect(updateOperationStore.getOperationById('op-nginx')).toMatchObject({
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      targetImage: 'nginx:1.1.0',
    });
    expect(updateOperationStore.getOperationById('op-redis')).toMatchObject({
      triggerName: trigger.getId(),
      fromVersion: '7.0.0',
      toVersion: '7.2.0',
      targetImage: 'redis:7.2.0',
    });
  });

  test('leaves terminal, missing and unrequested operations alone', async () => {
    insertQueued('op-done', 'nginx-1', 'nginx');
    updateOperationStore.markOperationTerminal('op-done', { status: 'succeeded' });
    const container = makeContainer({ id: 'nginx-1', name: 'nginx' });
    const updateSpy = vi.spyOn(updateOperationStore, 'updateOperation');

    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      container,
      undefined,
      composeCtx('op-done'),
    );
    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      container,
      undefined,
      composeCtx('op-missing'),
    );
    await trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      container,
      undefined,
      composeCtx(),
    );
    await trigger.performContainerUpdate({}, container, undefined, composeCtx('op-done'));

    expect(updateSpy).not.toHaveBeenCalled();
    expect(updateOperationStore.getOperationById('op-done')?.targetImage).toBeUndefined();
  });
});

describe('Dockercompose updates cancelled while queued for the update semaphore', () => {
  let trigger;
  let db: Database | undefined;

  beforeEach(() => {
    ({ trigger } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    trigger.configuration.file = undefined;
    trigger.configuration.concurrency = 1;
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
  });

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function makeComposeContainer(id: string, composeFile: string) {
    updateOperationStore.insertOperation({
      id: `op-${id}`,
      containerName: id,
      containerId: id,
      status: 'queued',
      phase: 'queued',
    } as never);
    return { id, name: id, watcher: 'local', labels: { 'dd.compose.file': composeFile } };
  }

  test('skips a compose group cancelled while queued and releases the semaphore', async () => {
    const first = makeComposeContainer('first', '/opt/drydock/test/first.yml');
    const queued = makeComposeContainer('queued', '/opt/drydock/test/queued.yml');
    const third = makeComposeContainer('third', '/opt/drydock/test/third.yml');
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const processComposeFileSpy = vi
      .spyOn(trigger, 'processComposeFile')
      .mockImplementationOnce(async () => {
        await firstGate;
        return true;
      })
      .mockResolvedValue(true);

    const firstRun = trigger.triggerBatch([first], { operationId: 'op-first' });
    const queuedRun = trigger.triggerBatch([queued], { operationId: 'op-queued' });
    const thirdRun = trigger.triggerBatch([third], { operationId: 'op-third' });
    // Let every group reach the semaphore before the operator cancels.
    await vi.waitFor(() => expect(processComposeFileSpy).toHaveBeenCalledTimes(1));
    expect(updateOperationStore.requestOperationCancellation('op-queued')?.outcome).toBe(
      'cancelled',
    );
    releaseFirst();

    const results = await Promise.all([firstRun, queuedRun, thirdRun]);

    expect(results).toEqual([[true], [false], [true]]);
    expect(processComposeFileSpy.mock.calls.map(([, containers]) => containers)).toEqual([
      [first],
      [third],
    ]);
  });

  test('trigger() returns normally when its update was cancelled while queued', async () => {
    trigger.configuration.dryrun = false;
    const first = makeComposeContainer('first', '/opt/drydock/test/first.yml');
    const queued = {
      ...makeComposeContainer('queued', '/opt/drydock/test/queued.yml'),
      updateAvailable: true,
    };
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const processComposeFileSpy = vi
      .spyOn(trigger, 'processComposeFile')
      .mockImplementationOnce(async () => {
        await firstGate;
        return true;
      })
      .mockResolvedValue(true);

    const firstRun = trigger.triggerBatch([first], { operationId: 'op-first' });
    const queuedRun = trigger.trigger(queued, { operationId: 'op-queued' });
    await vi.waitFor(() => expect(processComposeFileSpy).toHaveBeenCalledTimes(1));
    updateOperationStore.requestOperationCancellation('op-queued');
    releaseFirst();

    await expect(queuedRun).resolves.toBeUndefined();
    await firstRun;
    expect(processComposeFileSpy).toHaveBeenCalledTimes(1);
  });

  test('trigger() still throws when an uncancelled update applies nothing', async () => {
    trigger.configuration.dryrun = false;
    const queued = {
      ...makeComposeContainer('queued', '/opt/drydock/test/queued.yml'),
      updateAvailable: true,
    };
    vi.spyOn(trigger, 'processComposeFile').mockResolvedValue(false);

    await expect(trigger.trigger(queued, { operationId: 'op-queued' })).rejects.toThrow(
      'No compose updates were applied for container queued',
    );
  });

  test('drops only the cancelled containers from a shared compose file group', async () => {
    const composeFile = '/opt/drydock/test/shared.yml';
    const kept = makeComposeContainer('kept', composeFile);
    const cancelled = makeComposeContainer('cancelled', composeFile);
    updateOperationStore.requestOperationCancellation('op-cancelled');
    const processComposeFileSpy = vi.spyOn(trigger, 'processComposeFile').mockResolvedValue(true);

    await trigger.triggerBatch([kept, cancelled], {
      operationIds: { kept: 'op-kept', cancelled: 'op-cancelled' },
    });

    expect(processComposeFileSpy).toHaveBeenCalledTimes(1);
    expect(processComposeFileSpy.mock.calls[0][1]).toEqual([kept]);
  });
});
