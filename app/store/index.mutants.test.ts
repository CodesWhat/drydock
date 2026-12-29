import * as store from './index.js';

const { mocks, createCollectionsMock } = vi.hoisted(() => {
  const mocks = {
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    db: { exec: vi.fn(), pragma: vi.fn() },
    readStoreMetadata: vi.fn(),
    writeStoreMetadata: vi.fn(),
    redactStoredRuntimeEnv: vi.fn(),
    redactStoredRegistryUrls: vi.fn(),
  };
  const createCollectionsMock = () => ({
    createCollections: vi.fn(),
    completeStartupInitialization: vi.fn(),
    redactStoredContainerSnapshots: vi.fn(() => 0),
  });
  return { mocks, createCollectionsMock };
});

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
    chmodSync: vi.fn(),
    renameSync: vi.fn(),
  },
}));
vi.mock('./db/driver.js', () => ({
  MEMORY_DATABASE_LOCATION: ':memory:',
  openDatabase: vi.fn(() => mocks.db),
}));
vi.mock('./db/migrations.js', () => ({ migrate: vi.fn() }));
vi.mock('./db/pre-migration.js', () => ({ prepareDatabaseForMigration: vi.fn() }));
vi.mock('./db/import.js', () => ({
  runFirstStartImport: vi.fn(),
  readStoreMetadata: mocks.readStoreMetadata,
  writeStoreMetadata: mocks.writeStoreMetadata,
}));
vi.mock('../configuration', () => ({
  getStoreConfiguration: vi.fn(() => ({ path: '/test/store', file: 'test.json' })),
  getPortwingAuthorizedKeysPath: vi.fn(),
}));
vi.mock('../log', () => ({ default: { child: () => mocks.log } }));
vi.mock('./container', () => ({
  ...createCollectionsMock(),
  getContainersRaw: vi.fn(() => []),
  updateContainer: vi.fn(),
  rehydrateUpdateLifecycleCacheFromStore: vi.fn(),
  rehydrateUpdatePolicyRetentionCacheFromStore: vi.fn(),
  reconcileGroupPolicySnapshots: vi.fn(),
  redactStoredRuntimeEnv: mocks.redactStoredRuntimeEnv,
  redactStoredRegistryUrls: mocks.redactStoredRegistryUrls,
}));
vi.mock('./notification', async () => ({
  ...(await vi.importActual<typeof import('./notification.js')>('./notification.js')),
  ...createCollectionsMock(),
}));
vi.mock('./agent-enrollment-codes', createCollectionsMock);
vi.mock('./agent-keys', createCollectionsMock);
vi.mock('./api-key', createCollectionsMock);
vi.mock('./app', createCollectionsMock);
vi.mock('./approval', createCollectionsMock);
vi.mock('./audit', createCollectionsMock);
vi.mock('./backup', createCollectionsMock);
vi.mock('./channel-digest-history', createCollectionsMock);
vi.mock('./credential-fingerprint', createCollectionsMock);
vi.mock('./gpu-alert-state', createCollectionsMock);
vi.mock('./gpu-history', createCollectionsMock);
vi.mock('./group-policy', createCollectionsMock);
vi.mock('./label-override', createCollectionsMock);
vi.mock('./mqtt-hass', createCollectionsMock);
vi.mock('./name-bindings', createCollectionsMock);
vi.mock('./notification-history', createCollectionsMock);
vi.mock('./notification-outbox', createCollectionsMock);
vi.mock('./notification-silence', createCollectionsMock);
vi.mock('./oidc-identity', createCollectionsMock);
vi.mock('./secrets', createCollectionsMock);
vi.mock('./session', createCollectionsMock);
vi.mock('./settings', createCollectionsMock);
vi.mock('./totp', createCollectionsMock);
vi.mock('./ui-preferences', createCollectionsMock);
vi.mock('./update-lifecycle-cache', createCollectionsMock);
vi.mock('./update-operation', createCollectionsMock);
vi.mock('./update-policy-retention-cache', createCollectionsMock);
vi.mock('./users', createCollectionsMock);

describe('store startup redaction mutants', () => {
  let events: string[];
  let checkpointBusy: number;

  beforeEach(() => {
    vi.clearAllMocks();
    events = [];
    checkpointBusy = 0;
    mocks.db.exec.mockReset();
    mocks.db.pragma.mockReset().mockImplementation((name: string) => {
      if (name !== 'wal_checkpoint') {
        return undefined;
      }
      events.push('checkpoint');
      return checkpointBusy;
    });
    mocks.readStoreMetadata.mockReturnValue(undefined);
    mocks.redactStoredRuntimeEnv.mockReturnValue({ containers: 0, values: 0 });
    mocks.redactStoredRegistryUrls.mockReturnValue({ containers: 0 });
    // Stubbed so the retry delay does not really sleep and the process umask is left alone.
    vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      events.push('wait');
      return 'timed-out';
    });
    vi.spyOn(process, 'umask').mockImplementation(() => 0o022);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('retries a busy checkpoint three times, waiting 100 ms between attempts only', async () => {
    checkpointBusy = 1;

    await store.init();

    expect(events).toEqual(['checkpoint', 'wait', 'checkpoint', 'wait', 'checkpoint']);
    expect(Atomics.wait).toHaveBeenCalledTimes(2);
    expect(Atomics.wait).toHaveBeenNthCalledWith(1, expect.any(Int32Array), 0, 0, 100);
    expect(Atomics.wait).toHaveBeenNthCalledWith(2, expect.any(Int32Array), 0, 0, 100);
  });

  test('warns and leaves the marker unset when the checkpoint stays busy', async () => {
    checkpointBusy = 1;

    await store.init();

    expect(mocks.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not truncate the store WAL'),
    );
    expect(mocks.writeStoreMetadata).not.toHaveBeenCalled();
  });

  test.each([
    [
      'VACUUM',
      () =>
        mocks.db.exec.mockImplementation(() => {
          throw new Error('disk full');
        }),
    ],
    [
      'redaction',
      () =>
        mocks.redactStoredRuntimeEnv.mockImplementation(() => {
          throw new Error('disk full');
        }),
    ],
  ])('keeps starting up and warns with the error when %s throws', async (_name, arrange) => {
    arrange();

    await expect(store.init()).resolves.toBeUndefined();

    expect(mocks.log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Could not finish env redaction cleanup.*disk full/),
    );
  });

  test('does not report removed registry URL credentials when no container changed', async () => {
    await store.init();

    expect(mocks.log.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Removed credentials from the registry URL'),
    );
  });

  test('reports how many containers had registry URL credentials removed', async () => {
    mocks.redactStoredRegistryUrls.mockReturnValue({ containers: 4 });

    await store.init();

    expect(mocks.log.info).toHaveBeenCalledWith(
      'Removed credentials from the registry URL of 4 stored containers',
    );
  });

  test('leaves the process umask alone in memory mode', async () => {
    await store.init({ memory: true });

    expect(process.umask).not.toHaveBeenCalledWith(0o077);
  });

  test('restricts the process umask in file mode', async () => {
    await store.init();

    expect(process.umask).toHaveBeenCalledWith(0o077);
  });
});
