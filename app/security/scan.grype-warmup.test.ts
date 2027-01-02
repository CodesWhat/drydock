import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockHasValidCommandPath = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());
const mockLogDebug = vi.hoisted(() => vi.fn());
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
      return { info: vi.fn(), warn: mockLogWarn, error: vi.fn(), debug: mockLogDebug };
    },
  },
}));
vi.mock('./runtime.js', () => ({
  hasValidCommandPath: (...args: unknown[]) => mockHasValidCommandPath(...args),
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

function configuration(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  };
}

const EMPTY_GRYPE_REPORT = JSON.stringify({ matches: [] });

let fakeBin: string;
beforeAll(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-grype-warmup-'));
  fs.writeFileSync(path.join(fakeBin, 'grype'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
});
afterAll(() => fs.rmSync(fakeBin, { recursive: true, force: true }));

interface ExecCall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

let calls: ExecCall[];
let scan: ScanModule;

/** Answers `db update` with `updateResult` and every scan with an empty report, a tick later. */
function stubGrype(updateResult: 'ok' | 'fail' = 'ok') {
  execControl.impl = (command, args, options, callback) => {
    const typedArgs = args as string[];
    calls.push({
      command: command as string,
      args: typedArgs,
      env: (options as { env: NodeJS.ProcessEnv }).env,
    });
    const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
    const isUpdate = typedArgs[0] === 'db';
    setImmediate(() => {
      if (isUpdate && updateResult === 'fail') {
        done(new Error('db update failed'), '', 'registry unavailable');
        return;
      }
      done(null, isUpdate ? '' : EMPTY_GRYPE_REPORT, '');
    });
    return { exitCode: 0 };
  };
}

const dbUpdates = () => calls.filter((call) => call.args[0] === 'db');
const imageScans = () => calls.filter((call) => call.args[0] !== 'db');

function useCacheWithAbandonedDownload() {
  const cache = fs.mkdtempSync(path.join(fakeBin, 'grype-cache-'));
  const download = path.join(cache, 'grype-db-download123');
  fs.mkdirSync(download);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(download, old, old);
  vi.stubEnv('GRYPE_DB_CACHE_DIR', cache);
  return download;
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv('PATH', fakeBin);
  vi.stubEnv('GRYPE_DB_CACHE_DIR', '/store/grype-cache');
  calls = [];
  execControl.impl = null;
  mockHasValidCommandPath.mockReturnValue(true);
  mockGetSecurityConfiguration.mockReturnValue(configuration());
  mockDockerRuntime.run.mockResolvedValue(EMPTY_GRYPE_REPORT);
  mockDockerRuntime.assets.get.mockReturnValue({ state: 'ready' });
  mockDockerRuntime.assets.warm.mockResolvedValue({ state: 'ready' });
  scan = await import('./scan.js');
});

afterEach(() => vi.unstubAllEnvs());

const images = ['img:1', 'img:2', 'img:3', 'img:4'];

describe('command mode', () => {
  test('removes abandoned downloads before launching the shared database update', async () => {
    const download = useCacheWithAbandonedDownload();
    stubGrype();
    const exec = execControl.impl!;
    execControl.impl = (...args) => {
      expect(fs.existsSync(download)).toBe(false);
      return exec(...args);
    };

    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');

    expect(dbUpdates()).toHaveLength(1);
  });

  test('logs a cache cleanup failure and still runs the shared database update', async () => {
    const download = useCacheWithAbandonedDownload();
    stubGrype();
    const lstat = vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(new Error('access denied'));

    try {
      await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');
    } finally {
      lstat.mockRestore();
    }

    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('access denied'));
    expect(fs.existsSync(download)).toBe(true);
    expect(dbUpdates()).toHaveLength(1);
  });

  test('concurrent Grype scans share one database update', async () => {
    stubGrype();

    const results = await Promise.all(
      images.map((image) => scan.scanImageForVulnerabilities({ image })),
    );

    expect(results.map((result) => result.status)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
    ]);
    expect(dbUpdates()).toHaveLength(1);
    expect(dbUpdates()[0]).toMatchObject({ command: 'grype', args: ['db', 'update'] });
    expect(dbUpdates()[0].env.GRYPE_DB_CACHE_DIR).toBe('/store/grype-cache');
    expect(imageScans()).toHaveLength(images.length);
    // Every scan waited for the update to finish before it started.
    expect(calls[0].args).toEqual(['db', 'update']);
  });

  test('passes GRYPE_DB_AUTO_UPDATE=false to every per-image scan but not the update', async () => {
    stubGrype();

    await Promise.all(images.map((image) => scan.scanImageForVulnerabilities({ image })));

    for (const call of imageScans()) {
      expect(call.env.GRYPE_DB_AUTO_UPDATE).toBe('false');
      expect(call.env.GRYPE_DB_CACHE_DIR).toBe('/store/grype-cache');
    }
    expect(dbUpdates()[0].env.GRYPE_DB_AUTO_UPDATE).toBeUndefined();
  });

  test('later scans reuse a fresh database without updating again', async () => {
    stubGrype();

    await scan.scanImageForVulnerabilities({ image: 'img:1' });
    await scan.scanImageForVulnerabilities({ image: 'img:2' });

    expect(dbUpdates()).toHaveLength(1);
    expect(imageScans()).toHaveLength(2);
  });

  test('a failed update is logged and the scans still run', async () => {
    stubGrype('fail');

    const results = await Promise.all(
      images.map((image) => scan.scanImageForVulnerabilities({ image })),
    );

    expect(results.map((result) => result.status)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
    ]);
    expect(dbUpdates()).toHaveLength(1);
    expect(imageScans()).toHaveLength(images.length);
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining('Grype database warm-up failed'),
    );
  });

  test('does not retry a failed update during its cooldown', async () => {
    stubGrype('fail');

    await scan.scanImageForVulnerabilities({ image: 'img:1' });
    await scan.scanImageForVulnerabilities({ image: 'img:2' });

    expect(dbUpdates()).toHaveLength(1);
    expect(imageScans()).toHaveLength(2);
  });

  test('an invalid Grype command fails the warm-up without running anything', async () => {
    stubGrype();
    mockHasValidCommandPath.mockReturnValue(false);

    await expect(scan.warmGrypeDatabase()).resolves.toBe('failed');

    expect(calls).toHaveLength(0);
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('is invalid'));
  });

  test('falls back to the grype command name when none is configured', async () => {
    stubGrype();
    mockGetSecurityConfiguration.mockReturnValue(
      configuration({
        grype: { ...configuration().grype, command: '' },
      }),
    );

    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');

    expect(dbUpdates()[0].command).toBe('grype');
  });

  test('logs a generic message when the failure has no message', async () => {
    stubGrype();
    execControl.impl = (_command, _args, _options, callback) => {
      (callback as (error: unknown, stdout: string, stderr: string) => void)(
        Object.assign(new Error(''), { code: 1 }),
        '',
        '',
      );
      return { exitCode: 0 };
    };

    await expect(scan.warmGrypeDatabase()).resolves.toBe('failed');

    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining('Grype database warm-up failed'),
    );
  });
});

