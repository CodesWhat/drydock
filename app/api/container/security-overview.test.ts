import { afterEach, describe, expect, test } from 'vitest';
import { setKevCatalog } from '../../security/kev-catalog.js';
import { buildSecurityVulnerabilityOverviewResponse } from './security-overview.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'nginx',
    displayName: 'nginx',
    watcher: 'local',
    status: 'running',
    image: {
      registry: { name: 'hub', url: 'docker.io' },
      name: 'library/nginx',
      tag: { value: '1.0.0' },
    },
    ...overrides,
  };
}

describe('api/container/security-overview', () => {
  test('builds paginated vulnerability overview grouped by image', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          name: 'nginx',
          displayName: 'nginx',
          security: {
            scan: {
              scannedAt: '2026-02-01T10:00:00.000Z',
              vulnerabilities: [
                {
                  id: 'CVE-2026-0001',
                  severity: 'CRITICAL',
                  packageName: 'openssl',
                  installedVersion: '3.0.0',
                },
                {
                  id: 'CVE-2026-0002',
                  severity: 'HIGH',
                  packageName: 'zlib',
                  installedVersion: '1.2.10',
                },
              ],
            },
          },
        }),
        createContainer({
          id: 'c2',
          name: 'redis',
          displayName: 'redis',
          security: {
            scan: {
              scannedAt: '2026-02-02T10:00:00.000Z',
              vulnerabilities: [
                {
                  id: 'CVE-2026-0003',
                  severity: 'MEDIUM',
                  packageName: 'jemalloc',
                  installedVersion: '5.2.1',
                },
              ],
            },
          },
        }),
      ] as any[],
      { limit: '1', offset: '1' } as any,
    );

    expect(response).toEqual({
      totalContainers: 2,
      scannedContainers: 2,
      latestScannedAt: '2026-02-02T10:00:00.000Z',
      total: 3,
      limit: 1,
      offset: 1,
      hasMore: true,
      _links: {
        self: '/api/v1/containers/security/vulnerabilities?limit=1&offset=1',
        next: '/api/v1/containers/security/vulnerabilities?limit=1&offset=2',
      },
      scanFailures: [],
      images: [
        {
          image: 'nginx',
          containerName: 'nginx',
          imageName: 'library/nginx:1.0.0',
          imageKey: 'library/nginx:1.0.0',
          containerIds: ['c1'],
          vulnerabilities: [
            {
              id: 'CVE-2026-0002',
              severity: 'HIGH',
              package: 'zlib',
              version: '1.2.10',
              fixedIn: null,
              title: '',
              target: '',
              primaryUrl: '',
              publishedDate: '',
            },
          ],
        },
      ],
    });
  });

  test('normalizes malformed vulnerability payloads with safe fallbacks', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'name-fallback',
          name: 'fallback-name',
          displayName: '',
          security: {
            scan: {
              scannedAt: '2026-02-10T00:00:00.000Z',
              vulnerabilities: [
                'invalid-vulnerability',
                {
                  id: 'CVE-NAME',
                  severity: 'HIGH',
                  packageName: 'pkg-name',
                },
              ],
            },
            updateScan: {
              summary: 'invalid-summary',
            },
          },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.images).toEqual([
      {
        image: 'fallback-name',
        containerName: 'fallback-name',
        imageName: 'library/nginx:1.0.0',
        imageKey: 'library/nginx:1.0.0',
        containerIds: ['name-fallback'],
        updateSummary: {
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
        },
        vulnerabilities: [
          {
            id: 'unknown',
            severity: 'UNKNOWN',
            package: 'unknown',
            version: '',
            fixedIn: null,
            title: '',
            target: '',
            primaryUrl: '',
            publishedDate: '',
          },
          {
            id: 'CVE-NAME',
            severity: 'HIGH',
            package: 'pkg-name',
            version: '',
            fixedIn: null,
            title: '',
            target: '',
            primaryUrl: '',
            publishedDate: '',
          },
        ],
      },
    ]);
  });

  test('allows overriding total container count when scanning a subset', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          security: {
            scan: {
              scannedAt: '2026-02-10T00:00:00.000Z',
              vulnerabilities: [],
            },
          },
        }),
      ] as any[],
      {} as any,
      25,
    );

    expect(response.totalContainers).toBe(25);
    expect(response.scannedContainers).toBe(1);
  });

  test('keeps the current latest scan timestamp when a later container has an older valid timestamp', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'first',
          security: { scan: { scannedAt: '2026-02-20T00:00:00.000Z', vulnerabilities: [] } },
        }),
        createContainer({
          id: 'second',
          security: { scan: { scannedAt: '2026-02-10T00:00:00.000Z', vulnerabilities: [] } },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.latestScannedAt).toBe('2026-02-20T00:00:00.000Z');
  });

  test('falls back to lexicographic ordering when scannedAt values are not parseable dates', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'first',
          security: { scan: { scannedAt: 'aaa', vulnerabilities: [] } },
        }),
        createContainer({
          id: 'second',
          security: { scan: { scannedAt: 'zzz', vulnerabilities: [] } },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.latestScannedAt).toBe('zzz');
  });

  test('reports failed scans, including a kept last-good scan that has a later failure', () => {
    const base = {
      scanner: 'grype',
      blockSeverities: [],
      blockingCount: 0,
      vulnerabilities: [],
    };
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          security: {
            scan: {
              ...base,
              status: 'error',
              scannedAt: '2026-02-01T10:00:00.000Z',
              error: 'no space left on device',
            },
          },
        }),
        createContainer({
          id: 'c2',
          security: {
            scan: {
              ...base,
              status: 'error',
              scannedAt: '2026-02-01T10:00:00.000Z',
              error: 'no space left on device',
            },
          },
        }),
        createContainer({
          id: 'c3',
          name: 'redis',
          displayName: 'redis',
          image: {
            registry: { name: 'hub', url: 'docker.io' },
            name: 'library/redis',
            tag: { value: '7' },
          },
          security: {
            scan: {
              ...base,
              status: 'passed',
              scannedAt: '2026-02-01T10:00:00.000Z',
              lastFailure: { failedAt: '2026-02-03T10:00:00.000Z', error: 'timeout' },
            },
          },
        }),
        createContainer({
          id: 'c4',
          security: { scan: { ...base, status: 'passed', scannedAt: '2026-02-01T10:00:00.000Z' } },
        }),
        createContainer({ id: 'c5' }),
        createContainer({
          id: 'c6',
          security: { scan: { ...base, status: 'error', scannedAt: '2026-02-01T10:00:00.000Z' } },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.scanFailures).toEqual([
      {
        image: 'nginx',
        containerIds: ['c1', 'c2'],
        error: 'no space left on device',
        failedAt: '2026-02-01T10:00:00.000Z',
      },
      {
        image: 'redis',
        containerIds: ['c3'],
        error: 'timeout',
        failedAt: '2026-02-03T10:00:00.000Z',
      },
      {
        image: 'nginx',
        containerIds: ['c6'],
        error: 'Unknown security scan error',
        failedAt: '2026-02-01T10:00:00.000Z',
      },
    ]);
  });

  test('reports the latest failure when an error scan also carries a newer lastFailure', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          security: {
            scan: {
              scanner: 'grype',
              blockSeverities: [],
              blockingCount: 0,
              vulnerabilities: [],
              status: 'error',
              scannedAt: '2026-02-01T10:00:00.000Z',
              error: 'timeout',
              lastFailure: {
                failedAt: '2026-02-01T11:00:00.000Z',
                error: 'no space left on device',
              },
            },
          },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.scanFailures).toEqual([
      {
        image: 'nginx',
        containerIds: ['c1'],
        error: 'no space left on device',
        failedAt: '2026-02-01T11:00:00.000Z',
      },
    ]);
  });

  const failedCandidate = (status: string) => ({
    status,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    error: 'Grype: database download failed',
  });

  test.each(['error', 'blocked'])(
    'leaves out the update summary of a candidate scan that is %s with a scanner error',
    (status) => {
      const response = buildSecurityVulnerabilityOverviewResponse(
        [
          createContainer({
            security: {
              scan: {
                status: 'blocked',
                scannedAt: '2026-02-01T12:00:00.000Z',
                vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
              },
              updateScan: failedCandidate(status),
            },
          }),
        ] as any[],
        {} as any,
      );

      expect(response.images).toHaveLength(1);
      expect(response.images[0]).not.toHaveProperty('updateSummary');
    },
  );

  test('counts only completed scans as scanned', () => {
    const at = '2026-02-01T12:00:00.000Z';
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          security: { scan: { status: 'error', scannedAt: at, vulnerabilities: [] } },
        }),
        createContainer({ id: 'c2', security: { scan: { status: 'error', scannedAt: at } } }),
        createContainer({
          id: 'c3',
          security: {
            scan: {
              status: 'passed',
              scannedAt: at,
              vulnerabilities: [],
              lastFailure: { failedAt: at, error: 'timeout' },
            },
          },
        }),
        createContainer({
          id: 'c4',
          security: {
            scan: {
              status: 'error',
              scannedAt: at,
              vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
            },
          },
        }),
      ] as any[],
      {} as any,
    );

    // c3 kept a good result and c4 has partial findings; c1 and c2 have only an error.
    expect(response.scannedContainers).toBe(2);
  });

  test('reports the error record when it is newer than a stale lastFailure', () => {
    const response = buildSecurityVulnerabilityOverviewResponse(
      [
        createContainer({
          id: 'c1',
          security: {
            scan: {
              scanner: 'grype',
              blockSeverities: [],
              blockingCount: 0,
              vulnerabilities: [],
              status: 'error',
              scannedAt: '2026-02-01T12:00:00.000Z',
              error: 'timeout',
              lastFailure: {
                failedAt: '2026-02-01T11:00:00.000Z',
                error: 'no space left on device',
              },
            },
          },
        }),
      ] as any[],
      {} as any,
    );

    expect(response.scanFailures).toEqual([
      {
        image: 'nginx',
        containerIds: ['c1'],
        error: 'timeout',
        failedAt: '2026-02-01T12:00:00.000Z',
      },
    ]);
  });

  describe('image identity fields', () => {
    function scanned(overrides: Record<string, unknown>) {
      return createContainer({
        security: { scan: { scannedAt: '2026-02-01T10:00:00.000Z', vulnerabilities: [] } },
        ...overrides,
      });
    }

    function firstGroup(container: Record<string, unknown>) {
      return buildSecurityVulnerabilityOverviewResponse([container] as any[], {} as any).images[0];
    }

    test('keeps the container label in image and adds the repo:tag image reference', () => {
      const group = firstGroup(
        scanned({
          id: 'authentik-server-id',
          name: 'authentik-server',
          displayName: 'Authentik Server',
          image: {
            id: 'sha256:img1',
            registry: { name: 'ghcr', url: 'ghcr.io' },
            name: 'goauthentik/server',
            tag: { value: '2024.8.1' },
            digest: { value: 'sha256:digest1' },
          },
        }),
      );
      expect(group).toMatchObject({
        image: 'Authentik Server',
        containerName: 'Authentik Server',
        imageName: 'goauthentik/server:2024.8.1',
        imageKey: 'sha256:digest1',
      });
    });

    test('keys the image by its id when there is no digest', () => {
      const group = firstGroup(
        scanned({
          image: {
            id: 'sha256:img1',
            registry: { name: 'hub', url: 'docker.io' },
            name: 'library/nginx',
            tag: { value: '1.0.0' },
            digest: { watch: false },
          },
        }),
      );
      expect(group.imageKey).toBe('sha256:img1');
    });

    test('gives containers on one image the same imageKey and different containers', () => {
      const image = {
        id: 'sha256:img1',
        registry: { name: 'ghcr', url: 'ghcr.io' },
        name: 'goauthentik/server',
        tag: { value: '2024.8.1' },
        digest: { value: 'sha256:digest1' },
      };
      const response = buildSecurityVulnerabilityOverviewResponse(
        [
          scanned({ id: 'a', name: 'authentik-server', displayName: 'authentik-server', image }),
          scanned({ id: 'b', name: 'authentik-worker', displayName: 'authentik-worker', image }),
        ] as any[],
        {} as any,
      );
      expect(response.images.map((group) => group.image)).toEqual([
        'authentik-server',
        'authentik-worker',
      ]);
      expect(new Set(response.images.map((group) => group.imageKey)).size).toBe(1);
    });

    test('carries the identity fields through pagination', () => {
      const response = buildSecurityVulnerabilityOverviewResponse(
        [
          scanned({
            security: {
              scan: {
                scannedAt: '2026-02-01T10:00:00.000Z',
                vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
              },
            },
          }),
        ] as any[],
        { limit: '1' } as any,
      );
      expect(response.images[0]).toMatchObject({
        containerName: 'nginx',
        imageName: 'library/nginx:1.0.0',
        imageKey: 'library/nginx:1.0.0',
      });
    });

    test('falls back sensibly for untagged, pinned and nameless images', () => {
      const registry = { name: 'local', url: '' };
      expect(
        firstGroup(scanned({ image: { registry, name: 'myapp', tag: { value: '' } } })).imageName,
      ).toBe('myapp');
      expect(firstGroup(scanned({ image: { registry, name: 'myapp' } })).imageName).toBe('myapp');
      expect(
        firstGroup(scanned({ image: { registry, name: 'myapp', tag: { value: 'sha256:abc' } } }))
          .imageName,
      ).toBe('myapp@sha256:abc');
      expect(
        firstGroup(scanned({ image: { registry, name: '', tag: { value: 'latest' } } })).imageName,
      ).toBe('latest');
      expect(
        firstGroup(scanned({ image: { id: 'sha256:local', registry, name: '' } })).imageName,
      ).toBe('sha256:local');
      expect(firstGroup(scanned({ image: undefined })).imageName).toBe('unknown');
    });
  });

  describe('CISA KEV flags', () => {
    const containerWithFindings = () =>
      createContainer({
        id: 'c1',
        name: 'nginx',
        displayName: 'nginx',
        security: {
          scan: {
            scannedAt: '2026-02-01T10:00:00.000Z',
            vulnerabilities: [
              { id: 'CVE-2021-44228', severity: 'MEDIUM', packageName: 'log4j' },
              { id: 'CVE-2026-0002', severity: 'HIGH', packageName: 'zlib' },
              { id: 'CVE-2021-44228', severity: 'MEDIUM', packageName: 'log4j-core' },
            ],
          },
        },
      });

    afterEach(() => {
      setKevCatalog(undefined);
    });

    test('adds nothing to the response while the catalog is not loaded', () => {
      const response = buildSecurityVulnerabilityOverviewResponse([containerWithFindings()], {});

      expect(response.images[0]).not.toHaveProperty('kevCount');
      expect(response.images[0].vulnerabilities.every((vuln) => !('kev' in vuln))).toBe(true);
    });

    test('flags the findings in the catalog and counts them per container', () => {
      setKevCatalog(['CVE-2021-44228']);

      const response = buildSecurityVulnerabilityOverviewResponse([containerWithFindings()], {});

      expect(response.images[0].kevCount).toBe(2);
      expect(response.images[0].vulnerabilities.map((vuln) => vuln.kev)).toEqual([
        true,
        undefined,
        true,
      ]);
    });

    test('reports kevCount 0 once the catalog is loaded and nothing matches', () => {
      setKevCatalog(['CVE-2020-0001']);

      const response = buildSecurityVulnerabilityOverviewResponse([containerWithFindings()], {});

      expect(response.images[0].kevCount).toBe(0);
    });

    test('a page of the findings still carries the count of the whole container', () => {
      setKevCatalog(['CVE-2021-44228']);

      const response = buildSecurityVulnerabilityOverviewResponse([containerWithFindings()], {
        limit: '1',
        offset: '1',
      });

      expect(response.images[0].vulnerabilities).toHaveLength(1);
      expect(response.images[0].kevCount).toBe(2);
    });
  });
});
