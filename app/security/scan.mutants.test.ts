import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());
const mockHasValidCommandPath = vi.hoisted(() => vi.fn());
const mockWarmTrivyDatabase = vi.hoisted(() => vi.fn(async () => 'ready'));
const mockDockerRuntime = vi.hoisted(() => ({
  run: vi.fn(),
  assets: {
    get: vi.fn(() => ({ state: 'ready' })),
    warm: vi.fn(),
  },
  sbomGenerator: 'trivy' as 'trivy' | 'syft',
}));
const warmupFactoryControl = vi.hoisted(() => ({
  options: undefined as
    | {
        run: (command: { command: string; args: string[]; timeoutMs: number }) => Promise<void>;
      }
    | undefined,
}));
const childProcessControl = vi.hoisted(() => ({
  execFileImpl: null as null | ((...args: unknown[]) => unknown),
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
    child: () => ({
      info: (...logArgs: unknown[]) => mockLogInfo(...logArgs),
      warn: (...logArgs: unknown[]) => mockLogWarn(...logArgs),
      error: (...logArgs: unknown[]) => mockLogError(...logArgs),
      debug: vi.fn(),
    }),
  },
}));

vi.mock('./runtime.js', () => ({
  hasValidCommandPath: (...args: unknown[]) => mockHasValidCommandPath(...args),
  getTrivyDatabaseStatus: async () => undefined,
}));

vi.mock('./scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => mockDockerRuntime,
}));

vi.mock('./trivy-warmup.js', async () => {
  const actual = await vi.importActual<typeof import('./trivy-warmup.js')>('./trivy-warmup.js');
  return {
    ...actual,
    createTrivyDatabaseWarmup: (options: NonNullable<typeof warmupFactoryControl.options>) => {
      warmupFactoryControl.options = options;
      return mockWarmTrivyDatabase;
    },
  };
});

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFile: (...args: unknown[]) => {
      if (childProcessControl.execFileImpl !== null) {
        return childProcessControl.execFileImpl(...args);
      }
      return (actual.execFile as (...callArgs: unknown[]) => unknown)(...args);
    },
  };
});

import {
  _resetErrorRetryFloorForTesting,
  _resetTrivyQueueForTesting,
  clearDigestScanCache,
  generateImageSbom,
  scanImageForVulnerabilities,
  verifyImageSignature,
} from './scan.js';

function createEnabledConfiguration() {
  return {
    enabled: true,
    scanner: 'trivy',
    backend: 'command',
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
    signature: {
      verify: true,
      cosign: {
        command: 'cosign',
        commandExplicit: true,
        workerImage: 'ghcr.io/sigstore/cosign/cosign@sha256:test',
        timeout: 60000,
        key: '',
        identity: '',
        issuer: '',
      },
    },
    sbom: {
      enabled: true,
      formats: ['spdx-json'],
      generator: 'auto',
    },
    syft: {
      command: 'syft',
      commandExplicit: true,
      timeout: 120000,
      workerImage: 'anchore/syft@sha256:test',
    },
  };
}

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;

let fakeBinDirectory: string;

