import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { useContainerLogs } from '@/views/containers/useContainerLogs';

const mocks = vi.hoisted(() => ({
  getContainerLogs: vi.fn(),
}));

vi.mock('@/services/container', () => ({
  getContainerLogs: mocks.getContainerLogs,
}));

const mountedWrappers: VueWrapper[] = [];

async function mountLogs(containerIdMap: Record<string, string>) {
  let composable!: ReturnType<typeof useContainerLogs>;
  const Harness = defineComponent({
    setup() {
      composable = useContainerLogs({
        activeDetailTab: ref('logs'),
        containerIdMap: ref(containerIdMap),
        selectedContainer: ref(null),
      });
      return () => h('div');
    },
  });
  mountedWrappers.push(mount(Harness));
  await flushPromises();
  return composable;
}

describe('useContainerLogs (mutation pins)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getContainerLogs.mockResolvedValue({ logs: 'line-1\nline-2' });
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
  });

  it('falls back to the aliased id when the target id is an empty string', async () => {
    const logs = await mountLogs({ web: 'container-1' });

    await logs.loadContainerLogs({ id: '', name: 'web' });

    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerLogs).toHaveBeenCalledWith('container-1', 100);
  });

  it('ignores a non-string target id', async () => {
    const logs = await mountLogs({ web: 'container-1' });

    await logs.loadContainerLogs({ id: 5 as unknown as string, name: 'web' });

    expect(mocks.getContainerLogs).toHaveBeenCalledWith('container-1', 100);
  });

  it('keys the cache by the container id when the name maps to a different container', async () => {
    const logs = await mountLogs({ web: 'other-container', 'container-1': 'container-1' });

    await logs.loadContainerLogs({ id: 'container-1', name: 'web' });
    expect(mocks.getContainerLogs).toHaveBeenCalledWith('container-1', 100);

    // The entry is stored under the id, so a string lookup by id is already cached.
    expect(logs.getContainerLogs('container-1')).toEqual(['line-1', 'line-2']);
    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
    // The name was not used as the key.
    expect(logs.getContainerLogs('web')).toEqual(['Loading logs...']);
  });

  it('keys the cache by the name when the name maps to the same container as the id', async () => {
    const logs = await mountLogs({ web: 'container-1' });

    await logs.loadContainerLogs({ id: 'container-1', name: 'web' });

    expect(logs.getContainerLogs('web')).toEqual(['line-1', 'line-2']);
    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by the id when the name has no alias', async () => {
    const logs = await mountLogs({ 'container-1': 'container-1' });

    await logs.loadContainerLogs({ id: 'container-1', name: 'unmapped' });

    expect(logs.getContainerLogs('container-1')).toEqual(['line-1', 'line-2']);
    expect(logs.getContainerLogs('unmapped')).toEqual(['Loading logs...']);
    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
  });

  it('treats a non-string name as no name at all', async () => {
    const logs = await mountLogs({ '42': 'container-1', 'container-1': 'container-1' });

    await logs.loadContainerLogs({ id: 'container-1', name: 42 as unknown as string });

    expect(logs.getContainerLogs('container-1')).toEqual(['line-1', 'line-2']);
    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
  });

  it('does not alias a missing name onto an unrelated map entry', async () => {
    const logs = await mountLogs({ 'Stryker was here!': 'container-9' });

    await logs.loadContainerLogs({ id: undefined, name: undefined } as never);

    expect(mocks.getContainerLogs).not.toHaveBeenCalled();
    expect(logs.getContainerLogs({ id: undefined, name: undefined } as never)).toEqual([
      'Loading logs...',
    ]);
    expect(mocks.getContainerLogs).not.toHaveBeenCalled();
  });

  it('shows the empty-logs message when the service resolves without a result', async () => {
    mocks.getContainerLogs.mockResolvedValue(undefined);
    const logs = await mountLogs({ web: 'container-1' });

    await logs.loadContainerLogs('web');

    expect(logs.getContainerLogs('web')).toEqual(['No logs available for this container']);
  });

  it('shows the empty-logs message when the logs string is empty', async () => {
    mocks.getContainerLogs.mockResolvedValue({ logs: '' });
    const logs = await mountLogs({ web: 'container-1' });

    await logs.loadContainerLogs('web');

    expect(logs.getContainerLogs('web')).toEqual(['No logs available for this container']);
  });

  it('caches the load-failed message when the request rejects', async () => {
    mocks.getContainerLogs.mockRejectedValue(new Error('boom'));
    const logs = await mountLogs({ web: 'container-1' });

    await expect(logs.loadContainerLogs('web')).resolves.toBeUndefined();

    expect(logs.getContainerLogs('web')).toEqual(['Failed to load container logs']);
    expect(mocks.getContainerLogs).toHaveBeenCalledTimes(1);
  });
});
