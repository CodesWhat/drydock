import { createMockResponse } from '../../test/helpers.js';
import { createSecurityHandlers } from './security.js';

const DIGEST = `sha256:${'b'.repeat(64)}`;

describe('api/container/security on-demand scan', () => {
  test('scans before the Trivy database has reported a status', async () => {
    const container = {
      id: 'c1',
      name: 'nginx',
      watcher: 'local',
      image: {
        registry: { name: 'hub', url: 'my-registry' },
        name: 'test/app',
        tag: { value: '1.2.3' },
        digest: { value: DIGEST },
      },
      updateAvailable: false,
      security: {},
    };
    const scanImageWithDedup = vi.fn(async () => ({
      scanResult: { status: 'passed', summary: { critical: 0, high: 0 } },
      fromCache: false,
    }));
    const handlers = createSecurityHandlers({
      storeContainer: {
        getContainer: () => container,
        getContainerRaw: () => container,
        updateContainer: (value: unknown) => value,
      },
      getSecurityConfiguration: () => ({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      }),
      getTrivyDatabaseStatus: async () => undefined,
      scanImageWithDedup,
      getContainerImageFullName: () => 'my-registry/test/app:1.2.3',
      getContainerRegistryAuth: async () => undefined,
      broadcastScanStarted: vi.fn(),
      broadcastScanCompleted: vi.fn(),
      emitSecurityScanCycleComplete: vi.fn(async () => {}),
      redactContainerRuntimeEnv: (value: unknown) => value,
      getErrorMessage: () => 'error',
      log: { info: vi.fn(), warn: vi.fn() },
    } as any);
    const res = createMockResponse();

    await handlers.scanContainer({ params: { id: 'c1' } } as any, res as any);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(scanImageWithDedup).toHaveBeenCalledWith(
      expect.objectContaining({ digest: DIGEST, trivyDbUpdatedAt: undefined }),
      0,
    );
  });
});
