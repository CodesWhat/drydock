import * as registry from '../../../registry/index.js';
import * as storeContainer from '../../../store/container.js';
import parseImageName from '../../../util/parse-image-name.js';
import { addImageDetailsToContainerOrchestration } from './docker-image-details-orchestration.js';
import { ddUpdatePolicyMaturityMode } from './label.js';

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const SOURCE_REPO_LABEL = 'dd.source.repo';
const SOURCE_REPO_URL = 'https://github.com/acme/service';
const SAME_SOURCE = {
  host: 'socket-proxy.internal',
  protocol: 'http',
  port: 2375,
  socket: '/var/run/docker.sock',
};

function createSummary(overrides: Record<string, any> = {}) {
  return {
    Id: 'container-1',
    Image: 'ghcr.io/acme/service:latest',
    State: 'running',
    Labels: {},
    Names: ['/service'],
    Ports: [],
    Mounts: [],
    ...overrides,
  };
}

function createWatcher(overrides: Record<string, any> = {}) {
  const inspectContainer = vi.fn().mockRejectedValue(new Error('gone'));
  const inspectImage = vi.fn().mockResolvedValue({
    Id: 'image-old',
    RepoDigests: ['ghcr.io/acme/service@sha256:old'],
  });
  const watcher = {
    name: 'docker-test',
    configuration: { watchevents: false },
    dockerApi: {
      getContainer: vi.fn().mockReturnValue({ inspect: inspectContainer }),
      getImage: vi.fn().mockReturnValue({ inspect: inspectImage }),
    },
    log: { warn: vi.fn(), debug: vi.fn() },
    ensureLogger: vi.fn(),
    ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return { watcher, inspectContainer, inspectImage };
}

function createHelpers(overrides: Record<string, any> = {}) {
  return {
    resolveLabelsFromContainer: vi.fn((_labels: Record<string, string>, incoming: any) => ({
      transformTags: incoming?.transformTags,
    })),
    mergeConfigWithImgset: vi.fn((labelOverrides: any) => ({
      transformTags: labelOverrides.transformTags,
      watchDigest: undefined,
    })),
    normalizeContainer: vi.fn((container: any) => container),
    resolveImageName: vi.fn().mockReturnValue({ domain: 'ghcr.io', path: 'acme/service' }),
    resolveTagName: vi.fn().mockReturnValue('1.2.3'),
    getMatchingImgsetConfiguration: vi.fn().mockReturnValue(undefined),
    ...overrides,
  };
}

function createStored(overrides: Record<string, any> = {}) {
  return {
    id: 'container-1',
    name: 'service',
    displayName: 'service',
    status: 'running',
    health: 'healthy',
    details: { ports: [], volumes: [], env: [] },
    image: {
      id: 'image-old',
      name: 'acme/service',
      registry: { name: 'ghcr', url: 'ghcr.io' },
      tag: { value: 'latest', semver: false },
      digest: { repo: 'sha256:old', value: 'sha256:old', watch: false },
      created: '2025-01-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

interface RefreshOptions {
  stored: Record<string, any>;
  summary?: Record<string, any>;
  image?: Record<string, any>;
  containerInspect?: Record<string, any>;
  requireImageDetails?: boolean;
  updateReturn?: any;
  watcherOverrides?: Record<string, any>;
  imageRejects?: boolean;
}

async function refresh(options: RefreshOptions) {
  vi.spyOn(storeContainer, 'getContainer').mockReturnValue(options.stored as any);
  const update = vi
    .spyOn(storeContainer, 'updateContainerFields')
    .mockReturnValue(options.updateReturn);
  const { watcher, inspectContainer, inspectImage } = createWatcher(options.watcherOverrides);
  if (options.image) {
    inspectImage.mockResolvedValue(options.image);
  }
  if (options.imageRejects) {
    inspectImage.mockRejectedValue(new Error('image gone'));
  }
  if (options.containerInspect) {
    inspectContainer.mockResolvedValue(options.containerInspect);
  }
  const result = await addImageDetailsToContainerOrchestration(
    watcher as any,
    createSummary(options.summary) as any,
    {},
    createHelpers() as any,
    { requireImageDetails: options.requireImageDetails },
  );
  return { result, update, watcher };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('container identity from the Docker summary', () => {
  test('keeps the stored name and display name when the summary has no name', async () => {
    const { result, update } = await refresh({
      stored: createStored(),
      summary: { Names: [] },
    });

    expect(result).toMatchObject({ name: 'service', displayName: 'service' });
    expect(update).not.toHaveBeenCalled();
  });

  test('persists a rename on its own when the display name is a custom one', async () => {
    const { result, update } = await refresh({
      stored: createStored({ displayName: 'Custom Name' }),
      summary: { Names: ['/renamed'] },
    });

    expect(result).toMatchObject({ name: 'renamed', displayName: 'Custom Name' });
    expect(update).toHaveBeenCalledWith(
      'container-1',
      { name: 'renamed', displayName: 'Custom Name' },
      undefined,
      { labelOwned: 'declared' },
    );
  });

  test('follows a rename for a stored record that has no image yet', async () => {
    const { result } = await refresh({
      stored: createStored({ image: undefined }),
      summary: { Names: ['/renamed'] },
    });

    expect(result).toMatchObject({ name: 'renamed', displayName: 'renamed' });
  });

  test('still re-derives the compose labels of a stored record that has no image', async () => {
    const composeLabels = {
      'com.docker.compose.project': 'baked',
      'com.docker.compose.service': 'baked',
      'dd.watch': 'true',
    };
    const { result } = await refresh({
      stored: createStored({ image: undefined, labels: composeLabels }),
      summary: { Labels: { 'dd.watch': 'true' } },
      image: {
        Id: 'image-old',
        Config: {
          Labels: {
            'com.docker.compose.project': 'baked',
            'com.docker.compose.service': 'baked',
          },
        },
      },
    });

    expect(result?.labels).toEqual({ 'dd.watch': 'true' });
  });
});

describe('container status reconciliation', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
  ])('keeps the stored status when the summary state is %s', async (_label, State) => {
    const { result, update } = await refresh({
      stored: createStored(),
      summary: { State },
    });

    expect(result?.status).toBe('running');
    expect(update).not.toHaveBeenCalled();
  });

  test('persists a status change from the summary', async () => {
    const { result, update } = await refresh({
      stored: createStored(),
      summary: { State: 'exited' },
    });

    expect(result?.status).toBe('exited');
    expect(update).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ status: 'exited' }),
      undefined,
      { labelOwned: 'declared' },
    );
  });
});

