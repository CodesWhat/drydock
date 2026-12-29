import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getCurrentProvenance,
  invalidateTrivyProvenance,
  isScanProvenanceCurrent,
} from '../../../security/provenance.js';
import {
  clearTrivyDatabaseStatusCache,
  getTrivyDatabaseStatus,
} from '../../../security/runtime.js';
import {
  _resetErrorRetryFloorForTesting,
  _resetTrivyQueueForTesting,
  clearDigestScanCache,
  getDigestScanCacheSize,
  scanImageForVulnerabilities,
  scanImageWithDedup,
  updateDigestScanCache,
} from '../../../security/scan.js';
import SecurityGate from './SecurityGate.js';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
vi.mock('../../../configuration/index.js', async () => ({
  ...(await vi.importActual<typeof import('../../../configuration/index.js')>(
    '../../../configuration/index.js',
  )),
  getSecurityConfiguration: () => mockGetSecurityConfiguration(),
}));

const mockRuntime = vi.hoisted(() => ({
  run: vi.fn(),
  assets: { status: vi.fn(), get: vi.fn(), warm: vi.fn() },
}));
vi.mock('../../../security/scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => mockRuntime,
}));

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async () => ({
  ...(await vi.importActual<typeof import('node:child_process')>('node:child_process')),
  execFile: mockExecFile,
}));

const digest = `sha256:${'a'.repeat(64)}`;
const image = `ghcr.io/acme/web:2.0.0@${digest}`;
const DAY_MS = 86_400_000;

const configuration = (backend: string) => ({
  enabled: true,
  scanner: 'trivy',
  backend,
  availabilityPolicy: 'block',
  blockSeverities: ['CRITICAL'],
  trivy: {
    server: '',
    command: 'trivy',
    commandExplicit: backend === 'command',
    timeout: 120_000,
    maxOutputBytes: 1024 * 1024,
    imageSrc: '',
    workerImage: 'aquasec/trivy@sha256:test',
  },
  grype: { command: 'grype', timeout: 120_000, maxOutputBytes: 1024 * 1024 },
  signature: { verify: false, cosign: {} },
  sbom: { enabled: false, formats: [] },
});

const clean = JSON.stringify({ Results: [] });
const vulnerable = JSON.stringify({
  Results: [
    {
      Vulnerabilities: [
        { VulnerabilityID: 'CVE-1', Severity: 'CRITICAL', PkgName: 'x', InstalledVersion: '1' },
      ],
    },
  ],
});

let report: string | Error;
// What a scanner run answers; status reads are answered separately below.
let scanner: (provider: string) => string | Promise<string>;
// What a worker says about its database: its date, none, or no answer at all.
let workerTrivyDatabase: string | Error | undefined;
let workerGrypeDatabase: string | undefined;

const isStatusRead = (args: string[]) => args.includes('version') || args[0] === 'db';
const scans = () => mockRuntime.run.mock.calls.filter(([call]) => !isStatusRead(call.args));
const statusReads = () => mockRuntime.run.mock.calls.filter(([call]) => isStatusRead(call.args));

function workerStatus(args: string[]) {
  if (args[0] === 'db') {
    return JSON.stringify({ built: workerGrypeDatabase });
  }
  if (workerTrivyDatabase instanceof Error) {
    throw workerTrivyDatabase;
  }
  return JSON.stringify({ Version: '1', VulnerabilityDB: { UpdatedAt: workerTrivyDatabase } });
}

const inspection = (state: 'ready' | 'error') =>
  mockRuntime.assets.status.mockResolvedValue([
    { provider: 'trivy', state, resolvedDigest: digest },
  ]);

const day = (value: number) => `2026-07-${String(value).padStart(2, '0')}T01:00:00.000Z`;

// What the local commands say about their databases; undefined means they report none.
let localTrivyDatabase: string | undefined;
let localGrypeDatabase: string | undefined;
let binDirectory: string;

function localCommandOutput(command: string, args: string[]) {
  if (args[0] === 'version') {
    return localTrivyDatabase
      ? JSON.stringify({ Version: '1', VulnerabilityDB: { UpdatedAt: localTrivyDatabase } })
      : '{}';
  }
  if (args[0] === 'db') {
    return localGrypeDatabase ? JSON.stringify({ built: localGrypeDatabase }) : '{}';
  }
  if (args.includes('--download-db-only')) {
    return '';
  }
  return mockRuntime.run({ provider: command, args });
}