describe('worker mode', () => {
  beforeEach(() => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({ backend: 'docker' }));
  });

  test('concurrent Grype scans share one worker warm-up and never run a local command', async () => {
    const results = await Promise.all(
      images.map((image) => scan.scanImageForVulnerabilities({ image })),
    );

    expect(results.map((result) => result.status)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
    ]);
    expect(mockDockerRuntime.assets.warm).toHaveBeenCalledTimes(1);
    expect(mockDockerRuntime.assets.warm).toHaveBeenCalledWith('grype');
    expect(mockDockerRuntime.run).toHaveBeenCalledTimes(images.length);
    expect(calls).toHaveLength(0);
  });

  test('passes GRYPE_DB_AUTO_UPDATE=false to every per-image worker scan', async () => {
    await Promise.all(images.map((image) => scan.scanImageForVulnerabilities({ image })));

    for (const [invocation] of mockDockerRuntime.run.mock.calls) {
      expect(invocation).toMatchObject({
        provider: 'grype',
        env: expect.objectContaining({ GRYPE_DB_AUTO_UPDATE: 'false' }),
      });
    }
  });

  test('a failed worker warm-up is logged and the scans still run', async () => {
    mockDockerRuntime.assets.warm.mockRejectedValue(new Error('worker image pull failed'));

    const results = await Promise.all(
      images.map((image) => scan.scanImageForVulnerabilities({ image })),
    );

    expect(results.map((result) => result.status)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
    ]);
    expect(mockDockerRuntime.assets.warm).toHaveBeenCalledTimes(1);
    expect(mockDockerRuntime.run).toHaveBeenCalledTimes(images.length);
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('worker image pull failed'));
  });
});

