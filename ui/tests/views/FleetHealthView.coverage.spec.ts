import { flushPromises } from '@vue/test-utils';
import { getAgentRoster, getAgents } from '@/services/agent';
import { getAllContainers } from '@/services/container';
import { getAllWatchers } from '@/services/watcher';
import FleetHealthView from '@/views/FleetHealthView.vue';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/container', () => ({ getAllContainers: vi.fn() }));
vi.mock('@/services/agent', () => ({ getAgents: vi.fn(), getAgentRoster: vi.fn() }));
vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
  refreshWatcherInventory: vi.fn(),
}));

describe('FleetHealthView coverage', () => {
  beforeEach(() => {
    vi.mocked(getAllContainers).mockReset();
    vi.mocked(getAgents).mockResolvedValue([]);
    vi.mocked(getAgentRoster).mockResolvedValue([]);
    vi.mocked(getAllWatchers).mockResolvedValue([]);
  });

  it('retries the container list on reload and swallows a repeated failure', async () => {
    vi.mocked(getAllContainers).mockRejectedValue(new Error('list unavailable'));
    const wrapper = mountWithPlugins(FleetHealthView);
    await flushPromises();
    expect(getAllContainers).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-test="fleet-health-reload"]').trigger('click');
    await flushPromises();

    expect(getAllContainers).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="fleet-health-reload"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('does not refetch the container list on reload once the inventory is available', async () => {
    vi.mocked(getAllContainers).mockResolvedValue([{ id: 'a', name: 'a' }] as never);
    const wrapper = mountWithPlugins(FleetHealthView);
    await flushPromises();

    await wrapper.get('[data-test="fleet-health-reload"]').trigger('click');
    await flushPromises();

    expect(getAllContainers).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