/** A `trivy` binary that `auto` finds on PATH. */
function installTrivy() {
  fs.writeFileSync(path.join(binDirectory, 'trivy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(binDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  binDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-identity-'));
  vi.stubEnv('PATH', binDirectory);
  clearTrivyDatabaseStatusCache();
  localTrivyDatabase = day(1);
  localGrypeDatabase = day(1);
  mockExecFile.mockReset();
  mockExecFile.mockImplementation((command, args, _options, callback) => {
    void Promise.resolve()
      .then(() => localCommandOutput(command, args))
      .then(
        (stdout) => callback(null, stdout, ''),
        (error) => callback(error, '', ''),
      );
    return { exitCode: 0, kill: () => true };
  });
  mockRuntime.assets.warm.mockReset().mockResolvedValue(undefined);
  mockRuntime.assets.status.mockReset();
  clearDigestScanCache();
  _resetErrorRetryFloorForTesting();
  _resetTrivyQueueForTesting();
  invalidateTrivyProvenance();
  report = clean;
  workerTrivyDatabase = day(1);
  workerGrypeDatabase = day(1);
  scanner = () => {
    if (report instanceof Error) {
      throw report;
    }
    return report;
  };
  mockGetSecurityConfiguration.mockReturnValue(configuration('docker'));
  mockRuntime.assets.get.mockReturnValue({ state: 'ready' });
  mockRuntime.run.mockReset();
  mockRuntime.run.mockImplementation(async ({ provider, args }) =>
    isStatusRead(args) ? workerStatus(args) : scanner(provider),
  );
});

/** The gate, wired to the real cache and database status the way the Docker trigger wires it. */
function runGate() {
  const gate = new SecurityGate({
    getSecurityConfiguration: () => mockGetSecurityConfiguration(),
    verifyImageSignature: vi.fn(),
    scanImageForVulnerabilities: vi.fn(),
    generateImageSbom: vi.fn(),
    emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
    getContainer: vi.fn(),
    updateContainer: vi.fn(),
    cacheSecurityState: vi.fn(),
    fullName: () => 'local/web',
    recordSecurityAudit: vi.fn(),
    scanImageWithDedup,
    getTrivyDbUpdatedAt: async () => (await getTrivyDatabaseStatus({ fresh: true }))?.updatedAt,
    getScanIntervalMs: () => DAY_MS,
  });
  const dockerApi = {
    getImage: () => ({ inspect: async () => ({ RepoDigests: [`ghcr.io/acme/web@${digest}`] }) }),
  };
  return gate.scanAndGatePostPull(
    { newImage: image, dockerApi } as never,
    { id: 'web', name: 'web', watcher: 'local' } as never,
    { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as never,
  );
}

describe('update gate while the worker database cannot be checked', () => {
  test('scans again and blocks instead of serving a pass taken during an earlier failure', async () => {
    inspection('error');
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow('Security scan blocked update');
    expect(scans()).toHaveLength(2);
  });

  test('drops an older pass once a newer scan could not be tied to a database', async () => {
    inspection('ready');
    await runGate();
    report = vulnerable;
    inspection('error');
    await expect(runGate()).rejects.toThrow('Security scan blocked update');
    inspection('ready');

    await expect(runGate()).rejects.toThrow('Security scan blocked update');
  });

  test('still waits between retries after a failed scan', async () => {
    inspection('error');
    report = new Error('worker lost');
    await expect(runGate()).rejects.toThrow('worker lost');
    const attempts = scans().length;

    await expect(runGate()).rejects.toThrow('worker lost');
    expect(scans()).toHaveLength(attempts);
  });

  test('still serves a verdict while the database can be checked', async () => {
    inspection('ready');
    await runGate();
    await runGate();

    expect(scans()).toHaveLength(1);
  });

  test('shares one scan between callers that arrive together', async () => {
    inspection('error');

    await Promise.all([runGate(), runGate()]);

    expect(scans()).toHaveLength(1);
  });

  test('does not record a verdict written back without a fingerprint', async () => {
    updateDigestScanCache(
      digest,
      { status: 'passed', scannedRef: image, blockingCount: 0 } as never,
      '',
    );

    const { fromCache } = await scanImageWithDedup({ image, digest }, DAY_MS);

    expect(fromCache).toBe(false);
  });

  test('keeps cached verdicts for a command that never reports a database', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command'));
    localTrivyDatabase = undefined;
    const databases = (await getTrivyDatabaseStatus())?.updatedAt as string;
    updateDigestScanCache(
      digest,
      { status: 'passed', scannedRef: image, blockingCount: 0 } as never,
      databases,
    );

    const { fromCache } = await scanImageWithDedup(
      { image, digest, trivyDbUpdatedAt: databases },
      DAY_MS,
    );

    expect(fromCache).toBe(true);
  });
});

