import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockScannerAssetsStatus = vi.hoisted(() => vi.fn());
const mockScannerRun = vi.hoisted(() => vi.fn());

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

vi.mock('./scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => ({
    run: mockScannerRun,
    assets: { status: mockScannerAssetsStatus },
  }),
}));

import {
  clearTrivyDatabaseStatusCache,
  getSecurityRuntimeStatus,
  getTrivyDatabaseStatus,
  loadTrivyVersionPayload,
} from './runtime.js';

const trivyWorkerImage = `aquasec/trivy@sha256:${'a'.repeat(64)}`;
const grypeWorkerImage = `anchore/grype@sha256:${'b'.repeat(64)}`;
const cosignWorkerImage = `ghcr.io/sigstore/cosign/cosign@sha256:${'d'.repeat(64)}`;

function createConfiguration(explicit = true) {
  return {
    enabled: true,
    scanner: 'trivy',
    backend: 'auto',
    availabilityPolicy: 'block',
    gate: { mode: 'on', allowNoWorse: true },
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: {
      server: '',
      command: 'trivy',
      commandExplicit: explicit,
      timeout: 120000,
      workerImage: trivyWorkerImage,
    },
    grype: {
      command: 'grype',
      commandExplicit: explicit,
      timeout: 120000,
      workerImage: grypeWorkerImage,
    },
    syft: {
      command: 'syft',
      commandExplicit: explicit,
      timeout: 120000,
      workerImage: `anchore/syft@sha256:${'c'.repeat(64)}`,
    },
    signature: {
      verify: false,
      cosign: {
        command: 'cosign',
        commandExplicit: explicit,
        workerImage: cosignWorkerImage,
        timeout: 60000,
        key: '',
        identity: '',
        issuer: '',
      },
    },
    sbom: { enabled: false, formats: ['spdx-json'], generator: 'auto' },
  };
}

function execFileSucceeds() {
  childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
    (callback as (...args: unknown[]) => void)(null, 'ready', '');
    return { exitCode: 0 };
  };
}

function useConfiguration(overrides: Record<string, unknown>, explicit = true) {
  mockGetSecurityConfiguration.mockReturnValue({ ...createConfiguration(explicit), ...overrides });
}

let binDirectory: string;

/** What a worker answers when asked about its database. */
async function workerDatabaseAnswer({ args }: { args: string[] }) {
  return args[0] === 'db'
    ? JSON.stringify({ built: 'grype-built' })
    : JSON.stringify({ Version: '1', VulnerabilityDB: { UpdatedAt: 'trivy-updated' } });
}

