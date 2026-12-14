import AgentDetailOverviewTab from '@/components/agents/AgentDetailOverviewTab.vue';
import { mountWithPlugins } from '../helpers/mount';

const agent = {
  name: 'edge-1',
  containers: { total: 3, running: 2, stopped: 1 },
  watchers: [],
  triggers: [],
};

function factory() {
  return mountWithPlugins(AgentDetailOverviewTab, {
    props: {
      agent,
      resourceFields: [
        { label: 'CPU', value: '4', muted: true },
        { label: 'Memory', value: '8 GB' },
      ],
      systemFields: [
        { label: 'OS', value: 'linux', muted: true },
        { label: 'Arch', value: 'arm64' },
      ],
    },
    global: {
      stubs: {
        AgentSigningPanel: true,
        AppIcon: true,
        AppButton: { template: '<button data-testid="view-containers"><slot /></button>' },
      },
    },
  });
}

describe('AgentDetailOverviewTab coverage', () => {
  it('mutes resource and system fields flagged as muted', () => {
    const wrapper = factory();

    const muted = wrapper.findAll('.dd-text-muted').map((el) => el.text());
    expect(muted).toContain('4');
    expect(muted).toContain('linux');
  });

  it('emits view-containers when the containers button is clicked', async () => {
    const wrapper = factory();

    await wrapper.get('[data-testid="view-containers"]').trigger('click');

    expect(wrapper.emitted('view-containers')).toHaveLength(1);
  });
});
