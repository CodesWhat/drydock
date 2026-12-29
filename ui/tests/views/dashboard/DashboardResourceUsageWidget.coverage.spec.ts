import { nextTick } from 'vue';
import type { ContainerStatsSummarySnapshot } from '@/services/stats';
import DashboardResourceUsageWidget from '@/views/dashboard/components/DashboardResourceUsageWidget.vue';
import { mountWithPlugins } from '../../helpers/mount';

let resizeObserverCallback: ResizeObserverCallback | undefined;

class ResizeObserverTestMock {
  constructor(callback: ResizeObserverCallback) {
    resizeObserverCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function row(id: string) {
  return {
    id,
    name: id,
    cpuPercent: 10,
    memoryUsageBytes: 100,
    memoryLimitBytes: 500,
    memoryPercent: 20,
  };
}

function makeSummary(
  overrides: Partial<ContainerStatsSummarySnapshot> = {},
): ContainerStatsSummarySnapshot {
  return {
    timestamp: '2026-04-30T00:00:00.000Z',
    watchedCount: 4,
    avgCpuPercent: 10,
    totalMemoryUsageBytes: 512 * 1024 * 1024,
    totalMemoryLimitBytes: 2 * 1024 * 1024 * 1024,
    totalMemoryPercent: 25,
    topCpu: [row('c1'), row('c2'), row('c3'), row('c4')],
    topMemory: [row('c1'), row('c2'), row('c3'), row('c4')],
    ...overrides,
  };
}

describe('DashboardResourceUsageWidget coverage', () => {
  beforeEach(() => {
    resizeObserverCallback = undefined;
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: ResizeObserverTestMock,
      configurable: true,
      writable: true,
    });
  });

  it('shows three top rows per list at a medium container height', async () => {
    const wrapper = mountWithPlugins(DashboardResourceUsageWidget, {
      props: { editMode: false, summary: makeSummary() },
    });

    resizeObserverCallback?.(
      [{ contentRect: { height: 270 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await nextTick();

    expect(wrapper.text()).toContain('c3');
    expect(wrapper.text()).not.toContain('c4');
    wrapper.unmount();
  });

  it('renders a non-finite byte total as zero bytes', () => {
    const wrapper = mountWithPlugins(DashboardResourceUsageWidget, {
      props: { editMode: false, summary: makeSummary({ totalMemoryUsageBytes: Number.NaN }) },
    });

    expect(wrapper.text()).toContain('0 B of');
    wrapper.unmount();
  });
});
