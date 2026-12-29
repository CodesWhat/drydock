import AgentDetailLogsTab from '@/components/agents/AgentDetailLogsTab.vue';
import { mountWithPlugins } from '../helpers/mount';

const log = {
  displayTimestamp: '10:00',
  level: 'info',
  component: 'api',
  message: 'hello',
} as const;

function factory(props: Record<string, unknown> = {}) {
  return mountWithPlugins(AgentDetailLogsTab, {
    props: {
      logs: [log],
      loading: false,
      error: '',
      logLevelFilter: 'all',
      tail: 100,
      componentFilter: '',
      lastFetchedIso: '2026-01-01T00:00:00Z',
      status: 'connected',
      formatLastFetched: (iso: string) => iso,
      ...props,
    },
    global: {
      stubs: {
        AppIcon: true,
      },
    },
  });
}

describe('AgentDetailLogsTab coverage', () => {
  it('keeps connection state separate from snapshot refresh errors', async () => {
    const wrapper = factory({ error: 'Failed to load agent logs' });
    expect(wrapper.text()).toContain('Connected');
    expect(wrapper.text()).not.toContain('Live');
    expect(wrapper.text()).toContain('Failed to load agent logs');
    await wrapper.setProps({ error: '' });
    expect(wrapper.text()).toContain('1 entry');
  });

  it('updates the entry count independently of the connection state', async () => {
    const wrapper = factory({ status: 'disconnected', logs: [] });
    expect(wrapper.text()).toContain('Offline');
    expect(wrapper.html()).toContain('var(--dd-danger)');
    expect(wrapper.text()).toContain('0 entries');
    expect(wrapper.text()).toContain('No log entries found for current filters.');

    await wrapper.setProps({ logs: [log] });
    expect(wrapper.text()).toContain('1 entry');
    expect(wrapper.text()).toContain('Offline');

    await wrapper.setProps({ logs: [log, { ...log, message: 'ready' }], status: 'connected' });
    expect(wrapper.text()).toContain('2 entries');
    expect(wrapper.text()).toContain('Connected');
    expect(wrapper.text()).not.toContain('Offline');
  });

  it('shows severity colors and a placeholder for entries with no component', () => {
    const wrapper = factory({
      logs: [
        { displayTimestamp: '10:00', level: 'error', component: '', message: 'failed' },
        { displayTimestamp: '10:01', level: 'warn', component: 'worker', message: 'retrying' },
        { displayTimestamp: '10:02', level: 'debug', component: 'api', message: 'checking' },
      ],
    });
    const spans = wrapper.findAll('span');
    expect(spans.find((span) => span.text() === 'error')?.attributes('style')).toContain(
      'var(--dd-danger-text)',
    );
    expect(spans.find((span) => span.text() === 'warn')?.attributes('style')).toContain(
      'var(--dd-warning-text)',
    );
    expect(spans.find((span) => span.text() === 'debug')?.attributes('style')).toContain(
      'var(--dd-log-text-muted)',
    );
    expect(spans.some((span) => span.text() === '-')).toBe(true);
  });

  it('emits level, numeric tail and component filter updates', async () => {
    const wrapper = factory();
    await wrapper.get('[data-testid="agent-log-level-filter"]').setValue('warn');
    await wrapper.get('[data-testid="agent-log-tail-filter"]').setValue('500');
    await wrapper.get('[data-testid="agent-log-component-filter"]').setValue('worker');
    expect(wrapper.emitted('update:logLevelFilter')).toEqual([['warn']]);
    expect(wrapper.emitted('update:tail')).toEqual([[500]]);
    expect(wrapper.emitted('update:componentFilter')).toEqual([['worker']]);
  });

  it('disables snapshot actions during loading and re-enables them afterward', async () => {
    const wrapper = factory({ loading: true });
    const apply = wrapper.get<HTMLButtonElement>('[data-testid="agent-log-apply"]');
    const reset = wrapper.findAll('button').find((button) => button.text() === 'Reset');
    const refresh = wrapper.get<HTMLButtonElement>('[data-testid="agent-log-refresh"]');
    const filter = wrapper.get('[data-testid="agent-log-component-filter"]');
    expect(reset).toBeDefined();

    expect(apply.element.disabled).toBe(true);
    expect(reset?.element.disabled).toBe(true);
    expect(refresh.element.disabled).toBe(true);
    await filter.trigger('keyup.enter');
    expect(wrapper.emitted('refresh')).toBeUndefined();

    await wrapper.setProps({ loading: false });
    expect(apply.element.disabled).toBe(false);
    expect(reset?.element.disabled).toBe(false);
    expect(refresh.element.disabled).toBe(false);
    await apply.trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(1);
    await reset?.trigger('click');
    expect(wrapper.emitted('reset')).toHaveLength(1);
    await refresh.trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(2);
    await filter.trigger('keyup.enter');
    expect(wrapper.emitted('refresh')).toHaveLength(3);
  });
});
