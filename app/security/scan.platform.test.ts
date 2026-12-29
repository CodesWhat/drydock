import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockHasValidCommandPath = vi.hoisted(() => vi.fn());
const execControl = vi.hoisted(() => ({
  impl: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../configuration/index.js')>(
    '../configuration/index.js',
  );
  return { ...actual, getSecurityConfiguration: () => mockGetSecurityConfiguration() };
});
vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));
vi.mock('./runtime.js', () => ({
  hasValidCommandPath: (...args: unknown[]) => mockHasValidCommandPath(...args),
  getTrivyDatabaseStatus: async () => ({ updatedAt: '2026-07-01T00:00:00Z' }),
}));
vi.mock('./grype-warmup.js', () => ({
  createGrypeDatabaseWarmup: () => vi.fn(async () => 'ready'),
}));
vi.mock('./trivy-warmup.js', async () => {
  const actual = await vi.importActual<typeof import('./trivy-warmup.js')>('./trivy-warmup.js');
  return { ...actual, createTrivyDatabaseWarmup: () => vi.fn(async () => 'ready') };
});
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

import {
  _resetErrorRetryFloorForTesting,
  _resetTrivyQueueForTesting,
  clearDigestScanCache,
  generateImageSbom,
  scanImageForVulnerabilities,
  scanImageWithDedup,
} from './scan.js';
import { ScanPlatformMismatchError } from './scan-platform.js';

function configuration(overrides: Record<string, unknown> = {}, trivyExtraArgs: string[] = []) {
  return {
    enabled: true,
    scanner: 'trivy',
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
      extraArgs: trivyExtraArgs,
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
    sbom: { enabled: true, formats: ['spdx-json'], generator: 'trivy' },
    signature: { verify: false, cosign: {} },
    ...overrides,
  };
}

function trivyReport(arch: string | undefined, vulnerabilityId?: string) {
  return JSON.stringify({
    ...(arch ? { Metadata: { ImageConfig: { os: 'linux', architecture: arch } } } : {}),
    Results: vulnerabilityId
      ? [
          {
            Target: 't',
            Vulnerabilities: [
              { VulnerabilityID: vulnerabilityId, PkgName: 'p', Severity: 'CRITICAL' },
            ],
          },
        ]
      : [],
  });
}

function grypeReport(arch: string) {
  return JSON.stringify({
    matches: [],
    source: { target: { os: 'linux', architecture: arch } },
  });
}