describe('operator opt-out', () => {
  test.each(['false', '0', 'FALSE', ' false '])(
    'skips the warm-up in command mode when GRYPE_DB_AUTO_UPDATE is %j',
    async (value) => {
      vi.stubEnv('GRYPE_DB_AUTO_UPDATE', value);
      stubGrype();

      const results = await Promise.all(
        images.map((image) => scan.scanImageForVulnerabilities({ image })),
      );

      expect(results.map((result) => result.status)).toEqual([
        'passed',
        'passed',
        'passed',
        'passed',
      ]);
      expect(dbUpdates()).toHaveLength(0);
      expect(imageScans()).toHaveLength(images.length);
      for (const call of imageScans()) {
        expect(call.env.GRYPE_DB_AUTO_UPDATE).toBe('false');
      }
    },
  );

  test('skips the warm-up in worker mode and logs the opt-out once at debug level', async () => {
    vi.stubEnv('GRYPE_DB_AUTO_UPDATE', 'false');
    mockGetSecurityConfiguration.mockReturnValue(configuration({ backend: 'docker' }));

    await Promise.all(images.map((image) => scan.scanImageForVulnerabilities({ image })));

    expect(mockDockerRuntime.assets.warm).not.toHaveBeenCalled();
    expect(mockDockerRuntime.run).toHaveBeenCalledTimes(images.length);
    expect(mockLogDebug).toHaveBeenCalledTimes(1);
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('GRYPE_DB_AUTO_UPDATE'));
  });

  test('warm-up returns skipped', async () => {
    const download = useCacheWithAbandonedDownload();
    vi.stubEnv('GRYPE_DB_AUTO_UPDATE', '0');

    await expect(scan.warmGrypeDatabase()).resolves.toBe('skipped');
    expect(fs.existsSync(download)).toBe(true);
  });

  test.each(['true', '1', ''])('still warms when GRYPE_DB_AUTO_UPDATE is %j', async (value) => {
    vi.stubEnv('GRYPE_DB_AUTO_UPDATE', value);
    stubGrype();

    await scan.scanImageForVulnerabilities({ image: 'img:1' });

    expect(dbUpdates()).toHaveLength(1);
  });
});

describe('operator config file', () => {
  test('carries the config file arguments into the command-mode update', async () => {
    stubGrype();
    mockGetSecurityConfiguration.mockReturnValue(
      configuration({
        grype: {
          ...configuration().grype,
          extraArgs: ['--quiet', '-c', '/etc/grype.yaml', '--platform', 'linux/arm64'],
        },
      }),
    );

    await scan.scanImageForVulnerabilities({ image: 'img:1' });

    expect(dbUpdates()[0].args).toEqual(['db', 'update', '-c', '/etc/grype.yaml']);
  });
});

