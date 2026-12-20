import type { VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import DashboardRecentUpdatesWidget from '@/views/dashboard/components/DashboardRecentUpdatesWidget.vue';
import type { RecentUpdateRow } from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

// A real ref: the template auto-unwraps it, so a plain object would always read as truthy.
const { mockIsMobile } = await vi.hoisted(async () => {
  const { ref } = await import('vue');
  return { mockIsMobile: ref(false) };
});

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: mockIsMobile }),
}));

let observerCallback: ResizeObserverCallback | undefined;
const originalResizeObserver = globalThis.ResizeObserver;
const mounted: VueWrapper[] = [];

class CapturingResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    observerCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function row(overrides: Partial<RecentUpdateRow> = {}): RecentUpdateRow {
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
  } as RecentUpdateRow;
}

const dataTableStub = defineComponent({
  emits: ['row-click'],
  props: ['rows', 'rowClass'],
  template: `
    <div data-test="data-table-stub">
      <div
        v-for="(r, i) in rows"
        :key="i"
        class="dashboard-row-stub"
        :class="typeof rowClass === 'function' ? rowClass(r) : ''"
        @click="$emit('row-click', r)">
        <div data-slot="icon"><slot name="cell-icon" :row="r" /></div>
        <div data-slot="container"><slot name="cell-container" :row="r" /></div>
        <div data-slot="version"><slot name="cell-version" :row="r" /></div>
        <div data-slot="type"><slot name="cell-type" :row="r" /></div>
        <div data-slot="actions"><slot name="cell-actions" :row="r" /></div>
      </div>
      <slot v-if="!rows.length" name="empty" />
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
      recentUpdates: [row()],
      updatesAllowed: true,
      ...overrides,
    },
    global: { stubs: { DataTable: dataTableStub } },
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('DashboardRecentUpdatesWidget coverage', () => {
  beforeEach(() => {
    observerCallback = undefined;
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    mockIsMobile.value = false;
  });

  afterAll(() => {
    vi.stubGlobal('ResizeObserver', originalResizeObserver);
  });

  it('renders every update kind including an unknown one', () => {
    const wrapper = mountWidget({
      recentUpdates: [
        row({ id: 'a', updateKind: 'minor' }),
        row({ id: 'b', updateKind: 'patch' }),
        row({ id: 'c', updateKind: 'digest' }),
        row({ id: 'd', updateKind: null }),
      ],
    });
    expect(wrapper.findAll('.dashboard-row-stub')).toHaveLength(4);
    expect(wrapper.text()).toContain('unknown');
  });

  it('keys rows by name when the id is empty and renders nothing for a row with neither', () => {
    const wrapper = mountWidget({
      recentUpdates: [row({ id: '', name: 'by-name' }), row({ id: '', name: '' })],
      dashboardUpdateSequence: new Map([['by-name', { position: 1 } as any]]),
    });
    const rows = wrapper.findAll('.dashboard-row-stub');
    expect(rows[0].classes()).toContain('dd-row-updating');
    expect(rows[1].classes()).not.toContain('dd-row-updating');
  });

  it('emits confirmUpdateAll and viewAll from the header and shows the spinner while updating all', async () => {
    const wrapper = mountWidget();
    await wrapper.get('[data-test="dashboard-update-all-btn"]').trigger('click');
    expect(wrapper.emitted('confirmUpdateAll')).toHaveLength(1);
    await wrapper.findAll('button')[1].trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);

    const busy = mountWidget({ dashboardUpdateAllInProgress: true });
    const busyButton = busy.get('[data-test="dashboard-update-all-btn"]');
    expect(busyButton.attributes('disabled')).toBeDefined();
    expect(busyButton.find('.app-icon-stub[data-icon="spinner"]').exists()).toBe(true);
    expect(busyButton.classes()).toContain('cursor-not-allowed');
  });

  it('hides the update-all button when updates are not allowed or nothing is pending', () => {
    expect(
      mountWidget({ updatesAllowed: false })
        .find('[data-test="dashboard-update-all-btn"]')
        .exists(),
    ).toBe(false);
    expect(
      mountWidget({ pendingUpdatesCount: 0 })
        .find('[data-test="dashboard-update-all-btn"]')
        .exists(),
    ).toBe(false);
  });

  it('shows the update error banner and the empty state', () => {
    const wrapper = mountWidget({ dashboardUpdateError: 'boom', recentUpdates: [] });
    expect(wrapper.get('[data-test="dashboard-update-error"]').text()).toBe('boom');
    expect(wrapper.text()).toContain('No');
  });

  it('shows registry errors, the security lock and the update button states', async () => {
    const wrapper = mountWidget({
      recentUpdates: [
        row({ id: 'e', registryError: 'registry down' }),
        row({ id: 'b', blocked: true }),
        row({ id: 'm', status: 'maturity-blocked' }),
        row({ id: 'p', status: 'pending' }),
        row({ id: 'done', status: 'updated' }),
      ],
    });
    expect(wrapper.text()).toContain('registry down');
    const rows = wrapper.findAll('.dashboard-row-stub');
    expect(rows[1].find('.app-icon-stub[data-icon="lock"]').exists()).toBe(true);
    expect(rows[1].find('[data-test="dashboard-update-btn"]').exists()).toBe(false);
    const maturity = rows[2].get('[data-test="dashboard-update-btn"]');
    expect(maturity.attributes('disabled')).toBeUndefined();
    expect(
      rows[3].get('[data-test="dashboard-update-btn"]').attributes('disabled'),
    ).toBeUndefined();
    expect(rows[4].find('[data-test="dashboard-update-btn"]').exists()).toBe(false);
    await maturity.trigger('click');
    expect(wrapper.emitted('confirmUpdate')).toHaveLength(1);
    expect(wrapper.emitted('openContainer')).toBeUndefined();
    await rows[0].trigger('click');
    expect(wrapper.emitted('openContainer')).toHaveLength(1);
  });

  it('hides the update button on pending rows when updates are not allowed', () => {
    const wrapper = mountWidget({ updatesAllowed: false });
    expect(wrapper.find('[data-test="dashboard-update-btn"]').exists()).toBe(false);
  });

  it('renders the compact summary for one, many and zero pending updates', async () => {
    const single = mountWidget({ editMode: true, pendingUpdatesCount: 1 });
    observerCallback?.([{ contentRect: { height: 100 } } as ResizeObserverEntry], {} as any);
    await nextTick();
    expect(single.text()).toContain('1 update available');
    expect(single.find('.drag-handle').exists()).toBe(true);
    await single.get('.cursor-pointer').trigger('click');
    expect(single.emitted('viewAll')).toHaveLength(1);

    const none = mountWidget({ pendingUpdatesCount: 0 });
    observerCallback?.([{ contentRect: { height: 100 } } as ResizeObserverEntry], {} as any);
    await nextTick();
    expect(none.find('.drag-handle').exists()).toBe(false);
    expect(none.text()).toContain('0 updates available');
  });

  it('renders the mobile container cell with spinner, clock and icon variants', () => {
    mockIsMobile.value = true;
    const wrapper = mountWidget({
      recentUpdates: [
        row({ id: 'u', status: 'updating' }),
        row({ id: 'q', status: 'queued' }),
        row({ id: 'n', status: 'pending' }),
      ],
    });
    const cells = wrapper.findAll('[data-slot="container"]');
    expect(cells[0].find('.app-icon-stub[data-icon="spinner"]').exists()).toBe(true);
    expect(cells[1].find('.app-icon-stub[data-icon="clock"]').exists()).toBe(true);
    expect(cells[2].findAll('.app-icon-stub').map((icon) => icon.attributes('data-icon'))).toEqual([
      'arrow-right',
    ]);
    expect(wrapper.find('.mobile-updates-table').exists()).toBe(true);
  });
});
