import { flushPromises, mount } from '@vue/test-utils';
import ContainerStats from '@/components/containers/ContainerStats.vue';

const mocks = vi.hoisted(() => ({
  getContainerStats: vi.fn(),
  connectContainerStatsStream: vi.fn(),
}));

vi.mock('@/services/stats', () => ({
  getContainerStats: mocks.getContainerStats,
  connectContainerStatsStream: mocks.connectContainerStatsStream,
}));

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    containerId: 'c1',
    cpuPercent: 20,
    memoryUsageBytes: 200,
    memoryLimitBytes: 400,
    memoryPercent: 50,
    networkRxBytes: 1_000,
    networkTxBytes: 2_000,
    blockReadBytes: 500,
    blockWriteBytes: 700,
    timestamp: '2026-03-14T10:00:00.000Z',
    ...overrides,
  };
}

function makeController() {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    disconnect: vi.fn(),
    isPaused: vi.fn(() => false),
  };
}

describe('ContainerStats coverage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.connectContainerStatsStream.mockReturnValue(makeController());
  });

  it('renders with only the history when the latest sample is null', async () => {
    mocks.getContainerStats.mockResolvedValue({
      data: null,
      history: [makeSnapshot({ cpuPercent: 33 })],
    });
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    await flushPromises();
    expect(wrapper.get('[data-test="metric-cpu-value"]').text()).toContain('33');
    wrapper.unmount();
  });

  it('keeps going with unparseable timestamps and equal timestamps', async () => {
    mocks.getContainerStats.mockResolvedValue({
      data: makeSnapshot({ timestamp: 'not-a-date', cpuPercent: 44 }),
      history: [
        makeSnapshot({ timestamp: 'also-bad' }),
        makeSnapshot({ timestamp: '2026-03-14T10:00:00.000Z', networkRxBytes: 5_000 }),
        makeSnapshot({ timestamp: '2026-03-14T10:00:00.000Z', networkRxBytes: 9_000 }),
      ],
    });
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    await flushPromises();
    expect(wrapper.find('[data-test="container-stats"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="metric-cpu-value"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('treats non-finite values as zero', async () => {
    mocks.getContainerStats.mockResolvedValue({
      data: makeSnapshot({
        cpuPercent: Number.NaN,
        memoryPercent: Number.POSITIVE_INFINITY,
        timestamp: '2026-03-14T10:00:10.000Z',
        networkRxBytes: Number.NaN,
      }),
      history: [makeSnapshot()],
    });
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    await flushPromises();
    expect(wrapper.get('[data-test="metric-cpu-value"]').text()).toBe('0.0%');
    expect(wrapper.get('[data-test="metric-memory-value"]').text()).toBe('0.0%');
    wrapper.unmount();
  });

  it('scales byte values through KB up to the TB ceiling', async () => {
    mocks.getContainerStats.mockResolvedValue({
      data: makeSnapshot({
        memoryUsageBytes: 2048,
        memoryLimitBytes: 5 * 1024 ** 5,
      }),
      history: [],
    });
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    await flushPromises();
    expect(wrapper.text()).toContain('2.0 KB');
    expect(wrapper.text()).toContain('5120.0 TB');
    wrapper.unmount();
  });

  it('uses the single column layout in compact mode', async () => {
    mocks.getContainerStats.mockResolvedValue({ data: makeSnapshot(), history: [] });
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1', compact: true } });
    await flushPromises();
    expect(wrapper.find('.grid-cols-1').classes()).not.toContain('xl:grid-cols-2');
    wrapper.unmount();
  });

  it('ignores a toggle request when there is no stream to control', async () => {
    mocks.getContainerStats.mockRejectedValue(new Error('down'));
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    await flushPromises();
    const toggle = wrapper.get('[data-test="stats-toggle-stream"]');
    expect(toggle.attributes('disabled')).toBeDefined();
    toggle.element.removeAttribute('disabled');
    (toggle.element as HTMLButtonElement).click();
    await flushPromises();
    expect(mocks.connectContainerStatsStream).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  // These computeds fall back to zero values when there is no sample yet. The template only
  // reads them once a sample exists, so wrapper.vm is the only way to reach the fallbacks,
  // and the `?? 0` on the paired tx history has no path at all (rx and tx have equal length).
  it('falls back to zero values before any sample arrives', async () => {
    mocks.getContainerStats.mockReturnValue(new Promise(() => {}));
    const wrapper = mount(ContainerStats, { props: { containerId: 'c1' } });
    const vm = wrapper.vm as any;
    expect(vm.networkRxRateHistory).toEqual([]);
    expect(vm.currentNetworkRxRate).toBe(0);
    expect(vm.currentCpuPercent).toBe(0);
    expect(vm.currentMemoryPercent).toBe(0);
    expect(vm.currentMemoryUsageBytes).toBe(0);
    expect(vm.currentMemoryLimitBytes).toBe(0);
    wrapper.unmount();
  });
});