describe('runtime observations', () => {
  test('persists changed runtime details', async () => {
    const { result, update } = await refresh({
      stored: createStored(),
      summary: { Ports: [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }] },
    });

    expect(result?.details.ports).toEqual(['8080->80/tcp']);
    expect(update).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ details: expect.objectContaining({ ports: ['8080->80/tcp'] }) }),
      undefined,
      { labelOwned: 'declared' },
    );
  });

  test('reads health from an inspect payload that has no Health block', async () => {
    const { result, update } = await refresh({
      stored: createStored(),
      containerInspect: { State: { Status: 'running' } },
    });

    expect(result?.health).toBeUndefined();
    expect(update).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ health: undefined }),
      undefined,
      { labelOwned: 'declared' },
    );
  });

  test('passes the container name to the declarative update policy warnings', async () => {
    const { watcher } = await refresh({
      stored: createStored(),
      summary: { Labels: { [ddUpdatePolicyMaturityMode]: 'sometimes' } },
    });

    expect(watcher.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Container "service" has invalid'),
    );
  });

  test('does not reapply label-owned values to a record that is not label-owned', async () => {
    const stored = createStored();
    const { result } = await refresh({
      stored,
      summary: { State: 'exited' },
      updateReturn: {
        ...stored,
        labelOwned: { v: 1, declared: {}, declaredSources: {}, sources: {} },
      },
    });

    expect(result?.labelOwned).toBeUndefined();
  });

  test('takes label-owned values back from the store write for a label-owned record', async () => {
    const declaredSources = { displayName: 'watcher', dependsOn: 'default' };
    const stored = createStored({
      displayName: 'TV',
      labelOwned: {
        v: 1,
        declared: { displayName: 'service' },
        declaredSources,
        sources: { ...declaredSources, displayName: 'override' },
      },
    });
    const { result } = await refresh({
      stored,
      summary: { Names: ['/renamed'] },
      updateReturn: { ...stored, name: 'renamed', displayName: 'TV from store' },
    });

    expect(result?.displayName).toBe('TV from store');
  });
});

