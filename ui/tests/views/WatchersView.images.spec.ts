import { flushPromises } from '@vue/test-utils';
import WatcherImagesEditor from '@/components/WatcherImagesEditor.vue';
import { setCurrentAuthority } from '@/composables/useCan';
import { resetPreferences } from '@/preferences/store';
import WatchersView from '@/views/WatchersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

describe('watcher detail image list editor', () => {
  beforeEach(() => resetPreferences());
  afterEach(() => {
    vi.unstubAllGlobals();
    setCurrentAuthority(undefined);
  });

  async function openDetail(type: string, agent?: string) {
    const watcher = {
      id: `${type}.files`,
      name: 'files',
      type,
      agent,
      configuration: {},
    };
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        requests.push(path);
        if (path === '/api/v1/watchers') return Response.json({ data: [watcher], total: 1 });
        if (path.startsWith('/api/v1/watchers/')) return Response.json(watcher);
        if (path === '/api/v1/config/editor/watchers/files/images')
          return Response.json({
            watcher: 'files',
            path: '/config/images.yml',
            available: true,
            revision: 'r'.repeat(43),
            writable: true,
            entries: [{ name: 'web', image: 'nginx:1', labels: {}, raw: 'nginx:1' }],
          });
        throw new Error(`Unexpected request: ${path}`);
      }),
    );
    const wrapper = mountWithPlugins(WatchersView, { global: { stubs: dataViewStubs } });
    await flushPromises();
    await wrapper.get('.row-click-first').trigger('click');
    await flushPromises();
    return { wrapper, requests };
  }

  it('offers the image list editor on a file watcher and loads it for that watcher', async () => {
    const { wrapper, requests } = await openDetail('file');
    const editor = wrapper.getComponent(WatcherImagesEditor);
    expect(editor.props('name')).toBe('files');
    expect(requests).not.toContain('/api/v1/config/editor/watchers/files/images');
    await editor.get('[data-testid="open-images"]').trigger('click');
    await flushPromises();
    expect(requests).toContain('/api/v1/config/editor/watchers/files/images');
    expect(editor.get('[data-testid="images-entry-image"]').text()).toBe('nginx:1');
  });

  it('does not offer it on a watcher that is not a file watcher', async () => {
    const { wrapper } = await openDetail('docker');
    expect(wrapper.findComponent(WatcherImagesEditor).exists()).toBe(false);
  });

  it('does not offer it on a file watcher that runs on an agent', async () => {
    const { wrapper } = await openDetail('file', 'edge');
    expect(wrapper.findComponent(WatcherImagesEditor).exists()).toBe(false);
  });

  it('hides it from a user who is not an admin', async () => {
    setCurrentAuthority({ role: 'operator', scopes: ['read', 'write'] });
    const { wrapper } = await openDetail('file');
    expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(false);
  });
});
