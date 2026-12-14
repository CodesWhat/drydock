import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockRun = vi.hoisted(() => vi.fn());
const childProcessControl = vi.hoisted(() => ({ execFile: vi.fn() }));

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
  return { ...actual, execFile: (...args: unknown[]) => childProcessControl.execFile(...args) };
});
vi.mock('./scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => ({ run: mockRun, assets: { status: vi.fn() } }),
}));

import { loadTrivyVersionPayload } from './runtime.js';

const payload = { Version: '0.58.0', VulnerabilityDB: { Version: 2, UpdatedAt: '2026-12-01' } };

function configuration(backend: string, command = 'trivy') {
  return {
    scanner: 'trivy',
    backend,
    trivy: { command, commandExplicit: true },
    grype: { command: 'grype', commandExplicit: true },
    syft: { command: 'syft', commandExplicit: true },
    signature: { verify: false, cosign: {} },
    sbom: { enabled: false },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('loadTrivyVersionPayload', () => {
  test('runs trivy version as JSON through the local command', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command'));
    childProcessControl.execFile.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) =>
        callback(null, JSON.stringify(payload), ''),
    );
    expect(await loadTrivyVersionPayload()).toEqual(payload);
    expect(childProcessControl.execFile.mock.calls[0].slice(0, 2)).toEqual([
      'trivy',
      ['version', '--format', 'json'],
    ]);
  });

  test('falls back to the default command name when none is configured', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command', ''));
    childProcessControl.execFile.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) =>
        callback(null, JSON.stringify(payload), ''),
    );
    await loadTrivyVersionPayload();
    expect(childProcessControl.execFile.mock.calls[0][0]).toBe('trivy');
  });

  test('a blank command also falls back to the default name', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command', '   '));
    childProcessControl.execFile.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) =>
        callback(null, JSON.stringify(payload), ''),
    );
    await loadTrivyVersionPayload();
    expect(childProcessControl.execFile.mock.calls[0][0]).toBe('trivy');
  });

  test('rejects when the command fails or prints something that is not JSON', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command'));
    childProcessControl.execFile.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) =>
        callback(new Error('not found'), '', ''),
    );
    await expect(loadTrivyVersionPayload()).rejects.toThrow('did not report its version');
  });

  test('rejects an invalid command path without spawning it', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('command', 'bad;cmd'));
    await expect(loadTrivyVersionPayload()).rejects.toThrow('is invalid');
    expect(childProcessControl.execFile).not.toHaveBeenCalled();
  });

  test('runs trivy version in the worker when Trivy runs there', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('docker'));
    mockRun.mockResolvedValue(JSON.stringify(payload));
    expect(await loadTrivyVersionPayload()).toEqual(payload);
    expect(mockRun).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'trivy', args: ['version', '--format', 'json'] }),
    );
    expect(childProcessControl.execFile).not.toHaveBeenCalled();
  });

  test('rejects when the worker prints something that is not JSON', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration('docker'));
    mockRun.mockResolvedValue('not json');
    await expect(loadTrivyVersionPayload()).rejects.toThrow();
  });
});
