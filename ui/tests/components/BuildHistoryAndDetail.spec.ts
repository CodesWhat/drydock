import { enableAutoUnmount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { computed, ref, shallowRef } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import BuildDetail from '@/components/builds/BuildDetail.vue';
import BuildList from '@/components/builds/BuildList.vue';
import BuildLogPane from '@/components/builds/BuildLogPane.vue';
import BuildRebuildForm from '@/components/builds/BuildRebuildForm.vue';
import BuildResult from '@/components/builds/BuildResult.vue';
import BuildSteps from '@/components/builds/BuildSteps.vue';
import DataTable from '@/components/DataTable.vue';
import { useBuildDetail } from '@/composables/useBuildDetail';
import { useBuildList } from '@/composables/useBuildList';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  type Build,
  BuildApiError,
  type BuildCapabilities,
  type BuildLogLine,
  type BuildSummary,
  cancelBuild,
  deleteBuild,
  getBuildCapabilities,
  listAllBuilds,
  rebuildBuild,
  tagBuild,
} from '@/services/builds';
import { isActive } from '@/utils/build-display';
import { makeBuild, makeLine, makeStep, makeSummary } from '../helpers/builds';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/composables/useBuildList', () => ({ useBuildList: vi.fn() }));
vi.mock('@/composables/useBuildDetail', () => ({ useBuildDetail: vi.fn() }));
vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  cancelBuild: vi.fn(),
  deleteBuild: vi.fn(),
  getBuildCapabilities: vi.fn(),
  listAllBuilds: vi.fn(),
  rebuildBuild: vi.fn(),
  tagBuild: vi.fn(),
}));

enableAutoUnmount(afterEach);

const now = Date.parse('2026-01-01T00:00:20.000Z');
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

function button(wrapper: VueWrapper, label: string | RegExp) {
  const match = wrapper
    .findAll('button')
    .find((element) =>
      typeof label === 'string' ? element.text() === label : label.test(element.text()),
    );
  if (!match) throw new Error(`Missing button ${label}`);
  return match;
}

async function atRoute(path: string) {
  const empty = { template: '<div />' };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/images/builds', name: 'builds', component: empty },
      { path: '/images/builds/new', name: 'build-new', component: empty },
      { path: '/images/builds/:id', name: 'build-detail', component: empty },
    ],
  });
  await router.push(path);
  return router;
}

async function history(rows: BuildSummary[] = []) {
  const state = {
    builds: ref(rows),
    progress: ref<Record<string, { current: number; total: number }>>({}),
    loading: ref(false),
    error: ref(''),
    updatedAt: ref<number | null>(null),
    now: ref(now),
    refresh: vi.fn(async () => undefined),
  } satisfies ReturnType<typeof useBuildList>;
  vi.mocked(useBuildList).mockReturnValue(state);
  const router = await atRoute('/images/builds');
  const wrapper = mountWithPlugins(BuildList, {
    props: { capabilities },
    global: { plugins: [router] },
  });
  return { wrapper, router, state };
}

async function detail(snapshot: Build | null = makeBuild(), compact = false, query = '') {
  const build = ref(snapshot);
  const state = {
    build,
    lines: shallowRef<BuildLogLine[]>([]),
    loading: ref(false),
    error: ref(''),
    missing: ref(false),
    connected: ref(true),
    now: ref(now),
    lastOutputAt: ref(now),
    running: computed(
      () =>
        !!build.value &&
        (isActive(build.value.status) || build.value.pushes.some((push) => isActive(push.status))),
    ),
    reload: vi.fn(async () => undefined),
  } satisfies ReturnType<typeof useBuildDetail>;
  vi.mocked(useBuildDetail).mockReturnValue(state);
  const router = await atRoute(`/images/builds/b1${query}`);
  const wrapper = mountWithPlugins(BuildDetail, {
    props: { id: 'b1', compact },
    global: {
      plugins: [router],
      stubs: { BuildLogPane: true, BuildRebuildForm: true, BuildResult: true },
    },
  });
  await flushPromises();
  return { wrapper, router, state };
}

