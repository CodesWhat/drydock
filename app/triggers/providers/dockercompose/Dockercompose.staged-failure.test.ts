import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { runAcceptedContainerUpdates } from '../../../updates/request-update.js';
import { stageComposeEnvTagUpdate } from './ComposeEnvTagWrite.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  setupDockercomposeTestContext,
  spyOnProcessComposeHelpers,
} from './Dockercompose.test.helpers.js';

/**
 * A staged write that throws never marks the operation itself. These drive the
 * real update-operation store and the real dispatcher to pin that the caller
 * closes it: the operation is still `queued` when the write throws (staging
 * never promotes it to `in-progress`), and the dispatcher's failure handler
 * only terminalizes a `queued` row, so it ends `failed` with the error and no
 * `update-staged` audit is written.
 */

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
vi.mock('./ComposeEnvTagWrite.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, stageComposeEnvTagUpdate: vi.fn() };
});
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

const COMPOSE_FILE = '/opt/drydock/test/stack.yml';
const TAG_IMAGE = 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}';

const composeText = (nginxTag: string) =>
  [
    'services:',
    '  nginx:',
    `    image: nginx:${nginxTag}`,
    '  redis:',
    '    image: redis:7.0.0',
    '',
  ].join('\n');

describe('a staged write that throws', () => {
  let db;
  let trigger;
  let helpers: ReturnType<typeof spyOnProcessComposeHelpers>;

  const nginxContainer = makeContainer({
    id: 'c-nginx',
    updateAvailable: true,
    labels: { 'com.docker.compose.service': 'nginx' },
  });
  const appContainer = makeContainer({
    id: 'c-app',
    name: 'app',
    imageName: 'ghcr.io/icoretech/codex-pooler',
    tagValue: '1.0.0',
    remoteValue: '1.1.0',
    updateAvailable: true,
    labels: { 'com.docker.compose.service': 'app' },
  });

  const insertQueuedOperation = (container, operationId: string) => {
    updateOperationStore.insertOperation({
      id: operationId,
      containerId: container.id,
      containerName: container.name,
      container,
      triggerName: 'dockercompose.test',
      status: 'queued',
      phase: 'queued',
    });
    return { container, operationId, trigger };
  };

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
    ({ trigger } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
    fs.realpath.mockImplementation(async (filePath: string) => filePath);
    vi.mocked(stageComposeEnvTagUpdate).mockReset();
    trigger.configuration.file = COMPOSE_FILE;
    trigger.configuration.dryrun = false;
    trigger.configuration.prune = false;
    trigger.configuration.fileOnly = true;
    helpers = spyOnProcessComposeHelpers(trigger);
    helpers.getComposeFileSpy.mockResolvedValue(Buffer.from(composeText('1.0.0')));
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: {
        nginx: { image: 'nginx:1.0.0' },
        redis: { image: 'redis:7.0.0' },
        app: { image: TAG_IMAGE },
      },
    });
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('a compose file write that throws leaves the operation failed, not open', async () => {
    let statusWhenWriteThrew: string | undefined;
    helpers.writeComposeFileSpy.mockImplementation(async () => {
      statusWhenWriteThrew = updateOperationStore.getOperationById('op-write')?.status;
      throw new Error('disk full');
    });

    await expect(
      runAcceptedContainerUpdates([insertQueuedOperation(nginxContainer, 'op-write')], {
        concurrency: 1,
      }),
    ).rejects.toThrow('disk full');

    expect(statusWhenWriteThrew).toBe('queued');
    expect(updateOperationStore.getOperationById('op-write')).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: 'disk full',
    });
    expect(trigger.recordAudit).not.toHaveBeenCalled();
  });

  test('an env file write that throws leaves the operation failed, not open', async () => {
    trigger.configuration.envfile = '.env';
    helpers.getComposeFileSpy.mockResolvedValue(
      Buffer.from(`${composeText('1.0.0')}  app:\n    image: ${TAG_IMAGE}\n`),
    );
    let statusWhenStageThrew: string | undefined;
    vi.mocked(stageComposeEnvTagUpdate).mockImplementation(async () => {
      statusWhenStageThrew = updateOperationStore.getOperationById('op-env')?.status;
      throw new Error('env file is read-only');
    });

    await expect(
      runAcceptedContainerUpdates([insertQueuedOperation(appContainer, 'op-env')], {
        concurrency: 1,
      }),
    ).rejects.toThrow('env file is read-only');

    expect(statusWhenStageThrew).toBe('queued');
    expect(updateOperationStore.getOperationById('op-env')).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: 'env file is read-only',
    });
    expect(trigger.recordAudit).not.toHaveBeenCalled();
  });
});
