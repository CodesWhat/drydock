import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import AppLogViewer from '@/components/AppLogViewer.vue';
import BuildLogPane from '@/components/builds/BuildLogPane.vue';
import BuildRebuildForm from '@/components/builds/BuildRebuildForm.vue';
import BuildResult from '@/components/builds/BuildResult.vue';
import { writeToClipboard } from '@/composables/useClipboard';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { BuildApiError, type BuildPush, pushBuild } from '@/services/builds';
import { getAllContainers } from '@/services/container';
import { buildSections } from '@/utils/build-rows';
import { makeBuild, makeLine, makeStep } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  pushBuild: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getAllContainers: vi.fn() }));
vi.mock('@/composables/useClipboard', () => ({ writeToClipboard: vi.fn(async () => true) }));

const registries = [
  { id: 'local', name: 'Local', host: 'registry.test:5000' },
  { id: 'hub', name: 'Hub', host: '' },
];
const push: BuildPush = {
  id: 'p1',
  registryId: 'hub',
  destination: 'homelab/backup:3',
  digest: 'sha256:abc',
  status: 'succeeded',
  error: null,
  startedAt: '2026-01-01T00:00:00Z',
  finishedAt: '2026-01-01T00:00:01Z',
};
const container = (name: string, tag: string, id: string) => ({
  name,
  id: name,
  watcher: 'local',
  image: { id, name: 'homelab/backup', tag: { value: tag } },
});
function result(build = makeBuild()) {
  return mount(BuildResult, {
    props: { build, registries, canAct: true },
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  vi.mocked(pushBuild).mockResolvedValue(push);
  vi.mocked(getAllContainers).mockResolvedValue([]);
});

describe('finished builds', () => {
  it('distinguishes users of this image, an old image and a different tag', async () => {
    const build = makeBuild({ imageId: 'new' });
    vi.mocked(getAllContainers).mockResolvedValue([
      container('web', '3', 'new'),
      container('worker', '3', 'old'),
      container('legacy', '2', 'old'),
    ]);
    const w = result(build);
    await flushPromises();
    expect(w.findAll('li')).toHaveLength(2);
    expect(w.text()).not.toContain('legacy');
    expect(w.getComponent(RouterLinkStub).props('to')).toMatchObject({ query: { q: 'web' } });
    await w.get('[data-test=copy-id]').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('new');
    await w.setProps({
      build: makeBuild({ tag: 'homelab/backup:4', imageSize: null, imageId: null }),
    });
    await w.get('[data-test=copy-id]').trigger('click');
    expect(writeToClipboard).toHaveBeenLastCalledWith('');
    expect(w.text()).toContain('legacy');
    expect(w.findAll('li')).toHaveLength(3);
    w.unmount();
  });
  it('validates the registry destination and confirms the observed image before retrying', async () => {
    const w = result();
    await w.get('[data-test=push-open]').trigger('click');
    const input = w.get<HTMLInputElement>('[data-test=push-destination]');
    expect(input.element.value).toBe('registry.test:5000/homelab/backup:3');
    await input.setValue('registry.test:5000/name');
    await w.get('form').trigger('submit');
    expect(pushBuild).not.toHaveBeenCalled();
    expect(w.get('[role=alert]').text()).toBeTruthy();
    await w.get('[data-test=push-registry]').setValue('hub');
    expect(input.element.value).toBe(push.destination);
    vi.mocked(pushBuild).mockRejectedValueOnce(
      new BuildApiError('Conflict', 409, 'image-tag-exists', {
        imageId: 'old',
        containers: [{ name: 'worker' }],
      }),
    );
    await w.get('form').trigger('submit');
    await flushPromises();
    const dialog = useConfirmDialog();
    expect(dialog.current.value?.message).toContain('worker');
    expect(pushBuild).toHaveBeenCalledTimes(1);
    await dialog.accept();
    await flushPromises();
    expect(pushBuild).toHaveBeenLastCalledWith('b1', {
      registryId: 'hub',
      repository: 'homelab/backup',
      tag: '3',
      replace: { imageId: 'old' },
    });
    expect(w.emitted('pushed')).toHaveLength(1);
    expect(w.find('form').exists()).toBe(false);
    w.unmount();
  });
  it('can decline replacement and close a failed push without losing the result', async () => {
    vi.mocked(getAllContainers).mockRejectedValueOnce(new Error('offline'));
    const w = result();
    await w.get('[data-test=push-open]').trigger('click');
    vi.mocked(pushBuild)
      .mockRejectedValueOnce(
        new BuildApiError('Conflict', 409, 'image-tag-exists', { imageId: 'old' }),
      )
      .mockRejectedValueOnce(new Error('registry unavailable'));
    await w.get('form').trigger('submit');
    await flushPromises();
    const dialog = useConfirmDialog();
    expect(dialog.current.value?.message).toContain('No container');
    dialog.dismiss();
    await w.get('form').trigger('submit');
    await flushPromises();
    expect(w.get('[role=alert]').text()).toBe('registry unavailable');
    await w.get('form button:last-child').trigger('click');
    expect(w.find('form').exists()).toBe(false);
    expect(w.emitted('pushed')).toBeUndefined();
    w.unmount();
  });
  it('reports progress, failure and a copyable registry digest', async () => {
    const w = result(makeBuild({ pushes: [{ ...push, status: 'running', digest: null }] }));
    expect(w.get('[data-test=push-state] [role=status]').text()).toContain(push.destination);
    await w.setProps({
      build: makeBuild({ pushes: [{ ...push, status: 'failed', error: 'offline', digest: null }] }),
    });
    expect(w.get('[role=alert]').text()).toContain('offline');
    await w.setProps({ build: makeBuild({ pushes: [push] }), canAct: false });
    expect(w.get('[data-test=push-open]').attributes('disabled')).toBeDefined();
    await w.get('[data-test=copy-digest]').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith(push.digest);
    w.unmount();
  });
  it('shows the recorded base and reason when a push is unavailable', async () => {
    const build = makeBuild({
      bases: [{ reference: 'alpine:3', digest: null, changed: false, checkedAt: null }],
      pushes: [{ ...push, status: 'failed', error: null, digest: null }],
    });
    build.actions.push = { allowed: false, reason: 'No configured registry' };
    const w = result(build);
    expect(w.text()).toContain('alpine:3');
    expect(w.text()).toContain('No configured registry');
    expect(w.get('[data-test=push-open]').attributes('disabled')).toBeDefined();
    vi.mocked(writeToClipboard).mockResolvedValueOnce(false);
    await w.get('[data-test=copy-id]').trigger('click');
    await flushPromises();
    expect(w.get('[data-test=copy-id]').text()).not.toContain('Copied');
    w.unmount();
  });
  it('accepts Git credentials without a username', async () => {
    const w = mount(BuildRebuildForm, {
      props: { build: makeBuild({ gitAuth: true }), busy: false },
    });
    await w.get('[data-test=rebuild-git-password]').setValue('example');
    await w.trigger('submit');
    expect(w.emitted('submit')?.[0]).toEqual([{ gitAuth: { password: 'example' } }]);
    w.unmount();
  });
  it('clears one-use inputs and omits remembered arguments on rebuild', async () => {
    const build = makeBuild({
      secretNames: ['key'],
      gitAuth: true,
      argNames: ['VERSION', 'EMPTY'],
    });
    const w = mount(BuildRebuildForm, { props: { build, busy: false } });
    await w.get('[data-test=rebuild-arg-VERSION]').setValue('2');
    await w.get('[data-test=rebuild-secret-key]').setValue('temporary');
    await w.get('input[type=text]:not([data-test])').setValue('reader');
    await w.get('[data-test=rebuild-git-password]').setValue('example');
    await w.trigger('submit');
    expect(w.emitted('submit')?.[0]).toEqual([
      {
        argValues: { VERSION: '2', EMPTY: '' },
        secrets: [{ id: 'key', value: 'temporary' }],
        gitAuth: { username: 'reader', password: 'example' },
      },
    ]);
    for (const field of w.findAll<HTMLInputElement>('input[type=password]'))
      expect(field.element.value).toBe('');
    await w.setProps({ build: makeBuild({ rememberArgs: true, argNames: ['VERSION'] }) });
    await w.trigger('submit');
    expect(w.emitted('submit')?.[1]).toEqual([{}]);
    w.unmount();
  });
});

describe('build output', () => {
  function pane() {
    const sections = buildSections(
      [makeStep(), makeStep({ id: 's2', name: '[2/2] RUN true' })],
      false,
      'final',
    );
    const lines = [
      makeLine(1),
      makeLine(2, { step: 's2' }),
      makeLine(3, { step: null, text: 'error: line 3' }),
    ];
    return mount(BuildLogPane, {
      props: {
        buildId: 'b1',
        sections,
        lines,
        row: sections[0].rows[0],
        follow: false,
        running: true,
        connected: true,
        failed: true,
        silentFor: 31000,
      },
    });
  }
  it('searches across steps, wraps matches and switches to ungrouped output', async () => {
    const w = pane();
    const search = w.get('[data-test=log-search]');
    await search.setValue('line');
    await w.get('[data-test=log-next]').trigger('click');
    expect(w.emitted('select')?.at(-1)).toEqual(['s2']);
    await search.trigger('keydown', { key: 'Enter' });
    expect(w.get('[data-test=scope-all]').attributes('aria-pressed')).toBe('true');
    await w.get('[data-test=log-previous]').trigger('click');
    await search.trigger('keydown', { key: 'Enter', shiftKey: true });
    await w.get('[data-test=log-copy]').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('line 1\nline 2\nerror: line 3');
    await w.get('[data-test=scope-step]').trigger('click');
    await w.get('[data-test=copy-command]').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('FROM alpine');
    await w.get('[data-test=log-clear]').trigger('click');
    expect(w.find('[data-test=log-found]').exists()).toBe(false);
    await w.get('[data-test=log-wrap]').trigger('click');
    expect(w.get('[data-test=log-wrap]').attributes('aria-pressed')).toBe('false');
    await w.get('[data-test=log-jump]').trigger('click');
    w.unmount();
  });
  it('only follows live streams and handles empty or ungrouped output', async () => {
    const w = pane();
    const viewer = w.getComponent(AppLogViewer);
    viewer.vm.$emit('toggle-pin');
    await w.setProps({ follow: true });
    expect(viewer.props('autoScrollPinned')).toBe(true);
    await w.get('[data-test=log-search]').setValue('absent');
    expect(w.get('[data-test=log-found]').text()).toBeTruthy();
    await w.setProps({
      running: false,
      connected: false,
      lines: [],
      row: undefined,
      compact: true,
    });
    expect(w.find('input[type=checkbox]').exists()).toBe(false);
    await w.setProps({ compact: false });
    viewer.vm.$emit('toggle-pin');
    expect(w.emitted('update:follow')).toEqual([[true]]);
    await w.get('[data-test=log-jump]').trigger('click');
    await w.setProps({ lines: [makeLine(1, { text: 'error: could not build' })] });
    await w.get('[data-test=log-jump]').trigger('click');
    await w.get('[data-test=log-search]').setValue('error');
    await w.get('[data-test=log-next]').trigger('click');
    expect(w.emitted('select')?.at(-1)).toEqual(['s1']);
    vi.mocked(writeToClipboard).mockResolvedValueOnce(false);
    await w.get('[data-test=log-copy]').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('error: could not build');
    w.unmount();
  });
  it('resumes after pausing and keeps keyboard shortcuts out of search', async () => {
    const w = pane();
    expect(w.find('[data-test=log-silent]').exists()).toBe(true);
    await w.get('[data-test=log-search]').trigger('keydown', { key: 'j' });
    expect(w.emitted('update:follow')).toBeUndefined();
    await w.get('[data-test=log-follow]').trigger('change');
    await w.setProps({
      lines: [...w.props('lines'), makeLine(4, { omitted: 5 })],
      connected: false,
      compact: true,
    });
    expect(w.find('[data-test=log-silent]').exists()).toBe(false);
    await w.get('[data-test=log-follow-new]').trigger('click');
    await w.get('input[type=checkbox]').trigger('change');
    await w.get('[data-test=log-full]').trigger('click');
    for (const key of ['/', 'n', 'N', 'f', 'j', 'x', 'Escape']) await w.trigger('keydown', { key });
    expect(w.emitted('update:follow')).toEqual([[true], [true], [true], [true]]);
    await w.get('[data-test=log-full]').trigger('click');
    await w.get('[data-test=log-close]').trigger('click');
    expect(w.find('[data-test=log-full]').exists()).toBe(true);
    w.unmount();
  });
});