beforeAll(() => {
  fakeBinDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-mut-bin-'));
  for (const name of ['trivy', 'grype', 'syft', 'cosign']) {
    fs.writeFileSync(path.join(fakeBinDirectory, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
});

afterAll(() => {
  fs.rmSync(fakeBinDirectory, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('PATH', fakeBinDirectory);
  childProcessControl.execFileImpl = null;
  _resetTrivyQueueForTesting();
  clearDigestScanCache();
  _resetErrorRetryFloorForTesting();
  mockHasValidCommandPath.mockReturnValue(true);
  mockWarmTrivyDatabase.mockResolvedValue('ready');
  mockDockerRuntime.run.mockResolvedValue(JSON.stringify({ Results: [] }));
  mockDockerRuntime.assets.get.mockReturnValue({ state: 'ready' });
  mockDockerRuntime.assets.warm.mockResolvedValue({ state: 'ready' });
  mockGetSecurityConfiguration.mockReturnValue(createEnabledConfiguration());
});

describe('runCommand lifecycle', () => {
  test('a command that ends after cancellation detaches the abort listener only once', async () => {
    let callback: ExecCallback | undefined;
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      callback = cb as ExecCallback;
      return { exitCode: null, kill: vi.fn(() => true) };
    };
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' });

    const scan = scanImageForVulnerabilities({ image: 'img:1', signal: controller.signal });
    await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    controller.abort(abortError);
    callback?.(Object.assign(new Error('terminated'), { killed: true, signal: 'SIGTERM' }), '', '');
    await expect(scan).rejects.toBe(abortError);

    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  test('cancelling when the launcher returned no child process does not throw from the handler', async () => {
    let abortHandler: (() => void) | undefined;
    const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    let aborted = false;
    const signal = {
      get aborted() {
        return aborted;
      },
      get reason() {
        return abortError;
      },
      addEventListener: vi.fn((_type: string, handler: () => void) => {
        abortHandler = handler;
      }),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    let callback: ExecCallback | undefined;
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      callback = cb as ExecCallback;
      return undefined;
    };

    const scan = scanImageForVulnerabilities({ image: 'img:1', signal });
    await vi.waitFor(() => expect(abortHandler).toBeTypeOf('function'));
    aborted = true;

    expect(() => abortHandler?.()).not.toThrow();
    callback?.(new Error('terminated'), '', '');
    await expect(scan).rejects.toBe(abortError);
  });

  test('keeps the process alive check off the heartbeat timer when it cannot be unref-ed', async () => {
    let callback: ExecCallback | undefined;
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      callback = cb as ExecCallback;
      return { exitCode: null, kill: vi.fn(() => true) };
    };
    const intervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(7 as unknown as NodeJS.Timeout);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);

    const scan = scanImageForVulnerabilities({ image: 'img:1' });
    await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
    callback?.(null, JSON.stringify({ Results: [] }), '');

    await expect(scan).resolves.toMatchObject({ status: 'passed' });
    expect(clearSpy).toHaveBeenCalledWith(7);
  });

  test('a failed command rejects with a named CommandExecutionError that carries its transient flag', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      trivy: { ...createEnabledConfiguration().trivy, server: '' },
    });
    await import('./scan.js');
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('boom'), { code: 'ECONNRESET' }),
        '',
        'connection reset by peer',
      );
      return { exitCode: 1 };
    };

    const rejection = await warmupFactoryControl
      .options!.run({ command: 'trivy', args: ['image'], timeoutMs: 1000 })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).name).toBe('CommandExecutionError');
    expect((rejection as Error).message).toBe(
      'Trivy database warm-up command failed (exit=ECONNRESET): connection reset by peer',
    );
    expect((rejection as { transient: boolean }).transient).toBe(true);
  });
});

describe('Trivy SBOM from an exported archive', () => {
  const imageId = ['sha256', '2'.repeat(64)].join(':');
  const image = `app2@${imageId}`;

  test('ignores the image source order and platform like the vulnerability scan does', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      trivy: { ...createEnabledConfiguration().trivy, imageSrc: 'remote' },
      sbom: { enabled: true, formats: ['cyclonedx-json'], generator: 'trivy' },
    });
    const seen: string[][] = [];
    childProcessControl.execFileImpl = (_command, args, _options, cb) => {
      seen.push(args as string[]);
      (cb as ExecCallback)(null, JSON.stringify({ bomFormat: 'CycloneDX' }), '');
      return { exitCode: 0 };
    };

    const result = await generateImageSbom({
      image,
      platform: 'linux/arm64',
      localImage: {
        imageId,
        exportImage: vi.fn(async () => Readable.from([Buffer.from('archive-bytes')])),
      },
    });

    expect(result.status).toBe('generated');
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain('--image-src');
    expect(seen[0]).not.toContain('--platform');
    expect(seen[0].slice(-2)[0]).toBe('--input');
    expect(seen[0]).toContain('cyclonedx');
  });
});

