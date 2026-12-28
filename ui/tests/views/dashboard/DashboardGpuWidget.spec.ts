import { RouterLinkStub } from '@vue/test-utils';
import type { GpuDevice, GpuView } from '@/services/gpu';
import DashboardGpuWidget from '@/views/dashboard/components/DashboardGpuWidget.vue';
import DashboardMeter from '@/views/dashboard/components/DashboardMeter.vue';
import { mountWithPlugins } from '../../helpers/mount';

const sampledAt = '2026-12-28T17:00:00.000Z';
const localHost = { watcher: 'local', agent: null };
const remoteHost = { watcher: 'render', agent: 'nas' };
const gib = 1024 ** 3;
const emptyPeaks: GpuDevice['peak24h'] = {
  utilizationPercent: null,
  utilizationAt: null,
  memoryUsedBytes: null,
  memoryUsedAt: null,
  temperatureCelsius: null,
  temperatureAt: null,
  powerWatts: null,
  powerAt: null,
};

function source(overrides: Partial<GpuView['sources'][number]> = {}): GpuView['sources'][number] {
  return {
    ...localHost,
    name: 'Local GPU exporter',
    status: 'ok',
    error: null,
    lastSuccessAt: sampledAt,
    gpuCount: 1,
    containerCount: 0,
    ...overrides,
  };
}

function device(overrides: Partial<GpuDevice> = {}): GpuDevice {
  return {
    id: 'local:gpu-0',
    host: localHost,
    model: 'NVIDIA L4',
    vendor: 'NVIDIA',
    index: 0,
    utilizationPercent: 38,
    memoryUsedBytes: 8 * gib,
    memoryTotalBytes: 24 * gib,
    temperatureCelsius: 44,
    temperatureSensor: null,
    powerWatts: null,
    powerLimitWatts: null,
    encoderPercent: null,
    decoderPercent: null,
    sampledAt,
    stale: false,
    missing: false,
    memoryAttributed: false,
    limits: { utilizationPercent: null, memoryPercent: null, temperatureCelsius: null },
    peak24h: emptyPeaks,
    over: [],
    containers: [],
    ...overrides,
  };
}

