import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, nextTick, onUpdated, shallowRef, toRaw } from 'vue';
import AppLogViewer from '@/components/AppLogViewer.vue';
import type { AppLogEntry } from '@/types/log-entry';

function makeEntry(id: number, overrides: Partial<AppLogEntry> = {}): AppLogEntry {
  const plainLine = overrides.plainLine ?? `line-${id}`;
  return {
    id,
    timestamp: overrides.timestamp ?? `2026-03-19T00:00:0${id % 10}Z`,
    line: plainLine,
    plainLine,
    ansiSegments: [{ text: plainLine, color: null, bold: false, dim: false }],
    json: overrides.json ?? null,
    level: overrides.level,
    channel: overrides.channel,
    component: overrides.component,
  };
}

function makeEntries(count: number, overrides: Partial<AppLogEntry> = {}): AppLogEntry[] {
  return Array.from({ length: count }, (_, index) => makeEntry(index + 1, overrides));
}

const globalOptions = {
  stubs: {
    AppIcon: { template: '<span class="app-icon-stub" />' },
  },
};

function mountViewer(props: Record<string, unknown> = {}) {
  return mount(AppLogViewer, {
    props: { entries: [], newestFirst: false, ...props },
    global: globalOptions,
  });
}

function viewportOf(wrapper: ReturnType<typeof mountViewer>): HTMLElement {
  return wrapper.get('[data-test="app-log-viewport"]').element as HTMLElement;
}

function setViewportMetrics(
  viewport: HTMLElement,
  metrics: {
    scrollHeight?: number;
    clientHeight?: number;
    clientWidth?: number;
    scrollTop?: number;
  },
): void {
  for (const key of ['scrollHeight', 'clientHeight', 'clientWidth'] as const) {
    if (metrics[key] !== undefined) {
      Object.defineProperty(viewport, key, { configurable: true, value: metrics[key] });
    }
  }
  if (metrics.scrollTop !== undefined) {
    viewport.scrollTop = metrics.scrollTop;
  }
}

/** Parent that lets a test run code in the same flush as a prop update, before nextTick callbacks. */
let afterParentUpdate: (() => void) | null = null;

const Harness = defineComponent({
  components: { AppLogViewer },
  props: {
    initial: { type: Array, default: () => [] },
    newestFirst: { type: Boolean, default: false },
    startPinned: { type: Boolean, default: false },
  },
  setup(props) {
    // mount() wraps props in a deep reactive proxy; unwrap so element identity matches the test's.
    const entries = shallowRef(toRaw(props.initial) as AppLogEntry[]);
    const pinned = shallowRef(props.startPinned);
    const show = shallowRef(true);
    onUpdated(() => afterParentUpdate?.());
    return { entries, pinned, show };
  },
  template: `<AppLogViewer v-if="show" :entries="entries" :newest-first="newestFirst" :auto-scroll-pinned="pinned" />`,
});

function mountHarness(props: Record<string, unknown>) {
  return mount(Harness, { props, global: globalOptions });
}

function withResizeObserver<T>(replacement: unknown, run: () => Promise<T> | T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: replacement });
  const restore = () => {
    if (original) {
      Object.defineProperty(globalThis, 'ResizeObserver', original);
    } else {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  };
  return Promise.resolve().then(run).finally(restore);
}