let fakeBin: string;
beforeAll(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-platform-'));
  for (const name of ['trivy', 'grype', 'syft']) {
    fs.writeFileSync(path.join(fakeBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
});
afterAll(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

let calls: Array<{ command: string; args: string[] }>;
function respondWith(handler: (command: string, args: string[]) => string) {
  execControl.impl = (command, args, _options, callback) => {
    calls.push({ command: command as string, args: args as string[] });
    (callback as (e: Error | null, out: string, err: string) => void)(
      null,
      handler(command as string, args as string[]),
      '',
    );
    return { exitCode: 0 };
  };
}

beforeEach(() => {
  vi.stubEnv('PATH', fakeBin);
  calls = [];
  execControl.impl = null;
  _resetTrivyQueueForTesting();
  clearDigestScanCache();
  _resetErrorRetryFloorForTesting();
  mockHasValidCommandPath.mockReturnValue(true);
  mockGetSecurityConfiguration.mockReturnValue(configuration());
});

const IMAGE = 'registry.example.com/app:1';

describe('Trivy platform args', () => {
  test('passes --platform when a platform is given', async () => {
    respondWith(() => trivyReport('arm64'));
    await scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' });
    const args = calls.find((call) => call.args.includes(IMAGE))!.args;
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/arm64');
  });

  test('passes no --platform without one', async () => {
    respondWith(() => trivyReport(undefined));
    await scanImageForVulnerabilities({ image: IMAGE });
    expect(calls[0].args).not.toContain('--platform');
  });

  test('an operator --platform wins and is not duplicated', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({}, ['--platform', 'linux/s390x']));
    respondWith(() => trivyReport(undefined));
    await scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' });
    expect(calls[0].args.filter((arg) => arg === '--platform')).toHaveLength(1);
    expect(calls[0].args).toContain('linux/s390x');
    expect(calls[0].args).not.toContain('linux/arm64');
  });

  test('SBOM generation carries the platform', async () => {
    respondWith(() => '{}');
    await generateImageSbom({ image: IMAGE, platform: 'linux/arm64' });
    const args = calls[0].args;
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/arm64');
  });
});

describe('Trivy and Syft operator platform pins', () => {
  test('a --platform=value form in the Trivy args is not duplicated', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({}, ['--platform=linux/s390x']));
    respondWith(() => trivyReport(undefined));
    await scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' });
    expect(calls[0].args).toContain('--platform=linux/s390x');
    expect(calls[0].args).not.toContain('--platform');
    expect(calls[0].args).not.toContain('linux/arm64');
  });

  test('Syft SBOM generation passes the platform', async () => {
    mockGetSecurityConfiguration.mockReturnValue(
      configuration({ sbom: { enabled: true, formats: ['spdx-json'], generator: 'syft' } }),
    );
    respondWith(() => '{}');
    await generateImageSbom({ image: IMAGE, platform: 'linux/arm64' });
    const args = calls[0].args;
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/arm64');
  });

  test('an operator --platform in the Syft args is not duplicated', async () => {
    mockGetSecurityConfiguration.mockReturnValue(
      configuration({
        sbom: { enabled: true, formats: ['spdx-json'], generator: 'syft' },
        syft: {
          command: 'syft',
          commandExplicit: true,
          timeout: 120000,
          workerImage: 'x@sha256:t',
          extraArgs: ['--platform=linux/s390x'],
        },
      }),
    );
    respondWith(() => '{}');
    await generateImageSbom({ image: IMAGE, platform: 'linux/arm64' });
    expect(calls[0].args).toContain('--platform=linux/s390x');
    expect(calls[0].args).not.toContain('linux/arm64');
  });

  test('an operator pin that differs from the target platform refuses the scan', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({}, ['--platform', 'linux/amd64']));
    respondWith(() => trivyReport('amd64'));
    await expect(
      scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' }),
    ).rejects.toBeInstanceOf(ScanPlatformMismatchError);
  });
});

describe('platform verification', () => {
  test('a scan of another platform throws, not an error result, under warn policy', async () => {
    respondWith(() => trivyReport('amd64'));
    await expect(
      scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' }),
    ).rejects.toMatchObject({
      name: 'ScanPlatformMismatchError',
      expected: 'linux/arm64',
      scanned: 'linux/amd64',
    });
  });

  test('an unreported platform passes', async () => {
    respondWith(() => trivyReport(undefined));
    const result = await scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' });
    expect(result.status).toBe('passed');
  });

  test('a matching platform passes', async () => {
    respondWith(() => trivyReport('arm64'));
    const result = await scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' });
    expect(result.status).toBe('passed');
  });

  test('Grype mismatch throws too, including when run alongside Trivy', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({ scanner: 'both' }));
    respondWith((command) =>
      command.endsWith('grype') ? grypeReport('amd64') : trivyReport('arm64'),
    );
    await expect(
      scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm64' }),
    ).rejects.toBeInstanceOf(ScanPlatformMismatchError);
    const grypeArgs = calls.find((call) => call.command.endsWith('grype'))!.args;
    expect(grypeArgs).toContain('--platform');
  });

  test('Grype arm variants are compared through architectureVariant', async () => {
    mockGetSecurityConfiguration.mockReturnValue(configuration({ scanner: 'grype' }));
    respondWith(() =>
      JSON.stringify({
        matches: [],
        source: { target: { os: 'linux', architecture: 'arm', architectureVariant: 'v6' } },
      }),
    );
    await expect(
      scanImageForVulnerabilities({ image: IMAGE, platform: 'linux/arm/v7' }),
    ).rejects.toMatchObject({ scanned: 'linux/arm/v6', expected: 'linux/arm/v7' });
  });

  test('without a platform a reported platform is not checked', async () => {
    respondWith(() => trivyReport('amd64'));
    const result = await scanImageForVulnerabilities({ image: IMAGE });
    expect(result.status).toBe('passed');
  });
});

