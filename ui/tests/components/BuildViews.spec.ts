import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import BuildAccess from '@/components/builds/BuildAccess.vue';
import BuildActivityBadge from '@/components/builds/BuildActivityBadge.vue';
import BuildComposer from '@/components/builds/BuildComposer.vue';
import BuildDetail from '@/components/builds/BuildDetail.vue';
import BuildList from '@/components/builds/BuildList.vue';
import { writeToClipboard } from '@/composables/useClipboard';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  BuildApiError,
  type BuildCapabilities,
  createBuild,
  getBuild,
  getBuildCapabilities,
  getBuildLog,
  listAllBuilds,
} from '@/services/builds';
import { downloadTextFile } from '@/utils/download-text';
import { makeBuild, makeLine, makeStep, makeSummary } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  getBuildCapabilities: vi.fn(),
  listAllBuilds: vi.fn(),
  getBuild: vi.fn(),
  getBuildLog: vi.fn(),
  createBuild: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getAllContainers: vi.fn(async () => []) }));
vi.mock('@/services/images', () => ({ getImages: vi.fn(async () => ({ images: [], hosts: [] })) }));
vi.mock('@/composables/useClipboard', () => ({ writeToClipboard: vi.fn(async () => true) }));
vi.mock('@/utils/download-text', () => ({ downloadTextFile: vi.fn() }));

const available = { allowed: true, supported: true, reason: null };
const capabilities: BuildCapabilities = {
  enabled: true,
  reason: null,
  registries: [],
  hosts: [
    {
      id: 'docker.local',
      name: 'local',
      agent: null,
      supported: true,
      reason: null,
      builder: 'buildkit',
      git: available,
      secrets: available,
    },
  ],
};

function routerForTest() {
  const empty = { template: '<div />' };
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/images/builds', name: 'builds', component: empty },
      {
        path: '/images/builds/new',
        name: 'build-new',
        component: BuildComposer,
        props: { capabilities },
      },
      { path: '/images/builds/:id', name: 'build-detail', component: empty },
    ],
  });
}

async function composer(query: Record<string, string> = {}) {
  const router = routerForTest();
  await router.push({ name: 'build-new', query });
  const wrapper = mount(RouterView, { global: { plugins: [router] } });
  await flushPromises();
  return { wrapper, router };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getBuildCapabilities).mockResolvedValue(capabilities);
  vi.mocked(getBuild).mockResolvedValue(makeBuild());
  vi.mocked(getBuildLog).mockResolvedValue({ data: [], truncated: false });
  vi.mocked(listAllBuilds).mockResolvedValue([]);
  vi.mocked(createBuild).mockReset().mockResolvedValue(makeBuild());
});

