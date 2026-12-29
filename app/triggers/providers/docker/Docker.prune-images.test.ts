import Custom from '../../../registries/providers/custom/Custom.js';
import Ghcr from '../../../registries/providers/ghcr/Ghcr.js';
import Hub from '../../../registries/providers/hub/Hub.js';
import * as backups from '../../../store/backup.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import Docker from './Docker.js';

const { mockGetContainers } = vi.hoisted(() => ({ mockGetContainers: vi.fn() }));

vi.mock('../../../store/container.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../store/container.js')>()),
  getContainers: mockGetContainers,
}));

const docker = new Docker();
const hub = new Hub();
const ghcr = new Ghcr();
const custom = new Custom();
custom.configuration = { url: 'http://mirror.example.com:5000' };

beforeEach(() => {
  mockGetContainers.mockReset().mockReturnValue([]);
});

const logger = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() });

function image(Id: string, RepoTags: string[], RepoDigests: string[] = []) {
  return { Id, RepoTags, RepoDigests };
}

function container(url: string, name: string, lookupImage?: string) {
  return {
    name: 'app',
    identityKey: 'app-on-this-host',
    image: {
      registry: { url, lookupImage, name: lookupImage ? 'ghcr.public' : 'hub.public' },
      name,
      tag: { value: '1' },
    },
    updateKind: { kind: 'tag', localValue: '1', remoteValue: '2' },
  };
}

function daemon(images: ReturnType<typeof image>[], containers = []) {
  const remove = vi.fn().mockResolvedValue(undefined);
  const inspect = vi.fn();
  return {
    listImages: vi.fn().mockResolvedValue(images),
    listContainers: vi.fn().mockResolvedValue(containers),
    getContainer: vi.fn().mockReturnValue({ inspect }),
    getImage: vi.fn().mockReturnValue({ remove }),
    inspect,
    remove,
  };
}

test('prunes every old Hub tag on a shared image by reference', async () => {
  const api = daemon([
    image('shared', [
      'example.com/nginx:0',
      'nginx:0',
      'docker.io/library/nginx:legacy',
      'nginx:1',
    ]),
    image('new', ['library/nginx:2']),
    image('unrelated', ['org/nginx:0', 'nginx-tools:0', '<none>:<none>']),
  ]);

  await docker.pruneImages(api, hub, container('', 'nginx'), logger());

  expect(api.getImage.mock.calls).toEqual([['nginx:0'], ['docker.io/library/nginx:legacy']]);
  expect(api.remove).toHaveBeenCalledTimes(2);
  expect(api.remove).toHaveBeenCalledWith({ noprune: true });
});

test('keeps the digest update tag and only prunes old tags from GHCR', async () => {
  const current = container('https://ghcr.io/v2', 'org/app');
  current.updateKind = { kind: 'digest', localValue: 'sha256:old', remoteValue: 'sha256:new' };
  const api = daemon([
    image('old', ['ghcr.io/org/app:0']),
    image('same-tag', ['ghcr.io/org/app:1']),
    image('other-host', ['org/app:0', 'example.com/org/app:0']),
  ]);

  await docker.pruneImages(api, ghcr, current, logger());

  expect(api.getImage).toHaveBeenCalledExactlyOnceWith('ghcr.io/org/app:0');
});

test('uses the deployment registry when tag lookups go to GHCR', async () => {
  const mirror = 'mirror.example.com:5000';
  const current = container(mirror, 'org/app', 'ghcr.io/org/app');
  const log = logger();
  const api = daemon([
    image('old', [`${mirror}/org/app:0`]),
    image('other-registry', ['ghcr.io/org/app:0', 'mirror.example.com:5001/org/app:0']),
    image('different-repository', [`${mirror}/other/app:0`]),
  ]);

  const registry = docker.registryResolver.resolveRegistryManager(
    current,
    log,
    { 'ghcr.public': ghcr, 'custom.mirror': custom },
    { allowAnonymousFallback: true, requireNormalizeImage: true },
  );
  await docker.pruneImages(api, registry, current, log);

  expect(registry).toBe(custom);
  expect(api.getImage).toHaveBeenCalledExactlyOnceWith(`${mirror}/org/app:0`);
});

