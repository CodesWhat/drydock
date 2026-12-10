import { mount } from '@vue/test-utils';
import { defineComponent, type Ref, ref } from 'vue';
import { useDashboardDragAutoScroll } from '@/views/dashboard/useDashboardDragAutoScroll';

const originalRaf = globalThis.requestAnimationFrame;
const originalCaf = globalThis.cancelAnimationFrame;

function pointerEvent(
  target: EventTarget,
  type: string,
  init: { clientY: number; pointerId?: number },
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const props: PropertyDescriptorMap = { clientY: { value: init.clientY } };
  if (typeof init.pointerId === 'number') {
    props.pointerId = { value: init.pointerId };
  }
  Object.defineProperties(event, props);
  target.dispatchEvent(event);
}

function installFrames() {
  const callbacks: FrameRequestCallback[] = [];
  const raf = vi.fn((callback: FrameRequestCallback) => {
    callbacks.push(callback);
    return callbacks.length;
  });
  const caf = vi.fn();
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: raf,
    writable: true,
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: caf,
    writable: true,
  });
  return { callbacks, raf, caf };
}

function mountHarness() {
  let editMode!: Ref<boolean>;
  let stop!: () => void;
  const Harness = defineComponent({
    setup() {
      const dashboardScrollEl = ref<HTMLElement | null>(null);
      editMode = ref(true);
      const api = useDashboardDragAutoScroll({ editMode, dashboardScrollEl });
      stop = api.stopDashboardDragAutoScroll;
      return { dashboardScrollEl, ...api };
    },
    template: `
      <div ref="dashboardScrollEl" @pointerdown.capture="handleDashboardGridPointerDown">
        <button type="button" class="drag-handle">Drag</button>
      </div>
    `,
  });
  const wrapper = mount(Harness, { attachTo: document.body });
  const scrollEl = wrapper.element as HTMLElement;
  Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1_200 });
  scrollEl.scrollTop = 100;
  vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
  const handle = wrapper.find('.drag-handle').element;
  return { wrapper, scrollEl, editMode, handle, stop: () => stop() };
}

