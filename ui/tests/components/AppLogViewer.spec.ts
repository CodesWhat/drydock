import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import AppLogViewer from '@/components/AppLogViewer.vue';
import type { AppLogEntry } from '@/types/log-entry';

const mockTokenizeJson = vi.hoisted(() => vi.fn());

vi.mock('@/utils/json-tokenizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/json-tokenizer')>();
  mockTokenizeJson.mockImplementation(actual.tokenizeJson);
  return {
    ...actual,
    tokenizeJson: mockTokenizeJson,
  };
});

function makeEntry(id: number, overrides: Partial<AppLogEntry> = {}): AppLogEntry {
  const plainLine = overrides.plainLine ?? `line-${id}`;

  return {
    id,
    timestamp: overrides.timestamp ?? `2026-03-19T00:00:0${id}Z`,
    line: overrides.line ?? plainLine,
    plainLine,
    ansiSegments: overrides.ansiSegments ?? [
      {
        text: plainLine,
        color: null,
        bold: false,
        dim: false,
      },
    ],
    json: overrides.json ?? null,
    level: overrides.level,
    channel: overrides.channel,
    component: overrides.component,
  };
}

function mountViewer(props: Record<string, unknown> = {}) {
  return mount(AppLogViewer, {
    props: {
      entries: [],
      newestFirst: false,
      ...props,
    },
    global: {
      stubs: {
        AppIcon: {
          template: '<span class="app-icon-stub" />',
        },
      },
    },
  });
}

function setViewportMetrics(
  viewport: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop: number },
): void {
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    value: metrics.scrollHeight,
  });
  Object.defineProperty(viewport, 'clientHeight', {
    configurable: true,
    value: metrics.clientHeight,
  });
  viewport.scrollTop = metrics.scrollTop;
}

