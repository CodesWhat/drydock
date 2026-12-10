import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { getAgentRoster, getAgents } from '@/services/agent';
import { getAllWatchers, refreshWatcherInventory } from '@/services/watcher';
import { useFleetHealth } from '@/views/containers/useFleetHealth';

vi.mock('@/services/agent', () => ({ getAgents: vi.fn(), getAgentRoster: vi.fn() }));
vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
  refreshWatcherInventory: vi.fn(),
}));

const key = (name?: string) => JSON.stringify(name ? ['agent', name] : ['local']);
const watcher = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  type: 'docker',
  configuration: {},
  metadata: { inventoryRefreshSupported: true },
  ...overrides,
});
const agent = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  host: '127.0.0.1',
  connected: true,
  containers: { total: 2, running: 2, stopped: 0 },
  lastSeen: '2026-09-08T20:00:00Z',
  ...overrides,
});
const refreshResult = (overrides = {}) => ({
  context: { origin: 'inventory', operationId: 'op', source: { type: 'docker', name: 'x' } },
  authoritative: true,
  containers: [],
  removedIds: [],
  errors: [],
  ...overrides,
});

const wrappers: ReturnType<typeof mount>[] = [];
function harness(options: { inventoryAvailable?: boolean; containers?: unknown[] } = {}) {
  const input = {
    containers: ref(options.containers ?? [{ id: 'a' }, { id: 'c' }, { id: 'b', agent: 'edge' }]),
    inventoryAvailable: ref(options.inventoryAvailable ?? true),
    busy: ref(false),
    loadContainers: vi.fn().mockResolvedValue(undefined),
  };
  let health!: ReturnType<typeof useFleetHealth>;
  const initial: Record<string, unknown> = {};
  const wrapper = mount(
    defineComponent({
      setup() {
        health = useFleetHealth(input as never);
        initial.loading = health.loading.value;
        initial.agentError = health.agentError.value;
        initial.rosterError = health.rosterError.value;
        initial.watcherError = health.watcherError.value;
        return () => null;
      },
    }),
  );
  wrappers.push(wrapper);
  return { input, health, wrapper, initial };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(getAgents).mockReset().mockResolvedValue([]);
  vi.mocked(getAgentRoster).mockReset().mockResolvedValue([]);
  vi.mocked(getAllWatchers)
    .mockReset()
    .mockResolvedValue([watcher('local') as never]);
  vi.mocked(refreshWatcherInventory)
    .mockReset()
    .mockResolvedValue(refreshResult() as never);
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

describe('useFleetHealth mutation guards', () => {
  test('starts with no errors and not loading, then loads', async () => {
    const roster = deferred<never[]>();
    vi.mocked(getAgentRoster).mockReturnValue(roster.promise as never);
    const { health, initial } = harness();
    expect(initial).toEqual({
      loading: false,
      agentError: false,
      rosterError: false,
      watcherError: false,
    });
    expect(health.loading.value).toBe(true);
    expect(health.agentError.value).toBe(false);
    expect(health.rosterError.value).toBe(false);
    expect(health.watcherError.value).toBe(false);
    roster.resolve([]);
    await flushPromises();
    expect(health.loading.value).toBe(false);
  });

  test('lastSeen is kept only when it is a string', async () => {
    vi.mocked(getAgents).mockResolvedValue([
      agent('edge'),
      agent('odd', { lastSeen: 12345 }),
      agent('none', { lastSeen: undefined }),
    ] as never);
    vi.mocked(getAgentRoster).mockResolvedValue([
      { name: 'edge' },
      { name: 'odd' },
      { name: 'none' },
    ] as never);
    const { health } = harness();
    await flushPromises();
    const byName = (name: string) => health.rows.value.find((row) => row.agent === name)!;
    expect(byName('edge').lastSeen).toBe('2026-09-08T20:00:00Z');
    expect(byName('odd').lastSeen).toBeUndefined();
    expect(byName('none').lastSeen).toBeUndefined();
  });

  test('lastKnown is false for a roster-only agent and true for a disconnected one', async () => {
    vi.mocked(getAgents).mockResolvedValue([
      agent('up'),
      agent('down', { connected: false }),
    ] as never);
    vi.mocked(getAgentRoster).mockResolvedValue([
      { name: 'up' },
      { name: 'down' },
      { name: 'ghost' },
    ] as never);
    const { health } = harness();
    await flushPromises();
    const byName = (name: string) => health.rows.value.find((row) => row.agent === name)!;
    expect(byName('up').lastKnown).toBe(false);
    expect(byName('down').lastKnown).toBe(true);
    expect(byName('ghost').lastKnown).toBe(false);
    expect(byName('ghost').status).toBe('unavailable');
  });

  test('local row counts only local containers when the inventory is available', async () => {
    const { health } = harness({ inventoryAvailable: true });
    await flushPromises();
    const local = health.rows.value.find((row) => row.key === key())!;
    expect(local.total).toBe(2);
    expect(local.lastKnown).toBe(false);
  });

  test('has no local row when every watcher belongs to an agent', async () => {
    vi.mocked(getAgents).mockResolvedValue([agent('edge')] as never);
    vi.mocked(getAgentRoster).mockResolvedValue([{ name: 'edge' }] as never);
    vi.mocked(getAllWatchers).mockResolvedValue([watcher('w-edge', { agent: 'edge' })] as never);
    const { health } = harness();
    await flushPromises();
    expect(health.rows.value.map((row) => row.key)).toEqual([key('edge')]);
  });

  test('local row has no total and is lastKnown when the inventory is unavailable', async () => {
    const { health } = harness({ inventoryAvailable: false });
    await flushPromises();
    const local = health.rows.value.find((row) => row.key === key())!;
    expect(local.total).toBeUndefined();
    expect(local.lastKnown).toBe(true);
  });

  test('non-docker watchers do not make a row refreshable or unsupported', async () => {
    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('docker-one'),
      watcher('other', { type: 'other', metadata: {} }),
    ] as never);
    const { health } = harness();
    await flushPromises();
    const local = health.rows.value.find((row) => row.key === key())!;
    expect(local.watchers).toHaveLength(2);
    expect(local.supported).toBe(true);
    expect(local.canRefresh).toBe(true);
  });

  test('a row with only non-docker watchers is not supported', async () => {
    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('other', { type: 'other', metadata: { inventoryRefreshSupported: true } }),
    ] as never);
    const { health } = harness();
    await flushPromises();
    const local = health.rows.value.find((row) => row.key === key())!;
    expect(local.supported).toBe(false);
    expect(local.canRefresh).toBe(false);
  });

  test('every docker watcher must support refresh, and missing metadata is unsupported', async () => {
    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('one'),
      watcher('two', { metadata: { inventoryRefreshSupported: false } }),
    ] as never);
    const { health } = harness();
    await flushPromises();
    expect(health.rows.value.find((row) => row.key === key())!.supported).toBe(false);

    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('one'),
      watcher('bare', { metadata: undefined }),
    ] as never);
    await health.load();
    expect(health.rows.value.find((row) => row.key === key())!.supported).toBe(false);
  });

  test('canRefresh needs a configured or connected source', async () => {
    vi.mocked(getAgents).mockResolvedValue([
      agent('up'),
      agent('down', { connected: false }),
    ] as never);
    vi.mocked(getAgentRoster).mockResolvedValue([
      { name: 'up' },
      { name: 'down' },
      { name: 'ghost' },
    ] as never);
    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('local'),
      watcher('w-up', { agent: 'up' }),
      watcher('w-down', { agent: 'down' }),
      watcher('w-ghost', { agent: 'ghost' }),
    ] as never);
    const { health } = harness();
    await flushPromises();
    const refreshable = (name?: string) =>
      health.rows.value.find((row) => row.key === key(name))!.canRefresh;
    expect(refreshable()).toBe(true);
    expect(refreshable('up')).toBe(true);
    expect(refreshable('down')).toBe(false);
    expect(refreshable('ghost')).toBe(false);
  });

  test('refresh sends only docker watchers of the row', async () => {
    vi.mocked(getAllWatchers).mockResolvedValue([
      watcher('docker-one'),
      watcher('other', { type: 'other' }),
    ] as never);
    const { health, input } = harness();
    await flushPromises();
    await health.refresh(key());
    expect(refreshWatcherInventory).toHaveBeenCalledTimes(1);
    expect(refreshWatcherInventory).toHaveBeenCalledWith({
      id: 'docker-one',
      type: 'docker',
      name: 'docker-one',
      agent: undefined,
    });
    expect(input.loadContainers).toHaveBeenCalledTimes(1);
  });

  test('refresh ignores a key that is not refreshable', async () => {
    const { health, input } = harness();
    await flushPromises();
    await health.refresh(key('missing'));
    expect(refreshWatcherInventory).not.toHaveBeenCalled();
    expect(input.loadContainers).not.toHaveBeenCalled();
    expect(health.refreshing.value).toBeNull();
  });

  test('outcome is complete only for an authoritative result without errors', async () => {
    const { health } = harness();
    await flushPromises();

    await health.refresh(key());
    expect(health.outcomes.value[key()]!.complete).toBe(true);
    expect(health.refreshing.value).toBeNull();

    vi.mocked(refreshWatcherInventory).mockResolvedValue(
      refreshResult({ authoritative: false }) as never,
    );
    await health.refresh(key());
    expect(health.outcomes.value[key()]!.complete).toBe(false);

    vi.mocked(refreshWatcherInventory).mockResolvedValue(
      refreshResult({ errors: [{ phase: 'list', message: 'boom' }] }) as never,
    );
    await health.refresh(key());
    expect(health.outcomes.value[key()]!.complete).toBe(false);

    vi.mocked(refreshWatcherInventory).mockRejectedValue(new Error('down'));
    await health.refresh(key());
    const outcome = health.outcomes.value[key()]!;
    expect(outcome.complete).toBe(false);
    expect(outcome.results[0]!.errors).toEqual([{ phase: 'request', message: 'down' }]);
  });

  test.each(['dd:sse-agent-status-changed', 'dd:sse-connected', 'dd:sse-resync-required'])(
    'reloads when %s is dispatched and stops after unmount',
    async (name) => {
      const { wrapper } = harness();
      await flushPromises();
      expect(getAgents).toHaveBeenCalledTimes(1);
      globalThis.dispatchEvent(new Event(name));
      await flushPromises();
      expect(getAgents).toHaveBeenCalledTimes(2);
      wrapper.unmount();
      globalThis.dispatchEvent(new Event(name));
      await flushPromises();
      expect(getAgents).toHaveBeenCalledTimes(2);
    },
  );

  test('an event during a load queues exactly one trailing reload', async () => {
    const first = deferred<never[]>();
    vi.mocked(getAgentRoster).mockReturnValueOnce(first.promise as never);
    harness();
    globalThis.dispatchEvent(new Event('dd:sse-connected'));
    globalThis.dispatchEvent(new Event('dd:sse-connected'));
    expect(getAgents).toHaveBeenCalledTimes(1);
    first.resolve([]);
    await flushPromises();
    expect(getAgents).toHaveBeenCalledTimes(2);
  });
});
