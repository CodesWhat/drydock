import type { VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import DashboardRecentUpdatesWidget from '@/views/dashboard/components/DashboardRecentUpdatesWidget.vue';
import type {
  DashboardUpdateSequenceEntry,
  RecentUpdateRow,
} from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

const mountedWrappers: VueWrapper[] = [];

function makeRecentUpdate<T extends Record<string, unknown> = Record<string, never>>(
  overrides: Partial<RecentUpdateRow> & T = {} as Partial<RecentUpdateRow> & T,
): RecentUpdateRow & T {
  return {
    id: 'c1',
    identityKey: '::local::nginx',
    name: 'nginx',
    image: 'nginx:1.0.0',
    icon: 'docker',
    oldVer: '1.0.0',
    newVer: '2.0.0',
    status: 'pending',
    updateKind: 'major',
    running: true,
    blocked: false,
    ...overrides,
  } as RecentUpdateRow & T;
}

const containerLinkActionsStub = defineComponent({
  inheritAttrs: false,
  props: [
    'sourceRepo',
    'releaseNotes',
    'currentReleaseNotes',
    'releaseLink',
    'containerId',
    'fromTag',
    'toTag',
    'registry',
    'registryName',
    'registryUrl',
    'iconSize',
  ],
  template: `
    <div
      data-test="container-link-actions-stub"
      :data-source-repo="sourceRepo"
      :data-container-id="containerId"
      :data-from-tag="fromTag"
      :data-to-tag="toTag"
      :data-registry="registry"
      :data-registry-name="registryName"
      :data-registry-url="registryUrl"
      :data-icon-size="iconSize"
      v-bind="$attrs">
      <button type="button" data-link-action="source" @click.stop>Source</button>
      <button type="button" data-link-action="release" @click.stop>Release notes</button>
      <button type="button" data-link-action="registry" @click.stop>Registry</button>
    </div>
  `,
});

function mountWidget(
  overrides: Partial<InstanceType<typeof DashboardRecentUpdatesWidget>['$props']> = {},
) {
  const wrapper = mountWithPlugins(DashboardRecentUpdatesWidget, {
    props: {
      dashboardUpdateAllInProgress: false,
      dashboardUpdateError: null,
      dashboardUpdateInProgress: null,
      dashboardUpdatingById: new Map<string, true>(),
      dashboardUpdateSequence: new Map(),
      editMode: false,
      pendingUpdatesCount: 1,
      recentUpdates: [makeRecentUpdate()],
      updatesAllowed: true,
      ...overrides,
    },
    global: {
      stubs: {
        ContainerLinkActions: containerLinkActionsStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('DashboardRecentUpdatesWidget', () => {
  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) wrapper.unmount();
  });

  it('keeps the name, version change, update kind and action in one row', () => {
    const wrapper = mountWidget();
    const row = wrapper.get('[data-test="dashboard-update-row"]');
    expect(row.get('[data-test="dashboard-update-name"]').text()).toBe('nginx');
    expect(row.get('[data-test="dashboard-update-version"]').text()).toMatch(/1\.0\.0.*2\.0\.0/);
    expect(row.get('[data-test="dashboard-update-kind"]').text()).toBe('Major');
    expect(row.get('[data-test="dashboard-update-btn"]').attributes('aria-label')).toContain(
      'nginx',
    );
  });

  it('keeps the widget title and reorder handle together while editing', () => {
    const wrapper = mountWidget({ editMode: true });
    expect(wrapper.get('[data-test="widget-header"]').find('.drag-handle').exists()).toBe(true);
    expect(wrapper.get('h2').text()).toBe('Updates available');
  });

  it('shows an updating state via dashboardUpdatingById before dashboardUpdateInProgress is set', () => {
    // Asserts that the optimistic pre-API map drives the Updating badge
    // independently of dashboardUpdateInProgress (which is set after the modal).
    const wrapper = mountWidget({
      dashboardUpdatingById: new Map<string, true>([['c1', true]]),
    });

    const row = wrapper.find('[data-test="dashboard-update-row"]');
    expect(row.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
  });

  it('shows an updating state while a dashboard row is being updated', () => {
    const wrapper = mountWidget({
      dashboardUpdateInProgress: 'c1',
    });

    const row = wrapper.find('[data-test="dashboard-update-row"]');
    expect(row.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
  });

  it('keeps ghost dashboard rows visibly updating when provided as updating rows', () => {
    const wrapper = mountWidget({
      recentUpdates: [makeRecentUpdate({ status: 'updating' as RecentUpdateRow['status'] })],
    });

    const row = wrapper.find('[data-test="dashboard-update-row"]');
    expect(row.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
  });

  it('shows queued and updating labels for local dashboard update sequences', () => {
    const wrapper = mountWidget({
      pendingUpdatesCount: 2,
      recentUpdates: [
        makeRecentUpdate(),
        makeRecentUpdate({ id: 'c2', name: 'redis', image: 'redis:7.0.0' }),
      ],
      dashboardUpdateSequence: new Map<string, DashboardUpdateSequenceEntry>([
        ['c1', { position: 1, total: 2 }],
        ['c2', { position: 2, total: 2 }],
      ]),
    });

    const rows = wrapper.findAll('[data-test="dashboard-update-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.classes()).toContain('dd-row-updating');
    expect(rows[1]?.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
    expect(wrapper.text()).toContain('Queued');
    expect(wrapper.text()).not.toContain('1 of 2');
    expect(wrapper.text()).not.toContain('2 of 2');
    expect(
      wrapper.find('[data-test="dashboard-update-all-btn"]').attributes('disabled'),
    ).toBeDefined();
  });

  it('keeps duplicate-name rows distinct when local dashboard sequencing is keyed by row id', () => {
    const wrapper = mountWidget({
      pendingUpdatesCount: 2,
      recentUpdates: [
        makeRecentUpdate({ id: 'c-local', name: 'nginx', image: 'nginx:1.0.0' }),
        makeRecentUpdate({ id: 'c-edge', name: 'nginx', image: 'nginx:1.0.0' }),
      ],
      dashboardUpdateSequence: new Map<string, DashboardUpdateSequenceEntry>([
        ['c-local', { position: 1, total: 2 }],
        ['c-edge', { position: 2, total: 2 }],
      ]),
    });

    const rows = wrapper.findAll('[data-test="dashboard-update-row"]');
    expect(rows).toHaveLength(2);
    expect(wrapper.text()).toContain('Updating');
    expect(wrapper.text()).toContain('Queued');
    expect(wrapper.text()).not.toContain('1 of 2');
    expect(wrapper.text()).not.toContain('2 of 2');
  });

  it('keeps pending row Update button enabled while a different row is updating', () => {
    const wrapper = mountWidget({
      pendingUpdatesCount: 2,
      recentUpdates: [
        makeRecentUpdate({ id: 'c1', status: 'updating' as RecentUpdateRow['status'] }),
        makeRecentUpdate({
          id: 'c2',
          name: 'redis',
          image: 'redis:7.0.0',
          status: 'pending' as RecentUpdateRow['status'],
        }),
      ],
      dashboardUpdateInProgress: 'c1',
      dashboardUpdateSequence: new Map<string, DashboardUpdateSequenceEntry>([
        ['c1', { position: 1, total: 2 }],
      ]),
    });

    // Row B is pending, so its Update button should render and not be disabled.
    const updateBtn = wrapper.find('[data-test="dashboard-update-btn"]');
    expect(updateBtn.exists()).toBe(true);
    expect(updateBtn.attributes('disabled')).toBeUndefined();
  });

  it('shows the remaining time and unlock date on a maturity-blocked row', async () => {
    const liftableAt = new Date(Date.now() + 2 * 60 * 60_000 + 30_000).toISOString();
    const row = makeRecentUpdate({
      id: 'c-countdown',
      status: 'maturity-blocked',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T12:00:00.000Z',
        blockers: [
          {
            reason: 'maturity-not-reached',
            severity: 'soft',
            message: 'Update is still maturing.',
            actionable: true,
            liftableAt,
          },
        ],
      },
    });
    const bad = makeRecentUpdate({
      id: 'c-bad',
      name: 'bad',
      status: 'maturity-blocked',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T12:00:00.000Z',
        blockers: [
          {
            reason: 'maturity-not-reached',
            severity: 'soft',
            message: 'x',
            actionable: true,
            liftableAt: 'not-a-date',
          },
        ],
      },
    });
    const pending = makeRecentUpdate({ id: 'c-pending', name: 'pending' });
    const wrapper = mountWidget({ recentUpdates: [row, bad, pending] });
    await nextTick();

    const labels = wrapper.findAll('[data-test="dashboard-maturity-countdown"]');
    expect(labels).toHaveLength(1);
    expect(labels[0].text()).toMatch(/^Unlocks in 2h \d+m \(/);
    expect(labels[0].text()).toContain(new Date(liftableAt).toLocaleString());
  });

  it('offers a manual Update Now action for a maturity-blocked row', async () => {
    const row = makeRecentUpdate({
      id: 'c-maturing',
      status: 'maturity-blocked',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T12:00:00.000Z',
        blockers: [
          {
            reason: 'maturity-not-reached',
            severity: 'soft',
            message: 'Update is still maturing.',
            actionable: true,
            liftableAt: '2026-07-15T12:00:00.000Z',
          },
        ],
      },
    });
    const wrapper = mountWidget({ recentUpdates: [row] });

    const updateBtn = wrapper.get('[data-test="dashboard-update-btn"]');
    await updateBtn.trigger('click');

    expect(wrapper.emitted('confirmUpdate')?.[0]?.[0]).toEqual(row);
  });

  it('emits openContainer with the row payload when a row is clicked', async () => {
    const row = makeRecentUpdate({ id: 'c1', name: 'nginx' });
    const wrapper = mountWidget({ recentUpdates: [row] });

    await wrapper.find('[data-test="dashboard-update-row"]').trigger('click');

    const emitted = wrapper.emitted('openContainer');
    expect(emitted).toHaveLength(1);
    expect(emitted?.[0]?.[0]).toEqual(row);

    await wrapper.get('[data-test="dashboard-update-name"]').trigger('click');
    expect(wrapper.emitted('openContainer')).toEqual([[row], [row]]);
  });

  it('offers a menu for a release link and omits it when resources are absent', async () => {
    const withLink = mountWidget({
      recentUpdates: [makeRecentUpdate({ releaseLink: 'https://example.com/releases' })],
    });
    await withLink.get('[data-test="dashboard-row-menu"]').trigger('click');
    expect(withLink.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);

    const withoutLink = mountWidget({
      recentUpdates: [makeRecentUpdate()],
    });
    expect(withoutLink.find('[data-test="container-link-actions-stub"]').exists()).toBe(false);
  });

  it('renders a resource-link cluster when a row has structured releaseNotes', async () => {
    const notes = {
      title: 'v2.0.0',
      body: 'changes',
      url: 'https://example.com/v2',
      publishedAt: '2026-01-01T00:00:00.000Z',
      provider: 'github',
    };
    const wrapper = mountWidget({
      recentUpdates: [makeRecentUpdate({ releaseNotes: notes })],
    });
    await wrapper.get('[data-test="dashboard-row-menu"]').trigger('click');
    expect(wrapper.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);
  });

  it('renders a resource-link cluster when a row has a sourceRepo and omits it when resources are absent', async () => {
    const withRepo = mountWidget({
      recentUpdates: [makeRecentUpdate({ sourceRepo: 'github.com/example/app' })],
    });
    await withRepo.get('[data-test="dashboard-row-menu"]').trigger('click');
    expect(withRepo.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);

    const withoutRepo = mountWidget({
      recentUpdates: [makeRecentUpdate()],
    });
    expect(withoutRepo.find('[data-test="container-link-actions-stub"]').exists()).toBe(false);
  });

  it('renders a resource-link cluster when a row has only currentReleaseNotes', async () => {
    const currentNotes = {
      title: 'v1.0.0',
      body: 'Current release notes',
      url: 'https://example.com/v1',
      publishedAt: '2025-12-01T00:00:00Z',
      provider: 'github',
    };
    const wrapper = mountWidget({
      recentUpdates: [makeRecentUpdate({ currentReleaseNotes: currentNotes })],
    });
    await wrapper.get('[data-test="dashboard-row-menu"]').trigger('click');
    expect(wrapper.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);
  });

  it('shows resource actions only when registry metadata resolves to a registry link', async () => {
    const wrapper = mountWidget({ recentUpdates: [makeRecentUpdate({ registry: 'custom' })] });
    expect(wrapper.find('[data-test="dashboard-row-menu"]').exists()).toBe(false);

    await wrapper.setProps({
      recentUpdates: [
        makeRecentUpdate({
          registry: 'custom',
          registryName: 'custom',
          registryUrl: 'https://registry.example/v2',
        }),
      ],
    });
    await wrapper.get('[data-test="dashboard-row-menu"]').trigger('click');
    expect(wrapper.find('[data-test="dashboard-resource-actions"]').exists()).toBe(true);

    await wrapper.setProps({ recentUpdates: [makeRecentUpdate({ registry: 'ghcr' })] });
    expect(wrapper.find('[data-test="dashboard-row-menu"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-test="container-link-actions-stub"]').attributes('data-registry'),
    ).toBe('ghcr');
  });

  it('forwards resource metadata to one 44px cluster in the actions cell', async () => {
    const wrapper = mountWidget({
      recentUpdates: [
        makeRecentUpdate({
          sourceRepo: 'github.com/example/app',
          releaseLink: 'https://github.com/example/app/releases',
          registry: 'ghcr',
          registryName: 'GitHub Container Registry',
          registryUrl: 'https://ghcr.io/v2',
        }),
      ],
    });

    const menu = wrapper.get('[data-test="dashboard-row-menu"]');
    expect(menu.attributes('aria-expanded')).toBe('false');
    expect(menu.classes()).toContain('min-h-11');
    expect(wrapper.find('[data-test="dashboard-resource-actions"]').exists()).toBe(false);
    await menu.trigger('click');
    expect(menu.attributes('aria-expanded')).toBe('true');
    const cluster = wrapper.get('[data-test="container-link-actions-stub"]');
    expect(wrapper.findAll('[data-test="container-link-actions-stub"]')).toHaveLength(1);
    expect(cluster.attributes('data-source-repo')).toBe('github.com/example/app');
    expect(cluster.attributes('data-container-id')).toBe('c1');
    expect(cluster.attributes('data-from-tag')).toBe('1.0.0');
    expect(cluster.attributes('data-to-tag')).toBe('2.0.0');
    expect(cluster.attributes('data-registry')).toBe('ghcr');
    expect(cluster.attributes('data-registry-name')).toBe('GitHub Container Registry');
    expect(cluster.attributes('data-registry-url')).toBe('https://ghcr.io/v2');
    expect(cluster.attributes('data-icon-size')).toBe('sm');
    await cluster.get('[data-link-action="registry"]').trigger('click');
    expect(wrapper.emitted('openContainer')).toBeUndefined();
    await menu.trigger('click');
    expect(menu.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-test="dashboard-resource-actions"]').exists()).toBe(false);
  });

  it('renders persisted backend queue rows with phase-only labels', () => {
    const wrapper = mountWidget({
      pendingUpdatesCount: 2,
      recentUpdates: [
        makeRecentUpdate({
          status: 'queued' as RecentUpdateRow['status'],
          batchId: 'batch-1',
          queuePosition: 1,
          queueTotal: 2,
        }),
        makeRecentUpdate({
          id: 'c2',
          name: 'redis',
          image: 'redis:7.0.0',
          status: 'updating' as RecentUpdateRow['status'],
          batchId: 'batch-1',
          queuePosition: 2,
          queueTotal: 2,
        }),
      ],
    });

    expect(wrapper.text()).toContain('Queued');
    expect(wrapper.text()).toContain('Updating');
    expect(wrapper.text()).not.toContain('1 of 2');
    expect(wrapper.text()).not.toContain('2 of 2');
    expect(
      wrapper.find('[data-test="dashboard-update-all-btn"]').attributes('disabled'),
    ).toBeDefined();
  });

  it.each([
    ['major', 'Major'],
    ['minor', 'Minor'],
    ['patch', 'Patch'],
    ['digest', 'Image update'],
  ] as const)('spells out the %s update kind', (kind, label) => {
    const wrapper = mountWidget({ recentUpdates: [makeRecentUpdate({ updateKind: kind })] });
    expect(wrapper.get('[data-test="dashboard-update-kind"]').text()).toBe(label);
  });
});
