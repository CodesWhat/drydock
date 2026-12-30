import { flushPromises } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { VIEW_TABLE_COLUMN_KEYS } from '@/preferences/schema';
import { preferences, resetPreferences } from '@/preferences/store';
import { clearAgentAudiencePin, getAgents } from '@/services/agent';
import { getLogEntries } from '@/services/log';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';
import type { ApiAgent } from '@/types/api';
import AgentsView from '@/views/AgentsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
}));

// Real refs (not plain `{ value }` objects) — the component's template uses bare
// `isCompact` (no `.value`) in `v-if` bindings, which only auto-unwraps for genuine
// Vue refs. A plain object would be constant-truthy there.
const mockIsMobile = ref(false);
const mockWindowNarrow = ref(false);

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: mockIsMobile,
    windowNarrow: mockWindowNarrow,
  }),
}));

vi.mock('@/services/agent', () => ({
  getAgents: vi.fn(),
  clearAgentAudiencePin: vi.fn(),
}));

vi.mock('@/services/portwing-key', () => ({
  listPortwingKeys: vi.fn().mockResolvedValue([]),
  registerPortwingKey: vi.fn(),
  revokePortwingKey: vi.fn(),
}));

vi.mock('@/services/portwing-enrollment', () => ({
  listPortwingEnrollmentCodes: vi.fn().mockResolvedValue([]),
  mintPortwingEnrollmentCode: vi.fn(),
  revokePortwingEnrollmentCode: vi.fn(),
}));

vi.mock('@/services/log', () => ({
  getLogEntries: vi.fn(),
}));

vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
}));

vi.mock('@/services/trigger', () => ({
  getAllTriggers: vi.fn(),
}));

const mockGetAgents = getAgents as ReturnType<typeof vi.fn>;
const mockClearAgentAudiencePin = clearAgentAudiencePin as ReturnType<typeof vi.fn>;
const mockGetLogEntries = getLogEntries as ReturnType<typeof vi.fn>;
const mockGetAllWatchers = getAllWatchers as ReturnType<typeof vi.fn>;
const mockGetAllTriggers = getAllTriggers as ReturnType<typeof vi.fn>;
const mountedWrappers: Array<{ unmount: () => void }> = [];

function makeAgent(overrides: Partial<ApiAgent> = {}): ApiAgent {
  return {
    name: 'edge-1',
    host: '10.0.0.31',
    port: 2376,
    connected: true,
    os: 'linux',
    arch: 'amd64',
    cpus: 8,
    memoryGb: 16,
    containers: { total: 12, running: 10, stopped: 2 },
    images: 45,
    lastSeen: 'Just now',
    version: '1.4.0',
    uptimeSeconds: 356400,
    logLevel: 'info',
    pollInterval: '30s',
    ...overrides,
  };
}

