import { nextTick } from 'vue';
import DashboardHostStatusWidget from '@/views/dashboard/components/DashboardHostStatusWidget.vue';
import type { DashboardServerRow } from '@/views/dashboard/dashboardTypes';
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

function server(overrides: Partial<DashboardServerRow> = {}): DashboardServerRow {
  return {
    name: 'Local',
    host: 'unix:///var/run/docker.sock',
    status: 'connected',
    statusLabel: 'connected',
    containers: { running: 1, total: 2 },
    ...overrides,
  };
}

function mountWidget(servers: DashboardServerRow[], editMode = false) {
  return mountWithPlugins(DashboardHostStatusWidget, { props: { editMode, servers } });
}

async function resizeTo(height: number) {
  observerCallback?.([{ contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver);
  await nextTick();
}

describe('DashboardHostStatusWidget coverage', () => {
  beforeEach(() => {
    observerCallback = undefined;
    disconnect.mockClear();
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
  });

  afterAll(() => {
    vi.stubGlobal('ResizeObserver', originalResizeObserver);
  });

  it('emits viewAll from the header button and from a full-mode row', async () => {
    const wrapper = mountWidget([server()], true);
    expect(wrapper.find('.drag-handle').exists()).toBe(true);
    await wrapper.get('button').trigger('click');
    await wrapper.get('[data-host-row]').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(2);
    wrapper.unmount();
  });

  it('renders a disconnected host without a host line or status label in full mode', () => {
    const wrapper = mountWidget([
      server({ status: 'disconnected', statusLabel: undefined, host: '' }),
      server({ name: 'other', statusLabel: undefined }),
    ]);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    const rows = wrapper.findAll('[data-host-row]');
    expect(rows).toHaveLength(2);
    expect(rows[0].find('.font-mono').exists()).toBe(false);
    expect(rows[1].find('.font-mono').exists()).toBe(true);
    wrapper.unmount();
  });

  it('renders compact cards with a drag handle, centered for three or fewer hosts', async () => {
    const wrapper = mountWidget(
      [
        server({ status: 'disconnected', statusLabel: undefined, host: '' }),
        server({ name: 'other', statusLabel: undefined }),
        server({ name: 'third' }),
      ],
      true,
    );
    await resizeTo(100);
    expect(wrapper.find('h2').exists()).toBe(false);
    expect(wrapper.find('.drag-handle').exists()).toBe(true);
    expect(wrapper.find('.flex.gap-3.h-full').classes()).toContain('justify-center');
    const cards = wrapper.findAll('.flex-none');
    expect(cards).toHaveLength(3);
    expect(cards[0].find('.font-mono').exists()).toBe(false);
    expect(cards[1].find('.font-mono').exists()).toBe(true);
    await cards[0].trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
    wrapper.unmount();
  });

  it('does not center compact cards for more than three hosts and hides the handle outside edit mode', async () => {
    const wrapper = mountWidget(
      [1, 2, 3, 4].map((n) => server({ name: `host-${n}` })),
      false,
    );
    await resizeTo(100);
    expect(wrapper.find('.flex.gap-3.h-full').classes()).not.toContain('justify-center');
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    wrapper.unmount();
  });

  it('disconnects the observer on unmount', () => {
    const wrapper = mountWidget([server()]);
    wrapper.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
