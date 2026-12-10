import { ref } from 'vue';
import { useVulnerabilities } from '@/composables/useVulnerabilities';

const { mockOverview } = vi.hoisted(() => ({ mockOverview: vi.fn() }));

vi.mock('@/services/container', () => ({
  getAllContainers: vi.fn(),
  getSecurityVulnerabilityOverview: (...args: unknown[]) => mockOverview(...args),
}));

function vuln(id: string, severity: string, fixedIn?: string) {
  return { id, severity, package: 'pkg', version: '1', fixedIn: fixedIn ?? null };
}

function overviewOf(images: unknown[]) {
  return { totalContainers: 1, scannedContainers: 1, latestScannedAt: null, images };
}

function setup(containers?: unknown[], sortField = 'critical', asc = false) {
  const field = ref(sortField);
  const sortAsc = ref(asc);
  const state = useVulnerabilities({
    securitySortField: field,
    securitySortAsc: sortAsc,
    containers: containers ? (ref(containers) as never) : undefined,
  });
  return { state, field, sortAsc };
}

describe('useVulnerabilities mutants', () => {
  beforeEach(() => {
    mockOverview.mockReset();
  });

  it('starts loading with the filter panel closed and no filters active', () => {
    const { state } = setup();
    expect(state.loading.value).toBe(true);
    expect(state.showSecFilters.value).toBe(false);
    expect(state.activeSecFilterCount.value).toBe(0);
  });

  it('names an unnamed image "unknown" in the container map', async () => {
    mockOverview.mockResolvedValue(
      overviewOf([{ image: '', containerIds: ['c1'], vulnerabilities: [vuln('CVE-1', 'HIGH')] }]),
    );
    const { state } = setup();
    await state.fetchVulnerabilities();
    expect(state.containerIdsByImage.value).toEqual({ unknown: ['c1'] });
    expect(state.securityVulnerabilities.value[0].image).toBe('unknown');
  });

  it('shows the loading flag only while there is no data to show', async () => {
    mockOverview.mockRejectedValueOnce(new Error('boom'));
    const { state } = setup();
    await state.fetchVulnerabilities();
    expect(state.loading.value).toBe(false);

    let release!: (value: unknown) => void;
    mockOverview.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = state.fetchVulnerabilities();
    expect(state.loading.value).toBe(true);
    release(overviewOf([{ image: 'a', vulnerabilities: [vuln('CVE-1', 'LOW')] }]));
    await first;
    expect(state.loading.value).toBe(false);

    mockOverview.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const refetch = state.fetchVulnerabilities();
    expect(state.loading.value).toBe(false);
    release(overviewOf([{ image: 'a', vulnerabilities: [vuln('CVE-1', 'LOW')] }]));
    await refetch;
    expect(state.loading.value).toBe(false);
  });

  it('sorts by fixable count, not total, in both directions', async () => {
    mockOverview.mockResolvedValue(
      overviewOf([
        {
          image: 'one',
          vulnerabilities: [
            vuln('1', 'LOW', 'x'),
            vuln('a', 'LOW'),
            vuln('b', 'LOW'),
            vuln('c', 'LOW'),
            vuln('d', 'LOW'),
          ],
        },
        {
          image: 'three',
          vulnerabilities: [vuln('2', 'LOW', 'x'), vuln('3', 'LOW', 'x'), vuln('4', 'LOW', 'x')],
        },
        {
          image: 'two',
          vulnerabilities: [vuln('5', 'LOW', 'x'), vuln('6', 'LOW', 'x'), vuln('e', 'LOW')],
        },
      ]),
    );
    const { state, sortAsc } = setup(undefined, 'fixable', true);
    await state.fetchVulnerabilities();
    expect(state.filteredSummaries.value.map((s) => s.image)).toEqual(['one', 'two', 'three']);
    sortAsc.value = false;
    expect(state.filteredSummaries.value.map((s) => s.image)).toEqual(['three', 'two', 'one']);
  });

  it('counts each active filter and clears them', () => {
    const { state } = setup();
    state.secFilterSeverity.value = 'HIGH';
    expect(state.activeSecFilterCount.value).toBe(1);
    state.secFilterFix.value = 'yes';
    expect(state.activeSecFilterCount.value).toBe(2);
    state.secFilterSeverity.value = 'all';
    expect(state.activeSecFilterCount.value).toBe(1);
    state.clearSecFilters();
    expect(state.activeSecFilterCount.value).toBe(0);
    expect(state.secFilterFix.value).toBe('all');
  });

  it('filters by LOW and by unknown severity separately', async () => {
    mockOverview.mockResolvedValue(
      overviewOf([
        { image: 'low-img', vulnerabilities: [vuln('1', 'LOW')] },
        { image: 'unk-img', vulnerabilities: [vuln('2', 'WHATEVER')] },
        { image: 'high-img', vulnerabilities: [vuln('3', 'HIGH')] },
      ]),
    );
    const { state } = setup(undefined, 'image', true);
    await state.fetchVulnerabilities();
    state.secFilterSeverity.value = 'LOW';
    expect(state.filteredSummaries.value.map((s) => s.image)).toEqual(['low-img']);
    state.secFilterSeverity.value = 'UNKNOWN';
    expect(state.filteredSummaries.value.map((s) => s.image)).toEqual(['unk-img']);
    state.secFilterSeverity.value = 'HIGH';
    expect(state.filteredSummaries.value.map((s) => s.image)).toEqual(['high-img']);
  });

  describe('container annotation', () => {
    function container(id: string, extra: Record<string, unknown> = {}) {
      return { id, currentTag: `tag-${id}`, ...extra };
    }

    it('keeps the first container value for each running-tag field', async () => {
      mockOverview.mockResolvedValue(
        overviewOf([
          { image: 'img', containerIds: ['a', 'b'], vulnerabilities: [vuln('1', 'LOW')] },
        ]),
      );
      const notesA = { title: 'A' };
      const notesB = { title: 'B' };
      const { state } = setup([
        container('a', {
          sourceRepo: 'repo-a',
          currentReleaseNotes: notesA,
          releaseLink: 'link-a',
          registry: 'ghcr',
          registryName: 'name-a',
          registryUrl: 'url-a',
        }),
        container('b', {
          sourceRepo: 'repo-b',
          currentReleaseNotes: notesB,
          releaseLink: 'link-b',
          registry: 'hub',
          registryName: 'name-b',
          registryUrl: 'url-b',
        }),
      ]);
      await state.fetchVulnerabilities();
      const summary = state.imageSummaries.value[0];
      expect(summary.sourceRepo).toBe('repo-a');
      expect(summary.currentReleaseNotes).toEqual(notesA);
      expect(summary.releaseLink).toBe('link-a');
      expect(summary.registry).toBe('ghcr');
      expect(summary.registryName).toBe('name-a');
      expect(summary.registryUrl).toBe('url-a');
    });

    it('fills missing fields from a later container and never writes empty ones', async () => {
      mockOverview.mockResolvedValue(
        overviewOf([
          { image: 'img', containerIds: ['a', 'b'], vulnerabilities: [vuln('1', 'LOW')] },
        ]),
      );
      const { state } = setup([
        container('a', { registry: 'ghcr' }),
        container('b', {
          sourceRepo: 'repo-b',
          releaseLink: 'link-b',
          registryName: 'name-b',
          registryUrl: 'url-b',
          currentReleaseNotes: { title: 'B' },
        }),
      ]);
      await state.fetchVulnerabilities();
      const summary = state.imageSummaries.value[0];
      expect(summary.sourceRepo).toBe('repo-b');
      expect(summary.releaseLink).toBe('link-b');
      expect(summary.registryName).toBe('name-b');
      expect(summary.registryUrl).toBe('url-b');
      expect(summary.registry).toBe('ghcr');
      expect(summary.currentReleaseNotes).toEqual({ title: 'B' });
    });

    it('does not create keys for fields no container carries', async () => {
      mockOverview.mockResolvedValue(
        overviewOf([{ image: 'img', containerIds: ['a'], vulnerabilities: [vuln('1', 'LOW')] }]),
      );
      const { state } = setup([container('a')]);
      await state.fetchVulnerabilities();
      const summary = state.imageSummaries.value[0];
      for (const key of [
        'sourceRepo',
        'currentReleaseNotes',
        'releaseLink',
        'registryName',
        'registryUrl',
      ]) {
        expect(Object.hasOwn(summary, key)).toBe(false);
      }
    });

    it('links to the first container with an update, else the first container', async () => {
      mockOverview.mockResolvedValue(
        overviewOf([
          { image: 'upd', containerIds: ['a', 'b', 'c'], vulnerabilities: [vuln('1', 'LOW')] },
          { image: 'plain', containerIds: ['p', 'q'], vulnerabilities: [vuln('2', 'LOW')] },
        ]),
      );
      const { state } = setup([
        container('a'),
        container('b', { newTag: '2.0', releaseNotes: undefined }),
        container('c', { newTag: '3.0', releaseNotes: { title: 'C' } }),
        container('p'),
        container('q'),
      ]);
      await state.fetchVulnerabilities();
      const upd = state.imageSummaries.value.find((s) => s.image === 'upd');
      expect(upd).toMatchObject({
        containerId: 'b',
        fromTag: 'tag-b',
        toTag: '2.0',
        hasUpdate: true,
        containersWithUpdate: ['b', 'c'],
        releaseNotes: { title: 'C' },
      });
      const plain = state.imageSummaries.value.find((s) => s.image === 'plain');
      expect(plain).toMatchObject({ containerId: 'p', fromTag: 'tag-p' });
      expect(plain?.toTag).toBeUndefined();
      expect(plain?.hasUpdate).toBeUndefined();
    });
  });
});
