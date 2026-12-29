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

const route = vi.hoisted(() => ({ query: {} as Record<string, string> }));
vi.mock('vue-router', () => ({
  useRoute: () => route,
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

const messages = [
  ['agents', AgentsView, 'No agents configured yet', 'No agents match your filters'],
  [
    'auth providers',
    AuthView,
    'No authentication providers configured yet',
    'No providers match your filters',
  ],
  [
    'registries',
    RegistriesView,
    'No registries configured yet',
    'No registries match your filters',
  ],
  ['hosts', ServersView, 'No hosts configured yet', 'No hosts match your filters'],
  ['watchers', WatchersView, 'No watchers configured yet', 'No watchers match your filters'],
] as const;

async function mountEmpty(view: (typeof messages)[number][1]) {
  for (const request of [getAgents, getAllAuthentications, getAllRegistries, getAllWatchers]) {
    vi.mocked(request).mockResolvedValue([]);
  }
  const wrapper = mountWithPlugins(view, { global: { stubs: dataViewStubs } });
  await flushPromises();
  return wrapper;
}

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

  it.each(messages)('says nothing is configured when %s is empty', async (_n, view, none) => {
    route.query = {};
    const wrapper = await mountEmpty(view);
    expect(wrapper.find('.empty-state span').text()).toBe(none);
    expect(wrapper.find('.clear-empty').exists()).toBe(false);
    wrapper.unmount();
  });

  it.each(messages)(
    'blames the filter for %s only when one is on',
    async (name, view, _none, filtered) => {
      route.query = { q: 'zzz' };
      const wrapper = await mountEmpty(view);
      // The hosts view doesn't read the query string, so type into its search box.
      if (name === 'hosts') await wrapper.find('.data-filter-bar input').setValue('zzz');
      expect(wrapper.find('.empty-state span').text()).toBe(filtered);
      route.query = {};
      wrapper.unmount();
    },
  );
});
