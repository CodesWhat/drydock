import { getTrivyDatabaseStatus } from '../../../security/runtime.js';
import {
  _resetErrorRetryFloorForTesting,
  clearDigestScanCache,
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
const scans = () => mockRuntime.run.mock.calls.filter(([call]) => !call.args.includes('version'));

const inspection = (state: 'ready' | 'error') =>
  mockRuntime.assets.status.mockResolvedValue([
    {
      provider: 'trivy',
      state,
      resolvedDigest: digest,
      databaseUpdatedAt: '2026-07-12T01:00:00.000Z',
    },
  ]);

beforeEach(() => {
  clearDigestScanCache();
  _resetErrorRetryFloorForTesting();
  report = clean;
  mockGetSecurityConfiguration.mockReturnValue(configuration('docker'));
  mockRuntime.assets.get.mockReturnValue({ state: 'ready' });
  mockRuntime.run.mockReset();
  mockRuntime.run.mockImplementation(async ({ args }) => {
    if (args.includes('version')) {
      return '{}';
    }
    if (report instanceof Error) {
      throw report;
    }
    return report;
  });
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
    getTrivyDbUpdatedAt: async () => (await getTrivyDatabaseStatus())?.updatedAt,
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
    updateDigestScanCache(
      digest,
      { status: 'passed', scannedRef: image, blockingCount: 0 } as never,
      '',
    );

    const { fromCache } = await scanImageWithDedup({ image, digest }, DAY_MS);

    expect(fromCache).toBe(true);
  });
});
