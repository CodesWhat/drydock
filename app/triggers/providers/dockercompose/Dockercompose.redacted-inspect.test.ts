import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { runAcceptedContainerUpdates } from '../../../updates/request-update.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  makeDockerContainerHandle,
  setupDockercomposeTestContext,
  spyOnProcessComposeHelpers,
} from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
    emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
    emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
    emitSelfUpdateStarting: vi.fn(),
  };
});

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
  const mocks = () => ({
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true }),
    realpath: vi.fn(async (filePath: string) => filePath),
  });
  return { ...actual, default: { ...actual.default, ...mocks() }, ...mocks() };
});

const COMPOSE_TEXT = ['services:', '  nginx:', '    image: nginx:1.0.0', ''].join('\n');

describe('Dockercompose with inspect values hidden by a proxy', () => {
  let db;
  let trigger;
  let mockDockerApi;
  let helpers: ReturnType<typeof spyOnProcessComposeHelpers>;

  const container = makeContainer({
    id: 'c-nginx',
    updateAvailable: true,
    labels: { 'com.docker.compose.service': 'nginx' },
  });

  const inspectWith = (env: string) => {
    const handle = makeDockerContainerHandle();
    handle.inspect.mockResolvedValue({
      Id: 'container-id',
      Name: '/nginx',
      Config: { Image: 'nginx:1.0.0', Env: [env], Labels: {} },
      HostConfig: {},
      NetworkSettings: { Networks: {} },
      State: { Running: true },
    });
    mockDockerApi.getContainer.mockReturnValue(handle);
    return handle;
  };

  const update = (operationId: string) => {
    updateOperationStore.insertOperation({
      id: operationId,
      containerId: container.id,
      containerName: container.name,
      container,
      triggerName: 'dockercompose.test',
      status: 'queued',
      phase: 'queued',
    });
    return runAcceptedContainerUpdates([{ container, operationId, trigger }], { concurrency: 1 });
  };

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
    ({ trigger, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
    fs.realpath.mockImplementation(async (filePath: string) => filePath);
    trigger.configuration.file = '/opt/drydock/test/stack.yml';
    trigger.configuration.dryrun = false;
    trigger.configuration.prune = false;
    helpers = spyOnProcessComposeHelpers(trigger, COMPOSE_TEXT);
    // The real refresh runs.
    helpers.composeUpdateSpy.mockRestore();
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: { nginx: { image: 'nginx:1.0.0' } },
    });
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('a refused update changes nothing, holds no version back and works once complete', async () => {
    const persist = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');
    const refused = inspectWith('SECRET=<redacted>');

    await expect(update('op-refused')).rejects.toThrow('Env[0]');

    expect(refused.rename).not.toHaveBeenCalled();
    expect(refused.stop).not.toHaveBeenCalled();
    expect(refused.remove).not.toHaveBeenCalled();
    expect(mockDockerApi.createContainer).not.toHaveBeenCalled();
    expect(updateOperationStore.getOperationById('op-refused')?.status).toBe('failed');
    expect(persist).not.toHaveBeenCalled();
    // Rewritten for the update, then put back.
    expect(helpers.writeComposeFileSpy.mock.calls.at(-1)?.[1]).toBe(COMPOSE_TEXT);

    inspectWith('SECRET=value');
    await update('op-complete');

    expect(mockDockerApi.createContainer).toHaveBeenCalledOnce();
    expect(updateOperationStore.getOperationById('op-complete')?.status).toBe('succeeded');
  });
});
