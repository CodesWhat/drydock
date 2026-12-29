import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockHasValidCommandPath = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());
const mockLogChild = vi.hoisted(() => vi.fn());
const execControl = vi.hoisted(() => ({
  impl: null as null | ((...args: unknown[]) => unknown),
}));
const mockDockerRuntime = vi.hoisted(() => ({
  run: vi.fn(),
  stageInput: vi.fn(),
  removeInput: vi.fn(),
  assets: { get: vi.fn(), warm: vi.fn() },
  sbomGenerator: 'trivy' as 'trivy' | 'syft',
}));

vi.mock('../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../configuration/index.js')>(
    '../configuration/index.js',
  );
  return { ...actual, getSecurityConfiguration: () => mockGetSecurityConfiguration() };
});
vi.mock('../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      mockLogChild(bindings);
      return { info: vi.fn(), warn: mockLogWarn, error: vi.fn(), debug: vi.fn() };
    },
  },
}));
vi.mock('./runtime.js', () => ({
  hasValidCommandPath: (...args: unknown[]) => mockHasValidCommandPath(...args),
  getTrivyDatabaseStatus: async () => undefined,
}));
vi.mock('./scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => mockDockerRuntime,
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFile: (...args: unknown[]) =>
      execControl.impl
        ? execControl.impl(...args)
        : (actual.execFile as (...a: unknown[]) => unknown)(...args),
  };
});

type ScanModule = typeof import('./scan.js');

const HOUR_MS = 60 * 60 * 1000;

function configuration() {
  return {
    enabled: true,
    scanner: 'grype',
    backend: 'command',
    availabilityPolicy: 'warn',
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
    syft: { command: 'syft', commandExplicit: true, timeout: 120000, workerImage: 'x@sha256:t' },
    sbom: { enabled: false, formats: [], generator: 'trivy' },
    signature: { verify: false, cosign: {} },
  };
}

let fakeBin: string;
beforeAll(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-gaps-'));
  fs.writeFileSync(path.join(fakeBin, 'grype'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
});
afterAll(() => fs.rmSync(fakeBin, { recursive: true, force: true }));

interface ExecCall {
  args: string[];
  options: { timeout?: number; maxBuffer?: number };
}

let calls: ExecCall[];
let scan: ScanModule;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv('PATH', fakeBin);
  vi.stubEnv('GRYPE_DB_CACHE_DIR', '/store/grype-cache');
  vi.stubEnv('GRYPE_DB_AUTO_UPDATE', '');
  calls = [];
  execControl.impl = (_command, args, options, callback) => {
    calls.push({
      args: args as string[],
      options: options as ExecCall['options'],
    });
    setImmediate(() => (callback as (e: Error | null, o: string, s: string) => void)(null, '', ''));
    return { exitCode: 0 };
  };
  mockHasValidCommandPath.mockReturnValue(true);
  mockGetSecurityConfiguration.mockReturnValue(configuration());
  mockDockerRuntime.stageInput.mockResolvedValue(undefined);
  mockDockerRuntime.removeInput.mockResolvedValue(undefined);
  scan = await import('./scan.js');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  execControl.impl = null;
});

describe('Grype database warm-up limits', () => {
  test('runs `grype db update` with a ten minute timeout and a 512 KiB output cap', async () => {
    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');

    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['db', 'update']);
    expect(calls[0].options.timeout).toBe(10 * 60 * 1000);
    expect(calls[0].options.maxBuffer).toBe(512 * 1024);
  });

  test('keeps a successful update fresh for six hours and updates again at six hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    // The warm-up captures Date.now when the module loads, so load it under the fake clock.
    vi.resetModules();
    scan = await import('./scan.js');

    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');
    expect(calls).toHaveLength(1);

    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z').getTime() + 6 * HOUR_MS - 1);
    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');
    expect(calls).toHaveLength(1);

    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z').getTime() + 6 * HOUR_MS);
    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');
    expect(calls).toHaveLength(2);
  });
});

