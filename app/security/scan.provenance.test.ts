import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockHasValidCommandPath = vi.hoisted(() => vi.fn(() => true));
const mockDockerRuntime = vi.hoisted(() => ({
  run: vi.fn(),
  assets: {
    status: vi.fn(async () => [{ provider: 'trivy', state: 'ready' }]),
    get: vi.fn(() => ({ state: 'ready' })),
    warm: vi.fn(),
  },
}));
const warmupControl = vi.hoisted(() => ({
  options: undefined as
    | {
        run: (command: { command: string; args: string[]; timeoutMs: number }) => Promise<void>;
      }
    | undefined,
}));
const childProcessControl = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../configuration/index.js')>(
    '../configuration/index.js',
  );
  return {
    ...actual,
    getSecurityConfiguration: (...args: unknown[]) => mockGetSecurityConfiguration(...args),
  };
});
vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));
vi.mock('./runtime.js', async () => {
  const actual = await vi.importActual<typeof import('./runtime.js')>('./runtime.js');
  return {
    ...actual,
    hasValidCommandPath: (...args: unknown[]) => mockHasValidCommandPath(...args),
  };
});
vi.mock('./scanner-runtime.js', () => ({ getDefaultScannerRuntime: () => mockDockerRuntime }));
vi.mock('./grype-warmup.js', () => ({
  createGrypeDatabaseWarmup: () => vi.fn(async () => 'ready'),
}));
vi.mock('./trivy-warmup.js', () => ({
  createTrivyDatabaseWarmup: (options: NonNullable<typeof warmupControl.options>) => {
    warmupControl.options = options;
    return vi.fn(async () => 'ready');
  },
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, execFile: (...args: unknown[]) => childProcessControl.execFile(...args) };
});

import {
  getCurrentProvenance,
  recordScannerProvenance,
  resetScannerProvenance,
} from './provenance.js';
import { clearTrivyDatabaseStatusCache } from './runtime.js';
import { _resetTrivyQueueForTesting, scanImageForVulnerabilities } from './scan.js';

function configuration(scanner: string, backend = 'command') {
  return {
    enabled: true,
    scanner,
    backend,
    availabilityPolicy: 'block',
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: {
      server: '',
      command: 'trivy',
      commandExplicit: true,
      timeout: 120000,
      maxOutputBytes: 64 * 1024 * 1024,
      imageSrc: '',
      workerImage: 'aquasec/trivy@sha256:test',
    },
    grype: {
      command: 'grype',
      commandExplicit: true,
      timeout: 120000,
      maxOutputBytes: 128 * 1024 * 1024,
      workerImage: 'anchore/grype@sha256:test',
    },
    signature: { verify: false, cosign: {} },
    sbom: { enabled: false, formats: [], generator: 'auto' },
    syft: { command: 'syft', commandExplicit: true, timeout: 1000, workerImage: 'x' },
  };
}

const trivyVersion = (updatedAt: string) =>
  JSON.stringify({
    Version: '0.58.0',
    VulnerabilityDB: { Version: 2, UpdatedAt: updatedAt },
  });

const grypeReport = (built: string) =>
  JSON.stringify({
    matches: [],
    descriptor: { name: 'grype', version: '0.90.0', db: { built, checksum: 'sha256:abc' } },
  });

let trivyDbUpdatedAt = '2026-12-01T00:00:00Z';
let versionResponse: string | Error = '';

/** Answers `trivy version`, a Trivy scan, and a Grype scan; counts every spawn by command. */
function installExec() {
  childProcessControl.execFile.mockImplementation(
    (
      command: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === 'trivy' && args[0] === 'version') {
        if (versionResponse instanceof Error) {
          callback(versionResponse, '', 'boom');
        } else {
          callback(null, versionResponse, '');
        }
      } else if (command === 'trivy') {
        callback(null, JSON.stringify({ Results: [] }), '');
      } else {
        callback(null, grypeReport('2026-12-01T01:00:00Z'), '');
      }
      return { exitCode: 0 };
    },
  );
}

const spawnsOf = (command: string, versionOnly?: boolean) =>
  childProcessControl.execFile.mock.calls.filter(
    ([name, args]: [string, string[]]) =>
      name === command && (versionOnly === undefined || (args[0] === 'version') === versionOnly),
  ).length;

beforeEach(() => {
  vi.clearAllMocks();
  resetScannerProvenance();
  clearTrivyDatabaseStatusCache();
  _resetTrivyQueueForTesting();
  mockHasValidCommandPath.mockReturnValue(true);
  mockDockerRuntime.assets.get.mockReturnValue({ state: 'ready' });
  trivyDbUpdatedAt = '2026-12-01T00:00:00Z';
  versionResponse = trivyVersion(trivyDbUpdatedAt);
  mockGetSecurityConfiguration.mockReturnValue(configuration('trivy'));
  installExec();
});

