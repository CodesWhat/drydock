import { vi } from 'vitest';
import { ScanPlatformMismatchError } from '../../../security/scan-platform.js';
import SecurityGate from './SecurityGate.js';

const passed = {
  status: 'passed',
  summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
  blockingCount: 0,
  blockSeverities: ['CRITICAL'],
};

function createHarness(options: { availabilityPolicy?: string; withDedup?: boolean } = {}) {
  const scanImageForVulnerabilities = vi.fn().mockResolvedValue(passed);
  const generateImageSbom = vi.fn().mockResolvedValue({ status: 'generated', formats: [] });
  const scanImageWithDedup = vi.fn().mockResolvedValue({ scanResult: passed, fromCache: false });
  const recordSecurityAudit = vi.fn();
  const gate = new SecurityGate(
    {
      getSecurityConfiguration: vi.fn(() => ({
        enabled: true,
        scanner: 'both',
        availabilityPolicy: options.availabilityPolicy ?? 'block',
        signature: { verify: false },
        sbom: { enabled: false, formats: ['spdx-json'] },
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities,
      generateImageSbom,
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(() => undefined),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn(() => 'docker/web'),
      recordSecurityAudit,
      ...(options.withDedup ? { scanImageWithDedup } : {}),
    } as any,
  );
  return { gate, scanImageForVulnerabilities, generateImageSbom, scanImageWithDedup, recordSecurityAudit };
}

function dockerApi(inspected: Record<string, unknown>) {
  return {
    getImage: vi.fn(() => ({
      inspect: vi.fn().mockResolvedValue(inspected),
      remove: vi.fn(),
    })),
  };
}

const container = { id: 'c', watcher: 'docker.local', name: 'web' } as any;
const log = { info: vi.fn(), warn: vi.fn() };

function context(inspected: Record<string, unknown> | undefined) {
  return {
    newImage: 'ghcr.io/acme/web:2',
    auth: undefined,
    ...(inspected ? { dockerApi: dockerApi(inspected) } : {}),
  };
}

describe('SecurityGate platform binding', () => {
  test('forwards the target daemon platform on the direct path', async () => {
    const h = createHarness();
    await h.gate.scanAndGatePostPull(
      context({ Os: 'linux', Architecture: 'arm64', Variant: 'v8' }),
      container,
      log,
    );
    expect(h.scanImageForVulnerabilities).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'linux/arm64' }),
    );
  });

  test('forwards the platform and keeps the digest on the dedup path', async () => {
    const h = createHarness({ withDedup: true });
    await h.gate.scanAndGatePostPull(
      context({
        Os: 'linux',
        Architecture: 'arm',
        Variant: 'v7',
        RepoDigests: ['ghcr.io/acme/web@sha256:abc'],
      }),
      container,
      log,
    );
    expect(h.scanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'linux/arm/v7', digest: 'sha256:abc' }),
      expect.any(Number),
    );
  });

  test('forwards the platform to SBOM generation', async () => {
    const h = createHarness();
    await h.gate.maybeGenerateSbomForUpdate(
      context({ Os: 'linux', Architecture: 'arm64', RepoDigests: ['x@sha256:1'] }),
      container,
      log,
      { sbom: { enabled: true, formats: ['spdx-json'] } } as any,
    );
    expect(h.generateImageSbom).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'linux/arm64' }),
    );
  });

  test('a daemon with no platform data scans as before', async () => {
    const h = createHarness();
    await h.gate.scanAndGatePostPull(context({}), container, log);
    const request = h.scanImageForVulnerabilities.mock.calls[0][0];
    expect(request).not.toHaveProperty('platform');
  });

  test('no docker api scans as before', async () => {
    const h = createHarness();
    await h.gate.scanAndGatePostPull(context(undefined), container, log);
    expect(h.scanImageForVulnerabilities.mock.calls[0][0]).not.toHaveProperty('platform');
  });

  test.each(['block', 'warn'])(
    'refuses the update when the scanner scanned another platform (availabilityPolicy %s)',
    async (availabilityPolicy) => {
      const h = createHarness({ availabilityPolicy });
      h.scanImageForVulnerabilities.mockRejectedValue(
        new ScanPlatformMismatchError('linux/arm64', 'linux/amd64'),
      );
      await expect(
        h.gate.scanAndGatePostPull(
          context({ Os: 'linux', Architecture: 'arm64' }),
          container,
          log,
        ),
      ).rejects.toMatchObject({
        code: 'security-scan-blocked',
        message: expect.stringMatching(/linux\/amd64.*linux\/arm64/),
      });
      expect(h.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-blocked',
        container,
        'error',
        expect.stringContaining('linux/amd64'),
      );
    },
  );
});
