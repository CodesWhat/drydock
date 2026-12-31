import log from '../../../log/index.js';
import Custom from '../../../registries/providers/custom/Custom.js';
import { createPullStream } from '../../../test/pull-stream.js';
import Docker from './Docker.js';

export const configurationValid = {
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

export const docker = new Docker();
docker.configuration = configurationValid;
docker.log = log;

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockGetStoreConfiguration = vi.hoisted(() => vi.fn());
const mockGetTrivyDatabaseStatus = vi.hoisted(() => vi.fn());
const mockGetSchedulerScanIntervalMs = vi.hoisted(() => vi.fn());
vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../../configuration/index.js')>(
    '../../../configuration/index.js',
  );
  return {
    ...actual,
    getSecurityConfiguration: (...args: any[]) => mockGetSecurityConfiguration(...args),
    getStoreConfiguration: (...args: any[]) => mockGetStoreConfiguration(...args),
  };
});

const mockIsMemoryStore = vi.hoisted(() => vi.fn());
const mockSaveStore = vi.hoisted(() => vi.fn());
vi.mock('../../../store/index.js', () => ({
  isMemoryStore: (...args: any[]) => mockIsMemoryStore(...args),
  save: (...args: any[]) => mockSaveStore(...args),
}));

const mockOffloadSbomDocuments = vi.hoisted(() => vi.fn());
vi.mock('../../../security/sbom-migration.js', () => ({
  offloadSbomDocuments: (...args: any[]) => mockOffloadSbomDocuments(...args),
}));

const mockSbomStorage = vi.hoisted(() => ({
  writeDocument: vi.fn(),
  readDocument: vi.fn(),
}));
const mockCreateSbomStorage = vi.hoisted(() => vi.fn(() => mockSbomStorage));
vi.mock('../../../security/sbom-storage.js', () => ({
  createSbomStorage: (...args: any[]) => mockCreateSbomStorage(...args),
}));

const mockResolveConfiguredPath = vi.hoisted(() => vi.fn((value: string) => value));
vi.mock('../../../runtime/paths.js', () => ({
  resolveConfiguredPath: (...args: any[]) => mockResolveConfiguredPath(...args),
}));

vi.mock('../../../security/runtime.js', () => ({
  getTrivyDatabaseStatus: (...args: any[]) => mockGetTrivyDatabaseStatus(...args),
}));

vi.mock('../../../security/scheduler.js', () => ({
  getSchedulerScanIntervalMs: (...args: any[]) => mockGetSchedulerScanIntervalMs(...args),
}));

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

vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn(() => []),
  updateContainer: vi.fn((container) => container),
  cacheSecurityState: vi.fn(),
  discardUpdateRollback: vi.fn(),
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
const mockNoteCommittedImageCleanupFailure = vi.hoisted(() => vi.fn());
vi.mock('../../../store/update-operation.js', () => ({
  insertOperation: (...args: any[]) => mockInsertOperation(...args),
  updateOperation: (...args: any[]) => mockUpdateOperation(...args),
  getOperationById: (...args: any[]) => mockGetOperationById(...args),
  markOperationTerminal: (...args: any[]) => mockMarkOperationTerminal(...args),
  noteCommittedImageCleanupFailure: mockNoteCommittedImageCleanupFailure,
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
  refreshActiveOperation: vi.fn(),
  OperationCancelledError: class OperationCancelledError extends Error {
    constructor(operationId: string) {
      super(`Operation ${operationId} was cancelled`);
      this.name = 'OperationCancelledError';
    }
  },
}));

const mockSyncComposeFileTag = vi.hoisted(() => vi.fn().mockResolvedValue(false));
vi.mock('./compose-file-sync.js', () => ({
  syncComposeFileTag: (...args: any[]) => mockSyncComposeFileTag(...args),
}));

const mockGetState = vi.hoisted(() => vi.fn());
vi.mock('../../../registry', () => ({
  getState: (...args: any[]) => mockGetState(...args),
}));

/** Default registry state used by the Docker trigger test suite */
function createDefaultRegistryState() {
  const state = {
    watcher: {
      'docker.test': {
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
      },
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
  state.watcher['docker.local'] = state.watcher['docker.test'];
  return state;
}

// --- Shared factories and helpers ---

/** Build a mock dockerApi for pruneImages tests */
export function createPruneDockerApi(images, removeSpy = vi.fn().mockResolvedValue(undefined)) {
  return {
    listImages: vi.fn().mockResolvedValue(images),
    listContainers: vi.fn().mockResolvedValue([]),
    getImage: vi.fn().mockReturnValue({ remove: removeSpy }),
  };
}

export function createPruneRegistry() {
  const registry = new Custom();
  registry.configuration = { url: 'https://ecr.example.com' };
  return registry;
}

/** Default container fixture for pruneImages tests */
export function createPruneContainer(overrides = {}) {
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
export function createTriggerContainer(overrides = {}) {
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

export function createSecurityScanResult(overrides = {}) {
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

export function createSignatureVerificationResult(overrides = {}) {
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

export function createSbomResult(overrides = {}) {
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

export function createSecurityConfiguration(overrides = {}) {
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
export function stubTriggerFlow(opts = {}) {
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
export function createMockLog(...methods) {
  const mockLog = {};
  for (const m of methods) {
    mockLog[m] = vi.fn();
  }
  return mockLog;
}

export function registerCommonDockerBeforeEach() {
  beforeEach(async () => {
    vi.resetAllMocks();
    mockGetState.mockImplementation(createDefaultRegistryState);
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
    mockGetStoreConfiguration.mockReturnValue({ path: '/test/store' });
    mockIsMemoryStore.mockReturnValue(true);
    mockSaveStore.mockResolvedValue(undefined);
    mockOffloadSbomDocuments.mockImplementation(async ({ sbom }) => sbom);
    mockCreateSbomStorage.mockReturnValue(mockSbomStorage);
    mockResolveConfiguredPath.mockImplementation((value: string) => value);
    mockGetTrivyDatabaseStatus.mockResolvedValue(undefined);
    mockGetSchedulerScanIntervalMs.mockReturnValue(86_400_000);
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
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockIsOperationCancelRequested.mockReturnValue(false);
  });
}

export function getDockerTestMocks() {
  return {
    mockGetState,
    mockGetSecurityConfiguration,
    mockGetStoreConfiguration,
    mockIsMemoryStore,
    mockSaveStore,
    mockOffloadSbomDocuments,
    mockCreateSbomStorage,
    mockSbomStorage,
    mockResolveConfiguredPath,
    mockGetTrivyDatabaseStatus,
    mockGetSchedulerScanIntervalMs,
    mockScanImageForVulnerabilities,
    mockVerifyImageSignature,
    mockGenerateImageSbom,
    mockRunHook,
    mockStartHealthMonitor,
    mockInsertAudit,
    mockAuditCounterInc,
    mockRollbackCounterInc,
    mockGetRollbackCounter,
    mockInsertOperation,
    mockUpdateOperation,
    mockGetOperationById,
    mockMarkOperationTerminal,
    mockNoteCommittedImageCleanupFailure,
    mockGetInProgressOperationByContainerIdentity,
    mockGetInProgressOperationByContainerId,
    mockGetActiveOperationByContainerIdentity,
    mockGetActiveOperationByContainerId,
    mockIsOperationCancelRequested,
    mockSyncComposeFileTag,
  };
}
