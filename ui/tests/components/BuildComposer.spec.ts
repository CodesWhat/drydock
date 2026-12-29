import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import BuildComposer from '@/components/builds/BuildComposer.vue';
import { writeToClipboard } from '@/composables/useClipboard';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  type Build,
  BuildApiError,
  type BuildCapabilities,
  createBuild,
  getBuild,
  listAllBuilds,
} from '@/services/builds';
import { getAllContainers } from '@/services/container';
import { getImages, type ImageInventoryItem } from '@/services/images';
import type { ApiContainerInput } from '@/utils/container-mapper';
import { downloadTextFile } from '@/utils/download-text';
import { makeBuild, makeSummary } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  createBuild: vi.fn(),
  getBuild: vi.fn(),
  listAllBuilds: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getAllContainers: vi.fn() }));
vi.mock('@/services/images', () => ({ getImages: vi.fn() }));
vi.mock('@/composables/useClipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('@/utils/download-text', () => ({ downloadTextFile: vi.fn() }));

const supported = { allowed: true, supported: true, reason: null };
const unsupported = { allowed: false, supported: false, reason: 'BuildKit required' };
const local: BuildCapabilities['hosts'][number] = {
  id: 'docker.local',
  name: 'local',
  agent: null,
  supported: true,
  reason: null,
  builder: 'buildkit',
  git: supported,
  secrets: supported,
};
const classic: typeof local = {
  ...local,
  id: 'docker.classic',
  name: 'classic',
  builder: 'classic',
  git: unsupported,
  secrets: unsupported,
};
const remote: typeof local = { ...local, id: 'docker.remote', name: 'remote', agent: 'agent-one' };
const disabledHost: typeof local = {
  ...remote,
  id: 'docker.disabled',
  supported: false,
  reason: 'Host offline',
  git: unsupported,
  secrets: unsupported,
};
const imageName = 'homelab/backup:3';
const imageNameSelector = 'input[placeholder="homelab/backup:3"]';

enableAutoUnmount(afterEach);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(createBuild).mockResolvedValue(makeBuild());
  vi.mocked(getBuild).mockResolvedValue(makeBuild());
  vi.mocked(listAllBuilds).mockResolvedValue([]);
  vi.mocked(getAllContainers).mockResolvedValue([]);
  vi.mocked(getImages).mockResolvedValue({ images: [], hosts: [] });
  vi.mocked(writeToClipboard).mockResolvedValue(true);
  vi.mocked(downloadTextFile).mockReturnValue(true);
});

afterEach(() => useConfirmDialog().dismiss());

