import { defineComponent, h } from 'vue';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { mountWithPlugins } from '../helpers/mount';

function mountHost(handlers: Parameters<typeof useKeyboardShortcuts>[0] = {}) {
  let result!: ReturnType<typeof useKeyboardShortcuts>;
  const Host = defineComponent({
    setup() {
      result = useKeyboardShortcuts(handlers);
      return () => h('div');
    },
  });
  const wrapper = mountWithPlugins(Host);
  return { wrapper, result };
}

function press(key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true });
  document.body.dispatchEvent(event);
  return event;
}

describe('useKeyboardShortcuts mutants', () => {
  it('exposes the shortcuts overlay', () => {
    const { wrapper, result } = mountHost();

    expect(result.shortcutsOverlay).toBeDefined();
    expect(result.shortcutsOverlay.visible.value).toBe(false);
    wrapper.unmount();
  });

  it('ignores keys other than the shortcut keys', () => {
    const onFocusSearch = vi.fn();
    const { wrapper } = mountHost({ onFocusSearch });

    const event = press('a');

    expect(onFocusSearch).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    wrapper.unmount();
  });

  it('only closes the overlay on Escape when it is open', () => {
    const onEscapeSearch = vi.fn();
    const { wrapper, result } = mountHost({ onEscapeSearch });
    const close = vi.spyOn(result.shortcutsOverlay, 'close');

    press('Escape');
    expect(close).not.toHaveBeenCalled();
    expect(onEscapeSearch).toHaveBeenCalledTimes(1);

    result.shortcutsOverlay.open();
    press('Escape');
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.shortcutsOverlay.visible.value).toBe(false);
    wrapper.unmount();
  });
});
