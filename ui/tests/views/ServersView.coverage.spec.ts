import { flushPromises } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { resetPreferences } from '@/preferences/store';
import { getAgents } from '@/services/agent';
import { getServer } from '@/services/server';
import { getAllWatchers } from '@/services/watcher';
import ServersView from '@/views/ServersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: ref(false),
  }),
}));

vi.mock('@/services/server', () => ({
  getServer: vi.fn(),
}));

vi.mock('@/services/agent', () => ({
  getAgents: vi.fn(),
}));

vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
}));

const mockGetServer = getServer as ReturnType<typeof vi.fn>;
const mockGetAgents = getAgents as ReturnType<typeof vi.fn>;
const mockGetAllWatchers = getAllWatchers as ReturnType<typeof vi.fn>;

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'filteredCount', 'totalCount', 'activeFilterCount'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="data-filter-bar" :data-mode="modelValue" :data-show-filters="String(showFilters)">
      <button class="set-cards" @click="$emit('update:modelValue', 'cards')">cards</button>
      <button class="toggle-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="filters" />
      <slot name="extra-buttons" />
    </div>
  `,
});

const tableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey'],
  emits: ['row-click'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <div v-for="row in rows" :key="row.id" class="data-table-row" :data-row-id="row.id">
        <button class="row-click" @click="$emit('row-click', row)">Open</button>
        <slot name="cell-lastSeen" :row="row" />
      </div>
    </div>
  `,
});

const detailPanelStub = defineComponent({
  props: ['open'],
  emits: ['update:open'],
  template: `
    <div class="detail-panel" :data-open="String(open)">
      <button class="open-detail" @click="$emit('update:open', true)">Open</button>
      <button class="close-detail" @click="$emit('update:open', false)">Close</button>
      <div class="detail-header"><slot name="header" /></div>
      <div class="detail-content"><slot /></div>
    </div>
  `,
});

async function mountView() {
  const wrapper = mountWithPlugins(ServersView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: filterBarStub,
        DataTable: tableStub,
        DetailPanel: detailPanelStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe('ServersView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockGetServer.mockResolvedValue({ name: 'drydock', version: '1.0.0' });
    mockGetAgents.mockResolvedValue([]);
    mockGetAllWatchers.mockResolvedValue([]);
  });

  it('falls back to zero counts and unknown host for malformed watcher payloads', async () => {
    mockGetAllWatchers.mockResolvedValue([
      {
        configuration: 'not-an-object',
        metadata: { containers: { total: 'x', running: 'y', stopped: 'z' }, images: 'n' },
      },
      { name: 'nocontainers', metadata: { containers: null } },
    ]);
    const wrapper = await mountView();

    const rows = wrapper.findAll('.data-table-row');
    expect(rows.map((r) => r.attributes('data-row-id'))).toEqual(['unknown', 'nocontainers']);

    await rows[0].find('.row-click').trigger('click');
    const content = wrapper.find('.detail-content').text().replace(/\s+/g, ' ');
    expect(wrapper.find('.detail-header').text()).toContain('Unknown');
    expect(content).toContain('0 running');
  });

  it('shows disconnected styling in the detail header and panel for an offline agent', async () => {
    mockGetAgents.mockResolvedValue([
      {
        name: 'edge-off',
        connected: false,
        host: '10.0.0.9',
        containers: { total: 2, running: 0, stopped: 2 },
        images: 4,
      },
    ]);
    const wrapper = await mountView();

    await wrapper.find('.row-click').trigger('click');

    expect(wrapper.find('.detail-header').text()).toContain('Disconnected');
    expect(wrapper.find('.detail-content .dd-text-danger').exists()).toBe(true);
  });

  it('keeps the selected server when the panel emits open=true', async () => {
    mockGetAgents.mockResolvedValue([
      { name: 'edge-1', connected: true, host: '10.0.0.1', containers: {}, images: 1 },
    ]);
    const wrapper = await mountView();

    await wrapper.find('.row-click').trigger('click');
    await wrapper.find('.open-detail').trigger('click');

    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
    expect(wrapper.find('.detail-header').text()).toContain('edge-1');

    await wrapper.find('.close-detail').trigger('click');
    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
  });

  it('propagates view mode and filter visibility changes from the filter bar', async () => {
    const wrapper = await mountView();

    await wrapper.find('.set-cards').trigger('click');
    await wrapper.find('.toggle-filters').trigger('click');

    expect(wrapper.find('.data-filter-bar').attributes('data-mode')).toBe('cards');
    expect(wrapper.find('.data-filter-bar').attributes('data-show-filters')).toBe('true');
  });

  it.each(['inline', 'empty state'])(
    'restores local server counts after %s clear',
    async (action) => {
      mockGetAllWatchers.mockResolvedValue([
        { id: 'local', name: 'docker', configuration: { host: 'Node-A.example', port: 2375 } },
      ]);
      mockGetAgents.mockResolvedValue([
        { name: 'Edge-1', connected: true, host: 'Node-B.example', port: 2376 },
        { name: 'Edge-2', connected: false, host: '10.0.0.2', port: 2376 },
      ]);
      const wrapper = await mountView();
      const input = wrapper.get<HTMLInputElement>('input[type="text"]');
      const bar = wrapper.getComponent(filterBarStub);
      const expectResults = (ids: string[], active: number) => {
        expect(bar.props()).toMatchObject({
          filteredCount: ids.length,
          totalCount: 3,
          activeFilterCount: active,
        });
        expect(
          wrapper.findAll('.data-table-row').map((row) => row.attributes('data-row-id')),
        ).toEqual(ids);
      };

      expectResults(['local', 'Edge-1', 'Edge-2'], 0);
      if (action === 'inline') {
        await input.setValue('EDGE');
        expectResults(['Edge-1', 'Edge-2'], 1);
        await input.setValue('node-b.example:2376');
        expectResults(['Edge-1'], 1);
        const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear');
        expect(clear).toBeDefined();
        await clear?.trigger('click');
      } else {
        await input.setValue('NODE-A.EXAMPLE');
        expectResults(['local'], 1);
        await input.setValue('zzz-no-match');
        expectResults([], 1);
        await wrapper.get('.clear-empty').trigger('click');
      }

      await flushPromises();
      expect(input.element.value).toBe('');
      expectResults(['local', 'Edge-1', 'Edge-2'], 0);
      expect(mockGetServer).toHaveBeenCalledTimes(1);
      expect(mockGetAgents).toHaveBeenCalledTimes(1);
      expect(mockGetAllWatchers).toHaveBeenCalledTimes(1);
    },
  );
});
