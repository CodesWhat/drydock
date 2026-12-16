import { ref } from 'vue';

const { mockGetAllContainers, mockGetSecurityVulnerabilityOverview } = vi.hoisted(() => ({
  mockGetAllContainers: vi.fn(),
  mockGetSecurityVulnerabilityOverview: vi.fn(),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: (...args: any[]) => mockGetAllContainers(...args),
  getSecurityVulnerabilityOverview: (...args: any[]) =>
    mockGetSecurityVulnerabilityOverview(...args),
}));

import { useVulnerabilities } from '@/composables/useVulnerabilities';

function finding(id: string, severity: string, kev?: boolean) {
  return {
    id,
    severity,
    package: 'pkg',
    version: '1.0.0',
    fixedIn: null,
    title: '',
    target: '',
    primaryUrl: '',
    publishedDate: '',
    ...(kev === undefined ? {} : { kev }),
  };
}

function mockOverview(images: unknown[]) {
  mockGetSecurityVulnerabilityOverview.mockResolvedValue({
    totalContainers: images.length,
    scannedContainers: images.length,
    latestScannedAt: '2026-03-01T10:00:00.000Z',
    images,
  });
}

async function load() {
  const state = useVulnerabilities({
    securitySortField: ref('critical'),
    securitySortAsc: ref(false),
  });
  await state.fetchVulnerabilities();
  return state;
}

describe('useVulnerabilities KEV flags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('carries kev on the flagged findings only', async () => {
    mockOverview([
      {
        image: 'nginx',
        containerIds: ['c1'],
        kevCount: 1,
        vulnerabilities: [
          finding('CVE-2021-44228', 'MEDIUM', true),
          finding('CVE-2026-0002', 'HIGH'),
          finding('CVE-2026-0003', 'LOW', false),
        ],
      },
    ]);

    const state = await load();

    const byId = Object.fromEntries(
      state.securityVulnerabilities.value.map((vuln) => [vuln.id, vuln]),
    );
    expect(byId['CVE-2021-44228'].kev).toBe(true);
    expect(byId['CVE-2026-0002']).not.toHaveProperty('kev');
    expect(byId['CVE-2026-0003']).not.toHaveProperty('kev');
  });

  it('counts KEV findings in the container summary', async () => {
    mockOverview([
      {
        image: 'nginx',
        containerIds: ['c1'],
        vulnerabilities: [
          finding('CVE-2021-44228', 'MEDIUM', true),
          finding('CVE-2022-0001', 'LOW', true),
          finding('CVE-2026-0002', 'HIGH'),
        ],
      },
      {
        image: 'redis',
        containerIds: ['c2'],
        vulnerabilities: [finding('CVE-2026-0004', 'HIGH')],
      },
    ]);

    const state = await load();

    const summaries = Object.fromEntries(
      state.filteredSummaries.value.map((summary) => [summary.image, summary]),
    );
    expect(summaries.nginx.kev).toBe(2);
    expect(summaries.nginx.total).toBe(3);
    expect(summaries.redis).not.toHaveProperty('kev');
  });
});