describe('AppLogViewer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    mockTokenizeJson.mockClear();
  });

  it('renders empty state and custom footer status details', () => {
    const wrapper = mountViewer({
      entries: [],
      emptyMessage: 'Nothing to show',
      lineCount: 42,
      statusLabel: 'Connected',
    });

    expect(wrapper.find('[data-test="app-log-viewer"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('Nothing to show');
    expect(wrapper.text()).toContain('42 lines');
    expect(wrapper.text()).toContain('Connected');
  });

  it('renders ANSI segments with expected color, bold, and dim styles', () => {
    const wrapper = mountViewer({
      entries: [
        makeEntry(1, {
          plainLine: 'colored output',
          ansiSegments: [
            {
              text: 'ERR',
              color: 'red',
              bold: true,
              dim: false,
            },
            {
              text: ' low-priority',
              color: null,
              bold: false,
              dim: true,
            },
          ],
        }),
      ],
    });

    const row = wrapper.get('[data-test="container-log-row"]');
    const spanStyles = row.findAll('span').map((segment) => segment.attributes('style') ?? '');

    expect(spanStyles.some((style) => style.includes('color: var(--dd-danger-text)'))).toBe(true);
    expect(spanStyles.some((style) => style.includes('font-weight: 700'))).toBe(true);
    expect(spanStyles.some((style) => style.includes('opacity: var(--dd-opacity-dim)'))).toBe(true);
  });

  it('tokenizes JSON log entries into semantic token classes', () => {
    const wrapper = mountViewer({
      entries: [
        makeEntry(1, {
          plainLine: '{"msg":"ok"}',
          json: {
            level: 'info',
            value: {
              msg: 'ok',
              count: 3,
              enabled: true,
              data: null,
            },
            pretty: '{\n  "msg": "ok",\n  "count": 3,\n  "enabled": true,\n  "data": null\n}',
          },
          ansiSegments: [],
        }),
      ],
    });

    expect(wrapper.find('pre').exists()).toBe(true);
    expect(wrapper.find('.json-key').text()).toContain('"msg"');
    expect(wrapper.find('.json-string').text()).toContain('"ok"');
    expect(wrapper.find('.json-number').text()).toContain('3');
    expect(wrapper.find('.json-boolean').text()).toContain('true');
    expect(wrapper.find('.json-null').text()).toContain('null');
    expect(wrapper.findAll('.json-punctuation').length).toBeGreaterThan(0);
    expect(mockTokenizeJson).toHaveBeenCalledWith(
      '{\n  "msg": "ok",\n  "count": 3,\n  "enabled": true,\n  "data": null\n}',
    );
  });

  it('virtualizes large log streams and keeps absolute line numbers while scrolling', async () => {
    const wrapper = mountViewer({
      autoScrollPinned: false,
      entries: Array.from({ length: 1000 }, (_, index) =>
        makeEntry(index + 1, { plainLine: `stream-line-${index + 1}` }),
      ),
    });
    const viewport = wrapper.get('[data-test="app-log-viewport"]');
    setViewportMetrics(viewport.element as HTMLElement, {
      scrollHeight: 28_000,
      clientHeight: 140,
      scrollTop: 0,
    });
    await viewport.trigger('scroll');
    await nextTick();

    const initialRows = wrapper.findAll('[data-test="container-log-row"]');
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(100);
    expect(wrapper.find('[data-test="app-log-bottom-spacer"]').exists()).toBe(true);
    const virtualStatus = wrapper.get('[data-test="app-log-virtual-status"]');
    expect(virtualStatus.attributes('role')).toBe('status');
    expect(virtualStatus.attributes('aria-live')).toBeUndefined();
    expect(virtualStatus.text()).toBe('1000 lines');

    (viewport.element as HTMLElement).scrollTop = 14_000;
    await viewport.trigger('scroll');
    await nextTick();

    const scrolledRows = wrapper.findAll('[data-test="container-log-row"]');
    expect(scrolledRows.length).toBeLessThan(100);
    expect(scrolledRows[0].text()).toContain('stream-line-');
    expect(
      Number(scrolledRows[0].find('[data-test="container-log-line-number"]').text()),
    ).toBeGreaterThan(400);
    expect(wrapper.find('[data-test="app-log-top-spacer"]').exists()).toBe(true);
  });

  it('recalculates the virtual window from ResizeObserver row-height corrections', async () => {
    const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class CapturingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      value: CapturingResizeObserver,
    });

    let wrapper: ReturnType<typeof mountViewer> | undefined;
    try {
      wrapper = mountViewer({
        autoScrollPinned: false,
        entries: Array.from({ length: 500 }, (_, index) =>
          makeEntry(index + 1, { plainLine: `stream-line-${index + 1}` }),
        ),
      });
      const viewport = wrapper.get('[data-test="app-log-viewport"]');
      setViewportMetrics(viewport.element as HTMLElement, {
        scrollHeight: 14_000,
        clientHeight: 140,
        scrollTop: 1_000,
      });
      await viewport.trigger('scroll');
      await nextTick();

      const initialRows = wrapper.findAll('[data-test="container-log-row"]');
      const correctedRow = initialRows[0].element as HTMLElement;
      const correctedId = Number.parseInt(correctedRow.dataset.logEntryId ?? '', 10);
      Object.defineProperty(correctedRow, 'offsetHeight', {
        configurable: true,
        value: 380,
      });

      resizeCallbacks[0](
        [{ target: correctedRow } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      await nextTick();

      expect(Number.isFinite(correctedId)).toBe(true);
      expect(wrapper.findAll('[data-test="container-log-row"]').length).toBeLessThan(
        initialRows.length,
      );
    } finally {
      wrapper?.unmount();
      if (originalResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver);
      } else {
        delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
      }
    }
  });

  it('scrolls a virtualized off-screen search match into the rendered window', async () => {
    const wrapper = mountViewer({
      autoScrollPinned: false,
      entries: Array.from({ length: 1000 }, (_, index) =>
        makeEntry(index + 1, {
          plainLine: index === 899 ? 'unique-offscreen-match' : `line-${index + 1}`,
        }),
      ),
    });
    const viewport = wrapper.get('[data-test="app-log-viewport"]');
    setViewportMetrics(viewport.element as HTMLElement, {
      scrollHeight: 28_000,
      clientHeight: 140,
      scrollTop: 0,
    });
    await viewport.trigger('scroll');
    await wrapper
      .get('[data-test="container-log-search-input"]')
      .setValue('unique-offscreen-match');
    await wrapper.get('[data-test="container-log-next-match"]').trigger('click');
    await nextTick();
    await nextTick();

    expect(viewport.element.scrollTop).toBeGreaterThan(20_000);
    expect(wrapper.text()).toContain('unique-offscreen-match');
  });

  it('keeps JSON strings with trailing escaped backslashes intact', () => {
    const wrapper = mountViewer({
      entries: [
        makeEntry(1, {
          plainLine: '{"path":"C:\\\\temp\\\\"}',
          json: {
            level: 'info',
            value: {
              path: 'C:\\temp\\',
            },
            pretty: '{\n  "path": "C:\\\\temp\\\\"\n}',
          },
          ansiSegments: [],
        }),
      ],
    });

    const stringTokens = wrapper.findAll('.json-string').map((token) => token.text());

    expect(stringTokens).toContain('"C:\\\\temp\\\\"');
    expect(stringTokens).not.toContain('"C:\\\\temp\\\\"}');
    expect(wrapper.find('.json-key').text()).toContain('"path"');
    expect(wrapper.findAll('.json-punctuation').some((token) => token.text() === '}')).toBe(true);
  });

  it('emits pause and pin toggle events from toolbar controls', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1)],
      paused: false,
      autoScrollPinned: true,
    });

    await wrapper.get('[data-test="container-log-toggle-pause"]').trigger('click');
    await wrapper.get('[data-test="container-log-toggle-pin"]').trigger('click');

    expect(wrapper.emitted('toggle-pause')).toHaveLength(1);
    expect(wrapper.emitted('toggle-pin')).toHaveLength(1);
  });

  it('pins and scrolls to bottom when pinning from an unpinned state', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1)],
      autoScrollPinned: false,
    });

    const viewport = wrapper.get('div.overflow-y-auto.font-mono').element as HTMLElement;
    setViewportMetrics(viewport, {
      scrollHeight: 700,
      clientHeight: 100,
      scrollTop: 10,
    });

    await wrapper.get('[data-test="container-log-toggle-pin"]').trigger('click');
    await nextTick();

    expect(wrapper.emitted('toggle-pin')).toHaveLength(1);
    expect(viewport.scrollTop).toBe(700);
  });

  it('emits pin toggle on user scroll when leaving bottom proximity', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1)],
      autoScrollPinned: true,
    });

    const viewport = wrapper.get('div.overflow-y-auto.font-mono').element as HTMLElement;
    setViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 100,
      scrollTop: 100,
    });

    await wrapper.get('div.overflow-y-auto.font-mono').trigger('scroll');

    expect(wrapper.emitted('toggle-pin')).toHaveLength(1);
  });

  it('emits pin toggle on user scroll when newest-first mode returns near the top edge', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1)],
      autoScrollPinned: false,
      newestFirst: true,
    });

    const viewport = wrapper.get('div.overflow-y-auto.font-mono').element as HTMLElement;
    setViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 100,
      scrollTop: 27,
    });

    await wrapper.get('div.overflow-y-auto.font-mono').trigger('scroll');

    expect(wrapper.emitted('toggle-pin')).toHaveLength(1);
  });

  it('does not emit pin toggle at the newest-first near-edge boundary', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1)],
      autoScrollPinned: false,
      newestFirst: true,
    });

    const viewport = wrapper.get('div.overflow-y-auto.font-mono').element as HTMLElement;
    setViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 100,
      scrollTop: 28,
    });

    await wrapper.get('div.overflow-y-auto.font-mono').trigger('scroll');

    expect(wrapper.emitted('toggle-pin')).toBeUndefined();
  });

  it('supports search highlighting and next-match navigation with scroll targeting', async () => {
    const wrapper = mountViewer({
      entries: [
        makeEntry(1, { plainLine: 'alpha started' }),
        makeEntry(2, { plainLine: 'beta step' }),
        makeEntry(3, { plainLine: 'alpha finished' }),
      ],
    });

    await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
    await nextTick();

    const rows = wrapper.findAll('[data-test="container-log-row"]');
    for (const row of rows) {
      (row.element as HTMLElement).scrollIntoView = vi.fn();
    }

    expect(wrapper.get('[data-test="container-log-match-index"]').text()).toBe('1 / 2');
    expect(rows[0].classes()).toContain('ring-1');
    expect(rows[0].classes()).toContain('bg-drydock-secondary/10');
    expect(rows[2].classes()).toContain('ring-1');

    await wrapper.get('[data-test="container-log-next-match"]').trigger('click');
    await nextTick();

    expect(wrapper.get('[data-test="container-log-match-index"]').text()).toBe('2 / 2');
    expect(rows[2].classes()).toContain('bg-drydock-secondary/10');
    expect((rows[2].element as HTMLElement).scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
    });
  });

  it('surfaces regex errors and disables match navigation when regex is invalid', async () => {
    const wrapper = mountViewer({
      entries: [makeEntry(1, { plainLine: 'hello world' })],
    });

    await wrapper.get('[data-test="container-log-regex-toggle"]').trigger('click');
    await wrapper.get('[data-test="container-log-search-input"]').setValue('[');
    await nextTick();

    expect(wrapper.text()).toContain('Invalid regular expression');
    expect(
      wrapper.get('[data-test="container-log-prev-match"]').attributes('disabled'),
    ).toBeDefined();
    expect(
      wrapper.get('[data-test="container-log-next-match"]').attributes('disabled'),
    ).toBeDefined();
  });

  it('copies formatted logs to clipboard and shows a temporary success state', async () => {
    vi.useFakeTimers();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText,
      },
    });

    const wrapper = mountViewer({
      entries: [
        makeEntry(1, {
          timestamp: '2026-03-19T00:00:00Z',
          channel: 'stdout',
          component: 'api',
          plainLine: 'ready',
        }),
        makeEntry(2, {
          timestamp: '2026-03-19T00:00:01Z',
          level: 'warn',
          component: 'worker',
          plainLine: 'retrying',
        }),
      ],
    });

    await wrapper.get('[data-test="container-log-copy"]').trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledWith(
      '2026-03-19T00:00:00Z STDOUT api ready\n2026-03-19T00:00:01Z WARN worker retrying',
    );
    const copyBtn = wrapper
      .findAllComponents({ name: 'AppIconButton' })
      .find((component) => component.attributes('data-test') === 'container-log-copy');
    if (!copyBtn) {
      throw new Error('Copy button component not found');
    }
    expect(copyBtn.props('icon')).toBe('check');

    vi.advanceTimersByTime(2000);
    await nextTick();

    expect(copyBtn.props('icon')).toBe('copy');
  });

  it('shows a temporary failed state when the clipboard write does not succeed', async () => {
    vi.useFakeTimers();

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    document.execCommand = vi.fn().mockReturnValue(false);

    const wrapper = mountViewer({
      entries: [makeEntry(1, { plainLine: 'boom' })],
    });

    await wrapper.get('[data-test="container-log-copy"]').trigger('click');
    await flushPromises();

    const copyBtn = wrapper
      .findAllComponents({ name: 'AppIconButton' })
      .find((component) => component.attributes('data-test') === 'container-log-copy');
    if (!copyBtn) {
      throw new Error('Copy button component not found');
    }
    expect(copyBtn.props('icon')).toBe('xmark');
    expect(copyBtn.props('variant')).toBe('danger');
    expect(copyBtn.props('tooltip')).toBe('Copy failed');

    vi.advanceTimersByTime(2000);
    await nextTick();

    expect(copyBtn.props('icon')).toBe('copy');
    expect(copyBtn.props('variant')).toBe('muted');

    delete (document as any).execCommand;
  });

  it('keeps the success indicator visible through a rapid second copy instead of letting the first timer clear it early', async () => {
    vi.useFakeTimers();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText,
      },
    });

    const wrapper = mountViewer({
      entries: [makeEntry(1, { plainLine: 'ready' })],
    });

    const copyBtn = wrapper
      .findAllComponents({ name: 'AppIconButton' })
      .find((component) => component.attributes('data-test') === 'container-log-copy');
    if (!copyBtn) {
      throw new Error('Copy button component not found');
    }

    await wrapper.get('[data-test="container-log-copy"]').trigger('click');
    await flushPromises();
    expect(copyBtn.props('icon')).toBe('check');

    // Second click 1000ms later should cancel the first timer and reset the
    // 2s window from this click instead.
    vi.advanceTimersByTime(1000);
    await wrapper.get('[data-test="container-log-copy"]').trigger('click');
    await flushPromises();
    expect(copyBtn.props('icon')).toBe('check');

    // Advance past where the FIRST timer would have fired (1000ms + 1000ms = 2000ms
    // from the first click) — the indicator must still be set because the
    // second click's timer replaced it.
    vi.advanceTimersByTime(1000);
    await nextTick();
    expect(copyBtn.props('icon')).toBe('check');

    // Advance the remaining time for the second click's own 2s window.
    vi.advanceTimersByTime(1000);
    await nextTick();
    expect(copyBtn.props('icon')).toBe('copy');
  });

  describe('search filter mode', () => {
    it('shows all entries in highlight mode (default)', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
          makeEntry(3, { plainLine: 'alpha finished' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(3);
    });

    it('shows only matching entries when filter mode is active', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
          makeEntry(3, { plainLine: 'alpha finished' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      const rows = wrapper.findAll('[data-test="container-log-row"]');
      expect(rows).toHaveLength(2);
      expect(rows[0].text()).toContain('alpha started');
      expect(rows[1].text()).toContain('alpha finished');
    });

    it('shows filtered line count in footer when filter mode is active', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
          makeEntry(3, { plainLine: 'alpha finished' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      const count = wrapper.get('[data-test="container-log-line-count"]');
      expect(count.text()).toBe('2 / 3 lines');

      await wrapper.setProps({
        entries: [makeEntry(2), makeEntry(3, { plainLine: 'alpha finished' }), makeEntry(4)],
        statusLabel: 'Offline',
      });
      expect(count.text()).toBe('1 / 3 lines');
      expect(wrapper.text()).toContain('Offline');

      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      expect(count.text()).toBe('3 lines');
    });

    it('restores all entries when filter mode is toggled off', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
          makeEntry(3, { plainLine: 'alpha finished' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(2);

      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(3);
    });

    it('shows all entries when filter mode is on but search is cleared', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(1);

      await wrapper.get('[data-test="container-log-search-input"]').setValue('');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(2);
    });

    it('shows empty state when filter mode is on with no matches', async () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'alpha started' }),
          makeEntry(2, { plainLine: 'beta step' }),
        ],
      });

      await wrapper.get('[data-test="container-log-search-input"]').setValue('alpha');
      await nextTick();
      await wrapper.get('[data-test="container-log-filter-toggle"]').trigger('click');
      await nextTick();

      await wrapper.get('[data-test="container-log-search-input"]').setValue('zzzzz');
      await nextTick();

      expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(0);
      expect(wrapper.text()).toContain('No matching entries');
    });
  });

  describe('sort order toggle', () => {
    it('displays entries oldest-first by default', () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'first' }),
          makeEntry(2, { plainLine: 'second' }),
          makeEntry(3, { plainLine: 'third' }),
        ],
      });

      const rows = wrapper.findAll('[data-test="container-log-row"]');
      expect(rows[0].text()).toContain('first');
      expect(rows[2].text()).toContain('third');
    });

    it('renders entries newest-first when controlled by the parent', () => {
      const wrapper = mountViewer({
        entries: [
          makeEntry(1, { plainLine: 'first' }),
          makeEntry(2, { plainLine: 'second' }),
          makeEntry(3, { plainLine: 'third' }),
        ],
        newestFirst: true,
      });

      const rows = wrapper.findAll('[data-test="container-log-row"]');
      expect(rows[0].text()).toContain('third');
      expect(rows[2].text()).toContain('first');
    });

    it('reuses the newest-first display array when streamed entries are appended', async () => {
      const entries = ref([
        makeEntry(1, { plainLine: 'first' }),
        makeEntry(2, { plainLine: 'second' }),
      ]);
      const Harness = defineComponent({
        components: { AppLogViewer },
        setup() {
          return { entries };
        },
        template: '<AppLogViewer :entries="entries" :newest-first="true" />',
      });
      const wrapper = mount(Harness, {
        global: {
          stubs: {
            AppIcon: {
              template: '<span class="app-icon-stub" />',
            },
          },
        },
      });
      const viewer = wrapper.getComponent(AppLogViewer);
      const initialDisplayEntries = (viewer.vm.$ as any).setupState.displayEntries
        .value as AppLogEntry[];

      entries.value.push(makeEntry(3, { plainLine: 'third' }));
      await nextTick();

      const nextDisplayEntries = (viewer.vm.$ as any).setupState.displayEntries
        .value as AppLogEntry[];
      expect(nextDisplayEntries).toBe(initialDisplayEntries);

      const rows = viewer.findAll('[data-test="container-log-row"]');
      expect(rows).toHaveLength(3);
      expect(rows[0].text()).toContain('third');
      expect(rows[1].text()).toContain('second');
      expect(rows[2].text()).toContain('first');
    });

    it('keeps an unpinned virtual reader anchored across a newest-first batch prepend', async () => {
      const entries = ref(
        Array.from({ length: 500 }, (_, index) =>
          makeEntry(index + 1, { plainLine: `stream-line-${index + 1}` }),
        ),
      );
      const Harness = defineComponent({
        components: { AppLogViewer },
        setup() {
          return { entries };
        },
        template:
          '<AppLogViewer :entries="entries" :newest-first="true" :auto-scroll-pinned="false" />',
      });
      const wrapper = mount(Harness, {
        global: {
          stubs: {
            AppIcon: { template: '<span class="app-icon-stub" />' },
          },
        },
      });
      const viewer = wrapper.getComponent(AppLogViewer);
      const viewport = viewer.get('[data-test="app-log-viewport"]');
      setViewportMetrics(viewport.element as HTMLElement, {
        scrollHeight: 14_000,
        clientHeight: 140,
        scrollTop: 1_000,
      });
      await viewport.trigger('scroll');
      await nextTick();
      const firstRenderedId = viewer
        .findAll('[data-test="container-log-row"]')[0]
        .attributes('data-log-entry-id');

      entries.value.push(
        ...Array.from({ length: 25 }, (_, index) =>
          makeEntry(501 + index, { plainLine: `stream-line-${501 + index}` }),
        ),
      );
      await nextTick();
      await nextTick();

      expect(viewport.element.scrollTop).toBe(1_700);
      expect(
        viewer.findAll('[data-test="container-log-row"]')[0].attributes('data-log-entry-id'),
      ).toBe(firstRenderedId);
    });

    it('refreshes newest-first rows when a full ring buffer rolls over at constant length', async () => {
      const entries = ref([
        makeEntry(1, { plainLine: 'first' }),
        makeEntry(2, { plainLine: 'second' }),
      ]);
      const Harness = defineComponent({
        components: { AppLogViewer },
        setup() {
          return { entries };
        },
        template: '<AppLogViewer :entries="entries" :newest-first="true" />',
      });
      const wrapper = mount(Harness, {
        global: {
          stubs: {
            AppIcon: { template: '<span class="app-icon-stub" />' },
          },
        },
      });

      entries.value = [entries.value[1], makeEntry(3, { plainLine: 'third' })];
      await nextTick();

      const rows = wrapper.findAll('[data-test="container-log-row"]');
      expect(rows).toHaveLength(2);
      expect(rows[0].text()).toContain('third');
      expect(rows[1].text()).toContain('second');
      expect(wrapper.text()).not.toContain('first');
    });

    it('emits newestFirst updates when sort toggle is clicked', async () => {
      const wrapper = mountViewer({
        entries: [makeEntry(1, { plainLine: 'first' }), makeEntry(2, { plainLine: 'second' })],
      });

      await wrapper.get('[data-test="container-log-sort-toggle"]').trigger('click');
      expect(wrapper.emitted('update:newestFirst')).toEqual([[true]]);

      await wrapper.setProps({ newestFirst: true });
      await wrapper.get('[data-test="container-log-sort-toggle"]').trigger('click');
      expect(wrapper.emitted('update:newestFirst')).toEqual([[true], [false]]);
    });
  });
});