describe('image builds screens', () => {
  it('shows the setup setting when disabled and copies it', async () => {
    vi.mocked(getBuildCapabilities).mockResolvedValue({ ...capabilities, enabled: false });
    const wrapper = mount(BuildAccess, { slots: { default: '<p>history</p>' } });
    await flushPromises();
    expect(wrapper.text()).not.toContain('history');
    await wrapper.get('button').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('DD_SERVER_FEATURE_IMAGEBUILDS=true');
    expect(wrapper.get('button').text()).toBe('Copied');
    wrapper.unmount();
  });

  it('counts active builds, refreshes an idle tab and stops when it unmounts', async () => {
    vi.useFakeTimers();
    const wrapper = mount(BuildActivityBadge);
    try {
      await flushPromises();
      expect(wrapper.find('.badge').exists()).toBe(false);

      vi.mocked(listAllBuilds).mockResolvedValue([
        makeSummary({ status: 'running' }),
        makeSummary({ id: 'cancelling', status: 'cancelling' }),
        makeSummary({ id: 'done' }),
      ]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(wrapper.get('.badge').text()).toContain('2');
      expect(getBuild).not.toHaveBeenCalled();

      vi.mocked(listAllBuilds).mockResolvedValue([makeSummary()]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(wrapper.find('.badge').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(15_000);
      vi.useRealTimers();
    }
    expect(listAllBuilds).toHaveBeenCalledTimes(3);
  });

  it('puts running builds first and filters by source and result', async () => {
    vi.mocked(listAllBuilds).mockResolvedValue([
      makeSummary({ id: 'done', tag: 'finished:1' }),
      makeSummary({ id: 'running', tag: 'building:1', status: 'running', finishedAt: null }),
      makeSummary({
        id: 'broken',
        tag: 'broken:1',
        status: 'failed',
        gitUrl: 'https://git.example/project.git',
      }),
    ]);
    const router = routerForTest();
    await router.push({ name: 'builds' });
    const wrapper = mount(BuildList, { props: { capabilities }, global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.findAll('[data-test="build-row"]').map((row) => row.text())).toEqual([
      'building:1',
      'finished:1',
      'broken:1',
    ]);
    await wrapper.get('input[type="search"]').setValue('git.example');
    expect(wrapper.findAll('[data-test="build-row"]')).toHaveLength(1);
    await wrapper
      .findAll('button')
      .find((button) => button.text().startsWith('Building'))
      ?.trigger('click');
    expect(wrapper.text()).toContain('No builds match');
    wrapper.unmount();
  });

  it('validates the image name and resubmits only after showing a changed tag', async () => {
    const { wrapper, router } = await composer();
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[role="alert"]').text()).toContain('lowercase image name');
    expect(createBuild).not.toHaveBeenCalled();

    vi.mocked(createBuild).mockRejectedValueOnce(
      new BuildApiError('Existing tag', 409, 'image-tag-exists', {
        imageId: 'sha256:existing',
        containers: [{ name: 'backup' }],
      }),
    );
    await wrapper.get('input[placeholder="homelab/backup:3"]').setValue('homelab/backup:3');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('button[type="submit"]').text()).toBe('Build and replace');
    expect(wrapper.text()).toContain('Used by: backup');
    expect(vi.mocked(createBuild).mock.calls[0][0]).not.toHaveProperty('replace');

    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(vi.mocked(createBuild).mock.calls[1][0]).toMatchObject({
      tag: 'homelab/backup:3',
      replace: { imageId: 'sha256:existing' },
    });
    expect(router.currentRoute.value.params.id).toBe('b1');
    wrapper.unmount();
  });

  it('edits a stored Dockerfile, leaves secret values empty and downloads the current draft', async () => {
    vi.mocked(getBuild).mockResolvedValue(makeBuild({ secretNames: ['npm'] }));
    vi.mocked(downloadTextFile).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { wrapper } = await composer({ from: 'b1' });
    expect(wrapper.get('input[aria-label="Secret value"]').element).toHaveProperty('value', '');
    await wrapper.get('#new-dockerfile').setValue(' ');
    const download = wrapper.findAll('button').find((button) => button.text() === 'Download');
    expect(download?.attributes('disabled')).toBeDefined();
    await wrapper.get('#new-dockerfile').setValue('FROM scratch\n# draft');
    await download?.trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('download');
    await download?.trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(downloadTextFile).toHaveBeenLastCalledWith('Dockerfile', 'FROM scratch\n# draft');
    wrapper.unmount();
  });

  it('stays on an edited form when the leave dialog is dismissed', async () => {
    const { wrapper, router } = await composer();
    await wrapper.get('#new-dockerfile').setValue('FROM scratch');
    const navigation = router.push({ name: 'builds' });
    await flushPromises();
    const dialog = useConfirmDialog();
    expect(dialog.current.value?.header).toBe('Leave without building?');
    dialog.dismiss();
    await navigation;
    expect(router.currentRoute.value.name).toBe('build-new');
    const accepted = router.push({ name: 'builds' });
    await flushPromises();
    await dialog.accept();
    await accepted;
    expect(router.currentRoute.value.name).toBe('builds');
    wrapper.unmount();
  });

  it('shows the failing step output and its highlighted Dockerfile range', async () => {
    vi.mocked(getBuild).mockResolvedValue(
      makeBuild({
        status: 'failed',
        dockerfile: 'FROM scratch\nRUN false\nCOPY a b',
        steps: [
          makeStep({ name: '[2/2] RUN false', state: 'failed', lines: { start: 2, end: 2 } }),
        ],
      }),
    );
    vi.mocked(getBuildLog).mockResolvedValue({
      data: [makeLine(1, { text: 'error: dependency missing', stream: 'stderr' })],
      truncated: false,
    });
    const router = routerForTest();
    await router.push({ name: 'build-detail', params: { id: 'b1' } });
    const wrapper = mount(BuildDetail, { props: { id: 'b1' }, global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.get('[role="alert"] h3').text()).toBe('dependency missing');
    expect(wrapper.get('[role="alert"] pre').text()).toContain('RUN false');
    expect(wrapper.text()).toContain('Jump to error');
    expect(wrapper.text()).toContain('error: dependency missing');
    await wrapper.setProps({ compact: true });
    await flushPromises();
    expect(wrapper.find('nav [data-test="log-full"]').exists()).toBe(true);
    await wrapper.get('[data-test="log-full"]').trigger('click');
    expect(wrapper.find('[data-test="log-search"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