describe('access grants re-derived from the container labels', () => {
  test.each([
    ['dd.action.include grant', { actionTriggerInclude: 'docker.local' }, 'actionTriggerInclude'],
    ['dd.action.auto grant', { actionTriggerAuto: 'docker.local' }, 'actionTriggerAuto'],
    ['trigger include mirror', { triggerInclude: 'docker.local' }, 'triggerInclude'],
  ])('drops a stale stored %s on its own', async (_label, stale, field) => {
    const { result, update } = await refresh({
      stored: createStored(stale),
      summary: { Labels: {} },
    });

    expect((result as any)?.[field]).toBeUndefined();
    expect(update).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ [field]: undefined, labels: {} }),
      undefined,
      { labelOwned: 'declared' },
    );
  });

  test('replaces the stored labels when only one grant label differs', async () => {
    const { result, update } = await refresh({
      stored: createStored({ labels: { 'dd.action.include': 'docker.local' } }),
      summary: { Labels: {} },
    });

    expect(result?.labels).toEqual({});
    expect(update).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ labels: {} }),
      undefined,
      { labelOwned: 'declared' },
    );
  });
});

describe('image fields refreshed for a stored container', () => {
  test('keeps a stored digest value when the fresh repo digest is already anchored', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          id: 'image-same',
          digest: { repo: 'sha256:same', value: 'sha256:kept', watch: false },
        },
      }),
      image: { Id: 'image-same', RepoDigests: ['ghcr.io/acme/service@sha256:same'] },
    });

    expect(result?.image.digest.value).toBe('sha256:kept');
    expect(result?.image.digest.repo).toBe('sha256:same');
  });

  test('fills a missing digest value from the fresh repo digest', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          id: 'image-same',
          digest: { repo: 'sha256:same', watch: false },
        },
      }),
      image: { Id: 'image-same', RepoDigests: ['ghcr.io/acme/service@sha256:same'] },
    });

    expect(result?.image.digest.value).toBe('sha256:same');
  });

  test('leaves the created date alone when the image and digest are unchanged and absent', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          id: 'image-same',
          digest: { watch: false },
        },
      }),
      image: { Id: 'image-same', Created: '2026-03-03T00:00:00.000Z' },
    });

    expect(result?.image.created).toBe('2025-01-01T00:00:00.000Z');
    expect(result?.image.id).toBe('image-same');
  });

  test('updates the created date when the image id changes', async () => {
    const { result } = await refresh({
      stored: createStored(),
      image: {
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:new'],
        Created: '2026-03-03T00:00:00.000Z',
      },
    });

    expect(result?.image).toMatchObject({
      id: 'image-new',
      created: '2026-03-03T00:00:00.000Z',
      digest: expect.objectContaining({ repo: 'sha256:new', value: 'sha256:new' }),
    });
  });

  test.each([
    ['with a repo digest', ['ghcr.io/acme/service@sha256:pulled'], false],
    ['without a repo digest', undefined, true],
  ])('marks an image %s as local or pulled', async (_label, RepoDigests, isLocalImage) => {
    const { result } = await refresh({
      stored: createStored(),
      image: { Id: 'image-old', RepoDigests },
    });

    expect(result?.image.isLocalImage).toBe(isLocalImage);
  });

  test('backfills the source repo for a stored image with no registry from the container labels', async () => {
    const { result } = await refresh({
      stored: createStored({
        labels: {},
        image: { ...createStored().image, registry: undefined },
      }),
      summary: { Labels: { [SOURCE_REPO_LABEL]: SOURCE_REPO_URL } },
      image: { Id: 'image-old', RepoDigests: ['ghcr.io/acme/service@sha256:old'] },
    });

    expect(result?.sourceRepo).toBeTruthy();
  });

  test('refreshes the repo digest list for a stored image whose registry has no url', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, registry: { name: 'ghcr' } },
      }),
      image: { Id: 'image-old', RepoDigests: ['ghcr.io/acme/service@sha256:old'] },
    });

    expect(result?.image.digest.repoDigests).toEqual(['sha256:old']);
  });

  test.each([
    ['a bare domain', 'ghcr.io', ['sha256:g1']],
    ['an https URL', 'https://ghcr.io/v2', ['sha256:g1']],
    ['an http URL', 'http://ghcr.io:5000', ['sha256:g1']],
    ['an empty url', '', ['sha256:o1', 'sha256:g1']],
    ['a blank url', '   ', ['sha256:o1', 'sha256:g1']],
    ['an unparseable URL', 'https://', ['sha256:o1', 'sha256:g1']],
  ])('matches repo digests using the registry domain from %s', async (_label, url, expected) => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, registry: { name: 'ghcr', url } },
      }),
      image: {
        Id: 'image-old',
        RepoDigests: ['other.io/acme/service@sha256:o1', 'ghcr.io/acme/service@sha256:g1'],
      },
    });

    expect(result?.image.digest.repoDigests).toEqual(expected);
  });

  test('drops the registry domain when the stored url has a scheme but no host', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, registry: { name: 'odd', url: 'https://' } },
      }),
      image: {
        Id: 'image-old',
        RepoDigests: ['other.io/acme/service@sha256:o1', 'https:///acme/service@sha256:b1'],
      },
    });

    expect(result?.image.digest.repoDigests).toEqual(['sha256:o1', 'sha256:b1']);
  });

  test('keeps a precision the stored tag already carries', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          tag: { value: '1.2.3', semver: true, tagPrecision: 'floating' },
        },
      }),
    });

    expect(result?.image.tag.tagPrecision).toBe('floating');
  });

  test('derives the precision for a stored tag that has none yet', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, tag: { value: '1.2.3', semver: true } },
      }),
    });

    expect(result?.image.tag.tagPrecision).toBe('specific');
  });

  test('does not stamp label-owned fields onto a record that is not label-owned', async () => {
    const { result } = await refresh({ stored: createStored() });

    expect(result).not.toHaveProperty('displayIcon');
  });

  test('only treats a leading scheme as a URL when deriving the registry domain', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          registry: { name: 'proxy', url: 'proxy.example/https://mirror' },
        },
      }),
      image: {
        Id: 'image-old',
        RepoDigests: [
          'other.io/acme/service@sha256:o1',
          'proxy.example/https://mirror/acme/service@sha256:p1',
        ],
      },
    });

    expect(result?.image.digest.repoDigests).toEqual(['sha256:p1']);
  });

  test('keeps the hostname when the stored registry url uses plain http with a port', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: {
          ...createStored().image,
          registry: { name: 'local', url: 'http://registry.local:5000/v2' },
        },
      }),
      image: {
        Id: 'image-old',
        RepoDigests: ['other.io/acme/service@sha256:o1', 'registry.local/acme/service@sha256:r1'],
      },
    });

    expect(result?.image.digest.repoDigests).toEqual(['sha256:r1']);
  });

  test('backfills the source repo when the image inspect has no Config', async () => {
    const { result } = await refresh({
      stored: createStored({ labels: {} }),
      summary: { Labels: { [SOURCE_REPO_LABEL]: SOURCE_REPO_URL } },
      image: { Id: 'image-old', RepoDigests: ['ghcr.io/acme/service@sha256:old'] },
    });

    expect(result?.sourceRepo).toBeTruthy();
  });

  test('uses the container labels for the source repo backfill', async () => {
    const { result } = await refresh({
      stored: createStored(),
      summary: { Labels: { [SOURCE_REPO_LABEL]: SOURCE_REPO_URL } },
      image: {
        Id: 'image-old',
        RepoDigests: ['ghcr.io/acme/service@sha256:old'],
        Config: { Labels: {} },
      },
    });

    expect(result?.sourceRepo).toBeTruthy();
  });

  test('leaves the source repo unset when nothing identifies it, even when image details are required', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, registry: { name: 'hub', url: 'docker.io' } },
      }),
      requireImageDetails: true,
      image: { Id: 'image-old', RepoDigests: ['ghcr.io/acme/service@sha256:old'] },
      summary: { Image: 'docker.io/acme/service:latest' },
    });

    expect(result?.sourceRepo).toBeUndefined();
  });

  test('refreshes a stored image that has neither a registry nor a tag without failing', async () => {
    const { result } = await refresh({
      stored: createStored({
        image: { ...createStored().image, registry: undefined, tag: undefined },
      }),
      requireImageDetails: true,
      image: { Id: 'image-old', RepoDigests: ['ghcr.io/acme/service@sha256:old'] },
    });

    expect(result?.image.digest.repoDigests).toEqual(['sha256:old']);
  });

  test('swallows an image inspect failure unless image details are required', async () => {
    const stored = createStored();

    const tolerated = await refresh({ stored, imageRejects: true });
    expect(tolerated.result).toBe(stored);

    await expect(
      refresh({ stored, imageRejects: true, requireImageDetails: true }),
    ).rejects.toThrow('image gone');
  });
});