/** An image that is present, as after a restart: the asset manager knows no database date. */
const asset = (provider: 'trivy' | 'grype', state = 'ready') => ({
  provider,
  state,
  configuredImage: `${provider}:image`,
});

const assets = (...statuses: ReturnType<typeof asset>[]) =>
  mockRuntime.assets.status.mockResolvedValue(statuses);

function useSetup(over: Record<string, unknown> = {}, trivy: Record<string, unknown> = {}) {
  const base = configuration((over.backend as string) ?? 'docker');
  mockGetSecurityConfiguration.mockReturnValue({
    ...base,
    ...over,
    trivy: { ...base.trivy, ...trivy },
  });
}

/** A scheduled, bulk or page scan: no identified database required. */
const sharedScan = (options: Record<string, unknown> = {}) =>
  scanImageWithDedup({ image, digest, ...options }, DAY_MS);

const currentDatabases = async () => (await getTrivyDatabaseStatus({ fresh: true }))?.updatedAt;
/** What scheduled, bulk and page scans read: the answer of the last few minutes. */
const cachedDatabases = async () => (await getTrivyDatabaseStatus())?.updatedAt;

const grypeClean = JSON.stringify({ matches: [] });
const grypeVulnerable = JSON.stringify({
  matches: [
    {
      vulnerability: { id: 'CVE-2', severity: 'Critical' },
      artifact: { name: 'y', version: '1' },
    },
  ],
});

/** Runs `next` for the next scan only. */
function onNextScan(next: () => string | Promise<string>) {
  const usual = scanner;
  scanner = () => {
    scanner = usual;
    return next();
  };
}

/** Holds the next scan until it is released with a report. */
function holdNextScan() {
  let release: (output: string) => void = () => undefined;
  const held = new Promise<string>((resolve) => {
    release = resolve;
  });
  onNextScan(() => held);
  return release;
}

const blocked = 'Security scan blocked update';

describe('update gate with a worker database that is not identified', () => {
  test.each([
    ['its image is missing', () => assets(asset('trivy', 'missing'))],
    ['its image is being warmed', () => assets(asset('trivy', 'warming'))],
    ['its image cannot be inspected', () => assets(asset('trivy', 'error'))],
    [
      'it does not answer',
      () => {
        workerTrivyDatabase = new Error('worker lost');
      },
    ],
    [
      'it reports no date',
      () => {
        workerTrivyDatabase = undefined;
      },
    ],
    [
      'it reports a blank date',
      () => {
        workerTrivyDatabase = '   ';
      },
    ],
  ])('scans again when %s', async (_label, arrange) => {
    assets(asset('trivy'));
    arrange();
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('does not serve a scheduled scan either', async () => {
    assets(asset('trivy'));
    workerTrivyDatabase = undefined;
    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });

    expect(fromCache).toBe(false);
  });

  test('pulls nothing to read the status of a missing image', async () => {
    assets(asset('trivy', 'missing'));

    await expect(currentDatabases()).resolves.toBeUndefined();

    expect(mockRuntime.run).not.toHaveBeenCalled();
    expect(mockRuntime.assets.warm).not.toHaveBeenCalled();
  });
});