test('keeps a tag when the provider does not claim it before normalization', async () => {
  const api = daemon([image('old', ['another.example.com/org/app:0'])]);
  const current = container('another.example.com', 'org/app');

  await docker.pruneImages(api, custom, current, logger());

  expect(api.getImage).not.toHaveBeenCalled();
});

test('keeps explicit IDs and both IDs and original references of stopped containers', async () => {
  const previousId = `sha256:${'a'.repeat(64)}`;
  const api = daemon(
    [
      image('used', ['nginx:shared', 'other/nginx:shared']),
      image('retagged', ['nginx:retagged']),
      image('latest', ['nginx:latest']),
      image('explicit', ['nginx:keep']),
      image('old', ['nginx:0']),
    ],
    [
      { Id: 'stopped-1', ImageID: 'used', Image: 'other/nginx:shared', State: 'exited' },
      { Id: 'stopped-2', ImageID: previousId, Image: previousId, State: 'exited' },
      { Id: 'stopped-3', ImageID: 'another-id', Image: 'docker.io/library/nginx', State: 'exited' },
    ],
  );
  api.inspect.mockResolvedValue({ Config: { Image: 'docker.io/library/nginx:retagged' } });

  await docker.pruneImages(
    api,
    hub,
    container('https://registry-1.docker.io/v2', 'library/nginx'),
    logger(),
    ['explicit'],
  );

  expect(api.listContainers).toHaveBeenCalledExactlyOnceWith({ all: true });
  expect(api.getContainer).toHaveBeenCalledExactlyOnceWith('stopped-2');
  expect(api.getImage).toHaveBeenCalledExactlyOnceWith('nginx:0');
});

test('skips pruning when containers cannot be listed', async () => {
  const api = daemon([image('old', ['nginx:0'])]);
  api.listContainers.mockRejectedValue(new Error('list containers failed'));
  const log = logger();

  await docker.pruneImages(api, hub, container('', 'nginx'), log);

  expect(api.getImage).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('list containers failed'));
});

test('skips pruning when an original container reference cannot be read', async () => {
  const api = daemon(
    [image('old', ['nginx:0'])],
    [{ Id: 'stopped', ImageID: 'same-id', Image: 'same-id' }],
  );
  api.inspect.mockRejectedValue(new Error('inspect failed'));
  const log = logger();

  await docker.pruneImages(api, hub, container('', 'nginx'), log);

  expect(api.getImage).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('inspect failed'));
});

test('keeps a digest-only container reference without reserving the latest tag', async () => {
  const api = daemon(
    [image('old', ['nginx:latest'])],
    [{ Id: 'stopped', ImageID: 'original', Image: `nginx@sha256:${'a'.repeat(64)}` }],
  );

  await docker.pruneImages(api, hub, container('', 'nginx'), logger());

  expect(api.getImage).toHaveBeenCalledExactlyOnceWith('nginx:latest');
});

test('keeps retained rollback tags and images that carry a retained digest', async () => {
  const digest = `sha256:${'b'.repeat(64)}`;
  const api = daemon([
    image('kept-by-tag', ['nginx:backup']),
    image('kept-by-digest', ['nginx:alias'], [`nginx@${digest}`]),
    image('old', ['nginx:0'], [`ghcr.io/library/nginx@${digest}`]),
  ]);
  const db = createMigratedMemoryDatabase();
  backups.createCollections(db);
  try {
    for (const backup of [
      { imageName: 'docker.io/library/nginx', imageTag: 'backup' },
      { imageName: 'nginx', imageTag: digest, imageDigest: digest },
      { imageName: 'ghcr.io/library/nginx', imageTag: '0', imageDigest: digest },
      { imageName: 'nginx', imageTag: '0', containerIdentityKey: 'app-on-another-host' },
    ]) {
      backups.insertBackup({
        id: '',
        timestamp: '',
        containerId: 'old-container-id',
        containerName: 'app',
        containerIdentityKey: 'app-on-this-host',
        triggerName: 'docker.test',
        ...backup,
      });
    }

    await docker.pruneImages(api, hub, container('', 'nginx'), logger());

    expect(api.getImage).toHaveBeenCalledExactlyOnceWith('nginx:0');
  } finally {
    backups.createCollections(undefined);
    db.close();
  }
});

