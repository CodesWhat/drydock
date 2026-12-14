import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, nextTick, ref } from 'vue';
import DataTable from '@/components/DataTable.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { useToast } from '@/composables/useToast';
import { resetPreferences } from '@/preferences/store';
import type { Container } from '@/types/container';
import DashboardView from '@/views/DashboardView.vue';
import DashboardGrid from '@/views/dashboard/components/DashboardGrid.vue';
import DashboardHostStatusWidget from '@/views/dashboard/components/DashboardHostStatusWidget.vue';
import DashboardRecentActivityWidget from '@/views/dashboard/components/DashboardRecentActivityWidget.vue';
import DashboardRecentUpdatesWidget from '@/views/dashboard/components/DashboardRecentUpdatesWidget.vue';
import DashboardResourceUsageWidget from '@/views/dashboard/components/DashboardResourceUsageWidget.vue';
import DashboardSecurityOverviewWidget from '@/views/dashboard/components/DashboardSecurityOverviewWidget.vue';
import DashboardUpdateBreakdownWidget from '@/views/dashboard/components/DashboardUpdateBreakdownWidget.vue';
import { mountWithPlugins } from '../helpers/mount';

const ui = await vi.hoisted(async () => {
  const { ref: hoistedRef } = await import('vue');
  return {
    isMobile: hoistedRef(false),
    windowNarrow: hoistedRef(false),
    dropStats: { value: false },
    routerPush: vi.fn(),
    updateContainer: vi.fn(),
    updateContainers: vi.fn(),
  };
});

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: ui.routerPush }),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: ui.isMobile,
    windowNarrow: ui.windowNarrow,
    windowWidth: ref(1280),
  }),
}));

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: ref('manual') }),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: vi.fn(),
  getContainerRecentStatus: vi.fn(),
  getContainerSummary: vi.fn(),
}));
vi.mock('@/services/stats', () => ({
  getStatsSummary: vi.fn(),
  connectStatsSummaryStream: vi.fn(() => ({
    pause: vi.fn(),
    resume: vi.fn(),
    disconnect: vi.fn(),
    isPaused: vi.fn().mockReturnValue(false),
  })),
}));
vi.mock('@/services/agent', () => ({ getAgents: vi.fn() }));
vi.mock('@/services/server', () => ({ getServer: vi.fn() }));
vi.mock('@/services/watcher', () => ({ getAllWatchers: vi.fn() }));
vi.mock('@/services/registry', () => ({ getAllRegistries: vi.fn() }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: vi.fn() }));
vi.mock('@/services/audit', () => ({ getAuditLog: vi.fn() }));
vi.mock('@/services/container-actions', () => ({
  updateContainer: (...args: unknown[]) => ui.updateContainer(...args),
  updateContainers: (...args: unknown[]) => ui.updateContainers(...args),
}));
vi.mock('@/utils/container-mapper', () => ({
  mapApiContainers: vi.fn((x: unknown) => x),
  mapApiContainer: vi.fn((x: unknown) => x),
}));

// Wraps the real composable so a test can drop the stat tiles and render a stat
// widget whose data is missing.
vi.mock('@/views/dashboard/useDashboardComputed', async () => {
  const actual = await vi.importActual<typeof import('@/views/dashboard/useDashboardComputed')>(
    '@/views/dashboard/useDashboardComputed',
  );
  return {
    ...actual,
    useDashboardComputed: (...args: Parameters<typeof actual.useDashboardComputed>) => {
      const result = actual.useDashboardComputed(...args);
      return ui.dropStats.value ? { ...result, stats: computed(() => []) } : result;
    },
  };
});

import { getAgents } from '@/services/agent';
import { getAuditLog } from '@/services/audit';
import {
  getAllContainers,
  getContainerRecentStatus,
  getContainerSummary,
} from '@/services/container';
import { getAllRegistries } from '@/services/registry';
import { getServer } from '@/services/server';
import { connectStatsSummaryStream, getStatsSummary } from '@/services/stats';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';
import { mapApiContainers } from '@/utils/container-mapper';