describe('a worker database read from the worker itself', () => {
  beforeEach(() => {
    assets(asset('trivy'));
  });

  test('lets a second scheduled scan reuse the first after a restart, until the date moves', async () => {
    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });
    await expect(sharedScan({ trivyDbUpdatedAt: await cachedDatabases() })).resolves.toMatchObject({
      fromCache: true,
    });
    expect(mockRuntime.assets.warm).not.toHaveBeenCalled();
    workerTrivyDatabase = day(2);
    clearTrivyDatabaseStatusCache();

    await expect(sharedScan({ trivyDbUpdatedAt: await cachedDatabases() })).resolves.toMatchObject({
      fromCache: false,
    });
  });

  test('makes the next update rescan once another image moved the date', async () => {
    await runGate();
    onNextScan(() => {
      workerTrivyDatabase = day(2);
      return clean;
    });
    const other = `sha256:${'b'.repeat(64)}`;
    await sharedScan({ digest: other, trivyDbUpdatedAt: await cachedDatabases() });
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('is read once before and once after a scan, for its provenance too', async () => {
    let readsBeforeScan = 0;
    onNextScan(() => {
      readsBeforeScan = statusReads().length;
      return clean;
    });

    await runGate();

    expect(readsBeforeScan).toBe(1);
    expect(statusReads()).toHaveLength(2);
    const { scanResult } = await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });
    expect(scanResult.provenance).toEqual([{ scanner: 'trivy', version: '1', dbBuild: day(1) }]);
  });

  test('is read once for two gates that arrive together', async () => {
    let readsBeforeScan = 0;
    onNextScan(() => {
      readsBeforeScan = statusReads().length;
      return clean;
    });

    await Promise.all([runGate(), runGate()]);

    expect(readsBeforeScan).toBe(1);
    expect(statusReads()).toHaveLength(2);
  });

  test('is reused by scheduled scans for a few minutes, not by the gate', async () => {
    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });
    const reads = statusReads().length;

    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });
    expect(statusReads()).toHaveLength(reads);
    await runGate();
    expect(statusReads()).toHaveLength(reads + 1);
  });

  test('is read from a Grype worker whose database the operator manages', async () => {
    vi.stubEnv('GRYPE_DB_AUTO_UPDATE', 'false');
    useSetup({ scanner: 'grype' });
    assets(asset('grype'));
    report = grypeClean;
    await runGate();
    await runGate();
    expect(scans()).toHaveLength(1);
    workerGrypeDatabase = day(2);
    report = grypeVulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });
});