describe('useDashboardDragAutoScroll mutants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      value: originalRaf,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      value: originalCaf,
      writable: true,
    });
  });

  it('does not scroll or reschedule a stale tick that runs after edit mode turned off', async () => {
    const { callbacks, raf } = installFrames();
    const { wrapper, scrollEl, editMode, handle } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      pointerEvent(window, 'pointermove', { pointerId: 1, clientY: 395 });
      expect(raf).toHaveBeenCalledTimes(1);

      // The edit-mode watcher has not flushed yet, so only the first guard in the tick can stop it.
      editMode.value = false;
      callbacks[0](0);

      expect(scrollEl.scrollTop).toBe(100);
      expect(raf).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps an out-of-range scrollTop when the pointer sits between both edges', async () => {
    const { callbacks } = installFrames();
    const { wrapper, scrollEl, handle } = mountHarness();
    try {
      scrollEl.scrollTop = 1_000;
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 200 });
      pointerEvent(window, 'pointermove', { pointerId: 1, clientY: 200 });
      callbacks[0](0);
      // A zero delta must not run the clamp (max scroll is 800 here).
      expect(scrollEl.scrollTop).toBe(1_000);
    } finally {
      wrapper.unmount();
    }
  });

  it('does not scroll on a fresh pointerdown until the pointer actually moves', async () => {
    const { callbacks } = installFrames();
    const { wrapper, scrollEl, handle } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      callbacks[0](0);
      expect(scrollEl.scrollTop).toBe(100);

      // A second pointerdown without a stop resets the moved flag again.
      pointerEvent(window, 'pointermove', { pointerId: 1, clientY: 395 });
      callbacks[1](0);
      expect(scrollEl.scrollTop).toBeGreaterThan(100);
      const scrolled = scrollEl.scrollTop;
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      callbacks[2](0);
      expect(scrollEl.scrollTop).toBe(scrolled);
    } finally {
      wrapper.unmount();
    }
  });

  it('ignores pointermove from a different pointer id', async () => {
    const { callbacks } = installFrames();
    const { wrapper, scrollEl, handle } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { pointerId: 7, clientY: 200 });
      pointerEvent(window, 'pointermove', { pointerId: 7, clientY: 200 });
      pointerEvent(window, 'pointermove', { pointerId: 8, clientY: 395 });
      callbacks[0](0);
      expect(scrollEl.scrollTop).toBe(100);

      pointerEvent(window, 'pointermove', { pointerId: 7, clientY: 395 });
      callbacks[1](0);
      expect(scrollEl.scrollTop).toBeGreaterThan(100);
    } finally {
      wrapper.unmount();
    }
  });

  it('ends a drag from any pointer id when the pointerdown carried none', async () => {
    const { caf } = installFrames();
    const { wrapper, handle } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { clientY: 390 });
      pointerEvent(window, 'pointerup', { pointerId: 5, clientY: 390 });
      expect(caf).toHaveBeenCalledWith(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['pointerup', 'pointercancel', 'blur'])('stops the loop on window %s', (type) => {
    const { caf } = installFrames();
    const { wrapper, handle } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      pointerEvent(window, type, { pointerId: 1, clientY: 390 });
      expect(caf).toHaveBeenCalledTimes(1);
      expect(caf).toHaveBeenCalledWith(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('exposes stop, which cancels the queued frame and lets a new drag start a new loop', () => {
    const { raf, caf } = installFrames();
    const { wrapper, handle, stop } = mountHarness();
    try {
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      stop();
      expect(caf).toHaveBeenCalledWith(1);
      pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
      expect(raf).toHaveBeenCalledTimes(2);
    } finally {
      wrapper.unmount();
    }
  });

  it('registers each window listener with its event name and removes the same handlers', () => {
    installFrames();
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { wrapper, handle } = mountHarness();
    const registered = new Map<string, unknown[]>();
    for (const call of add.mock.calls) {
      if (['pointermove', 'pointerup', 'pointercancel', 'blur'].includes(call[0])) {
        registered.set(call[0], call.slice(1));
      }
    }
    expect([...registered.keys()].sort()).toEqual([
      'blur',
      'pointercancel',
      'pointermove',
      'pointerup',
    ]);
    expect(registered.get('pointermove')?.[1]).toEqual({ passive: true });
    expect(registered.get('pointerup')?.[1]).toEqual({ passive: true });
    expect(registered.get('pointercancel')?.[1]).toEqual({ passive: true });
    expect(registered.get('blur')?.[1]).toBeUndefined();
    expect(registered.get('pointerup')?.[0]).toBe(registered.get('pointercancel')?.[0]);
    expect(registered.get('pointermove')?.[0]).not.toBe(registered.get('pointerup')?.[0]);

    pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
    wrapper.unmount();

    const removed = new Map<string, unknown>();
    for (const call of remove.mock.calls) {
      removed.set(call[0], call[1]);
    }
    for (const [type, args] of registered) {
      expect(removed.get(type)).toBe(args[0]);
    }
  });

  it('cancels the pending frame and ignores window events after unmount', () => {
    const { caf, raf } = installFrames();
    const { wrapper, handle } = mountHarness();
    pointerEvent(handle, 'pointerdown', { pointerId: 1, clientY: 390 });
    wrapper.unmount();
    expect(caf).toHaveBeenCalledWith(1);
    pointerEvent(window, 'pointermove', { pointerId: 1, clientY: 395 });
    pointerEvent(window, 'pointerup', { pointerId: 1, clientY: 395 });
    window.dispatchEvent(new Event('blur'));
    expect(caf).toHaveBeenCalledTimes(1);
    expect(raf).toHaveBeenCalledTimes(1);
  });
});
