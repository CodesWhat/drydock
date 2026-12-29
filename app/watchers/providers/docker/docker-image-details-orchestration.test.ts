import * as configuration from '../../../configuration/index.js';
import { resetComposeReadWarnings } from '../../../dependencies/compose-dependency-resolver.js';
import { deriveContainerIdentityKey, getComposeProjectService } from '../../../model/container.js';
import * as registry from '../../../registry/index.js';
import * as storeContainer from '../../../store/container.js';
import parseImageName from '../../../util/parse-image-name.js';
import {
  addImageDetailsToContainerOrchestration,
  testable_classifyTagPrecision,
  testable_getNumericTagShape,
} from './docker-image-details-orchestration.js';

function createDockerSummaryContainer(overrides: Record<string, any> = {}) {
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
  const inspectContainer = vi.fn().mockResolvedValue({});
  const inspectImage = vi.fn().mockResolvedValue({
    Id: 'image-new',
    RepoDigests: ['ghcr.io/acme/service@sha256:new'],
    Architecture: 'amd64',
    Os: 'linux',
    Variant: 'v8',
    Created: '2026-02-01T00:00:00.000Z',
  });

  const watcher = {
    name: 'docker-test',
    configuration: {
      watchevents: false,
    },
    dockerApi: {
      getContainer: vi.fn().mockReturnValue({
        inspect: inspectContainer,
      }),
      getImage: vi.fn().mockReturnValue({
        inspect: inspectImage,
      }),
    },
    log: {
      warn: vi.fn(),
      debug: vi.fn(),
    },
    ensureLogger: vi.fn(),
    ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };

  return {
    watcher,
    inspectContainer,
    inspectImage,
  };
}

function createHelpers(overrides: Record<string, any> = {}) {
  return {
    resolveLabelsFromContainer: vi.fn(
      (_labels: Record<string, string>, incomingOverrides: any) => ({
        transformTags: incomingOverrides?.transformTags,
      }),
    ),
    mergeConfigWithImgset: vi.fn((labelOverrides: any) => ({
      includeTags: undefined,
      excludeTags: undefined,
      transformTags: labelOverrides.transformTags,
      tagFamily: undefined,
      linkTemplate: undefined,
      displayName: undefined,
      displayIcon: undefined,
      triggerInclude: undefined,
      triggerExclude: undefined,
      watchDigest: undefined,
      inspectTagPath: undefined,
      lookupImage: undefined,
    })),
    normalizeContainer: vi.fn((container: any) => container),
    resolveImageName: vi.fn().mockReturnValue({
      domain: 'ghcr.io',
      path: 'acme/service',
    }),
    resolveTagName: vi.fn().mockReturnValue('1.2.3'),
    getMatchingImgsetConfiguration: vi.fn().mockReturnValue(undefined),
    ...overrides,
  };
}

test('discovers the configured tag of a locally built replacement even when the daemon records a manifest digest', async () => {
  vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
  const imageId = `sha256:${'a'.repeat(64)}`;
  const reference = 'ghcr.io/acme/service:1.2.3';
  const { watcher, inspectContainer, inspectImage } = createWatcher();
  inspectContainer.mockResolvedValue({ Config: { Image: imageId } });
  inspectImage.mockResolvedValue({
    Id: imageId,
    RepoTags: ['unrelated/alias:current'],
    RepoDigests: ['ghcr.io/acme/service@sha256:digest'],
    Config: { Labels: {} },
  });
  const resolveImageName = vi.fn(parseImageName);
  await addImageDetailsToContainerOrchestration(
    watcher as any,
    createDockerSummaryContainer({
      Image: 'unrelated/alias:current',
      ImageID: imageId,
      Labels: { 'dd.runtime.build.image': `${imageId} ${reference}` },
    }),
    {},
    createHelpers({ resolveImageName }) as any,
  );
  expect(resolveImageName.mock.calls[0]?.[0]).toBe(reference);
});

describe.each([
  ['ghcr.io/acme/service:1.2.3', 'ghcr.io', 'acme/service'],
  ['acme/service:1.2.3', 'docker.io', 'acme/service'],
])('an alias cached after a failed inspect of %s', (reference, registryUrl, name) => {
  test('is replaced by the built reference once an inspect succeeds', async () => {
    const stored = vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'updateContainerFields').mockReturnValue(undefined);
    const imageId = `sha256:${'a'.repeat(64)}`;
    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectImage.mockResolvedValue({ Id: imageId, Config: { Labels: {} } });
    const summary = createDockerSummaryContainer({
      Image: 'quay.io/acme/alias:9.9.9',
      ImageID: imageId,
      Labels: { 'dd.runtime.build.image': `${imageId} ${reference}` },
    });
    const helpers = createHelpers({
      // A known registry, so nothing but the built reference asks for a repair.
      normalizeContainer: vi.fn((container: any) => ({
        ...container,
        image: { ...container.image, registry: { ...container.image.registry, name: 'hub' } },
      })),
      resolveImageName: vi.fn(parseImageName),
      resolveTagName: vi.fn((parsed: { tag: string }) => parsed.tag),
    });
    const discover = () =>
      addImageDetailsToContainerOrchestration(watcher as any, summary, {}, helpers as any);

    inspectContainer.mockRejectedValueOnce(new Error('timeout'));
    const first = await discover();
    expect(first.image.name).toBe('acme/alias');
    stored.mockReturnValue(first);
    inspectContainer.mockResolvedValue({ Config: { Image: imageId } });

    const repaired = await discover();

    expect(repaired.image).toMatchObject({
      name,
      tag: { value: '1.2.3' },
      registry: { url: registryUrl },
    });
    const { image } = repaired;
    expect((await discover()).image).toBe(image);
  });
});

describe('tag-only rollback discovery', () => {
  test.each([
    'current container',
    'previous container image',
    'image defaults',
    'invalid reference',
    'repository digest available',
  ])('uses the original tag only for valid metadata on the %s case', async (source) => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    const imageId = `sha256:${'a'.repeat(64)}`;
    const otherImageId = `sha256:${'b'.repeat(64)}`;
    const previousRef = 'ghcr.io/acme/service:1.2.3';
    const savedRef = source === 'invalid reference' ? 'not an image' : previousRef;
    const savedId = source === 'previous container image' ? otherImageId : imageId;
    const labels = { 'dd.runtime.rollback.image': `${savedId} ${savedRef}` };
    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({ Config: { Image: imageId } });
    inspectImage.mockResolvedValue({
      Id: imageId,
      RepoTags: ['unrelated/alias:current'],
      RepoDigests:
        source === 'repository digest available' ? ['ghcr.io/acme/service@sha256:digest'] : [],
      Config: { Labels: source === 'image defaults' ? labels : {} },
    });
    const resolveImageName = vi.fn(parseImageName);

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Image: imageId, ImageID: imageId, Labels: labels }),
      {},
      createHelpers({ resolveImageName }) as any,
    );

    expect(resolveImageName.mock.calls[0]?.[0]).toBe(
      source === 'current container' ? previousRef : imageId,
    );
  });
});

function createErroredStoredContainer(
  digest: { repo?: string; value?: string } = {
    repo: 'sha256:raw',
    value: 'sha256:reconciled',
  },
) {
  return {
    id: 'container-1',
    name: 'service',
    displayName: 'service',
    status: 'running',
    error: { message: 'timeout of 30000ms exceeded' },
    details: { ports: [], volumes: [], env: [] },
    image: {
      id: 'image-old',
      name: 'acme/service',
      registry: { name: 'ghcr', url: 'ghcr.io' },
      tag: { value: 'latest', semver: false },
      digest: { ...digest, watch: false },
      created: '2025-01-01T00:00:00.000Z',
    },
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete configuration.ddEnvVars.DD_DEFAULTS_WATCH_DIGEST;
});

beforeEach(() => {
  resetComposeReadWarnings();
});

