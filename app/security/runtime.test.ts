import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';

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
  getScannerAssetManager,
  getSecurityRuntimeStatus,
  getTrivyDatabaseStatus,
  hasValidCommandPath,
} from './runtime.js';

function createEnabledConfiguration() {
  return {
    enabled: true,
    scanner: 'trivy',
    backend: 'command',
    availabilityPolicy: 'block',
    gate: { mode: 'on', allowNoWorse: true },
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: {
      server: '',
      command: 'trivy',
      commandExplicit: true,
      timeout: 120000,
      workerImage: `aquasec/trivy@sha256:${'a'.repeat(64)}`,
    },
    grype: {
      command: 'grype',
      commandExplicit: true,
      timeout: 120000,
      workerImage: `anchore/grype@sha256:${'b'.repeat(64)}`,
    },
    syft: {
      command: 'syft',
      commandExplicit: true,
      timeout: 120000,
      workerImage: `anchore/syft@sha256:${'c'.repeat(64)}`,
    },
    signature: {
      verify: true,
      cosign: {
        command: 'cosign',
        commandExplicit: true,
        workerImage: `ghcr.io/sigstore/cosign/cosign@sha256:${'d'.repeat(64)}`,
        timeout: 60000,
        key: '',
        identity: '',
        issuer: '',
      },
    },
    sbom: {
      enabled: false,
      formats: ['spdx-json'],
      generator: 'auto',
    },
  };
}

/** What a worker answers when asked about its database. */
async function workerDatabaseAnswer({ args }: { args: string[] }) {
  return args[0] === 'db'
    ? JSON.stringify({ built: 'grype-built' })
    : JSON.stringify({ Version: '1', VulnerabilityDB: { UpdatedAt: 'trivy-updated' } });
}

beforeEach(() => {
  vi.resetAllMocks();
  childProcessControl.execFileImpl = null;
  mockGetSecurityConfiguration.mockReturnValue(createEnabledConfiguration());
  clearTrivyDatabaseStatusCache();
  mockScannerAssetsStatus.mockResolvedValue([]);
  mockScannerRun.mockImplementation(workerDatabaseAnswer);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

test('hasValidCommandPath should reject Windows absolute paths on non-Windows runtimes', () => {
  if (process.platform === 'win32') {
    return;
  }

  expect(hasValidCommandPath('C:\\malicious\\trivy')).toBe(false);
});

test('hasValidCommandPath should accept Windows absolute paths when runtime platform is win32', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', {
      value: 'win32',
    });
    expect(hasValidCommandPath('C:\\Program Files\\Trivy\\trivy.exe')).toBe(true);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, 'platform', originalDescriptor);
    }
  }
});

test('hasValidCommandPath should accept bare commands and reject unsafe shell characters', () => {
  expect(hasValidCommandPath('trivy')).toBe(true);
  expect(hasValidCommandPath('trivy;echo')).toBe(false);
  expect(hasValidCommandPath('trivy\0echo')).toBe(false);
});

test('getSecurityRuntimeStatus should report ready when trivy is available', async () => {
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'version', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(status).toMatchObject({
    checkedAt: expect.any(String),
    ready: true,
    scanner: {
      enabled: true,
      command: 'trivy',
      commandAvailable: true,
      status: 'ready',
      message: 'Trivy client is ready',
      scanner: 'trivy',
      server: '',
    },
    signature: {
      enabled: true,
      command: 'cosign',
      commandAvailable: true,
      status: 'ready',
      message: 'Cosign is ready for signature verification',
    },
    sbom: {
      enabled: false,
      formats: ['spdx-json'],
    },
    requirements: [],
  });
  expect(execFileMock).toHaveBeenCalledTimes(2);
  expect(execFileMock).toHaveBeenNthCalledWith(
    1,
    'trivy',
    ['--version'],
    expect.objectContaining({ timeout: 4000, maxBuffer: 256 * 1024, env: process.env }),
    expect.any(Function),
  );
  expect(execFileMock).toHaveBeenNthCalledWith(
    2,
    'cosign',
    ['--version'],
    expect.objectContaining({ timeout: 4000, maxBuffer: 256 * 1024, env: process.env }),
    expect.any(Function),
  );
});

test('getSecurityRuntimeStatus should default an absent gate configuration to on', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    gate: undefined,
  });
  childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
    callback(null, 'version', '');
    return { exitCode: 0 };
  };

  const status = await getSecurityRuntimeStatus();

  expect(status.gate).toEqual({
    mode: 'on',
    allowNoWorse: false,
  });
});

test('getSecurityRuntimeStatus should report missing trivy command', async () => {
  const execFileMock = vi.fn((command, _args, _options, callback) => {
    const error = new Error('missing binary') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    callback(error, '', '');
    return { exitCode: 1 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(status.ready).toBe(false);
  expect(status.scanner).toEqual({
    enabled: true,
    command: 'trivy',
    commandAvailable: false,
    status: 'missing',
    message: 'Trivy command "trivy" is not available in this runtime',
    scanner: 'trivy',
    server: '',
  });
  expect(status.requirements).toEqual([
    'Install trivy (configured command: "trivy")',
    'Install cosign (configured command: "cosign")',
  ]);
});

test.each(['EACCES', 'EPERM'])(
  'getSecurityRuntimeStatus should report scanner command as unavailable when exec returns %s',
  async (errorCode) => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      signature: {
        ...createEnabledConfiguration().signature,
        verify: false,
      },
    });
    const execFileMock = vi.fn((_command, _args, _options, callback) => {
      const error = new Error('permission denied') as NodeJS.ErrnoException;
      error.code = errorCode;
      callback(error, '', '');
      return { exitCode: 1 };
    });
    childProcessControl.execFileImpl = execFileMock;

    const status = await getSecurityRuntimeStatus();

    expect(status.ready).toBe(false);
    expect(status.scanner.status).toBe('missing');
    expect(status.scanner.commandAvailable).toBe(false);
    expect(status.scanner.message).toContain('not available');
    expect(status.requirements).toContain('Install trivy (configured command: "trivy")');
  },
);