describe('discovery of rollback and digest-pinned containers', () => {
  async function discover(options: {
    image: Record<string, any>;
    summary?: Record<string, any>;
    containerInspect?: Record<string, any>;
  }) {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([]);
    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectImage.mockResolvedValue(options.image);
    inspectContainer.mockResolvedValue(options.containerInspect ?? {});
    const resolveImageName = vi.fn(parseImageName);
    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createSummary(options.summary) as any,
      {},
      createHelpers({ resolveImageName }) as any,
    );
    return { result, resolveImageName, watcher };
  }

  const previousRef = 'ghcr.io/acme/service:1.2.3';
  const rollbackLabels = { 'dd.runtime.rollback.image': `${IMAGE_ID} ${previousRef}` };

  test('restores the original tag when the inspected image has no RepoDigests property', async () => {
    const { resolveImageName } = await discover({
      image: { Id: IMAGE_ID, Config: { Labels: {} } },
      summary: { Image: IMAGE_ID, ImageID: IMAGE_ID, Labels: rollbackLabels },
      containerInspect: { Config: { Image: IMAGE_ID } },
    });

    expect(resolveImageName.mock.calls[0]?.[0]).toBe(previousRef);
  });

  test('restores the original tag when the inspected image config has no Labels', async () => {
    const { resolveImageName } = await discover({
      image: { Id: IMAGE_ID, RepoDigests: [], Config: {} },
      summary: { Image: IMAGE_ID, ImageID: IMAGE_ID, Labels: rollbackLabels },
      containerInspect: { Config: { Image: IMAGE_ID } },
    });

    expect(resolveImageName.mock.calls[0]?.[0]).toBe(previousRef);
  });

  test('ignores the rollback label when the container image is not the saved image id', async () => {
    const { resolveImageName } = await discover({
      image: { Id: IMAGE_ID, RepoDigests: [], Config: { Labels: {} } },
      summary: { Image: 'ghcr.io/acme/service:2.0.0', ImageID: IMAGE_ID, Labels: rollbackLabels },
    });

    expect(resolveImageName.mock.calls[0]?.[0]).toBe('ghcr.io/acme/service:2.0.0');
  });

  test('falls back to the summary image when a digest-pinned container has no inspect Config', async () => {
    const { resolveImageName } = await discover({
      image: { Id: 'image-new', RepoDigests: [] },
      summary: { Image: IMAGE_ID },
      containerInspect: { State: { Status: 'running' } },
    });

    expect(resolveImageName.mock.calls[0]?.[0]).toBe(IMAGE_ID);
  });

  test('trims the OCI version label into the software version', async () => {
    const { result } = await discover({
      image: {
        Id: 'image-new',
        RepoDigests: [],
        Config: { Labels: { 'org.opencontainers.image.version': '  4.5.6  ' } },
      },
    });

    expect(result?.image.softwareVersion).toBe('4.5.6');
  });

  test('warns that a floating version tag is not tracked when digest watching is off', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([]);
    const { watcher } = createWatcher();
    const helpers = createHelpers({
      resolveTagName: vi.fn().mockReturnValue('1.4'),
      mergeConfigWithImgset: vi.fn(() => ({ watchDigest: 'false' })),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createSummary() as any,
      {},
      helpers as any,
    );

    expect(watcher.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('looks like a floating version alias'),
    );
    expect(watcher.log.warn).toHaveBeenCalledWith(expect.stringContaining('"service"'));
    expect(watcher.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('is not a semver'));
  });
});

