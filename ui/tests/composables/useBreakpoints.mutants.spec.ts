import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';

function setWidth(value: number) {
  Object.defineProperty(globalThis, 'innerWidth', {
    value,
    writable: true,
    configurable: true,
  });
}

describe('useBreakpoints mutants', () => {
  const originalInnerWidth = globalThis.innerWidth;
  const originalRaf = globalThis.requestAnimationFrame;
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    while (wrappers.length > 0) wrappers.pop()?.unmount();
    setWidth(originalInnerWidth);
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: originalRaf,
      writable: true,
      configurable: true,
    });
  });

  async function mountComposable() {
    const { useBreakpoints } = await import('@/composables/useBreakpoints');
    let result!: ReturnType<typeof useBreakpoints>;
    const wrapper = mount(
      defineComponent({
        setup() {
          result = useBreakpoints();
          return () => null;
        },
      }),
    );
    wrappers.push(wrapper);
    return result;
  }

  function stubRaf() {
    const callbacks: FrameRequestCallback[] = [];
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => {
        callbacks.push(cb);
        return callbacks.length;
      },
      writable: true,
      configurable: true,
    });
    return callbacks;
  }

  it.each([
    [767, true, true],
    [768, false, true],
    [769, false, true],
    [1023, false, true],
    [1024, false, false],
    [1025, false, false],
  ])('initial width %i gives isMobile=%s windowNarrow=%s', async (width, mobile, narrow) => {
    setWidth(width);
    const { isMobile, windowNarrow, windowWidth } = await mountComposable();
    expect(windowWidth.value).toBe(width);
    expect(isMobile.value).toBe(mobile);
    expect(windowNarrow.value).toBe(narrow);
  });

  it.each([
    [767, true, true],
    [768, false, true],
    [1023, false, true],
    [1024, false, false],
    [1500, false, false],
    [400, true, true],
  ])('after a resize to %i gives isMobile=%s windowNarrow=%s', async (width, mobile, narrow) => {
    setWidth(1200);
    const callbacks = stubRaf();
    const { isMobile, windowNarrow, windowWidth } = await mountComposable();
    setWidth(width);
    globalThis.dispatchEvent(new Event('resize'));
    expect(callbacks).toHaveLength(1);
    callbacks[0](0);
    expect(windowWidth.value).toBe(width);
    expect(isMobile.value).toBe(mobile);
    expect(windowNarrow.value).toBe(narrow);
  });

  it('re-arms after a frame runs so later resizes are handled', async () => {
    setWidth(1200);
    const callbacks = stubRaf();
    const { windowWidth } = await mountComposable();

    setWidth(900);
    globalThis.dispatchEvent(new Event('resize'));
    globalThis.dispatchEvent(new Event('resize'));
    expect(callbacks).toHaveLength(1);
    callbacks[0](0);
    expect(windowWidth.value).toBe(900);

    setWidth(500);
    globalThis.dispatchEvent(new Event('resize'));
    expect(callbacks).toHaveLength(2);
    callbacks[1](0);
    expect(windowWidth.value).toBe(500);
  });

  it('stops listening after unmount', async () => {
    setWidth(1200);
    const callbacks = stubRaf();
    await mountComposable();
    wrappers.pop()?.unmount();
    globalThis.dispatchEvent(new Event('resize'));
    expect(callbacks).toHaveLength(0);
  });
});
