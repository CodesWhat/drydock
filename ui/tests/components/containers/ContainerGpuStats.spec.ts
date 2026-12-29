import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import ContainerGpuStats from '@/components/containers/ContainerGpuStats.vue';
import GpuHistoryChart from '@/components/containers/GpuHistoryChart.vue';
import { connectGpuStream, type GpuView, getGpus } from '@/services/gpu';
import { mountWithPlugins } from '../../helpers/mount';

vi.mock('@/services/gpu', () => ({ getGpus: vi.fn(), connectGpuStream: vi.fn() }));

const at = '2026-12-28T17:00:00.000Z';
const host = { watcher: 'local', agent: null };
const source = {
  ...host,
  name: 'test',
  error: null,
  status: 'ok',
  lastSuccessAt: at,
  gpuCount: 1,
  containerCount: 2,
} as const;
const gib = 1024 ** 3;
const zeroPeaks = {
  utilizationPercent: null,
  utilizationAt: null,
  memoryUsedBytes: null,
  memoryUsedAt: null,
  temperatureCelsius: null,
  temperatureAt: null,
  powerWatts: null,
  powerAt: null,
};

function snapshot(historyVersion = 1): GpuView {
  return {
    historyVersion,
    unmatched: [],
    sources: [source],
    data: [
      {
        id: 'test:0',
        host,
        model: 'NVIDIA L4',
        vendor: 'NVIDIA',
        index: 0,
        sampledAt: at,
        stale: false,
        missing: false,
        memoryAttributed: true,
        temperatureSensor: null,
        utilizationPercent: 12,
        memoryUsedBytes: 8 * gib,
        memoryTotalBytes: 24 * gib,
        temperatureCelsius: 58,
        powerWatts: 30,
        powerLimitWatts: 72,
        encoderPercent: 5,
        decoderPercent: 0,
        limits: { memoryPercent: 95, temperatureCelsius: 84, utilizationPercent: null },
        peak24h: zeroPeaks,
        over: [],
        containers: [
          { id: 'one', name: 'one', memoryBytes: 3.1 * gib },
          { id: 'two', name: 'two' },
        ],
        history: [
          {
            at,
            utilizationPercent: 12,
            utilizationPeakPercent: 13,
            memoryUsedBytes: 8 * gib,
            memoryUsedPeakBytes: 9 * gib,
            temperatureCelsius: null,
            temperaturePeakCelsius: null,
            powerWatts: 30,
            powerPeakWatts: 32,
          },
        ],
      },
    ],
  };
}

enableAutoUnmount(afterEach);

beforeEach(() => vi.resetAllMocks());

