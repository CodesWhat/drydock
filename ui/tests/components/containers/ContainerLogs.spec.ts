import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { setI18nLocale } from '@/boot/i18n';
import ContainerLogs from '@/components/containers/ContainerLogs.vue';
import { preferences, resetPreferences } from '@/preferences/store';

const mocks = vi.hoisted(() => {
  type StreamOptions = {
    onMessage: (frame: {
      type: 'stdout' | 'stderr';
      ts: string;
      displayTs: string;
      line: string;
    }) => void;
    onStatus?: (status: 'connected' | 'disconnected') => void;
    query?: Record<string, unknown>;
    containerId: string;
  };

  let latestOptions: StreamOptions | null = null;
  const handle = {
    update: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    close: vi.fn(),
    isPaused: vi.fn(() => false),
  };

  return {
    handle,
    createConnection: vi.fn((options: StreamOptions) => {
      latestOptions = options;
      return handle;
    }),
    downloadLogs: vi.fn(async () => new Blob(['downloaded'], { type: 'text/plain' })),
    getLatestOptions: () => latestOptions,
  };
});

vi.mock('@/services/logs', () => ({
  createContainerLogStreamConnection: mocks.createConnection,
  downloadContainerLogs: mocks.downloadLogs,
  toLogTailValue: (value: number | 'all') => (value === 'all' ? 2147483647 : value),
}));