describe('update gate with TRIVY_SERVER in the environment', () => {
  beforeEach(() => {
    assets(asset('trivy'));
    vi.stubEnv('TRIVY_SERVER', 'http://trivy:4954');
  });

  test('scans again when a local command inherits it', async () => {
    useSetup({ backend: 'command' });
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('keeps the verdict of a worker, which never receives it', async () => {
    await runGate();
    await runGate();

    expect(scans()).toHaveLength(1);
  });
});

describe('update gate with a database the setup can never identify', () => {
  test.each([
    ['a local command in server mode', { backend: 'command' }],
    ['the remote backend', { backend: 'remote' }],
  ])('scans again with %s', async (_label, over) => {
    useSetup(over, { server: 'http://trivy:4954' });
    assets(asset('trivy'));
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('lets a scheduled scan reuse its verdict in server mode', async () => {
    useSetup({ backend: 'command' }, { server: 'http://trivy:4954' });
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    expect(fromCache).toBe(true);
  });

  test('scans again when a local command reports no database', async () => {
    useSetup({ backend: 'command' });
    localTrivyDatabase = undefined;
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('stops reusing once a command that reports its database cannot', async () => {
    useSetup({ backend: 'command' });
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    localTrivyDatabase = undefined;
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    expect(fromCache).toBe(false);
  });
});

describe('update gate with one local scanner and one worker', () => {
  beforeEach(() => {
    useSetup({ scanner: 'both', backend: 'auto' });
    const settings = mockGetSecurityConfiguration();
    mockGetSecurityConfiguration.mockReturnValue({
      ...settings,
      grype: { ...settings.grype, commandExplicit: true },
    });
    assets(asset('trivy'));
    scanner = (provider) =>
      provider === 'grype' ? (report === clean ? grypeClean : grypeVulnerable) : clean;
  });

  test('scans again once the local scanner database changes', async () => {
    await runGate();
    localGrypeDatabase = day(2);
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('reuses the verdict while neither database changes', async () => {
    await runGate();
    await runGate();

    expect(scans()).toHaveLength(2);
  });
});

describe('a verdict taken by a local command after auto switches to a worker', () => {
  beforeEach(async () => {
    useSetup({ backend: 'auto' });
    installTrivy();
    localTrivyDatabase = undefined;
  });

  const switchToWorker = () => {
    fs.rmSync(path.join(binDirectory, 'trivy'));
    inspection('error');
  };

  test('does not let the gate through', async () => {
    await runGate();
    switchToWorker();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('is not served to a scheduled scan', async () => {
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    switchToWorker();

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    expect(fromCache).toBe(false);
  });

  test('is not served even when the database reads the same', async () => {
    updateDigestScanCache(
      digest,
      { status: 'passed', scannedRef: image, blockingCount: 0 } as never,
      day(1),
    );
    fs.rmSync(path.join(binDirectory, 'trivy'));

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: day(1) });

    expect(fromCache).toBe(false);
  });
});

// Grype here: Trivy runs one scan at a time, so two can't be in the scanner together.
describe('update gate while another scan of the digest is running', () => {
  beforeEach(() => {
    useSetup({ scanner: 'grype' });
    report = grypeClean;
  });

  test('does not join a scan taken against another database', async () => {
    assets(asset('grype'));
    const release = holdNextScan();
    const older = runGate();
    await vi.waitFor(() => expect(scans()).toHaveLength(1));
    workerGrypeDatabase = day(2);
    report = grypeVulnerable;

    const newer = expect(runGate()).rejects.toThrow(blocked);
    await vi.waitFor(() => expect(scans()).toHaveLength(2));
    release(grypeClean);

    await newer;
    await older;
  });

  test('keeps the newer verdict when the older scan finishes last', async () => {
    assets(asset('grype'));
    const release = holdNextScan();
    const older = runGate();
    await vi.waitFor(() => expect(scans()).toHaveLength(1));
    workerGrypeDatabase = day(2);
    await runGate();
    workerGrypeDatabase = day(1);
    release(grypeClean);
    await older;
    workerGrypeDatabase = day(2);

    await runGate();

    expect(scans()).toHaveLength(2);
  });

  test('drops a kept pass when the older scan turns out blocked', async () => {
    assets(asset('grype'));
    const release = holdNextScan();
    const older = sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    await vi.waitFor(() => expect(scans()).toHaveLength(1));
    workerGrypeDatabase = day(2);
    await runGate();
    release(grypeVulnerable);
    await older;

    await runGate();

    expect(scans()).toHaveLength(3);
  });
});

describe('update gate after one of two scanners blocks and the other fails', () => {
  test('does not serve the older pass', async () => {
    useSetup({ scanner: 'both' });
    assets(asset('trivy'), asset('grype'));
    scanner = (provider) => (provider === 'grype' ? grypeClean : clean);
    await runGate();
    scanner = (provider) => {
      if (provider === 'grype') {
        throw new Error('worker lost');
      }
      return vulnerable;
    };
    const rescan = await sharedScan({
      trivyDbUpdatedAt: await currentDatabases(),
      reuseCachedResult: false,
    });
    expect(rescan.scanResult).toMatchObject({ status: 'blocked', error: 'Grype: worker lost' });

    await expect(runGate()).rejects.toThrow(blocked);
  });
});

describe('a blocked verdict written back with a scanner error', () => {
  test('replaces the older pass without being served itself', async () => {
    assets(asset('trivy'));
    const databases = (await currentDatabases()) as string;
    const passed = { status: 'passed', scannedRef: image, blockingCount: 0 };
    updateDigestScanCache(digest, passed as never, databases);
    updateDigestScanCache(
      digest,
      { ...passed, status: 'blocked', error: 'Grype: worker lost' } as never,
      databases,
    );

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: databases });

    expect(fromCache).toBe(false);
  });
});

describe('a database that refreshes during a scan', () => {
  test('does not store the verdict under the older database', async () => {
    assets(asset('trivy'));
    const before = await currentDatabases();
    onNextScan(() => {
      workerTrivyDatabase = day(2);
      return clean;
    });
    await sharedScan({ trivyDbUpdatedAt: before });

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: before });

    expect(fromCache).toBe(false);
  });

  test('is seen by the gate although the command status was just read', async () => {
    useSetup({ backend: 'command' });
    await runGate();
    localTrivyDatabase = day(2);
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });
});

/** Both scanners, with Grype always a local command. */
function useBoth(backend: string, server = '') {
  useSetup({ scanner: 'both', backend }, { server });
  const settings = mockGetSecurityConfiguration();
  mockGetSecurityConfiguration.mockReturnValue({
    ...settings,
    grype: { ...settings.grype, commandExplicit: true },
  });
  scanner = (provider) => (provider === 'grype' ? grypeClean : clean);
}

describe('a setup whose database is chosen somewhere drydock cannot follow', () => {
  function useLocal(name: 'trivy' | 'grype', extraArgs: string[] = []) {
    useSetup({ scanner: name, backend: 'command' });
    const settings = mockGetSecurityConfiguration();
    mockGetSecurityConfiguration.mockReturnValue({
      ...settings,
      [name]: { ...settings[name], extraArgs, commandExplicit: true },
    });
    scanner = (provider) => {
      if (provider !== 'grype') {
        return report as string;
      }
      return report === clean ? grypeClean : grypeVulnerable;
    };
  }

  test.each([
    ['grype', ['-c', '/etc/grype.yaml']],
    ['grype', ['--profile=ci']],
    ['trivy', ['--config=/etc/trivy.yaml']],
    ['trivy', ['-qc', '/etc/trivy.yaml']],
  ] as const)('the %s gate scans again with %j', async (name, extraArgs) => {
    useLocal(name, [...extraArgs]);
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test.each([
    ['trivy', 'TRIVY_CONFIG'],
    ['grype', 'GRYPE_CONFIG'],
  ] as const)('the %s gate scans again when a command inherits %s', async (name, variable) => {
    vi.stubEnv(variable, '/etc/scanner.yaml');
    useLocal(name);
    await runGate();
    report = vulnerable;

    await expect(runGate()).rejects.toThrow(blocked);
  });

  test('scheduled scans still reuse their verdict', async () => {
    useLocal('grype', ['--config=/etc/grype.yaml']);
    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });

    await expect(sharedScan({ trivyDbUpdatedAt: await cachedDatabases() })).resolves.toMatchObject({
      fromCache: true,
    });
  });

  test('a worker never receives the variable, so its verdict is kept', async () => {
    vi.stubEnv('TRIVY_CONFIG', '/etc/trivy.yaml');
    assets(asset('trivy'));
    await runGate();
    await runGate();

    expect(scans()).toHaveLength(1);
  });
});

describe('a database that cannot be read right now', () => {
  const other = `sha256:${'b'.repeat(64)}`;
  const otherImage = `ghcr.io/acme/web:2.0.0@${other}`;

  test('serves nobody once a local Grype beside a Trivy server stops reporting', async () => {
    useBoth('command', 'http://trivy:4954');
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    localGrypeDatabase = undefined;
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    const { fromCache } = await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    expect(fromCache).toBe(false);
  });

  test('does not serve a verdict taken before the command first reported', async () => {
    useSetup({ backend: 'command' });
    localTrivyDatabase = undefined;
    const scanOther = async () =>
      sharedScan({
        image: otherImage,
        digest: other,
        trivyDbUpdatedAt: await currentDatabases(),
      });
    await scanOther();
    localTrivyDatabase = day(1);
    await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    localTrivyDatabase = undefined;

    await expect(scanOther()).resolves.toMatchObject({ fromCache: false });
  });

  test('lets scheduled scans reuse with a worker beside a command that never reports', async () => {
    useBoth('auto');
    assets(asset('trivy'));
    localGrypeDatabase = undefined;
    await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() });

    await expect(sharedScan({ trivyDbUpdatedAt: await cachedDatabases() })).resolves.toMatchObject({
      fromCache: true,
    });
    const scanned = scans().length;
    await runGate();
    expect(scans().length).toBeGreaterThan(scanned);
  });
});

describe('Trivy server mode', () => {
  test('warms no local database and reports none', async () => {
    useSetup({ backend: 'remote' }, { server: 'http://trivy:4954' });
    mockRuntime.assets.get.mockReturnValue({ state: 'missing' });

    const { scanResult } = await sharedScan({ trivyDbUpdatedAt: await currentDatabases() });

    expect(scanResult.status).toBe('passed');
    expect(mockRuntime.assets.warm).not.toHaveBeenCalled();
    expect(scanResult.provenance).toBeUndefined();
  });
});

describe('provenance with two scanners', () => {
  const grypeReport = JSON.stringify({
    matches: [],
    descriptor: { version: '1', db: { built: 'grype-built' } },
  });

  beforeEach(() => {
    useSetup({ scanner: 'both' });
    assets(asset('trivy'), asset('grype'));
  });

  /** Both scan, and `move` changes a database while they do. */
  async function scanWhile(move: () => void) {
    scanner = (provider) => {
      if (provider !== 'grype') {
        return clean;
      }
      move();
      return grypeReport;
    };
    return (await sharedScan({ trivyDbUpdatedAt: await cachedDatabases() })).scanResult;
  }

  test('leaves out a Trivy database that moved during the scan', async () => {
    const scanResult = await scanWhile(() => {
      workerTrivyDatabase = day(2);
    });

    expect(scanResult.provenance).toBeUndefined();
    expect(getCurrentProvenance('trivy')).toMatchObject([{ dbBuild: day(2) }]);
  });

  test('keeps it when only the Grype database moved', async () => {
    const scanResult = await scanWhile(() => {
      workerGrypeDatabase = day(2);
    });

    expect(scanResult.provenance).toEqual([
      { scanner: 'grype', version: '1', dbBuild: 'grype-built' },
      { scanner: 'trivy', version: '1', dbBuild: day(1) },
    ]);
  });
});

describe('what a finished scan may still write', () => {
  test('keeps a newer blocked verdict when an older scan turns out blocked too', async () => {
    useSetup({ scanner: 'grype' });
    assets(asset('grype'));
    const release = holdNextScan();
    const older = sharedScan({ trivyDbUpdatedAt: await currentDatabases() });
    await vi.waitFor(() => expect(scans()).toHaveLength(1));
    workerGrypeDatabase = day(2);
    report = grypeVulnerable;
    const newer = await currentDatabases();
    await sharedScan({ trivyDbUpdatedAt: newer });
    release(grypeVulnerable);
    await older;

    await expect(sharedScan({ trivyDbUpdatedAt: newer })).resolves.toMatchObject({
      fromCache: true,
      scanResult: { status: 'blocked' },
    });
  });

  test('is nothing once its last waiter gives up during the read after the scan', async () => {
    assets(asset('trivy'));
    const before = await currentDatabases();
    let release: (() => void) | undefined;
    onNextScan(() => {
      mockRuntime.run.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            release = () => resolve(workerStatus(['version']));
          }),
      );
      return clean;
    });
    const controller = new AbortController();
    const waiting = sharedScan({ trivyDbUpdatedAt: before, signal: controller.signal });
    await vi.waitFor(() => expect(release).toBeDefined());
    controller.abort(new Error('gave up'));
    await expect(waiting).rejects.toThrow('gave up');

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getDigestScanCacheSize()).toBe(0);
    expect(getCurrentProvenance('trivy')).toBeUndefined();
  });
});

