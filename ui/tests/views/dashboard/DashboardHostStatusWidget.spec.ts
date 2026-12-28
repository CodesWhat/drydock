import type { VueWrapper } from '@vue/test-utils';
import DashboardHostStatusWidget from '@/views/dashboard/components/DashboardHostStatusWidget.vue';
import type { DashboardServerRow } from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

const mountedWrappers: VueWrapper[] = [];

function makeServer(overrides: Partial<DashboardServerRow> = {}): DashboardServerRow {
  return {
    name: 'Local',
    host: 'unix:///var/run/docker.sock',
    status: 'connected',
    statusLabel: 'connected',
    containers: { running: 14, total: 15 },
    ...overrides,
  };
}

function mountWidget(
  overrides: Partial<InstanceType<typeof DashboardHostStatusWidget>['$props']> = {},
) {
  const wrapper = mountWithPlugins(DashboardHostStatusWidget, {
    props: {
      editMode: false,
      servers: [
        makeServer(),
        makeServer({
          name: 'nas-agent',
          host: '192.168.1.50:3001',
          containers: { running: 0, total: 0 },
        }),
      ],
      ...overrides,
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

function makeServers(count: number): DashboardServerRow[] {
  return Array.from({ length: count }, (_, index) =>
    makeServer({
      name: index === 0 ? 'Local' : `host-${index + 1}`,
      host: index === 0 ? 'unix:///var/run/docker.sock' : `192.168.1.${50 + index}:3001`,
      containers: { running: index + 1, total: index + 1 },
    }),
  );
}

describe('DashboardHostStatusWidget', () => {
  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) wrapper.unmount();
  });

  it('shows every host as a scrollable row with its counts and status', () => {
    const wrapper = mountWidget({ servers: makeServers(8) });
    expect(wrapper.get('.dd-scroll-stable').classes()).not.toContain('snap-y');
    const rows = wrapper.findAll('[data-host-row]');
    expect(rows).toHaveLength(8);
    expect(rows[0].text()).toContain('1 of 1 running');
    expect(rows[7].text()).toContain('8 of 8 running');
    expect(rows[0].classes()).toContain('min-h-11');
    expect(rows[0].get('[data-test="host-address"]').text()).toBe('/var/run/docker.sock');
  });

  it('keeps the title and edit handle visible', () => {
    const wrapper = mountWidget({ editMode: true });
    const header = wrapper.get('[data-test="widget-header"]');
    expect(header.text()).toContain('Hosts');
    expect(header.find('.drag-handle').exists()).toBe(true);
  });

  it('names a disconnected host without an address and opens Servers from the row and header', async () => {
    const wrapper = mountWidget({
      servers: [makeServer({ status: 'disconnected', statusLabel: '', host: '' })],
    });
    const row = wrapper.get('[data-host-row]');
    expect(row.text()).toContain('Disconnected');
    expect(row.find('[data-test="host-address"]').exists()).toBe(false);
    await row.trigger('click');
    await wrapper.get('[aria-label="View all"]').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(2);
  });
});
