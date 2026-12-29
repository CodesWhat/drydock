import type { VueWrapper } from '@vue/test-utils';
import DashboardRecentUpdatesWidget from '@/views/dashboard/components/DashboardRecentUpdatesWidget.vue';
import type { RecentUpdateRow } from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

const mounted: VueWrapper[] = [];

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
      recentUpdates: [row()],
      updatesAllowed: true,
      ...overrides,
    },
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('DashboardRecentUpdatesWidget coverage', () => {
  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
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
    expect(wrapper.findAll('[data-test="dashboard-update-row"]')).toHaveLength(4);
    expect(wrapper.text()).toContain('unknown');
  });

  it('keys rows by name when the id is empty and renders nothing for a row with neither', () => {
    const wrapper = mountWidget({
      recentUpdates: [row({ id: '', name: 'by-name' }), row({ id: '', name: '' })],
      dashboardUpdateSequence: new Map([['by-name', { position: 1 } as any]]),
    });
    const rows = wrapper.findAll('[data-test="dashboard-update-row"]');
    expect(rows[0].classes()).toContain('dd-row-updating');
    expect(rows).toHaveLength(1);
  });

  it('emits confirmUpdateAll and viewAll from the header and shows the spinner while updating all', async () => {
    const wrapper = mountWidget();
    await wrapper.get('[data-test="dashboard-update-all-btn"]').trigger('click');
    expect(wrapper.emitted('confirmUpdateAll')).toHaveLength(1);
    await wrapper.get('[data-test="widget-view-all"]').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);

    const busy = mountWidget({ dashboardUpdateAllInProgress: true });
    const busyButton = busy.get('[data-test="dashboard-update-all-btn"]');
    expect(busyButton.attributes('disabled')).toBeDefined();
    expect(busyButton.find('.app-icon-stub[data-icon="spinner"]').exists()).toBe(true);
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
    const rows = wrapper.findAll('[data-test="dashboard-update-row"]');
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

  it('keeps every row available at any width with one action state per row', () => {
    const wrapper = mountWidget({
      recentUpdates: [
        row(),
        row({ id: 'u', status: 'updating' }),
        row({ id: 'q', status: 'queued' }),
      ],
    });
    const actions = wrapper.findAll('[data-test="dashboard-lifecycle-actions"]');
    expect(actions.map((action) => action.text())).toEqual(['Update', 'Updating', 'Queued']);
    expect(actions[1].find('[data-icon="spinner"]').exists()).toBe(true);
    expect(actions[2].find('[data-icon="clock"]').exists()).toBe(true);
  });
});
