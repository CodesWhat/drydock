import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import BuildResult from '@/components/builds/BuildResult.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { BuildApiError, recreateBuildContainers } from '@/services/builds';
import { getAllContainers, getUpdateOperationById } from '@/services/container';
import { useOperationStore } from '@/stores/operations';
import type { ApiContainerUpdateOperation } from '@/types/api';
import { makeBuild } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  recreateBuildContainers: vi.fn(),
}));
vi.mock('@/services/container', () => ({
  getAllContainers: vi.fn(),
  getUpdateOperationById: vi.fn(),
}));

enableAutoUnmount(afterEach);

const container = (name: string, tag: string, imageId: string, id = `id-${name}`) => ({
  name,
  id,
  watcher: 'local',
  status: 'running',
  image: { id: imageId, name: 'homelab/backup', tag: { value: tag } },
});
const older = [container('web', '3', 'old'), container('worker', '3', 'old')];
const newer = container('api', '3', 'new');
const imageBuild = (overrides = {}) => makeBuild({ imageId: 'new', ...overrides });

async function result(build = imageBuild(), canAct = true) {
  const wrapper = mount(BuildResult, {
    attachTo: document.body,
    props: { build, registries: [], canAct },
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
  await flushPromises();
  return wrapper;
}
type Wrapper = Awaited<ReturnType<typeof result>>;

const boxes = (wrapper: Wrapper) =>
  wrapper.findAll<HTMLInputElement>('[data-test=recreate-select]');
const button = (wrapper: Wrapper) => wrapper.find('[data-test=recreate]');
const row = (wrapper: Wrapper, name: string) =>
  wrapper.findAll('[data-test=used-by] li').find((entry) => entry.text().includes(name))!;

async function recreate(wrapper: Wrapper) {
  await button(wrapper).trigger('click');
  await useConfirmDialog().accept();
  await flushPromises();
}

async function emit(type: string) {
  globalThis.dispatchEvent(new CustomEvent(type));
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  useConfirmDialog().dismiss();
  vi.mocked(getAllContainers).mockResolvedValue([...older, newer, container('legacy', '2', 'old')]);
  vi.mocked(getUpdateOperationById).mockRejectedValue(new Error('offline'));
  vi.mocked(recreateBuildContainers).mockResolvedValue([
    { containerId: 'id-web', name: 'web', operationId: 'op-web' },
    { containerId: 'id-worker', name: 'worker', error: 'locked' },
  ]);
});

function operationState(
  status: ApiContainerUpdateOperation['status'],
  phase?: ApiContainerUpdateOperation['phase'],
  extra: Partial<ApiContainerUpdateOperation> = {},
) {
  return {
    id: 'op-web',
    containerName: 'web',
    status,
    phase,
    ...extra,
  } as ApiContainerUpdateOperation;
}

async function requested() {
  const wrapper = await result();
  await boxes(wrapper)[0].setValue(true);
  await recreate(wrapper);
  return wrapper;
}
const state = (wrapper: Wrapper) => row(wrapper, 'web').get('[data-test=recreate-state]').text();

describe('recreate from a finished build', () => {
  it('offers only older containers on the built tag and preselects none', async () => {
    const wrapper = await result();
    expect(boxes(wrapper).map((box) => box.attributes('aria-label'))).toEqual([
      'Select web',
      'Select worker',
    ]);
    expect(boxes(wrapper).some((box) => box.element.checked)).toBe(false);
    expect(button(wrapper).exists()).toBe(false);
    await boxes(wrapper)[0].setValue(true);
    expect(button(wrapper).text()).toBe('Recreate 1 container');
    await boxes(wrapper)[1].setValue(true);
    expect(button(wrapper).text()).toBe('Recreate 2 containers');
  });

  it('offers nothing to someone who cannot act, or when the build cannot recreate', async () => {
    const wrapper = await result(imageBuild(), false);
    expect(boxes(wrapper)).toHaveLength(0);
    const denied = imageBuild();
    denied.actions.recreate = { allowed: false, reason: 'Image was removed' };
    await wrapper.setProps({ build: denied, canAct: true });
    expect(boxes(wrapper)).toHaveLength(0);
    expect(wrapper.get('[data-test=used-by]').text()).toContain('Image was removed');
    const silent = imageBuild();
    silent.actions.recreate = { allowed: false, reason: null };
    await wrapper.setProps({ build: silent });
    expect(wrapper.find('[data-test=recreate-reason]').exists()).toBe(false);
    await wrapper.setProps({ build: imageBuild({ imageId: null }) });
    expect(boxes(wrapper)).toHaveLength(0);
  });

  it('confirms the named containers before sending, and does nothing when declined', async () => {
    const wrapper = await result(imageBuild({ imageId: `sha256:${'b'.repeat(64)}` }));
    await boxes(wrapper)[0].setValue(true);
    await button(wrapper).trigger('click');
    const dialog = useConfirmDialog();
    for (const part of ['web', 'local', 'homelab/backup:3', `sha256:${'b'.repeat(12)}`]) {
      expect(dialog.current.value?.message).toContain(part);
    }
    expect(dialog.current.value?.message).not.toContain('worker');
    expect(dialog.current.value?.message).toContain('stops and starts again');
    dialog.reject();
    expect(recreateBuildContainers).not.toHaveBeenCalled();
  });

  it('sends the build image and chosen IDs, locking the controls while sending', async () => {
    let finish!: (value: []) => void;
    vi.mocked(recreateBuildContainers).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = await result();
    await boxes(wrapper)[1].setValue(true);
    await button(wrapper).trigger('click');
    void useConfirmDialog().accept();
    await flushPromises();
    expect(recreateBuildContainers).toHaveBeenCalledWith('b1', {
      imageId: 'new',
      containers: ['id-worker'],
    });
    expect(boxes(wrapper).every((box) => box.attributes('disabled') !== undefined)).toBe(true);
    expect(button(wrapper).attributes('disabled')).toBeDefined();
    finish([]);
    await flushPromises();
    expect(button(wrapper).exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('[data-test=used-by] h2').element);
  });

  it('follows each row through the live operation without claiming it is current', async () => {
    const wrapper = await result();
    await boxes(wrapper)[0].setValue(true);
    await boxes(wrapper)[1].setValue(true);
    await recreate(wrapper);
    expect(row(wrapper, 'web').text()).toContain('Recreate requested');
    expect(row(wrapper, 'worker').text()).toContain('Failed: locked');
    expect(row(wrapper, 'web').find('input').exists()).toBe(false);
    expect(row(wrapper, 'worker').find('input').exists()).toBe(true);
    const store = useOperationStore();
    const operation = { operationId: 'op-web', containerId: 'id-web', containerName: 'web' };
    store.applyOperationChanged({ ...operation, status: 'queued' });
    await flushPromises();
    expect(row(wrapper, 'web').text()).toContain('Recreating');
    store.applyOperationChanged({ ...operation, status: 'succeeded' });
    await flushPromises();
    expect(row(wrapper, 'web').text()).toContain('Done');
    expect(row(wrapper, 'web').text()).toContain('Running an older build');
    store.applyOperationChanged({ ...operation, status: 'succeeded', newContainerId: 'id-web-2' });
    vi.mocked(getAllContainers).mockResolvedValue([container('web', '3', 'new', 'id-web-2')]);
    await emit('dd:sse-container-added');
    expect(row(wrapper, 'web').text()).toContain('Running this build');
    expect(row(wrapper, 'web').find('input').exists()).toBe(false);
  });

  it.each([
    ['queued', undefined, 'Recreating', ''],
    ['queued', 'boom', 'Recreating', 'boom'],
    ['in-progress', undefined, 'Recreating', ''],
    ['in-progress', 'boom', 'Recreating', 'boom'],
    ['succeeded', undefined, 'Done', ''],
    ['succeeded', 'boom', 'Done', 'boom'],
    ['failed', undefined, 'Failed', ''],
    ['failed', 'no space', 'Failed: no space', ''],
    ['expired', undefined, 'Failed', ''],
    ['expired', 'too old', 'Failed: too old', ''],
    ['rolled-back', undefined, 'Rolled back', ''],
    ['rolled-back', 'unhealthy', 'Rolled back: unhealthy', ''],
    ['skipped-dependency', undefined, 'Skipped', ''],
    ['skipped-dependency', 'db failed', 'Skipped', 'db failed'],
  ] as const)('reports a %s operation (%s)', async (status, error, label, detail) => {
    const wrapper = await requested();
    useOperationStore().byId = {
      'op-web': { operationId: 'op-web', status, error, lastSeenAt: 0 },
    };
    await flushPromises();
    const region = row(wrapper, 'web').get('[data-test=recreate-state]');
    expect(region.get('[data-test=recreate-label]').text()).toBe(label);
    const shown = region.find('[data-test=recreate-error]');
    expect(shown.exists() ? shown.text() : '').toBe(detail);
  });

  it.each([
    [undefined, ''],
    ['boom', 'boom'],
  ])('keeps the error of a dry run apart from its message (%s)', async (error, detail) => {
    const wrapper = await requested();
    useOperationStore().byId = {
      'op-web': {
        operationId: 'op-web',
        status: 'succeeded',
        phase: 'dryrun',
        error,
        lastSeenAt: 0,
      },
    };
    await flushPromises();
    const region = row(wrapper, 'web').get('[data-test=recreate-state]');
    expect(region.get('[data-test=recreate-label]').text()).toBe(
      'Dry run finished: web was not replaced',
    );
    const shown = region.find('[data-test=recreate-error]');
    expect(shown.exists() ? shown.text() : '').toBe(detail);
  });

  it('keeps the selection after a refused request so it can be retried', async () => {
    vi.mocked(recreateBuildContainers).mockRejectedValueOnce(
      new BuildApiError('The tag moved', 409, 'image-tag-moved', {}),
    );
    const wrapper = await result();
    await boxes(wrapper)[0].setValue(true);
    await recreate(wrapper);
    expect(wrapper.get('[data-test=used-by] [role=alert]').text()).toBe('The tag moved');
    expect(boxes(wrapper)[0].element.checked).toBe(true);
    await recreate(wrapper);
    expect(wrapper.find('[role=alert]').exists()).toBe(false);
  });

  it('drops selections that stop qualifying, including while the dialog is open', async () => {
    const wrapper = await result();
    await boxes(wrapper)[0].setValue(true);
    await boxes(wrapper)[1].setValue(true);
    await button(wrapper).trigger('click');
    vi.mocked(getAllContainers).mockResolvedValue([older[1], container('web', '3', 'new')]);
    await emit('dd:sse-container-updated');
    expect(button(wrapper).text()).toBe('Recreate 1 container');
    await useConfirmDialog().accept();
    expect(recreateBuildContainers).toHaveBeenLastCalledWith('b1', {
      imageId: 'new',
      containers: ['id-worker'],
    });
    await flushPromises();
    await boxes(wrapper)[0].setValue(true);
    await button(wrapper).trigger('click');
    vi.mocked(getAllContainers).mockResolvedValue([]);
    await emit('dd:sse-container-removed');
    vi.mocked(recreateBuildContainers).mockClear();
    await useConfirmDialog().accept();
    expect(recreateBuildContainers).not.toHaveBeenCalled();
  });

  it('keeps the list when a refresh fails and runs one refresh at a time', async () => {
    const wrapper = await result();
    vi.mocked(getAllContainers).mockRejectedValueOnce(new Error('offline'));
    await emit('dd:sse-resync-required');
    expect(boxes(wrapper)).toHaveLength(2);
    let finish!: (value: typeof older) => void;
    vi.mocked(getAllContainers).mockClear();
    vi.mocked(getAllContainers).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await emit('dd:sse-container-updated');
    await emit('dd:sse-container-updated');
    await emit('dd:sse-container-updated');
    expect(getAllContainers).toHaveBeenCalledTimes(1);
    finish(older);
    await flushPromises();
    expect(getAllContainers).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    await emit('dd:sse-container-updated');
    expect(getAllContainers).toHaveBeenCalledTimes(2);
  });
});

describe('recreate results without an operation', () => {
  it('leaves the container selectable so it can be asked for again', async () => {
    vi.mocked(recreateBuildContainers).mockResolvedValue([{ containerId: 'id-web', name: 'web' }]);
    const wrapper = await result();
    await boxes(wrapper)[0].setValue(true);
    await recreate(wrapper);
    expect(row(wrapper, 'web').text()).toContain('Recreate requested');
    expect(row(wrapper, 'web').find('input').exists()).toBe(true);
  });
});

describe('announcing results', () => {
  it('keeps one status region per row through the new container ID', async () => {
    const wrapper = await requested();
    const region = row(wrapper, 'web').get('[role=status]').element;
    useOperationStore().applyOperationChanged({
      operationId: 'op-web',
      containerId: 'id-web',
      containerName: 'web',
      status: 'succeeded',
      newContainerId: 'id-web-2',
    });
    vi.mocked(getAllContainers).mockResolvedValue([container('web', '3', 'new', 'id-web-2')]);
    await emit('dd:sse-container-added');
    expect(row(wrapper, 'web').get('[role=status]').element).toBe(region);
  });
});

describe('dry runs', () => {
  it('says nothing was replaced and lets the container be picked again', async () => {
    const wrapper = await requested();
    useOperationStore().applyUpdateApplied({
      operationId: 'op-web',
      containerId: 'id-web',
      containerName: 'web',
      batchId: null,
      phase: 'dryrun',
      timestamp: '2026-01-01T00:00:00Z',
    });
    await flushPromises();
    expect(state(wrapper)).toBe('Dry run finished: web was not replaced');
    expect(row(wrapper, 'web').find('input').exists()).toBe(true);
  });
});

describe('recovering missed operation events', () => {
  it.each(['dd:sse-connected', 'dd:sse-resync-required', 'dd:sse-container-updated'])(
    'asks the server about a pending row on %s',
    async (type) => {
      const wrapper = await requested();
      expect(state(wrapper)).toBe('Recreate requested');
      vi.mocked(getUpdateOperationById).mockResolvedValue(operationState('in-progress', 'pulling'));
      await emit(type);
      expect(getUpdateOperationById).toHaveBeenCalledWith('op-web');
      expect(state(wrapper)).toBe('Recreating');
      vi.mocked(getUpdateOperationById).mockResolvedValue(
        operationState('rolled-back', 'rolled-back', {
          lastError: 'unhealthy',
          completedAt: '2026-01-01T00:00:00Z',
        }),
      );
      await emit(type);
      expect(state(wrapper)).toBe('Rolled back: unhealthy');
      vi.mocked(getUpdateOperationById).mockClear();
      await emit(type);
      expect(getUpdateOperationById).not.toHaveBeenCalled();
    },
  );

  it('recovers a dry run and a finished operation without a phase', async () => {
    vi.mocked(getUpdateOperationById).mockResolvedValue(operationState('succeeded', 'dryrun'));
    const dry = await requested();
    expect(state(dry)).toContain('Dry run finished');
    dry.unmount();
    setActivePinia(createPinia());
    vi.mocked(getUpdateOperationById).mockResolvedValue(operationState('succeeded'));
    const done = await requested();
    expect(state(done)).toBe('Done');
  });

  it('asks about the returned operations as soon as the request is answered', async () => {
    vi.mocked(getUpdateOperationById).mockResolvedValue(
      operationState('succeeded', 'succeeded', { newContainerId: 'id-web-2' }),
    );
    const wrapper = await requested();
    expect(getUpdateOperationById).toHaveBeenCalledWith('op-web');
    expect(state(wrapper)).toBe('Done');
    expect(useOperationStore().byId['op-web'].newContainerId).toBe('id-web-2');
  });

  it('frees a row whose operation the server no longer knows', async () => {
    const wrapper = await requested();
    vi.mocked(getUpdateOperationById).mockResolvedValue(null);
    await emit('dd:sse-connected');
    expect(state(wrapper)).toBe('');
    expect(row(wrapper, 'web').find('input').exists()).toBe(true);
  });

  it('keeps the row pending when the server cannot be asked, and retries', async () => {
    const wrapper = await requested();
    vi.mocked(getUpdateOperationById)
      .mockResolvedValue(operationState('in-progress', 'pulling'))
      .mockRejectedValueOnce(new Error('offline'));
    await emit('dd:sse-connected');
    expect(state(wrapper)).toBe('Recreate requested');
    await emit('dd:sse-connected');
    expect(state(wrapper)).toBe('Recreating');
  });
});

describe('containers the server would refuse', () => {
  const refused = [
    { ...container('stopped', '3', 'old'), status: 'stopped' },
    { ...container('paused', '3', 'old'), status: 'paused' },
    container('web-old-1700000000000', '3', 'old'),
    { ...container('infra', '3', 'old'), labels: { 'dd.update.mode': 'infrastructure' } },
    { ...container('composed', '3', 'old'), labels: { 'com.docker.compose.project': 'media' } },
    { ...container('serviced', '3', 'old'), labels: { 'com.docker.compose.service': 'web' } },
    { ...container('swarmed', '3', 'old'), labels: { 'com.docker.swarm.service.name': 'web' } },
  ];

  it('lists them without a checkbox', async () => {
    vi.mocked(getAllContainers).mockResolvedValue([
      ...refused,
      { ...container('plain', '3', 'old'), labels: { 'dd.watch': 'true' } },
    ]);
    const wrapper = await result();
    expect(boxes(wrapper).map((box) => box.attributes('aria-label'))).toEqual(['Select plain']);
    for (const { name } of refused) {
      expect(row(wrapper, name).text()).toContain('Running an older build');
    }
  });

  it.each(['drydock', 'codeswhat/drydock', 'codeswhat/portwing'])(
    'never offers a %s container',
    async (name) => {
      const own = container('own', '3', 'old');
      vi.mocked(getAllContainers).mockResolvedValue([{ ...own, image: { ...own.image, name } }]);
      const wrapper = await result(imageBuild({ tag: `${name}:3` }));
      expect(row(wrapper, 'own').exists()).toBe(true);
      expect(boxes(wrapper)).toHaveLength(0);
    },
  );
});

describe('results follow the submitted container', () => {
  const changed = (
    status: 'in-progress' | 'succeeded' | 'rolled-back',
    newContainerId?: string,
  ) => ({
    operationId: 'op-web',
    containerId: 'id-web',
    containerName: 'web',
    status,
    ...(newContainerId ? { newContainerId } : {}),
  });
  async function listed(...list: ReturnType<typeof container>[]) {
    vi.mocked(getAllContainers).mockResolvedValue(list);
    await emit('dd:sse-container-updated');
  }

  it('keeps a removed container and its result, without controls', async () => {
    const wrapper = await requested();
    useOperationStore().applyOperationChanged(changed('rolled-back'));
    await listed(older[1]);
    expect(state(wrapper)).toBe('Rolled back');
    expect(row(wrapper, 'web').find('input').exists()).toBe(false);
    expect(row(wrapper, 'web').text()).not.toContain('Running');
  });

  it('keeps a refused container that was removed', async () => {
    const wrapper = await result();
    await boxes(wrapper)[0].setValue(true);
    await boxes(wrapper)[1].setValue(true);
    await recreate(wrapper);
    await listed();
    expect(row(wrapper, 'worker').text()).toContain('Failed: locked');
    expect(wrapper.findAll('[data-test=used-by] li')).toHaveLength(2);
  });

  it('gives nothing to an unrelated container that reuses the name', async () => {
    vi.mocked(recreateBuildContainers).mockResolvedValue([
      { containerId: 'id-web', name: 'web', operationId: 'op-web' },
    ]);
    const wrapper = await requested();
    useOperationStore().applyOperationChanged(changed('succeeded', 'id-web-2'));
    await listed(container('web', '3', 'old', 'id-other'));
    const rows = wrapper.findAll('[data-test=used-by] li');
    expect(rows).toHaveLength(2);
    const stranger = rows.find((entry) => entry.find('input').exists())!;
    expect(stranger.get('[data-test=recreate-state]').text()).toBe('');
    expect(rows.find((entry) => entry !== stranger)!.text()).toContain('Done');
  });

  it('moves the result to the replacement, not the renamed original', async () => {
    vi.mocked(recreateBuildContainers).mockResolvedValue([
      { containerId: 'id-web', name: 'web', operationId: 'op-web' },
    ]);
    const wrapper = await requested();
    useOperationStore().applyOperationChanged(changed('in-progress', 'id-web-2'));
    await listed(
      container('web-old-1700000000000', '3', 'old', 'id-web'),
      container('web', '3', 'new', 'id-web-2'),
    );
    const rows = wrapper.findAll('[data-test=used-by] li');
    expect(rows.map((entry) => entry.get('[data-test=recreate-state]').text())).toEqual([
      '',
      'Recreating',
    ]);
  });

  it('keeps the result after the store forgets the operation', async () => {
    const wrapper = await requested();
    const store = useOperationStore();
    store.applyOperationChanged(changed('succeeded', 'id-web-2'));
    await flushPromises();
    store.byId = {};
    await flushPromises();
    expect(state(wrapper)).toBe('Done');
  });

  it('shows one build nothing about another build', async () => {
    const wrapper = await requested();
    await listed();
    await wrapper.setProps({ build: imageBuild({ id: 'b2' }) });
    expect(wrapper.findAll('[data-test=used-by] li')).toHaveLength(0);
  });
});