test('getSecurityRuntimeStatus should report disabled scanner when not configured', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    enabled: false,
    scanner: '',
  });

  const status = await getSecurityRuntimeStatus();

  expect(status.ready).toBe(false);
  expect(status.scanner).toEqual({
    enabled: false,
    command: '',
    commandAvailable: null,
    status: 'disabled',
    message: 'Vulnerability scanner is disabled',
    scanner: '',
    server: '',
  });
});

test('getSecurityRuntimeStatus should report Grype command readiness', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    scanner: 'grype',
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).toHaveBeenCalledWith(
    'grype',
    ['--version'],
    expect.any(Object),
    expect.any(Function),
  );
  expect(status.ready).toBe(true);
  expect(status.scanner).toMatchObject({
    enabled: true,
    command: 'grype',
    commandAvailable: true,
    status: 'ready',
    scanner: 'grype',
  });
  expect(status.signature).toEqual({
    enabled: false,
    command: '',
    commandAvailable: null,
    status: 'disabled',
    message: 'Signature verification is disabled',
  });
  expect(status.requirements).toEqual([]);
});

test('getSecurityRuntimeStatus reports Docker worker asset health', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    scanner: 'both',
    backend: 'docker',
    signature: { ...createEnabledConfiguration().signature, verify: false },
  });
  mockScannerAssetsStatus.mockResolvedValue([
    {
      provider: 'trivy',
      backend: 'docker',
      configuredImage: createEnabledConfiguration().trivy.workerImage,
      resolvedDigest: `sha256:${'a'.repeat(64)}`,
      version: '0.69.3',
      state: 'ready',
    },
    {
      provider: 'grype',
      backend: 'docker',
      configuredImage: createEnabledConfiguration().grype.workerImage,
      resolvedDigest: `sha256:${'b'.repeat(64)}`,
      version: '0.110.0',
      state: 'ready',
    },
  ]);

  const status = await getSecurityRuntimeStatus();

  expect(status).toMatchObject({
    ready: true,
    backend: 'docker',
    scanner: {
      scanner: 'both',
      status: 'ready',
      message: 'Both scanners are ready via docker',
    },
    providers: [
      { provider: 'trivy', status: 'ready' },
      { provider: 'grype', status: 'ready' },
    ],
  });
  expect(status.assets).toHaveLength(2);
  expect(childProcessControl.execFileImpl).toBeNull();
});

test('getSecurityRuntimeStatus reports command scanner and SBOM providers with default commands', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    scanner: 'grype',
    backend: '',
    availabilityPolicy: '',
    syft: { ...createEnabledConfiguration().syft, command: undefined },
    signature: { ...createEnabledConfiguration().signature, verify: false },
    sbom: { enabled: true, formats: ['spdx-json'], generator: 'auto' },
  });
  childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
    callback(null, 'ready', '');
    return { exitCode: 0 };
  };

  const status = await getSecurityRuntimeStatus();

  expect(status).toMatchObject({
    ready: true,
    backend: 'auto',
    availabilityPolicy: 'block',
    gate: { mode: 'on', allowNoWorse: true },
    sbom: { enabled: true, generator: 'syft' },
    providers: [
      { provider: 'grype', role: 'scanner', command: 'grype', status: 'ready' },
      { provider: 'syft', role: 'sbom', command: 'syft', status: 'ready' },
    ],
  });
});

test('getSecurityRuntimeStatus explains missing Docker scanner and SBOM assets', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    scanner: 'both',
    backend: 'docker',
    signature: { ...createEnabledConfiguration().signature, verify: false },
    sbom: { enabled: true, formats: ['spdx-json'], generator: 'syft' },
  });
  mockScannerAssetsStatus.mockResolvedValue([
    {
      provider: 'trivy',
      backend: 'docker',
      state: 'ready',
    },
    {
      provider: 'grype',
      backend: 'docker',
      configuredImage: 'custom/grype@sha256:abc',
      state: 'error',
      lastError: 'Grype database warmup failed',
    },
    {
      provider: 'syft',
      backend: 'docker',
      configuredImage: 'custom/syft@sha256:def',
      state: 'missing',
    },
  ]);

  const status = await getSecurityRuntimeStatus();

  expect(status.ready).toBe(false);
  expect(status.scanner).toMatchObject({
    status: 'missing',
    message: 'Grype database warmup failed',
  });
  expect(status.providers).toEqual([
    expect.objectContaining({
      provider: 'trivy',
      role: 'scanner',
      command: createEnabledConfiguration().trivy.workerImage,
      status: 'ready',
    }),
    expect.objectContaining({
      provider: 'grype',
      role: 'scanner',
      command: 'custom/grype@sha256:abc',
      status: 'missing',
      message: 'Grype database warmup failed',
    }),
    expect.objectContaining({
      provider: 'syft',
      role: 'sbom',
      status: 'missing',
      message: 'syft worker image is not ready',
    }),
  ]);
  expect(status.requirements).toEqual([
    expect.stringContaining('Pull and warm grype worker'),
    expect.stringContaining('Pull and warm syft worker'),
  ]);
});

