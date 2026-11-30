import { describe, expect, test } from 'vitest';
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
});
