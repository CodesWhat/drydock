import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import { i18n } from '@/boot/i18n';
import type { Container } from '@/types/container';
import { useDashboardData } from '@/views/dashboard/useDashboardData';

const mocks = vi.hoisted(() => ({
  getAgents: vi.fn(),
  getAllContainers: vi.fn(),
  getContainerRecentStatus: vi.fn(),
  getAllRegistries: vi.fn(),
  getAllWatchers: vi.fn(),
  getAllTriggers: vi.fn(),
  getServer: vi.fn(),
  getStatsSummary: vi.fn(),
  connectStatsSummaryStream: vi.fn(),
  mapApiContainers: vi.fn(),
  mapApiContainer: vi.fn(),
  getApprovalSummary: vi.fn(),
}));

vi.mock('@/services/agent', () => ({ getAgents: mocks.getAgents }));
vi.mock('@/services/container', () => ({
  getAllContainers: mocks.getAllContainers,
  getContainerRecentStatus: mocks.getContainerRecentStatus,
}));
vi.mock('@/services/stats', () => ({
  getStatsSummary: mocks.getStatsSummary,
  connectStatsSummaryStream: mocks.connectStatsSummaryStream,
}));
vi.mock('@/services/registry', () => ({ getAllRegistries: mocks.getAllRegistries }));
vi.mock('@/services/server', () => ({ getServer: mocks.getServer }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: mocks.getAllTriggers }));
vi.mock('@/services/watcher', () => ({ getAllWatchers: mocks.getAllWatchers }));
vi.mock('@/utils/container-mapper', () => ({
  mapApiContainers: mocks.mapApiContainers,
  mapApiContainer: mocks.mapApiContainer,
}));
vi.mock('@/services/approval', () => ({ getApprovalSummary: mocks.getApprovalSummary }));

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    identityKey: '::local::nginx',
    name: 'nginx',
    image: 'nginx:latest',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

const mountedWrappers: VueWrapper[] = [];

async function mountDashboardData(config: Record<string, unknown> = {}) {
  let state: ReturnType<typeof useDashboardData> | undefined;
  const Harness = defineComponent({
    setup() {
      state = useDashboardData();
      return () => h('div');
    },
  });

  const wrapper = mount(Harness, { global: { config } });
  mountedWrappers.push(wrapper);
  await flushPromises();

  return { state: state as ReturnType<typeof useDashboardData>, wrapper };
}

function dispatchContainerEvent(type: string, detail: unknown) {
  globalThis.dispatchEvent(new CustomEvent(type, { detail }));
}

