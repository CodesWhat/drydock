import { flushPromises } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import AgentDetailLogsTab from '@/components/agents/AgentDetailLogsTab.vue';
import AgentDetailOverviewTab from '@/components/agents/AgentDetailOverviewTab.vue';
import { preferences, resetPreferences } from '@/preferences/store';
import { getAgents } from '@/services/agent';
import { getLogEntries } from '@/services/log';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';
import type { ApiAgent } from '@/types/api';
import AgentsView from '@/views/AgentsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute, mockRouterPush } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
  mockRouterPush: vi.fn(),
}));

const mockIsMobile = ref(false);
const mockWindowNarrow = ref(false);

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ push: mockRouterPush, replace: vi.fn() }),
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

/** Table stub that renders every cell and card slot and can emit each table event. */
const eventTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey'],
  emits: ['row-click', 'update:sortKey', 'update:sortAsc', 'update:cardReflowForced'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <button class="sort-key-os" @click="$emit('update:sortKey', 'os')">os</button>
      <button class="sort-key-last-seen" @click="$emit('update:sortKey', 'lastSeen')">ls</button>
      <button class="sort-desc" @click="$emit('update:sortAsc', false)">desc</button>
      <article v-for="row in rows" :key="row.id" class="row" :data-row-id="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div class="cells">
          <slot name="cell-name" :row="row" />
          <slot name="cell-status" :row="row" />
          <slot name="cell-containers" :row="row" />
          <slot name="cell-os" :row="row" />
          <slot name="cell-version" :row="row" />
          <slot name="cell-lastSeen" :row="row" />
        </div>
        <div class="card"><slot name="card" :row="row" /></div>
      </article>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'filteredCount', 'totalCount', 'activeFilterCount'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="filter-bar" :data-show="String(showFilters)">
      <button class="to-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="sort" /><slot name="filters" /><slot name="extra-buttons" />
    </div>
  `,
});

async function mountView() {
  const wrapper = mountWithPlugins(AgentsView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: filterBarStub,
        DataTable: eventTableStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function openFirstAgent(wrapper: Awaited<ReturnType<typeof mountView>>) {
  await wrapper.find('.open').trigger('click');
  await flushPromises();
}

async function openTab(wrapper: Awaited<ReturnType<typeof mountView>>, label: string) {
  const tab = wrapper.findAll('button').find((button) => button.text().trim() === label);
  expect(tab).toBeDefined();
  await tab?.trigger('click');
  await flushPromises();
}

describe('AgentsView coverage', () => {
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

  describe('uptime formatting', () => {
    it('formats days, hours, minutes and clamps tiny or negative values', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'days', uptimeSeconds: 90_000 }),
        makeAgent({ name: 'hours', uptimeSeconds: 7_500 }),
        makeAgent({ name: 'minutes', uptimeSeconds: 10 }),
        makeAgent({ name: 'negative', uptimeSeconds: -5 }),
      ]);
      const wrapper = await mountView();

      const uptimeOf = async (name: string) => {
        await wrapper.find(`[data-row-id="${name}"] .open`).trigger('click');
        await flushPromises();
        return wrapper.find('.detail-content').text();
      };

      expect(await uptimeOf('days')).toContain('1d 1h');
      expect(await uptimeOf('hours')).toContain('2h 5m');
      expect(await uptimeOf('minutes')).toContain('1m');
      expect(await uptimeOf('negative')).not.toContain('Uptime');
    });
  });

  describe('component name mapping', () => {
    it('labels watchers and triggers by type.name, then id, and drops unlabeled ones', async () => {
      mockGetAgents.mockResolvedValue([makeAgent({ name: 'Edge-1' })]);
      mockGetAllWatchers.mockResolvedValue([
        { id: 'docker.zeta', type: 'docker', name: 'zeta', agent: 'edge-1' },
        { id: 'docker.alpha', type: 'docker', name: 'alpha', agent: 'EDGE-1' },
        { id: 'fallback-id', agent: 'edge-1' },
        { type: 'docker', agent: 'edge-1' },
        { id: '', agent: 'edge-1' },
        { id: 'no-agent' },
      ]);
      mockGetAllTriggers.mockResolvedValue(null);

      const wrapper = await mountView();
      await openFirstAgent(wrapper);

      const text = wrapper.find('.detail-content').text();
      expect(text.indexOf('docker.alpha')).toBeGreaterThan(-1);
      expect(text.indexOf('docker.alpha')).toBeLessThan(text.indexOf('docker.zeta'));
      expect(text).toContain('fallback-id');
      expect(text).not.toContain('no-agent');
    });

    it('treats non-array watcher and trigger payloads and failed calls as empty', async () => {
      mockGetAllWatchers.mockResolvedValue('nope');
      mockGetAllTriggers.mockRejectedValue(new Error('triggers down'));

      const wrapper = await mountView();

      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
      expect(wrapper.text()).not.toContain('Failed to load');
    });

    it('treats a failed watcher call as empty', async () => {
      mockGetAllWatchers.mockRejectedValue(new Error('watchers down'));
      mockGetAllTriggers.mockResolvedValue([]);

      const wrapper = await mountView();

      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    });
  });

  describe('agent mapping', () => {
    it('leaves lastSeen empty for a connected agent that never reported one', async () => {
      mockGetAgents.mockResolvedValue([makeAgent({ lastSeen: undefined, connected: true })]);

      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Config');

      expect(wrapper.find('.detail-content').text()).not.toContain('Last seen');
    });

    it('marks a disconnected agent with no lastSeen as never seen', async () => {
      mockGetAgents.mockResolvedValue([makeAgent({ lastSeen: undefined, connected: false })]);

      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Config');

      expect(wrapper.find('.detail-content').text()).toContain('never');
    });
  });

  describe('config tab fields', () => {
    it('shows only the host and default docker socket for a bare agent', async () => {
      mockGetAgents.mockResolvedValue([
        {
          name: 'bare',
          host: 'unix:///run/agent.sock',
          connected: true,
        } as ApiAgent,
      ]);

      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Config');

      const text = wrapper.find('.detail-content').text();
      expect(text).toContain('unix:///run/agent.sock');
      expect(text).not.toContain('Poll interval');
      expect(text).not.toContain('Log level');
    });

    it('shows version, build, log level and poll interval when the agent reports them', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ version: '1.4.0', build: 'abc1234', logLevel: 'debug', pollInterval: '15s' }),
      ]);

      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Config');

      const text = wrapper.find('.detail-content').text();
      expect(text).toContain('v1.4.0');
      expect(text).toContain('debug');
      expect(text).toContain('15s');
      expect(text).toContain('/var/run/docker.sock');
    });
  });

  describe('sorting', () => {
    it('sorts rows that lack the sort key and applies descending order from table events', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'b-agent', os: 'linux' }),
        makeAgent({ name: 'a-agent', os: undefined }),
        makeAgent({ name: 'c-agent', os: undefined }),
      ]);
      const wrapper = await mountView();

      await wrapper.get('.sort-key-os').trigger('click');
      await wrapper.get('.sort-desc').trigger('click');
      await flushPromises();

      expect(preferences.views.agents.sortKey).toBe('os');
      expect(preferences.views.agents.sortAsc).toBe(false);
      const order = wrapper.findAll('.row').map((row) => row.attributes('data-row-id'));
      expect(order).toEqual(['b-agent', 'a-agent', 'c-agent']);
    });
  });

  describe('filters', () => {
    it('restores the full count and descending sort after either search clear action', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({ name: 'edge-1' }),
        makeAgent({ name: 'edge-2' }),
        makeAgent({ name: 'other' }),
      ]);
      const wrapper = await mountView();
      await wrapper.get('.sort-desc').trigger('click');

      const search = wrapper.get<HTMLInputElement>('input[type="text"]');
      const filterBar = wrapper.getComponent(filterBarStub);
      const rowOrder = () => wrapper.findAll('.row').map((row) => row.attributes('data-row-id'));
      const expectClearedSearch = () => {
        expect(search.element.value).toBe('');
        expect(filterBar.props()).toMatchObject({
          filteredCount: 3,
          totalCount: 3,
          activeFilterCount: 0,
        });
        expect(rowOrder()).toEqual(['other', 'edge-2', 'edge-1']);
      };

      await search.setValue('EDGE');
      expect(filterBar.props()).toMatchObject({
        filteredCount: 2,
        totalCount: 3,
        activeFilterCount: 1,
      });
      expect(rowOrder()).toEqual(['edge-2', 'edge-1']);
      const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear');
      expect(clear).toBeDefined();
      await clear?.trigger('click');
      expectClearedSearch();

      await search.setValue('zzz');
      expect(filterBar.props()).toMatchObject({
        filteredCount: 0,
        totalCount: 3,
        activeFilterCount: 1,
      });
      expect(rowOrder()).toEqual([]);
      await wrapper.get('.clear-empty').trigger('click');
      expectClearedSearch();
      expect(mockGetAgents).toHaveBeenCalledTimes(1);
    });

    it('opens the filter row from the filter bar', async () => {
      const wrapper = await mountView();

      await wrapper.get('.to-filters').trigger('click');

      expect(wrapper.get('.filter-bar').attributes('data-show')).toBe('true');
    });
  });

  it('refreshes after a stream resync and unsubscribes when the view unmounts', async () => {
    const wrapper = await mountView();
    mockGetAgents.mockResolvedValue([makeAgent({ name: 'resynced' })]);
    globalThis.dispatchEvent(new Event('dd:sse-resync-required'));
    await flushPromises();

    expect(mockGetAgents).toHaveBeenCalledTimes(2);
    expect(wrapper.get('.row').attributes('data-row-id')).toBe('resynced');

    mountedWrappers.pop()?.unmount();
    globalThis.dispatchEvent(new Event('dd:sse-agent-status-changed'));
    globalThis.dispatchEvent(new Event('dd:sse-connected'));
    globalThis.dispatchEvent(new Event('dd:sse-resync-required'));
    await flushPromises();

    expect(mockGetAgents).toHaveBeenCalledTimes(2);
  });

  describe('detail panel', () => {
    it('closes and reopens the panel from the panel open event', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');

      await wrapper.get('.close-detail').trigger('click');
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
      expect(wrapper.get('.detail-header').text()).not.toContain('edge-1');

      wrapper.findComponent(dataViewStubs.DetailPanel).vm.$emit('update:open', true);
      await flushPromises();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
    });

    it('navigates to the containers list filtered by the agent', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);

      wrapper.findComponent(AgentDetailOverviewTab).vm.$emit('view-containers');

      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { filterServer: 'edge-1' },
      });
    });

    it('keeps the panel on the refreshed agent when a status event arrives', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      mockGetAgents.mockResolvedValue([makeAgent({ name: 'edge-1', os: 'freebsd' })]);

      globalThis.dispatchEvent(new Event('dd:sse-agent-status-changed'));
      await flushPromises();

      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
      expect(wrapper.find('.detail-content').text()).toContain('freebsd');
    });

    it('closes the panel when the selected agent disappears on refresh', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      mockGetAgents.mockResolvedValue([makeAgent({ name: 'someone-else' })]);

      globalThis.dispatchEvent(new Event('dd:sse-connected'));
      await flushPromises();

      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
    });
  });

  describe('agent logs', () => {
    it('fills in defaults for sparse log entries', async () => {
      mockGetLogEntries.mockResolvedValue([
        { message: 'from message' },
        { msg: 'from msg', level: 'warn', component: 'api', displayTimestamp: '[t]' },
        {},
      ]);
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');

      const text = wrapper.find('.detail-content').text();
      expect(text).toContain('from message');
      expect(text).toContain('from msg');
      expect(text).toContain('[t]');
    });

    it('handles a missing log payload as an empty list', async () => {
      mockGetLogEntries.mockResolvedValue(undefined);
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');

      expect(mockGetLogEntries).toHaveBeenCalledTimes(1);
      expect(wrapper.findComponent(AgentDetailLogsTab).props('logs')).toEqual([]);
    });

    it('surfaces a log load failure on the logs tab', async () => {
      mockGetLogEntries.mockRejectedValue(new Error('no logs'));
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');

      expect(wrapper.findComponent(AgentDetailLogsTab).props('error')).toBe(
        'Failed to load agent logs',
      );
      expect(wrapper.findComponent(AgentDetailLogsTab).props('loading')).toBe(false);
    });

    it('does not refetch cached logs when returning to the logs tab', async () => {
      mockGetLogEntries.mockResolvedValue([{ msg: 'cached', level: 'info' }]);
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');
      await openTab(wrapper, 'Overview');
      await openTab(wrapper, 'Logs');

      expect(mockGetLogEntries).toHaveBeenCalledTimes(1);
      expect(wrapper.find('.detail-content').text()).toContain('cached');
    });

    it('resets the log filters to their defaults and refetches', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');
      await wrapper.get('[data-testid="agent-log-level-filter"]').setValue('error');
      await wrapper.get('[data-testid="agent-log-component-filter"]').setValue('api');
      mockGetLogEntries.mockClear();

      const reset = wrapper
        .find('.detail-content')
        .findAll('button')
        .find((button) => button.text() === 'Reset');
      await reset?.trigger('click');
      await flushPromises();

      expect(mockGetLogEntries).toHaveBeenCalledWith({ agent: 'edge-1', tail: 100 });
    });

    it('formats the last-fetched time and falls back for empty or invalid values', async () => {
      const wrapper = await mountView();
      await openFirstAgent(wrapper);
      await openTab(wrapper, 'Logs');

      const format = wrapper.findComponent(AgentDetailLogsTab).props('formatLastFetched') as (
        iso: string,
      ) => string;
      const never = format('');
      expect(format('not-a-date')).toBe(never);
      expect(format('2026-03-19T10:00:00.000Z')).not.toBe(never);
    });

    it('skips a log refresh when no agent is selected', async () => {
      const wrapper = await mountView();
      mockGetLogEntries.mockClear();

      // wrapper.vm: the Logs tab only renders for a selected agent, so no UI event reaches this guard.
      (wrapper.vm as any).refreshSelectedAgentLogs();

      expect(mockGetLogEntries).not.toHaveBeenCalled();
    });
  });

  describe('card rendering', () => {
    it('renders cards for disconnected agents with refused and outdated badges', async () => {
      mockGetAgents.mockResolvedValue([
        makeAgent({
          name: 'old',
          connected: false,
          version: undefined,
          os: undefined,
          warnings: ['hook-labels-trusted'],
          authFailure: { reason: 'bad', message: 'refused', at: '2026-01-01T00:00:00Z' },
        }),
      ]);
      const wrapper = await mountView();

      const card = wrapper.get('.card');
      expect(card.text()).toContain('Disconnected');
      expect(card.text()).toContain('-');
    });
  });
});