// Renders column headers (filtered by hiddenColumnKeys, like the real DataTable) and, per
// row, only the cell slots for columns that survive that same filter — so the compact-mode
// badge folded into `cell-name` is the only place row data resurfaces once the other
// columns are force-hidden.
const richDataTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'sortKey', 'sortAsc', 'selectedKey', 'hiddenColumnKeys'],
  emits: ['row-click', 'update:sort-key', 'update:sort-asc'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0" :data-selected-key="selectedKey || ''">
      <div
        v-for="col in (columns || []).filter((c) => !(hiddenColumnKeys || []).includes(c.key))"
        :key="col.key"
        class="dt-header"
        :data-col-key="col.key">
        {{ col.label }}
      </div>
      <button v-if="rows?.[0]" class="row-click-first" @click="$emit('row-click', rows[0])">Open 1</button>
      <button v-if="rows?.[1]" class="row-click-second" @click="$emit('row-click', rows[1])">Open 2</button>
      <div v-for="row in rows" :key="row[rowKey || 'id']" class="data-table-row">
        <template
          v-for="col in (columns || []).filter((c) => !(hiddenColumnKeys || []).includes(c.key))"
          :key="col.key">
          <slot :name="'cell-' + col.key" :row="row" />
        </template>
      </div>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const agentCardFilterBarStub = defineComponent({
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
      class="data-filter-bar agent-card-filter"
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
      <slot name="sort" />
      <slot name="filters" />
      <slot name="extra-buttons" />
    </div>
  `,
});

const agentCardDataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'sortKey',
    'sortAsc',
    'selectedKey',
    'hiddenColumnKeys',
    'preferCards',
    'hoistCardSort',
    'density',
  ],
  emits: ['row-click', 'update:sortKey', 'update:sortAsc', 'update:cardReflowForced'],
  template: `
    <div
      class="data-table agent-card-table"
      :data-row-count="rows?.length ?? 0"
      :data-sort-key="sortKey"
      :data-sort-asc="String(sortAsc)"
      :data-prefer-cards="String(preferCards)"
      :data-hoist-card-sort="String(hoistCardSort)"
      :data-hidden-keys="JSON.stringify(hiddenColumnKeys || [])"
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
        class="agent-card"
        :data-card-id="row[rowKey || 'id']">
        <slot name="card" :row="row" />
      </article>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const dataSortControlStub = defineComponent({
  props: ['columns', 'sortKey', 'sortAsc'],
  emits: ['update:sortKey', 'update:sortAsc'],
  template: `
    <div
      class="agent-sort-control"
      :data-columns="columns.map((column) => column.key).join(',')"
      :data-sort-key="sortKey"
      :data-sort-asc="String(sortAsc)">
      <button class="sort-by-status" @click="$emit('update:sortKey', 'status')">
        Sort status
      </button>
      <button class="sort-desc" @click="$emit('update:sortAsc', false)">
        Desc
      </button>
    </div>
  `,
});

async function mountAgentsView() {
  const wrapper = mountWithPlugins(AgentsView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataTable: richDataTableStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function mountAgentsCardView() {
  const wrapper = mountWithPlugins(AgentsView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: agentCardFilterBarStub,
        DataTable: agentCardDataTableStub,
        DataSortControl: dataSortControlStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe('AgentsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};
    mockIsMobile.value = false;
    mockWindowNarrow.value = false;
    mockGetAgents.mockResolvedValue([makeAgent()]);
    mockGetLogEntries.mockResolvedValue([]);
    mockGetAllWatchers.mockResolvedValue([]);
    mockGetAllTriggers.mockResolvedValue([]);
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  it('persists table density independently of card mode without refetching agents', async () => {
    const wrapper = await mountAgentsCardView();
    const selector = 'select[aria-label="Agent table spacing"]';
    const control = wrapper.get(selector);
    expect((control.element as HTMLSelectElement).value).toBe('normal');
    await control.setValue('compact');
    expect(preferences.views.agents.density).toBe('compact');
    expect(wrapper.findComponent(agentCardDataTableStub).props('density')).toBe('compact');
    await wrapper.get('.mode-cards').trigger('click');
    expect(wrapper.find(selector).exists()).toBe(false);
    expect(preferences.views.agents.density).toBe('compact');
    await wrapper.get('.mode-table').trigger('click');
    expect((wrapper.get(selector).element as HTMLSelectElement).value).toBe('compact');
    await wrapper.get('.force-card-reflow').trigger('click');
    expect(wrapper.find(selector).exists()).toBe(false);
    await wrapper.get('.clear-card-reflow').trigger('click');
    expect((wrapper.get(selector).element as HTMLSelectElement).value).toBe('compact');
    expect(mockGetAgents).toHaveBeenCalledTimes(1);
  });

  describe('agentAllColumns (card-mode annotations)', () => {
    it('flags status with cardPriority and demotes os out of the card body', async () => {
      const wrapper = await mountAgentsView();
      const vm = wrapper.vm as any;
      const statusCol = vm.agentAllColumns.find((c: any) => c.key === 'status');
      const osCol = vm.agentAllColumns.find((c: any) => c.key === 'os');
      expect(statusCol.cardPriority).toBe(5);
      expect(osCol.cardPriority).toBe(-1);
    });
  });

  describe('column picker', () => {
    it('agentAllColumns keys match VIEW_TABLE_COLUMN_KEYS.agents (schema/view sync guard)', async () => {
      const wrapper = await mountAgentsView();
      const vm = wrapper.vm as any;
      const keys = new Set(vm.agentAllColumns.map((c: any) => c.key));
      expect(keys).toEqual(new Set(VIEW_TABLE_COLUMN_KEYS.agents));
    });

    it('marks the name column as required', async () => {
      const wrapper = await mountAgentsView();
      const vm = wrapper.vm as any;
      const nameCol = vm.agentAllColumns.find((c: any) => c.key === 'name');
      expect(nameCol.required).toBe(true);
    });

    it('renders the column picker in the filter bar when not compact', async () => {
      const wrapper = await mountAgentsView();
      expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(true);
    });

    it('passes only the picker-hidden set to DataTable when not compact', async () => {
      const wrapper = await mountAgentsView();

      expect(wrapper.find('[data-col-key="status"]').exists()).toBe(true);
      await wrapper.find('[data-test="column-picker-toggle-status"]').trigger('click');
      await nextTick();

      expect(wrapper.find('[data-col-key="status"]').exists()).toBe(false);
    });

    it('toggling a column via the picker persists the key to preferences.views.agents.hiddenColumns', async () => {
      const wrapper = await mountAgentsView();

      await wrapper.find('[data-test="column-picker-toggle-status"]').trigger('click');
      await nextTick();

      expect(preferences.views.agents.hiddenColumns).toContain('status');
    });

    it('hides the picker and unions the picker-hidden set with every non-required column when compact', async () => {
      mockWindowNarrow.value = true;
      const wrapper = await mountAgentsView();

      expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(false);
      expect(wrapper.find('[data-col-key="name"]').exists()).toBe(true);
      expect(
        ['status', 'containers', 'os', 'version', 'lastSeen'].every(
          (key) => !wrapper.find(`[data-col-key="${key}"]`).exists(),
        ),
      ).toBe(true);
    });
  });

  it('renders the compact badge row inside the name cell when compact', async () => {
    mockWindowNarrow.value = true;
    const wrapper = await mountAgentsView();

    const badgeRow = wrapper.find('.flex.items-center.gap-1\\.5.mt-1\\.5');
    expect(badgeRow.exists()).toBe(true);
    expect(badgeRow.text()).toContain('10/12');
    expect(badgeRow.text()).toContain('Just now');
  });

  it('does not render the compact badge row inside the name cell when not compact', async () => {
    const wrapper = await mountAgentsView();
    expect(wrapper.find('.flex.items-center.gap-1\\.5.mt-1\\.5').exists()).toBe(false);
    expect(wrapper.find('[data-col-key="containers"]').exists()).toBe(true);
  });

  describe('status label translation', () => {
    it('renders the translated status label (not the raw API value) in the desktop table cell', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'edge-1', connected: true }),
        makeAgent({ name: 'edge-2', connected: false }),
      ]);

      const wrapper = await mountAgentsView();
      const rows = wrapper.findAll('.data-table-row');

      expect(rows[0].text()).toContain('Connected');
      expect(rows[0].text()).not.toContain('connected');
      expect(rows[1].text()).toContain('Disconnected');
    });

    it('renders the translated status label in the compact folded badge row', async () => {
      mockWindowNarrow.value = true;
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'edge-1', connected: true }),
        makeAgent({ name: 'edge-2', connected: false }),
      ]);

      const wrapper = await mountAgentsView();
      const badgeRows = wrapper.findAll('.flex.items-center.gap-1\\.5.mt-1\\.5');

      expect(badgeRows[0].text()).toContain('Connected');
      expect(badgeRows[1].text()).toContain('Disconnected');
    });

    it('renders the translated status label in the DetailPanel header badge', async () => {
      mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1', connected: false })]);

      const wrapper = await mountAgentsView();
      await wrapper.find('.row-click-first').trigger('click');
      await flushPromises();

      expect(wrapper.find('.detail-header').text()).toContain('Disconnected');
    });

    it('gives the compact status dot an accessible name sourced from the translated label', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'edge-1', connected: true }),
        makeAgent({ name: 'edge-2', connected: false }),
      ]);

      const wrapper = await mountAgentsView();
      const rows = wrapper.findAll('.data-table-row');

      expect(rows[0].find('[aria-label="Connected"]').exists()).toBe(true);
      expect(rows[1].find('[aria-label="Disconnected"]').exists()).toBe(true);
    });
  });

  it('shows an update badge only on agents that still trust image hook labels', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'old', version: '1.6.1', warnings: ['hook-labels-trusted'] }),
      makeAgent({ name: 'new', version: '1.8.0' }),
    ]);

    const wrapper = await mountAgentsView();

    expect(wrapper.text().match(/Update agent/g)).toHaveLength(1);
  });

  it('flags an agent that refused the controller with a Refused badge', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({
        name: 'locked',
        authFailure: {
          reason: 'signature-locked',
          message: 'signature-locked: this key already signed signature v3',
          at: '2026-11-29T10:00:00.000Z',
        },
      }),
      makeAgent({ name: 'fine' }),
    ]);

    const wrapper = await mountAgentsView();

    expect(wrapper.findAll('[data-testid="agent-auth-refused-badge"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="agent-auth-refused-badge"]').text()).toBe('Refused');
  });

  it('shows the signing panel in the detail panel and reloads after a pin is cleared', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({
        name: 'edge-1',
        audiencePin: { agentId: 'agent-a-0123', source: 'pin' },
      }),
    ]);
    mockClearAgentAudiencePin.mockResolvedValue({ cleared: true });

    const wrapper = await mountAgentsView();
    expect(wrapper.find('[data-testid="agent-signing-panel"]').exists()).toBe(false);
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="agent-signing-id"]').text()).toBe('agent-a-0123');

    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1' })]);
    await wrapper.get('[data-testid="agent-signing-clear"]').trigger('click');
    await useConfirmDialog().accept();
    await flushPromises();

    expect(mockClearAgentAudiencePin).toHaveBeenCalledWith('edge-1');
    expect(mockGetAgents).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="agent-signing-panel"]').exists()).toBe(false);
  });

  it('shows the update badge in card mode', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'old', version: '1.6.1', warnings: ['hook-labels-trusted'] }),
    ]);

    const wrapper = await mountAgentsCardView();

    expect(wrapper.text()).toContain('Update agent');
  });

  it('successful load renders agent rows', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'edge-1' }),
      makeAgent({ name: 'edge-2', connected: false }),
    ]);

    const wrapper = await mountAgentsView();

    expect(mockGetAgents).toHaveBeenCalledTimes(1);
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');
  });

  it('logs are not eagerly fetched on mount (issue #301 lazy fetch)', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'edge-1', connected: true }),
      makeAgent({ name: 'edge-2', connected: false }),
      makeAgent({ name: 'edge-3', connected: true }),
    ]);

    await mountAgentsView();

    expect(mockGetLogEntries).not.toHaveBeenCalled();
  });

  it('logs are fetched lazily when the Logs tab is selected in the detail panel', async () => {
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1', connected: true })]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const logsTab = wrapper.findAll('button').find((button) => button.text().includes('Logs'));
    expect(logsTab).toBeDefined();
    await logsTab?.trigger('click');
    await flushPromises();

    expect(mockGetLogEntries).toHaveBeenCalledTimes(1);
    expect(mockGetLogEntries).toHaveBeenCalledWith({ agent: 'edge-1', tail: 100 });
  });

  it('hides the Logs tab for Portwing agents, which have no Drydock log route', async () => {
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'pw-1', version: '1.3.0', portwing: true }),
    ]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const logsTab = wrapper.findAll('button').find((button) => button.text().includes('Logs'));
    expect(logsTab).toBeUndefined();
    expect(wrapper.text()).not.toContain('Update agent');
  });

  describe('agent build identity', () => {
    async function openConfigTab(agent: Record<string, unknown>) {
      mockGetAgents.mockResolvedValue([makeAgent(agent)]);

      const wrapper = await mountAgentsView();
      await wrapper.find('.row-click-first').trigger('click');
      await flushPromises();

      const configTab = wrapper
        .findAll('button')
        .find((button) => button.text().includes('Config'));
      expect(configTab).toBeDefined();
      await configTab?.trigger('click');
      await flushPromises();

      return wrapper.find('.detail-content').text();
    }

    it('shows the agent build in the config tab when it differs from the version', async () => {
      const detailContent = await openConfigTab({ version: '1.6.1', build: '1.6.1-rc.15' });

      expect(detailContent).toContain('Agent Version');
      expect(detailContent).toContain('v1.6.1');
      expect(detailContent).toContain('Agent Build');
      expect(detailContent).toContain('1.6.1-rc.15');
    });

    it('hides the agent build when it matches the version', async () => {
      const detailContent = await openConfigTab({ version: '1.6.1', build: '1.6.1' });

      expect(detailContent).toContain('v1.6.1');
      expect(detailContent).not.toContain('Agent Build');
    });

    it('hides the agent build when an older agent reports none', async () => {
      const detailContent = await openConfigTab({ version: '1.6.1-rc.15' });

      expect(detailContent).toContain('v1.6.1-rc.15');
      expect(detailContent).not.toContain('Agent Build');
    });
  });

  it('route query q filters rows', async () => {
    mockRoute.query = { q: 'edge-2' };
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1' }), makeAgent({ name: 'edge-2' })]);

    const wrapper = await mountAgentsView();

    expect((wrapper.find('input[type="text"]').element as HTMLInputElement).value).toBe('edge-2');
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
  });

  it('API failure shows inline error', async () => {
    mockGetAgents.mockRejectedValue(new Error('boom'));

    const wrapper = await mountAgentsView();

    expect(wrapper.text()).toContain('boom');
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('0');
  });

  it('refreshes agents when agent status SSE event is received', async () => {
    await mountAgentsView();
    expect(mockGetAgents).toHaveBeenCalledTimes(1);

    globalThis.dispatchEvent(new CustomEvent('dd:sse-agent-status-changed'));
    await flushPromises();

    expect(mockGetAgents).toHaveBeenCalledTimes(2);
  });

  it('refreshes agents when the SSE connection is re-established', async () => {
    await mountAgentsView();
    expect(mockGetAgents).toHaveBeenCalledTimes(1);

    globalThis.dispatchEvent(new CustomEvent('dd:sse-connected'));
    await flushPromises();

    expect(mockGetAgents).toHaveBeenCalledTimes(2);
  });

  it('shows agent-specific watchers and triggers in detail panel', async () => {
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1' })]);
    mockGetAllWatchers.mockResolvedValue([
      { id: 'edge-1.docker.remote', type: 'docker', name: 'remote', agent: 'edge-1' },
      { id: 'docker.local', type: 'docker', name: 'local' },
    ]);
    mockGetAllTriggers.mockResolvedValue([
      { id: 'edge-1.slack.ops', type: 'slack', name: 'ops', agent: 'edge-1' },
      { id: 'smtp.email', type: 'smtp', name: 'email' },
    ]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Watchers');
    expect(wrapper.text()).toContain('docker.remote');
    expect(wrapper.text()).toContain('Triggers');
    expect(wrapper.text()).toContain('slack.ops');
    expect(wrapper.text()).not.toContain('docker.local');
    expect(wrapper.text()).not.toContain('smtp.email');
  });

  it('applies agent log filters and refreshes logs from the detail panel', async () => {
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1', connected: true })]);
    mockGetLogEntries.mockResolvedValue([
      {
        timestamp: '2026-02-28T10:00:00.000Z',
        displayTimestamp: '[10:00:00.000]',
        level: 'info',
        component: 'agent',
        msg: 'connected',
      },
    ]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const logsTab = wrapper.findAll('button').find((button) => button.text().includes('Logs'));
    expect(logsTab).toBeDefined();
    await logsTab?.trigger('click');
    await flushPromises();

    const levelSelect = wrapper.find('[data-testid="agent-log-level-filter"]');
    const tailSelect = wrapper.find('[data-testid="agent-log-tail-filter"]');
    const componentInput = wrapper.find('[data-testid="agent-log-component-filter"]');
    const applyButton = wrapper.find('[data-testid="agent-log-apply"]');
    const refreshButton = wrapper.find('[data-testid="agent-log-refresh"]');

    expect(levelSelect.exists()).toBe(true);
    expect(tailSelect.exists()).toBe(true);
    expect(componentInput.exists()).toBe(true);
    expect(applyButton.exists()).toBe(true);
    expect(refreshButton.exists()).toBe(true);

    await levelSelect.setValue('warn');
    await tailSelect.setValue('500');
    await componentInput.setValue('api');
    await applyButton.trigger('click');
    await flushPromises();

    expect(mockGetLogEntries).toHaveBeenLastCalledWith({
      agent: 'edge-1',
      level: 'warn',
      component: 'api',
      tail: 500,
    });

    expect(wrapper.text()).toContain('[10:00:00.000]');

    await refreshButton.trigger('click');
    await flushPromises();

    expect(mockGetLogEntries).toHaveBeenLastCalledWith({
      agent: 'edge-1',
      level: 'warn',
      component: 'api',
      tail: 500,
    });
  });

  it('DataTable empty slot renders when no agents are present', async () => {
    mockGetAgents.mockResolvedValue([]);

    const wrapper = await mountAgentsView();

    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('0');
    expect(wrapper.find('.empty-state').exists()).toBe(true);
  });

  it('hides unknown runtime fields when API only returns base agent connectivity fields', async () => {
    mockGetAgents.mockResolvedValue([
      {
        name: 'edge-1',
        host: '10.0.0.31',
        port: 2376,
        connected: true,
      },
    ]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const detailContent = wrapper.find('.detail-content').text();
    expect(detailContent).not.toContain('CPUs');
    expect(detailContent).not.toContain('Memory');
    expect(detailContent).not.toContain('Architecture');
    expect(detailContent).not.toContain('Docker');
  });

  it('explains when the host cannot provide metrics', async () => {
    mockGetAgents.mockResolvedValue([{ ...makeAgent(), hostMetricsUnavailable: true }]);

    const wrapper = await mountAgentsView();
    await wrapper.get('.row-click-first').trigger('click');

    expect(wrapper.get('.detail-content').text()).toContain(
      'Host metrics are unavailable on this host.',
    );
  });

  it('formats uptimeSeconds instead of unsupported uptime strings', async () => {
    mockGetAgents.mockResolvedValue([{ ...makeAgent(), uptime: 'legacy uptime' }]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const detailContent = wrapper.find('.detail-content').text();
    expect(detailContent).toContain('4d 3h');
    expect(detailContent).not.toContain('legacy uptime');
  });

  it('does not project unsupported Docker metadata into agent details', async () => {
    mockGetAgents.mockResolvedValue([{ ...makeAgent(), dockerVersion: '27.0.0' }]);

    const wrapper = await mountAgentsView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const detailContent = wrapper.find('.detail-content').text();
    expect(detailContent).not.toContain('Docker');
    expect(detailContent).not.toContain('27.0.0');
  });

  it('shows supported agent table fields without a Docker column', async () => {
    const wrapper = await mountAgentsView();

    expect(
      wrapper.findAll('.dt-header').map((header) => header.attributes('data-col-key')),
    ).toEqual(['name', 'status', 'containers', 'os', 'version', 'lastSeen']);
    const row = wrapper.get('.data-table-row').text();
    for (const value of ['edge-1', '10.0.0.31:2376', 'Connected', 'linux', 'v1.4.0', 'Just now']) {
      expect(row).toContain(value);
    }

    await wrapper.get('.row-click-first').trigger('click');
    const detail = wrapper.get('.detail-content').text();
    expect(detail).not.toContain('Docker');
    for (const value of ['linux', 'amd64', 'v1.4.0', '4d 3h']) {
      expect(detail).toContain(value);
    }
  });

  it('shows supported agent card fields without a Docker field', async () => {
    preferences.views.agents.mode = 'cards';
    const wrapper = await mountAgentsCardView();

    const card = wrapper.get('[data-card-id="edge-1"]').text();
    expect(card).not.toContain('Docker');
    for (const value of [
      'edge-1',
      '10.0.0.31:2376',
      'Connected',
      '10/12',
      'linux',
      'v1.4.0',
      'Just now',
    ]) {
      expect(card).toContain(value);
    }
  });

  it.each([
    [true, '2026-08-07T18:00:00.000Z', 'Just now', 'Aug'],
    [true, undefined, 'Just now', 'Never'],
    [false, '2026-08-07T18:00:00.000Z', 'Aug', 'Just now'],
  ])('shows last seen for connected=%s lastSeen=%s', async (connected, lastSeen, shown, hidden) => {
    preferences.views.agents.mode = 'cards';
    mockGetAgents.mockResolvedValue([makeAgent({ connected, lastSeen })]);

    const wrapper = await mountAgentsCardView();

    const card = wrapper.get('[data-card-id="edge-1"]').text();
    expect(card).toContain(shown);
    expect(card).not.toContain(hidden);
  });

  it('renders agent cards and wires card-mode sort controls', async () => {
    preferences.views.agents.mode = 'cards';
    mockGetAgents.mockResolvedValue([
      makeAgent({ name: 'edge-1' }),
      makeAgent({
        name: 'edge-2',
        host: 'unix:///var/run/docker.sock',
        port: undefined,
        connected: false,
        os: undefined,
        version: undefined,
        containers: { total: 3, running: 0, stopped: 3 },
        lastSeen: '5 minutes ago',
      }),
    ]);

    const wrapper = await mountAgentsCardView();

    const table = wrapper.get('.agent-card-table');
    expect(table.attributes('data-prefer-cards')).toBe('true');
    expect(table.attributes('data-hoist-card-sort')).toBe('true');
    expect(table.attributes('data-sort-key')).toBe('name');
    expect(wrapper.get('.agent-card-filter').attributes('data-mode')).toBe('cards');
    expect(wrapper.get('.agent-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    const sort = wrapper.get('.agent-sort-control');
    expect(sort.attributes('data-columns')).toBe('name,status,containers,os,version,lastSeen');
    expect(sort.attributes('data-sort-key')).toBe('name');
    expect(sort.attributes('data-sort-asc')).toBe('true');

    const connectedCard = wrapper.get('[data-card-id="edge-1"]');
    expect(connectedCard.text()).toContain('edge-1');
    expect(connectedCard.text()).toContain('10.0.0.31:2376');
    expect(connectedCard.text()).toContain('Connected');
    expect(connectedCard.text()).toContain('10/12');
    expect(connectedCard.text()).toContain('v1.4.0');
    expect(connectedCard.text()).toContain('linux');
    expect(connectedCard.text()).toContain('Just now');

    const disconnectedCard = wrapper.get('[data-card-id="edge-2"]');
    expect(disconnectedCard.text()).toContain('edge-2');
    expect(disconnectedCard.text()).toContain('unix:///var/run/docker.sock');
    expect(disconnectedCard.text()).toContain('Disconnected');
    expect(disconnectedCard.text()).toContain('0/3');
    expect(disconnectedCard.text()).toContain('5 minutes ago');

    await sort.get('.sort-by-status').trigger('click');
    await nextTick();
    expect(preferences.views.agents.sortKey).toBe('status');
    expect(wrapper.get('.agent-card-table').attributes('data-sort-key')).toBe('status');

    await wrapper.get('.agent-sort-control .sort-desc').trigger('click');
    await nextTick();
    expect(preferences.views.agents.sortAsc).toBe(false);
    expect(wrapper.get('.agent-card-table').attributes('data-sort-asc')).toBe('false');
  });

  it('hoists agent sorting when card reflow is forced in table mode', async () => {
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1' })]);

    const wrapper = await mountAgentsCardView();

    expect(wrapper.find('.agent-sort-control').exists()).toBe(false);
    expect(wrapper.get('.agent-card-table').attributes('data-prefer-cards')).toBe('false');
    expect(wrapper.get('.agent-card-table').attributes('data-hoist-card-sort')).toBe('false');
    expect(wrapper.get('.agent-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    await wrapper.get('.force-card-reflow').trigger('click');
    await nextTick();

    expect(wrapper.find('.agent-sort-control').exists()).toBe(true);
    expect(wrapper.get('.agent-card-table').attributes('data-prefer-cards')).toBe('false');
    expect(wrapper.get('.agent-card-table').attributes('data-hoist-card-sort')).toBe('true');
    expect(wrapper.get('.agent-card-filter').attributes('data-hide-view-toggle')).toBe('true');

    await wrapper.get('.clear-card-reflow').trigger('click');
    await nextTick();

    expect(wrapper.find('.agent-sort-control').exists()).toBe(false);
    expect(wrapper.get('.agent-card-table').attributes('data-hoist-card-sort')).toBe('false');
    expect(wrapper.get('.agent-card-filter').attributes('data-hide-view-toggle')).toBe('false');
  });

  it('toggles the edge agent keys and enrollment code panels together', async () => {
    const wrapper = await mountAgentsView();
    expect(wrapper.find('[data-testid="edge-keys-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="enrollment-panel"]').exists()).toBe(false);
    await wrapper.get('[data-testid="edge-keys-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="edge-keys-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="enrollment-panel"]').exists()).toBe(true);
    await wrapper.get('[data-testid="edge-keys-toggle"]').trigger('click');
    expect(wrapper.find('[data-testid="edge-keys-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="enrollment-panel"]').exists()).toBe(false);
  });
});
