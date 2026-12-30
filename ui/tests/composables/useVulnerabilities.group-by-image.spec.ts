import { ref } from 'vue';

const { mockGetSecurityVulnerabilityOverview } = vi.hoisted(() => ({
  mockGetSecurityVulnerabilityOverview: vi.fn(),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: vi.fn(),
  getSecurityVulnerabilityOverview: (...args: any[]) =>
    mockGetSecurityVulnerabilityOverview(...args),
}));

import { useVulnerabilities } from '@/composables/useVulnerabilities';

const sharedVulns = [
  { id: 'CVE-1', severity: 'CRITICAL', package: 'openssl', version: '1', fixedIn: '2' },
  { id: 'CVE-2', severity: 'LOW', package: 'zlib', version: '1', fixedIn: null },
];

function overview(images: any[]) {
  return {
    totalContainers: images.length,
    scannedContainers: images.length,
    latestScannedAt: null,
    images,
  };
}

function authentikOverview() {
  return overview([
    {
      image: 'authentik-server',
      containerName: 'authentik-server',
      imageName: 'goauthentik/server:2024.8.1',
      imageKey: 'sha256:authentik',
      containerIds: ['c1'],
      updateSummary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 1 },
      vulnerabilities: sharedVulns,
    },
    {
      image: 'authentik-worker',
      containerName: 'authentik-worker',
      imageName: 'goauthentik/server:2024.8.1',
      imageKey: 'sha256:authentik',
      containerIds: ['c2', 'c1'],
      updateSummary: { critical: 5, high: 0, medium: 0, low: 0, unknown: 0 },
      vulnerabilities: sharedVulns,
    },
    {
      image: 'redis',
      containerName: 'redis',
      imageName: 'library/redis:7',
      imageKey: 'sha256:redis',
      containerIds: ['c3'],
      vulnerabilities: [
        { id: 'CVE-3', severity: 'HIGH', package: 'jemalloc', version: '1', fixedIn: null },
      ],
    },
  ]);
}

function setup(groupByImage?: boolean) {
  const grouped = ref(groupByImage ?? false);
  const state = useVulnerabilities({
    securitySortField: ref('image'),
    securitySortAsc: ref(true),
    ...(groupByImage === undefined ? {} : { groupByImage: grouped }),
  });
  return { state, grouped };
}

describe('useVulnerabilities group by image', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists each container with its image reference when grouping is off', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(authentikOverview());
    const { state } = setup(false);
    await state.fetchVulnerabilities();

    expect(
      state.filteredSummaries.value.map((row) => [row.image, row.label, row.subLabel, row.total]),
    ).toEqual([
      ['authentik-server', 'authentik-server', 'goauthentik/server:2024.8.1', 2],
      ['authentik-worker', 'authentik-worker', 'goauthentik/server:2024.8.1', 2],
      ['redis', 'redis', 'library/redis:7', 1],
    ]);
  });

  it('collapses containers sharing an image key and counts the shared scan once', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(authentikOverview());
    const { state } = setup(true);
    await state.fetchVulnerabilities();

    const rows = state.filteredSummaries.value;
    expect(rows.map((row) => [row.image, row.label, row.subLabel])).toEqual([
      ['sha256:authentik', 'goauthentik/server:2024.8.1', 'authentik-server, authentik-worker'],
      ['sha256:redis', 'library/redis:7', 'redis'],
    ]);
    expect(rows[0]).toMatchObject({ critical: 1, low: 1, total: 2, fixable: 1 });
    expect(state.vulnerabilitiesByImage.value['sha256:authentik']).toHaveLength(2);
    expect(state.containerIdsByImage.value['sha256:authentik']).toEqual(['c1', 'c2']);
    // The first container's update scan stands for the shared image.
    expect(rows[0].delta).toMatchObject({ fixed: 2, new: 1 });
  });

  it('regroups live when the toggle changes, without refetching', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(authentikOverview());
    const { state, grouped } = setup(false);
    await state.fetchVulnerabilities();
    expect(state.filteredSummaries.value).toHaveLength(3);

    grouped.value = true;
    expect(state.filteredSummaries.value).toHaveLength(2);

    grouped.value = false;
    expect(state.filteredSummaries.value).toHaveLength(3);
    expect(mockGetSecurityVulnerabilityOverview).toHaveBeenCalledTimes(1);
  });

  it('sorts by the visible label', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(authentikOverview());
    const { state } = setup(true);
    await state.fetchVulnerabilities();

    expect(state.filteredSummaries.value.map((row) => row.label)).toEqual([
      'goauthentik/server:2024.8.1',
      'library/redis:7',
    ]);
  });

  it('keeps one row per container on servers without the image fields', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(
      overview([
        { image: 'nginx', containerIds: ['c1'], vulnerabilities: sharedVulns },
        { image: 'redis', containerIds: [], vulnerabilities: sharedVulns },
      ]),
    );
    const { state, grouped } = setup(true);
    await state.fetchVulnerabilities();

    expect(
      state.filteredSummaries.value.map((row) => [row.image, row.label, row.subLabel]),
    ).toEqual([
      ['nginx', 'nginx', 'nginx'],
      ['redis', 'redis', 'redis'],
    ]);
    expect(state.containerIdsByImage.value).toEqual({ nginx: ['c1'] });

    grouped.value = false;
    expect(state.filteredSummaries.value[0].subLabel).toBeUndefined();
  });

  it('defaults to one row per container when no toggle is passed', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValue(authentikOverview());
    const { state } = setup();
    await state.fetchVulnerabilities();

    expect(state.filteredSummaries.value).toHaveLength(3);
  });

  it('clears the image identity when a fetch fails', async () => {
    mockGetSecurityVulnerabilityOverview.mockResolvedValueOnce(authentikOverview());
    const { state } = setup(true);
    await state.fetchVulnerabilities();
    expect(state.filteredSummaries.value).toHaveLength(2);

    mockGetSecurityVulnerabilityOverview.mockRejectedValueOnce(new Error('boom'));
    await state.fetchVulnerabilities();
    expect(state.filteredSummaries.value).toEqual([]);
  });
});