beforeEach(() => {
  vi.resetAllMocks();
  childProcessControl.execFileImpl = null;
  clearTrivyDatabaseStatusCache();
  mockScannerAssetsStatus.mockResolvedValue([]);
  mockScannerRun.mockImplementation(workerDatabaseAnswer);
  binDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-runtime-mutants-'));
  vi.stubEnv('PATH', binDirectory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(binDirectory, { recursive: true, force: true });
});

describe('getTrivyDatabaseStatus worker fingerprint', () => {
  const assets = [
    { provider: 'trivy', state: 'ready', configuredImage: 'trivy:img' },
    { provider: 'grype', state: 'ready', configuredImage: 'grype:img' },
  ];

  test('fingerprints only the trivy asset when only trivy scans', async () => {
    useConfiguration({ scanner: 'trivy', backend: 'docker' });
    mockScannerAssetsStatus.mockResolvedValue(assets);

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'trivy:trivy:img:trivy-updated',
    });
  });

  test('fingerprints only the grype asset when only grype scans', async () => {
    useConfiguration({ scanner: 'grype', backend: 'docker' });
    mockScannerAssetsStatus.mockResolvedValue(assets);

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'grype:grype:img:grype-built',
    });
  });

  test('adds the local database when only the other scanner runs as a worker', async () => {
    fs.writeFileSync(path.join(binDirectory, 'grype'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    useConfiguration({ scanner: 'both', backend: 'auto' }, false);
    mockScannerAssetsStatus.mockResolvedValue(assets);
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      (callback as (...args: unknown[]) => void)(null, JSON.stringify({ built: 'local' }), '');
      return { exitCode: 0 };
    };

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'grype:local|trivy:trivy:img:trivy-updated',
    });
  });

  test.each([
    ['trivy', JSON.stringify({ VulnerabilityDB: { UpdatedAt: 'local' } }), 'trivy:local'],
    ['trivy', '{}', 'trivy:unnamed'],
    ['grype', '{}', 'grype:unnamed'],
  ])('reads a local %s database next to a worker', async (local, output, expected) => {
    fs.writeFileSync(path.join(binDirectory, local), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    useConfiguration({ scanner: 'both', backend: 'auto' }, false);
    mockScannerAssetsStatus.mockResolvedValue(assets);
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      (callback as (...args: unknown[]) => void)(null, output, '');
      return { exitCode: 0 };
    };
    const updatedAt =
      local === 'trivy'
        ? `grype:grype:img:grype-built|${expected}`
        : `${expected}|trivy:trivy:img:trivy-updated`;

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({ updatedAt });
  });

  test('runs the default command for a local scanner whose command is blank', async () => {
    fs.writeFileSync(path.join(binDirectory, 'grype'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    useConfiguration(
      { scanner: 'both', backend: 'auto', grype: { ...createConfiguration().grype, command: '' } },
      false,
    );
    mockScannerAssetsStatus.mockResolvedValue(assets);
    const execFileMock = vi.fn((_command, _args, _options, callback) => {
      callback(null, JSON.stringify({ built: 'local' }), '');
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'grype:local|trivy:trivy:img:trivy-updated',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      'grype',
      ['db', 'status', '-o', 'json'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  test('reads a local database again when a fresh answer is asked for', async () => {
    useConfiguration({ scanner: 'grype', backend: 'command' });
    let built = 'first';
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      (callback as (...args: unknown[]) => void)(null, JSON.stringify({ built }), '');
      return { exitCode: 0 };
    };
    await getTrivyDatabaseStatus();
    built = 'second';

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({ updatedAt: 'grype:first' });
    await expect(getTrivyDatabaseStatus({ fresh: true })).resolves.toEqual({
      updatedAt: 'grype:second',
    });
  });

  test('does not fall through to a command lookup when the asset status fails', async () => {
    useConfiguration({ scanner: 'trivy', backend: 'docker' });
    mockScannerAssetsStatus.mockRejectedValue(new Error('daemon unavailable'));
    const execFileMock = vi.fn((_command, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({ VulnerabilityDB: { UpdatedAt: '2025-06-01T00:00:00Z' } }),
        '',
      );
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('getTrivyDatabaseStatus command fingerprint', () => {
  test('trims the Grype database build timestamp', async () => {
    useConfiguration({ scanner: 'grype', backend: 'command' });
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      (callback as (...args: unknown[]) => void)(
        null,
        JSON.stringify({ built: '  2026-07-12T04:00:00.000Z\n' }),
        '',
      );
      return { exitCode: 0 };
    };

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'grype:2026-07-12T04:00:00.000Z',
    });
  });

  test.each([
    ['  /opt/grype  ', '/opt/grype'],
    ['   ', 'grype'],
    ['', 'grype'],
  ])('runs the combined Grype lookup with a normalized command (%j)', async (command, expected) => {
    useConfiguration({
      scanner: 'both',
      backend: 'command',
      grype: { ...createConfiguration().grype, command },
    });
    const execFileMock = vi.fn((invoked, _args, _options, callback) => {
      callback(
        null,
        invoked === 'trivy'
          ? JSON.stringify({ VulnerabilityDB: { UpdatedAt: '2025-06-01T00:00:00Z' } })
          : JSON.stringify({ built: '2026-07-12T04:00:00.000Z' }),
        '',
      );
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toMatchObject({
      updatedAt: 'grype:2026-07-12T04:00:00.000Z|trivy:2025-06-01T00:00:00Z',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      expected,
      ['db', 'status', '-o', 'json'],
      expect.any(Object),
      expect.any(Function),
    );
  });
});

describe('getSecurityRuntimeStatus SBOM generator', () => {
  test.each([
    ['trivy', 'grype', 'trivy'],
    ['trivy', 'both', 'trivy'],
    ['auto', 'trivy', 'trivy'],
    ['auto', 'both', 'trivy'],
    ['auto', 'grype', 'syft'],
    ['syft', 'trivy', 'syft'],
    ['syft', 'grype', 'syft'],
  ])('generator %s with scanner %s reports %s', async (generator, scanner, expected) => {
    useConfiguration({
      scanner,
      sbom: { enabled: false, formats: ['spdx-json'], generator },
    });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.sbom.generator).toBe(expected);
  });
});

describe('getSecurityRuntimeStatus command providers', () => {
  test('reports a ready Grype command in full', async () => {
    useConfiguration({ scanner: 'grype' });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.providers).toEqual([
      {
        provider: 'grype',
        role: 'scanner',
        enabled: true,
        command: 'grype',
        commandAvailable: true,
        status: 'ready',
        message: 'Grype is ready',
      },
    ]);
    expect(status.scanner).toMatchObject({
      enabled: true,
      command: 'grype',
      commandAvailable: true,
      status: 'ready',
      message: 'grype scanner is ready via command',
    });
  });

  test('joins both scanner commands in the scanner status', async () => {
    useConfiguration({ scanner: 'both' });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner.command).toBe('trivy, grype');
    expect(status.scanner.message).toBe('Both scanners are ready via command');
  });

  test('keeps an SBOM-only provider out of the scanner readiness check', async () => {
    useConfiguration({
      scanner: 'grype',
      sbom: { enabled: true, formats: ['spdx-json'], generator: 'trivy' },
    });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.providers.map(({ provider, role }) => [provider, role])).toEqual([
      ['grype', 'scanner'],
      ['trivy', 'sbom'],
    ]);
    expect(status.scanner.command).toBe('grype');
  });

  test('reports the scanner as not ready when no scanner provider is configured', async () => {
    useConfiguration({ scanner: '' });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner).toEqual({
      enabled: true,
      command: '',
      commandAvailable: false,
      status: 'missing',
      message: 'One or more configured scanner providers are unavailable',
      scanner: '',
      server: '',
    });
  });

  test('keeps the Trivy server in the status of a disabled scanner', async () => {
    useConfiguration({
      enabled: false,
      trivy: { ...createConfiguration().trivy, server: 'http://trivy.internal:4954' },
    });
    execFileSucceeds();

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner).toMatchObject({
      enabled: false,
      status: 'disabled',
      scanner: 'trivy',
      server: 'http://trivy.internal:4954',
    });
  });
});

describe('getSecurityRuntimeStatus worker providers', () => {
  function useDockerGrype() {
    useConfiguration({ scanner: 'grype', backend: 'docker' });
  }

  test('reports an unavailable Docker runtime for a worker provider in full', async () => {
    useDockerGrype();
    mockScannerAssetsStatus.mockRejectedValue(new Error('daemon unavailable'));

    const status = await getSecurityRuntimeStatus();

    expect(status.providers).toEqual([
      {
        provider: 'grype',
        role: 'scanner',
        enabled: true,
        command: grypeWorkerImage,
        commandAvailable: false,
        status: 'missing',
        message: 'daemon unavailable',
      },
    ]);
  });

  test('reports a ready worker asset in full', async () => {
    useDockerGrype();
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'grype', configuredImage: 'grype:configured', state: 'ready' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.providers).toEqual([
      {
        provider: 'grype',
        role: 'scanner',
        enabled: true,
        command: 'grype:configured',
        commandAvailable: true,
        status: 'ready',
        message: 'grype worker image is ready',
      },
    ]);
  });

  test('falls back to the configured worker image when the asset is missing', async () => {
    useDockerGrype();
    mockScannerAssetsStatus.mockResolvedValue([]);

    const status = await getSecurityRuntimeStatus();

    expect(status.providers).toEqual([
      {
        provider: 'grype',
        role: 'scanner',
        enabled: true,
        command: grypeWorkerImage,
        commandAvailable: false,
        status: 'missing',
        message: 'grype worker image is not ready',
      },
    ]);
  });

  test('surfaces the last error of an asset that is not ready', async () => {
    useDockerGrype();
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'grype', configuredImage: '', state: 'error', lastError: 'pull failed' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.providers[0]).toMatchObject({
      command: grypeWorkerImage,
      commandAvailable: false,
      status: 'missing',
      message: 'pull failed',
    });
  });

  test('uses the generic message for a not-ready asset without an error', async () => {
    useDockerGrype();
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'grype', configuredImage: 'grype:configured', state: 'pulling' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.providers[0]).toMatchObject({
      command: 'grype:configured',
      commandAvailable: false,
      status: 'missing',
      message: 'grype worker image is not ready',
    });
  });

  test('loads worker assets for a cosign worker even when every scanner runs as a command', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createConfiguration(false),
      scanner: 'grype',
      grype: { ...createConfiguration(false).grype, commandExplicit: true },
      signature: { ...createConfiguration(false).signature, verify: true },
    });
    execFileSucceeds();
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'cosign', configuredImage: cosignWorkerImage, state: 'ready' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(mockScannerAssetsStatus).toHaveBeenCalledTimes(1);
    expect(status.signature).toEqual({
      enabled: true,
      command: cosignWorkerImage,
      commandAvailable: true,
      status: 'ready',
      message: 'Cosign worker is ready for signature verification',
    });
    expect(status.ready).toBe(true);
  });
});

describe('loadTrivyVersionPayload command output', () => {
  test.each(['null', '42', '"0.58.0"'])(
    'rejects output that is not an object (%s)',
    async (output) => {
      useConfiguration({ backend: 'command' });
      childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
        (callback as (...args: unknown[]) => void)(null, output, '');
        return { exitCode: 0 };
      };

      await expect(loadTrivyVersionPayload()).rejects.toThrow('Trivy did not report its version');
    },
  );
});
