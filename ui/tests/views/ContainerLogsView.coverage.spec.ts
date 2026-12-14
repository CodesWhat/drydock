import { flushPromises, mount } from '@vue/test-utils';
import { setI18nLocale } from '@/boot/i18n';
import ContainerLogsView from '@/views/ContainerLogsView.vue';

const mocks = vi.hoisted(() => ({
  params: { id: 'container-1' as unknown },
  status: 'running' as string | undefined,
  getAllContainers: vi.fn(),
  mapApiContainer: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    get params() {
      return { id: mocks.params.id };
    },
  }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: mocks.getAllContainers,
}));

vi.mock('@/utils/container-mapper', () => ({
  mapApiContainer: mocks.mapApiContainer,
}));

function mountView() {
  return mount(ContainerLogsView, {
    global: {
      stubs: {
        ContainerLogs: {
          props: ['containerId', 'containerName'],
          template: '<div data-test="container-logs-stub" :data-id="containerId" />',
        },
      },
    },
  });
}

describe('ContainerLogsView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setI18nLocale('en');
    mocks.params.id = 'container-1';
    mocks.status = 'running';
    mocks.getAllContainers.mockResolvedValue([{ id: 'container-1', name: 'web' }]);
    mocks.mapApiContainer.mockImplementation((c: Record<string, unknown>) => ({
      id: c.id,
      name: c.name,
      image: 'nginx:latest',
      status: mocks.status,
    }));
  });

  it('uses the first entry of an array route param', async () => {
    mocks.params.id = ['container-1', 'ignored'];
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.get('[data-test="container-logs-stub"]').attributes('data-id')).toBe(
      'container-1',
    );
  });

  it('falls back to an empty id for an empty array and for a missing param', async () => {
    mocks.params.id = [];
    mocks.getAllContainers.mockResolvedValue([]);
    const emptyArray = mountView();
    await flushPromises();
    expect(emptyArray.find('[data-test="container-logs-stub"]').exists()).toBe(false);

    mocks.params.id = undefined;
    const missing = mountView();
    await flushPromises();
    expect(missing.find('[data-test="container-logs-stub"]').exists()).toBe(false);
  });

  it('matches a container by name when the id differs', async () => {
    mocks.params.id = 'web';
    const wrapper = mountView();
    await flushPromises();
    expect(mocks.mapApiContainer).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="container-logs-stub"]').exists()).toBe(true);
  });

  it('renders a status outside the translated catalog as-is', async () => {
    mocks.status = 'weirdstatus';
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.text()).toContain('weirdstatus');
  });

  it('shows the unknown label when the container has no status', async () => {
    mocks.status = undefined;
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.text()).toContain('unknown');
  });
});
