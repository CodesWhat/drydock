import { flushPromises } from '@vue/test-utils';
import ContainerVolumeRow from '@/components/containers/ContainerVolumeRow.vue';
import { setCurrentAuthority } from '@/composables/useCan';
import { mountWithPlugins } from '../../helpers/mount';

const mocks = vi.hoisted(() => ({ listVolumeFiles: vi.fn() }));

vi.mock('@/services/volume', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/volume')>()),
  listVolumeFiles: mocks.listVolumeFiles,
}));

const mounted: Array<{ unmount: () => void }> = [];

function row(props: Record<string, unknown>) {
  const wrapper = mountWithPlugins(ContainerVolumeRow, {
    props: { container: {}, ...props } as never,
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('ContainerVolumeRow', () => {
  beforeEach(() => {
    mocks.listVolumeFiles.mockReset();
    mocks.listVolumeFiles.mockResolvedValue({
      volume: 'data',
      watcher: 'local',
      path: '/',
      entries: [],
      truncated: false,
      inUse: false,
    });
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
    setCurrentAuthority(undefined);
  });

  it('shows the binding text', () => {
    const wrapper = row({ volume: 'data:/var/lib/data:ro' });

    expect(wrapper.text()).toContain('data:/var/lib/data:ro');
  });

  it('offers Browse for a named volume', () => {
    const wrapper = row({ volume: 'data:/var/lib/data' });

    const button = wrapper.get('[data-test="volume-browse"]');
    expect(button.text()).toBe('Browse');
    expect(button.attributes('title')).toBe('Browse files in volume data');
  });

  it('offers no Browse for a bind mount', () => {
    const wrapper = row({ volume: '/srv/data:/var/lib/data' });

    expect(wrapper.find('[data-test="volume-browse"]').exists()).toBe(false);
  });

  it('hides Browse from users without the admin scope', () => {
    setCurrentAuthority({ role: 'operator', scopes: ['read', 'operate'] });
    const wrapper = row({ volume: 'data:/var/lib/data' });

    expect(wrapper.find('[data-test="volume-browse"]').exists()).toBe(false);
  });

  it('shows Browse to an admin', () => {
    setCurrentAuthority({ role: 'admin', scopes: ['read', 'admin'] });
    const wrapper = row({ volume: 'data:/var/lib/data' });

    expect(wrapper.find('[data-test="volume-browse"]').exists()).toBe(true);
  });

  it('uses the tighter spacing in compact mode', () => {
    const regular = row({ volume: 'data:/app' });
    const compact = row({ volume: 'data:/app', compact: true });

    expect(regular.classes()).toContain('py-2');
    expect(compact.classes()).toContain('py-1.5');
    expect(compact.classes()).toContain('text-2xs-plus');
  });

  async function browse(container: Record<string, unknown>) {
    const wrapper = row({ volume: 'data:/app', container });
    await wrapper.get('[data-test="volume-browse"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('opens the browser on the volume and leaves the watcher out when the container has none', async () => {
    await browse({});

    expect(document.body.querySelector('[data-test="volume-browser"]')).not.toBeNull();
    expect(mocks.listVolumeFiles).toHaveBeenCalledWith('data', '/', undefined);
  });

  it('browses through the container watcher', async () => {
    await browse({ watcher: 'local' });

    expect(mocks.listVolumeFiles).toHaveBeenCalledWith('data', '/', 'local');
  });

  it('addresses an agent container by the agent watcher id', async () => {
    await browse({ watcher: 'main', agent: 'edge' });

    expect(mocks.listVolumeFiles).toHaveBeenCalledWith('data', '/', 'edge.docker.main');
  });

  it('closes the browser', async () => {
    await browse({});

    document.body.querySelector<HTMLElement>('[data-test="volume-browser-close"]')?.click();
    await flushPromises();

    expect(document.body.querySelector('[data-test="volume-browser"]')).toBeNull();
  });
});