describe('both-provider merge identity', () => {
  const FALLBACK_LOOKALIKE = 'Stryker was here!';
  const trivyOutput = (
    results: Array<{ Target?: string; Vulnerabilities: Array<Record<string, unknown>> }>,
  ) => JSON.stringify({ Results: results });
  const finding = (overrides: Record<string, unknown> = {}) => ({
    VulnerabilityID: 'CVE-1',
    Severity: 'LOW',
    PkgName: 'openssl',
    InstalledVersion: '3.0.0',
    ...overrides,
  });

  async function scanBoth(output: string) {
    mockGetSecurityConfiguration.mockReturnValue({ ...configuration(), scanner: 'both' });
    execControl.impl = (command, args, _options, callback) => {
      const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
      const isGrypeUpdate = command === 'grype' && (args as string[])[0] === 'db';
      setImmediate(() =>
        done(null, command === 'trivy' ? output : isGrypeUpdate ? '' : '{"matches":[]}', ''),
      );
      return { exitCode: 0 };
    };
    return scan.scanImageForVulnerabilities({ image: 'repo/app:1' });
  }

  test.each([
    [
      'target',
      [
        { Vulnerabilities: [finding()] },
        { Target: FALLBACK_LOOKALIKE, Vulnerabilities: [finding()] },
      ],
    ],
    [
      'package name',
      [
        { Target: '/lib', Vulnerabilities: [finding({ PkgName: undefined })] },
        { Target: '/lib', Vulnerabilities: [finding({ PkgName: FALLBACK_LOOKALIKE })] },
      ],
    ],
    [
      'installed version',
      [
        { Target: '/lib', Vulnerabilities: [finding({ InstalledVersion: undefined })] },
        { Target: '/lib', Vulnerabilities: [finding({ InstalledVersion: FALLBACK_LOOKALIKE })] },
      ],
    ],
  ])(
    'a missing %s is not the same finding as one named like a placeholder',
    async (_label, results) => {
      const result = await scanBoth(trivyOutput(results));

      expect(result.vulnerabilities).toHaveLength(2);
    },
  );
});

describe('Grype provenance when the other provider fails', () => {
  test('still records the Grype provenance of a scan that errored overall', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ ...configuration(), scanner: 'both' });
    execControl.impl = (command, args, _options, callback) => {
      const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
      setImmediate(() => {
        if (command === 'trivy') {
          done(Object.assign(new Error('trivy down'), { code: 1 }), '', 'trivy down');
        } else if ((args as string[])[0] === 'db') {
          done(null, '', '');
        } else {
          done(
            null,
            JSON.stringify({
              matches: [],
              descriptor: {
                name: 'grype',
                version: '0.90.0',
                db: { built: '2026-12-01T01:00:00Z', checksum: 'sha256:abc' },
              },
            }),
            '',
          );
        }
      });
      return { exitCode: 0 };
    };
    const provenance = await import('./provenance.js');
    provenance.resetScannerProvenance();

    const result = await scan.scanImageForVulnerabilities({ image: 'repo/app:1' });

    expect(result.status).toBe('error');
    expect(result.provenance).toBeUndefined();
    expect(provenance.getCurrentProvenance('grype')).toEqual([
      { scanner: 'grype', version: '0.90.0', dbBuild: '2026-12-01T01:00:00Z#sha256:abc' },
    ]);
  });
});

describe('cosign output counting', () => {
  test('counts one multi-line JSON object as a single signature, not one per JSON-looking line', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...configuration(),
      signature: { verify: true, cosign: {} },
    });
    execControl.impl = (_command, _args, _options, callback) => {
      setImmediate(() =>
        (callback as (e: Error | null, o: string, s: string) => void)(
          null,
          '{"signatures":[\n{}\n,\n{}\n]}',
          '',
        ),
      );
      return { exitCode: 0 };
    };

    const result = await scan.verifyImageSignature({ image: 'repo/app:1' });

    expect(result.status).toBe('verified');
    expect(result.signatures).toBe(1);
  });

  test('trims every line of line-delimited output before parsing it', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...configuration(),
      signature: { verify: true, cosign: {} },
    });
    execControl.impl = (_command, _args, _options, callback) => {
      setImmediate(() =>
        (callback as (e: Error | null, o: string, s: string) => void)(
          null,
          '{"a":1}\n {"b":2} \n',
          '',
        ),
      );
      return { exitCode: 0 };
    };

    const result = await scan.verifyImageSignature({ image: 'repo/app:1' });

    expect(result.signatures).toBe(2);
  });
});

