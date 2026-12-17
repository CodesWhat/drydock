import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppLogViewer from '@/components/AppLogViewer.vue';
import ContainerLogs from '@/components/containers/ContainerLogs.vue';
import { preferences, resetPreferences } from '@/preferences/store';

type Frame = { type: 'stdout' | 'stderr'; ts: string; displayTs: string; line: string };
type StreamOptions = {
  containerId: string;
  query: Record<string, unknown>;
  onMessage: (frame: Frame) => void;
  onStatus: (status: 'connected' | 'disconnected') => void;
};

const mocks = vi.hoisted(() => {
  const options: unknown[] = [];
  const makeHandle = () => ({
    update: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    close: vi.fn(),
    isPaused: vi.fn(() => false),
  });
  const handles: ReturnType<typeof makeHandle>[] = [];
  return {
    options,
    handles,
    createConnection: vi.fn((opts: unknown) => {
      options.push(opts);
      const handle = makeHandle();
      handles.push(handle);
      return handle;
    }),
    downloadLogs: vi.fn(async (..._args: unknown[]) => new Blob(['x'])),
  };
});

vi.mock('@/services/logs', () => ({
  createContainerLogStreamConnection: mocks.createConnection,
  downloadContainerLogs: mocks.downloadLogs,
  toLogTailValue: (value: number | 'all') => (value === 'all' ? 2147483647 : value),
}));

function latest(): StreamOptions {
  return mocks.options[mocks.options.length - 1] as StreamOptions;
}

function latestHandle() {
  return mocks.handles[mocks.handles.length - 1];
}

function frame(line: string, overrides: Partial<Frame> = {}): Frame {
  return {
    type: 'stdout',
    ts: '2026-03-15T00:00:00Z',
    displayTs: '[00:00:00.000]',
    line,
    ...overrides,
  };
}

function mountLogs(props: Record<string, unknown> = {}) {
  return mount(ContainerLogs, {
    props: { containerId: 'container-1', containerName: 'web-app', ...props },
    attachTo: document.body,
    global: {
      stubs: {
        AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
      },
    },
  });
}

