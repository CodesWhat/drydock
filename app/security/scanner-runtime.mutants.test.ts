import { beforeEach, vi } from 'vitest';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockCreateDockerScannerBackend = vi.hoisted(() => vi.fn());
const mockRecordAuditEvent = vi.hoisted(() => vi.fn());
const mockDockerClient = vi.hoisted(() => ({ modem: {} }));

vi.mock('../configuration/index.js', () => ({
  getSecurityConfiguration: (...args: unknown[]) => mockGetSecurityConfiguration(...args),
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

vi.mock('dockerode', () => ({
  default: function MockDocker() {
    return mockDockerClient;
  },
}));

vi.mock('./backends/docker.js', () => ({
  createDockerScannerBackend: (...args: unknown[]) => mockCreateDockerScannerBackend(...args),
}));

vi.mock('../api/audit-events.js', () => ({
  recordAuditEvent: (...args: unknown[]) => mockRecordAuditEvent(...args),
}));

import {
  clearDefaultScannerRuntime,
  createScannerRuntime,
  getDefaultScannerRuntime,
} from './scanner-runtime.js';

function createBackend() {
  return {
    run: vi.fn(async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' })),
    pullImage: vi.fn(async () => undefined),
    inspectImage: vi.fn(async (image: string) => ({
      image,
      digest: image.split('@')[1],
      version: '1.2.3',
    })),
  };
}

function createConfiguration(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'both',
    backend: 'docker',
    trivy: { workerImage: `aquasec/trivy@sha256:${'a'.repeat(64)}`, timeout: 1000 },
    grype: { workerImage: `anchore/grype@sha256:${'b'.repeat(64)}`, timeout: 2000 },
    syft: { workerImage: `anchore/syft@sha256:${'c'.repeat(64)}`, timeout: 3000 },
    signature: {
      verify: false,
      cosign: {
        workerImage: `ghcr.io/sigstore/cosign/cosign@sha256:${'d'.repeat(64)}`,
        timeout: 4000,
      },
    },
    sbom: { enabled: true, generator: 'auto' },
    docker: {
      socket: '/var/run/docker.sock',
      host: '',
      port: 2375,
      protocol: 'http',
      network: 'bridge',
      cacheVolumePrefix: 'drydock-scanner',
    },
    ...overrides,
  };
}

// Fake credential values, assembled at runtime so no literal looks like a key.
const fakeUser = ['fixture', 'user'].join('-');
const fakePass = ['fixture', 'pass'].join('-');

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('PATH', '');
  clearDefaultScannerRuntime();
  mockGetSecurityConfiguration.mockReturnValue(createConfiguration());
  mockCreateDockerScannerBackend.mockImplementation(() => createBackend());
});

describe('scanner runtime mutation guards', () => {
  test.each([
    ['grype', 'SYFT_REGISTRY_AUTH'],
    ['syft', 'SYFT_REGISTRY_AUTH'],
  ] as const)(
    '%s workers receive only the registry auth variables of their allowlist',
    async (provider, prefix) => {
      const backend = createBackend();
      const runtime = createScannerRuntime({
        configuration: createConfiguration({ scanner: 'grype', sbom: { enabled: true } }),
        backends: { grype: backend, syft: backend },
      });

      await runtime.run({
        provider,
        args: ['scan'],
        env: {
          [`${prefix}_USERNAME`]: fakeUser,
          [`${prefix}_PASSWORD`]: fakePass,
          TRIVY_USERNAME: 'other-provider-user',
          DD_SESSION_SECRET: 'must-not-leak',
        },
        timeoutMs: 10,
        maxOutputBytes: 10,
      });

      const cacheEnv =
        provider === 'grype'
          ? { GRYPE_DB_CACHE_DIR: '/cache', TMPDIR: '/scratch' }
          : { SYFT_CACHE_DIR: '/cache', TMPDIR: '/scratch' };
      expect(backend.run).toHaveBeenCalledWith(
        expect.objectContaining({
          env: { ...cacheEnv, [`${prefix}_USERNAME`]: fakeUser, [`${prefix}_PASSWORD`]: fakePass },
        }),
      );
    },
  );

  test('worker env carries only the cache settings when the invocation env is missing or lacks the keys', async () => {
    const trivy = createBackend();
    const runtime = createScannerRuntime({
      configuration: createConfiguration({ scanner: 'trivy', sbom: { enabled: false } }),
      backends: { trivy },
    });

    await runtime.run({ provider: 'trivy', args: [], timeoutMs: 1, maxOutputBytes: 1 });
    await runtime.run({
      provider: 'trivy',
      args: [],
      env: { TRIVY_USERNAME: undefined, TRIVY_PASSWORD: 42 as unknown as string },
      timeoutMs: 1,
      maxOutputBytes: 1,
    });

    for (const call of trivy.run.mock.calls) {
      expect(Object.keys((call[0] as { env: object }).env).sort()).toStrictEqual([
        'TMPDIR',
        'TRIVY_CACHE_DIR',
      ]);
    }
  });

  test('scanner "both" selects Grype and requires its backend', () => {
    expect(() =>
      createScannerRuntime({
        configuration: createConfiguration({ scanner: 'both', sbom: { enabled: false } }),
        backends: { trivy: createBackend() },
      }),
    ).toThrow('Docker scanner backend for grype is not configured');

    const runtime = createScannerRuntime({
      configuration: createConfiguration({ scanner: 'both', sbom: { enabled: false } }),
      backends: { trivy: createBackend(), grype: createBackend() },
    });
    expect(runtime.assets.get('grype').provider).toBe('grype');
    expect(runtime.assets.get('trivy').provider).toBe('trivy');
  });

  test('scanner "both" does not select Syft or Cosign on its own', () => {
    const runtime = createScannerRuntime({
      configuration: createConfiguration({ scanner: 'both', sbom: { enabled: false } }),
      backends: { trivy: createBackend(), grype: createBackend() },
    });

    expect(() => runtime.assets.get('syft')).toThrow();
    expect(() => runtime.assets.get('cosign')).toThrow();
  });

  test('builds a runtime from a configuration that has no signature section', () => {
    const configuration = createConfiguration({ scanner: 'trivy', sbom: { enabled: false } });
    delete (configuration as { signature?: unknown }).signature;

    const runtime = createScannerRuntime({ configuration, backends: { trivy: createBackend() } });

    expect(runtime.assets.get('trivy').provider).toBe('trivy');
  });

  test('builds a cosign asset when signature verification is switched on', () => {
    const enabled = createScannerRuntime({
      configuration: createConfiguration({
        scanner: 'trivy',
        sbom: { enabled: false },
        signature: {
          verify: true,
          cosign: { workerImage: `cosign@sha256:${'d'.repeat(64)}`, timeout: 4000 },
        },
      }),
      backends: { trivy: createBackend(), cosign: createBackend() },
    });
    expect(enabled.assets.get('cosign').provider).toBe('cosign');
  });

  test('a rejected inspection that is not an object error still surfaces as an asset error', async () => {
    const trivy = createBackend();
    trivy.inspectImage.mockRejectedValueOnce(undefined);
    const runtime = createScannerRuntime({
      configuration: createConfiguration({ scanner: 'trivy', sbom: { enabled: false } }),
      backends: { trivy },
    });

    const [status] = await runtime.assets.status();

    expect(status).toMatchObject({ provider: 'trivy', state: 'error' });
    expect(String(status.lastError ?? '')).not.toMatch(/Cannot read properties/);
  });

  test('warm-up commands may print up to 512 KiB', async () => {
    const trivy = createBackend();
    const grype = createBackend();
    const runtime = createScannerRuntime({
      configuration: createConfiguration({ scanner: 'both', sbom: { enabled: false } }),
      backends: { trivy, grype },
    });

    await runtime.assets.warm('trivy');
    await runtime.assets.warm('grype');

    expect(trivy.run).toHaveBeenCalledWith(expect.objectContaining({ maxOutputBytes: 524288 }));
    expect(grype.run).toHaveBeenCalledWith(expect.objectContaining({ maxOutputBytes: 524288 }));
  });

  test('warm-up uses the provider timeout for the run and rounds the Trivy flag up to seconds', async () => {
    const trivy = createBackend();
    const runtime = createScannerRuntime({
      configuration: createConfiguration({
        scanner: 'trivy',
        trivy: { workerImage: `aquasec/trivy@sha256:${'a'.repeat(64)}`, timeout: 10 },
        sbom: { enabled: false },
      }),
      backends: { trivy },
    });

    await runtime.assets.warm('trivy');

    expect(trivy.run).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['image', '--download-db-only', '--timeout', '1s'],
        timeoutMs: 10,
      }),
    );
  });

  test('default runtime audit events are recorded against the system pseudo-container', async () => {
    const runtime = getDefaultScannerRuntime();

    await runtime.assets.pull('trivy');
    await vi.waitFor(() => expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2));

    for (const [event] of mockRecordAuditEvent.mock.calls) {
      expect(event.containerName).toBe('system');
    }
  });
});