describe('local image export', () => {
  const imageId = ['sha256', '3'.repeat(64)].join(':');
  const image = `app3@${imageId}`;

  function useGrype() {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
    });
  }

  test('creates a private temp directory with the drydock prefix and removes it with force', async () => {
    useGrype();
    const mkdtempSpy = vi.spyOn(fs.promises, 'mkdtemp');
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      (cb as ExecCallback)(null, JSON.stringify({ matches: [] }), '');
      return { exitCode: 0 };
    };

    const result = await scanImageForVulnerabilities({
      image,
      localImage: {
        imageId,
        exportImage: vi.fn(async () => Readable.from([Buffer.from('bytes')])),
      },
    });

    expect(result.status).toBe('passed');
    expect(mkdtempSpy).toHaveBeenCalledWith(path.join(os.tmpdir(), 'drydock-local-image-'));
    const directory = (await mkdtempSpy.mock.results[0].value) as string;
    expect(rmSpy).toHaveBeenCalledWith(directory, { recursive: true, force: true });
    expect(fs.existsSync(directory)).toBe(false);
  });

  test('removes the directory with force when the export fails', async () => {
    useGrype();
    const mkdtempSpy = vi.spyOn(fs.promises, 'mkdtemp');
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    const result = await scanImageForVulnerabilities({
      image,
      localImage: {
        imageId,
        exportImage: vi.fn(async () => {
          throw new Error('engine refused');
        }),
      },
    });

    expect(result.status).toBe('error');
    const directory = (await mkdtempSpy.mock.results[0].value) as string;
    expect(rmSpy).toHaveBeenCalledWith(directory, { recursive: true, force: true });
  });

  test('names the reason from an error without a message', async () => {
    useGrype();

    const result = await scanImageForVulnerabilities({
      image,
      localImage: {
        imageId,
        exportImage: vi.fn(async () => {
          throw Object.assign(new Error(''), { code: 'EIO' });
        }),
      },
    });

    expect(result.error).toBe(
      `Could not export locally built image ${image} from the Docker engine (Unknown export error).`,
    );
    expect(mockLogError).toHaveBeenCalledWith(
      `Security scan failed (Could not export locally built image ${image} from the Docker engine (Unknown export error).)`,
    );
  });

  test('reports an export that rejects with nothing at all', async () => {
    useGrype();

    const result = await scanImageForVulnerabilities({
      image,
      localImage: {
        imageId,
        exportImage: vi.fn(() => Promise.reject(undefined)),
      },
    });

    expect(result.status).toBe('error');
    expect(result.error).toBe(
      `Could not export locally built image ${image} from the Docker engine (Unknown export error).`,
    );
  });

  test('adds the free-space hint for a full temp directory', async () => {
    useGrype();

    const result = await scanImageForVulnerabilities({
      image,
      localImage: {
        imageId,
        exportImage: vi.fn(async () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }),
      },
    });

    expect(result.error).toBe(
      `Could not export locally built image ${image} from the Docker engine (no space left on device). ${os.tmpdir()} is full; free space there or point TMPDIR at a larger volume.`,
    );
  });

  test('an empty export is rejected with its own message', async () => {
    useGrype();

    const result = await scanImageForVulnerabilities({
      image,
      localImage: { imageId, exportImage: vi.fn(async () => Readable.from([])) },
    });

    expect(result.error).toBe(
      `Could not export locally built image ${image} from the Docker engine (the engine returned an empty image archive).`,
    );
  });

  test('cancelling hands an engine stream without destroy no error and tells it why', async () => {
    useGrype();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, 'addEventListener');
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const plainIterable = {
      [Symbol.asyncIterator]: async function* () {
        await blocked;
        yield Buffer.from('late');
      },
    } as unknown as NodeJS.ReadableStream;

    const scan = scanImageForVulnerabilities({
      image,
      signal: controller.signal,
      localImage: { imageId, exportImage: vi.fn(async () => plainIterable) },
    });
    await vi.waitFor(() =>
      expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true }),
    );
    controller.abort('stop');
    release?.();

    await expect(scan).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Security scan aborted',
    });
  });

  test('cancelling destroys the engine stream with the abort reason or the default message', async () => {
    useGrype();
    const controller = new AbortController();
    const destroyed: unknown[] = [];
    const idle = new Readable({
      read() {},
      destroy(error, callback) {
        destroyed.push(error);
        callback(error);
      },
    });

    const exportImage = vi.fn(async () => idle);
    const scan = scanImageForVulnerabilities({
      image,
      signal: controller.signal,
      localImage: { imageId, exportImage },
    });
    await vi.waitFor(() => expect(exportImage).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort('plain string reason');

    await expect(scan).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Security scan aborted',
    });
    expect(destroyed[0]).toBeInstanceOf(Error);
    expect((destroyed[0] as Error).message).toBe('Security scan aborted');
  });
});