beforeEach(() => {
  vi.resetAllMocks();
  useConfirmDialog().dismiss();
  vi.mocked(getBuildCapabilities).mockResolvedValue(capabilities);
  vi.mocked(listAllBuilds).mockResolvedValue([]);
});

afterEach(() => useConfirmDialog().dismiss());

describe('BuildList', () => {
  it('separates loading, empty, request error, and stale cached rows', async () => {
    const { wrapper, state } = await history();
    expect(wrapper.text()).toContain('No builds yet');
    state.loading.value = true;
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toBe('Loading builds');
    expect(button(wrapper, 'Refresh').attributes('disabled')).toBeDefined();

    state.loading.value = false;
    state.error.value = 'Controller offline';
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Controller offline');
    await button(wrapper, 'Refresh').trigger('click');
    expect(state.refresh).toHaveBeenCalledOnce();

    state.builds.value = [makeSummary()];
    state.updatedAt.value = now;
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toMatch(/^Updated .* Reconnecting\.$/);
    expect(wrapper.get('[data-test="build-row"]').attributes('title')).toBe('homelab/backup:3');
    expect(wrapper.find('select[aria-label="Host"]').exists()).toBe(false);
  });

  it('shows historic hosts, progress, destination, and resets pagination on filtering', async () => {
    const result = makeSummary({
      id: 'pushed',
      hostId: 'docker.old',
      hostName: 'old host',
      tag: 'long-organization/old-historical-repository:latest',
      sourceType: 'git',
      gitUrl: 'https://git.example/archive.git',
      lastPush: {
        id: 'p1',
        registryId: 'r1',
        destination: 'registry.example/backup:v3',
        status: 'succeeded',
        digest: null,
        error: null,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:18.300Z',
      },
    });
    const changed = makeSummary({ id: 'base', tag: 'base:2', baseChanged: true });
    const running = makeSummary({ id: 'active', status: 'running', finishedAt: null });
    const others = Array.from({ length: 51 }, (_, index) =>
      makeSummary({ id: `idle-${index}`, tag: `other:${index}` }),
    );
    const { wrapper, state, router } = await history([running, result, changed, ...others]);
    state.progress.value = { active: { current: 2, total: 4 } };
    await flushPromises();
    expect(wrapper.text()).toContain('Building, step 2 of 4');
    expect(wrapper.text()).toContain('so far');
    expect(wrapper.text()).toContain('Showing 50 of 54');
    expect(
      wrapper
        .get('[data-test="build-row"][title="long-organization/old-historical-repository:latest"]')
        .text(),
    ).toContain('…');
    expect(wrapper.text()).toContain('Pushed to registry.example');
    await button(wrapper, 'Show more').trigger('click');
    expect(wrapper.text()).toContain('Showing 54 of 54');
    const search = wrapper.get('input[type="search"]');
    await search.setValue('  GIT.EXAMPLE  ');
    expect(wrapper.findAll('[data-test="build-row"]')).toHaveLength(1);
    expect(wrapper.text()).toContain('git.example/archive');
    await search.setValue('');

    const host = wrapper.get('select[aria-label="Host"]');
    await host.setValue('docker.old');
    expect(wrapper.findAll('[data-test="build-row"]')).toHaveLength(1);
    await button(wrapper, /^Base updated/).trigger('click');
    expect(wrapper.text()).toContain('No builds match');
    await button(wrapper, 'Clear filters').trigger('click');
    expect(wrapper.text()).toContain('Showing 50 of 54');
    expect(wrapper.text()).toContain('Base image updated');

    wrapper.getComponent(DataTable).vm.$emit('row-click', changed);
    await flushPromises();
    expect(router.currentRoute.value.params.id).toBe('base');
    const imageLink = wrapper.get('[data-test="build-row"]');
    await imageLink.trigger('keydown', { key: 'Enter' });
    await imageLink.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.params.id).toBe('active');
  });

  it('refreshes after cancel, reports failure, and restores both cancel buttons', async () => {
    const { wrapper, state } = await history([
      makeSummary({ id: 'a', status: 'running' }),
      makeSummary({ id: 'b', status: 'queued' }),
    ]);
    vi.mocked(cancelBuild)
      .mockRejectedValueOnce(new Error('Host unavailable'))
      .mockResolvedValueOnce(makeBuild());
    const cancels = () =>
      wrapper.findAll('button').filter((element) => element.text() === 'Cancel build');
    for (const key of ['Enter', ' ']) await cancels()[0]?.trigger('keydown', { key });
    expect(cancelBuild).not.toHaveBeenCalled();
    await cancels()[0]?.trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Host unavailable');
    expect(cancels().map((element) => element.attributes('disabled'))).toEqual([
      undefined,
      undefined,
    ]);
    await cancels()[1]?.trigger('click');
    await flushPromises();
    expect(vi.mocked(cancelBuild).mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('opens a rebuild that needs missing values and reports an ordinary failure', async () => {
    const { wrapper, router } = await history([makeSummary({ baseChanged: true })]);
    vi.mocked(rebuildBuild)
      .mockRejectedValueOnce(new Error('Builder unavailable'))
      .mockRejectedValueOnce(
        new BuildApiError('Needs values', 409, 'image-build-args-required', {}),
      )
      .mockResolvedValueOnce(makeBuild({ id: 'new-build' }));
    for (const key of ['Enter', ' ']) await button(wrapper, 'Rebuild').trigger('keydown', { key });
    expect(rebuildBuild).not.toHaveBeenCalled();
    await button(wrapper, 'Rebuild').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Builder unavailable');
    await button(wrapper, 'Rebuild').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ rebuild: '1' });
    await button(wrapper, 'Rebuild').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.params.id).toBe('new-build');
  });
});