describe('ContainerGpuStats', () => {
  it('shows shared readings and separately attributed memory, with selectable history', async () => {
    const disconnect = vi.fn();
    vi.mocked(connectGpuStream).mockReturnValue(disconnect);
    vi.mocked(getGpus).mockResolvedValue(snapshot());
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();

    expect(wrapper.text()).toContain('GPU 0 · NVIDIA L4');
    expect(wrapper.text()).toContain('Shared with 1 other container');
    expect(wrapper.text()).toContain('Holding 3.1 GiB of GPU memory');
    expect(wrapper.text()).toContain('Other 4.9 GiB');
    const chart = wrapper.get('input[aria-label="Temperature"]');
    await chart.trigger('focus');
    expect(chart.attributes('aria-valuetext')).toContain('Not reported');

    await wrapper.get('button[aria-pressed="false"]').trigger('click');
    await flushPromises();
    expect(vi.mocked(getGpus).mock.calls.map(([range]) => range)).toEqual(['1h', '24h']);
    wrapper.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('keeps setup feedback distinct from an unidentified GPU assignment', async () => {
    vi.mocked(getGpus).mockResolvedValue({
      data: [],
      sources: [],
      unmatched: [{ ...host, id: 'one', name: 'one', reason: 'unidentified' }],
      historyVersion: 0,
    });
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();
    expect(wrapper.text()).toContain('The GPU assignment does not identify a device');
    expect(wrapper.find('a').exists()).toBe(false);
    expect(connectGpuStream).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('refreshes history for a new stream version and hides stale container attribution', async () => {
    vi.mocked(getGpus).mockResolvedValueOnce(snapshot());
    const current = snapshot(2);
    current.data[0]!.stale = true;
    vi.mocked(getGpus).mockResolvedValueOnce(current);
    let push: ((view: GpuView) => void) | undefined;
    vi.mocked(connectGpuStream).mockImplementation((listener) => {
      push = listener;
      return vi.fn();
    });
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();
    push?.(current);
    await flushPromises();
    expect(getGpus).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('Last reading');
    expect(wrapper.text()).not.toContain('Holding 3.1 GiB');
    wrapper.unmount();
  });

  it('opens the GPU over a limit first and lets the user collapse or inspect the others', async () => {
    const view = snapshot();
    const first = view.data[0]!;
    view.data = [
      { ...first, id: 'quiet', model: 'GeForce', index: null },
      {
        ...first,
        id: 'hot',
        index: 1,
        vendor: 'AMD',
        model: null,
        over: [{ metric: 'temperature', since: at, alertedAt: at }],
        temperatureSensor: 'junction',
        temperatureCelsius: 105,
        decoderPercent: 51.2,
        peak24h: {
          ...zeroPeaks,
          memoryUsedBytes: 21 * gib,
          memoryUsedAt: at,
          powerWatts: 85,
          powerAt: at,
          temperatureCelsius: 110,
          temperatureAt: at,
          utilizationPercent: 98,
        },
      },
      {
        ...first,
        id: 'missing',
        index: null,
        model: null,
        missing: true,
        stale: true,
        over: [{ metric: 'memory', since: at, alertedAt: at }],
      },
      {
        ...first,
        id: 'absent-container',
        model: 'Only another container',
        containers: [{ id: 'another', name: 'another' }],
      },
    ];
    vi.mocked(getGpus).mockResolvedValue(view);
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();

    const [quiet, hot, missing] = wrapper.findAll('article h4 button');
    expect(quiet?.text()).toBe('GeForce');
    expect(hot?.text()).toContain('GPU 1 · AMD');
    expect(hot?.text()).toContain('Over limit');
    expect(hot?.attributes('aria-expanded')).toBe('true');
    expect(missing?.text()).toBe('NVIDIA');
    expect(wrapper.text()).not.toContain('Only another container');
    expect(wrapper.text()).toContain('Junction temperature');
    expect(wrapper.text()).toMatch(/105 °C\s+· Over limit/);
    expect(wrapper.text()).toContain('Decoder51.2%');
    expect(wrapper.text()).toContain('24 h peak 21 GiB');
    expect(wrapper.text()).toContain('24 h peak 85 W');
    expect(wrapper.text()).toContain('24 h peak 110 °C');
    expect(wrapper.text()).not.toContain('24 h peak 98%');

    await hot?.trigger('click');
    expect(hot?.attributes('aria-expanded')).toBe('false');
    expect(wrapper.findComponent(GpuHistoryChart).exists()).toBe(false);
    await missing?.trigger('click');
    expect(missing?.attributes('aria-expanded')).toBe('true');
    expect(wrapper.text()).toContain('GPU missing from exporter');
    expect(wrapper.text()).not.toContain('Holding');
    await quiet?.trigger('click');
    expect(quiet?.attributes('aria-expanded')).toBe('true');
    expect(wrapper.text()).toContain('Holding 3.1 GiB');
  });

  it.each([
    { index: null, model: null, title: 'NVIDIA', used: null, total: 24 * gib, peak: null },
    { index: null, model: 'GeForce', title: 'GeForce', used: 8 * gib, total: null, peak: 12 * gib },
    { index: 2, model: null, title: 'GPU 2 · NVIDIA', used: 0, total: null, peak: null },
    { index: 3, model: 'NVIDIA L4', title: 'GPU 3 · NVIDIA L4', used: 0, total: 0, peak: null },
  ])(
    'keeps reported workload memory distinct from incomplete device totals ($title)',
    async ({ index, model, title, used, total, peak }) => {
      const view = snapshot();
      view.data[0] = {
        ...view.data[0]!,
        index,
        model,
        memoryUsedBytes: used,
        memoryTotalBytes: total,
        temperatureSensor: 'edge',
        temperatureCelsius: null,
        powerWatts: null,
        powerLimitWatts: null,
        encoderPercent: null,
        decoderPercent: null,
        limits: { memoryPercent: null, utilizationPercent: null, temperatureCelsius: null },
        containers: [{ id: 'one', name: 'one', memoryBytes: 2 * gib }],
        peak24h: { ...zeroPeaks, memoryUsedBytes: peak, memoryUsedAt: null },
      };
      vi.mocked(getGpus).mockResolvedValue(view);
      const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
      await flushPromises();

      expect(wrapper.get('article h4').text()).toBe(title);
      expect(wrapper.text()).toContain('Holding 2 GiB of GPU memory');
      expect(wrapper.text()).toContain('Edge temperature');
      expect(wrapper.text()).toContain('Not reported');
      expect(wrapper.text()).not.toContain('This container');
      expect(wrapper.text()).not.toContain('24 h peak');
      const memory = wrapper
        .findAllComponents(GpuHistoryChart)
        .find((chart) => chart.props('label') === 'VRAM');
      expect(memory?.props('limit')).toBeNull();
      expect(memory?.props('maximum')).toBe(total ?? Math.max(1, peak ?? 0));
    },
  );

  it('shows loading, offers a retry after the first fetch fails, and links to exporter setup', async () => {
    const pending = Promise.withResolvers<GpuView>();
    vi.mocked(getGpus)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ sources: [], data: [], unmatched: [], historyVersion: 0 });
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();
    expect(wrapper.text()).toContain('Loading');
    expect(wrapper.find('a').exists()).toBe(false);
    pending.reject(new Error('Readings unavailable'));
    await flushPromises();
    expect(wrapper.text()).toContain('Could not load GPU readings');
    expect(wrapper.find('a').exists()).toBe(false);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('No GPU exporter configured for this host');
    expect(wrapper.get('a').attributes('href')).toBe(
      'https://getdrydock.com/docs/configuration/gpu',
    );
    expect(connectGpuStream).not.toHaveBeenCalled();
  });

  it('keeps current readings visible when loading another history range fails', async () => {
    vi.mocked(getGpus)
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new Error('History unavailable'))
      .mockResolvedValueOnce(snapshot());
    const wrapper = mountWithPlugins(ContainerGpuStats, { props: { containerId: 'one' } });
    await flushPromises();
    await wrapper.get('button[aria-pressed="false"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Holding 3.1 GiB');
    expect(wrapper.get('[role="status"]').text()).toContain('Could not load GPU readings');
    await wrapper.get('[role="status"] button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(vi.mocked(getGpus).mock.calls.map(([range]) => range)).toEqual(['1h', '24h', '24h']);
  });
});