describe('removal of stale same-name entries', () => {
  async function discoverNew(
    stored: Array<Record<string, any>>,
    watcherOverrides: Record<string, any> = {},
    registryWatchers?: Record<string, any>,
  ) {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue(stored as any);
    const deleteContainer = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});
    if (registryWatchers) {
      vi.spyOn(registry, 'getState').mockReturnValue({ watcher: registryWatchers } as any);
    }
    const { watcher } = createWatcher(watcherOverrides);
    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createSummary({ Id: 'new-container-id' }) as any,
      {},
      createHelpers() as any,
    );
    return deleteContainer;
  }

  test('never deletes the container that was just discovered', async () => {
    const deleteContainer = await discoverNew([
      { id: 'new-container-id', watcher: 'docker-test', name: 'service' },
    ]);

    expect(deleteContainer).not.toHaveBeenCalled();
  });

  test('only deletes stale entries that belong to the same agent', async () => {
    const stored = [
      { id: 'other-agent', watcher: 'docker-test', name: 'service', agent: 'remote-a' },
      { id: 'same-agent', watcher: 'docker-test', name: 'service', agent: 'remote-b' },
    ];

    const deleteContainer = await discoverNew(stored, { agent: 'remote-b' });

    expect(deleteContainer).toHaveBeenCalledTimes(1);
    expect(deleteContainer).toHaveBeenCalledWith('same-agent', expect.anything());
  });

  test('does not delete stale entries of a local watcher when the current watcher is an agent', async () => {
    const deleteContainer = await discoverNew(
      [{ id: 'local', watcher: 'docker-test', name: 'service' }],
      { agent: 'remote-b' },
    );

    expect(deleteContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['no watcher name', undefined],
    ['an empty watcher name', ''],
  ])('does not look up a registry watcher for an entry with %s', async (_label, staleWatcher) => {
    const deleteContainer = await discoverNew(
      [{ id: 'unnamed', watcher: staleWatcher, name: 'service' }],
      { configuration: { watchevents: false, ...SAME_SOURCE } },
      { '': { type: 'docker', name: '', configuration: SAME_SOURCE } },
    );

    expect(deleteContainer).not.toHaveBeenCalled();
  });

  test('does not delete an entry from a docker watcher that points at a different source', async () => {
    const deleteContainer = await discoverNew(
      [{ id: 'elsewhere', watcher: 'docker-other', name: 'service' }],
      { configuration: { watchevents: false, ...SAME_SOURCE } },
      {
        'docker.docker-other': {
          type: 'docker',
          name: 'docker-other',
          configuration: { ...SAME_SOURCE, host: 'another-host.internal' },
        },
      },
    );

    expect(deleteContainer).not.toHaveBeenCalled();
  });
});