async function mountComposer(
  hosts: BuildCapabilities['hosts'] = [local, classic],
  from?: string | string[],
) {
  const capabilities: BuildCapabilities = { enabled: true, reason: null, hosts, registries: [] };
  const empty = { template: '<div />' };
  const router = createRouter({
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
  await router.push({ name: 'build-new', query: { from } });
  const wrapper = mount(RouterView, { global: { plugins: [router] } });
  await flushPromises();
  return { wrapper, router };
}

function button(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label);
  expect(match, `expected button "${label}"`).toBeDefined();
  return match!;
}

function field(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('label').find((entry) => entry.text().startsWith(label));
  expect(match, `expected field "${label}"`).toBeDefined();
  return match!.get('input');
}

async function submit(wrapper: VueWrapper) {
  await wrapper.get('form').trigger('submit');
  await flushPromises();
}

async function addFile(wrapper: VueWrapper, path: string, contents = 'echo ok') {
  await button(wrapper, 'Add file').trigger('click');
  await wrapper.get('input[placeholder="scripts/setup.sh"]').setValue(path);
  await wrapper.get('textarea').setValue(contents);
}

async function addNamedValue(
  wrapper: VueWrapper,
  kind: 'Arg' | 'Secret',
  name: string,
  value: string,
) {
  await button(wrapper, `Add ${kind.toLowerCase()}`).trigger('click');
  await wrapper.findAll(`input[aria-label="${kind} name"]`).at(-1)!.setValue(name);
  await wrapper.findAll(`input[aria-label="${kind} value"]`).at(-1)!.setValue(value);
}

function namedContainer(name: string, tag: string, watcher = 'local'): ApiContainerInput {
  return {
    id: name,
    name,
    watcher,
    image: {
      name: 'homelab/backup',
      id: 'sha256:current',
      tag: { value: tag },
      registry: { url: 'https://registry-1.docker.io' },
    },
  } as ApiContainerInput;
}

function storedImage(overrides: Partial<ImageInventoryItem> = {}): ImageInventoryItem {
  return {
    id: 'sha256:current',
    repoTags: ['docker.io/homelab/backup:3'],
    repoDigests: [],
    size: 0,
    reclaimable: 0,
    created: '',
    containers: 1,
    dangling: false,
    watcher: 'local',
    ...overrides,
  };
}

describe('BuildComposer files and options', () => {
  it('switches between files without losing their edits and downloads the selected file by basename', async () => {
    const { wrapper } = await mountComposer();
    await wrapper.get('#new-dockerfile').setValue('FROM scratch\nCOPY scripts/setup.sh /setup.sh');
    await addFile(wrapper, 'scripts/setup.sh', '#!/bin/sh\necho hi');
    expect(wrapper.get('textarea').attributes('aria-label')).toBe('Contents of scripts/setup.sh');

    vi.mocked(downloadTextFile).mockReturnValueOnce(false);
    await button(wrapper, 'Download').trigger('click');
    expect(downloadTextFile).toHaveBeenCalledWith('setup.sh', '#!/bin/sh\necho hi');
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);

    await wrapper.get('textarea').setValue('echo edited');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await wrapper
      .findAll('.build-editor button')
      .find((entry) => entry.text() === 'Dockerfile')!
      .trigger('click');
    expect(wrapper.get<HTMLTextAreaElement>('#new-dockerfile').element.value).toContain(
      'COPY scripts/setup.sh',
    );
    await button(wrapper, 'scripts/setup.sh').trigger('click');
    expect(wrapper.get('textarea').element.value).toBe('echo edited');

    await wrapper.get('button[aria-label="Remove scripts/setup.sh"]').trigger('click');
    expect(wrapper.find('#new-dockerfile').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Files: 2');
  });

  it('rejects missing Dockerfiles and file paths that escape or collide', async () => {
    const { wrapper } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    await wrapper.get('#new-dockerfile').setValue(' ');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Dockerfile is empty');

    await wrapper.get('#new-dockerfile').setValue('FROM scratch');
    await addFile(wrapper, '../setup.sh');
    for (const path of ['../setup.sh', 'Dockerfile', 'C:/boot.sh', `${'a'.repeat(101)}.sh`]) {
      await wrapper.get('input[placeholder="scripts/setup.sh"]').setValue(path);
      await submit(wrapper);
      expect(wrapper.get('[role="alert"]').text()).toContain('relative path');
    }
    await wrapper.get('input[placeholder="scripts/setup.sh"]').setValue('scripts');
    await addFile(wrapper, 'scripts/setup.sh');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('relative path');
    expect(createBuild).not.toHaveBeenCalled();
  });

  it('enforces size limits using bytes, for both the Dockerfile and the whole context', async () => {
    const { wrapper } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    await wrapper.get('#new-dockerfile').setValue('é'.repeat(66_000));
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('128 KiB');
    await wrapper.get('#new-dockerfile').setValue('FROM scratch');
    await addFile(wrapper, 'big.txt', 'é'.repeat(102_401));
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('200 KiB');
    expect(createBuild).not.toHaveBeenCalled();
  });

  it('validates and removes named values, warns about missing mounts, and submits explicit options', async () => {
    const { wrapper, router } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    await addNamedValue(wrapper, 'Arg', 'build-arg', 'wrong');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every arg a name');

    await wrapper.get('input[aria-label="Arg name"]').setValue('VERSION');
    expect(wrapper.text()).toContain('The Dockerfile has no ARG VERSION');
    await addNamedValue(wrapper, 'Arg', 'VERSION', 'duplicate');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every arg a name');
    await wrapper.findAll('button[aria-label="Remove VERSION"]').at(-1)!.trigger('click');

    await addNamedValue(wrapper, 'Secret', 'GIT_AUTH_private', 'ignored');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every secret a name and a value');
    await wrapper.get('input[aria-label="Secret name"]').setValue('private');
    await wrapper.get('input[aria-label="Secret value"]').setValue('');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every secret a name and a value');
    await wrapper.get('input[aria-label="Secret value"]').setValue('credential');
    await button(wrapper, 'Copy the mount').trigger('click');
    expect(writeToClipboard).toHaveBeenCalledWith('--mount=type=secret,id=private');

    await addNamedValue(wrapper, 'Secret', 'private', 'duplicate');
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every secret a name and a value');
    await wrapper.findAll('button[aria-label="Remove private"]').at(-1)!.trigger('click');

    await addFile(wrapper, 'assets/build.txt', 'side file');
    await field(wrapper, 'Target stage').setValue('production');
    await field(wrapper, 'Remember arg values').setValue(true);
    await field(wrapper, 'Get the newest base image').setValue(false);
    await field(wrapper, 'Build without cache').setValue(true);
    await submit(wrapper);
    expect(createBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'production',
        pull: false,
        noCache: true,
        rememberArgs: true,
        buildArgs: { VERSION: 'wrong' },
        secrets: [{ id: 'private', value: 'credential' }],
        source: expect.objectContaining({
          files: [{ path: 'assets/build.txt', content: 'side file' }],
        }),
      }),
    );
    expect(router.currentRoute.value.name).toBe('build-detail');
  });

  it('cannot submit retained secrets after switching to a host without BuildKit', async () => {
    const { wrapper } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    await addNamedValue(wrapper, 'Secret', 'registry', 'credential');
    await wrapper.get('select').setValue(classic.id);
    expect(wrapper.text()).toContain('BuildKit required');
    expect(wrapper.findAll('button').some((candidate) => candidate.text() === 'Add secret')).toBe(
      false,
    );
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Give every secret a name and a value');
    expect(createBuild).not.toHaveBeenCalled();
    await wrapper.get('button[aria-label="Remove registry"]').trigger('click');
    await submit(wrapper);
    expect(createBuild).toHaveBeenCalledWith(expect.objectContaining({ hostId: classic.id }));
    expect(vi.mocked(createBuild).mock.calls[0][0]).not.toHaveProperty('secrets');
  });

  it('keeps file, arg and secret caps when editing an existing draft', async () => {
    vi.mocked(getBuild).mockResolvedValue(
      makeBuild({
        files: Array.from({ length: 20 }, (_, index) => ({
          path: `file-${index}.txt`,
          content: '',
        })),
        argNames: Array.from({ length: 50 }, (_, index) => `ARG_${index}`),
        secretNames: Array.from({ length: 10 }, (_, index) => `secret-${index}`),
      }),
    );
    const { wrapper } = await mountComposer([local], 'b1');
    expect(wrapper.get('details').attributes('open')).toBeDefined();
    expect(button(wrapper, 'Add file').attributes('disabled')).toBeDefined();
    expect(button(wrapper, 'Add arg').attributes('disabled')).toBeDefined();
    expect(button(wrapper, 'Add secret').attributes('disabled')).toBeDefined();
    expect(wrapper.get<HTMLInputElement>('input[aria-label="Arg value"]').element.value).toBe('');
    expect(wrapper.get<HTMLInputElement>('input[aria-label="Secret value"]').element.value).toBe(
      '',
    );
  });
});