describe('BuildDetail', () => {
  it('distinguishes loading, missing builds, and fetch errors', async () => {
    const { wrapper, state } = await detail(null);
    state.loading.value = true;
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toBe('Loading build');
    state.loading.value = false;
    state.missing.value = true;
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('This build no longer exists');
    await button(wrapper, 'Retry').trigger('click');
    expect(state.reload).toHaveBeenCalledOnce();
    state.missing.value = false;
    state.error.value = 'History request failed';
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('History request failed');
  });

  it('shows progress, the previous matching build, and connection and cancellation states', async () => {
    vi.mocked(listAllBuilds).mockResolvedValue([
      makeSummary({ id: 'wrong-host', hostId: 'irrelevant' }),
      makeSummary({ id: 'wrong-tag', tag: 'other:1' }),
      makeSummary({ id: 'future', startedAt: '2026-01-02T00:00:00.000Z' }),
      makeSummary({
        id: 'previous',
        startedAt: '2025-12-31T00:00:00.000Z',
        finishedAt: '2025-12-31T00:00:19.000Z',
      }),
    ]);
    const { wrapper, state } = await detail(
      makeBuild({
        status: 'running',
        finishedAt: null,
        sourceType: 'git',
        gitUrl: 'https://git.example/backup.git',
        gitCommit: '0123456789abcdef',
        steps: [makeStep({ state: 'running', finishedAt: null })],
      }),
    );
    await flushPromises();
    expect(wrapper.text()).toContain('Building, step 1 of 1');
    expect(wrapper.text()).toContain('the last build took 19.0 s');
    expect(wrapper.text()).toContain('at 0123456789ab');
    expect(wrapper.text()).toContain('The build keeps going');
    state.connected.value = false;
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toContain('Connection lost');
    expect(button(wrapper, 'Cancel build').attributes('disabled')).toBeDefined();

    state.connected.value = true;
    vi.mocked(cancelBuild)
      .mockRejectedValueOnce(new Error('Cancel rejected'))
      .mockResolvedValueOnce(makeBuild());
    await flushPromises();
    await button(wrapper, 'Cancel build').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Cancel rejected');
    await wrapper.setProps({ compact: true });
    expect(wrapper.get('section').classes()).toContain('pb-16');
    await button(wrapper, 'Cancel build').trigger('click');
    await flushPromises();
    expect(state.reload).toHaveBeenCalledOnce();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);

    state.build.value = makeBuild({ status: 'cancelling' });
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toContain('still be finishing this step');
    state.build.value = makeBuild({ status: 'interrupted' });
    await flushPromises();
    expect(wrapper.text()).toContain('No image was saved');
    state.build.value = makeBuild({ status: 'cancelled' });
    await flushPromises();
    expect(wrapper.text()).toContain('Cancelled after');
  });

  it('ignores a duplicate running cancellation while its request is pending', async () => {
    const pending = Promise.withResolvers<Build>();
    vi.mocked(cancelBuild).mockReturnValueOnce(pending.promise);
    const { wrapper, state } = await detail(makeBuild({ status: 'running', finishedAt: null }));
    const cancel = button(wrapper, 'Cancel build');
    const first = cancel.trigger('click');
    const second = cancel.trigger('click');
    await Promise.all([first, second]);
    expect(cancelBuild).toHaveBeenCalledOnce();
    expect(cancel.attributes('disabled')).toBeDefined();
    pending.resolve(makeBuild({ status: 'cancelling' }));
    await flushPromises();
    expect(state.reload).toHaveBeenCalledOnce();
    expect(cancel.attributes('disabled')).toBeUndefined();
  });

  it('leaves actions disabled without capabilities and identifies when only a push is running', async () => {
    vi.mocked(getBuildCapabilities).mockRejectedValueOnce(new Error('Capabilities unavailable'));
    vi.mocked(listAllBuilds).mockRejectedValueOnce(new Error('History unavailable'));
    const { wrapper, state } = await detail(
      makeBuild({
        pushes: [
          {
            id: 'upload',
            registryId: 'registry',
            destination: 'registry.example/backup:3',
            status: 'running',
            digest: null,
            error: null,
            startedAt: '2026-01-01T00:00:02.000Z',
            finishedAt: null,
          },
        ],
      }),
    );
    expect(wrapper.text()).toContain('Built in');
    expect(button(wrapper, 'Cancel push').attributes('disabled')).toBeDefined();
    expect(wrapper.getComponent(BuildResult).props('canAct')).toBe(false);
    await wrapper.setProps({ compact: true });
    expect(button(wrapper, 'Cancel push').attributes('disabled')).toBeDefined();
    state.connected.value = false;
    state.error.value = 'Push stream disconnected';
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toBe('Push stream disconnected');
  });

  it('opens the rebuild form when the stored build needs input and navigates once it starts', async () => {
    const { wrapper, router } = await detail();
    vi.mocked(rebuildBuild)
      .mockRejectedValueOnce(
        new BuildApiError('Args required', 409, 'image-build-args-required', {}),
      )
      .mockResolvedValueOnce(makeBuild({ id: 'replacement' }));
    await button(wrapper, 'Rebuild').trigger('click');
    await flushPromises();
    const form = wrapper.getComponent(BuildRebuildForm);
    expect(form.props('busy')).toBe(false);
    form.vm.$emit('submit', { args: { MODE: 'release' } });
    await flushPromises();
    expect(rebuildBuild).toHaveBeenLastCalledWith('b1', { args: { MODE: 'release' } });
    expect(router.currentRoute.value.params.id).toBe('replacement');
  });

  it('renders the Dockerfile failure excerpt and allows selecting indexed cached steps', async () => {
    const dockerfile = Array.from({ length: 11 }, (_, index) =>
      index === 5 ? 'RUN false' : `# instruction ${index + 1}`,
    ).join('\n');
    const { wrapper, state } = await detail(
      makeBuild({
        status: 'failed',
        sourceType: 'git',
        gitUrl: 'https://git.example/project.git',
        dockerfile,
        error: 'exit code: 17',
        errorLines: { start: 6, end: 6 },
        steps: [
          makeStep({ id: 'cached-a', name: '[1/3] RUN first', state: 'cached' }),
          makeStep({ id: 'cached-b', name: '[2/3] RUN second', state: 'cached' }),
          makeStep({ id: 'failed', name: '[3/3] RUN false', state: 'failed' }),
        ],
      }),
    );
    expect(wrapper.get('[role="alert"]').text()).toContain('exit code 17');
    expect(wrapper.text()).toContain('Fix it in the repository');
    expect(wrapper.get('[role="alert"] pre').text()).not.toContain('# instruction 1');
    await button(wrapper, 'Show whole Dockerfile').trigger('click');
    expect(wrapper.get('[role="alert"] pre').text()).toContain('# instruction 1');
    await button(wrapper, 'Show failed lines').trigger('click');
    expect(wrapper.get('[role="alert"] pre').text()).not.toContain('# instruction 1');

    state.lines.value = [
      makeLine(1, { step: 'failed', text: 'error: missing executable', stream: 'stderr' }),
    ];
    await flushPromises();
    expect(wrapper.get('[role="alert"] h3').text()).toBe('missing executable');

    const pane = wrapper.getComponent(BuildLogPane);
    expect(pane.props('row')?.key).toBe('failed');
    pane.vm.$emit('select', 'cached-b');
    pane.vm.$emit('matches', { 'cached-b': 3 });
    await flushPromises();
    expect(pane.props('follow')).toBe(false);
    expect(pane.props('row')?.steps.map((step) => step.id)).toEqual(['cached-b']);
    expect(wrapper.getComponent(BuildSteps).props('matches')).toEqual({ 'cached-b': 3 });
    pane.vm.$emit('update:follow', true);
    await flushPromises();
    expect(pane.props('row')?.key).toBe('failed');
    state.lines.value = [];
    state.build.value = makeBuild({ status: 'failed', error: null, steps: [] });
    await flushPromises();
    expect(wrapper.get('[role="alert"] h3').text()).toBe('Failed');
    expect(wrapper.find('[role="alert"] pre').exists()).toBe(false);
  });

  it('confirms tag replacement and deletion, and reloads pushed results', async () => {
    const { wrapper, state, router } = await detail(
      makeBuild({
        tagState: 'conflict',
        tagCurrentImageId: 'sha256:current',
        bases: [
          {
            changed: true,
            checkedAt: '2026-01-01T00:00:18.000Z',
            digest: null,
            reference: 'alpine',
          },
        ],
      }),
      false,
      '?rebuild=1',
    );
    const confirmation = useConfirmDialog();
    expect(wrapper.text()).toContain('alpine');
    expect(wrapper.getComponent(BuildRebuildForm).props('build').tag).toBe('homelab/backup:3');
    expect(wrapper.getComponent(BuildResult).props('canAct')).toBe(true);
    wrapper.getComponent(BuildResult).vm.$emit('pushed');
    expect(state.reload).toHaveBeenCalledOnce();
    await button(wrapper, 'Replace tag').trigger('click');
    expect(confirmation.current.value?.acceptLabel).toBe('Replace tag');
    expect(tagBuild).not.toHaveBeenCalled();
    await confirmation.accept();
    expect(tagBuild).toHaveBeenCalledWith('b1', 'sha256:current');
    expect(state.reload).toHaveBeenCalledTimes(2);

    state.build.value = makeBuild({ tagState: 'conflict', tagCurrentImageId: null });
    await flushPromises();
    await button(wrapper, 'Replace tag').trigger('click');
    expect(confirmation.current.value).toBeNull();

    await button(wrapper, 'Delete record').trigger('click');
    expect(confirmation.current.value?.message).toContain('image stays on local');
    await confirmation.accept();
    expect(deleteBuild).toHaveBeenCalledWith('b1');
    expect(router.currentRoute.value.name).toBe('builds');
  });
});
