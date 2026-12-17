import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { getLog, getLogComponents, getLogEntries } from '@/services/log';
import LogsView from '@/views/LogsView.vue';

const stream = await vi.hoisted(async () => {
  const { ref } = await import('vue');
  return {
    entries: ref<unknown[]>([]),
    status: ref('disconnected'),
    connect: vi.fn(),
    disconnect: vi.fn(),
    updateFilters: vi.fn(),
    clear: vi.fn(),
  };
});

vi.mock('@/services/log', () => ({
  getLog: vi.fn(),
  getLogEntries: vi.fn(),
  getLogComponents: vi.fn(),
}));

vi.mock('@/composables/useSystemLogStream', () => ({
  useSystemLogStream: () => stream,
}));

const logsTabStub = defineComponent({
  props: [
    'logLevel',
    'entries',
    'loading',
    'error',
    'logLevelFilter',
    'tail',
    'componentFilter',
    'components',
    'streamingEnabled',
    'streamingConnected',
  ],
  emits: [
    'update:log-level-filter',
    'update:tail',
    'update:component-filter',
    'update:streaming-enabled',
    'toggle-pause',
    'retry',
  ],
  template: '<div data-test="logs-tab-stub" />',
});

function mountView() {
  return mount(LogsView, { global: { stubs: { ConfigLogsTab: logsTabStub } } });
}

function tab(wrapper: ReturnType<typeof mountView>) {
  return wrapper.getComponent(logsTabStub);
}

describe('LogsView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stream.entries.value = [];
    stream.status.value = 'disconnected';
    vi.mocked(getLog).mockResolvedValue({ level: 'info' });
    vi.mocked(getLogComponents).mockResolvedValue(['watcher']);
    vi.mocked(getLogEntries).mockResolvedValue([]);
  });

  it('maps streamed entries and reports the connected state', async () => {
    stream.entries.value = [
      { timestamp: 1, displayTimestamp: '10:00', level: 'info', component: 'api', msg: 'hello' },
      { timestamp: 2, displayTimestamp: '10:01', level: 'warn', component: 'api', msg: 'again' },
    ];
    stream.status.value = 'connected';
    const wrapper = mountView();
    await flushPromises();
    expect(tab(wrapper).props('entries')).toHaveLength(2);
    expect(tab(wrapper).props('streamingConnected')).toBe(true);
    expect(tab(wrapper).props('components')).toEqual(['watcher']);
    expect(stream.connect).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('falls back to an unknown level when the initial level read fails or has no level', async () => {
    vi.mocked(getLog).mockRejectedValue(new Error('down'));
    vi.mocked(getLogComponents).mockRejectedValue(new Error('down'));
    const failed = mountView();
    await flushPromises();
    expect(tab(failed).props('logLevel')).toBe('unknown');
    expect(tab(failed).props('components')).toEqual([]);
    failed.unmount();

    vi.mocked(getLog).mockResolvedValue({} as never);
    const empty = mountView();
    await flushPromises();
    expect(tab(empty).props('logLevel')).toBe('unknown');
    empty.unmount();
  });

  it('refreshes from the API when streaming is switched off and tolerates odd responses', async () => {
    vi.mocked(getLog)
      .mockResolvedValueOnce({ level: 'info' })
      .mockRejectedValueOnce(new Error('level down'));
    vi.mocked(getLogEntries).mockResolvedValue(null as never);
    const wrapper = mountView();
    await flushPromises();
    tab(wrapper).vm.$emit('update:streaming-enabled', false);
    await flushPromises();
    expect(stream.disconnect).toHaveBeenCalledTimes(1);
    expect(stream.clear).toHaveBeenCalledTimes(1);
    expect(tab(wrapper).props('logLevel')).toBe('unknown');
    expect(tab(wrapper).props('entries')).toEqual([]);
    expect(tab(wrapper).props('error')).toBe('');
    wrapper.unmount();
  });

  it('uses an unknown level when the refreshed level response has none', async () => {
    vi.mocked(getLogEntries).mockResolvedValue([
      { timestamp: 'not-a-date', msg: 'a' },
      { timestamp: 5, message: 'b', level: 'error', component: 'x', displayTimestamp: 't' },
      {},
    ] as never);
    const wrapper = mountView();
    await flushPromises();
    vi.mocked(getLog).mockResolvedValue({} as never);
    tab(wrapper).vm.$emit('update:streaming-enabled', false);
    await flushPromises();
    expect(tab(wrapper).props('logLevel')).toBe('unknown');
    expect(tab(wrapper).props('entries')).toHaveLength(3);
    wrapper.unmount();
  });
});