test('logs the failed tag and goes on to the next removal', async () => {
  const api = daemon([image('old', ['nginx:0', 'nginx:legacy'])]);
  api.remove.mockRejectedValueOnce(new Error('conflict'));
  const log = logger();

  await docker.pruneImages(api, hub, container('', 'nginx'), log);

  expect(api.getImage.mock.calls).toEqual([['nginx:0'], ['nginx:legacy']]);
  expect(api.remove).toHaveBeenCalledTimes(2);
  expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/nginx:0.*conflict/));
});

test('keeps the rollback backups of every known container on the same watcher and agent', async () => {
  const api = daemon([
    image('mine', ['nginx:mine']),
    image('neighbour', ['nginx:neighbour']),
    image('neighbour-digest', ['nginx:alias'], [`nginx@sha256:${'c'.repeat(64)}`]),
    image('other-agent', ['nginx:other-agent']),
    image('other-watcher', ['nginx:other-watcher']),
    image('gone', ['nginx:gone']),
    image('other-repository', ['nginx:elsewhere']),
  ]);
  const on = (identityKey: string, extra = {}) => ({
    name: identityKey,
    identityKey,
    watcher: 'local',
    ...extra,
  });
  const known = [
    on('neighbour'),
    on('other-agent', { agent: 'edge' }),
    on('other-watcher', { watcher: 'remote' }),
  ];
  mockGetContainers.mockImplementation((query) =>
    known.filter((other) => other.watcher === query.watcher),
  );
  const db = createMigratedMemoryDatabase();
  backups.createCollections(db);
  try {
    for (const [owner, imageTag, imageName = 'nginx', imageDigest] of [
      ['app-on-this-host', 'mine'],
      ['neighbour', 'neighbour'],
      ['neighbour', 'older', 'nginx', `sha256:${'c'.repeat(64)}`],
      ['neighbour', 'elsewhere', 'org/other'],
      ['other-agent', 'other-agent'],
      ['other-watcher', 'other-watcher'],
      ['removed', 'gone'],
    ]) {
      backups.insertBackup({
        id: '',
        timestamp: '',
        containerId: `${owner}-id`,
        containerName: owner as string,
        containerIdentityKey: owner,
        triggerName: 'docker.test',
        imageName: imageName as string,
        imageTag: imageTag as string,
        imageDigest,
      });
    }

    await docker.pruneImages(api, hub, { ...container('', 'nginx'), watcher: 'local' }, logger());

    expect(mockGetContainers).toHaveBeenCalledWith({ watcher: 'local' });
    expect(api.getImage.mock.calls).toEqual([
      ['nginx:other-agent'],
      ['nginx:other-watcher'],
      ['nginx:gone'],
      ['nginx:elsewhere'],
    ]);
  } finally {
    backups.createCollections(undefined);
    db.close();
  }
});

test('removing the previous image after an update leaves one a neighbour rolls back to', async () => {
  mockGetContainers.mockReturnValue([
    { name: 'neighbour', identityKey: 'neighbour', watcher: 'local' },
  ]);
  const pruning = new Docker();
  pruning.configuration = { prune: true } as never;
  const removeImage = vi.spyOn(pruning, 'removeImage').mockResolvedValue(undefined);
  const updated = { ...container('', 'nginx'), watcher: 'local' };
  const db = createMigratedMemoryDatabase();
  backups.createCollections(db);
  const backUp = (imageName: string) =>
    backups.insertBackup({
      id: '',
      timestamp: '',
      containerId: 'neighbour-id',
      containerName: 'neighbour',
      containerIdentityKey: 'neighbour',
      triggerName: 'docker.test',
      imageName,
      imageTag: '1',
    });
  try {
    backUp('org/other');
    await pruning.cleanupOldImages({}, hub, updated, logger());
    expect(removeImage).toHaveBeenCalledOnce();

    removeImage.mockClear();
    backUp(hub.getImageFullName(updated.image, '1').replace(/:1$/, ''));
    await pruning.cleanupOldImages({}, hub, updated, logger());
    expect(removeImage).not.toHaveBeenCalled();
  } finally {
    backups.createCollections(undefined);
    db.close();
  }
});