describe('verifyImageSignature cosign output', () => {
  async function verifyWithOutput(stdout: string) {
    childProcessControl.execFileImpl = (_command, _args, _options, cb) => {
      (cb as ExecCallback)(null, stdout, '');
      return { exitCode: 0 };
    };
    return verifyImageSignature({ image: 'registry.example.com/app:1' });
  }

  test('counts the entries of a JSON array', async () => {
    const result = await verifyWithOutput(JSON.stringify([{ a: 1 }, { b: 2 }, { c: 3 }]));
    expect(result).toMatchObject({ status: 'verified', signatures: 3 });
  });

  test('counts one JSON object per line', async () => {
    const result = await verifyWithOutput(`{"a":1}\n\n  {"b":2}  \nnot json\n{"c":3}\n`);
    expect(result).toMatchObject({ status: 'verified', signatures: 3 });
  });

  test('does not read the length of a JSON string as a signature count', async () => {
    const result = await verifyWithOutput('"abcdef"');
    expect(result).toMatchObject({ status: 'verified', signatures: 1 });
  });

  test('ignores lines that are valid JSON but not objects', async () => {
    const result = await verifyWithOutput('5\n"text"\n{"a":1}\nnull\n{"b":2}');
    expect(result).toMatchObject({ status: 'verified', signatures: 2 });
  });
});

describe('error message fallbacks', () => {
  function useWorkerCosign() {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
      signature: {
        ...createEnabledConfiguration().signature,
        cosign: { ...createEnabledConfiguration().signature.cosign, commandExplicit: false },
      },
    });
  }

  test.each([
    ['an object without a message', {}, 'Unknown signature verification error'],
    ['an empty message', { message: '' }, 'Unknown signature verification error'],
    ['a null rejection', null, 'Unknown signature verification error'],
    ['a string rejection', 'plain failure', 'Unknown signature verification error'],
    ['a non-string message', { message: 42 }, '42'],
  ])('verification failing with %s reports %s', async (_label, rejection, expected) => {
    useWorkerCosign();
    mockDockerRuntime.run.mockRejectedValueOnce(rejection);

    const result = await verifyImageSignature({ image: 'registry.example.com/app:1' });

    expect(result).toMatchObject({ status: 'error', signatures: 0, error: expected });
    expect(mockLogWarn).toHaveBeenCalledWith(`Signature verification error (${expected})`);
  });
});

describe('provider status and error aggregation', () => {
  function useBoth() {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'both',
    });
  }

  function respond(trivy: () => string | Error, grype: () => string | Error) {
    childProcessControl.execFileImpl = (command, _args, _options, cb) => {
      const outcome = (command === 'trivy' ? trivy : grype)();
      if (outcome instanceof Error) {
        (cb as ExecCallback)(Object.assign(outcome, { code: 'ERR_CHILD_PROCESS' }), '', '');
      } else {
        (cb as ExecCallback)(null, outcome, '');
      }
      return { exitCode: 0 };
    };
  }

  const trivyEmpty = JSON.stringify({ Results: [] });
  const grypeEmpty = JSON.stringify({ matches: [] });

  test('a clean scan passes with no error', async () => {
    respond(
      () => trivyEmpty,
      () => grypeEmpty,
    );
    useBoth();

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.status).toBe('passed');
    expect(result.error).toBeUndefined();
    expect('error' in result).toBe(false);
    expect(mockLogInfo).toHaveBeenCalledWith('Scan finished (0 vulnerabilities, 0 blocking)');
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test('one failing provider without findings makes an error that names the provider', async () => {
    respond(
      () => trivyEmpty,
      () => new Error('grype exploded'),
    );
    useBoth();

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.status).toBe('error');
    expect(result.error).toBe(
      'Grype: Grype command failed (exit=ERR_CHILD_PROCESS): grype exploded',
    );
  });

  test('both providers failing join their messages in provider order', async () => {
    respond(
      () => new Error('trivy exploded'),
      () => new Error('grype exploded'),
    );
    useBoth();

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.error).toBe(
      'Trivy: Trivy command failed (exit=ERR_CHILD_PROCESS): trivy exploded; Grype: Grype command failed (exit=ERR_CHILD_PROCESS): grype exploded',
    );
  });

  test('a blocking finding outranks a provider failure but keeps the error text', async () => {
    respond(
      () =>
        JSON.stringify({
          Results: [
            { Target: 't', Vulnerabilities: [{ VulnerabilityID: 'CVE-1', Severity: 'CRITICAL' }] },
          ],
        }),
      () => new Error('grype exploded'),
    );
    useBoth();

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.status).toBe('blocked');
    expect(result.blockingCount).toBe(1);
    expect(result.error).toBe(
      'Grype: Grype command failed (exit=ERR_CHILD_PROCESS): grype exploded',
    );
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test('a single failing scanner reports its message unprefixed and logs it as an error', async () => {
    respond(
      () => new Error('trivy exploded'),
      () => grypeEmpty,
    );

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Trivy command failed (exit=ERR_CHILD_PROCESS): trivy exploded');
    expect(mockLogError).toHaveBeenCalledWith(
      'Security scan failed (Trivy command failed (exit=ERR_CHILD_PROCESS): trivy exploded)',
    );
  });

  test('a finding both scanners report keeps the higher severity and the fix and links from either', async () => {
    respond(
      () =>
        JSON.stringify({
          Results: [
            {
              Target: 'layer',
              Vulnerabilities: [
                {
                  VulnerabilityID: 'CVE-9',
                  PkgName: 'pkg',
                  InstalledVersion: '1',
                  Severity: 'HIGH',
                },
              ],
            },
          ],
        }),
      () =>
        JSON.stringify({
          matches: [
            {
              vulnerability: {
                id: 'CVE-9',
                severity: 'Critical',
                fix: { versions: ['2'] },
                dataSource: 'https://example.test/CVE-9',
              },
              artifact: { name: 'pkg', version: '1', locations: [{ path: 'layer' }] },
            },
          ],
        }),
    );
    useBoth();

    const result = await scanImageForVulnerabilities({ image: 'img:1' });

    expect(result.vulnerabilities).toHaveLength(1);
    expect(result.vulnerabilities[0]).toMatchObject({
      id: 'CVE-9',
      severity: 'CRITICAL',
      scanners: ['grype', 'trivy'],
      fixedVersion: '2',
    });
    expect(result.summary).toMatchObject({ critical: 1, high: 0 });
    expect(result.severityIds).toStrictEqual({ critical: ['CVE-9'], high: [] });
  });
});