describe('scanImageWithDedup platform keys', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const base = { image: `registry.example.com/app@${digest}`, digest };

  // Only a scan whose database status was read is kept.
  const databases = { trivyDbUpdatedAt: '2026-07-01T00:00:00Z' };

  test('two platforms of one index digest keep separate cached verdicts', async () => {
    respondWith((_command, args) =>
      args.includes('linux/arm64') ? trivyReport('arm64', 'CVE-ARM') : trivyReport('amd64'),
    );
    const arm = await scanImageWithDedup(
      { ...base, ...databases, platform: 'linux/arm64' },
      60_000,
    );
    const amd = await scanImageWithDedup(
      { ...base, ...databases, platform: 'linux/amd64' },
      60_000,
    );
    expect(arm.scanResult.status).toBe('blocked');
    expect(amd.scanResult.status).toBe('passed');
    expect(amd.fromCache).toBe(false);

    const armAgain = await scanImageWithDedup(
      { ...base, ...databases, platform: 'linux/arm64' },
      60_000,
    );
    const amdAgain = await scanImageWithDedup(
      { ...base, ...databases, platform: 'linux/amd64' },
      60_000,
    );
    expect(armAgain.fromCache).toBe(true);
    expect(armAgain.scanResult.status).toBe('blocked');
    expect(amdAgain.fromCache).toBe(true);
    expect(amdAgain.scanResult.status).toBe('passed');
  });

  test('in-flight scans are keyed by platform', async () => {
    respondWith(() => trivyReport(undefined));
    await Promise.all([
      scanImageWithDedup({ ...base, platform: 'linux/arm64' }, 0),
      scanImageWithDedup({ ...base, platform: 'linux/amd64' }, 0),
    ]);
    expect(calls.filter((call) => call.args.includes(base.image))).toHaveLength(2);
  });

  test('concurrent scans of the same platform share one run', async () => {
    respondWith(() => trivyReport(undefined));
    await Promise.all([
      scanImageWithDedup({ ...base, platform: 'linux/arm64' }, 0),
      scanImageWithDedup({ ...base, platform: 'linux/arm64' }, 0),
    ]);
    expect(calls.filter((call) => call.args.includes(base.image))).toHaveLength(1);
  });

  test('the error floor is per platform', async () => {
    execControl.impl = (_command, args, _options, callback) => {
      calls.push({ command: 'trivy', args: args as string[] });
      const cb = callback as (e: Error | null, out: string, err: string) => void;
      if ((args as string[]).includes('linux/arm64')) {
        cb(Object.assign(new Error('boom'), { code: 1 }), '', 'registry down');
      } else {
        cb(null, trivyReport(undefined), '');
      }
      return { exitCode: 0 };
    };
    const arm = await scanImageWithDedup({ ...base, platform: 'linux/arm64' }, 60_000);
    expect(arm.scanResult.status).toBe('error');
    const amd = await scanImageWithDedup({ ...base, platform: 'linux/amd64' }, 60_000);
    expect(amd.scanResult.status).toBe('passed');
    const armFloor = await scanImageWithDedup({ ...base, platform: 'linux/arm64' }, 60_000);
    expect(armFloor.fromCache).toBe(true);
  });

  test('a mismatch is not cached and rejects every waiter', async () => {
    respondWith(() => trivyReport('amd64'));
    const options = { ...base, platform: 'linux/arm64' };
    const results = await Promise.allSettled([
      scanImageWithDedup(options, 60_000),
      scanImageWithDedup(options, 60_000),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(calls.filter((call) => call.args.includes(base.image))).toHaveLength(1);

    respondWith(() => trivyReport('arm64'));
    const retry = await scanImageWithDedup(options, 60_000);
    expect(retry.fromCache).toBe(false);
    expect(retry.scanResult.status).toBe('passed');
  });

  test('callers without a platform keep the digest-only key', async () => {
    respondWith(() => trivyReport(undefined));
    await scanImageWithDedup({ ...base, ...databases }, 60_000);
    const again = await scanImageWithDedup({ ...base, ...databases }, 60_000);
    expect(again.fromCache).toBe(true);
    const withPlatform = await scanImageWithDedup(
      { ...base, ...databases, platform: 'linux/arm64' },
      60_000,
    );
    expect(withPlatform.fromCache).toBe(false);
  });
});