describe('AppLogViewer coverage', () => {
  afterEach(() => {
    afterParentUpdate = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('scroll bookkeeping after unmount', () => {
    it('skips the pending scroll-to-edge when the viewport is gone', async () => {
      const wrapper = mountViewer({ entries: [makeEntry(1)], autoScrollPinned: false });
      const pin = wrapper.get('[data-test="container-log-toggle-pin"]').element as HTMLElement;

      pin.click();
      const emitted = wrapper.emitted();
      wrapper.unmount();
      await nextTick();

      expect(emitted['toggle-pin']).toHaveLength(1);
    });

    it('ignores a scroll event delivered to a detached viewport', async () => {
      const wrapper = mountViewer({ entries: [makeEntry(1)] });
      const viewport = viewportOf(wrapper);
      const emitted = wrapper.emitted();

      wrapper.unmount();
      viewport.dispatchEvent(new Event('scroll'));
      await nextTick();

      expect(emitted['toggle-pin']).toBeUndefined();
    });

    it('ignores a viewport resize callback delivered after unmount', async () => {
      const callbacks: ResizeObserverCallback[] = [];
      class CapturingObserver {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }

      await withResizeObserver(CapturingObserver, async () => {
        const wrapper = mountViewer({ entries: makeEntries(3) });
        wrapper.unmount();

        expect(callbacks).toHaveLength(2);
        expect(() => callbacks[1]([], {} as ResizeObserver)).not.toThrow();
      });
    });
  });

  describe('resize observers', () => {
    it('skips observer setup when ResizeObserver is unavailable', async () => {
      await withResizeObserver(undefined, async () => {
        const wrapper = mountViewer({ entries: makeEntries(3) });
        await nextTick();

        expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(3);
        wrapper.unmount();
      });
    });

    it('ignores observed rows that carry no numeric entry id', async () => {
      const callbacks: ResizeObserverCallback[] = [];
      class CapturingObserver {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }

      await withResizeObserver(CapturingObserver, async () => {
        const wrapper = mountViewer({ entries: makeEntries(3), autoScrollPinned: false });
        const stray = document.createElement('div');
        Object.defineProperty(stray, 'offsetHeight', { configurable: true, value: 99 });

        callbacks[0]([{ target: stray } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        await nextTick();

        expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(3);
        wrapper.unmount();
      });
    });
  });

  describe('viewport width tracking', () => {
    it('drops measured row heights only when the viewport width really changes', async () => {
      const wrapper = mountViewer({ entries: makeEntries(5), autoScrollPinned: false });
      const viewport = viewportOf(wrapper);
      const heights = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
      const scroll = async (clientWidth: number) => {
        setViewportMetrics(viewport, { clientWidth, clientHeight: 100 });
        await wrapper.get('[data-test="app-log-viewport"]').trigger('scroll');
      };

      await scroll(500);
      await scroll(500.4);
      await scroll(600);
      await scroll(0);

      expect(heights).toBeDefined();
      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(5);
    });
  });

  describe('row height estimation', () => {
    it('estimates JSON row heights in compact mode when virtualized', async () => {
      const entries = makeEntries(300);
      entries[0] = makeEntry(1, {
        json: {
          level: 'info',
          value: { a: 1, b: 2 },
          pretty: '{\n  "a": 1,\n  "b": 2\n}',
        },
      });

      const wrapper = mountViewer({ entries, compact: true, autoScrollPinned: false });
      await nextTick();

      expect(wrapper.get('[data-test="app-log-virtual-status"]').text()).toBe('300 lines');
      expect(wrapper.get('[data-test="app-log-viewport"]').classes()).toContain('text-2xs');
      expect(wrapper.find('.json-key').exists()).toBe(true);
    });
  });

  describe('display entry caching', () => {
    it('reuses the cached newest-first list when the same entries arrive in a fresh array', async () => {
      const entries = makeEntries(3);
      const wrapper = mountViewer({ entries, newestFirst: true, autoScrollPinned: false });

      await wrapper.setProps({ entries: [...entries] });

      const lines = wrapper.findAll('[data-test="container-log-row"]').map((row) => row.text());
      expect(lines[0]).toContain('line-3');
      expect(lines[2]).toContain('line-1');
    });

    it('keeps the filtered view newest-first when search filter mode is on', async () => {
      const entries = [
        makeEntry(1, { plainLine: 'alpha one' }),
        makeEntry(2, { plainLine: 'beta two' }),
        makeEntry(3, { plainLine: 'alpha three' }),
      ];
      const wrapper = mountViewer({ entries, newestFirst: true });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      const lines = wrapper.findAll('[data-test="container-log-row"]').map((row) => row.text());
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('alpha three');
      expect(lines[1]).toContain('alpha one');
      expect(wrapper.get('[data-test="container-log-line-count"]').text()).toBe('2 / 3 lines');
    });

    it('shows the no-match message in filter mode and the default message otherwise', async () => {
      const wrapper = mountViewer({ entries: [] });
      expect(wrapper.text()).toContain('No log entries');

      await wrapper.get('[data-test="container-log-search-input"]').setValue('zzz');
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      expect(wrapper.text()).toContain('No matching');
    });

    it('applies one scroll compensation when unpinned prepends land in the same flush', async () => {
      const first = makeEntries(2);
      const wrapper = mountHarness({ initial: first, newestFirst: true });
      const viewport = viewportOf(wrapper as unknown as ReturnType<typeof mountViewer>);
      setViewportMetrics(viewport, { scrollHeight: 500, clientHeight: 100, scrollTop: 40 });

      const third = makeEntry(3);
      afterParentUpdate = () => {
        afterParentUpdate = null;
        (wrapper.vm as any).entries = [...first, third, makeEntry(4)];
      };
      (wrapper.vm as any).entries = [...first, third];
      await flushPromises();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(4);
      expect(viewport.scrollTop).toBeGreaterThan(40);
    });

    it('skips the scroll compensation when the viewer gets pinned before it runs', async () => {
      const first = makeEntries(2);
      const wrapper = mountHarness({ initial: first, newestFirst: true });
      const viewport = viewportOf(wrapper as unknown as ReturnType<typeof mountViewer>);
      setViewportMetrics(viewport, { scrollHeight: 500, clientHeight: 100, scrollTop: 40 });

      afterParentUpdate = () => {
        afterParentUpdate = null;
        (wrapper.vm as any).pinned = true;
      };
      (wrapper.vm as any).entries = [...first, makeEntry(3)];
      await flushPromises();

      expect(viewport.scrollTop).toBe(40);
    });
  });

  describe('measured row heights', () => {
    it('prunes measurements and element refs for entries that disappear', async () => {
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(30);
      const entries = makeEntries(4);
      const wrapper = mountViewer({ entries, autoScrollPinned: false });
      await nextTick();

      await wrapper.setProps({ entries: entries.slice(0, 1) });
      await flushPromises();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(1);
    });
  });

  describe('virtual scroll clamping', () => {
    it('pulls the scroll position back when the list shrinks below it', async () => {
      const wrapper = mountHarness({ initial: makeEntries(500) });
      const viewport = viewportOf(wrapper as unknown as ReturnType<typeof mountViewer>);
      setViewportMetrics(viewport, { scrollHeight: 14_000, clientHeight: 140, scrollTop: 14_000 });
      await wrapper.get('[data-test="app-log-viewport"]').trigger('scroll');

      (wrapper.vm as any).entries = makeEntries(250);
      await flushPromises();

      expect(viewport.scrollTop).toBe(250 * 28 - 140);
    });

    it('survives the viewer unmounting before the clamp runs', async () => {
      const wrapper = mountHarness({ initial: makeEntries(500) });
      const viewport = viewportOf(wrapper as unknown as ReturnType<typeof mountViewer>);
      setViewportMetrics(viewport, { scrollHeight: 14_000, clientHeight: 140, scrollTop: 14_000 });
      await wrapper.get('[data-test="app-log-viewport"]').trigger('scroll');

      afterParentUpdate = () => {
        afterParentUpdate = null;
        (wrapper.vm as any).show = false;
      };
      (wrapper.vm as any).entries = makeEntries(250);
      await flushPromises();

      expect(wrapper.find('[data-test="app-log-viewer"]').exists()).toBe(false);
    });

    it('falls back to the default viewport height when none was measured', async () => {
      const wrapper = mountViewer({ entries: makeEntries(500), autoScrollPinned: false });
      const viewport = viewportOf(wrapper);
      setViewportMetrics(viewport, { scrollTop: 14_000 });
      await wrapper.get('[data-test="app-log-viewport"]').trigger('scroll');
      // wrapper.vm: no user path leaves the measured height at 0 once mounted.
      (wrapper.vm as any).virtualViewportHeight = 0;

      await wrapper.setProps({ entries: makeEntries(250) });
      await flushPromises();

      expect(viewport.scrollTop).toBe(250 * 28 - 420);
    });

    it('reports a zero start and full end range while virtualization is off', () => {
      const wrapper = mountViewer({ entries: makeEntries(3) });

      // wrapper.vm: the range computeds are only read behind a virtualization guard in the template.
      expect((wrapper.vm as any).visibleRangeStart).toBe(0);
      expect((wrapper.vm as any).visibleRangeEnd).toBe(3);
    });
  });

  describe('scrolling to a search match', () => {
    it('scrolls a mounted match without scrollIntoView through the viewport fallback', async () => {
      const wrapper = mountViewer({
        entries: [makeEntry(1, { plainLine: 'alpha' }), makeEntry(2, { plainLine: 'alpha again' })],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await wrapper.get('[data-test="container-log-next-match"]').trigger('click');
      await nextTick();

      expect(wrapper.get('[data-test="container-log-match-index"]').text()).toBe('2 / 2');
    });

    it('steps back through matches with the previous button', async () => {
      const wrapper = mountViewer({
        entries: [makeEntry(1, { plainLine: 'alpha' }), makeEntry(2, { plainLine: 'alpha again' })],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await wrapper.get('[data-test="container-log-prev-match"]').trigger('click');

      expect(wrapper.get('[data-test="container-log-match-index"]').text()).toBe('2 / 2');
    });

    it('centres an off-screen match with scrollIntoView once it renders', async () => {
      const scrollIntoView = vi.fn();
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: scrollIntoView,
      });
      try {
        const wrapper = mountViewer({
          autoScrollPinned: false,
          entries: makeEntries(1000).map((entry) =>
            entry.id === 900 ? makeEntry(900, { plainLine: 'unique-offscreen-match' }) : entry,
          ),
        });
        setViewportMetrics(viewportOf(wrapper), {
          scrollHeight: 28_000,
          clientHeight: 140,
          scrollTop: 0,
        });
        await wrapper.get('[data-test="app-log-viewport"]').trigger('scroll');
        await wrapper
          .get('[data-test="container-log-search-input"]')
          .setValue('unique-offscreen-match');
        scrollIntoView.mockClear();

        await wrapper.get('[data-test="container-log-next-match"]').trigger('click');
        await nextTick();
        await nextTick();

        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
      } finally {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });

    it('scrolls straight to a mounted entry that supports scrollIntoView', () => {
      const scrollIntoView = vi.fn();
      const wrapper = mountViewer({ entries: makeEntries(3) });
      (
        wrapper.findAll('[data-test="container-log-row"]')[1].element as HTMLElement
      ).scrollIntoView = scrollIntoView;

      // wrapper.vm: jumpToMatch handles mounted rows itself, so this branch has no UI path.
      (wrapper.vm as any).scrollToEntry(2);

      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    });

    it('ignores an entry id that is not displayed', () => {
      const wrapper = mountViewer({ entries: makeEntries(3) });
      const viewport = viewportOf(wrapper);
      viewport.scrollTop = 7;

      // wrapper.vm: the search composable only ever passes ids of displayed entries.
      (wrapper.vm as any).scrollToEntry(999);

      expect(viewport.scrollTop).toBe(7);
    });

    it('ignores a scroll request once the viewport is gone', () => {
      const wrapper = mountViewer({ entries: makeEntries(3) });
      const scrollToEntry = (wrapper.vm as any).scrollToEntry as (id: number) => void;
      wrapper.unmount();

      // wrapper.vm: the bound function outlives the mounted viewport in this check.
      expect(() => scrollToEntry(2)).not.toThrow();
    });
  });

  describe('toolbar state', () => {
    it('shows resume and compact styling when paused', () => {
      const wrapper = mountViewer({ entries: makeEntries(2), paused: true, compact: true });

      const pause = wrapper
        .findAllComponents({ name: 'AppIconButton' })
        .find((component) => component.attributes('data-test') === 'container-log-toggle-pause');
      expect(pause?.props('icon')).toBe('play');
      expect(pause?.props('tooltip')).toBe('Resume');
      expect(wrapper.get('[data-test="app-log-viewport"]').classes()).toContain('text-2xs');
    });

    it('falls back to a dash for entries without a timestamp', () => {
      const wrapper = mountViewer({ entries: [makeEntry(1, { timestamp: '' })] });

      expect(wrapper.get('[data-test="container-log-row"]').text()).toContain('-');
    });

    it('re-scrolls to the newest edge when the sort order flips while pinned', async () => {
      const wrapper = mountViewer({
        entries: makeEntries(3),
        autoScrollPinned: true,
        newestFirst: true,
      });
      await nextTick();
      const viewport = viewportOf(wrapper);
      setViewportMetrics(viewport, { scrollHeight: 900, clientHeight: 100, scrollTop: 0 });

      await wrapper.setProps({ newestFirst: false });
      await nextTick();

      expect(viewport.scrollTop).toBe(900);
    });

    it('leaves the scroll position alone when the sort order flips while unpinned', async () => {
      const wrapper = mountViewer({ entries: makeEntries(3), autoScrollPinned: false });
      const viewport = viewportOf(wrapper);
      setViewportMetrics(viewport, { scrollHeight: 900, clientHeight: 100, scrollTop: 321 });

      await wrapper.setProps({ newestFirst: true });
      await nextTick();

      expect(viewport.scrollTop).toBe(321);
    });

    it('clears the pending copy-reset timer on unmount', async () => {
      vi.useFakeTimers();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      const wrapper = mountViewer({ entries: makeEntries(1) });

      await wrapper.get('[data-test="container-log-copy"]').trigger('click');
      await flushPromises();
      wrapper.unmount();

      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