describe('BuildComposer Git sources', () => {
  it('picks the first Git-capable host and omits unused credentials', async () => {
    const { wrapper } = await mountComposer([classic, local, disabledHost]);
    await button(wrapper, 'Git repository').trigger('click');
    expect(wrapper.get('select').element.value).toBe(local.id);
    expect(wrapper.get(`option[value="${classic.id}"]`).attributes('disabled')).toBeDefined();
    expect(wrapper.get(`option[value="${disabledHost.id}"]`).text()).toContain(
      'remote (agent-one) · Host offline',
    );

    await wrapper.get(imageNameSelector).setValue(imageName);
    const url = wrapper.get('input[type="url"]');
    for (const value of [
      'invalid',
      'http://example.com/repo.git',
      'https://username@example.com/repo.git',
      'https://:password@example.com/repo.git',
      'https://example.com/no-suffix',
      'https://example.com/repo.git?other=3',
    ]) {
      await url.setValue(value);
      await submit(wrapper);
      expect(wrapper.get('[role="alert"]').text()).toContain('https URL ending in .git');
    }
    expect(createBuild).not.toHaveBeenCalled();

    await addNamedValue(wrapper, 'Arg', 'VERSION', '3');
    await addNamedValue(wrapper, 'Secret', 'registry', 'credential');
    expect(wrapper.text()).not.toContain('The Dockerfile has no ARG');
    expect(wrapper.text()).not.toContain('No RUN line uses');

    await url.setValue('https://example.com/repo.git');
    await submit(wrapper);
    expect(createBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: local.id,
        source: {
          type: 'git',
          url: 'https://example.com/repo.git',
          ref: undefined,
          subdirectory: undefined,
          dockerfilePath: undefined,
        },
      }),
    );
    expect(vi.mocked(createBuild).mock.calls[0][0]).not.toHaveProperty('gitAuth');
  });

  it.each(['', 'builder'])(
    'prefills a saved Git source without credentials and sends newly entered credentials (%j)',
    async (username) => {
      vi.mocked(getBuild).mockResolvedValue(
        makeBuild({
          sourceType: 'git',
          dockerfile: null,
          gitUrl: 'https://example.com/repo.git',
          gitRef: 'topic/test',
          gitSubdirectory: 'src',
          dockerfilePath: 'images/Dockerfile',
          gitAuth: true,
          target: 'prod',
        }),
      );
      const { wrapper } = await mountComposer([local], 'b1');
      expect(wrapper.get<HTMLInputElement>('input[type="url"]').element.value).toBe(
        'https://example.com/repo.git',
      );
      expect(field(wrapper, 'Branch, tag or commit').element.value).toBe('topic/test');
      expect(field(wrapper, 'Folder').element.value).toBe('src');
      expect(field(wrapper, 'Dockerfile path').element.value).toBe('images/Dockerfile');
      expect(field(wrapper, 'Git password').element.value).toBe('');
      expect(field(wrapper, 'Target stage').element.value).toBe('prod');
      await field(wrapper, 'Branch, tag or commit').setValue('main');
      await field(wrapper, 'Folder').setValue('docker');
      await field(wrapper, 'Dockerfile path').setValue('ci/Dockerfile');
      await field(wrapper, 'Git user name').setValue(username);
      await field(wrapper, 'Git password').setValue('test-password');
      await submit(wrapper);
      expect(createBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          gitAuth: { username: username || undefined, password: 'test-password' },
          source: {
            type: 'git',
            url: 'https://example.com/repo.git',
            ref: 'main',
            subdirectory: 'docker',
            dockerfilePath: 'ci/Dockerfile',
          },
        }),
      );
    },
  );

  it('requires a host that can build the chosen source', async () => {
    const { wrapper } = await mountComposer([classic, disabledHost]);
    expect(wrapper.get('select').element.value).toBe(classic.id);
    await button(wrapper, 'Git repository').trigger('click');
    expect(wrapper.get('select').element.value).toBe('');
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Choose a host');
    expect(createBuild).not.toHaveBeenCalled();
  });
});

