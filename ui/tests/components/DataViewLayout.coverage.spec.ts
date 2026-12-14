import { mount } from '@vue/test-utils';
import DataViewLayout from '@/components/DataViewLayout.vue';

describe('DataViewLayout coverage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('mounts without a ResizeObserver implementation', () => {
    vi.stubGlobal('ResizeObserver', undefined);

    const wrapper = mount(DataViewLayout, { slots: { default: '<p>Content</p>' } });

    expect(wrapper.text()).toContain('Content');
    wrapper.unmount();
  });

  it('ignores a late ResizeObserver callback after the layout unmounted', () => {
    let capturedCallback: ResizeObserverCallback | undefined;
    class CapturingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        capturedCallback = callback;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);

    const wrapper = mount(DataViewLayout, { slots: { default: '<p>Content</p>' } });
    wrapper.unmount();

    capturedCallback?.([] as ResizeObserverEntry[], {} as ResizeObserver);

    expect(wrapper.emitted('content-width') ?? []).toHaveLength(0);
  });
});