describe('ContainerLogs coverage', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.options.length = 0;
    mocks.handles.length = 0;
    mocks.downloadLogs.mockImplementation(async () => new Blob(['x']));
    localStorage.clear();
    resetPreferences();
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('does not connect without a container id and ignores pause toggles', async () => {
    const wrapper = mountLogs({ containerId: '' });
    expect(mocks.createConnection).not.toHaveBeenCalled();

    await wrapper.get('[data-test="container-log-toggle-pause"]').trigger('click');
    expect(wrapper.findComponent(AppLogViewer).props('paused')).toBe(false);
    wrapper.unmount();
  });

  it('closes the stream on unmount', () => {
    const wrapper = mountLogs();
    const handle = latestHandle();
    wrapper.unmount();
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('reconnects with cleared entries when the container id changes', async () => {
    const wrapper = mountLogs();
    const firstHandle = latestHandle();
    latest().onMessage(frame('old line'));
    await nextTick();
    expect(wrapper.text()).toContain('old line');

    await wrapper.setProps({ containerId: 'container-2' });
    await nextTick();

    expect(firstHandle.close).toHaveBeenCalledTimes(1);
    expect(mocks.createConnection).toHaveBeenCalledTimes(2);
    expect(latest().containerId).toBe('container-2');
    expect(latest().query.since).toBeUndefined();
    expect(wrapper.text()).not.toContain('old line');
    wrapper.unmount();
  });

  it('drops frames while paused and shows the paused status until resumed', async () => {
    const wrapper = mountLogs();
    latest().onStatus('connected');
    await nextTick();

    const pause = wrapper.get('[data-test="container-log-toggle-pause"]');
    await pause.trigger('click');
    expect(latestHandle().pause).toHaveBeenCalledTimes(1);
    expect(wrapper.findComponent(AppLogViewer).props('statusColor')).toBe('var(--dd-warning)');

    latest().onMessage(frame('while paused'));
    await nextTick();
    expect(wrapper.text()).not.toContain('while paused');

    await pause.trigger('click');
    expect(latestHandle().resume).toHaveBeenCalledTimes(1);
    latest().onStatus('connected');
    await nextTick();
    expect(wrapper.findComponent(AppLogViewer).props('statusColor')).toBe('var(--dd-success)');

    latest().onStatus('disconnected');
    await nextTick();
    expect(wrapper.findComponent(AppLogViewer).props('statusColor')).toBe('var(--dd-danger)');
    wrapper.unmount();
  });

  it('tracks the newest timestamp and passes it on stream updates and reconnects', async () => {
    const wrapper = mountLogs();
    latest().onMessage(frame('a', { ts: '2026-03-15T00:00:10Z' }));
    latest().onMessage(frame('b', { ts: '2026-03-15T00:00:05Z' }));
    latest().onMessage(frame('c', { ts: '2026-03-15T00:00:20Z' }));
    latest().onMessage(frame('d', { ts: 'not-a-timestamp' }));
    await nextTick();

    await wrapper.get('[data-test="container-log-toggle-stderr"]').trigger('click');
    const expectedSince = Math.floor(Date.parse('2026-03-15T00:00:20Z') / 1000);
    expect(latestHandle().update).toHaveBeenCalledWith(
      expect.objectContaining({ stderr: false, stdout: true, since: expectedSince, follow: true }),
    );

    const stdoutToggle = wrapper.findAll('button').find((b) => b.text() === 'stdout');
    expect(stdoutToggle).toBeDefined();
    await stdoutToggle?.trigger('click');
    expect(latestHandle().update).toHaveBeenLastCalledWith(
      expect.objectContaining({ stdout: false, stderr: false }),
    );

    await wrapper.findAll('select')[0].setValue('all');
    await nextTick();
    expect(mocks.createConnection).toHaveBeenCalledTimes(2);
    expect(latest().query.tail).toBe(2147483647);
    expect(latest().query.since).toBeUndefined();
    expect(wrapper.findAll('[data-test="container-log-row"]')).toHaveLength(0);
    wrapper.unmount();
  });

  it('filters by stdout visibility and by JSON log level', async () => {
    const wrapper = mountLogs();
    expect(wrapper.findAll('select')).toHaveLength(1);

    latest().onMessage(frame('{"level":"warn","msg":"careful"}'));
    latest().onMessage(frame('{"level":"error","msg":"broken"}', { type: 'stderr' }));
    latest().onMessage(frame('{"msg":"no level"}'));
    latest().onMessage(frame('plain stdout'));
    await nextTick();

    const selects = wrapper.findAll('select');
    expect(selects).toHaveLength(2);
    expect(selects[1].findAll('option').map((o) => o.text())).toEqual([
      'All Levels',
      'error',
      'warn',
    ]);

    await selects[1].setValue('error');
    let rows = wrapper.findAll('[data-test="container-log-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('broken');
    expect(rows[0].text()).toContain('stderr');

    await selects[1].setValue('all');
    const stdoutToggle = wrapper.findAll('button').find((b) => b.text() === 'stdout');
    await stdoutToggle?.trigger('click');
    rows = wrapper.findAll('[data-test="container-log-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('broken');
    wrapper.unmount();
  });

  it('keeps only the newest 5000 entries', async () => {
    const wrapper = mountLogs();
    for (let index = 0; index < 5002; index += 1) {
      latest().onMessage(frame(`line-${index}`));
    }
    await nextTick();

    const viewer = wrapper.findComponent(AppLogViewer);
    expect(viewer.props('lineCount')).toBe(5000);
    const entries = viewer.props('entries') as { plainLine: string }[];
    expect(entries[0].plainLine).toBe('line-2');
    expect(entries[entries.length - 1].plainLine).toBe('line-5001');
    wrapper.unmount();
  });

  it('renders a dash prefix for frames without a channel', async () => {
    const wrapper = mountLogs();
    latest().onMessage(frame('mystery', { type: undefined as unknown as 'stdout' }));
    await nextTick();

    const row = wrapper.get('[data-test="container-log-row"]');
    expect(row.text()).toContain('-');
    wrapper.unmount();
  });

  it('toggles the auto-scroll pin and persists the sort preference', async () => {
    const wrapper = mountLogs();
    const viewer = wrapper.findComponent(AppLogViewer);
    expect(viewer.props('autoScrollPinned')).toBe(true);

    await wrapper.get('[data-test="container-log-toggle-pin"]').trigger('click');
    expect(viewer.props('autoScrollPinned')).toBe(false);

    expect(preferences.views.logs.newestFirst).toBe(false);
    await wrapper.get('[data-test="container-log-sort-toggle"]').trigger('click');
    expect(preferences.views.logs.newestFirst).toBe(true);
    wrapper.unmount();
  });

  it('shows a download error and ignores clicks while a download is running', async () => {
    let rejectDownload!: (reason?: unknown) => void;
    mocks.downloadLogs.mockImplementation(
      () =>
        new Promise<Blob>((_resolve, reject) => {
          rejectDownload = reject;
        }),
    );
    const wrapper = mountLogs();
    const download = wrapper.get('[data-test="container-log-download"]');

    await download.trigger('click');
    await download.trigger('click');
    expect(mocks.downloadLogs).toHaveBeenCalledTimes(1);
    expect(download.classes()).toContain('opacity-50');

    rejectDownload(new Error('fail'));
    await flushPromises();

    expect(wrapper.text()).toContain('Unable to download logs');
    expect(download.classes()).not.toContain('opacity-50');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('sanitizes the download file name and falls back for blank names', async () => {
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });

    const named = mountLogs({ containerName: ' my app/x ' });
    await named.get('[data-test="container-log-download"]').trigger('click');
    await flushPromises();
    named.unmount();

    const blank = mountLogs({ containerName: '   ' });
    await blank.get('[data-test="container-log-download"]').trigger('click');
    await flushPromises();
    blank.unmount();

    expect(names).toEqual(['my-app-x-logs.log', 'container-logs.log']);
  });
});
