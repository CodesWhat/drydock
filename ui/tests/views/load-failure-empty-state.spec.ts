import { flushPromises } from '@vue/test-utils';
import { getAgents } from '@/services/agent';
import { getAllAuthentications } from '@/services/authentication';
import { getAllRegistries } from '@/services/registry';
import { getAllWatchers } from '@/services/watcher';
import AgentsView from '@/views/AgentsView.vue';
import AuthView from '@/views/AuthView.vue';
import RegistriesView from '@/views/RegistriesView.vue';
import ServersView from '@/views/ServersView.vue';
import WatchersView from '@/views/WatchersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

const failed = () => Promise.reject(new Error('boom'));
vi.mock('@/services/agent', () => ({ getAgents: vi.fn(), getAgentLogEntries: vi.fn() }));
vi.mock('@/services/authentication', () => ({
  getAllAuthentications: vi.fn(),
  getAuthentication: vi.fn(),
}));
vi.mock('@/services/registry', () => ({ getAllRegistries: vi.fn(), getRegistry: vi.fn() }));
vi.mock('@/services/watcher', () => ({ getAllWatchers: vi.fn(), getWatcher: vi.fn() }));
vi.mock('@/services/server', () => ({ getServer: vi.fn(() => Promise.resolve({})) }));

const views = [
  ['agents', AgentsView],
  ['auth providers', AuthView],
  ['registries', RegistriesView],
  ['hosts', ServersView],
  ['watchers', WatchersView],
] as const;

describe('list views after a failed load', () => {
  it.each(views)('does not blame filters for the empty %s list', async (_name, view) => {
    for (const request of [getAgents, getAllAuthentications, getAllRegistries, getAllWatchers]) {
      vi.mocked(request).mockImplementation(failed);
    }
    const wrapper = mountWithPlugins(view, { global: { stubs: dataViewStubs } });
    await flushPromises();
    expect(wrapper.find('.empty-state').exists()).toBe(false);
    wrapper.unmount();
  });

  it.each(views)('still shows the empty state when %s loads with nothing', async (_name, view) => {
    for (const request of [getAgents, getAllAuthentications, getAllRegistries, getAllWatchers]) {
      vi.mocked(request).mockResolvedValue([]);
    }
    const wrapper = mountWithPlugins(view, { global: { stubs: dataViewStubs } });
    await flushPromises();
    expect(wrapper.find('.empty-state').exists()).toBe(true);
    wrapper.unmount();
  });
});