describe('ContainerLogs', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetPreferences();
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  function mountComponent(props: Record<string, unknown> = {}) {
    return mount(ContainerLogs, {
      props: {
        containerId: 'container-1',
        containerName: 'web-app',
        ...props,
      },
      attachTo: document.body,
      global: {
        stubs: {
          AppIcon: {
            template: '<span class="app-icon-stub" />',
            props: ['name', 'size'],
          },
        },
      },
    });
  }

  it.each([
    {
      locale: 'de',
      tail: 'Letzte 100 Zeilen',
      all: 'Alle Zeilen',
      paused: 'Pausiert',
      live: 'Aktiv',
      offline: 'Nicht verbunden',
    },
    {
      locale: 'ar',
      tail: 'آخر 100 سطر',
      all: 'كل السطور',
      paused: 'متوقف مؤقتًا',
      live: 'مباشر',
      offline: 'غير متصل',
    },
  ] as const)(
    'localizes log controls in %s without reconnecting',
    async ({ locale, tail, all, paused, live, offline }) => {
      setI18nLocale('en');
      const wrapper = mountComponent();
      try {
        expect(wrapper.text()).toContain('Tail 100');
        setI18nLocale(locale);
        await nextTick();
        expect(wrapper.findAll('option').map((option) => option.text())).toEqual(
          expect.arrayContaining([tail, all]),
        );
        expect(wrapper.text()).toContain(offline);
        mocks.getLatestOptions()?.onStatus?.('connected');
        await nextTick();
        expect(wrapper.text()).toContain(live);
        await wrapper.find('[data-test="container-log-toggle-pause"]').trigger('click');
        expect(wrapper.text()).toContain(paused);
        expect(mocks.handle.pause).toHaveBeenCalledTimes(1);
        expect(mocks.createConnection).toHaveBeenCalledTimes(1);
        expect(mocks.handle.update).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
        setI18nLocale('en');
      }
    },
  );

  it('creates a stream connection and renders incoming log frames', async () => {
    const wrapper = mountComponent();

    expect(mocks.createConnection).toHaveBeenCalledTimes(1);
    const latestOptions = mocks.getLatestOptions();
    if (!latestOptions) {
      throw new Error('Missing stream options');
    }

    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:00Z',
      displayTs: '[00:00:00.000]',
      line: 'plain line',
    });
    latestOptions.onMessage({
      type: 'stderr',
      ts: '2026-03-15T00:00:01Z',
      displayTs: '[00:00:01.000]',
      line: '{"level":"error","msg":"boom"}',
    });
    await nextTick();

    expect(wrapper.text()).toContain('plain line');
    expect(wrapper.text()).toContain('boom');
    expect(wrapper.text()).toContain('[00:00:00.000]');
    expect(wrapper.text()).toContain('[00:00:01.000]');
    expect(wrapper.findAll('[data-test="container-log-row"]').length).toBe(2);
  });

  it('filters stream types and updates stream query when toggles change', async () => {
    const wrapper = mountComponent();
    const latestOptions = mocks.getLatestOptions();
    if (!latestOptions) {
      throw new Error('Missing stream options');
    }

    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:00Z',
      displayTs: '[00:00:00.000]',
      line: 'stdout line',
    });
    latestOptions.onMessage({
      type: 'stderr',
      ts: '2026-03-15T00:00:01Z',
      displayTs: '[00:00:01.000]',
      line: 'stderr line',
    });
    await nextTick();

    expect(wrapper.text()).toContain('stdout line');
    expect(wrapper.text()).toContain('stderr line');

    const stderrToggle = wrapper.find('[data-test="container-log-toggle-stderr"]');
    await stderrToggle.trigger('click');

    expect(wrapper.text()).toContain('stdout line');
    expect(wrapper.text()).not.toContain('stderr line');
    expect(mocks.handle.update).toHaveBeenCalled();
  });

  describe('with both stream toggles off', () => {
    async function mountWithBothOff() {
      const wrapper = mountComponent();
      mocks.getLatestOptions()?.onStatus?.('connected');
      for (const type of ['stdout', 'stderr'] as const) {
        mocks.getLatestOptions()?.onMessage({
          type,
          ts: '2026-03-15T00:00:10Z',
          displayTs: '00:00:10',
          line: `${type} line`,
        });
      }
      await toggle(wrapper, 'stderr');
      mocks.handle.update.mockClear();
      await toggle(wrapper, 'stdout');
      return wrapper;
    }

    async function toggle(wrapper: ReturnType<typeof mountComponent>, label: string) {
      const button = wrapper.findAll('button').find((candidate) => candidate.text() === label);
      await button?.trigger('click');
    }

    it('keeps the connection and its status and hides every line', async () => {
      const wrapper = await mountWithBothOff();

      expect(mocks.handle.update).not.toHaveBeenCalled();
      expect(mocks.handle.close).not.toHaveBeenCalled();
      expect(mocks.createConnection).toHaveBeenCalledTimes(1);
      expect(wrapper.text()).toContain('Live');
      expect(wrapper.text()).not.toContain('stdout line');
      expect(wrapper.text()).not.toContain('stderr line');
      wrapper.unmount();
    });

    it('updates the stream with the chosen streams once one is turned back on', async () => {
      const wrapper = await mountWithBothOff();

      await toggle(wrapper, 'stderr');

      expect(mocks.handle.update).toHaveBeenCalledTimes(1);
      expect(mocks.handle.update).toHaveBeenCalledWith(
        expect.objectContaining({ stdout: false, stderr: true, since: 1773532810 }),
      );
      expect(wrapper.text()).toContain('stderr line');
      wrapper.unmount();
    });

    it.each(['tail size', 'container'])(
      'asks for both streams when the %s changes, and still hides the lines',
      async (change) => {
        const wrapper = await mountWithBothOff();

        if (change === 'container') {
          await wrapper.setProps({ containerId: 'container-2' });
        } else {
          await wrapper.find('select').setValue('500');
        }
        mocks.getLatestOptions()?.onMessage({
          type: 'stdout',
          ts: '2026-03-15T00:00:20Z',
          displayTs: '00:00:20',
          line: 'later line',
        });
        await nextTick();

        expect(mocks.createConnection).toHaveBeenCalledTimes(2);
        expect(mocks.getLatestOptions()?.query).toMatchObject({ stdout: true, stderr: true });
        expect(wrapper.text()).not.toContain('later line');
        wrapper.unmount();
      },
    );

    it('disables the download', async () => {
      const wrapper = await mountWithBothOff();
      const download = wrapper.get('[data-test="container-log-download"]');

      expect(download.attributes('disabled')).toBeDefined();
      expect(download.classes()).toContain('opacity-50');
      await download.trigger('click');
      expect(mocks.downloadLogs).not.toHaveBeenCalled();

      await toggle(wrapper, 'stdout');
      expect(download.attributes('disabled')).toBeUndefined();
      expect(download.classes()).not.toContain('opacity-50');
      wrapper.unmount();
    });
  });

  it('supports regex search, match navigation, and pause/resume controls', async () => {
    const wrapper = mountComponent();
    const latestOptions = mocks.getLatestOptions();
    if (!latestOptions) {
      throw new Error('Missing stream options');
    }

    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:00Z',
      displayTs: '[00:00:00.000]',
      line: 'alpha',
    });
    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:01Z',
      displayTs: '[00:00:01.000]',
      line: 'beta',
    });
    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:02Z',
      displayTs: '[00:00:02.000]',
      line: 'alpha-2',
    });
    await nextTick();

    await wrapper.find('[data-test="container-log-search-input"]').setValue('alpha');
    await wrapper.find('[data-test="container-log-regex-toggle"]').trigger('click');
    await nextTick();

    const rows = wrapper.findAll('[data-test="container-log-row"]');
    const highlightedRows = rows.filter((row) => row.classes().includes('ring-1'));
    expect(highlightedRows.length).toBe(2);

    await wrapper.find('[data-test="container-log-next-match"]').trigger('click');
    expect(wrapper.find('[data-test="container-log-match-index"]').text()).toContain('2 / 2');

    const pauseButton = wrapper.find('[data-test="container-log-toggle-pause"]');
    await pauseButton.trigger('click');
    expect(mocks.handle.pause).toHaveBeenCalledTimes(1);

    await pauseButton.trigger('click');
    expect(mocks.handle.resume).toHaveBeenCalledTimes(1);
  });

  it('uses the persisted log sort preference when the viewer remounts', async () => {
    preferences.views.logs.newestFirst = true;

    const wrapper = mountComponent();
    const latestOptions = mocks.getLatestOptions();
    if (!latestOptions) {
      throw new Error('Missing stream options');
    }

    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:00Z',
      displayTs: '[00:00:00.000]',
      line: 'first',
    });
    latestOptions.onMessage({
      type: 'stdout',
      ts: '2026-03-15T00:00:01Z',
      displayTs: '[00:00:01.000]',
      line: 'second',
    });
    await nextTick();

    const rows = wrapper.findAll('[data-test="container-log-row"]');
    expect(rows[0].text()).toContain('second');
    expect(rows[1].text()).toContain('first');
  });

  it('gives the tail select and the search input accessible names', () => {
    const wrapper = mountComponent();
    const tail = wrapper.findAll('select')[0];
    expect(tail.attributes('aria-label')).toBe('Number of log lines');
    expect(
      wrapper.get('[data-test="container-log-search-input"]').attributes('aria-label'),
    ).toBeTruthy();
  });

  it('downloads current log selection as a .log file', async () => {
    const appendSpy = vi.spyOn(document.body, 'appendChild');
    const removeSpy = vi.spyOn(document.body, 'removeChild');

    try {
      const wrapper = mountComponent();

      await wrapper.find('[data-test="container-log-download"]').trigger('click');

      expect(mocks.downloadLogs).toHaveBeenCalledWith('container-1', expect.any(Object));
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
      expect(appendSpy).toHaveBeenCalled();
      expect(removeSpy).toHaveBeenCalled();
    } finally {
      appendSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});