function mountWidget(view: Partial<GpuView>, editMode = false) {
  return mountWithPlugins(DashboardGpuWidget, {
    props: {
      view: { data: [], sources: [source()], unmatched: [], historyVersion: 1, ...view },
      editMode,
    },
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
}

beforeEach(() => vi.setSystemTime(new Date('2026-12-28T17:05:00.000Z')));
afterEach(() => vi.useRealTimers());

describe('DashboardGpuWidget', () => {
  it('shows labeled readings, peaks, thresholds and attributed memory across hosts', () => {
    const over = (['utilization', 'memory', 'temperature'] as const).map((metric) => ({
      metric,
      since: sampledAt,
      alertedAt: null,
    }));
    const wrapper = mountWidget(
      {
        sources: [
          source({ lastSuccessAt: '2026-12-28T16:55:00.000Z' }),
          source({ ...remoteHost, name: 'NAS GPU exporter' }),
          source({
            watcher: 'other',
            name: 'Other GPU exporter',
            lastSuccessAt: '2026-12-28T16:45:00.000Z',
          }),
          source({
            watcher: 'cold',
            name: 'Starting exporter',
            status: 'pending',
            lastSuccessAt: null,
          }),
        ],
        data: [
          device({
            host: remoteHost,
            model: 'AMD Radeon Pro',
            vendor: 'AMD',
            utilizationPercent: 96.4,
            memoryUsedBytes: 22.8 * gib,
            temperatureCelsius: 89,
            temperatureSensor: 'junction',
            powerWatts: 312,
            powerLimitWatts: 450,
            encoderPercent: 25,
            decoderPercent: 36,
            memoryAttributed: true,
            limits: { utilizationPercent: 90, memoryPercent: 90, temperatureCelsius: 84 },
            over,
            peak24h: {
              ...emptyPeaks,
              utilizationPercent: 99,
              utilizationAt: sampledAt,
              memoryUsedBytes: 23.5 * gib,
              memoryUsedAt: sampledAt,
              temperatureCelsius: 90,
              temperatureAt: sampledAt,
            },
            containers: [
              { id: 'inference', name: 'inference', memoryBytes: 17.9 * gib },
              { id: 'coordinator', name: 'coordinator' },
            ],
          }),
        ],
      },
      true,
    );

    const header = wrapper.get('[data-test="widget-header"]');
    expect(header.text()).toContain('1 of 1 over a limit');
    expect(header.find('.drag-handle').exists()).toBe(true);
    const gpu = wrapper.get('[data-test="dashboard-gpu"]');
    expect(gpu.text()).toContain('AMD Radeon Pro · GPU 0 · nas/render');
    expect(gpu.text()).toContain('96.4%');
    expect(gpu.text()).toContain('22.8 GiB / 24 GiB');
    expect(gpu.text()).toContain('Junction temperature');
    expect(gpu.text()).toContain('89 °C');
    for (const peak of ['99%', '23.5 GiB', '90 °C']) {
      expect(gpu.text()).toContain(`24 h peak ${peak}`);
    }
    expect(gpu.text()).toContain('Power 312 W / 450 W');
    expect(gpu.text()).toContain('Encoder 25%');
    expect(gpu.text()).toContain('Decoder 36%');
    expect(gpu.text()).toContain('Holding 17.9 GiB of GPU memory');
    expect(wrapper.findAllComponents(RouterLinkStub).map((link) => link.props('to'))).toEqual([
      { path: '/containers', query: { containerIds: 'inference' } },
      { path: '/containers', query: { containerIds: 'coordinator' } },
    ]);
    expect(
      wrapper
        .findAllComponents(DashboardMeter)
        .map((meter) => [meter.props('limit'), meter.props('state')]),
    ).toEqual([
      [90, 'over'],
      [90, 'over'],
      [84, 'over'],
    ]);
    expect(wrapper.get('footer').text()).toMatch(/Updated 5 min\.? ago/);
    wrapper.unmount();
  });

  it('keeps missing and stale readings separate from current limit and holder claims', () => {
    const wrapper = mountWidget({
      data: [
        device({
          stale: true,
          missing: true,
          model: null,
          index: null,
          utilizationPercent: null,
          memoryUsedBytes: null,
          temperatureCelsius: null,
          over: [{ metric: 'memory', since: sampledAt, alertedAt: null }],
          containers: [{ id: 'stale-holder', name: 'stale-holder', memoryBytes: 7 * gib }],
        }),
        device({
          id: 'local:gpu-1',
          index: 1,
          stale: true,
          memoryTotalBytes: null,
          temperatureSensor: 'edge',
          over: [{ metric: 'temperature', since: sampledAt, alertedAt: null }],
        }),
      ],
      unmatched: [{ ...localHost, id: 'unmatched', name: 'unmatched-job', reason: 'unidentified' }],
    });

    const cards = wrapper.findAll('[data-test="dashboard-gpu"]');
    expect(cards[0].text()).toContain('NVIDIA');
    expect(cards[0].text()).toContain('GPU missing from exporter');
    expect(cards[0].text()).toContain('Not reported');
    expect(cards[1].text()).toContain('Last reading');
    expect(cards[1].text()).toContain('Edge temperature');
    expect(cards[1].text()).toContain('8 GiB');
    expect(cards[1].text()).not.toContain('8 GiB /');
    expect(wrapper.text()).not.toMatch(/Over limit|All within limits|Holding 7 GiB/);
    expect(cards[0].find('[data-test="meter-track"]').exists()).toBe(false);
    expect(wrapper.get('footer details').text()).toContain('1 not matched');
    expect(wrapper.get('footer details').text()).toContain(
      'The GPU assignment does not identify a device',
    );
    wrapper.unmount();
  });

  it('shows optional power and codec readings independently without making up limits', () => {
    const wrapper = mountWidget({
      data: [
        device({ powerWatts: 48, encoderPercent: 0 }),
        device({ id: 'local:gpu-1', index: 1, decoderPercent: 7.5 }),
      ],
    });

    const [powered, decoding] = wrapper.findAll('[data-test="dashboard-gpu"]');
    expect(wrapper.get('[data-test="widget-header"]').text()).toContain('All within limits');
    expect(powered.text()).toContain('Power 48 W');
    expect(powered.text()).not.toContain('Power 48 W /');
    expect(powered.text()).not.toContain('Encoder');
    expect(decoding.text()).toContain('Decoder 7.5%');
    expect(decoding.text()).not.toContain('Power');
    expect(wrapper.find('[data-test="meter-limit"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('uses compact rows for a fleet and counts a container shared across cards once', () => {
    const inference = { id: 'inference', name: 'inference', memoryBytes: 2 * gib };
    const wrapper = mountWidget({
      data: [
        device({ powerWatts: 30, containers: [inference, { id: 'serve', name: 'serve' }] }),
        device({ id: 'local:gpu-1', index: 1, stale: true, containers: [inference] }),
        device({ id: 'local:gpu-2', index: 2 }),
      ],
    });

    const cards = wrapper.findAll('[data-test="dashboard-gpu"]');
    expect(cards).toHaveLength(3);
    expect(cards[0].get('details').text()).toContain('2 GiB');
    expect(cards[1].get('details').text()).not.toContain('2 GiB');
    expect(cards[2].find('details').exists()).toBe(false);
    expect(wrapper.get('footer').text()).toContain('3 GPUs found · 2 containers matched');
    expect(wrapper.findAllComponents(DashboardMeter)).toHaveLength(0);
    expect(cards[0].text()).not.toContain('Power 30 W');
    wrapper.unmount();
  });

  it('distinguishes startup and an empty exporter from a source failure', async () => {
    const wrapper = mountWidget({
      sources: [source({ status: 'pending', lastSuccessAt: null })],
    });
    expect(wrapper.text()).toContain('Loading');
    expect(wrapper.get('footer').text()).not.toContain('Updated');

    await wrapper.setProps({
      view: { data: [], sources: [source({ gpuCount: 0 })], unmatched: [], historyVersion: 1 },
    });
    expect(wrapper.text()).toContain('No GPUs found in exporter output');
    expect(wrapper.text()).not.toContain('Loading');

    await wrapper.setProps({
      view: {
        data: [device()],
        sources: [
          source({ status: 'error', error: 'Connection refused' }),
          source({ ...remoteHost, name: 'NAS GPU exporter', status: 'error' }),
        ],
        unmatched: [],
        historyVersion: 2,
      },
    });
    expect(wrapper.text()).toContain('Connection refused');
    expect(wrapper.text()).toContain('Exporter unreachable');
    expect(wrapper.text()).not.toContain('All within limits');
    expect(wrapper.findAllComponents(RouterLinkStub).map((link) => link.props('to'))).toEqual([
      '/watchers',
      '/watchers',
    ]);
    wrapper.unmount();
  });
});
