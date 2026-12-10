import type { Container, ContainerSecuritySummary } from '@/types/container';
import { buildDashboardContainerMetrics } from '@/utils/dashboard-container-metrics';
import { daysToMs } from '@/utils/maturity-policy';

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    identityKey: 'c1',
    name: 'nginx',
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    securityScanState: 'not-scanned',
    ...overrides,
  };
}

const NO_FINDINGS: ContainerSecuritySummary = {
  unknown: 0,
  low: 0,
  medium: 0,
  high: 0,
  critical: 0,
};

describe('dashboard container metrics mutation guards', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts only running containers, not the stopped ones', () => {
    const metrics = buildDashboardContainerMetrics([
      makeContainer({ id: 'a', status: 'running' }),
      makeContainer({ id: 'b', status: 'stopped' }),
      makeContainer({ id: 'c', status: 'stopped' }),
      makeContainer({ id: 'd', status: 'stopped' }),
    ]);
    expect(metrics.runningContainers).toBe(1);
  });

  describe('fresh updates', () => {
    const now = new Date('2026-06-15T12:00:00.000Z');

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(now);
    });

    it('counts an update detected just inside the 7 day window', () => {
      const detected = new Date(now.getTime() - daysToMs(7) + 1).toISOString();
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ updateKind: 'minor', updateDetectedAt: detected }),
      ]);
      expect(metrics.freshUpdates).toBe(1);
    });

    it('does not count an update detected exactly 7 days ago', () => {
      const detected = new Date(now.getTime() - daysToMs(7)).toISOString();
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ updateKind: 'minor', updateDetectedAt: detected }),
      ]);
      expect(metrics.updatesAvailable).toBe(1);
      expect(metrics.freshUpdates).toBe(0);
    });

    it('does not count a missing or unparseable detection time as fresh', () => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ id: 'a', updateKind: 'minor', updateDetectedAt: undefined }),
        makeContainer({ id: 'b', updateKind: 'minor', updateDetectedAt: '' }),
        makeContainer({ id: 'c', updateKind: 'minor', updateDetectedAt: 'not-a-date' }),
      ]);
      expect(metrics.updatesAvailable).toBe(3);
      expect(metrics.freshUpdates).toBe(0);
    });
  });

  it('labels a container with no image, id or name as "unknown"', () => {
    const metrics = buildDashboardContainerMetrics([
      makeContainer({ id: '  ', name: ' ', image: '   ' }),
    ]);
    expect(metrics.securityByImage).toHaveLength(1);
    expect(metrics.securityByImage[0].key).toBe('unknown');
  });

  describe('severity totals', () => {
    it.each(['unknown', 'low', 'medium', 'high', 'critical'] as const)(
      'flags an image whose only finding is %s',
      (severity) => {
        const metrics = buildDashboardContainerMetrics([
          makeContainer({
            securityScanState: 'scanned',
            securitySummary: { ...NO_FINDINGS, [severity]: 1 },
          }),
        ]);
        expect(metrics.securityByImage[0].hasIssue).toBe(true);
      },
    );

    it('does not flag an image with an all-zero summary and a safe bouncer', () => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'scanned', securitySummary: { ...NO_FINDINGS } }),
      ]);
      expect(metrics.securityByImage[0].hasIssue).toBe(false);
    });
  });

  describe('scanned state', () => {
    const summary = { ...NO_FINDINGS, low: 1 };

    it('is not scanned while the container is not-scanned', () => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'not-scanned' }),
      ]);
      expect(metrics.securityByImage[0].scanned).toBe(false);
    });

    it('is scanned when the container has a finished scan, with or without a summary', () => {
      const withoutSummary = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'scanned' }),
      ]);
      const withSummary = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'scanned', securitySummary: summary }),
      ]);
      expect(withoutSummary.securityByImage[0].scanned).toBe(true);
      expect(withSummary.securityByImage[0].scanned).toBe(true);
    });

    it('is scanned when the scan state is absent', () => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: undefined }),
      ]);
      expect(metrics.securityByImage[0].scanned).toBe(true);
    });

    it('is scanned mid-scan only when an earlier result is still present', () => {
      const withoutSummary = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'scanning' }),
      ]);
      const withSummary = buildDashboardContainerMetrics([
        makeContainer({ securityScanState: 'scanning', securitySummary: summary }),
      ]);
      expect(withoutSummary.securityByImage[0].scanned).toBe(false);
      expect(withSummary.securityByImage[0].scanned).toBe(true);
    });
  });

  describe('bouncer verdict without a summary', () => {
    it('does not flag the image when the bouncer is safe', () => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ bouncer: 'safe', securitySummary: undefined }),
      ]);
      expect(metrics.securityByImage[0].hasIssue).toBe(false);
      expect(metrics.securityIssueImageCount).toBe(0);
    });

    it.each(['blocked', 'unsafe'] as const)('flags the image when the bouncer is %s', (bouncer) => {
      const metrics = buildDashboardContainerMetrics([
        makeContainer({ bouncer, securitySummary: undefined }),
      ]);
      expect(metrics.securityByImage[0].hasIssue).toBe(true);
      expect(metrics.securityIssueImageCount).toBe(1);
    });
  });
});
