import AgentDetailLogsTab from '@/components/agents/AgentDetailLogsTab.vue';
import { mountWithPlugins } from '../helpers/mount';

function factory(props: Record<string, unknown> = {}) {
  return mountWithPlugins(AgentDetailLogsTab, {
    props: {
      logs: [{ displayTimestamp: '10:00', level: 'info', component: 'api', message: 'hello' }],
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
        AppButton: { template: '<button><slot /></button>' },
        AppIconButton: true,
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

  it('shows the offline state in the footer when the agent is disconnected', () => {
    const wrapper = factory({ status: 'disconnected' });

    expect(wrapper.text()).toContain('Offline');
    expect(wrapper.html()).toContain('var(--dd-danger)');
  });

  it('emits refresh when Enter is pressed in the component filter', async () => {
    const wrapper = factory();

    await wrapper.get('[data-testid="agent-log-component-filter"]').trigger('keyup.enter');

    expect(wrapper.emitted('refresh')).toHaveLength(1);
  });
});
