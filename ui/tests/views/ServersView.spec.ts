import { flushPromises } from '@vue/test-utils';
import { type ComponentOptions, defineComponent, nextTick, ref } from 'vue';
import { VIEW_TABLE_COLUMN_KEYS } from '@/preferences/schema';
import { preferences, resetPreferences } from '@/preferences/store';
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

const richDataTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey', 'hiddenColumnKeys'],
  emits: ['row-click'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0" :data-selected-key="selectedKey || ''">
      <div
        v-for="col in (columns || []).filter((c) => !(hiddenColumnKeys || []).includes(c.key))"
        :key="col.key"
        class="dt-header"
        :data-col-key="col.key">
        {{ col.label }}
      </div>
      <div v-for="row in rows" :key="row[rowKey || 'id']" class="data-table-row">
        <button v-if="row" class="row-click-first" @click="$emit('row-click', row)">Open</button>
        <slot name="cell-name" :row="row" />
        <slot name="cell-host" :row="row" />
        <slot name="cell-status" :row="row" />
        <slot name="cell-containers" :row="row" />
        <slot name="cell-lastSeen" :row="row" />
      </div>
    </div>
  `,
});

function tableRows(wrapper: any) {
  const table = wrapper.findComponent(richDataTableStub as ComponentOptions<any>);
  return (table.props('rows') ?? []) as Array<{
    id?: string;
    name: string;
    host: string;
    status?: 'connected' | 'disconnected';
    containers?: { total: number; running: number; stopped?: number };
  }>;
}

async function mountServersView() {
  const wrapper = mountWithPlugins(ServersView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataTable: richDataTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

const serverCardFilterBarStub = defineComponent({
  props: [
    'modelValue',
    'viewModes',
    'showFilters',
    'filteredCount',
    'totalCount',
    'activeFilterCount',
    'hideViewToggle',
  ],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div
      class="data-filter-bar server-card-filter"
      :data-mode="modelValue"
      :data-hide-view-toggle="String(hideViewToggle)">
      <button
        v-for="mode in (viewModes || [{ id: 'table' }, { id: 'cards' }])"
        :key="mode.id"
        :class="'mode-' + mode.id"
        :data-active="String(modelValue === mode.id)"
        @click="$emit('update:modelValue', mode.id)">
        {{ mode.id }}
      </button>
      <slot name="filters" />
      <slot name="extra-buttons" />
    </div>
  `,
});

const serverCardDataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'selectedKey',
    'sortKey',
    'sortAsc',
    'preferCards',
    'hiddenColumnKeys',
  ],
  emits: ['row-click', 'update:cardReflowForced'],
  template: `
    <div
      class="data-table server-card-table"
      :data-row-count="rows?.length ?? 0"
      :data-prefer-cards="String(preferCards)"
      :data-selected-key="selectedKey || ''">
      <button class="force-card-reflow" @click="$emit('update:cardReflowForced', true)">
        Force cards
      </button>
      <button class="clear-card-reflow" @click="$emit('update:cardReflowForced', false)">
        Clear cards
      </button>
      <article
        v-for="row in rows || []"
        :key="row[rowKey || 'id']"
        class="server-card"
        :data-card-id="row[rowKey || 'id']">
        <slot name="card" :row="row" />
      </article>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

async function mountServersCardView() {
  const wrapper = mountWithPlugins(ServersView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: serverCardFilterBarStub,
        DataTable: serverCardDataTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe('ServersView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockGetServer.mockResolvedValue({ name: 'drydock', version: '1.0.0' });
    mockGetAgents.mockResolvedValue([]);
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        configuration: {
          socket: '/var/run/docker.sock',
          host: '',
          port: 2375,
          protocol: 'http',
          cron: '0 * * * *',
        },
      },
    ]);
  });

  describe('host table polish', () => {
    it('aligns the Host header with its left-aligned cells', async () => {
      const wrapper = await mountServersView();
      const table = wrapper.findComponent(richDataTableStub as ComponentOptions<any>);
      const columns = table.props('columns') as Array<{ key: string; align?: string }>;
      expect(columns.find((c) => c.key === 'name')?.align).toBe('text-start');
    });

    it('renders container counts as running/total instead of repeating the total', async () => {
      mockGetAgents.mockResolvedValue([
        {
          name: 'Edge-1',
          connected: true,
          host: '10.0.0.21',
          containers: { total: 3, running: 2, stopped: 1, updatesAvailable: 0 },
          images: 1,
        },
      ]);
      const wrapper = await mountServersView();
      const text = wrapper.text().replace(/\s+/g, ' ');
      expect(text).toContain('2/3 running');
      expect(text).not.toMatch(/\b3 2 running/);
    });
  });

  describe('tableColumns (card-mode annotations)', () => {
    it('flags status with cardPriority so it wins the card subtitle over the mono host address', async () => {
      const wrapper = await mountServersView();
      const table = wrapper.findComponent(richDataTableStub as ComponentOptions<any>);
      const columns = table.props('columns') as Array<{ key: string; cardPriority?: number }>;
      const statusCol = columns.find((c) => c.key === 'status');
      expect(statusCol?.cardPriority).toBe(1);
    });
  });

  describe('column picker', () => {
    it('tableColumns keys match VIEW_TABLE_COLUMN_KEYS.servers (schema/view sync guard)', async () => {
      const wrapper = await mountServersView();
      const table = wrapper.findComponent(richDataTableStub as ComponentOptions<any>);
      const keys = new Set((table.props('columns') as Array<{ key: string }>).map((c) => c.key));
      expect(keys).toEqual(new Set(VIEW_TABLE_COLUMN_KEYS.servers));
    });

    it('marks the name column as required', async () => {
      const wrapper = await mountServersView();
      const table = wrapper.findComponent(richDataTableStub as ComponentOptions<any>);
      const nameCol = (table.props('columns') as Array<{ key: string; required?: boolean }>).find(
        (c) => c.key === 'name',
      );
      expect(nameCol?.required).toBe(true);
    });

    it('renders the column picker in the filter bar', async () => {
      const wrapper = await mountServersView();
      expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(true);
    });

    it('toggling a column via the picker removes its header from the table', async () => {
      const wrapper = await mountServersView();
      expect(wrapper.find('[data-col-key="host"]').exists()).toBe(true);

      await wrapper.find('[data-test="column-picker-toggle-host"]').trigger('click');
      await nextTick();

      expect(wrapper.find('[data-col-key="host"]').exists()).toBe(false);
    });

    it('toggling a column via the picker persists the key to preferences.views.servers.hiddenColumns', async () => {
      const wrapper = await mountServersView();

      await wrapper.find('[data-test="column-picker-toggle-host"]').trigger('click');
      await nextTick();

      expect(preferences.views.servers.hiddenColumns).toContain('host');
    });
  });

  it('loads Local and remote agent rows on successful fetch', async () => {
    mockGetAgents.mockResolvedValue([
      {
        name: 'Edge-1',
        connected: true,
        host: '10.0.0.21',
        port: 2376,
        containers: { total: 1, running: 0, stopped: 1, updatesAvailable: 0 },
        images: 1,
      },
      {
        name: 'Edge-2',
        connected: false,
        host: '10.0.0.22',
        containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
        images: 1,
      },
    ]);

    const wrapper = await mountServersView();

    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(mockGetAgents).toHaveBeenCalledTimes(1);
    expect(mockGetAllWatchers).toHaveBeenCalledTimes(1);

    const rows = tableRows(wrapper);
    expect(rows.map((row) => row.name)).toEqual(['Local', 'Edge-1', 'Edge-2']);
    expect(rows.map((row) => row.host)).toEqual([
      'unix:///var/run/docker.sock',
      '10.0.0.21:2376',
      '10.0.0.22',
    ]);
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('3');
  });

  it('gives the compact icon-only status indicator an accessible name (table mode)', async () => {
    const wrapper = await mountServersView();

    const compactStatus = wrapper.find('[role="img"]');
    expect(compactStatus.exists()).toBe(true);
    expect(compactStatus.attributes('aria-label')).toBe('Connected');
  });

  it('filters server rows when typing in the search input', async () => {
    mockGetAgents.mockResolvedValue([
      { name: 'Edge-1', connected: true, host: '10.0.0.21', port: 2376 },
      { name: 'Edge-2', connected: true, host: '10.0.0.22', port: 2376 },
    ]);

    const wrapper = await mountServersView();

    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('3');

    const input = wrapper.find('input[type="text"]');
    expect(input.exists()).toBe(true);

    await input.setValue('edge-2');
    await nextTick();

    const filteredRows = tableRows(wrapper);
    expect(filteredRows.map((row) => row.name)).toEqual(['Edge-2']);
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
  });

  it('shows an inline fallback error message when API calls fail without a message', async () => {
    mockGetServer.mockRejectedValue({});

    const wrapper = await mountServersView();

    expect(wrapper.text()).toContain('Failed to load server data');
  });

  it('loads servers even when webhook configuration is present on server payload', async () => {
    mockGetServer.mockResolvedValue({
      name: 'drydock',
      version: '1.0.0',
      configuration: {
        webhook: {
          enabled: true,
        },
      },
    });

    const wrapper = await mountServersView();
    expect(mockGetServer).toHaveBeenCalledTimes(1);
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
  });

  it('displays multiple local watchers configured via env vars', async () => {
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        configuration: {
          socket: '/var/run/docker.sock',
          host: '',
          port: 2375,
          protocol: 'http',
        },
        metadata: {
          containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
          images: 1,
        },
      },
      {
        id: 'docker.nas',
        type: 'docker',
        name: 'nas',
        configuration: {
          socket: '',
          host: '10.0.0.50',
          port: 2376,
          protocol: 'https',
        },
        metadata: {
          containers: { total: 2, running: 1, stopped: 1, updatesAvailable: 0 },
          images: 2,
        },
      },
    ]);

    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);

    expect(rows.map((row) => row.name)).toEqual(['Local', 'Nas']);
    expect(rows.map((row) => row.host)).toEqual([
      'unix:///var/run/docker.sock',
      'https://10.0.0.50:2376',
    ]);

    const nasRow = rows.find((r) => r.name === 'Nas') as any;
    expect(nasRow.containers).toEqual({ total: 2, running: 1, stopped: 1 });
  });

  it('derives host from host:port when no socket is configured', async () => {
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.remote',
        type: 'docker',
        name: 'remote',
        configuration: { socket: '', host: '10.0.0.99', port: 2375, protocol: '' },
      },
    ]);
    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    expect(rows[0].host).toBe('http://10.0.0.99:2375');
  });

  it('derives host as just hostname when no port is configured', async () => {
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.remote',
        type: 'docker',
        name: 'remote',
        configuration: { socket: '', host: '10.0.0.99' },
      },
    ]);
    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    expect(rows[0].host).toBe('10.0.0.99');
  });

  it('shows unknown host when watcher has no socket or host', async () => {
    mockGetAllWatchers.mockResolvedValue([
      { id: 'docker.empty', type: 'docker', name: 'empty', configuration: {} },
    ]);
    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    expect(rows[0].host).toBe('unknown');
    expect(rows[0].name).toBe('Empty');
  });

  it('handles watchers with missing configuration gracefully', async () => {
    mockGetAllWatchers.mockResolvedValue([{ id: 'docker.bare', type: 'docker', name: 'bare' }]);
    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    expect(rows[0].host).toBe('unknown');
    expect(rows[0].id).toBe('docker.bare');
  });

  it('handles null watchersData gracefully', async () => {
    mockGetAllWatchers.mockResolvedValue(null);
    const wrapper = await mountServersView();
    expect(wrapper.find('.data-table').exists()).toBe(false);
    expect(wrapper.find('.empty-state').exists()).toBe(true);
  });

  it('opens and closes the detail panel on row click', async () => {
    const wrapper = await mountServersView();

    await wrapper.find('.row-click-first').trigger('click');
    await nextTick();
    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
    expect(wrapper.find('.data-table').attributes('data-selected-key')).toBe('docker.local');

    await wrapper.find('.close-detail').trigger('click');
    await nextTick();
    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
    expect(wrapper.find('.data-table').attributes('data-selected-key')).toBe('');
  });

  describe('detail panel resync on refetch', () => {
    function detailContentText(wrapper: any) {
      return wrapper.find('.detail-content').text();
    }

    function refreshButton(wrapper: any) {
      return wrapper.findAll('button').find((b: any) => b.text().includes('Refresh'));
    }

    it('updates the open detail panel when a refetch changes the selected server data (regression guard)', async () => {
      mockGetAllWatchers
        .mockResolvedValueOnce([
          {
            id: 'docker.local',
            type: 'docker',
            name: 'local',
            configuration: {
              socket: '/var/run/docker.sock',
              host: '',
              port: 2375,
              protocol: 'http',
            },
            metadata: { containers: { total: 2, running: 1, stopped: 1 }, images: 3 },
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'docker.local',
            type: 'docker',
            name: 'local',
            configuration: {
              socket: '/var/run/docker.sock',
              host: '',
              port: 2375,
              protocol: 'http',
            },
            metadata: { containers: { total: 9, running: 8, stopped: 1 }, images: 3 },
          },
        ]);

      const wrapper = await mountServersView();

      await wrapper.find('.row-click-first').trigger('click');
      await nextTick();
      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
      expect(detailContentText(wrapper)).toContain('2');

      const button = refreshButton(wrapper);
      expect(button).toBeDefined();
      await button?.trigger('click');
      await flushPromises();

      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
      expect(detailContentText(wrapper)).toContain('9');
      expect(detailContentText(wrapper)).toContain('8');
    });

    it('closes the detail panel when the selected server disappears from a refetch', async () => {
      mockGetAllWatchers
        .mockResolvedValueOnce([
          {
            id: 'docker.local',
            type: 'docker',
            name: 'local',
            configuration: {
              socket: '/var/run/docker.sock',
              host: '',
              port: 2375,
              protocol: 'http',
            },
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'docker.other',
            type: 'docker',
            name: 'other',
            configuration: {
              socket: '/var/run/docker-other.sock',
              host: '',
              port: 2375,
              protocol: 'http',
            },
          },
        ]);

      const wrapper = await mountServersView();

      await wrapper.find('.row-click-first').trigger('click');
      await nextTick();
      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');

      const button = refreshButton(wrapper);
      expect(button).toBeDefined();
      await button?.trigger('click');
      await flushPromises();

      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
    });

    it('does nothing to the panel when a refetch happens with no server selected', async () => {
      const wrapper = await mountServersView();
      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');

      await (wrapper.vm as any).fetchServers();
      await flushPromises();

      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
    });
  });

  it('caps long host values in compact table and detail surfaces', async () => {
    const longHost =
      'https://very-long-edge-hostname.example.internal:2376/with/a/path/that/should/not/reflow';
    mockGetAgents.mockResolvedValue([{ name: 'Edge-1', connected: true, host: longHost }]);

    const wrapper = await mountServersView();

    const hostCell = wrapper
      .findAll('span')
      .find(
        (candidate) =>
          candidate.text().trim() === longHost && candidate.classes().includes('max-w-[220px]'),
      );
    expect(hostCell).toBeDefined();
    expect(hostCell?.classes()).toContain('truncate');

    await wrapper.find('.row-click-first').trigger('click');
    await nextTick();

    const detailHost = wrapper
      .findAll('span')
      .find(
        (candidate) =>
          candidate.text().trim() === longHost && candidate.classes().includes('max-w-[220px]'),
      );
    expect(detailHost).toBeDefined();
    expect(detailHost?.classes()).toContain('truncate');
  });

  it('renders status badge colors for connected and disconnected', async () => {
    mockGetAgents.mockResolvedValue([{ name: 'Down-Host', connected: false, host: '10.0.0.99' }]);
    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    expect(rows[0].status).toBe('connected');
    expect(rows[1].status).toBe('disconnected');
  });

  it('excludes agent-scoped watchers from local watcher list', async () => {
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        configuration: { socket: '/var/run/docker.sock', host: '', port: 2375 },
      },
      {
        id: 'docker.edge-agent',
        type: 'docker',
        name: 'edge-agent',
        configuration: { socket: '/var/run/docker.sock', host: '', port: 2375 },
        agent: 'Edge-1',
      },
    ]);
    mockGetAgents.mockResolvedValue([
      { name: 'Edge-1', connected: true, host: '10.0.0.21', port: 2376 },
    ]);

    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);

    expect(rows.map((row) => row.name)).toEqual(['Local', 'Edge-1']);
    expect(rows).toHaveLength(2);
  });

  it('reads agent container stats from agent payload (issue #301)', async () => {
    mockGetAgents.mockResolvedValue([
      {
        name: 'Edge-1',
        connected: true,
        host: '10.0.0.21',
        port: 2376,
        containers: { total: 4, running: 3, stopped: 1, updatesAvailable: 0 },
        images: 2,
      },
    ]);

    const wrapper = await mountServersView();
    const rows = tableRows(wrapper);
    const agentRow = rows.find((r) => r.name === 'Edge-1') as any;

    expect(agentRow.containers).toEqual({ total: 4, running: 3, stopped: 1 });
  });

  it('renders server cards and wires the card-mode reflow controls', async () => {
    preferences.views.servers.mode = 'cards';
    mockGetAllWatchers.mockResolvedValue([
      {
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        configuration: { socket: '/var/run/docker.sock', host: '', port: 2375, protocol: 'http' },
        metadata: { containers: { total: 4, running: 3, stopped: 1 }, images: 6 },
      },
    ]);
    mockGetAgents.mockResolvedValue([
      {
        name: 'Edge-1',
        connected: false,
        host: '10.0.0.21',
        port: 2376,
        containers: { total: 2, running: 0, stopped: 2, updatesAvailable: 0 },
        images: 3,
      },
      {
        name: 'Edge-3',
        connected: false,
        host: '10.0.0.23',
        port: 2376,
        lastSeen: '2026-08-07T18:00:00.000Z',
        containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
        images: 0,
      },
      {
        name: 'Edge-2',
        connected: true,
        host: '10.0.0.22',
        port: 2376,
        lastSeen: '2026-08-07T18:00:00.000Z',
        containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
        images: 1,
      },
    ]);

    const wrapper = await mountServersCardView();

    expect(wrapper.get('.server-card-table').attributes('data-prefer-cards')).toBe('true');
    expect(wrapper.get('.server-card-filter').attributes('data-mode')).toBe('cards');
    expect(wrapper.get('.server-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    const localCard = wrapper.get('[data-card-id="docker.local"]');
    expect(localCard.text()).toContain('Local');
    expect(localCard.text()).toContain('unix:///var/run/docker.sock');
    expect(localCard.text()).toContain('Connected');
    expect(localCard.find('[role="img"]').attributes('aria-label')).toBe('Connected');
    expect(localCard.text()).toContain('Containers');
    expect(localCard.text()).toContain('Running');
    expect(localCard.text()).toContain('Images');
    expect(localCard.text()).toContain('Last seen');
    expect(localCard.text()).toContain('4');
    expect(localCard.text()).toContain('6');
    // Nothing records a last-seen time for the local socket, so none is claimed.
    expect(localCard.text()).not.toContain('Just now');
    expect(localCard.text()).toContain('—');
    const seenCard = wrapper.get('[data-card-id="Edge-2"]');
    // A connected agent's stamp is only as fresh as the last page load.
    expect(seenCard.text()).toContain('Just now');
    expect(seenCard.text()).not.toContain('Aug');
    expect(localCard.text()).toContain('3/4 running');

    const edgeCard = wrapper.get('[data-card-id="Edge-1"]');
    expect(edgeCard.text()).toContain('Edge-1');
    expect(edgeCard.text()).toContain('Disconnected');
    expect(edgeCard.text()).toContain('Never');
    expect(edgeCard.text()).toContain('0/2 running');

    const droppedCard = wrapper.get('[data-card-id="Edge-3"]');
    expect(droppedCard.text()).toContain('Aug');
    expect(droppedCard.text()).not.toContain('Just now');

    await wrapper.get('.force-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.server-card-filter').attributes('data-hide-view-toggle')).toBe('true');

    await wrapper.get('.clear-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.server-card-filter').attributes('data-hide-view-toggle')).toBe('false');
  });
});