describe('locally built image export', () => {
  const staged = (overrides: Record<string, unknown> = {}) => ({
    hostFile: false,
    workerProvider: undefined as 'trivy' | undefined,
    ...overrides,
  });
  const sourceOf = (stream: () => unknown) =>
    new scan.SharedLocalImage({
      imageId: 'sha256:image',
      exportImage: async () => stream() as NodeJS.ReadableStream,
    });
  const tarStream = () => Readable.from([Buffer.from('tar-bytes')]);
  let cleanup: string[];

  beforeEach(() => {
    cleanup = [];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of cleanup) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('names an export failure LocalImageExportError', async () => {
    const image = sourceOf(() => {
      throw new Error('engine gone');
    });

    await expect(image.prepare('img:1', undefined, staged())).rejects.toMatchObject({
      name: 'LocalImageExportError',
      message: expect.stringContaining('engine gone'),
    });
  });

  test('exports from a stream that has no destroy method', async () => {
    const image = sourceOf(() => ({
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('tar-bytes');
      },
    }));

    const archive = await image.prepare('img:1', undefined, staged({ hostFile: true }));
    cleanup.push(path.dirname(archive.hostPath as string));

    expect(fs.readFileSync(archive.hostPath as string, 'utf8')).toBe('tar-bytes');
    await image.release();
  });

  test('a staging failure with no message names the unknown error', async () => {
    mockDockerRuntime.stageInput.mockRejectedValue(undefined);
    const image = sourceOf(tarStream);

    await expect(
      image.prepare('img:1', undefined, staged({ workerProvider: 'trivy' })),
    ).rejects.toMatchObject({
      name: 'LocalImageExportError',
      message: 'Could not stage locally built image img:1 for the scanner worker (Unknown error).',
    });
  });

  test('a scan cancelled with a non-Error reason during staging rejects with the default abort message', async () => {
    const controller = new AbortController();
    mockDockerRuntime.stageInput.mockImplementation(async () => {
      controller.abort('stop');
      throw new Error('stage failed');
    });
    const image = sourceOf(tarStream);

    await expect(
      image.prepare('img:1', controller.signal, staged({ workerProvider: 'trivy' })),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'Security scan aborted' });
  });

  test('a staged volume that cannot be removed is logged against the scan component', async () => {
    mockDockerRuntime.removeInput.mockRejectedValue(undefined);
    const image = sourceOf(tarStream);
    await image.prepare('img:1', undefined, staged({ workerProvider: 'trivy' }));
    mockLogChild.mockClear();

    await image.release();

    expect(mockLogChild).toHaveBeenCalledWith({ component: 'security.scan' });
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Could not remove scan-input volume for scan [0-9a-f-]+ \(Unknown error\); the startup and scheduled cleanup will retry$/,
      ),
    );
  });

  test('an exported archive that cannot be deleted is logged against the scan component', async () => {
    const image = sourceOf(tarStream);
    const archive = await image.prepare('img:1', undefined, staged({ hostFile: true }));
    cleanup.push(path.dirname(archive.hostPath as string));
    vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(undefined);
    mockLogChild.mockClear();

    await image.release();

    expect(mockLogChild).toHaveBeenCalledWith({ component: 'security.scan' });
    expect(mockLogWarn).toHaveBeenCalledWith(
      'Could not delete the exported image archive (Unknown error)',
    );
  });

  test('does not delete the spool a second time when no provider needed the host file', async () => {
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    const image = sourceOf(tarStream);
    await image.prepare('img:1', undefined, staged({ workerProvider: 'trivy' }));
    expect(rmSpy).toHaveBeenCalledTimes(1);

    await image.release();

    expect(rmSpy).toHaveBeenCalledTimes(1);
  });

  test('an extra release does not take a hold away from later retains', async () => {
    const image = sourceOf(tarStream);
    await image.release();
    await image.release();
    image.retain();
    image.retain();
    const archive = await image.prepare('img:1', undefined, staged({ hostFile: true }));
    cleanup.push(path.dirname(archive.hostPath as string));

    await image.release();

    expect(fs.existsSync(archive.hostPath as string)).toBe(true);
    await image.release();
    expect(fs.existsSync(archive.hostPath as string)).toBe(false);
  });
});
