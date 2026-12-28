import { nextTick } from 'vue';
import DashboardSecurityOverviewWidget from '@/views/dashboard/components/DashboardSecurityOverviewWidget.vue';
import { mountWithPlugins } from '../../helpers/mount';

let observerCallback: ResizeObserverCallback | undefined;
const disconnect = vi.fn();
const originalResizeObserver = globalThis.ResizeObserver;

class CapturingResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    observerCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect = disconnect;
}

function mountWidget(overrides: Record<string, unknown> = {}) {
  return mountWithPlugins(DashboardSecurityOverviewWidget, {
    props: {
      editMode: false,
      securityCleanPercent: 67,
      securityCleanCount: 4,
      securityIssuePercent: 20,
      securityIssueCount: 2,
      securityNotScannedPercent: 13,
      securityNotScannedCount: 3,
      securitySeverityTotals: { critical: 1, high: 1, medium: 0, low: 0 },
      securityTotalCount: 9,
      showSecuritySeverityBreakdown: true,
      vulnerabilities: [
        { id: 'CVE-1', image: 'nginx:1', package: 'openssl', severity: 'CRITICAL' as const },
        { id: 'CVE-2', image: 'redis:7', package: 'zlib', severity: 'HIGH' as const },
      ],
      ...overrides,
    },
  });
}

async function resizeTo(height: number) {
  observerCallback?.([{ contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver);
  await nextTick();
}

describe('DashboardSecurityOverviewWidget coverage', () => {
  beforeEach(() => {
    observerCallback = undefined;
    disconnect.mockClear();
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
  });

  afterAll(() => {
    vi.stubGlobal('ResizeObserver', originalResizeObserver);
  });

  it('shows every section when tall and emits viewAll from the header', async () => {
    const wrapper = mountWidget({ editMode: true });
    await resizeTo(500);
    expect(wrapper.find('h2').exists()).toBe(true);
    expect(wrapper.findAll('.drag-handle')).toHaveLength(1);
    expect(wrapper.findAll('[data-test="coverage-row"]')).toHaveLength(3);
    expect(wrapper.get('[data-test="coverage-row"] .h-full').attributes('style')).toContain('20%');
    expect(wrapper.find('[data-test="security-severity-breakdown"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('CVE-1');
    expect(wrapper.text()).toContain('CVE-2');
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
    wrapper.unmount();
  });

  it('shows the empty vulnerability message and keeps zero counts aligned', async () => {
    const wrapper = mountWidget({
      securityIssueCount: 0,
      securityNotScannedCount: 0,
      vulnerabilities: [],
    });
    await resizeTo(500);
    expect(
      wrapper
        .findAll('[data-test="coverage-row"]')
        .slice(0, 2)
        .map((row) => row.get('.text-end').text()),
    ).toEqual(['0', '0']);
    expect(wrapper.text()).toContain('No');
    expect(wrapper.text()).not.toContain('CVE-1');
    wrapper.unmount();
  });

  it('drops the vulnerabilities below 400px', async () => {
    const wrapper = mountWidget();
    await resizeTo(350);
    expect(wrapper.find('[data-test="security-severity-breakdown"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('CVE-1');
    wrapper.unmount();
  });

  it('drops the severity breakdown below 300px but keeps the legend', async () => {
    const wrapper = mountWidget();
    await resizeTo(250);
    expect(wrapper.find('[data-test="security-severity-breakdown"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="coverage-row"]')).toHaveLength(3);
    wrapper.unmount();
  });

  it('keeps the breakdown hidden when the setting is off', async () => {
    const wrapper = mountWidget({ showSecuritySeverityBreakdown: false });
    await resizeTo(350);
    expect(wrapper.find('[data-test="security-severity-breakdown"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps three bars and moves the drag handle when the header and legend are hidden', async () => {
    const wrapper = mountWidget({ editMode: true });
    await resizeTo(100);
    expect(wrapper.find('h2').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="coverage-row"]')).toHaveLength(3);
    expect(wrapper.find('.drag-handle').classes()).toContain('absolute');
    wrapper.unmount();
  });

  it('shows no pinned drag handle outside edit mode when the header is hidden', async () => {
    const wrapper = mountWidget({ editMode: false });
    await resizeTo(100);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    wrapper.unmount();
  });

  it('disconnects the observer on unmount', () => {
    const wrapper = mountWidget();
    wrapper.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
