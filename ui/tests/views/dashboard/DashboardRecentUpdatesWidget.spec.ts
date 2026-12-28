import type { VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import DashboardRecentUpdatesWidget from '@/views/dashboard/components/DashboardRecentUpdatesWidget.vue';
import type {
  DashboardUpdateSequenceEntry,
  RecentUpdateRow,
} from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

const { mockIsMobile } = vi.hoisted(() => ({
  mockIsMobile: { value: false },
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: mockIsMobile }),
}));

let resizeObserverCallback: ResizeObserverCallback | undefined;
const originalResizeObserver = globalThis.ResizeObserver;
const mountedWrappers: VueWrapper[] = [];

class ResizeObserverTestMock {
  constructor(callback: ResizeObserverCallback) {
    resizeObserverCallback = callback;
  }

  observe() {
    // No-op for tests.
  }

  unobserve() {
    // No-op for tests.
  }

  disconnect() {
    // No-op for tests.
  }
}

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

function triggerResize(height: number) {
  if (!resizeObserverCallback) {
    throw new Error('ResizeObserver callback was not registered');
  }

  resizeObserverCallback(
    [
      {
        contentRect: {
          x: 0,
          y: 0,
          width: 320,
          height,
          top: 0,
          right: 320,
          bottom: height,
          left: 0,
          toJSON: () => ({}),
        },
      } as ResizeObserverEntry,
    ],
    {} as ResizeObserver,
  );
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
      getUpdateKindColor: vi.fn(() => 'var(--dd-warning)'),
      getUpdateKindIcon: vi.fn(() => 'updates'),
      getUpdateKindMutedColor: vi.fn(() => 'var(--dd-warning-muted)'),
      pendingUpdatesCount: 1,
      recentUpdates: [makeRecentUpdate()],
      updatesAllowed: true,
      ...overrides,
    },
    global: {
      stubs: {
        DataTable: defineComponent({
          emits: ['row-click'],
          props: ['rows', 'rowClass'],
          template: `
            <div data-test="data-table-stub">
              <div
                v-for="row in rows"
                :key="row.id"
                class="dashboard-row-stub"
                :class="typeof rowClass === 'function' ? rowClass(row) : ''"
                @click="$emit('row-click', row)">
                <div data-slot="icon"><slot name="cell-icon" :row="row" /></div>
                <div data-slot="container"><slot name="cell-container" :row="row" /></div>
                <div data-slot="version"><slot name="cell-version" :row="row" /></div>
                <div data-slot="type"><slot name="cell-type" :row="row" /></div>
                <div data-slot="actions"><slot name="cell-actions" :row="row" /></div>
              </div>
            </div>
          `,
        }),
        ReleaseNotesLink: defineComponent({
          props: ['releaseNotes', 'currentReleaseNotes', 'releaseLink', 'iconOnly'],
          template: '<span data-test="release-notes-link-stub" />',
        }),
        ProjectLink: defineComponent({
          props: ['sourceRepo', 'iconOnly'],
          template: '<span data-test="project-link-stub" />',
        }),
        ContainerLinkActions: containerLinkActionsStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('DashboardRecentUpdatesWidget', () => {
  beforeEach(() => {
    resizeObserverCallback = undefined;
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: ResizeObserverTestMock,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: originalResizeObserver,
      configurable: true,
      writable: true,
    });
    mockIsMobile.value = false;
  });

  it('keeps the version change with the app when the widget is narrow on desktop', async () => {
    const wrapper = mountWidget();
    triggerResize(400);
    await nextTick();
    const version = wrapper.get('[data-test="inline-version"]');
    expect(version.text()).toContain('1.0.0');
    expect(version.text()).toContain('2.0.0');
    expect((wrapper.vm as any).tableColumns.map((column: { key: string }) => column.key)).toEqual([
      'container',
      'type',
      'actions',
    ]);
  });

  it('uses the i18n type/actions labels for mobile columns instead of empty strings', () => {
    mockIsMobile.value = true;
    const wrapper = mountWidget();
    const vm = wrapper.vm as any;
    const typeCol = vm.tableColumns.find((c: any) => c.key === 'type');
    const actionsCol = vm.tableColumns.find((c: any) => c.key === 'actions');
    expect(typeCol.label).toBe('Type');
    expect(actionsCol.label).toBe('Actions');
  });

  it("resolves the icon column's content box wide enough for its 28px icon (not just overflow-hidden)", () => {
    // DataTable hardcodes `pl-5` (20px) left padding on icon cells and clips overflow via
    // `overflow-hidden` (see DataTable.vue) — that only stops clipped content from spilling into
    // the neighboring column, it says nothing about whether the icon itself still fits. This
    // asserts the actual geometry: the icon column's fixed width minus that 20px padding must be
    // >= the 28px ContainerIcon this widget renders in its `cell-icon` slot. Mirrors the
    // Containers icon-column regression test in DataTable.spec.ts, adapted to this widget's own
    // column definition.
    const wrapper = mountWidget();
    const vm = wrapper.vm as any;
    const iconCol = vm.tableColumns.find((c: any) => c.key === 'icon');
    expect(iconCol).toBeDefined();

    const ICON_CELL_LEFT_PADDING_PX = 20; // pl-5, hardcoded by DataTable for icon columns
    const WIDGET_ICON_SIZE_PX = 28; // <ContainerIcon :icon="row.icon" :size="28" /> in cell-icon slot
    expect(iconCol.size - ICON_CELL_LEFT_PADDING_PX).toBeGreaterThanOrEqual(WIDGET_ICON_SIZE_PX);
    expect(iconCol.minSize - ICON_CELL_LEFT_PADDING_PX).toBeGreaterThanOrEqual(WIDGET_ICON_SIZE_PX);
    expect(iconCol.maxSize - ICON_CELL_LEFT_PADDING_PX).toBeGreaterThanOrEqual(WIDGET_ICON_SIZE_PX);
  });

  it('shows the compact edit-mode layout when resized below 200px', async () => {
    const wrapper = mountWidget({
      editMode: true,
      pendingUpdatesCount: 2,
    });

    triggerResize(180);
    await nextTick();

    expect(wrapper.find('h2').exists()).toBe(false);
    expect(wrapper.find('[data-test="dashboard-update-all-btn"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('2 updates available');
    expect(wrapper.find('.drag-handle').exists()).toBe(true);
    expect(wrapper.find('.app-icon-stub[data-icon="ph:dots-six"]').exists()).toBe(true);
  });

  it('shows an updating state via dashboardUpdatingById before dashboardUpdateInProgress is set', () => {
    // Asserts that the optimistic pre-API map drives the Updating badge
    // independently of dashboardUpdateInProgress (which is set after the modal).
    const wrapper = mountWidget({
      dashboardUpdatingById: new Map<string, true>([['c1', true]]),
    });

    const row = wrapper.find('.dashboard-row-stub');
    expect(row.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
  });

  it('shows an updating state while a dashboard row is being updated', () => {
    const wrapper = mountWidget({
      dashboardUpdateInProgress: 'c1',
    });

    const row = wrapper.find('.dashboard-row-stub');
    expect(row.classes()).toContain('dd-row-updating');
    expect(wrapper.text()).toContain('Updating');
  });

  it('keeps ghost dashboard rows visibly updating when provided as updating rows', () => {
    const wrapper = mountWidget({
      recentUpdates: [makeRecentUpdate({ status: 'updating' as RecentUpdateRow['status'] })],
    });

    const row = wrapper.find('.dashboard-row-stub');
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

    const rows = wrapper.findAll('.dashboard-row-stub');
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

    const rows = wrapper.findAll('.dashboard-row-stub');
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

  it('emits openContainer with the row payload when a data table row is clicked', async () => {
    const row = makeRecentUpdate({ id: 'c1', name: 'nginx' });
    const wrapper = mountWidget({ recentUpdates: [row] });

    await wrapper.find('.dashboard-row-stub').trigger('click');

    const emitted = wrapper.emitted('openContainer');
    expect(emitted).toHaveLength(1);
    expect(emitted?.[0]?.[0]).toEqual(row);
  });

  it('renders a resource-link cluster when a row has a releaseLink and omits it when it does not', () => {
    const withLink = mountWidget({
      recentUpdates: [makeRecentUpdate({ releaseLink: 'https://example.com/releases' })],
    });
    expect(withLink.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);

    const withoutLink = mountWidget({
      recentUpdates: [makeRecentUpdate()],
    });
    expect(withoutLink.find('[data-test="container-link-actions-stub"]').exists()).toBe(false);
  });

  it('renders a resource-link cluster when a row has structured releaseNotes', () => {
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
    expect(wrapper.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);
  });

  it('renders a resource-link cluster when a row has a sourceRepo and omits it when resources are absent', () => {
    const withRepo = mountWidget({
      recentUpdates: [makeRecentUpdate({ sourceRepo: 'github.com/example/app' })],
    });
    expect(withRepo.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);

    const withoutRepo = mountWidget({
      recentUpdates: [makeRecentUpdate()],
    });
    expect(withoutRepo.find('[data-test="container-link-actions-stub"]').exists()).toBe(false);
  });

  it('renders a resource-link cluster when a row has only currentReleaseNotes', () => {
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
    expect(wrapper.find('[data-test="container-link-actions-stub"]').exists()).toBe(true);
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
    expect(
      wrapper.find('[data-slot="actions"] [data-test="container-link-actions-stub"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-slot="container"] [data-test="container-link-actions-stub"]').exists(),
    ).toBe(false);

    const actionLayout = wrapper.get('[data-slot="actions"] > div');
    expect(actionLayout.classes()).toContain('flex-wrap');

    await cluster.get('[data-link-action="registry"]').trigger('click');
    expect(wrapper.emitted('openContainer')).toBeUndefined();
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
  ] as const)('spells out the %s update type when the widget is narrow', async (kind, label) => {
    const wrapper = mountWidget({ recentUpdates: [makeRecentUpdate({ updateKind: kind })] });
    triggerResize(400);
    await nextTick();
    const type = wrapper.get('[data-slot="type"]');
    expect(type.findAll('[data-test="status-indicator"]')).toHaveLength(1);
    expect(type.text()).toBe(label);
  });

  it('gives the narrow type column room for a word', async () => {
    const wrapper = mountWidget();
    triggerResize(400);
    await nextTick();
    const column = (wrapper.vm as any).tableColumns.find((c: any) => c.key === 'type');
    expect(column.size).toBeGreaterThanOrEqual(130);
  });

  it('wraps the update type label when the widget is narrow', async () => {
    const wrapper = mountWidget();
    triggerResize(400);
    await nextTick();
    const indicator = wrapper
      .get('[data-slot="type"]')
      .findComponent({ name: 'AppStatusIndicator' });
    expect(indicator.props('wrap')).toBe(true);
  });

  it('does not wrap the update type label when the widget is wide', () => {
    const wrapper = mountWidget();
    const indicator = wrapper
      .get('[data-slot="type"]')
      .findComponent({ name: 'AppStatusIndicator' });
    expect(indicator.props('wrap')).toBe(false);
  });
});