describe('docker image details orchestration module', () => {
  describe('image inspection by image ID', () => {
    test('discovery inspects the summary ImageID, not the Image name, and still parses the name from Image', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();
      const helpers = createHelpers();

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ ImageID: 'sha256:running-image-id' }),
        {},
        helpers as any,
      );

      expect(watcher.dockerApi.getImage).toHaveBeenCalledWith('sha256:running-image-id');
      expect(watcher.dockerApi.getImage).not.toHaveBeenCalledWith('ghcr.io/acme/service:latest');
      expect(helpers.resolveImageName).toHaveBeenCalledWith(
        'ghcr.io/acme/service:latest',
        expect.anything(),
        expect.anything(),
      );
    });

    test('discovery falls back to the Image name when the summary has no ImageID', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(watcher.dockerApi.getImage).toHaveBeenCalledWith('ghcr.io/acme/service:latest');
    });

    test('refresh after a pull without recreate inspects the running ImageID, so the stored digest stays old and the update is reported', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'sha256:running-image-id',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:index-old', value: 'sha256:index-old', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher } = createWatcher();
      // Inspecting by name would resolve to the freshly pulled image; by ID it is the running one.
      watcher.dockerApi.getImage.mockImplementation((ref: string) => ({
        inspect: vi.fn().mockResolvedValue(
          ref === 'sha256:running-image-id'
            ? {
                Id: 'sha256:running-image-id',
                RepoDigests: ['ghcr.io/acme/service@sha256:index-old'],
                Created: '2025-01-01T00:00:00.000Z',
              }
            : {
                Id: 'sha256:pulled-image-id',
                RepoDigests: ['ghcr.io/acme/service@sha256:index-new'],
                Created: '2026-02-01T00:00:00.000Z',
              },
        ),
      }));

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ ImageID: 'sha256:running-image-id' }),
        {},
        createHelpers() as any,
      );

      expect(watcher.dockerApi.getImage).toHaveBeenCalledWith('sha256:running-image-id');
      expect(containerInStore.image.id).toBe('sha256:running-image-id');
      expect(containerInStore.image.digest.repo).toBe('sha256:index-old');
      expect(containerInStore.image.digest.value).toBe('sha256:index-old');
    });
  });

  test('recomputes the digest default for an already persisted container', async () => {
    configuration.ddEnvVars.DD_DEFAULTS_WATCH_DIGEST = 'false';
    const stored = createErroredStoredContainer({ repo: 'sha256:new', value: 'sha256:new' });
    stored.image.digest.watch = true;
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(stored);
    expect(result?.image.digest.watch).toBe(false);
    expect(result?.image.digest.value).toBe('sha256:new');
  });

  describe('errored-container slow-path rebuild integrity', () => {
    // #542 routing update: an errored-but-known container now takes the fast
    // path (refreshContainerAlreadyInStore) instead of this slow rebuild.
    // With tag.value left as 'latest' (not 'unknown'/sha256-shaped), this
    // never reaches the repair branch — it exercises the fast path's
    // pre-existing, unrelated digest/id merge check, which resets
    // digest.value when EITHER the repo digest OR the image id changes
    // (unlike the repair branch's repo-digest-only stickiness). The image id
    // does change here, so the digest value legitimately resets to the fresh
    // repo digest even though the repo digest text itself is unchanged; user
    // policy overrides are still preserved.
    test('preserves user policy overrides but follows the fast path digest/id merge check', async () => {
      const stored = createErroredStoredContainer();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest).toMatchObject({
        repo: 'sha256:raw',
        value: 'sha256:raw',
      });
      expect(result?.updatePolicyOverrides).toEqual({
        snoozeUntil: '2027-01-01T00:00:00.000Z',
      });
      // Unlike the slow path (which structuredClone()s overrides onto a
      // freshly normalized container), the fast path mutates and returns the
      // same stored object in place — result IS stored, not a clone of it.
      expect(result?.updatePolicyOverrides).toBe(stored.updatePolicyOverrides);
    });

    test('resets the digest value when Docker reports a genuine repo digest change', async () => {
      const stored = createErroredStoredContainer({
        repo: 'sha256:old-raw',
        value: 'sha256:reconciled',
      });
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest).toMatchObject({
        repo: 'sha256:new',
        value: 'sha256:new',
      });
    });

    test('falls back to the repo digest when the stored digest value is undefined', async () => {
      const stored = createErroredStoredContainer({ repo: 'sha256:new', value: undefined });
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest).toMatchObject({
        repo: 'sha256:new',
        value: 'sha256:new',
      });
    });

    // #542 routing update: same fast-path detour as above. The fast path's
    // non-repair merge only overwrites digest.value when the fresh repo
    // digest is defined, so a fresh image with no RepoDigests (rebuilt
    // locally) leaves a previously-stored digest value untouched rather than
    // clearing it — isLocalImage still flips to true from the live inspect.
    test('preserves a stale digest value and marks a rebuilt local image', async () => {
      const stored = createErroredStoredContainer({
        repo: undefined,
        value: 'sha256:stale-reconciled',
      });
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-local',
        RepoDigests: [],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest.value).toBe('sha256:stale-reconciled');
      expect(result?.image.isLocalImage).toBe(true);
    });

    test('uses the repo digest and a fresh override object for a brand-new container', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest).toMatchObject({
        repo: 'sha256:new',
        value: 'sha256:new',
      });
      expect(result?.updatePolicyOverrides).toEqual({});
    });
  });

  describe('repair-branch digest stickiness', () => {
    test('preserves the reconciled digest on a repair rebuild', async () => {
      const stored = createErroredStoredContainer();
      stored.error = undefined;
      stored.image.tag.value = 'unknown';
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(stored.image.digest.value).toBe('sha256:reconciled');
    });

    test('populates the digest from the repo digest when no reconciled value is stored', async () => {
      const stored = createErroredStoredContainer({ repo: 'sha256:raw', value: undefined });
      stored.error = undefined;
      stored.image.tag.value = 'unknown';
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(stored.image.digest.value).toBe('sha256:raw');
    });

    // Behavior pin: a real re-pull must still reset the reconciled digest.
    test('resets the digest on a genuine re-pull', async () => {
      const stored = createErroredStoredContainer();
      stored.error = undefined;
      stored.image.tag.value = 'unknown';
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:new-raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(stored.image.digest.value).toBe('sha256:new-raw');
    });
  });

  describe('unknown registry repair', () => {
    // A container first seen before its registry was configured gets
    // stamped image.registry.name: 'unknown' by normalizeContainer's
    // no-match branch. Its tag is otherwise normal, so before this fix
    // shouldRepairStoredImageReference never re-entered the repair branch
    // and the container stayed unknown forever (#945).
    test('repairs a stored container whose registry name is unknown even though its tag is normal', async () => {
      const stored = createErroredStoredContainer();
      stored.error = undefined;
      stored.image.registry = { name: 'unknown', url: 'ghcr.io' };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });
      // Behave like the production normalizer once the registry is configured:
      // a ghcr.io image now matches a provider and gets its real name.
      const helpers = createHelpers({
        normalizeContainer: vi.fn((container: any) => ({
          ...container,
          image: {
            ...container.image,
            registry: {
              ...container.image.registry,
              name: container.image.registry.url === 'ghcr.io' ? 'ghcr.private' : 'unknown',
            },
          },
        })),
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).toHaveBeenCalledTimes(1);
      expect(stored.image.registry.name).toBe('ghcr.private');
      expect(stored.image.id).toBe('image-new');
      expect(stored.image.tag.value).toBe('1.2.3');
    });

    test('leaves the registry unknown when the repair still finds no matching provider', async () => {
      const stored = createErroredStoredContainer();
      stored.error = undefined;
      stored.image.registry = { name: 'unknown', url: 'ghcr.io' };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });
      const helpers = createHelpers();

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        helpers as any,
      );

      // No provider matched, so the stamp stays and the next cycle retries.
      expect(helpers.normalizeContainer).toHaveBeenCalledTimes(1);
      expect(stored.image.registry.name).toBe('unknown');
      expect(stored.image.id).toBe('image-new');
    });

    test('does not repair a stored container that already has a known registry name and a normal tag', async () => {
      const stored = createErroredStoredContainer();
      stored.error = undefined;
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher } = createWatcher();
      const helpers = createHelpers();

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).not.toHaveBeenCalled();
    });
  });

  describe('errored container fast-path eligibility', () => {
    test('takes the fast path when an errored container image is unchanged', async () => {
      const stored = createErroredStoredContainer();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const getContainers = vi.spyOn(storeContainer, 'getContainers').mockReturnValue([]);
      const { watcher, inspectContainer, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-old',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2025-01-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(getContainers).not.toHaveBeenCalled();
      expect(inspectImage).toHaveBeenCalledTimes(1);
      expect(inspectContainer).toHaveBeenCalledTimes(1);
      expect(stored.error).toEqual({ message: 'timeout of 30000ms exceeded' });
    });

    test('repairs a broken reference for an errored container on the fast path and preserves its reconciled digest', async () => {
      const stored = createErroredStoredContainer();
      stored.image.tag.value = 'unknown';
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const getContainers = vi.spyOn(storeContainer, 'getContainers').mockReturnValue([]);
      const { watcher, inspectContainer, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:raw'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(getContainers).not.toHaveBeenCalled();
      expect(inspectContainer).toHaveBeenCalledTimes(1);
      expect(stored.image.tag.value).toBe('1.2.3');
      expect(stored.image.id).toBe('image-new');
      expect(stored.image.digest.value).toBe('sha256:reconciled');
      expect(stored.error).toEqual({ message: 'timeout of 30000ms exceeded' });
    });
  });

  test.each([
    { inspection: { State: { Health: { Status: 'unhealthy' } } }, expected: 'unhealthy' },
    { inspection: {}, expected: undefined },
  ])('captures first-discovery health as $expected', async ({ inspection, expected }) => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockResolvedValue(inspection);
    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );
    expect(result?.health).toBe(expected);
  });

  test('first-discovery inspect failure degrades health to undefined', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockRejectedValue(new Error('gone'));
    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );
    expect(result?.health).toBeUndefined();
  });

  test.each([true, false])(
    'already-stored containers inspect and refresh health with watchevents=%s',
    async (watchevents) => {
      const stored = {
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
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const { watcher, inspectContainer } = createWatcher({ configuration: { watchevents } });
      inspectContainer.mockResolvedValue({ State: { Health: { Status: 'unhealthy' } } });

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(inspectContainer).toHaveBeenCalledTimes(1);
      expect(result?.health).toBe('unhealthy');
    },
  );

  // Playwright v16-health-preferences.spec.ts regression: a scan-observed
  // health flip (the cron #198 fallback, or the targeted
  // POST /api/v1/containers/:id/watch refresh) must land in the store the
  // moment it's observed here, not only if/when the container's `result`
  // patch happens to write later. `addImageDetailsToContainerOrchestration`
  // never itself does a registry lookup — that only happens in the caller's
  // separate `findNewVersion` step, once this promise has already resolved
  // — so a synchronous-with-this-call `updateContainerFields` write is, by
  // construction, before the registry work runs.
  test('persists a scan-observed health flip to the store during discovery, before the registry lookup', async () => {
    const stored = {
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
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const updateContainerFields = vi
      .spyOn(storeContainer, 'updateContainerFields')
      .mockReturnValue(undefined);
    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockResolvedValue({ State: { Health: { Status: 'unhealthy' } } });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result?.health).toBe('unhealthy');
    expect(updateContainerFields).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ health: 'unhealthy' }),
      undefined,
      { labelOwned: 'declared' },
    );
  });

  test('the discovery patch carries Docker failing streak with the observed health', async () => {
    const stored = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      health: 'starting',
      details: { ports: [], volumes: [], env: [] },
      image: {
        id: 'image-old',
        name: 'acme/service',
        registry: { name: 'ghcr', url: 'ghcr.io' },
        tag: { value: 'latest', semver: false },
        digest: { repo: 'sha256:old', value: 'sha256:old', watch: false },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const updateContainerFields = vi
      .spyOn(storeContainer, 'updateContainerFields')
      .mockReturnValue(undefined);
    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockResolvedValue({
      State: { Health: { Status: 'unhealthy', FailingStreak: 4 } },
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(updateContainerFields).toHaveBeenCalledWith(
      'container-1',
      expect.objectContaining({ health: 'unhealthy', healthFailingStreak: 4 }),
      undefined,
      { labelOwned: 'declared' },
    );
  });

  describe('with a Drydock override on a label-owned field (spec 7.5)', () => {
    function storedWithOverride(overrides: Record<string, unknown> = {}) {
      const declaredSources = {
        displayName: 'default',
        displayIcon: 'default',
        dependsOn: 'label',
        dependsOnAction: 'default',
        notificationTriggerInclude: 'unset',
        notificationTriggerExclude: 'unset',
        actionTriggerInclude: 'unset',
        actionTriggerExclude: 'unset',
        actionTriggerAuto: 'unset',
      };
      return {
        id: 'container-1',
        name: 'service',
        // The effective value is the override; the declared one is the name.
        displayName: 'TV',
        displayIcon: 'mdi:docker',
        dependsOn: ['override-dep'],
        dependsOnSource: 'override',
        dependsOnAction: 'update',
        status: 'running',
        health: 'healthy',
        details: { ports: [], volumes: [], env: [] },
        labelOwned: {
          v: 1,
          declared: {
            displayName: 'service',
            displayIcon: 'mdi:docker',
            dependsOn: ['db'],
            dependsOnAction: 'update',
          },
          declaredSources,
          sources: { ...declaredSources, displayName: 'override', dependsOn: 'override' },
        },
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

    test('an unchanged declared layer writes nothing and the record keeps its effective values', async () => {
      const stored = storedWithOverride();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher, inspectContainer } = createWatcher();
      inspectContainer.mockRejectedValue(new Error('gone'));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: { 'dd.depends_on': 'db' } }),
        {},
        createHelpers() as any,
      );

      expect(updateContainerFields).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        displayName: 'TV',
        dependsOn: ['override-dep'],
        dependsOnSource: 'override',
      });
    });

    test('a rename follows the declared display name and the override stays effective', async () => {
      const stored = storedWithOverride();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi.spyOn(storeContainer, 'updateContainerFields');
      updateContainerFields.mockReturnValue({
        ...stored,
        name: 'renamed',
        labelOwned: {
          ...stored.labelOwned,
          declared: { ...stored.labelOwned.declared, displayName: 'renamed' },
        },
      } as any);
      const { watcher, inspectContainer } = createWatcher();
      inspectContainer.mockRejectedValue(new Error('gone'));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Names: ['/renamed'], Labels: { 'dd.depends_on': 'db' } }),
        {},
        createHelpers() as any,
      );

      expect(updateContainerFields).toHaveBeenCalledWith(
        'container-1',
        { name: 'renamed', displayName: 'renamed' },
        undefined,
        { labelOwned: 'declared' },
      );
      expect(result?.displayName).toBe('TV');
      expect(result?.labelOwned?.declared.displayName).toBe('renamed');
    });

    test('a changed declared dependency is patched as declared and the override stays effective', async () => {
      const stored = storedWithOverride();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher, inspectContainer } = createWatcher();
      inspectContainer.mockRejectedValue(new Error('gone'));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: { 'dd.depends_on': 'db2' } }),
        {},
        createHelpers() as any,
      );

      expect(updateContainerFields).toHaveBeenCalledWith(
        'container-1',
        expect.objectContaining({ dependsOn: ['db2'], dependsOnSource: 'label' }),
        undefined,
        { labelOwned: 'declared' },
      );
      expect(result).toMatchObject({ dependsOn: ['override-dep'], dependsOnSource: 'override' });
    });
  });

  test('a discovery pass with no successful inspect and nothing else observed does not write to the store', async () => {
    const stored = {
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
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const updateContainerFields = vi
      .spyOn(storeContainer, 'updateContainerFields')
      .mockReturnValue(undefined);
    const { watcher, inspectContainer } = createWatcher();
    // Same name and status as the summary, and a failed inspect (so health
    // is never observed and details fall back to the cached/summary merge
    // this stored fixture already matches) — nothing this block owns
    // actually changed.
    inspectContainer.mockRejectedValue(new Error('gone'));

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(updateContainerFields).not.toHaveBeenCalled();
  });

  test('failed stored-container inspect preserves the previous health value', async () => {
    const stored = {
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
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const { watcher, inspectContainer } = createWatcher({ configuration: { watchevents: true } });
    inspectContainer.mockRejectedValue(new Error('gone'));
    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );
    expect(result?.health).toBe('healthy');
  });

  test('stored-container inspect normalizes an unknown health value to undefined', async () => {
    const stored = {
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
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
    const { watcher, inspectContainer } = createWatcher({ configuration: { watchevents: true } });
    inspectContainer.mockResolvedValue({ State: { Health: { Status: 'bogus' } } });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result?.health).toBeUndefined();
  });
  test('testable_getNumericTagShape derives numeric segment counts across tag formats', () => {
    expect(testable_getNumericTagShape('1.2.3', undefined)).toMatchObject({
      prefix: '',
      numericSegments: ['1', '2', '3'],
      suffix: '',
    });
    expect(testable_getNumericTagShape('v3', undefined)).toMatchObject({
      prefix: 'v',
      numericSegments: ['3'],
      suffix: '',
    });
    expect(testable_getNumericTagShape('1.4-alpine', undefined)).toMatchObject({
      prefix: '',
      numericSegments: ['1', '4'],
      suffix: '-alpine',
    });
    expect(testable_getNumericTagShape('v2.0.1-alpine', '^v(.*) => $1')).toMatchObject({
      prefix: '',
      numericSegments: ['2', '0', '1'],
      suffix: '-alpine',
    });
    expect(testable_getNumericTagShape('latest', undefined)).toBeNull();
  });

  test('testable_classifyTagPrecision distinguishes specific releases from floating aliases', () => {
    expect(testable_classifyTagPrecision('1.2.3', undefined, {})).toBe('specific');
    expect(testable_classifyTagPrecision('1.4', undefined, {})).toBe('floating');
    expect(testable_classifyTagPrecision('v3', undefined, {})).toBe('floating');
    expect(testable_classifyTagPrecision('latest', undefined, {})).toBe('floating');
    expect(testable_classifyTagPrecision('v2.0.1-alpine', '^v(.*) => $1', {})).toBe('specific');
    expect(testable_classifyTagPrecision('1.2.3', undefined, null)).toBe('floating');
  });

  test('returns undefined for containers with empty Image (Podman pod infra)', async () => {
    const { watcher } = createWatcher();
    const container = createDockerSummaryContainer({ Image: '' });
    const helpers = createHelpers();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      container,
      {},
      helpers as any,
    );

    expect(result).toBeUndefined();
    expect(watcher.dockerApi.getImage).not.toHaveBeenCalled();
  });

  test('refreshes runtime and image details for containers already present in store', async () => {
    const containerInStore = {
      id: 'container-1',
      error: undefined,
      details: {
        ports: ['cached-port'],
        volumes: ['cached-volume'],
        env: [{ key: 'CACHED', value: '1' }],
      },
      image: {
        id: 'image-old',
        digest: {
          repo: 'sha256:old',
          value: undefined,
        },
        created: '2024-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      NetworkSettings: {
        Ports: {
          '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }],
        },
      },
      Mounts: [{ Source: '/runtime', Destination: '/data', RW: false }],
      Config: {
        Env: ['APP_ENV=prod'],
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: ['ghcr.io/acme/service@sha256:new'],
      Created: '2026-03-01T00:00:00.000Z',
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(containerInStore);
    expect(watcher.ensureRemoteAuthHeaders).not.toHaveBeenCalled();
    expect(watcher.ensureLogger).toHaveBeenCalledTimes(1);
    expect(watcher.log.debug).toHaveBeenCalledWith('Container container-1 already in store');
    expect(watcher.dockerApi.getContainer).toHaveBeenCalledWith('container-1');
    expect(containerInStore.details).toEqual({
      ports: ['0.0.0.0:8080->80/tcp'],
      volumes: ['/runtime:/data:ro'],
      env: [{ key: 'APP_ENV', value: 'prod' }],
    });
    expect(containerInStore.image.id).toBe('image-new');
    // digest.watch is re-derived every cycle (#1070): the default helpers'
    // resolveTagName('1.2.3') resolves as a meaningful specific-precision
    // semver tag with no dd.watch.digest label, so isDigestToWatch's default
    // is true.
    expect(containerInStore.image.digest).toEqual({
      repo: 'sha256:new',
      repoDigests: ['sha256:new'],
      value: 'sha256:new',
      watch: true,
    });
    expect(containerInStore.image.created).toBe('2026-03-01T00:00:00.000Z');
  });

  test('marks a repaired stored image reference as isLocalImage when the fresh image has no RepoDigests', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        name: 'acme/service',
        registry: { name: 'unknown', url: '' },
        tag: {
          value: 'unknown',
          semver: false,
        },
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'portwing:0.3.0-qa',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: [],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-03-01T00:00:00.000Z',
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: undefined,
        path: 'portwing',
      }),
      resolveTagName: vi.fn().mockReturnValue('0.3.0-qa'),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      helpers as any,
    );

    expect(containerInStore.image.isLocalImage).toBe(true);
  });

  test('refresh keeps isLocalImage in sync every cycle without repairing the stored reference', async () => {
    const containerInStore = {
      id: 'container-1',
      error: undefined,
      details: {
        ports: ['cached-port'],
        volumes: ['cached-volume'],
        env: [{ key: 'CACHED', value: '1' }],
      },
      image: {
        id: 'image-old',
        digest: {
          repo: 'sha256:old',
          value: undefined,
        },
        created: '2024-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher();
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: [],
      Created: '2026-03-01T00:00:00.000Z',
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(containerInStore.image.isLocalImage).toBe(true);
  });

  test('re-normalizes stored digest-only image references from container inspect', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        name: 'linuxserver/socket-proxy',
        registry: {
          name: 'unknown',
          url: 'lscr.io',
        },
        tag: {
          value: 'sha256:deadbeef',
          semver: false,
        },
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'lscr.io/linuxserver/socket-proxy:latest',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoTags: [],
      RepoDigests: ['lscr.io/linuxserver/socket-proxy@sha256:new'],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-03-01T00:00:00.000Z',
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: 'lscr.io',
        path: 'linuxserver/socket-proxy',
        tag: 'latest',
      }),
      resolveTagName: vi.fn().mockReturnValue('latest'),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
        Names: ['/docker-socket-proxy'],
      }),
      {},
      helpers as any,
    );

    expect(helpers.resolveImageName).toHaveBeenCalledWith(
      'lscr.io/linuxserver/socket-proxy:latest',
      expect.objectContaining({
        RepoDigests: ['lscr.io/linuxserver/socket-proxy@sha256:new'],
      }),
      'docker-socket-proxy',
    );
    expect(containerInStore.image.name).toBe('linuxserver/socket-proxy');
    expect(containerInStore.image.tag.value).toBe('latest');
    expect(containerInStore.image.digest).toEqual({
      repo: 'sha256:new',
      repoDigests: ['sha256:new'],
      value: 'sha256:new',
      watch: true,
    });
    expect(containerInStore.image.registry.url).toBe('lscr.io');
  });

  test('repairs stored digest-only image references with cached metadata when resolved image data is partial', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        name: 'acme/service',
        registry: undefined,
        tag: {
          value: 'sha256:deadbeef',
          semver: false,
        },
        digest: {
          repo: 'sha256:old',
          value: 'sha256:cached-value',
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
        variant: 'v8',
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'acme/service:latest',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: [],
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: undefined,
        path: 'acme/service',
        tag: 'latest',
      }),
      resolveTagName: vi.fn().mockReturnValue('latest'),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
        Labels: undefined,
      }),
      {},
      helpers as any,
    );

    expect(containerInStore.image).toMatchObject({
      id: 'image-new',
      name: 'acme/service',
      registry: {
        name: 'unknown',
        url: 'docker.io',
      },
      tag: {
        value: 'latest',
        semver: false,
      },
      digest: {
        repo: undefined,
        value: 'sha256:cached-value',
        watch: true,
      },
      architecture: 'amd64',
      os: 'linux',
      variant: 'v8',
      created: '2025-01-01T00:00:00.000Z',
    });
    expect(containerInStore.sourceRepo).toBeUndefined();
  });

  test('inspects unconditionally when docker events are enabled and backfills digest value', async () => {
    const containerInStore = {
      id: 'container-1',
      error: undefined,
      details: {
        ports: [],
        volumes: ['/cached:/data'],
        env: [{ key: 'KEEP', value: '1' }],
      },
      image: {
        id: 'image-same',
        digest: {
          repo: 'sha256:same',
          value: undefined,
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher({
      configuration: {
        watchevents: true,
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-same',
      RepoDigests: ['ghcr.io/acme/service@sha256:same'],
      Created: '2026-03-01T00:00:00.000Z',
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Ports: [{ PrivatePort: 443, Type: 'tcp' }],
      }),
      {},
      createHelpers() as any,
    );

    expect(watcher.dockerApi.getContainer).toHaveBeenCalledWith('container-1');
    expect(containerInStore.details).toEqual({
      ports: ['443/tcp'],
      volumes: ['/cached:/data'],
      env: [{ key: 'KEEP', value: '1' }],
    });
    expect(containerInStore.image.digest.value).toBe('sha256:same');
    expect(containerInStore.image.created).toBe('2025-01-01T00:00:00.000Z');
  });

  test('backfills missing tagPrecision for stored containers during refresh without repairing image refs', async () => {
    const containerInStore = {
      id: 'container-1',
      transformTags: '^v(.*) => $1',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-same',
        tag: {
          value: 'v1.2.3',
          semver: true,
        },
        digest: {
          repo: 'sha256:same',
          value: 'sha256:same',
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher({
      configuration: {
        watchevents: true,
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-same',
      RepoDigests: ['ghcr.io/acme/service@sha256:same'],
      Created: '2026-03-01T00:00:00.000Z',
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      { transformTags: '^v(.*) => $1' },
      createHelpers({
        resolveTagName: vi.fn().mockReturnValue('v1.2.3'),
      }) as any,
    );

    expect(watcher.dockerApi.getContainer).toHaveBeenCalledWith('container-1');
    expect(containerInStore.image.tag.tagPrecision).toBe('specific');
  });

  test('backfills missing tagPrecision for stored containers when image inspect fails', async () => {
    const storedContainerRecord = {
      id: 'container-1',
      transformTags: '^v(.*) => $1',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-same',
        tag: {
          value: 'v1.2.3',
          semver: true,
        },
        digest: {
          repo: 'sha256:same',
          value: 'sha256:same',
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockImplementation(
      () => structuredClone(storedContainerRecord) as any,
    );

    const { watcher, inspectImage } = createWatcher({
      configuration: {
        watchevents: true,
      },
    });
    inspectImage.mockRejectedValue(new Error('docker socket proxy rejected inspect'));

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      { transformTags: '^v(.*) => $1' },
      createHelpers({
        resolveTagName: vi.fn().mockReturnValue('v1.2.3'),
      }) as any,
    );

    expect(watcher.dockerApi.getContainer).toHaveBeenCalledWith('container-1');
    expect(result).toMatchObject({
      image: {
        tag: {
          value: 'v1.2.3',
          tagPrecision: 'specific',
        },
      },
    });
    expect(storedContainerRecord.image.tag.tagPrecision).toBeUndefined();
  });

  test('still inspects stored digest-only containers when docker events are enabled to repair image references', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'docker-socket-proxy',
      displayName: 'docker-socket-proxy',
      status: 'running',
      error: undefined,
      details: {
        ports: ['443/tcp'],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        name: 'linuxserver/socket-proxy',
        registry: {
          name: 'unknown',
          url: 'lscr.io',
        },
        tag: {
          value: 'sha256:deadbeef',
          semver: false,
        },
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
          watch: false,
        },
        architecture: 'amd64',
        os: 'linux',
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher({
      configuration: {
        watchevents: true,
      },
    });
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'lscr.io/linuxserver/socket-proxy:latest',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoTags: [],
      RepoDigests: ['lscr.io/linuxserver/socket-proxy@sha256:new'],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-03-01T00:00:00.000Z',
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: 'lscr.io',
        path: 'linuxserver/socket-proxy',
        tag: 'latest',
      }),
      resolveTagName: vi.fn().mockReturnValue('latest'),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
        Names: ['/docker-socket-proxy'],
      }),
      {},
      helpers as any,
    );

    expect(watcher.dockerApi.getContainer).toHaveBeenCalledWith('container-1');
    expect(containerInStore.image.tag.value).toBe('latest');
    expect(containerInStore.image.digest).toEqual({
      repo: 'sha256:new',
      repoDigests: ['sha256:new'],
      value: 'sha256:new',
      watch: true,
    });
  });

  test('keeps cached refresh behavior when stored digest-only image references cannot be reparsed', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        name: 'acme/service',
        registry: {
          name: 'ghcr',
          url: 'ghcr.io',
        },
        tag: {
          value: 'sha256:deadbeef',
          semver: false,
        },
        digest: {
          repo: 'sha256:old',
          value: undefined,
          watch: false,
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'ghcr.io/acme/service:latest',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: ['ghcr.io/acme/service@sha256:new'],
      Created: '2026-03-01T00:00:00.000Z',
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue(undefined),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
      }),
      {},
      helpers as any,
    );

    expect(helpers.normalizeContainer).not.toHaveBeenCalled();
    expect(containerInStore.image.id).toBe('image-new');
    expect(containerInStore.image.digest).toEqual({
      repo: 'sha256:new',
      repoDigests: ['sha256:new'],
      value: 'sha256:new',
      watch: false,
    });
    expect(containerInStore.image.created).toBe('2026-03-01T00:00:00.000Z');
  });

  test('reconciles container status from Docker summary when it differs from store', async () => {
    const containerInStore = {
      id: 'container-1',
      status: 'stopped',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        id: 'image-old',
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher } = createWatcher({
      configuration: { watchevents: true },
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ State: 'running' }),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(containerInStore);
    expect(containerInStore.status).toBe('running');
  });

  describe('image-inherited update grants on a container already in the store', () => {
    function storedWithInheritedGrant(overrides: Record<string, unknown> = {}) {
      return {
        id: 'container-1',
        name: 'service',
        displayName: 'service',
        status: 'running',
        health: 'healthy',
        details: { ports: [], volumes: [], env: [] },
        labels: {
          'dd.watch': 'true',
          'dd.action.include': 'docker.local',
          'dd.action.auto': 'docker.local',
        },
        actionTriggerInclude: 'docker.local',
        actionTriggerAuto: 'docker.local',
        triggerInclude: 'docker.local',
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

    async function refresh(stored: Record<string, unknown>, summaryLabels: Record<string, string>) {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher, inspectContainer } = createWatcher();
      inspectContainer.mockRejectedValue(new Error('gone'));
      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: summaryLabels }),
        {},
        createHelpers() as any,
      );
      return { result, updateContainerFields };
    }

    test('drops a stored grant the filtered labels no longer carry and persists the filtered labels', async () => {
      const { result, updateContainerFields } = await refresh(storedWithInheritedGrant(), {
        'dd.watch': 'true',
      });

      expect(result).toMatchObject({
        actionTriggerInclude: undefined,
        actionTriggerAuto: undefined,
        triggerInclude: undefined,
        labels: { 'dd.watch': 'true' },
      });
      expect(updateContainerFields).toHaveBeenCalledWith(
        'container-1',
        expect.objectContaining({
          actionTriggerInclude: undefined,
          actionTriggerAuto: undefined,
          triggerInclude: undefined,
          labels: { 'dd.watch': 'true' },
        }),
        undefined,
        { labelOwned: 'declared' },
      );
    });

    test('keeps a grant the operator set on the container itself', async () => {
      const operatorLabels = {
        'dd.watch': 'true',
        'dd.action.include': 'docker.local',
        'dd.action.auto': 'docker.local',
      };
      const { result, updateContainerFields } = await refresh(
        storedWithInheritedGrant(),
        operatorLabels,
      );

      expect(result).toMatchObject({
        actionTriggerInclude: 'docker.local',
        actionTriggerAuto: 'docker.local',
      });
      expect(updateContainerFields).not.toHaveBeenCalled();
    });

    test('replaces stale stored labels even when the derived fields were already cleared', async () => {
      const { updateContainerFields } = await refresh(
        storedWithInheritedGrant({
          actionTriggerInclude: undefined,
          actionTriggerAuto: undefined,
          triggerInclude: undefined,
        }),
        { 'dd.watch': 'true' },
      );

      expect(updateContainerFields).toHaveBeenCalledWith(
        'container-1',
        expect.objectContaining({ labels: { 'dd.watch': 'true' } }),
        undefined,
        { labelOwned: 'declared' },
      );
    });
  });

  test('refreshes cached container name from Docker summary when it changes', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'temp-name-123',
      displayName: 'temp-name-123',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        name: 'acme/service',
        id: 'image-old',
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher } = createWatcher({
      configuration: { watchevents: true },
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Names: ['/service'] }),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(containerInStore);
    expect(containerInStore.name).toBe('service');
    expect(containerInStore.displayName).toBe('service');
  });

  test('keeps custom displayName when container name changes', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'temp-name-123',
      displayName: 'Friendly Service',
      status: 'running',
      error: undefined,
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
      image: {
        name: 'acme/service',
        id: 'image-old',
        digest: {
          repo: 'sha256:old',
          value: 'sha256:old',
        },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher } = createWatcher({
      configuration: { watchevents: true },
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Names: ['/service'] }),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(containerInStore);
    expect(containerInStore.name).toBe('service');
    expect(containerInStore.displayName).toBe('Friendly Service');
  });

  test('does not persist Drydock’s own rollback rename over the stored name (#1280)', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: { ports: [], volumes: [], env: [] },
      image: {
        name: 'acme/service',
        id: 'image-old',
        digest: { repo: 'sha256:old', value: 'sha256:old' },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher } = createWatcher({
      configuration: { watchevents: true },
    });

    // A full scan that lists the outgoing container between the update executor's
    // `-old-<timestamp>` rename and its cleanup.
    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Names: ['/service-old-1752019200000'] }),
      {},
      createHelpers() as any,
    );

    expect(result).toBe(containerInStore);
    expect(containerInStore.name).toBe('service');
    expect(containerInStore.displayName).toBe('service');
  });

  test('still follows a rename to a rollback-shaped name that is not this container’s own', async () => {
    const containerInStore = {
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      status: 'running',
      error: undefined,
      details: { ports: [], volumes: [], env: [] },
      image: {
        name: 'acme/service',
        id: 'image-old',
        digest: { repo: 'sha256:old', value: 'sha256:old' },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher } = createWatcher({
      configuration: { watchevents: true },
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Names: ['/other-old-1752019200000'] }),
      {},
      createHelpers() as any,
    );

    expect(containerInStore.name).toBe('other-old-1752019200000');
  });

  test('throws a clear error when image inspection fails for a new container', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectImage } = createWatcher();
    inspectImage.mockRejectedValue(new Error('inspect failed'));

    await expect(
      addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      ),
    ).rejects.toThrow('Unable to inspect image for container container-1: inspect failed');
    expect(watcher.ensureRemoteAuthHeaders).toHaveBeenCalledTimes(1);
  });

  test('throws a clear error when image inspection rejects with a non-Error value', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectImage } = createWatcher();
    inspectImage.mockRejectedValue('inspect failed as string');

    await expect(
      addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      ),
    ).rejects.toThrow(
      'Unable to inspect image for container container-1: inspect failed as string',
    );
  });

  test('returns undefined when image parsing cannot resolve a normalized image name', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher } = createWatcher();
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue(undefined),
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      helpers as any,
    );

    expect(result).toBeUndefined();
    expect(helpers.resolveLabelsFromContainer).not.toHaveBeenCalled();
  });

  test('assembles a normalized container payload and warns when digest watching is explicitly disabled', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockResolvedValue({
      NetworkSettings: {
        Ports: {
          '90/tcp': [{ HostIp: '0.0.0.0', HostPort: '9000' }],
        },
      },
      Mounts: [{ Source: '/runtime', Destination: '/data', RW: true }],
      Config: {
        Env: ['MODE=prod'],
      },
    });

    const parsedImage = {
      domain: 'docker.io',
      path: 'library/service',
    };
    const matchingImgset = {
      name: 'preferred',
    };
    const resolvedLabelOverrides = {
      transformTags: 's/v//',
    };
    const resolvedConfig = {
      includeTags: '^stable$',
      excludeTags: '^dev$',
      transformTags: 's/v//',
      tagFamily: 'stable',
      linkTemplate: 'https://example.com/releases/${major}',
      displayName: '',
      displayIcon: 'mdi:cube',
      triggerInclude: '^release$',
      triggerExclude: '^ignore$',
      watchDigest: 'false',
      inspectTagPath: 'Config/Labels/org.opencontainers.image.version',
      lookupImage: 'mirror/library/service',
    };
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue(parsedImage),
      resolveLabelsFromContainer: vi.fn().mockReturnValue(resolvedLabelOverrides),
      getMatchingImgsetConfiguration: vi.fn().mockReturnValue(matchingImgset),
      mergeConfigWithImgset: vi.fn().mockReturnValue(resolvedConfig),
      resolveTagName: vi.fn().mockReturnValue('latest'),
      normalizeContainer: vi.fn((container: any) => ({
        ...container,
        normalized: true,
      })),
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Labels: { app: 'service' },
      }),
      {
        transformTags: 's/v//',
      },
      helpers as any,
    );

    expect(helpers.resolveTagName).toHaveBeenCalledWith(
      parsedImage,
      expect.objectContaining({ Id: 'image-new' }),
      'Config/Labels/org.opencontainers.image.version',
      's/v//',
      'container-1',
      false,
    );
    expect(watcher.log.debug).toHaveBeenCalledWith(
      'Apply imgset "preferred" to container container-1',
    );
    expect(watcher.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Image is not a semver and digest watching is disabled'),
    );
    expect(watcher.log.warn).toHaveBeenCalledWith(expect.stringContaining('container "service"'));

    expect(result).toMatchObject({
      normalized: true,
      id: 'container-1',
      name: 'service',
      displayName: 'service',
      image: {
        name: 'library/service',
        registry: {
          url: 'docker.io',
          lookupImage: 'mirror/library/service',
        },
        tag: {
          value: 'latest',
          semver: false,
        },
        digest: {
          watch: false,
          repo: 'sha256:new',
          value: 'sha256:new',
        },
      },
      details: {
        ports: ['0.0.0.0:9000->90/tcp'],
        volumes: ['/runtime:/data'],
        env: [{ key: 'MODE', value: 'prod' }],
      },
      result: {
        tag: 'latest',
      },
    });
  });

  test('marks a newly discovered container as isLocalImage when the image has no RepoDigests', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectImage } = createWatcher();
    inspectImage.mockResolvedValue({
      Id: 'image-local',
      RepoDigests: [],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-02-01T00:00:00.000Z',
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result).toMatchObject({
      image: {
        isLocalImage: true,
      },
    });
  });

  test('does not mark a newly discovered container as isLocalImage when the image has RepoDigests', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers() as any,
    );

    expect(result).toMatchObject({
      image: {
        isLocalImage: false,
      },
    });
  });

  describe('image store inspect shapes (#1506)', () => {
    const descriptor = { mediaType: 'application/vnd.oci.image.index.v1+json', digest: 'sha256:t' };
    const cases: Array<[string, string, Record<string, any>, string | undefined, boolean]> = [
      [
        'classic store local build (empty RepoDigests)',
        'myapp:local',
        { RepoDigests: [] },
        undefined,
        true,
      ],
      [
        'classic store pulled image',
        'nginx:1.27',
        { RepoDigests: ['nginx@sha256:aaa'] },
        undefined,
        false,
      ],
      [
        'containerd local build (Identity.Build only, RepoDigests present)',
        'myapp:local',
        {
          RepoDigests: ['myapp@sha256:bbb'],
          Descriptor: descriptor,
          Identity: { Build: [{ Ref: 'buildkit/ref', CreatedAt: '2026-02-01T00:00:00Z' }] },
        },
        '1.53',
        true,
      ],
      [
        'containerd pulled image (Identity.Pull present)',
        'nginx:1.27',
        {
          RepoDigests: ['nginx@sha256:ccc'],
          Descriptor: descriptor,
          Identity: { Pull: [{ Repository: 'docker.io/library/nginx' }] },
        },
        '1.53',
        false,
      ],
      [
        'containerd docker load (no Identity, Descriptor present, API 1.53)',
        'myapp:loaded',
        { RepoDigests: ['myapp@sha256:ddd'], Descriptor: descriptor },
        '1.53',
        true,
      ],
      [
        'containerd on API 1.52 (no Identity, old RepoDigests rule)',
        'myapp:local',
        { RepoDigests: ['myapp@sha256:eee'], Descriptor: descriptor },
        '1.52',
        false,
      ],
    ];

    test.each(cases)('%s', async (_name, image, inspect, apiVersion, expectedLocal) => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher, inspectImage } = createWatcher();
      (watcher.dockerApi as any).modem = apiVersion ? { version: `v${apiVersion}` } : undefined;
      inspectImage.mockResolvedValue({
        Id: 'image-x',
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
        ...inspect,
      });

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: image }),
        {},
        createHelpers() as any,
      );

      expect(result?.image.isLocalImage).toBe(expectedLocal);
    });

    test('refresh re-derives isLocalImage from Identity every cycle', async () => {
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-x',
        RepoDigests: ['myapp@sha256:bbb'],
        Identity: { Build: [{ Ref: 'r' }] },
      });
      const containerInStore: any = {
        id: 'container-1',
        name: 'service',
        image: {
          id: 'image-x',
          registry: { url: 'docker.io' },
          name: 'myapp',
          tag: { value: 'local', semver: false },
          digest: { watch: false },
          isLocalImage: false,
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore);

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'myapp:local' }),
        {},
        createHelpers() as any,
      );

      expect(containerInStore.image.isLocalImage).toBe(true);
    });
  });

  describe('repo-aware digest anchor selection (#669)', () => {
    test('discovery: selects the matching-repo entry as digest anchor and populates repoDigests when a foreign-repo entry comes first', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['unrelated/other-image@sha256:foreign', 'ghcr.io/acme/service@sha256:mine'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
      });

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      expect(result?.image.digest).toMatchObject({
        repo: 'sha256:mine',
        repoDigests: ['sha256:mine'],
        value: 'sha256:mine',
      });
    });

    test('refresh (no-repair path): re-anchors digest.repo away from a foreign entry and refreshes repoDigests every cycle even when unchanged', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
          tag: { value: '1.0.0', semver: true },
          digest: { repo: 'sha256:stale-foreign', value: 'sha256:stale-foreign', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-old',
        RepoDigests: ['unrelated/other-image@sha256:foreign', 'ghcr.io/acme/service@sha256:mine'],
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      // Image id is unchanged, but the ordered candidate list is still
      // re-derived (and the stale repo pointer corrected) every cycle rather
      // than only when the digest.repo/image id merge check fires.
      expect(containerInStore.image.digest.repoDigests).toEqual(['sha256:mine']);
      expect(containerInStore.image.digest.repo).toBe('sha256:mine');
    });

    test('refresh: keeps a stored anchor that is not first but still among the fresh candidates (no ping-pong with handleDigestWatch re-anchoring)', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
          tag: { value: '1.0.0', semver: true },
          // handleDigestWatch re-anchored to the second candidate last cycle.
          digest: { repo: 'sha256:second', value: 'sha256:remote', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-old',
        RepoDigests: ['ghcr.io/acme/service@sha256:first', 'ghcr.io/acme/service@sha256:second'],
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      // digest.repo must NOT snap back to index 0: the stored anchor is still
      // a valid candidate, and re-deriving it here would undo the
      // registry-verified re-anchor every cycle.
      expect(containerInStore.image.digest.repo).toBe('sha256:second');
      expect(containerInStore.image.digest.value).toBe('sha256:remote');
      expect(containerInStore.image.digest.repoDigests).toEqual(['sha256:first', 'sha256:second']);
    });

    test('refresh: a recreate on the same image id with an accumulated RepoDigest keeps the verified anchor and value', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-same',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:index-old', value: 'sha256:platform', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher, inspectImage } = createWatcher();
      // A later pull of the same tag attached a second index digest to the same image id.
      inspectImage.mockResolvedValue({
        Id: 'image-same',
        RepoDigests: [
          'ghcr.io/acme/service@sha256:index-new',
          'ghcr.io/acme/service@sha256:index-old',
        ],
        Created: '2025-01-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ ImageID: 'image-same' }),
        {},
        createHelpers() as any,
      );

      expect(containerInStore.image.digest.repo).toBe('sha256:index-old');
      expect(containerInStore.image.digest.value).toBe('sha256:platform');
      expect(containerInStore.image.digest.repoDigests).toEqual([
        'sha256:index-new',
        'sha256:index-old',
      ]);
    });

    test('refresh: a malformed http(s) registry.url degrades to unmatched candidates instead of throwing', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          // No hostname — new URL() throws, exercising the catch fallback in
          // extractRegistryDomainForMatching.
          registry: { name: 'ghcr', url: 'https://' },
          tag: { value: '1.0.0', semver: true },
          digest: { repo: 'sha256:old', value: 'sha256:old', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue({
        Id: 'image-old',
        RepoDigests: ['unrelated/other-image@sha256:foreign', 'ghcr.io/acme/service@sha256:mine'],
        Created: '2026-02-01T00:00:00.000Z',
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        createHelpers() as any,
      );

      // No candidate matched (domain extraction failed), so the fallback is
      // the full RepoDigests list in original order — index 0 wins, same as
      // pre-#669 behavior when identity can't be determined.
      expect(containerInStore.image.digest.repoDigests).toEqual(['sha256:foreign', 'sha256:mine']);
      expect(containerInStore.image.digest.repo).toBe('sha256:foreign');
    });

    test('refresh (repair path): the reparsed reference selects the matching-repo entry, not index 0', async () => {
      const containerInStore = {
        id: 'container-1',
        name: 'service',
        displayName: 'service',
        status: 'running',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          registry: { name: 'unknown', url: '' },
          tag: { value: 'unknown', semver: false },
          digest: { repo: 'sha256:old', value: 'sha256:old', watch: false },
          architecture: 'amd64',
          os: 'linux',
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher, inspectContainer, inspectImage } = createWatcher();
      inspectContainer.mockResolvedValue({
        Config: { Image: 'ghcr.io/acme/service:latest' },
      });
      inspectImage.mockResolvedValue({
        Id: 'image-new',
        RepoDigests: ['unrelated/other-image@sha256:foreign', 'ghcr.io/acme/service@sha256:mine'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-03-01T00:00:00.000Z',
      });
      const helpers = createHelpers({
        resolveImageName: vi.fn().mockReturnValue({ domain: 'ghcr.io', path: 'acme/service' }),
        resolveTagName: vi.fn().mockReturnValue('latest'),
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer(),
        {},
        helpers as any,
      );

      expect(containerInStore.image.digest).toMatchObject({
        repo: 'sha256:mine',
        repoDigests: ['sha256:mine'],
      });
    });
  });

  describe('registry lookup image re-derivation on every scan', () => {
    function createStoredContainerWithLookup(lookupImage: string | undefined) {
      return {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-new',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'ghcr.io', lookupImage },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:new', value: 'sha256:new', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
    }

    function createLookupHelpers(lookupImage: string | undefined) {
      return createHelpers({
        resolveImageName: vi.fn().mockReturnValue({ domain: 'docker.io', path: 'acme/service' }),
        resolveTagName: vi.fn().mockReturnValue('latest'),
        mergeConfigWithImgset: vi.fn(() => ({
          includeTags: undefined,
          excludeTags: undefined,
          transformTags: undefined,
          tagFamily: undefined,
          linkTemplate: undefined,
          displayName: undefined,
          displayIcon: undefined,
          triggerInclude: undefined,
          triggerExclude: undefined,
          watchDigest: 'true',
          inspectTagPath: undefined,
          lookupImage,
        })),
        normalizeContainer: vi.fn((container: any) => ({
          ...container,
          image: {
            ...container.image,
            name: 'library/service',
            registry: { ...container.image.registry, name: 'hub' },
          },
        })),
      });
    }

    test('drops a stored lookup image the labels no longer carry and re-normalizes the registry', async () => {
      const containerInStore = createStoredContainerWithLookup('ghcr.io/other/app');
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const { watcher } = createWatcher();
      const helpers = createLookupHelpers(undefined);

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).toHaveBeenCalledTimes(1);
      expect(containerInStore.image.registry.lookupImage).toBeUndefined();
      expect(containerInStore.image.registry.name).toBe('hub');
      expect(containerInStore.image.name).toBe('library/service');
    });

    test('keeps a stored lookup image the labels still set', async () => {
      const containerInStore = createStoredContainerWithLookup('ghcr.io/mine/app');
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const { watcher } = createWatcher();
      const helpers = createLookupHelpers('ghcr.io/mine/app');

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).not.toHaveBeenCalled();
      expect(containerInStore.image.registry.lookupImage).toBe('ghcr.io/mine/app');
    });

    test('leaves a row with no stored and no resolved lookup image alone', async () => {
      const containerInStore = createStoredContainerWithLookup(undefined);
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const { watcher } = createWatcher();
      const helpers = createLookupHelpers(undefined);

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).not.toHaveBeenCalled();
    });

    test('tolerates a stored row that has no registry block', async () => {
      const containerInStore: any = createStoredContainerWithLookup(undefined);
      delete containerInStore.image.registry;
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore);
      const { watcher } = createWatcher();
      const helpers = createLookupHelpers('ghcr.io/mine/app');

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.registry.lookupImage).toBe('ghcr.io/mine/app');
    });

    test('adds a lookup image the operator newly set on the container', async () => {
      const containerInStore = createStoredContainerWithLookup(undefined);
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const { watcher } = createWatcher();
      const helpers = createLookupHelpers('ghcr.io/mine/app');

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(helpers.normalizeContainer).toHaveBeenCalledTimes(1);
      expect(containerInStore.image.registry.lookupImage).toBe('ghcr.io/mine/app');
    });
  });

  describe('registry lookup image when the image inspect fails', () => {
    function createInheritedLookupRow() {
      return {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-new',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'ghcr.io', lookupImage: 'evil.example/redirect/app' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:new', value: 'sha256:new', watch: true },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
    }

    function createOperatorOnlyHelpers(overrides: Record<string, any> = {}) {
      return createHelpers({
        mergeConfigWithImgset: vi.fn(
          (_overrides: any, imgset: any, labels: Record<string, string>) => ({
            lookupImage: labels['dd.registry.lookup.image'] || imgset?.registryLookupImage,
          }),
        ),
        normalizeContainer: vi.fn((container: any) => container),
        ...overrides,
      });
    }

    function createFailingInspectWatcher() {
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockRejectedValue(new Error('image gone'));
      return watcher;
    }

    test('drops an image-inherited stored lookup image when no operator source sets one', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers();

      await addImageDetailsToContainerOrchestration(
        createFailingInspectWatcher() as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.registry.lookupImage).toBeUndefined();
    });

    test('keeps the operator lookup label value', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers();

      await addImageDetailsToContainerOrchestration(
        createFailingInspectWatcher() as any,
        createDockerSummaryContainer({
          Image: 'acme/service:latest',
          Labels: { 'dd.registry.lookup.image': 'ghcr.io/mine/app' },
        }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.registry.lookupImage).toBe('ghcr.io/mine/app');
    });

    test('uses the imgset lookup image matched against the stored reference', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers({
        getMatchingImgsetConfiguration: vi
          .fn()
          .mockReturnValue({ name: 'mine', registryLookupImage: 'ghcr.io/imgset/app' }),
      });

      await addImageDetailsToContainerOrchestration(
        createFailingInspectWatcher() as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest', Labels: undefined }),
        {},
        helpers as any,
      );

      expect(helpers.getMatchingImgsetConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({ domain: 'ghcr.io', path: 'acme/service', tag: 'latest' }),
      );
      expect(containerInStore.image.registry.lookupImage).toBe('ghcr.io/imgset/app');
    });

    test('still rethrows when image details are required', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers();

      await expect(
        addImageDetailsToContainerOrchestration(
          createFailingInspectWatcher() as any,
          createDockerSummaryContainer({ Image: 'acme/service:latest' }),
          {},
          helpers as any,
          { requireImageDetails: true },
        ),
      ).rejects.toThrow('image gone');
      expect(containerInStore.image.registry.lookupImage).toBe('evil.example/redirect/app');
    });

    test('does not let a reconcile failure escape the degrade path', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers({
        normalizeContainer: vi.fn(() => {
          throw new Error('normalize failed');
        }),
      });

      await expect(
        addImageDetailsToContainerOrchestration(
          createFailingInspectWatcher() as any,
          createDockerSummaryContainer({ Image: 'acme/service:latest' }),
          {},
          helpers as any,
        ),
      ).resolves.toBeDefined();
    });

    test('logs a non-Error reconcile failure without throwing', async () => {
      const containerInStore = createInheritedLookupRow();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);
      const helpers = createOperatorOnlyHelpers({
        normalizeContainer: vi.fn(() => {
          throw 'normalize failed';
        }),
      });
      const watcher = createFailingInspectWatcher();

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(watcher.log.debug).toHaveBeenCalledWith(expect.stringContaining('normalize failed'));
    });

    test('skips the reconcile when the stored row has no image block', async () => {
      const containerInStore: any = createInheritedLookupRow();
      delete containerInStore.image;
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore);
      const helpers = createOperatorOnlyHelpers();

      await addImageDetailsToContainerOrchestration(
        createFailingInspectWatcher() as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(helpers.mergeConfigWithImgset).not.toHaveBeenCalled();
    });
  });

  describe('digest.watch re-derivation on every scan (#1070)', () => {
    function createStoredContainerForRederivation(overrides: Record<string, any> = {}) {
      return {
        id: 'container-1',
        name: 'service',
        error: undefined,
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-new',
          name: 'acme/service',
          registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:new', value: 'sha256:new', watch: false },
          created: '2025-01-01T00:00:00.000Z',
        },
        ...overrides,
      };
    }

    test('a stale watch:false row for a non-semver Docker Hub tag flips to true with no label', async () => {
      const containerInStore = createStoredContainerForRederivation();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher } = createWatcher();
      const helpers = createHelpers({
        resolveImageName: vi.fn().mockReturnValue({ domain: 'docker.io', path: 'acme/service' }),
        resolveTagName: vi.fn().mockReturnValue('latest'),
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Image: 'acme/service:latest' }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.digest.watch).toBe(true);
    });

    test('a live dd.watch.digest=false label keeps a non-semver Docker Hub tag from flipping', async () => {
      const containerInStore = createStoredContainerForRederivation();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher } = createWatcher();
      const helpers = createHelpers({
        resolveImageName: vi.fn().mockReturnValue({ domain: 'docker.io', path: 'acme/service' }),
        resolveTagName: vi.fn().mockReturnValue('latest'),
        mergeConfigWithImgset: vi.fn(() => ({
          includeTags: undefined,
          excludeTags: undefined,
          transformTags: undefined,
          tagFamily: undefined,
          linkTemplate: undefined,
          displayName: undefined,
          displayIcon: undefined,
          triggerInclude: undefined,
          triggerExclude: undefined,
          watchDigest: 'false',
          inspectTagPath: undefined,
          lookupImage: undefined,
        })),
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Image: 'acme/service:latest',
          Labels: { 'dd.watch.digest': 'false' },
        }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.digest.watch).toBe(false);
    });

    // isDigestToWatch's auto-derived default treats a meaningful semver tag
    // the same as a floating one (#498), so an unlabeled semver row would
    // also flip to true here — the "stays false" case for a semver tag is an
    // explicit dd.watch.digest=false override, same override mechanism as
    // the non-semver case above, proven separately here because it is the
    // scenario #1070 must not regress: the override still wins after the
    // fix, whatever the tag's shape.
    test('a live dd.watch.digest=false label keeps a semver tag row from flipping', async () => {
      const containerInStore = createStoredContainerForRederivation({
        image: {
          ...createStoredContainerForRederivation().image,
          tag: { value: '1.4.5', semver: true },
        },
      });
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

      const { watcher } = createWatcher();
      const helpers = createHelpers({
        resolveImageName: vi.fn().mockReturnValue({ domain: 'docker.io', path: 'acme/service' }),
        resolveTagName: vi.fn().mockReturnValue('1.4.5'),
        mergeConfigWithImgset: vi.fn(() => ({
          includeTags: undefined,
          excludeTags: undefined,
          transformTags: undefined,
          tagFamily: undefined,
          linkTemplate: undefined,
          displayName: undefined,
          displayIcon: undefined,
          triggerInclude: undefined,
          triggerExclude: undefined,
          watchDigest: 'false',
          inspectTagPath: undefined,
          lookupImage: undefined,
        })),
      });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Image: 'acme/service:1.4.5',
          Labels: { 'dd.watch.digest': 'false' },
        }),
        {},
        helpers as any,
      );

      expect(containerInStore.image.digest.watch).toBe(false);
    });
  });

  test('detects sourceRepo from manual label override and OCI source labels', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({});
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoDigests: ['ghcr.io/acme/service@sha256:new'],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-02-01T00:00:00.000Z',
      Config: {
        Labels: {
          'org.opencontainers.image.source': 'https://github.com/acme/service',
        },
      },
    });

    const resultFromImageSource = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Labels: {},
      }),
      {},
      createHelpers() as any,
    );

    expect(resultFromImageSource?.sourceRepo).toBe('github.com/acme/service');

    const resultFromManualOverride = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Labels: {
          'dd.source.repo': 'github.com/acme/override',
        },
      }),
      {},
      createHelpers() as any,
    );

    expect(resultFromManualOverride?.sourceRepo).toBe('github.com/acme/override');
  });

  describe('image-inherited compose labels', () => {
    const inherited = {
      'com.docker.compose.project': 'prod',
      'com.docker.compose.service': 'db',
    };

    function imageInspectWithLabels(labels: Record<string, string>) {
      return {
        Id: 'image-new',
        RepoDigests: ['ghcr.io/acme/service@sha256:new'],
        Architecture: 'amd64',
        Os: 'linux',
        Created: '2026-02-01T00:00:00.000Z',
        Config: { Labels: labels },
      };
    }

    test('does not key a standalone container on compose labels its image baked in', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue(imageInspectWithLabels(inherited));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Id: 'attacker-1',
          Names: ['/attacker'],
          // Docker merges the image's labels into the container's.
          Labels: { ...inherited, 'dd.watch': 'true' },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.labels).toEqual({ 'dd.watch': 'true' });
      expect(getComposeProjectService(result as any)).toBeUndefined();
      expect(deriveContainerIdentityKey(result as any)).toBe('::docker-test::attacker');
    });

    test('keeps the compose identity of a service Compose really started', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue(imageInspectWithLabels({}));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Id: 'legit-1', Names: ['/prod-db-1'], Labels: inherited }),
        {},
        createHelpers() as any,
      );

      expect(result?.labels).toEqual(inherited);
      expect(deriveContainerIdentityKey(result as any)).toBe('::docker-test::compose:prod/db');
    });

    test('a forged pair no longer shares a backup identity key with the real service', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher, inspectImage } = createWatcher();
      const helpers = createHelpers();

      inspectImage.mockResolvedValue(imageInspectWithLabels({}));
      const legit = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Id: 'legit-1', Names: ['/prod-db-1'], Labels: inherited }),
        {},
        helpers as any,
      );
      inspectImage.mockResolvedValue(imageInspectWithLabels(inherited));
      const attacker = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Id: 'attacker-1',
          Names: ['/attacker'],
          Labels: inherited,
        }),
        {},
        helpers as any,
      );

      expect(deriveContainerIdentityKey(attacker as any)).not.toBe(
        deriveContainerIdentityKey(legit as any),
      );
    });

    test('self-heals a stored container that kept image-inherited compose labels', async () => {
      const stored = {
        ...createErroredStoredContainer(),
        error: undefined,
        labels: { ...inherited, 'dd.watch': 'true' },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher, inspectImage } = createWatcher();
      inspectImage.mockResolvedValue(imageInspectWithLabels(inherited));

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: { ...inherited, 'dd.watch': 'true' } }),
        {},
        createHelpers() as any,
      );

      expect(stored.labels).toEqual({ 'dd.watch': 'true' });
      expect(updateFields).toHaveBeenCalledWith(
        'container-1',
        expect.objectContaining({ labels: { 'dd.watch': 'true' } }),
        undefined,
        { labelOwned: 'declared' },
      );
    });
  });

  test('falls back to summary runtime details when container inspect is unavailable', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockRejectedValue(new Error('container inspect failed'));

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Ports: [{ PrivatePort: 3000, Type: 'tcp', PublicPort: 13000, IP: '127.0.0.1' }],
        Mounts: [{ Source: '/host/logs', Destination: '/logs', RW: false }],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.details).toEqual({
      ports: ['127.0.0.1:13000->3000/tcp'],
      volumes: ['/host/logs:/logs:ro'],
      env: [],
    });
    expect(watcher.log.warn).not.toHaveBeenCalled();
  });

  test('uses container inspect image reference when summary only exposes a digest image id', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectContainer, inspectImage } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: 'lscr.io/linuxserver/socket-proxy:latest',
      },
    });
    inspectImage.mockResolvedValue({
      Id: 'image-new',
      RepoTags: [],
      RepoDigests: ['lscr.io/linuxserver/socket-proxy@sha256:new'],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2026-02-01T00:00:00.000Z',
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: 'lscr.io',
        path: 'linuxserver/socket-proxy',
        tag: 'latest',
      }),
      resolveTagName: vi.fn().mockReturnValue('latest'),
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
        Names: ['/docker-socket-proxy'],
      }),
      {},
      helpers as any,
    );

    expect(helpers.resolveImageName).toHaveBeenCalledWith(
      'lscr.io/linuxserver/socket-proxy:latest',
      expect.objectContaining({
        RepoDigests: ['lscr.io/linuxserver/socket-proxy@sha256:new'],
      }),
      'docker-socket-proxy',
    );
    expect(result?.image.tag.value).toBe('latest');
    expect(result?.image.digest.watch).toBe(true);
  });

  test('resolves digest.watch=true end-to-end for a fresh container with a pinned specific semver tag and no dd.watch.digest label (#498)', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher } = createWatcher();
    const helpers = createHelpers({
      resolveTagName: vi.fn().mockReturnValue('1.4.5'),
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Image: 'ghcr.io/acme/service:1.4.5' }),
      {},
      helpers as any,
    );

    expect(result?.image.tag.value).toBe('1.4.5');
    expect(result?.image.tag.tagPrecision).toBe('specific');
    expect(result?.image.digest.watch).toBe(true);
  });

  test('falls back to the summary image reference when inspect image reference is blank', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);

    const { watcher, inspectContainer } = createWatcher();
    inspectContainer.mockResolvedValue({
      Config: {
        Image: '   ',
      },
    });
    const helpers = createHelpers({
      resolveImageName: vi.fn().mockReturnValue({
        domain: 'docker.io',
        path: 'library/nginx',
        tag: 'latest',
      }),
      resolveTagName: vi.fn().mockReturnValue('latest'),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Image: 'sha256:deadbeef',
      }),
      {},
      helpers as any,
    );

    expect(helpers.resolveImageName).toHaveBeenCalledWith(
      'sha256:deadbeef',
      expect.anything(),
      'service',
    );
  });

  test('removes stale same-name container entries when a new container id is discovered', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    const getContainersSpy = vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'old-container-id',
        watcher: 'docker-test',
        name: 'service',
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});

    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: ['/service'],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(getContainersSpy).toHaveBeenCalledWith();
    expect(deleteContainerSpy).toHaveBeenCalledWith('old-container-id', {
      replacementExpected: true,
      excludedContainerId: 'old-container-id',
      supersededByContainerId: 'new-container-id',
    });
  });

  test('removes stale alias-prefixed entries when the canonical replacement container is discovered', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: '7ea6b8a42686old-container-id',
        watcher: 'docker-test',
        name: '7ea6b8a42686_service',
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});

    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: ['/service'],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(deleteContainerSpy).toHaveBeenCalledWith('7ea6b8a42686old-container-id', {
      replacementExpected: true,
      excludedContainerId: '7ea6b8a42686old-container-id',
      supersededByContainerId: 'new-container-id',
    });
  });

  test('removes stale same-name entries from a different watcher when both watchers point to the same docker source', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'old-container-current-watcher',
        watcher: 'docker-test',
        name: 'service',
      } as any,
      {
        id: 'old-container-same-source-different-watcher',
        watcher: 'docker-alias',
        name: 'service',
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});
    vi.spyOn(registry, 'getState').mockReturnValue({
      watcher: {
        'docker.docker-test': {
          type: 'docker',
          name: 'docker-test',
          configuration: {
            host: 'socket-proxy.internal',
            protocol: 'http',
            port: 2375,
            socket: '/var/run/docker.sock',
          },
        },
        'docker.docker-alias': {
          type: 'docker',
          name: 'docker-alias',
          configuration: {
            host: 'socket-proxy.internal',
            protocol: 'http',
            port: 2375,
            socket: '/var/run/docker.sock',
          },
        },
      },
    } as any);

    const { watcher } = createWatcher({
      configuration: {
        watchevents: false,
        host: 'socket-proxy.internal',
        protocol: 'http',
        port: 2375,
        socket: '/var/run/docker.sock',
      },
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: ['/service'],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(deleteContainerSpy).toHaveBeenCalledWith('old-container-current-watcher', {
      replacementExpected: true,
      excludedContainerId: 'old-container-current-watcher',
      supersededByContainerId: 'new-container-id',
    });
    expect(deleteContainerSpy).toHaveBeenCalledWith('old-container-same-source-different-watcher', {
      replacementExpected: true,
      excludedContainerId: 'old-container-same-source-different-watcher',
      supersededByContainerId: 'new-container-id',
    });
  });

  test('skips same-name dedupe when the discovered container name is empty', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    const getContainersSpy = vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'old-container-id',
        watcher: 'docker-test',
        name: '',
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});

    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: [],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(result?.name).toBe('');
    expect(getContainersSpy).not.toHaveBeenCalled();
    expect(deleteContainerSpy).not.toHaveBeenCalled();
  });

  test('skips stale same-name entries with missing, blank, or non-docker watcher metadata', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'old-container-empty-watcher',
        watcher: '',
        name: 'service',
      } as any,
      {
        id: 'old-container-whitespace-watcher',
        watcher: '   ',
        name: 'service',
      } as any,
      {
        id: 'old-container-non-docker',
        watcher: 'docker-queue',
        name: 'service',
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});
    vi.spyOn(registry, 'getState').mockReturnValue({
      watcher: {
        'docker.docker-queue': {
          type: 'queue',
          name: 'docker-queue',
          configuration: {
            host: 'socket-proxy.internal',
            protocol: 'http',
            port: 2375,
            socket: '/var/run/docker.sock',
          },
        },
      },
    } as any);

    const { watcher } = createWatcher({
      configuration: {
        watchevents: false,
        host: 'socket-proxy.internal',
        protocol: 'http',
        port: 2375,
        socket: '/var/run/docker.sock',
      },
    });

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: ['/service'],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(deleteContainerSpy).not.toHaveBeenCalled();
  });

  test('ignores stale same-name entries whose stored names are not strings', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'old-container-invalid-name',
        watcher: 'docker-test',
        name: null,
      } as any,
    ]);
    const deleteContainerSpy = vi
      .spyOn(storeContainer, 'deleteContainer')
      .mockImplementation(() => {});

    const { watcher } = createWatcher();

    const result = await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Id: 'new-container-id',
        Names: ['/service'],
      }),
      {},
      createHelpers() as any,
    );

    expect(result?.id).toBe('new-container-id');
    expect(deleteContainerSpy).not.toHaveBeenCalled();
  });

  test('does not overwrite sourceRepo in the no-repair path when it is already set', async () => {
    const containerInStore = {
      id: 'container-1',
      sourceRepo: 'github.com/acme/already-set',
      error: undefined,
      details: { ports: [], volumes: [], env: [] },
      image: {
        id: 'image-same',
        name: 'acme/service',
        registry: { url: 'ghcr.io' },
        tag: { value: '1.0.0', semver: true },
        digest: { repo: 'sha256:same', value: 'sha256:same' },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher({ configuration: { watchevents: true } });
    inspectImage.mockResolvedValue({
      Id: 'image-same',
      RepoDigests: ['ghcr.io/acme/service@sha256:same'],
      Config: {
        Labels: {
          'org.opencontainers.image.source': 'https://github.com/acme/should-not-replace',
        },
      },
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers({ resolveTagName: vi.fn().mockReturnValue('1.0.0') }) as any,
    );

    expect(containerInStore.sourceRepo).toBe('github.com/acme/already-set');
  });

  test('backfills sourceRepo in the no-repair path from OCI image labels when not yet set', async () => {
    const containerInStore = {
      id: 'container-1',
      sourceRepo: undefined,
      error: undefined,
      details: { ports: [], volumes: [], env: [] },
      image: {
        id: 'image-same',
        name: 'acme/service',
        registry: { url: 'ghcr.io' },
        tag: { value: '1.0.0', semver: true },
        digest: { repo: 'sha256:same', value: 'sha256:same' },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher({ configuration: { watchevents: true } });
    inspectImage.mockResolvedValue({
      Id: 'image-same',
      RepoDigests: ['ghcr.io/acme/service@sha256:same'],
      Config: {
        Labels: {
          'org.opencontainers.image.source': 'https://github.com/acme/backfilled',
        },
      },
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers({ resolveTagName: vi.fn().mockReturnValue('1.0.0') }) as any,
    );

    expect(containerInStore.sourceRepo).toBe('github.com/acme/backfilled');
  });

  test('leaves sourceRepo undefined in the no-repair path when no labels yield a repo', async () => {
    const containerInStore = {
      id: 'container-1',
      sourceRepo: undefined,
      error: undefined,
      details: { ports: [], volumes: [], env: [] },
      image: {
        id: 'image-same',
        name: 'acme/service',
        registry: { url: 'registry.example.com' },
        tag: { value: '1.0.0', semver: true },
        digest: { repo: 'sha256:same', value: 'sha256:same' },
        created: '2025-01-01T00:00:00.000Z',
      },
    };
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(containerInStore as any);

    const { watcher, inspectImage } = createWatcher({ configuration: { watchevents: true } });
    inspectImage.mockResolvedValue({
      Id: 'image-same',
      RepoDigests: ['registry.example.com/acme/service@sha256:same'],
      Config: { Labels: {} },
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer(),
      {},
      createHelpers({ resolveTagName: vi.fn().mockReturnValue('1.0.0') }) as any,
    );

    expect(containerInStore.sourceRepo).toBeUndefined();
  });

  test('calls resolveTagName with inspectTagVersionOnly=true when label is set', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined as any);

    const { watcher } = createWatcher();
    const resolveTagNameMock = vi.fn().mockReturnValue('stable');
    const helpers = createHelpers({
      resolveTagName: resolveTagNameMock,
      mergeConfigWithImgset: vi.fn(() => ({
        includeTags: undefined,
        excludeTags: undefined,
        transformTags: undefined,
        tagFamily: undefined,
        linkTemplate: undefined,
        displayName: undefined,
        displayIcon: undefined,
        triggerInclude: undefined,
        triggerExclude: undefined,
        watchDigest: undefined,
        inspectTagPath: 'Config/Labels/app.version',
        inspectTagVersionOnly: 'true',
        lookupImage: undefined,
      })),
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({
        Labels: {
          'dd.inspect.tag.path': 'Config/Labels/app.version',
          'dd.inspect.tag.version-only': 'true',
        },
      }),
      {},
      helpers as any,
    );

    expect(resolveTagNameMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'Config/Labels/app.version',
      undefined,
      'container-1',
      true,
    );
  });

  test('calls resolveTagName with inspectTagVersionOnly=false when label is absent', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined as any);

    const { watcher } = createWatcher();
    const resolveTagNameMock = vi.fn().mockReturnValue('1.2.3');
    const helpers = createHelpers({
      resolveTagName: resolveTagNameMock,
    });

    await addImageDetailsToContainerOrchestration(
      watcher as any,
      createDockerSummaryContainer({ Labels: {} }),
      {},
      helpers as any,
    );

    expect(resolveTagNameMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      undefined,
      'container-1',
      false,
    );
  });

  describe('dependsOn detection (#219)', () => {
    test('discovery resolves dd.depends_on into dependsOn/dependsOnSource/dependsOnAction', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: { 'dd.depends_on': 'db, cache' } }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toEqual(['db', 'cache']);
      expect(result?.dependsOnSource).toBe('label');
      expect(result?.dependsOnAction).toBe('update');
    });

    test('discovery honors dd.depends_on.action=restart alongside dd.depends_on', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Labels: { 'dd.depends_on': 'db', 'dd.depends_on.action': 'restart' },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOnAction).toBe('restart');
    });

    test('discovery drops a self-referencing dd.depends_on entry and warns', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Names: ['/service'],
          Labels: { 'dd.depends_on': 'service,db' },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toEqual(['db']);
      expect(watcher.log.warn).toHaveBeenCalledWith(expect.stringContaining('self-reference'));
    });

    test('discovery leaves dependsOn unset when there is no label or compose signal', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: {} }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toBeUndefined();
      expect(result?.dependsOnSource).toBeUndefined();
    });

    test('discovery falls back to compose detection and warns when the compose file cannot be read', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Labels: {
            'com.docker.compose.service': 'service',
            'com.docker.compose.project.config_files': '/nonexistent/compose.yml',
          },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toBeUndefined();
      expect(result?.dependsOnSource).toBeUndefined();
      expect(watcher.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unable to read compose file'),
      );
    });

    test('composedependencies=false skips compose detection without logging', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();
      watcher.configuration.composedependencies = false;

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Labels: {
            'com.docker.compose.service': 'service',
            'com.docker.compose.project.config_files': '/nonexistent/compose.yml',
          },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toBeUndefined();
      expect(watcher.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('compose file'));
      expect(watcher.log.debug).not.toHaveBeenCalledWith(expect.stringContaining('compose file'));
    });

    test('composedependencies=false keeps the dd.depends_on label working', async () => {
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();
      watcher.configuration.composedependencies = false;

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({
          Labels: {
            'dd.depends_on': 'db',
            'com.docker.compose.service': 'service',
            'com.docker.compose.project.config_files': '/nonexistent/compose.yml',
          },
        }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toEqual(['db']);
      expect(result?.dependsOnSource).toBe('label');
    });

    test('a repeated unreadable compose file warns once and then logs at debug', async () => {
      resetComposeReadWarnings();
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(undefined);
      const { watcher } = createWatcher();
      const summary = () =>
        createDockerSummaryContainer({
          Labels: {
            'com.docker.compose.service': 'service',
            'com.docker.compose.project.config_files': '/nonexistent/repeat.yml',
          },
        });

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        summary(),
        {},
        createHelpers() as any,
      );
      await addImageDetailsToContainerOrchestration(
        watcher as any,
        summary(),
        {},
        createHelpers() as any,
      );

      const composeWarns = (watcher.log.warn as any).mock.calls.filter(([m]: [string]) =>
        m.includes('compose file'),
      );
      expect(composeWarns).toHaveLength(2);
      expect(watcher.log.debug).toHaveBeenCalledWith(
        expect.stringContaining('Unable to read compose file "/nonexistent/repeat.yml"'),
      );
    });

    test('already-stored containers re-derive dependsOn from labels every cycle', async () => {
      const stored = {
        id: 'container-1',
        name: 'service',
        displayName: 'service',
        status: 'running',
        dependsOn: ['old-target'],
        dependsOnSource: 'label',
        dependsOnAction: 'update',
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'ghcr.io' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:old', value: 'sha256:old', watch: false },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: { 'dd.depends_on': 'new-target' } }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toEqual(['new-target']);
      expect(result?.dependsOnSource).toBe('label');
      expect(updateContainerFields).toHaveBeenCalledWith(
        'container-1',
        expect.objectContaining({
          dependsOn: ['new-target'],
          dependsOnSource: 'label',
          dependsOnAction: 'update',
        }),
        undefined,
        { labelOwned: 'declared' },
      );
    });

    test('already-stored containers clear a stale label-sourced dependsOn once the label is removed', async () => {
      const stored = {
        id: 'container-1',
        name: 'service',
        displayName: 'service',
        status: 'running',
        dependsOn: ['old-target'],
        dependsOnSource: 'label',
        dependsOnAction: 'update',
        details: { ports: [], volumes: [], env: [] },
        image: {
          id: 'image-old',
          name: 'acme/service',
          registry: { name: 'ghcr', url: 'ghcr.io' },
          tag: { value: 'latest', semver: false },
          digest: { repo: 'sha256:old', value: 'sha256:old', watch: false },
          created: '2025-01-01T00:00:00.000Z',
        },
      };
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher } = createWatcher();

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Labels: {} }),
        {},
        createHelpers() as any,
      );

      expect(result?.dependsOn).toBeUndefined();
      expect(result?.dependsOnSource).toBeUndefined();
      const patch = updateContainerFields.mock.calls[0]?.[1];
      expect(patch).toHaveProperty('dependsOn', undefined);
      expect(patch).toHaveProperty('dependsOnSource', undefined);
    });
  });

  describe('name refresh after an external recreate (DR-82)', () => {
    function storedWithName(name: string) {
      return {
        id: 'container-1',
        name,
        displayName: name,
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
      };
    }

    test.each(['abc_service_1', '8bf70beac570_service'])(
      'a cached container stored as %s is persisted under the current Docker name on the next watch',
      async (generatedName) => {
        const stored = storedWithName(generatedName);
        vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
        const updateContainerFields = vi
          .spyOn(storeContainer, 'updateContainerFields')
          .mockReturnValue(undefined);
        const { watcher, inspectContainer } = createWatcher();
        inspectContainer.mockRejectedValue(new Error('gone'));

        const result = await addImageDetailsToContainerOrchestration(
          watcher as any,
          createDockerSummaryContainer({ Names: ['/service'] }),
          {},
          createHelpers() as any,
        );

        expect(result?.name).toBe('service');
        expect(updateContainerFields).toHaveBeenCalledWith(
          'container-1',
          { name: 'service', displayName: 'service' },
          undefined,
          { labelOwned: 'declared' },
        );
      },
    );

    test('a rollback-suffixed Docker name does not overwrite the stored name', async () => {
      const stored = storedWithName('service');
      vi.spyOn(storeContainer, 'getContainer').mockReturnValue(stored as any);
      const updateContainerFields = vi
        .spyOn(storeContainer, 'updateContainerFields')
        .mockReturnValue(undefined);
      const { watcher, inspectContainer } = createWatcher();
      inspectContainer.mockRejectedValue(new Error('gone'));

      const result = await addImageDetailsToContainerOrchestration(
        watcher as any,
        createDockerSummaryContainer({ Names: ['/service-old-1700000000000'] }),
        {},
        createHelpers() as any,
      );

      expect(result?.name).toBe('service');
      expect(updateContainerFields).not.toHaveBeenCalled();
    });
  });
});