describe('abort', () => {
  test('a scan whose signal is already aborted rejects without starting an update', async () => {
    stubGrype();
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    await expect(
      scan.scanImageForVulnerabilities({ image: 'img:1', signal: controller.signal }),
    ).rejects.toThrow('cancelled');

    expect(imageScans()).toHaveLength(0);
  });

  test('aborting while waiting on the update returns at once and the update keeps running', async () => {
    let finishUpdate!: () => void;
    execControl.impl = (command, args, options, callback) => {
      const typedArgs = args as string[];
      calls.push({
        command: command as string,
        args: typedArgs,
        env: (options as { env: NodeJS.ProcessEnv }).env,
      });
      const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
      if (typedArgs[0] === 'db') {
        finishUpdate = () => done(null, '', '');
      } else {
        setImmediate(() => done(null, EMPTY_GRYPE_REPORT, ''));
      }
      return { exitCode: 0 };
    };
    const controller = new AbortController();

    const cancelled = scan.scanImageForVulnerabilities({
      image: 'img:1',
      signal: controller.signal,
    });
    const other = scan.scanImageForVulnerabilities({ image: 'img:2' });
    await vi.waitFor(() => expect(dbUpdates()).toHaveLength(1));
    controller.abort(new Error('cancelled'));

    await expect(cancelled).rejects.toThrow('cancelled');
    expect(imageScans()).toHaveLength(0);

    finishUpdate();
    await expect(other).resolves.toMatchObject({ status: 'passed' });
    expect(dbUpdates()).toHaveLength(1);
    expect(imageScans()).toHaveLength(1);
  });

  test('the warm-up rejects at once for a signal that is already aborted', async () => {
    stubGrype();
    const controller = new AbortController();
    controller.abort();

    await expect(scan.warmGrypeDatabase(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  test('a signal that never aborts leaves the shared result untouched and removes its listener', async () => {
    stubGrype();
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');

    await expect(scan.warmGrypeDatabase(controller.signal)).resolves.toBe('ready');

    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('warm-up details', () => {
  test('logs under the grype warm-up component', () => {
    expect(mockLogChild).toHaveBeenCalledWith({ component: 'security.grype-warmup' });
  });

  test.each([
    ['trims a configured command', '  my-grype  ', 'my-grype'],
    ['uses the configured command', 'my-grype', 'my-grype'],
    ['falls back to grype for a blank command', '   ', 'grype'],
  ])('%s', async (_label, configured, expected) => {
    stubGrype();
    mockGetSecurityConfiguration.mockReturnValue(
      configuration({ grype: { ...configuration().grype, command: configured } }),
    );

    await expect(scan.warmGrypeDatabase()).resolves.toBe('ready');

    expect(dbUpdates()[0].command).toBe(expected);
  });

  test('names the warm-up in a failed update message', async () => {
    stubGrype('fail');

    await scan.warmGrypeDatabase();

    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining('Grype database warm-up command failed'),
    );
  });

  test('logs a generic message when a worker warm-up fails without a reason', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({ backend: 'docker' }));
    mockDockerRuntime.assets.warm.mockRejectedValue(undefined);

    await expect(scan.warmGrypeDatabase()).resolves.toBe('failed');

    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining('(Unknown Grype database warm-up error)'),
    );
  });

  test('reports the next warm-up time fifteen minutes after the failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
      mockGetSecurityConfiguration.mockReturnValue(configuration({ backend: 'docker' }));
      mockDockerRuntime.assets.warm.mockRejectedValue(new Error('pull failed'));

      await scan.warmGrypeDatabase();

      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('next warm-up at 2026-03-01T00:15:00.000Z'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('a signal aborted without an Error reason rejects with the default abort message', async () => {
    stubGrype();
    const controller = new AbortController();
    controller.abort('stop');

    await expect(scan.warmGrypeDatabase(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Security scan aborted',
    });
  });
});

describe('failure wording', () => {
  test('says scans use the database on disk and when the next warm-up is', async () => {
    stubGrype('fail');

    await scan.warmGrypeDatabase();

    const message = mockLogWarn.mock.calls.map(([line]) => String(line)).join('\n');
    expect(message).toContain('scans use the database already on disk');
    expect(message).toMatch(/they fail until the next warm-up at \d{4}-\d{2}-\d{2}T/);
  });
});