const mockGetAllContainers = getAllContainers as ReturnType<typeof vi.fn>;
const mockGetStatsSummary = getStatsSummary as ReturnType<typeof vi.fn>;
const mockConnectStats = connectStatsSummaryStream as ReturnType<typeof vi.fn>;
const mockGetRecentStatus = getContainerRecentStatus as ReturnType<typeof vi.fn>;
const mockGetSummary = getContainerSummary as ReturnType<typeof vi.fn>;
const mockMapApiContainers = mapApiContainers as ReturnType<typeof vi.fn>;

const mountedWrappers: VueWrapper[] = [];

function makeContainer(overrides: Partial<Container> = {}): Container {
  const id = overrides.id ?? 'c1';
  const name = overrides.name ?? 'nginx';
  return {
    id,
    identityKey: overrides.identityKey ?? `::local::${name}`,
    name,
    image: name,
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: '1.1.0',
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: 'minor',
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

function pendingStatuses(containers: Container[]): Record<string, string> {
  return Object.fromEntries(containers.map((container) => [container.name, 'pending']));
}

/** Queue the list the next dashboard fetch returns (consumed once, in order). */
function queueNextFetch(containers: Container[]) {
  mockGetAllContainers.mockResolvedValueOnce(containers);
  mockGetRecentStatus.mockResolvedValueOnce({ statuses: {}, statusesByIdentity: {} });
  mockMapApiContainers.mockReturnValueOnce(containers);
}

async function mountDashboard(containers: Container[] = [], statuses?: Record<string, string>) {
  mockGetAllContainers.mockResolvedValue(containers);
  mockGetRecentStatus.mockResolvedValue({
    statuses: statuses ?? pendingStatuses(containers),
    statusesByIdentity: {},
  });
  mockMapApiContainers.mockReturnValue(containers);
  const wrapper = mountWithPlugins(DashboardView, { global: { components: { DataTable } } });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

function editToggle(): HTMLButtonElement {
  const el = document.querySelector('[data-test="dashboard-edit-toggle"]');
  if (!(el instanceof HTMLButtonElement)) throw new Error('Missing edit toggle');
  return el;
}

function panelToggle(): HTMLButtonElement | null {
  return document.querySelector('[data-test="dashboard-widget-panel-toggle"]');
}

describe('DashboardView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    ui.isMobile.value = false;
    ui.windowNarrow.value = false;
    ui.dropStats.value = false;
    ui.updateContainer.mockResolvedValue({});
    ui.updateContainers.mockImplementation(async (ids: string[]) => ({
      message: 'ok',
      accepted: ids.map((containerId) => ({
        containerId,
        containerName: containerId,
        operationId: `op-${containerId}`,
      })),
      rejected: [],
    }));
    mockGetStatsSummary.mockResolvedValue({
      timestamp: '2026-04-30T00:00:00.000Z',
      watchedCount: 0,
      avgCpuPercent: 0,
      totalMemoryUsageBytes: 0,
      totalMemoryLimitBytes: 0,
      totalMemoryPercent: 0,
      topCpu: [],
      topMemory: [],
    });
    mockConnectStats.mockReturnValue({
      pause: vi.fn(),
      resume: vi.fn(),
      disconnect: vi.fn(),
      isPaused: vi.fn().mockReturnValue(false),
    });
    mockGetSummary.mockResolvedValue({
      containers: { total: 0, running: 0, stopped: 0 },
      security: { issues: 0 },
    });
    (getAgents as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getServer as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (getAllWatchers as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getAllRegistries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getAllTriggers as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getAuditLog as ReturnType<typeof vi.fn>).mockResolvedValue({ entries: [] });
    const { toasts, dismissToast } = useToast();
    for (const toast of [...toasts.value]) {
      dismissToast(toast.id);
    }
    localStorage.removeItem('dd-preferences');
    resetPreferences();
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    vi.useRealTimers();
  });

  describe('responsive grid and customize panel', () => {
    it.each([
      { mobile: true, narrow: true, margin: [10, 20] },
      { mobile: false, narrow: true, margin: [14, 18] },
      { mobile: false, narrow: false, margin: [16, 16] },
    ])('passes the $margin grid margin at mobile=$mobile narrow=$narrow', async (c) => {
      ui.isMobile.value = c.mobile;
      ui.windowNarrow.value = c.narrow;
      const wrapper = await mountDashboard();
      expect(wrapper.findComponent(DashboardGrid).props('margin')).toEqual(c.margin);
    });

    it('keeps the panel closed on mobile edit mode and opens, then closes it from the toggle, backdrop and close button', async () => {
      ui.isMobile.value = true;
      const wrapper = await mountDashboard();

      editToggle().click();
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(false);
      expect(panelToggle()).not.toBeNull();

      panelToggle()?.click();
      await flushPromises();
      const aside = wrapper.get('aside');
      expect(aside.classes()).toContain('fixed');
      expect(aside.attributes('style')).toContain('width: 100%');
      expect(aside.attributes('style')).toContain('max-width: 100%');
      expect(panelToggle()).toBeNull();

      await wrapper.get('div.fixed.inset-0').trigger('click');
      expect(wrapper.find('aside').exists()).toBe(false);

      panelToggle()?.click();
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(true);
      await wrapper.get('aside button[aria-label]').trigger('click');
      expect(wrapper.find('aside').exists()).toBe(false);
    });

    it('renders the sticky desktop panel without a backdrop', async () => {
      const wrapper = await mountDashboard();
      editToggle().click();
      await flushPromises();
      const aside = wrapper.get('aside');
      expect(aside.classes()).toContain('sticky');
      expect(aside.attributes('style')).not.toContain('max-width');
      expect(wrapper.find('div.fixed.inset-0').exists()).toBe(false);
    });

    it('leaves edit mode on Escape but ignores other keys and Escape outside edit mode', async () => {
      const wrapper = await mountDashboard();

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(false);

      editToggle().click();
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(true);

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(true);

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(wrapper.find('aside').exists()).toBe(false);
      expect(editToggle().getAttribute('data-test')).toBe('dashboard-edit-toggle');
      expect(panelToggle()).toBeNull();
    });
  });

  describe('widget events and stat tiles', () => {
    it('routes the widget open and view-all events', async () => {
      const wrapper = await mountDashboard([makeContainer()]);

      wrapper
        .findComponent(DashboardRecentUpdatesWidget)
        .vm.$emit('open-container', { id: 'c1', name: 'nginx' });
      expect(ui.routerPush).toHaveBeenLastCalledWith({
        path: '/containers',
        query: { containerIds: 'c1' },
      });

      wrapper.findComponent(DashboardSecurityOverviewWidget).vm.$emit('view-all');
      expect(ui.routerPush).toHaveBeenLastCalledWith('/security');

      wrapper.findComponent(DashboardResourceUsageWidget).vm.$emit('view-all');
      expect(ui.routerPush).toHaveBeenLastCalledWith('/containers');

      wrapper.findComponent(DashboardHostStatusWidget).vm.$emit('view-all');
      expect(ui.routerPush).toHaveBeenLastCalledWith('/servers');

      wrapper.findComponent(DashboardUpdateBreakdownWidget).vm.$emit('view-all');
      expect(ui.routerPush).toHaveBeenLastCalledWith({
        path: '/containers',
        query: { filterKind: 'any' },
      });
    });

    it('routes the recent activity widget events', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      editToggle().click();
      await flushPromises();
      const checkbox = wrapper
        .findAll('aside label')
        .find((label) => label.text().includes('Recent Activity'))
        ?.get('input');
      await checkbox?.setValue(true);
      await flushPromises();

      const activity = wrapper.findComponent(DashboardRecentActivityWidget);
      activity.vm.$emit('open-entry', { containerName: 'nginx' });
      expect(ui.routerPush).toHaveBeenLastCalledWith({
        path: '/audit',
        query: { container: 'nginx' },
      });
      activity.vm.$emit('view-all');
      expect(ui.routerPush).toHaveBeenLastCalledWith('/audit');
    });

    it('does not navigate when a stat tile is clicked in edit mode', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      editToggle().click();
      await flushPromises();
      ui.routerPush.mockClear();
      await wrapper.get('.stat-card').trigger('click');
      expect(ui.routerPush).not.toHaveBeenCalled();
    });

    it('renders a stat widget without data as an inert tile', async () => {
      ui.dropStats.value = true;
      const wrapper = await mountDashboard([makeContainer()]);
      const tile = wrapper.get('.stat-card');
      expect(tile.element.tagName).toBe('DIV');
      expect(tile.attributes('aria-label')).toBe(': ');
      expect(tile.find('[data-icon="dashboard"]').exists()).toBe(true);
      await tile.trigger('click');
      expect(ui.routerPush).not.toHaveBeenCalled();
    });

    it('falls back to an empty summary until stats arrive', async () => {
      mockGetStatsSummary.mockResolvedValue(null);
      const wrapper = await mountDashboard();
      expect(wrapper.findComponent(DashboardResourceUsageWidget).props('summary')).toMatchObject({
        timestamp: '',
        watchedCount: 0,
        topCpu: [],
      });
    });
  });

  describe('row key fallbacks', () => {
    it('reconciles rows that lack an id or identity key', async () => {
      vi.useFakeTimers();
      const containers = [
        makeContainer({ id: 'a', identityKey: '', name: 'alpha' }),
        makeContainer({ id: '', identityKey: 'kb', name: 'bravo' }),
        makeContainer({ id: '', identityKey: '', name: 'charlie' }),
        makeContainer({ id: 'd', identityKey: 'kd', name: 'delta' }),
        makeContainer({ id: '', identityKey: '', name: '', newTag: null, updateKind: null }),
      ];
      const wrapper = await mountDashboard(containers);
      queueNextFetch(containers.filter((c) => c.name !== 'delta'));
      const widget = wrapper.findComponent(DashboardRecentUpdatesWidget);
      widget.vm.$emit('confirm-update', containers[3]);
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();

      expect(wrapper.findComponent(DashboardRecentUpdatesWidget).props('pendingUpdatesCount')).toBe(
        3,
      );
      expect(
        wrapper
          .findComponent(DashboardRecentUpdatesWidget)
          .props('recentUpdates')
          .map((row: { name: string }) => row.name),
      ).toContain('delta');
    });
  });

  describe('operation SSE handling', () => {
    it('ignores operation events without a valid status', async () => {
      await mountDashboard([makeContainer()]);
      globalThis.dispatchEvent(
        new CustomEvent('dd:sse-update-operation-changed', { detail: { status: 'bogus' } }),
      );
      globalThis.dispatchEvent(new CustomEvent('dd:sse-update-operation-changed'));
      await flushPromises();
      expect(useOperationDisplayHold().heldOperations.value.size).toBe(0);
    });

    it.each([
      { label: 'container id', detail: { containerId: 'c1' } },
      { label: 'replacement container id', detail: { newContainerId: 'c1' } },
      { label: 'container name', detail: { containerName: 'nginx' } },
    ])('holds a running container resolved by its $label', async ({ detail }) => {
      await mountDashboard([makeContainer()]);
      globalThis.dispatchEvent(
        new CustomEvent('dd:sse-update-operation-changed', {
          detail: { operationId: 'op-1', status: 'in-progress', phase: 'pulling', ...detail },
        }),
      );
      await flushPromises();
      expect(useOperationDisplayHold().heldOperations.value.has('op-1')).toBe(true);
    });

    it('does not resolve a container for an unrelated operation target', async () => {
      await mountDashboard([makeContainer()]);
      globalThis.dispatchEvent(
        new CustomEvent('dd:sse-update-operation-changed', {
          detail: {
            operationId: 'op-x',
            containerId: 'other',
            newContainerId: 'other-new',
            containerName: 'other',
            status: 'in-progress',
            phase: 'pulling',
          },
        }),
      );
      await flushPromises();
      expect(useOperationDisplayHold().heldOperations.value.has('op-x')).toBe(false);
    });

    it.each(['dd:sse-update-applied', 'dd:sse-update-failed'])(
      'ignores a %s event with a missing or non-object payload',
      async (eventName) => {
        await mountDashboard([makeContainer()]);
        globalThis.dispatchEvent(new Event(eventName));
        globalThis.dispatchEvent(new CustomEvent(eventName, { detail: 'not-an-object' }));
        await flushPromises();
        expect(useOperationDisplayHold().heldOperations.value.size).toBe(0);
      },
    );

    it.each([
      { eventName: 'dd:sse-update-applied', detail: { containerId: 'c1', containerName: 'nginx' } },
      {
        eventName: 'dd:sse-update-failed',
        detail: { containerName: 'nginx', error: 'boom', rollbackReason: 'health check' },
      },
    ])('prunes the ghost row when a $eventName lifecycle event arrives', async (c) => {
      vi.useFakeTimers();
      const container = makeContainer();
      const wrapper = await mountDashboard([container]);
      queueNextFetch([]);
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update', container);
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();
      expect(wrapper.get('[data-widget-id="recent-updates"]').text()).toContain('Updating');

      globalThis.dispatchEvent(new CustomEvent(c.eventName, { detail: c.detail }));
      await nextTick();
      expect(wrapper.get('[data-widget-id="recent-updates"]').text()).not.toContain('Updating');
    });

    it('keeps tracked ghost rows when a terminal event names no container', async () => {
      vi.useFakeTimers();
      const container = makeContainer();
      const wrapper = await mountDashboard([container]);
      queueNextFetch([]);
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update', container);
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();
      expect(wrapper.get('[data-widget-id="recent-updates"]').text()).toContain('Updating');

      globalThis.dispatchEvent(new CustomEvent('dd:sse-update-applied', { detail: {} }));
      await nextTick();
      expect(wrapper.get('[data-widget-id="recent-updates"]').text()).toContain('Updating');
    });
  });

  describe('confirm update guards', () => {
    it('warns instead of confirming when the row is security-blocked without an eligibility blocker', async () => {
      const container = makeContainer();
      const wrapper = await mountDashboard([container]);
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update', {
        id: 'c1',
        name: 'nginx',
        blocked: true,
      });
      await flushPromises();
      const toast = useToast().toasts.value.find((entry) => entry.tone === 'warning');
      expect(toast?.title).toBe('Security blocked');
      expect(useConfirmDialog().current.value).toBeNull();
    });
  });

  describe('update all outcomes', () => {
    const twoPending = () => [
      makeContainer({ id: 'c-a', name: 'alpha' }),
      makeContainer({ id: 'c-b', name: 'bravo' }),
    ];

    async function runUpdateAll(wrapper: VueWrapper) {
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update-all');
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();
    }

    it('reports a single stale rejection as already up to date and skips unknown rejections', async () => {
      const containers = twoPending();
      ui.updateContainers.mockResolvedValue({
        message: 'ok',
        accepted: [{ containerId: 'c-b', containerName: 'bravo', operationId: 'op-b' }],
        rejected: [
          { containerId: 'ghost', containerName: 'ghost', statusCode: 409, message: 'whatever' },
          {
            containerId: 'c-a',
            containerName: 'alpha',
            statusCode: 409,
            message: 'No update available for this container',
          },
        ],
      });
      const wrapper = await mountDashboard(containers);
      await runUpdateAll(wrapper);

      const titles = useToast().toasts.value.map((toast) => toast.title);
      expect(titles).toContain('Already up to date: alpha');
      expect(titles.some((title) => title.includes('ghost'))).toBe(false);
      expect(wrapper.find('[data-test="dashboard-update-error"]').exists()).toBe(false);
    });

    it('reports several stale rejections as a count and surfaces only the first other rejection', async () => {
      const containers = [...twoPending(), makeContainer({ id: 'c-c', name: 'charlie' })];
      ui.updateContainers.mockResolvedValue({
        message: 'ok',
        accepted: [],
        rejected: [
          {
            containerId: 'c-a',
            containerName: 'alpha',
            statusCode: 409,
            message: 'No update available for this container',
          },
          {
            containerId: 'c-b',
            containerName: 'bravo',
            statusCode: 409,
            message: 'No update available for this container',
          },
          { containerId: 'c-c', containerName: 'charlie', statusCode: 500, message: 'first boom' },
          { containerId: 'c-c', containerName: 'charlie', statusCode: 500, message: 'second boom' },
        ],
      });
      const wrapper = await mountDashboard(containers);
      await runUpdateAll(wrapper);

      const toasts = useToast().toasts.value;
      expect(toasts.some((toast) => toast.tone === 'success')).toBe(false);
      expect(toasts.some((toast) => toast.title.includes('2'))).toBe(true);
      const error = wrapper.get('[data-test="dashboard-update-error"]');
      expect(error.text()).toContain('first boom');
      expect(error.text()).not.toContain('second boom');
    });

    it('keeps polling for a ghost row when a later update all is fully rejected', async () => {
      vi.useFakeTimers();
      const containers = twoPending();
      const wrapper = await mountDashboard(containers);
      queueNextFetch([containers[1]!]);
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update', containers[0]);
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();

      mockGetAllContainers.mockResolvedValue([containers[1]]);
      mockMapApiContainers.mockReturnValue([containers[1]]);
      ui.updateContainers.mockResolvedValue({
        message: 'ok',
        accepted: [],
        rejected: [{ containerId: 'c-b', containerName: 'bravo', statusCode: 500, message: 'no' }],
      });
      await runUpdateAll(wrapper);

      const callsBefore = mockGetAllContainers.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2_000);
      await flushPromises();
      expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });

  describe('pending update polling', () => {
    async function mountWithGhost(containers: Container[]) {
      vi.useFakeTimers();
      const wrapper = await mountDashboard(containers);
      queueNextFetch(containers.slice(1));
      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update', containers[0]);
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();
      return wrapper;
    }

    function deferFetch() {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockGetAllContainers.mockImplementationOnce(async () => {
        await gate;
        return [];
      });
      return release;
    }

    const containers = () => [
      makeContainer({ id: 'c-a', name: 'alpha' }),
      makeContainer({ id: 'c-b', name: 'bravo' }),
    ];

    it('skips a poll that fires while the previous poll is still in flight', async () => {
      const wrapper = await mountWithGhost(containers());
      const release = deferFetch();
      await vi.advanceTimersByTimeAsync(2_000);
      const inFlightCalls = mockGetAllContainers.mock.calls.length;

      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update-all');
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();
      const afterUpdateAll = mockGetAllContainers.mock.calls.length;

      await vi.advanceTimersByTimeAsync(2_000);
      expect(mockGetAllContainers.mock.calls.length).toBe(afterUpdateAll);
      expect(afterUpdateAll).toBeGreaterThanOrEqual(inFlightCalls);
      release();
      await flushPromises();
    });

    it('does not start a second timer when one is already scheduled as a poll finishes', async () => {
      const wrapper = await mountWithGhost(containers());
      const release = deferFetch();
      await vi.advanceTimersByTimeAsync(2_000);

      wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update-all');
      await flushPromises();
      await useConfirmDialog().accept();
      await flushPromises();

      release();
      await flushPromises();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });

    it('keeps the base poll interval while an update-all sequence is still visible', async () => {
      vi.useFakeTimers();
      const pending = containers();
      const wrapper = await mountDashboard(pending);
      await (async () => {
        wrapper.findComponent(DashboardRecentUpdatesWidget).vm.$emit('confirm-update-all');
        await flushPromises();
        await useConfirmDialog().accept();
        await flushPromises();
      })();

      const first = mockGetAllContainers.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2_000);
      await flushPromises();
      const second = mockGetAllContainers.mock.calls.length;
      expect(second).toBeGreaterThan(first);
      await vi.advanceTimersByTimeAsync(2_000);
      await flushPromises();
      expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(second);
    });
  });
});