async function runDebouncedRefresh() {
  vi.advanceTimersByTime(1_000);
  await flushPromises();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useDashboardData mutation pins', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useRealTimers();
    vi.resetAllMocks();

    mocks.getAllContainers.mockResolvedValue([{ id: 'api-c1' }]);
    mocks.getAllTriggers.mockResolvedValue([]);
    mocks.getStatsSummary.mockResolvedValue(null);
    mocks.connectStatsSummaryStream.mockImplementation(() => ({
      pause: vi.fn(),
      resume: vi.fn(),
      disconnect: vi.fn(),
      isPaused: vi.fn().mockReturnValue(false),
    }));
    mocks.getServer.mockResolvedValue({ configuration: {} });
    mocks.getAgents.mockResolvedValue([]);
    mocks.getAllWatchers.mockResolvedValue([]);
    mocks.getAllRegistries.mockResolvedValue([]);
    mocks.getContainerRecentStatus.mockResolvedValue({ statuses: {}, statusesByIdentity: {} });
    mocks.getApprovalSummary.mockResolvedValue({ pending: 0, deferred: 0, decidedToday: 0 });
    mocks.mapApiContainers.mockReturnValue([]);
    mocks.mapApiContainer.mockImplementation((raw: Record<string, unknown>) =>
      makeContainer({
        id: raw.id as string,
        name: raw.name as string,
        status: raw.status === 'stopped' ? 'stopped' : 'running',
        bouncer: (raw.bouncer as Container['bouncer']) ?? 'safe',
      }),
    );
    Reflect.deleteProperty(document, 'visibilityState');
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    Reflect.deleteProperty(document, 'visibilityState');
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('recent status normalisation', () => {
    it('trims keys and drops the ones that are blank after trimming', async () => {
      mocks.getContainerRecentStatus.mockResolvedValue({
        statuses: { ' api ': 'failed', '   ': 'pending', '\tworker\n': 'updated' },
        statusesByIdentity: { '  ::local::cache  ': 'pending', '  ': 'failed' },
      });

      const { state } = await mountDashboardData();

      expect(state.recentStatusByContainer.value).toEqual({ api: 'failed', worker: 'updated' });
      expect(state.recentStatusByIdentity.value).toEqual({ '::local::cache': 'pending' });
    });

    it('ignores a non-empty array where a status map should be', async () => {
      mocks.getContainerRecentStatus.mockResolvedValue({
        statuses: ['updated', 'failed'],
        statusesByIdentity: ['pending'],
      });

      const { state } = await mountDashboardData();

      expect(state.recentStatusByContainer.value).toEqual({});
      expect(state.recentStatusByIdentity.value).toEqual({});
    });

    it('survives null and missing status maps without surfacing an error', async () => {
      mocks.getContainerRecentStatus.mockResolvedValue({ statuses: null });

      const { state } = await mountDashboardData();

      expect(state.error.value).toBeNull();
      expect(state.containerSummary.value).not.toBeNull();
      expect(state.recentStatusByContainer.value).toEqual({});
      expect(state.recentStatusByIdentity.value).toEqual({});
    });

    it('survives an empty status response object', async () => {
      mocks.getContainerRecentStatus.mockResolvedValue({});

      const { state } = await mountDashboardData();

      expect(state.error.value).toBeNull();
      expect(state.recentStatusByContainer.value).toEqual({});
      expect(state.recentStatusByIdentity.value).toEqual({});
    });

    it('survives a null or undefined status response', async () => {
      mocks.getContainerRecentStatus.mockResolvedValue(null);
      const first = await mountDashboardData();
      expect(first.state.error.value).toBeNull();
      expect(first.state.recentStatusByContainer.value).toEqual({});

      mocks.getContainerRecentStatus.mockResolvedValue(undefined);
      await first.state.fetchDashboardData();
      expect(first.state.error.value).toBeNull();
      expect(first.state.recentStatusByIdentity.value).toEqual({});
    });
  });

  describe('maintenance window detection', () => {
    it('does not start the countdown timer for a blank or whitespace-only window', async () => {
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      mocks.getAllWatchers.mockResolvedValue([
        { configuration: { maintenanceWindow: '   ' } },
        { config: { maintenancewindow: '' } },
        { configuration: { maintenanceWindow: 42 } },
      ]);

      await mountDashboardData();

      expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
    });

    it('starts the countdown timer for a padded real window', async () => {
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      mocks.getAllWatchers.mockResolvedValue([
        { configuration: { maintenanceWindow: '  Sun 02:00-03:00 UTC  ' } },
      ]);

      await mountDashboardData();

      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
    });
  });

  describe('container summary', () => {
    it('counts unsafe and blocked containers as issues and splits running from stopped', async () => {
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: 'a', name: 'a', bouncer: 'safe', status: 'running' }),
        makeContainer({ id: 'b', name: 'b', bouncer: 'unsafe', status: 'running' }),
        makeContainer({ id: 'c', name: 'c', bouncer: 'blocked', status: 'stopped' }),
        makeContainer({ id: 'd', name: 'd', bouncer: 'safe', status: 'stopped' }),
        makeContainer({ id: 'e', name: 'e', bouncer: 'safe', status: 'running' }),
      ]);

      const { state } = await mountDashboardData();

      expect(state.containerSummary.value).toEqual({
        containers: { total: 5, running: 3, stopped: 2 },
        security: { issues: 2 },
      });
    });

    it('counts a lone unsafe container', async () => {
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: 'a', name: 'a', bouncer: 'safe' }),
        makeContainer({ id: 'b', name: 'b', bouncer: 'unsafe' }),
      ]);

      const { state } = await mountDashboardData();

      expect(state.containerSummary.value?.security.issues).toBe(1);
    });

    it('counts a lone blocked container', async () => {
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: 'a', name: 'a', bouncer: 'safe' }),
        makeContainer({ id: 'b', name: 'b', bouncer: 'blocked' }),
      ]);

      const { state } = await mountDashboardData();

      expect(state.containerSummary.value?.security.issues).toBe(1);
    });

    it('reports zero issues when every container is safe', async () => {
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: 'a', name: 'a', bouncer: 'safe' }),
        makeContainer({ id: 'b', name: 'b', bouncer: 'safe' }),
      ]);

      const { state } = await mountDashboardData();

      expect(state.containerSummary.value?.security.issues).toBe(0);
    });
  });

  describe('background refresh failures', () => {
    async function mountEmpty() {
      const mounted = await mountDashboardData();
      expect(mounted.state.containers.value).toEqual([]);
      expect(mounted.state.watchers.value).toEqual([]);
      expect(mounted.state.registries.value).toEqual([]);
      expect(mounted.state.agents.value).toEqual([]);
      return mounted;
    }

    it('keeps showing a dashboard whose only rendered data is the server info', async () => {
      const { state } = await mountEmpty();
      state.containerSummary.value = null;
      state.serverInfo.value = { configuration: {} } as never;
      mocks.getAllContainers.mockRejectedValue(new Error('offline'));

      await state.fetchDashboardData({ background: true });

      expect(state.error.value).toBeNull();
    });

    it('keeps showing a dashboard whose only rendered data is the container summary', async () => {
      const { state } = await mountEmpty();
      state.serverInfo.value = null;
      expect(state.containerSummary.value).not.toBeNull();
      mocks.getAllContainers.mockRejectedValue(new Error('offline'));

      await state.fetchDashboardData({ background: true });

      expect(state.error.value).toBeNull();
    });

    it('shows the error when a background refresh fails before anything rendered', async () => {
      const { state } = await mountEmpty();
      state.serverInfo.value = null;
      state.containerSummary.value = null;
      mocks.getAllContainers.mockRejectedValue(new Error('offline'));

      await state.fetchDashboardData({ background: true });

      expect(state.error.value).toBe('offline');
    });
  });

  describe('loading and error flags', () => {
    it('starts in the loading state until the first fetch settles', async () => {
      const pending = deferred<unknown[]>();
      mocks.getAllContainers.mockReturnValue(pending.promise);

      const { state } = await mountDashboardData();
      expect(state.loading.value).toBe(true);

      pending.resolve([]);
      await flushPromises();
      expect(state.loading.value).toBe(false);
    });

    it('falls back to the localized load-failure message for a rejection without a message', async () => {
      mocks.getAllContainers.mockRejectedValue({ status: 500 });

      const { state } = await mountDashboardData();

      const expected = i18n.global.t('dashboardView.dataLoadFailed');
      expect(expected).not.toBe('');
      expect(state.error.value).toBe(expected);
    });

    it('raises loading and clears the previous error for a foreground fetch, then lowers loading', async () => {
      const { state } = await mountDashboardData();
      state.error.value = 'stale error';
      const pending = deferred<unknown[]>();
      mocks.getAllContainers.mockReturnValue(pending.promise);

      const fetching = state.fetchDashboardData();

      expect(state.loading.value).toBe(true);
      expect(state.error.value).toBeNull();

      pending.resolve([{ id: 'api-c1' }]);
      await fetching;

      expect(state.loading.value).toBe(false);
    });

    it('leaves loading and the error alone while a background fetch is in flight and after it ends', async () => {
      const { state } = await mountDashboardData();
      state.error.value = 'stale error';
      state.loading.value = true;
      const pending = deferred<unknown[]>();
      mocks.getAllContainers.mockReturnValue(pending.promise);

      const fetching = state.fetchDashboardData({ background: true });

      expect(state.loading.value).toBe(true);
      expect(state.error.value).toBe('stale error');

      pending.resolve([{ id: 'api-c1' }]);
      await fetching;

      expect(state.loading.value).toBe(true);
    });

    it('does not raise loading for a background fetch that started from idle', async () => {
      const { state } = await mountDashboardData();
      expect(state.loading.value).toBe(false);
      const pending = deferred<unknown[]>();
      mocks.getAllContainers.mockReturnValue(pending.promise);

      const fetching = state.fetchDashboardData({ background: true });
      expect(state.loading.value).toBe(false);

      pending.resolve([]);
      await fetching;
    });
  });

  describe('static endpoint TTL', () => {
    it('keeps cached watchers, registries, triggers, agents and server info on a fresh skip refresh', async () => {
      mocks.getServer.mockResolvedValue({ configuration: { v: 1 } });
      mocks.getAgents.mockResolvedValue([{ name: 'a1' }]);
      mocks.getAllWatchers.mockResolvedValue([{ name: 'w1' }]);
      mocks.getAllRegistries.mockResolvedValue([{ name: 'r1' }]);
      mocks.getAllTriggers.mockResolvedValue([{ name: 't1' }]);
      const { state } = await mountDashboardData();

      mocks.getServer.mockResolvedValue({ configuration: { v: 2 } });
      mocks.getAgents.mockResolvedValue([]);
      mocks.getAllWatchers.mockResolvedValue([]);
      mocks.getAllRegistries.mockResolvedValue([]);
      mocks.getAllTriggers.mockResolvedValue([]);
      await state.fetchDashboardData({ background: true, skipStaticIfFresh: true });

      expect(mocks.getServer).toHaveBeenCalledTimes(1);
      expect(mocks.getAllContainers).toHaveBeenCalledTimes(2);
      expect(state.serverInfo.value).toEqual({ configuration: { v: 1 } });
      expect(state.agents.value).toEqual([{ name: 'a1' }]);
      expect(state.watchers.value).toEqual([{ name: 'w1' }]);
      expect(state.registries.value).toEqual([{ name: 'r1' }]);
      expect(state.triggers.value).toEqual([{ name: 't1' }]);
    });

    it('refetches the static endpoints on a plain background refresh even when they are fresh', async () => {
      mocks.getAllWatchers.mockResolvedValue([{ name: 'w1' }]);
      const { state } = await mountDashboardData();

      mocks.getAllWatchers.mockResolvedValue([{ name: 'w2' }]);
      await state.fetchDashboardData({ background: true });

      expect(mocks.getServer).toHaveBeenCalledTimes(2);
      expect(state.watchers.value).toEqual([{ name: 'w2' }]);
    });

    it('keeps the last triggers when only the triggers endpoint fails', async () => {
      mocks.getAllTriggers.mockResolvedValue([{ name: 't1' }]);
      const { state } = await mountDashboardData();

      mocks.getAllTriggers.mockRejectedValue(new Error('forbidden'));
      await state.fetchDashboardData();

      expect(state.error.value).toBeNull();
      expect(state.triggers.value).toEqual([{ name: 't1' }]);
    });

    it('treats a fetch at time zero as never fetched, so a skip refresh still loads static data', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const { state } = await mountDashboardData();
      expect(mocks.getServer).toHaveBeenCalledTimes(1);

      vi.setSystemTime(10_000);
      await state.fetchDashboardData({ background: true, skipStaticIfFresh: true });

      expect(mocks.getServer).toHaveBeenCalledTimes(2);
    });

    it('expires the TTL exactly 30s after the last real static fetch, not after a skipped one', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const { state } = await mountDashboardData();
      expect(mocks.getServer).toHaveBeenCalledTimes(1);

      vi.setSystemTime(21_000);
      await state.fetchDashboardData({ background: true, skipStaticIfFresh: true });
      expect(mocks.getServer).toHaveBeenCalledTimes(1);

      vi.setSystemTime(30_999);
      await state.fetchDashboardData({ background: true, skipStaticIfFresh: true });
      expect(mocks.getServer).toHaveBeenCalledTimes(1);

      vi.setSystemTime(31_000);
      await state.fetchDashboardData({ background: true, skipStaticIfFresh: true });
      expect(mocks.getServer).toHaveBeenCalledTimes(2);
    });
  });

  describe('realtime refresh modes', () => {
    it('lets a reconnect refresh ride the static TTL but a resync refresh refetch everything', async () => {
      vi.useFakeTimers();
      await mountDashboardData();
      expect(mocks.getServer).toHaveBeenCalledTimes(1);
      mocks.getAllContainers.mockClear();

      dispatchContainerEvent('dd:sse-connected', undefined);
      await runDebouncedRefresh();

      expect(mocks.getAllContainers).toHaveBeenCalledTimes(1);
      expect(mocks.getServer).toHaveBeenCalledTimes(1);

      dispatchContainerEvent('dd:sse-resync-required', { reason: 'boot-mismatch' });
      await runDebouncedRefresh();

      expect(mocks.getAllContainers).toHaveBeenCalledTimes(2);
      expect(mocks.getServer).toHaveBeenCalledTimes(2);
    });
  });

  describe('reconnect refresh', () => {
    it('refreshes in the background so the page does not flash its loading state', async () => {
      vi.useFakeTimers();
      const { state } = await mountDashboardData();
      expect(state.loading.value).toBe(false);
      const pending = deferred<unknown[]>();
      mocks.getAllContainers.mockReturnValue(pending.promise);
      state.error.value = 'earlier error';

      dispatchContainerEvent('dd:sse-connected', undefined);
      vi.advanceTimersByTime(1_000);
      await flushPromises();

      expect(mocks.getAllContainers).toHaveBeenCalledTimes(2);
      expect(state.loading.value).toBe(false);
      expect(state.error.value).toBe('earlier error');

      pending.resolve([]);
      await flushPromises();
    });
  });

  describe('granular container events', () => {
    const nginx = () => makeContainer({ id: 'c1', name: 'nginx' });
    const redis = () => makeContainer({ id: 'c2', name: 'redis' });

    async function mountWithTwo() {
      vi.useFakeTimers();
      mocks.mapApiContainers.mockReturnValue([nginx(), redis()]);
      const mounted = await mountDashboardData();
      mocks.getAllContainers.mockClear();
      return mounted;
    }

    async function expectNoRefetch() {
      await runDebouncedRefresh();
      expect(mocks.getAllContainers).not.toHaveBeenCalled();
    }

    async function expectRefetch() {
      await runDebouncedRefresh();
      expect(mocks.getAllContainers).toHaveBeenCalledTimes(1);
    }

    it('removes a container matched by id alone', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-removed', { id: 'c1' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c2']);
      expect(state.containerSummary.value?.containers.total).toBe(1);
      await expectNoRefetch();
    });

    it('removes a container matched by name alone', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-removed', { name: 'redis' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c1']);
      await expectNoRefetch();
    });

    it('matches on the id even when the name in the event differs', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-removed', { id: 'c1', name: 'renamed' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c2']);
    });

    it('matches on the name even when the id in the event differs', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-removed', { id: 'unknown', name: 'redis' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c1']);
    });

    it('does not match an empty event id against a container with an empty id', async () => {
      vi.useFakeTimers();
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: '', name: 'ghost' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ]);
      const { state } = await mountDashboardData();

      dispatchContainerEvent('dd:sse-container-removed', { id: '', name: 'other' });

      expect(state.containers.value.map((c) => c.name)).toEqual(['ghost', 'redis']);
    });

    it('does not match an empty event name against a container with an empty name', async () => {
      vi.useFakeTimers();
      mocks.mapApiContainers.mockReturnValue([
        makeContainer({ id: 'c3', name: '' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ]);
      const { state } = await mountDashboardData();

      dispatchContainerEvent('dd:sse-container-removed', { id: 'unknown', name: '' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c3', 'c2']);
    });

    it('adds a container that only carries an id', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-added', { id: 'c9' });

      expect(state.containers.value.map((c) => c.id)).toEqual(['c1', 'c2', 'c9']);
      await expectNoRefetch();
    });

    it('adds a container that only carries a name', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-added', { name: 'solo' });

      expect(state.containers.value.map((c) => c.name)).toEqual(['nginx', 'redis', 'solo']);
      await expectNoRefetch();
    });

    it('falls back to a full refresh when the id is not a string and there is no name', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-added', { id: 123 });

      expect(state.containers.value).toHaveLength(2);
      await expectRefetch();
    });

    it('falls back to a full refresh when the name is not a string and there is no id', async () => {
      const { state } = await mountWithTwo();

      dispatchContainerEvent('dd:sse-container-added', { name: 456 });

      expect(state.containers.value).toHaveLength(2);
      await expectRefetch();
    });

    it('updates a matched container in place and recomputes the summary', async () => {
      const { state } = await mountWithTwo();
      const original = state.containers.value[1];

      dispatchContainerEvent('dd:sse-container-updated', {
        id: 'c2',
        name: 'redis',
        status: 'stopped',
        bouncer: 'blocked',
      });

      expect(state.containers.value).toHaveLength(2);
      expect(state.containers.value[1]).toBe(original);
      expect(state.containers.value[1]?.status).toBe('stopped');
      expect(state.containerSummary.value).toEqual({
        containers: { total: 2, running: 1, stopped: 1 },
        security: { issues: 1 },
      });
    });

    it('falls back to a full refresh when mapping the event payload throws', async () => {
      const { state } = await mountWithTwo();
      mocks.mapApiContainer.mockImplementation(() => {
        throw new Error('bad payload');
      });

      dispatchContainerEvent('dd:sse-container-added', { id: 'c9', name: 'broken' });

      expect(state.containers.value).toHaveLength(2);
      await expectRefetch();
    });
  });

  describe('stats summary start-up', () => {
    it('logs the message of a failed initial summary fetch, and a default for non-errors', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
      mocks.getStatsSummary.mockRejectedValueOnce(new Error('summary down'));
      await mountDashboardData();
      expect(debugSpy).toHaveBeenCalledWith('summary down');

      debugSpy.mockClear();
      mocks.getStatsSummary.mockRejectedValueOnce('plain string');
      await mountDashboardData();
      expect(debugSpy).toHaveBeenCalledWith('Failed to fetch stats summary');

      debugSpy.mockClear();
      mocks.getStatsSummary.mockRejectedValueOnce(null);
      await mountDashboardData();
      expect(debugSpy).toHaveBeenCalledWith('Failed to fetch stats summary');
    });
  });

  describe('unmounting', () => {
    function setVisibility(state: DocumentVisibilityState) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }

    it('stops reacting to page visibility once unmounted', async () => {
      const controller = {
        pause: vi.fn(),
        resume: vi.fn(),
        disconnect: vi.fn(),
        isPaused: vi.fn().mockReturnValue(false),
      };
      mocks.connectStatsSummaryStream.mockImplementation(() => controller);
      const { wrapper } = await mountDashboardData();

      setVisibility('hidden');
      expect(controller.pause).toHaveBeenCalledTimes(1);

      wrapper.unmount();
      expect(controller.disconnect).toHaveBeenCalledTimes(1);

      setVisibility('hidden');
      setVisibility('visible');
      expect(controller.pause).toHaveBeenCalledTimes(1);
      expect(controller.resume).not.toHaveBeenCalled();
    });

    it('unmounts cleanly when mounting failed before the stream and watch were created', async () => {
      const errorHandler = vi.fn();
      const realAdd = document.addEventListener.bind(document);
      vi.spyOn(document, 'addEventListener').mockImplementation(((
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (type === 'visibilitychange') {
          throw new Error('mount failed');
        }
        realAdd(type, listener, options);
      }) as typeof document.addEventListener);

      const { wrapper } = await mountDashboardData({ errorHandler });
      expect(errorHandler).toHaveBeenCalledTimes(1);

      wrapper.unmount();

      expect(errorHandler).toHaveBeenCalledTimes(1);
    });
  });
});