test.each([
  [new Error('Docker daemon unavailable'), 'Docker daemon unavailable'],
  ['socket closed', 'Docker scanner runtime is unavailable'],
])(
  'getSecurityRuntimeStatus normalizes Docker runtime status failures',
  async (failure, message) => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
      backend: 'docker',
      signature: { ...createEnabledConfiguration().signature, verify: false },
      sbom: { enabled: true, formats: ['spdx-json'], generator: 'syft' },
    });
    mockScannerAssetsStatus.mockRejectedValue(failure);

    const status = await getSecurityRuntimeStatus();

    expect(status.ready).toBe(false);
    expect(status.providers).toEqual([
      expect.objectContaining({ provider: 'grype', role: 'scanner', message }),
      expect.objectContaining({ provider: 'syft', role: 'sbom', message }),
    ]);
  },
);

test('getScannerAssetManager returns the default runtime manager', () => {
  expect(getScannerAssetManager().status).toBe(mockScannerAssetsStatus);
});

test('getSecurityRuntimeStatus should report missing cosign when signature verification is enabled', async () => {
  const execFileMock = vi.fn((command, _args, _options, callback) => {
    if (command === 'trivy') {
      callback(null, 'trivy 0.1.0', '');
      return { exitCode: 0 };
    }
    const error = new Error('missing cosign') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    callback(error, '', '');
    return { exitCode: 1 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(status.ready).toBe(false);
  expect(status.signature).toEqual({
    enabled: true,
    command: 'cosign',
    commandAvailable: false,
    status: 'missing',
    message: 'Cosign command "cosign" is not available in this runtime',
  });
  expect(status.requirements).toEqual(['Install cosign (configured command: "cosign")']);
});

test('getSecurityRuntimeStatus should treat non-zero exit as command available', async () => {
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    const error = new Error('unsupported version flag') as NodeJS.ErrnoException;
    error.code = '1';
    callback(error, '', 'unsupported flag');
    return { exitCode: 1 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(status.scanner.status).toBe('ready');
  expect(status.scanner.commandAvailable).toBe(true);
  expect(status.signature.status).toBe('ready');
  expect(status.signature.message).toBe('Cosign is ready for signature verification');
});

test('getSecurityRuntimeStatus should include server mode message when trivy server is configured', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    trivy: {
      ...createEnabledConfiguration().trivy,
      server: 'http://trivy:4954',
    },
  });
  childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  };

  const status = await getSecurityRuntimeStatus();

  expect(status.scanner.server).toBe('http://trivy:4954');
  expect(status.scanner.message).toBe('Trivy client is ready (server mode enabled)');
});

test('getSecurityRuntimeStatus should reject relative scanner command paths', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    trivy: {
      ...createEnabledConfiguration().trivy,
      command: '../bin/trivy',
    },
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).not.toHaveBeenCalled();
  expect(status.ready).toBe(false);
  expect(status.scanner.status).toBe('missing');
  expect(status.scanner.commandAvailable).toBe(false);
  expect(status.scanner.message).toContain('invalid');
});

test('getSecurityRuntimeStatus should reject scanner commands with shell metacharacters', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    trivy: {
      ...createEnabledConfiguration().trivy,
      command: 'trivy;echo',
    },
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).not.toHaveBeenCalled();
  expect(status.ready).toBe(false);
  expect(status.scanner.status).toBe('missing');
  expect(status.scanner.commandAvailable).toBe(false);
  expect(status.scanner.message).toContain('invalid');
});

test('getSecurityRuntimeStatus should treat blank scanner command as unavailable', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    trivy: {
      ...createEnabledConfiguration().trivy,
      command: '   ',
    },
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).not.toHaveBeenCalled();
  expect(status.ready).toBe(false);
  expect(status.scanner.status).toBe('missing');
  expect(status.scanner.commandAvailable).toBe(false);
  expect(status.scanner.message).toContain('not available');
});

test('getSecurityRuntimeStatus should fallback to default trivy command when scanner command is empty', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    trivy: {
      ...createEnabledConfiguration().trivy,
      command: '',
    },
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).toHaveBeenCalledWith(
    'trivy',
    ['--version'],
    expect.objectContaining({ timeout: 4000 }),
    expect.any(Function),
  );
  expect(status.scanner.command).toBe('trivy');
  expect(status.scanner.status).toBe('ready');
});

test('getSecurityRuntimeStatus should reject signature commands with shell metacharacters', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    signature: {
      ...createEnabledConfiguration().signature,
      verify: true,
      cosign: {
        ...createEnabledConfiguration().signature.cosign,
        command: 'co$sign|cat',
      },
    },
  });
  const execFileMock = vi.fn((command, _args, _options, callback) => {
    if (command === 'trivy') {
      callback(null, 'ok', '');
      return { exitCode: 0 };
    }
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).toHaveBeenCalledTimes(1);
  expect(execFileMock).toHaveBeenCalledWith(
    'trivy',
    ['--version'],
    expect.objectContaining({ timeout: 4000 }),
    expect.any(Function),
  );
  expect(status.signature.status).toBe('missing');
  expect(status.signature.commandAvailable).toBe(false);
  expect(status.signature.message).toContain('invalid');
});

