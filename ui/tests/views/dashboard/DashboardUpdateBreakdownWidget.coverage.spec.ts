import { nextTick } from 'vue';
import DashboardUpdateBreakdownWidget from '@/views/dashboard/components/DashboardUpdateBreakdownWidget.vue';
import type { UpdateBreakdownBucket } from '@/views/dashboard/dashboardTypes';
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

function bucket(kind: UpdateBreakdownBucket['kind'], label: string, count = 0) {
  return {
    kind,
    label,
    color: 'var(--dd-primary)',
    colorMuted: 'var(--dd-primary-muted)',
    icon: 'hashtag',
    count,
  } as UpdateBreakdownBucket;
}

function mountWidget(props: { editMode?: boolean; totalUpdates?: number } = {}) {
  return mountWithPlugins(DashboardUpdateBreakdownWidget, {
    props: {
      editMode: false,
      totalUpdates: 2,
      updateBreakdownBuckets: [bucket('major', 'Major', 1), bucket('digest', 'Image Update', 1)],
      ...props,
    },
  });
}

async function resizeTo(height: number, width = 360) {
  observerCallback?.(
    [{ contentRect: { height, width } } as ResizeObserverEntry],
    {} as ResizeObserver,
  );
  await nextTick();
}

describe('DashboardUpdateBreakdownWidget coverage', () => {
  beforeEach(() => {
    observerCallback = undefined;
    disconnect.mockClear();
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
  });

  afterAll(() => {
    vi.stubGlobal('ResizeObserver', originalResizeObserver);
  });

  it('shows the header, drag handle and emits viewAll in full mode', async () => {
    const wrapper = mountWidget({ editMode: true });
    await resizeTo(300);
    expect(wrapper.find('h2').exists()).toBe(true);
    expect(wrapper.findAll('.drag-handle')).toHaveLength(1);
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
    wrapper.unmount();
  });

  it('omits the drag handle in full mode when not editing', async () => {
    const wrapper = mountWidget({ editMode: false });
    await resizeTo(250);
    expect(wrapper.find('h2').exists()).toBe(true);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    wrapper.unmount();
  });

  it('drops the header and shows the grid with a drag handle in medium mode', async () => {
    const wrapper = mountWidget({ editMode: true });
    await resizeTo(100);
    expect(wrapper.find('h2').exists()).toBe(false);
    expect(wrapper.find('.drag-handle').exists()).toBe(true);
    expect(wrapper.find('.grid').exists()).toBe(true);
    wrapper.unmount();
  });

  it('shows no drag handle in medium mode outside edit mode', async () => {
    const wrapper = mountWidget({ editMode: false });
    await resizeTo(60);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows the empty state when there are no updates', async () => {
    const wrapper = mountWidget({ totalUpdates: 0 });
    await resizeTo(100);
    expect(wrapper.find('.grid').exists()).toBe(false);
    expect(wrapper.text()).toContain('No');
    wrapper.unmount();
  });

  it('renders the inline row in compact mode with hints and a drag handle', async () => {
    const wrapper = mountWidget({ editMode: true });
    await resizeTo(30);
    expect(wrapper.find('.grid').exists()).toBe(false);
    expect(wrapper.find('.drag-handle').exists()).toBe(true);
    const cells = wrapper.findAll('.flex-1.min-w-0');
    expect(cells).toHaveLength(2);
    expect(cells[0].attributes('title')).toBeUndefined();
    expect(cells[1].attributes('title')).toBe('Same tag, new image digest');
    wrapper.unmount();
  });

  it('shows no drag handle in compact mode outside edit mode', async () => {
    const wrapper = mountWidget({ editMode: false });
    await resizeTo(10);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    wrapper.unmount();
  });

  it('adds bars at wide widths and app names at greater heights', async () => {
    const wrapper = mountWidget();
    await wrapper.setProps({
      updateBreakdownBuckets: [
        { ...bucket('major', 'Major', 2), names: ['Grafana', 'Loki'] },
        bucket('minor', 'Minor'),
      ],
    });
    await resizeTo(250);
    expect(wrapper.find('[data-kind-bar]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Grafana');
    await resizeTo(350, 540);
    expect(wrapper.findAll('li').map((row) => row.text())).toEqual(['Grafana', 'Loki']);
    expect(wrapper.findAll('[data-kind-bar] > div')[1]!.attributes('style')).toContain('width: 0%');
    wrapper.unmount();
  });

  it('disconnects the observer on unmount', () => {
    const wrapper = mountWidget();
    wrapper.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