describe('a manual scan and the candidate scan after it', () => {
  const candidate = `ghcr.io/acme/web:2.1.0@sha256:${'c'.repeat(64)}`;

  /** The scan button: a rescan of the running image, shared by digest. */
  const scanRunning = async () =>
    (await sharedScan({ trivyDbUpdatedAt: await cachedDatabases(), reuseCachedResult: false }))
      .scanResult;

  beforeEach(() => {
    assets(asset('trivy'));
  });

  test('keep the provenance the fast lane reads while the database stays put', async () => {
    const running = await scanRunning();
    const update = await scanImageForVulnerabilities({ image: candidate });

    expect([running, update].map(isScanProvenanceCurrent)).toEqual([true, true]);
    // Before and after the running scan, then after the candidate.
    expect(statusReads()).toHaveLength(3);
  });

  test('leave a candidate scanned on a newer database without provenance', async () => {
    const running = await scanRunning();
    workerTrivyDatabase = day(2);

    const update = await scanImageForVulnerabilities({ image: candidate });

    expect(update.status).toBe('passed');
    expect(update.provenance).toBeUndefined();
    expect(isScanProvenanceCurrent(running)).toBe(false);
  });

  test('leave a candidate without provenance when its database cannot be read first', async () => {
    workerTrivyDatabase = new Error('worker lost');
    onNextScan(() => {
      workerTrivyDatabase = day(1);
      return clean;
    });

    const update = await scanImageForVulnerabilities({ image: candidate });

    expect(update.provenance).toBeUndefined();
  });
});

describe('local status reads in a scheduled batch', () => {
  test('are one before the batch and one after each scan', async () => {
    useSetup({ backend: 'command' });

    for (const letter of ['a', 'b', 'c', 'd']) {
      await sharedScan({
        digest: `sha256:${letter.repeat(64)}`,
        trivyDbUpdatedAt: await cachedDatabases(),
      });
    }

    expect(mockExecFile.mock.calls.filter(([, args]) => args[0] === 'version')).toHaveLength(5);
  });
});