describe('SBOM generation messages', () => {
  test('a failing format is reported with its name and the fallback message when the error has none', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
      sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'], generator: 'syft' },
    });
    mockDockerRuntime.run
      .mockResolvedValueOnce(JSON.stringify({ spdxVersion: 'SPDX-2.3' }))
      .mockRejectedValueOnce({});

    const result = await generateImageSbom({ image: 'img:1' });

    expect(result.status).toBe('generated');
    expect(result.formats).toEqual(['spdx-json']);
    expect(result.error).toBe('cyclonedx-json: Unknown SBOM generation error');
    expect(mockLogWarn).toHaveBeenCalledWith(
      'SBOM generation partially failed (cyclonedx-json: Unknown SBOM generation error)',
    );
  });

  test('a format that returns invalid JSON is dropped and named in the partial failure', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
      sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'], generator: 'syft' },
    });
    mockDockerRuntime.run
      .mockResolvedValueOnce(JSON.stringify({ spdxVersion: 'SPDX-2.3' }))
      .mockResolvedValueOnce('not json');

    const result = await generateImageSbom({
      image: 'img:1',
      formats: ['spdx-json', 'cyclonedx-json', 'spdx-json'],
    });

    expect(result.formats).toEqual(['spdx-json']);
    expect(result.error).toMatch(/^cyclonedx-json: /);
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringMatching(/^SBOM generation partially failed \(cyclonedx-json: /),
    );
  });

  test('a clean run logs the generated formats joined by a comma and a space', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
      sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'], generator: 'syft' },
    });
    mockDockerRuntime.run.mockResolvedValue(JSON.stringify({ ok: true }));

    const result = await generateImageSbom({ image: 'img:1' });

    expect(result.status).toBe('generated');
    expect(result.error).toBeUndefined();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'SBOM generation finished (spdx-json, cyclonedx-json)',
    );
  });

  test('every format failing returns the joined errors', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
      sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'], generator: 'syft' },
    });
    mockDockerRuntime.run.mockRejectedValue(new Error('syft down'));

    const result = await generateImageSbom({ image: 'img:1' });

    expect(result).toMatchObject({
      status: 'error',
      generator: 'syft',
      formats: ['spdx-json', 'cyclonedx-json'],
      documentRefs: {},
      error: 'spdx-json: syft down; cyclonedx-json: syft down',
    });
    expect(result.documents).toBeUndefined();
  });

  test('a disabled scanner returns the misconfiguration message', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      enabled: false,
    });

    const result = await generateImageSbom({ image: 'img:1' });

    expect(result.error).toBe('Security scanner is disabled or misconfigured');
    expect(result.status).toBe('error');
  });
});
