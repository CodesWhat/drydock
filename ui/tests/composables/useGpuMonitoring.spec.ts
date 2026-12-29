import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import GpuUpdateWarning from '@/components/containers/GpuUpdateWarning.vue';
import { useGpuMonitoring } from '@/composables/useGpuMonitoring';
import { connectGpuStream, type GpuRange, type GpuView, getGpus } from '@/services/gpu';

vi.mock('@/services/gpu', () => ({ getGpus: vi.fn(), connectGpuStream: vi.fn() }));
const snapshot = {
  historyVersion: 1,
  sources: [{}],
  unmatched: [],
  data: [
    { id: 'a', containers: [{ id: 'web', memoryBytes: 2 ** 30 }] },
    { id: 'b', containers: [{ id: 'web', memoryBytes: 2 ** 31 }] },
    { id: 'c', stale: true, containers: [{ id: 'web', memoryBytes: 2 ** 31 }] },
  ],
} as unknown as GpuView;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getGpus).mockResolvedValue(snapshot);
});
it('warns about memory held by the selected container only on fresh devices', async () => {
  const w = mount(GpuUpdateWarning, { props: { containerId: 'web' } });
  expect(w.text()).toBe('');
  await flushPromises();
  expect(w.text()).toContain('3 GiB');
  expect(connectGpuStream).not.toHaveBeenCalled();
  await w.setProps({ containerId: 'other' });
  expect(w.text()).toBe('');
  w.unmount();
});

it('ignores superseded snapshots, retries errors and disconnects on disable', async () => {
  const enabled = ref(false);
  const range = ref<GpuRange>('1h');
  const disconnect = vi.fn();
  vi.mocked(connectGpuStream).mockReturnValue(disconnect);
  let monitor: ReturnType<typeof useGpuMonitoring>;
  const w = mount({
    setup() {
      monitor = useGpuMonitoring({ enabled, range });
      return monitor;
    },
    template: '<p>{{failed}} {{loading}} {{history.size}}</p>',
  });
  range.value = '24h';
  await flushPromises();
  expect(getGpus).not.toHaveBeenCalled();
  const first = Promise.withResolvers<GpuView>();
  vi.mocked(getGpus).mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('offline'));
  enabled.value = true;
  await flushPromises();
  expect(w.text()).toBe('false true 0');
  range.value = '1h';
  await flushPromises();
  first.resolve(snapshot);
  await flushPromises();
  expect(w.text()).toBe('true false 0');
  await monitor.reload();
  await flushPromises();
  expect(w.text()).toBe('false false 3');
  const receive = vi.mocked(connectGpuStream).mock.calls[0][0];
  receive(snapshot);
  expect(getGpus).toHaveBeenCalledTimes(3);
  const later = Promise.withResolvers<GpuView>();
  vi.mocked(getGpus).mockReturnValueOnce(later.promise);
  receive({ ...snapshot, historyVersion: 2 });
  receive({ ...snapshot, historyVersion: 3 });
  expect(getGpus).toHaveBeenCalledTimes(4);
  enabled.value = false;
  await flushPromises();
  later.reject(new Error('stopped'));
  await flushPromises();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(w.text()).toBe('false false 0');
  w.unmount();
});
it('waits for a suspended panel to mount before starting requests', async () => {
  const enabled = ref(false);
  const ready = Promise.withResolvers<void>();
  const panel = {
    async setup() {
      useGpuMonitoring({ enabled });
      await ready.promise;
      return () => null;
    },
  };
  const w = mount({ components: { Panel: panel }, template: '<Suspense><Panel/></Suspense>' });
  enabled.value = true;
  await flushPromises();
  expect(getGpus).not.toHaveBeenCalled();
  ready.resolve();
  await flushPromises();
  expect(getGpus).toHaveBeenCalledOnce();
  w.unmount();
});