test('getSecurityRuntimeStatus should reject relative signature command paths', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    signature: {
      ...createEnabledConfiguration().signature,
      verify: true,
      cosign: {
        ...createEnabledConfiguration().signature.cosign,
        command: '../bin/cosign',
      },
    },
  });
  const execFileMock = vi.fn((command, _args, _options, callback) => {
    if (command === 'trivy') {
      callback(null, 'ok', '');
      return { exitCode: 0 };
    }
    callback(null, 'ok', '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).toHaveBeenCalledTimes(1);
  expect(execFileMock).toHaveBeenCalledWith(
    'trivy',
    ['--version'],
    expect.objectContaining({ timeout: 4000 }),
    expect.any(Function),
  );
  expect(status.signature.status).toBe('missing');
  expect(status.signature.commandAvailable).toBe(false);
  expect(status.signature.message).toContain('invalid');
});

test.each(['EACCES', 'EPERM'])(
  'getSecurityRuntimeStatus should report signature command as unavailable when exec returns %s',
  async (errorCode) => {
    const execFileMock = vi.fn((command, _args, _options, callback) => {
      if (command === 'trivy') {
        callback(null, 'trivy 0.1.0', '');
        return { exitCode: 0 };
      }
      const error = new Error('permission denied') as NodeJS.ErrnoException;
      error.code = errorCode;
      callback(error, '', '');
      return { exitCode: 1 };
    });
    childProcessControl.execFileImpl = execFileMock;

    const status = await getSecurityRuntimeStatus();

    expect(status.ready).toBe(false);
    expect(status.signature.status).toBe('missing');
    expect(status.signature.commandAvailable).toBe(false);
    expect(status.signature.message).toContain('not available');
    expect(status.requirements).toContain('Install cosign (configured command: "cosign")');
  },
);

test('getSecurityRuntimeStatus should report scanner command as unavailable when exec returns ETIMEDOUT', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    signature: {
      ...createEnabledConfiguration().signature,
      verify: false,
    },
  });
  const execFileMock = vi.fn((_command, _args, _options, callback) => {
    const error = new Error('timed out') as NodeJS.ErrnoException;
    error.code = 'ETIMEDOUT';
    callback(error, '', '');
    return { exitCode: 1 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(status.ready).toBe(false);
  expect(status.scanner.commandAvailable).toBe(false);
  expect(status.scanner.message).toBe('Trivy command "trivy" is not available in this runtime');
  expect(status.signature).toEqual({
    enabled: false,
    command: '',
    commandAvailable: null,
    status: 'disabled',
    message: 'Signature verification is disabled',
  });
  expect(status.requirements).toEqual(['Install trivy (configured command: "trivy")']);
});

test('getSecurityRuntimeStatus should fallback to default cosign command when signature command is empty', async () => {
  mockGetSecurityConfiguration.mockReturnValue({
    ...createEnabledConfiguration(),
    signature: {
      ...createEnabledConfiguration().signature,
      verify: true,
      cosign: {
        ...createEnabledConfiguration().signature.cosign,
        command: '',
      },
    },
  });
  const execFileMock = vi.fn((command, _args, _options, callback) => {
    callback(null, `${command} version`, '');
    return { exitCode: 0 };
  });
  childProcessControl.execFileImpl = execFileMock;

  const status = await getSecurityRuntimeStatus();

  expect(execFileMock).toHaveBeenCalledWith(
    'cosign',
    ['--version'],
    expect.objectContaining({ timeout: 4000 }),
    expect.any(Function),
  );
  expect(status.signature.command).toBe('cosign');
  expect(status.signature.status).toBe('ready');
});

describe('getTrivyDatabaseStatus', () => {
  const validTrivyVersionOutput = JSON.stringify({
    Version: '0.50.0',
    VulnerabilityDB: {
      UpdatedAt: '2025-06-01T00:00:00Z',
      DownloadedAt: '2025-06-02T12:00:00Z',
    },
  });

  function mockExecFileSuccess(stdout: string) {
    const mock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        callback(null, stdout, '');
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = mock;
    return mock;
  }

  function mockExecFileError() {
    const mock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        const error = new Error('command failed') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        callback(error, '', '');
        return { exitCode: 1 };
      },
    );
    childProcessControl.execFileImpl = mock;
    return mock;
  }

  test('should return TrivyDatabaseStatus when execFile returns valid JSON', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    const result = await getTrivyDatabaseStatus();

    expect(result).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenNthCalledWith(
      1,
      'trivy',
      ['version', '--format', 'json'],
      expect.objectContaining({
        timeout: 10_000,
        maxBuffer: 512 * 1024,
        env: process.env,
      }),
      expect.any(Function),
    );
  });

  test('builds a deterministic Docker asset fingerprint for both scanners', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'both',
      backend: 'docker',
    });
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'trivy',
        state: 'ready',
        resolvedDigest: 'sha256:trivy',
        configuredImage: 'trivy:configured',
      },
      {
        provider: 'grype',
        state: 'ready',
        configuredImage: 'grype:configured',
        // When Drydock last warmed it, which is not the database's own date.
        databaseUpdatedAt: '2026-07-12T02:00:00.000Z',
      },
      { provider: 'syft', configuredImage: 'syft:ignored' },
    ]);

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: 'grype:grype:configured:grype-built|trivy:sha256:trivy:trivy-updated',
    });
  });

  test('returns undefined when Docker has no selected scanner assets or status fails', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
    });
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'syft', configuredImage: 'syft:ignored' },
    ]);
    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();

    clearTrivyDatabaseStatusCache();
    mockScannerAssetsStatus.mockRejectedValue(new Error('daemon unavailable'));
    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
  });

  test('gives no fingerprint from metadata kept for an asset it could not inspect', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      backend: 'docker',
    });
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'trivy',
        state: 'error',
        resolvedDigest: 'sha256:trivy',
        databaseUpdatedAt: '2026-07-12T01:00:00.000Z',
      },
    ]);

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
  });

  test('uses Grype database metadata as the command-backend fingerprint', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
      grype: { ...createEnabledConfiguration().grype, command: 'custom-grype' },
    });
    const execFileMock = mockExecFileSuccess(
      JSON.stringify({ built: '2026-07-12T04:00:00.000Z', schemaVersion: 6 }),
    );

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: 'grype:2026-07-12T04:00:00.000Z',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      'custom-grype',
      ['db', 'status', '-o', 'json'],
      expect.objectContaining({ timeout: 10_000, maxBuffer: 512 * 1024, env: process.env }),
      expect.any(Function),
    );
  });

  test.each([
    ['', { database: { built: '2026-07-12T05:00:00.000Z' } }],
    ['   ', { db: { built: '2026-07-12T05:00:00.000Z' } }],
  ])('normalizes an empty Grype command and nested DB metadata (%j)', async (command, output) => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
      grype: { ...createEnabledConfiguration().grype, command },
    });
    const execFileMock = mockExecFileSuccess(JSON.stringify(output));

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: 'grype:2026-07-12T05:00:00.000Z',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      'grype',
      ['db', 'status', '-o', 'json'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  test.each([
    ['blank metadata', JSON.stringify({ built: '   ' })],
    ['missing metadata', JSON.stringify({ schemaVersion: 6 })],
    ['malformed output', 'not json'],
  ])('returns undefined for Grype %s', async (_label, output) => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
    });
    mockExecFileSuccess(output);

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
  });

  test('returns undefined when Grype DB status exits with an error', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
    });
    mockExecFileError();

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
  });

  test('includes Grype database metadata in a combined command-backend fingerprint', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'both',
      grype: { ...createEnabledConfiguration().grype, command: 'custom-grype' },
    });
    const execFileMock = vi.fn((command, _args, _options, callback) => {
      callback(
        null,
        command === 'custom-grype'
          ? JSON.stringify({ built: '2026-07-12T04:00:00.000Z', schemaVersion: 6 })
          : validTrivyVersionOutput,
        '',
      );
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: '2025-06-01T00:00:00Z|grype:2026-07-12T04:00:00.000Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('returns undefined when a combined fingerprint cannot read Grype metadata', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'both',
      grype: { ...createEnabledConfiguration().grype, command: '   ' },
    });
    const execFileMock = vi.fn((command, _args, _options, callback) => {
      callback(
        null,
        command === 'grype' ? JSON.stringify({ schemaVersion: 6 }) : validTrivyVersionOutput,
        '',
      );
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('normalizes an empty combined Grype command and missing stdout', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'both',
      grype: { ...createEnabledConfiguration().grype, command: '' },
    });
    const execFileMock = vi.fn((command, _args, _options, callback) => {
      if (command === 'grype') {
        callback(null, undefined, '');
      } else {
        callback(null, validTrivyVersionOutput, '');
      }
      return { exitCode: 0 };
    });
    childProcessControl.execFileImpl = execFileMock;

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(execFileMock).toHaveBeenLastCalledWith(
      'grype',
      ['db', 'status', '-o', 'json'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  test('keeps a newer Grype lookup registered when an earlier lookup resolves', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      scanner: 'grype',
    });
    const callbacks: Array<(error: unknown, stdout?: string, stderr?: string) => void> = [];
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: unknown, stdout?: string, stderr?: string) => void,
      ) => {
        callbacks.push(callback);
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const first = getTrivyDatabaseStatus();
    clearTrivyDatabaseStatusCache();
    const second = getTrivyDatabaseStatus();

    callbacks[0](null, JSON.stringify({ built: '2026-07-12T06:00:00.000Z' }), '');
    await expect(first).resolves.toEqual({
      updatedAt: 'grype:2026-07-12T06:00:00.000Z',
    });

    const third = getTrivyDatabaseStatus();
    callbacks[1](null, JSON.stringify({ built: '2026-07-12T07:00:00.000Z' }), '');
    const [secondResult, thirdResult] = await Promise.all([second, third]);

    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(secondResult).toEqual({ updatedAt: 'grype:2026-07-12T07:00:00.000Z' });
    expect(thirdResult).toEqual(secondResult);
  });

  test('should treat undefined stdout as empty output', async () => {
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        callback(null, undefined, '');
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should return cached result on second call without invoking execFile again', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    const first = await getTrivyDatabaseStatus();
    const second = await getTrivyDatabaseStatus();

    expect(first).toEqual(second);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should deduplicate concurrent status lookups while request is in flight', async () => {
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        setTimeout(() => {
          callback(null, validTrivyVersionOutput, '');
        }, 5);
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const [first, second] = await Promise.all([getTrivyDatabaseStatus(), getTrivyDatabaseStatus()]);

    expect(first).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(second).toEqual(first);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should still resolve in-flight lookup if cache is cleared before completion', async () => {
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        setTimeout(() => {
          callback(null, validTrivyVersionOutput, '');
        }, 5);
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const inFlight = getTrivyDatabaseStatus();
    clearTrivyDatabaseStatusCache();
    const result = await inFlight;

    expect(result).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should invoke execFile again after cache is cleared', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    await getTrivyDatabaseStatus();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    clearTrivyDatabaseStatusCache();

    await getTrivyDatabaseStatus();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('should keep a newer in-flight lookup registered when an earlier lookup resolves without caching', async () => {
    const callbacks: Array<(error: unknown, stdout?: string, stderr?: string) => void> = [];
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: unknown, stdout?: string, stderr?: string) => void,
      ) => {
        callbacks.push(callback);
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const first = getTrivyDatabaseStatus();
    clearTrivyDatabaseStatusCache();
    const second = getTrivyDatabaseStatus();

    callbacks[0](null, 'not json', '');
    await first;

    const third = getTrivyDatabaseStatus();

    callbacks[1](null, validTrivyVersionOutput, '');
    const [secondResult, thirdResult] = await Promise.all([second, third]);

    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(secondResult).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(thirdResult).toEqual(secondResult);
  });

  test('should return undefined when execFile errors', async () => {
    mockExecFileError();

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should ignore stdout when execFile reports an error', async () => {
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        const error = new Error('command failed') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        callback(error, validTrivyVersionOutput, '');
        return { exitCode: 1 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should return undefined when execFile returns non-JSON output', async () => {
    mockExecFileSuccess('this is not json');

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should return undefined when execFile returns valid non-object JSON', async () => {
    mockExecFileSuccess(JSON.stringify('not a database status'));

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should not cache malformed JSON responses', async () => {
    const execFileMock = vi
      .fn()
      .mockImplementationOnce(
        (
          _command: unknown,
          _args: unknown,
          _options: unknown,
          callback: (...args: unknown[]) => void,
        ) => {
          callback(null, 'this is not json', '');
          return { exitCode: 0 };
        },
      )
      .mockImplementationOnce(
        (
          _command: unknown,
          _args: unknown,
          _options: unknown,
          callback: (...args: unknown[]) => void,
        ) => {
          callback(null, validTrivyVersionOutput, '');
          return { exitCode: 0 };
        },
      );
    childProcessControl.execFileImpl = execFileMock;

    const first = await getTrivyDatabaseStatus();
    const second = await getTrivyDatabaseStatus();

    expect(first).toBeUndefined();
    expect(second).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('should return undefined when JSON lacks VulnerabilityDB key', async () => {
    mockExecFileSuccess(JSON.stringify({ Version: '0.50.0' }));

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should return undefined when UpdatedAt is an empty string', async () => {
    mockExecFileSuccess(
      JSON.stringify({
        VulnerabilityDB: { UpdatedAt: '', DownloadedAt: '2025-06-02T12:00:00Z' },
      }),
    );

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should return undefined when UpdatedAt is not a string', async () => {
    mockExecFileSuccess(
      JSON.stringify({
        VulnerabilityDB: { UpdatedAt: 12345, DownloadedAt: '2025-06-02T12:00:00Z' },
      }),
    );

    const result = await getTrivyDatabaseStatus();

    expect(result).toBeUndefined();
  });

  test('should include downloadedAt when present as a string', async () => {
    mockExecFileSuccess(
      JSON.stringify({
        VulnerabilityDB: {
          UpdatedAt: '2025-06-01T00:00:00Z',
          DownloadedAt: '2025-06-02T12:00:00Z',
        },
      }),
    );

    const result = await getTrivyDatabaseStatus();

    expect(result).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
  });

  test('should exclude downloadedAt when it is not a string', async () => {
    mockExecFileSuccess(
      JSON.stringify({
        VulnerabilityDB: {
          UpdatedAt: '2025-06-01T00:00:00Z',
          DownloadedAt: 999,
        },
      }),
    );

    const result = await getTrivyDatabaseStatus();

    expect(result).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: undefined,
    });
  });

  test('should use fallback trivy command when config command is empty', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...createEnabledConfiguration(),
      trivy: { ...createEnabledConfiguration().trivy, command: '' },
    });
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    await getTrivyDatabaseStatus();

    expect(execFileMock).toHaveBeenCalledWith(
      'trivy',
      ['version', '--format', 'json'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  test('should make a fresh execFile call after cache TTL expires', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    await getTrivyDatabaseStatus();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_000 + 5 * 60 * 1000 + 1);

    await getTrivyDatabaseStatus();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('should keep using the cache until just before the TTL boundary', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    await getTrivyDatabaseStatus();

    vi.setSystemTime(1_000 + 5 * 60 * 1000 - 1);

    await getTrivyDatabaseStatus();

    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  test('should treat the exact cache expiry boundary as stale', async () => {
    const execFileMock = mockExecFileSuccess(validTrivyVersionOutput);

    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    await getTrivyDatabaseStatus();

    vi.setSystemTime(1_000 + 5 * 60 * 1000);

    await getTrivyDatabaseStatus();

    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  test('should not let an older in-flight lookup overwrite the cache after a newer lookup succeeds', async () => {
    const callbacks: Array<(error: unknown, stdout?: string, stderr?: string) => void> = [];
    const execFileMock = vi.fn(
      (
        _command: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: unknown, stdout?: string, stderr?: string) => void,
      ) => {
        callbacks.push(callback);
        return { exitCode: 0 };
      },
    );
    childProcessControl.execFileImpl = execFileMock;

    const olderStatusOutput = JSON.stringify({
      VulnerabilityDB: {
        UpdatedAt: '2025-05-01T00:00:00Z',
        DownloadedAt: '2025-05-02T00:00:00Z',
      },
    });
    const newerStatusOutput = JSON.stringify({
      VulnerabilityDB: {
        UpdatedAt: '2025-06-01T00:00:00Z',
        DownloadedAt: '2025-06-02T12:00:00Z',
      },
    });

    const first = getTrivyDatabaseStatus();
    clearTrivyDatabaseStatusCache();
    const second = getTrivyDatabaseStatus();

    callbacks[1](null, newerStatusOutput, '');
    callbacks[0](null, olderStatusOutput, '');

    const [firstResult, secondResult] = await Promise.all([first, second]);
    const thirdResult = await getTrivyDatabaseStatus();

    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(firstResult).toEqual({
      updatedAt: '2025-05-01T00:00:00Z',
      downloadedAt: '2025-05-02T00:00:00Z',
    });
    expect(secondResult).toEqual({
      updatedAt: '2025-06-01T00:00:00Z',
      downloadedAt: '2025-06-02T12:00:00Z',
    });
    expect(thirdResult).toEqual(secondResult);
  });
});

describe('per-provider backend resolution', () => {
  const noExplicitCommands = () => {
    const base = createEnabledConfiguration();
    return {
      ...base,
      backend: 'auto',
      trivy: { ...base.trivy, commandExplicit: false },
      grype: { ...base.grype, commandExplicit: false },
      syft: { ...base.syft, commandExplicit: false },
      signature: {
        ...base.signature,
        cosign: { ...base.signature.cosign, commandExplicit: false },
      },
    };
  };
  const cosignImage = `ghcr.io/sigstore/cosign/cosign@sha256:${'d'.repeat(64)}`;
  let binDirectory: string;

  beforeEach(() => {
    binDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-runtime-bin-'));
    vi.stubEnv('PATH', binDirectory);
  });

  afterEach(() => {
    fs.rmSync(binDirectory, { recursive: true, force: true });
  });

  function installExecutable(name: string) {
    fs.writeFileSync(path.join(binDirectory, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }

  test('auto reports worker assets for providers whose binary is missing', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'grype',
        backend: 'docker',
        configuredImage: 'ghcr.io/anchore/grype@sha256:abc',
        state: 'ready',
      },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status).toMatchObject({
      ready: true,
      backend: 'auto',
      scanner: { status: 'ready', message: 'grype scanner is ready via docker' },
      providers: [{ provider: 'grype', command: 'ghcr.io/anchore/grype@sha256:abc' }],
    });
    expect(childProcessControl.execFileImpl).toBeNull();
  });

  test('auto reports a local command when the binary resolves on PATH', async () => {
    installExecutable('grype');
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      callback(null, 'ready', '');
      return { exitCode: 0 };
    };

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner.message).toBe('grype scanner is ready via command');
    expect(mockScannerAssetsStatus).not.toHaveBeenCalled();
  });

  test('mixed providers report each execution and an auto label', async () => {
    installExecutable('grype');
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'both',
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      callback(null, 'ready', '');
      return { exitCode: 0 };
    };
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'trivy',
        configuredImage: 'ghcr.io/aquasecurity/trivy@sha256:abc',
        state: 'ready',
      },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner.message).toBe('Both scanners are ready via auto');
    expect(status.providers).toMatchObject([
      { provider: 'trivy', status: 'ready', command: 'ghcr.io/aquasecurity/trivy@sha256:abc' },
      { provider: 'grype', status: 'ready', command: 'grype' },
    ]);
  });

  test('explicit command backend still runs Trivy as a worker when no binary resolves', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      backend: 'command',
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'trivy',
        configuredImage: 'ghcr.io/aquasecurity/trivy@sha256:abc',
        state: 'ready',
      },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.backend).toBe('command');
    expect(status.scanner.message).toBe('trivy scanner is ready via docker');
  });

  test('remote backend labels worker scanners as remote', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      backend: 'remote',
      trivy: { ...noExplicitCommands().trivy, server: 'http://trivy:4954' },
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'trivy', configuredImage: 'x', state: 'ready' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.scanner.message).toBe('trivy scanner is ready via remote');
  });

  test('reports a ready cosign worker for signature verification', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      backend: 'docker',
    });
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'grype', configuredImage: 'g', state: 'ready' },
      { provider: 'cosign', configuredImage: cosignImage, state: 'ready' },
    ]);

    const status = await getSecurityRuntimeStatus();

    expect(status.ready).toBe(true);
    expect(status.signature).toEqual({
      enabled: true,
      command: cosignImage,
      commandAvailable: true,
      status: 'ready',
      message: 'Cosign worker is ready for signature verification',
    });
    expect(status.requirements).toEqual([]);
  });

  test.each([
    [
      'an errored asset',
      [{ provider: 'cosign', state: 'error', lastError: 'pull failed' }],
      'pull failed',
    ],
    ['a missing asset', [], 'Cosign worker image is not ready'],
  ])(
    'reports %s for the cosign worker as missing with a pull requirement',
    async (_label, assets, message) => {
      mockGetSecurityConfiguration.mockReturnValue({
        ...noExplicitCommands(),
        scanner: 'grype',
        backend: 'docker',
      });
      mockScannerAssetsStatus.mockResolvedValue([
        { provider: 'grype', configuredImage: 'g', state: 'ready' },
        ...assets,
      ]);

      const status = await getSecurityRuntimeStatus();

      expect(status.ready).toBe(false);
      expect(status.signature).toMatchObject({
        status: 'missing',
        commandAvailable: false,
        message,
      });
      expect(status.requirements).toEqual([`Pull and warm cosign worker (${cosignImage})`]);
    },
  );

  test('reports an unavailable Docker runtime for every worker provider including cosign', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      backend: 'docker',
    });
    mockScannerAssetsStatus.mockRejectedValue(new Error('daemon unavailable'));

    const status = await getSecurityRuntimeStatus();

    expect(status.ready).toBe(false);
    expect(status.providers[0]).toMatchObject({
      provider: 'grype',
      status: 'missing',
      message: 'daemon unavailable',
    });
    expect(status.signature).toMatchObject({ status: 'missing', message: 'daemon unavailable' });
  });

  test('falls back to a generic message when the Docker runtime failure is not an Error', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      backend: 'docker',
      signature: { ...noExplicitCommands().signature, verify: false },
    });
    mockScannerAssetsStatus.mockRejectedValue('boom');

    const status = await getSecurityRuntimeStatus();

    expect(status.providers[0].message).toBe('Docker scanner runtime is unavailable');
  });

  test('keeps cosign on the command check when its command is set explicitly', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      scanner: 'grype',
      signature: {
        ...noExplicitCommands().signature,
        cosign: {
          ...noExplicitCommands().signature.cosign,
          command: '/opt/cosign',
          commandExplicit: true,
        },
      },
    });
    installExecutable('grype');
    childProcessControl.execFileImpl = (_command, _args, _options, callback) => {
      callback(null, 'ready', '');
      return { exitCode: 0 };
    };

    const status = await getSecurityRuntimeStatus();

    expect(status.signature).toMatchObject({ command: '/opt/cosign', status: 'ready' });
    expect(mockScannerAssetsStatus).not.toHaveBeenCalled();
  });

  test('uses the Docker asset fingerprint for a Trivy worker under auto', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ ...noExplicitCommands(), scanner: 'trivy' });
    mockScannerAssetsStatus.mockResolvedValue([
      {
        provider: 'trivy',
        state: 'ready',
        resolvedDigest: 'sha256:trivy',
        configuredImage: 'trivy:configured',
      },
    ]);

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: 'trivy:sha256:trivy:trivy-updated',
    });
    expect(mockScannerRun).toHaveBeenCalledExactlyOnceWith({
      provider: 'trivy',
      args: ['version', '--format', 'json'],
      timeoutMs: 30_000,
      maxOutputBytes: 512 * 1024,
    });
  });

  test.each([
    ['is not listed', []],
    ['was never installed', [{ provider: 'trivy', state: 'missing' }]],
    ['is being warmed', [{ provider: 'trivy', state: 'warming' }]],
    ['cannot be inspected', [{ provider: 'trivy', state: 'error' }]],
  ])('asks nothing of a worker whose asset %s', async (_label, assets) => {
    mockGetSecurityConfiguration.mockReturnValue({ ...noExplicitCommands(), scanner: 'trivy' });
    mockScannerAssetsStatus.mockResolvedValue(assets);

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
    expect(mockScannerRun).not.toHaveBeenCalled();
  });

  test.each([
    ['trivy', '{}'],
    ['trivy', 'null'],
    ['trivy', 'not json'],
    ['grype', '{}'],
    ['grype', 'null'],
  ])('gives no fingerprint when the %s worker answers %s', async (scanner, output) => {
    mockGetSecurityConfiguration.mockReturnValue({ ...noExplicitCommands(), scanner });
    mockScannerAssetsStatus.mockResolvedValue([{ provider: scanner, state: 'ready' }]);
    mockScannerRun.mockResolvedValue(output);

    await expect(getTrivyDatabaseStatus()).resolves.toBeUndefined();
  });

  test.each([
    ['trivy', 120_000, 30_000],
    ['grype', 5_000, 5_000],
  ])(
    'stops waiting for a %s worker with a %d ms timeout after %d ms',
    async (scanner, timeout, bound) => {
      vi.useFakeTimers();
      const base = noExplicitCommands();
      mockGetSecurityConfiguration.mockReturnValue({
        ...base,
        scanner,
        trivy: { ...base.trivy, timeout },
        grype: { ...base.grype, timeout },
      });
      mockScannerAssetsStatus.mockResolvedValue([{ provider: scanner, state: 'ready' }]);
      mockScannerRun.mockReturnValue(new Promise<never>(() => {}));
      const settled = vi.fn();
      void getTrivyDatabaseStatus().then(settled);

      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(mockScannerRun).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: bound }));
    },
  );

  test('starts a new read after a scan instead of joining one already running', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ ...noExplicitCommands(), scanner: 'trivy' });
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'trivy', state: 'ready', configuredImage: 'trivy:image' },
    ]);

    await Promise.all([getTrivyDatabaseStatus(), getTrivyDatabaseStatus({ fresh: true })]);
    expect(mockScannerRun).toHaveBeenCalledTimes(1);
    await Promise.all([
      getTrivyDatabaseStatus({ fresh: true }),
      getTrivyDatabaseStatus({ afterScan: true }),
    ]);

    expect(mockScannerRun).toHaveBeenCalledTimes(3);
  });

  test.each([
    [
      ['--cache-dir', '/var/trivy', '--quiet'],
      ['--cache-dir', '/var/trivy'],
    ],
    [['--cache-dir=/var/trivy'], ['--cache-dir=/var/trivy']],
  ])('asks about the cache directory in the scan arguments %j', async (extraArgs, expected) => {
    const base = noExplicitCommands();
    mockGetSecurityConfiguration.mockReturnValue({
      ...base,
      scanner: 'trivy',
      trivy: { ...base.trivy, extraArgs },
    });
    mockScannerAssetsStatus.mockResolvedValue([{ provider: 'trivy', state: 'ready' }]);

    await getTrivyDatabaseStatus();

    expect(mockScannerRun).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['version', '--format', 'json', ...expected] }),
    );
  });

  test('marks a TRIVY_SERVER that a local command inherits', async () => {
    vi.stubEnv('TRIVY_SERVER', 'http://trivy:4954');

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({ updatedAt: 'trivy:server' });
  });

  test('marks a Trivy server database instead of asking the worker or the local cache', async () => {
    mockGetSecurityConfiguration.mockReturnValue({
      ...noExplicitCommands(),
      backend: 'remote',
      trivy: { ...noExplicitCommands().trivy, server: 'http://trivy:4954' },
    });

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({ updatedAt: 'trivy:server' });
    expect(mockScannerAssetsStatus).not.toHaveBeenCalled();
  });

  test('uses the Docker asset fingerprint for a Grype worker under auto', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ ...noExplicitCommands(), scanner: 'grype' });
    mockScannerAssetsStatus.mockResolvedValue([
      { provider: 'grype', state: 'ready', configuredImage: 'grype:configured' },
    ]);

    await expect(getTrivyDatabaseStatus()).resolves.toEqual({
      updatedAt: 'grype:grype:configured:grype-built',
    });
    expect(mockScannerRun).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'grype', args: ['db', 'status', '-o', 'json'] }),
    );
  });
});