describe('BuildComposer replacement and errors', () => {
  it('separates an existing tag from other tags and ignores image inventory from other hosts', async () => {
    vi.mocked(getImages).mockResolvedValue({
      hosts: [],
      images: [
        storedImage({ agent: 'other' }),
        storedImage({ watcher: 'other' }),
        storedImage({ repoTags: ['homelab/backup:2'] }),
        storedImage(),
      ],
    });
    vi.mocked(getAllContainers).mockResolvedValue([
      namedContainer('using-current-tag', '3'),
      namedContainer('using-earlier-tag', '2'),
      namedContainer('another-host', '3', 'other'),
    ]);
    const { wrapper } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    expect(wrapper.text()).toContain('Used by: using-current-tag');
    expect(wrapper.text()).not.toContain('another-host');
    expect(wrapper.get('button[type="submit"]').text()).toBe('Build and replace');

    await wrapper.get(imageNameSelector).setValue('homelab/backup:4');
    expect(wrapper.text()).toContain("won't change");
    expect(wrapper.get('button[type="submit"]').text()).toBe('Build image');

    await wrapper.get(imageNameSelector).setValue(imageName);
    await submit(wrapper);
    expect(createBuild).toHaveBeenCalledWith(
      expect.objectContaining({ replace: { imageId: 'sha256:current' } }),
    );
  });

  it('clears a server-reported conflict when the requested tag changes', async () => {
    vi.mocked(createBuild).mockRejectedValueOnce(
      new BuildApiError('Tag exists', 409, 'image-tag-exists', { imageId: 'sha256:changed' }),
    );
    const { wrapper } = await mountComposer();
    await wrapper.get(imageNameSelector).setValue(imageName);
    await submit(wrapper);
    expect(wrapper.get('button[type="submit"]').text()).toBe('Build and replace');
    expect(wrapper.text()).not.toContain('Used by:');
    await wrapper.get(imageNameSelector).setValue('other:1');
    await submit(wrapper);
    expect(vi.mocked(createBuild).mock.calls[1][0]).not.toHaveProperty('replace');
  });

  it('blocks submission on busy hosts and shows the global cap when changing to a free host', async () => {
    vi.mocked(listAllBuilds).mockResolvedValue([
      makeSummary({ id: 'job-1', hostId: local.id, status: 'running', tag: 'build-one:1' }),
      makeSummary({ id: 'job-2', hostId: classic.id, status: 'cancelling', tag: 'build-two:1' }),
    ]);
    const { wrapper } = await mountComposer([local, classic, remote]);
    expect(wrapper.get('[role="status"]').text()).toContain('local is building build-one:1');
    expect(wrapper.get('[role="status"] a').attributes('href')).toContain('/images/builds/job-1');
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
    await submit(wrapper);
    await wrapper.get('select').setValue(remote.id);
    expect(wrapper.get('[role="status"]').text()).toContain('Two builds are already running');
    await submit(wrapper);
    expect(createBuild).not.toHaveBeenCalled();
  });

  it('prevents concurrent submission and refreshes build history when the API reports a busy host', async () => {
    const { wrapper } = await mountComposer();
    let reject!: (reason: Error) => void;
    vi.mocked(createBuild).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    await wrapper.get(imageNameSelector).setValue(imageName);
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('button[type="submit"]').text()).toBe('Starting');
    await wrapper.get('form').trigger('submit');
    expect(createBuild).toHaveBeenCalledTimes(1);

    reject(new BuildApiError('Another build started', 409, 'image-build-busy', {}));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('Another build started');
    expect(listAllBuilds).toHaveBeenCalledTimes(2);

    vi.mocked(createBuild).mockRejectedValueOnce(new Error('Connection unavailable'));
    await submit(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('Connection unavailable');
    expect(listAllBuilds).toHaveBeenCalledTimes(2);
  });

  it('reports an unusable host and a timed-out draft while recovering from unavailable inventory', async () => {
    vi.mocked(getBuild).mockRejectedValueOnce(new Error('Unable to load this draft'));
    vi.mocked(getImages).mockRejectedValueOnce(new Error('No inventory'));
    vi.mocked(getAllContainers).mockRejectedValueOnce(new Error('No container inventory'));
    const { wrapper } = await mountComposer([disabledHost], 'saved');
    expect(wrapper.get('[role="alert"]').text()).toBe('Unable to load this draft');
    expect(wrapper.text()).toContain('No host can build images');
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
    expect(getImages).toHaveBeenCalledTimes(1);
    expect(getAllContainers).toHaveBeenCalledTimes(1);
  });

  it('shows a pending draft and warns before leaving only when the draft is dirty', async () => {
    let resolve!: (value: Build) => void;
    vi.mocked(getBuild).mockImplementationOnce(
      () =>
        new Promise((accept) => {
          resolve = accept;
        }),
    );
    const { wrapper, router } = await mountComposer([local], 'saved');
    expect(wrapper.get('[role="status"]').text()).toBe('Loading build');
    resolve(makeBuild());
    await flushPromises();
    const beforeLeaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeLeaving);
    expect(beforeLeaving.defaultPrevented).toBe(false);

    await wrapper.get('#new-dockerfile').setValue('FROM scratch');
    const afterEdit = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterEdit);
    expect(afterEdit.defaultPrevented).toBe(true);

    const leaving = router.push({ name: 'builds' });
    await flushPromises();
    useConfirmDialog().reject();
    await leaving;
    expect(router.currentRoute.value.name).toBe('build-new');
  });

  it('ignores duplicate draft query values and leaves a pristine composer without a prompt', async () => {
    const { wrapper, router } = await mountComposer([local], ['a', 'b']);
    expect(wrapper.find('form').exists()).toBe(true);
    expect(getBuild).not.toHaveBeenCalled();
    await router.push({ name: 'builds' });
    expect(router.currentRoute.value.name).toBe('builds');
    expect(useConfirmDialog().visible.value).toBe(false);
  });
});