describe('scan provenance', () => {
  test('a Trivy scan records the version and DB build from trivy version', async () => {
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.provenance).toEqual([
      { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01T00:00:00Z' },
    ]);
    expect(getCurrentProvenance('trivy')).toEqual(result.provenance);
  });

  test('a Grype scan records the provenance from its own JSON with no extra spawn', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('grype'));
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.provenance).toEqual([
      { scanner: 'grype', version: '0.90.0', dbBuild: '2026-12-01T01:00:00Z#sha256:abc' },
    ]);
    expect(childProcessControl.execFile).toHaveBeenCalledTimes(1);
    expect(getCurrentProvenance('grype')).toEqual(result.provenance);
  });

  test('scanner both records one entry per provider', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('both'));
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.provenance?.map((entry) => entry.scanner)).toEqual(['grype', 'trivy']);
    expect(getCurrentProvenance('both')).toEqual(result.provenance);
  });

  test('a Trivy worker scan loads provenance through the runtime', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('trivy', 'docker'));
    mockDockerRuntime.run.mockImplementation(async ({ args }: { args: string[] }) =>
      args[0] === 'version' ? trivyVersion('2026-12-02') : JSON.stringify({ Results: [] }),
    );
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.provenance).toEqual([
      { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-02' },
    ]);
    expect(childProcessControl.execFile).not.toHaveBeenCalled();
  });

  test('reads the database once before the first scan and once after each', async () => {
    for (let index = 0; index < 4; index += 1) {
      await scanImageForVulnerabilities({ image: `repo/app:${index}` });
    }
    expect(spawnsOf('trivy', true)).toBe(5);
    expect(spawnsOf('trivy', false)).toBe(4);
  });

  test('Grype scans never spawn anything but the scan itself', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('grype'));
    for (let index = 0; index < 3; index += 1) {
      await scanImageForVulnerabilities({ image: `repo/app:${index}` });
    }
    expect(childProcessControl.execFile).toHaveBeenCalledTimes(3);
  });

  test('a database that differs from the one read before the scan gives no provenance', async () => {
    const result = await scanImageForVulnerabilities({
      image: 'repo/app:1',
      trivyDbUpdatedAt: 'trivy:2026-11-30T00:00:00Z',
    });
    expect(spawnsOf('trivy', true)).toBe(1);
    expect(result.provenance).toBeUndefined();
    expect(getCurrentProvenance('trivy')?.[0].dbBuild).toBe(`v2@${trivyDbUpdatedAt}`);
  });

  test('gives no provenance to the scan during which a warm-up moved the database', async () => {
    await scanImageForVulnerabilities({ image: 'repo/app:1' });
    versionResponse = trivyVersion('2026-12-04T00:00:00Z');
    await warmupControl.options?.run({ command: 'trivy', args: ['image'], timeoutMs: 1000 });
    expect(getCurrentProvenance('trivy')).toBeUndefined();

    const moved = await scanImageForVulnerabilities({ image: 'repo/app:2' });
    const next = await scanImageForVulnerabilities({ image: 'repo/app:3' });

    expect(moved.provenance).toBeUndefined();
    expect(next.provenance?.[0].dbBuild).toBe('v2@2026-12-04T00:00:00Z');
  });

  test('takes the new database after the Trivy worker was warmed', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('trivy', 'docker'));
    let dbUpdatedAt = '2026-12-02';
    mockDockerRuntime.run.mockImplementation(async ({ args }: { args: string[] }) =>
      args[0] === 'version' ? trivyVersion(dbUpdatedAt) : JSON.stringify({ Results: [] }),
    );
    await scanImageForVulnerabilities({ image: 'repo/app:1' });
    mockDockerRuntime.assets.get.mockReturnValue({ state: 'missing' });
    dbUpdatedAt = '2026-12-05';
    const moved = await scanImageForVulnerabilities({ image: 'repo/app:2' });
    expect(mockDockerRuntime.assets.warm).toHaveBeenCalledWith('trivy');
    expect(moved.provenance).toBeUndefined();
    expect(getCurrentProvenance('trivy')?.[0].dbBuild).toBe('v2@2026-12-05');
  });

  test('a scan whose provenance cannot be resolved is stored without it, and still passes', async () => {
    versionResponse = new Error('trivy version failed');
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.status).toBe('passed');
    expect(result.provenance).toBeUndefined();
    expect('provenance' in result).toBe(false);
    expect(getCurrentProvenance('trivy')).toBeUndefined();
  });

  test('a failed scan records no provenance', async () => {
    childProcessControl.execFile.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (e: Error) => void) => {
        callback(new Error('scan failed'));
        return { exitCode: 1 };
      },
    );
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.status).toBe('error');
    expect(result.provenance).toBeUndefined();
  });

  test('an abandoned Grype scan that returns late keeps the newer provenance current', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('grype', 'docker'));
    let releaseOld: (output: string) => void = () => undefined;
    mockDockerRuntime.run
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseOld = resolve;
          }),
      )
      .mockResolvedValue(grypeReport('2026-12-02T01:00:00Z'));
    const controller = new AbortController();
    const abandoned = scanImageForVulnerabilities({
      image: 'repo/app:1',
      signal: controller.signal,
    });
    const settled = abandoned.catch(() => undefined);
    await vi.waitFor(() => expect(mockDockerRuntime.run).toHaveBeenCalledTimes(1));
    controller.abort(new Error('gave up'));
    const newer = await scanImageForVulnerabilities({ image: 'repo/app:2' });

    releaseOld(grypeReport('2026-12-01T01:00:00Z'));
    await settled;

    expect(getCurrentProvenance('grype')).toEqual(newer.provenance);
  });

  test('a Grype report without a descriptor leaves the scan without provenance', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('grype'));
    recordScannerProvenance({ scanner: 'grype', version: 'old', dbBuild: 'old' });
    childProcessControl.execFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        callback(null, JSON.stringify({ matches: [] }), '');
        return { exitCode: 0 };
      },
    );
    const result = await scanImageForVulnerabilities({ image: 'repo/app:1' });
    expect(result.provenance).toBeUndefined();
  });
});
