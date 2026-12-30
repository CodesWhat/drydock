// Mutation-testing follow-ups for Docker.ts: the watch() cycle, container enumeration and
// pruning, Swarm label lookup and image reference resolution.
const mockDdEnvVars = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('../../../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../configuration/index.js')>()),
  ddEnvVars: mockDdEnvVars,
}));
vi.mock('dockerode');
vi.mock('node-cron');
vi.mock('../../../util/debounce.js');
vi.mock('../../../event');
vi.mock('../../../store/container');
vi.mock('../../../model/container');
vi.mock('../../../prometheus/watcher');
vi.mock('../../../registry/index.js');
vi.mock('../../../tag');
vi.mock('../../../util/parse-image-name.js');
vi.mock('node:fs');
vi.mock('axios');
vi.mock('./maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./maintenance.js')>()),
  isInMaintenanceWindow: vi.fn(() => true),
  getNextMaintenanceWindow: vi.fn(() => undefined),
  hasNarrowMinuteField: vi.fn(() => false),
}));

import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';

describe('Docker watcher mutation follow-ups: watch and enumeration', () => {
  let docker;
  let mockDockerApi;
  let event;
  let storeContainer;
  let registry;
  let prometheus;
  let freshness;
  let parseImageName;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
  });

  beforeEach(async () => {
    event = await import('../../../event/index.js');
    storeContainer = await import('../../../store/container.js');
    registry = await import('../../../registry/index.js');
    prometheus = await import('../../../prometheus/watcher.js');
    freshness = await import('../../registry-webhook-fresh.js');
    parseImageName = (await import('../../../util/parse-image-name.js')).default;
    await docker.register('watcher', 'docker', 'test', {});
    docker.log = createMockLog();
    storeContainer.getContainersRaw.mockReturnValue([]);
    registry.getState.mockReturnValue({ registry: {}, watcher: {} });
  });

  describe('mapContainerToContainerReport', () => {
    test('lets the report mapper ensure the logger too', () => {
      docker.log = { ...createMockLog(), child: () => createMockLog() };
      const ensureLogger = vi.spyOn(docker, 'ensureLogger');

      docker.mapContainerToContainerReport({ id: 'c1', name: 'one', watcher: 'test' });

      expect(ensureLogger).toHaveBeenCalledTimes(2);
    });
  });

  describe('watch', () => {
    const summaries = [{ id: 'c1', name: 'one' }];

    beforeEach(() => {
      docker.getContainers = vi.fn().mockResolvedValue(summaries);
      docker.watchContainer = vi.fn().mockResolvedValue({ container: { id: 'c1' } });
    });

    test('hands the live scan generation to getContainers', async () => {
      await docker.watch();

      expect(docker.getContainers).toHaveBeenCalledWith(
        { enrichmentErrors: 0 },
        { scanGeneration: 0 },
      );
    });

    test('discards the results and says why when the watcher is deregistered mid-scan', async () => {
      docker.watchContainer = vi.fn(async () => {
        docker.scanGeneration += 1;
        return { container: { id: 'c1' } };
      });

      const reports = await docker.watch();

      expect(reports).toEqual([]);
      expect(docker.log.debug).toHaveBeenCalledWith(
        'Discarding the results of this scan because the watcher was deregistered while it was still processing containers',
      );
      expect(event.emitWatcherSnapshot).not.toHaveBeenCalled();
    });

    test('stays quiet and flags a complete scan when nothing failed to enrich', async () => {
      await docker.watch();

      expect(docker.lastScanIncomplete).toBe(false);
      expect(docker.log.warn).not.toHaveBeenCalled();
      expect(event.emitWatcherSnapshot).toHaveBeenCalledTimes(1);
    });

    test('flags the scan incomplete and withholds the snapshot when enrichment failed', async () => {
      docker.getContainers = vi.fn(async (diagnostics) => {
        diagnostics.enrichmentErrors = 2;
        return summaries;
      });

      await docker.watch();

      expect(docker.lastScanIncomplete).toBe(true);
      expect(docker.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Container enumeration degraded: 2 container(s)'),
      );
      expect(event.emitWatcherSnapshot).not.toHaveBeenCalled();
    });

    test('a manual scan does not consume a webhook freshness mark', async () => {
      freshness.markContainerFreshForScheduledPollSkip('c1');
      docker.isCronWatchInProgress = false;

      await docker.watch();

      expect(docker.watchContainer).toHaveBeenCalledTimes(1);
      expect(docker.log.debug).not.toHaveBeenCalled();
      expect(freshness.consumeFreshContainerScheduledPollSkip('c1')).toBe(true);
    });

    test('a cron scan skips a container a registry webhook just checked', async () => {
      freshness.markContainerFreshForScheduledPollSkip('c1');
      docker.isCronWatchInProgress = true;

      await docker.watch();

      expect(docker.watchContainer).not.toHaveBeenCalled();
      expect(docker.log.debug).toHaveBeenCalledWith(
        'test_container - Skipping scheduled poll because a registry webhook already triggered an immediate check',
      );
    });

    test('a cron scan still watches a container with no webhook mark', async () => {
      docker.isCronWatchInProgress = true;

      await docker.watch();

      expect(docker.watchContainer).toHaveBeenCalledTimes(1);
      expect(docker.log.debug).not.toHaveBeenCalled();
    });

    test('records the run time even when emitting the batch report fails', async () => {
      docker.lastRunAt = undefined;
      event.emitContainerReports.mockRejectedValue(new Error('emit failed'));

      await expect(docker.watch()).rejects.toThrow('emit failed');

      expect(docker.lastRunAt).toEqual(expect.any(String));
      expect(event.emitWatcherStop).toHaveBeenCalledTimes(1);
    });

    test('leaves the run time alone when the watcher was deregistered mid-scan', async () => {
      docker.lastRunAt = 'sentinel';
      docker.watchContainer = vi.fn(async () => {
        docker.scanGeneration += 1;
        return { container: { id: 'c1' } };
      });

      await expect(docker.watch()).resolves.toEqual([]);

      expect(docker.lastRunAt).toBe('sentinel');
      expect(event.emitContainerReports).not.toHaveBeenCalled();
    });
  });

  describe('getContainers', () => {
    const dockerSummary = (id: string, name: string) => ({
      Id: id,
      Names: [`/${name}`],
      State: 'running',
      Labels: {},
    });

    beforeEach(() => {
      docker.addImageDetailsToContainer = vi.fn(async (summary) => ({
        id: summary.Id,
        name: summary.Names[0].slice(1),
        watcher: 'test',
      }));
    });

    test('queries the store for this watcher only and advances the enumeration generation', async () => {
      mockDockerApi.listContainers.mockResolvedValue([]);

      await docker.getContainers();

      expect(storeContainer.getContainers).toHaveBeenCalledWith({ watcher: 'test' });
      expect(docker.controllerLocalEnumerationGeneration).toBe(1);
    });

    test('lists every container only when watchall is on', async () => {
      mockDockerApi.listContainers.mockResolvedValue([]);
      mockDockerApi.listContainers.mockClear();

      docker.configuration.watchall = false;
      await docker.getContainers();
      docker.configuration.watchall = true;
      await docker.getContainers();

      expect(mockDockerApi.listContainers.mock.calls).toEqual([[{}], [{ all: true }]]);
    });

    test('only prunes stored rows owned by this watcher agent', async () => {
      const localRow = { id: 'local-id', watcher: 'test', agent: undefined, name: 'gone-local' };
      const remoteRow = { id: 'remote-id', watcher: 'test', agent: 'ml', name: 'gone-remote' };
      storeContainer.getContainers.mockReturnValue([localRow, remoteRow]);
      mockDockerApi.listContainers.mockResolvedValue([]);
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      });

      await docker.getContainers();

      expect(storeContainer.deleteContainer).toHaveBeenCalledTimes(1);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('local-id', {
        replacementExpected: true,
      });
      expect(mockDockerApi.getContainer).not.toHaveBeenCalledWith('remote-id');
    });

    test('prunes stale rows when the scan generation is still current', async () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'stale', watcher: 'test', name: 'stale' },
      ]);
      mockDockerApi.listContainers.mockResolvedValue([]);
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 })),
      });

      await docker.getContainers(undefined, { scanGeneration: docker.scanGeneration });

      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('stale', {
        replacementExpected: true,
      });
    });

    test('skips the prune once the scan generation is stale', async () => {
      storeContainer.getContainers.mockReturnValue([
        { id: 'stale', watcher: 'test', name: 'stale' },
      ]);
      mockDockerApi.listContainers.mockResolvedValue([]);

      await docker.getContainers(undefined, { scanGeneration: docker.scanGeneration - 1 });

      expect(storeContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('drops failed and skipped enrichments and counts only the failures', async () => {
      mockDockerApi.listContainers.mockResolvedValue([
        dockerSummary('a1', 'ok'),
        dockerSummary('b2', 'broken'),
        dockerSummary('c3', 'skipped'),
      ]);
      docker.addImageDetailsToContainer = vi.fn(async (summary) => {
        if (summary.Id === 'b2') {
          throw new Error('inspect failed');
        }
        if (summary.Id === 'c3') {
          return undefined;
        }
        return { id: summary.Id, name: 'ok', watcher: 'test' };
      });
      const diagnostics = { enrichmentErrors: 0 };

      const result = await docker.getContainers(diagnostics);

      expect(result).toEqual([{ id: 'a1', name: 'ok', watcher: 'test' }]);
      expect(diagnostics.enrichmentErrors).toBe(1);
      expect(docker.log.warn).toHaveBeenCalledWith(
        'broken: Failed to fetch image detail (inspect failed)',
      );
    });

    test.each([
      ['strips the leading slash from the first name', { Id: 'abc', Names: ['/web'] }, 'web'],
      ['strips only a leading slash', { Id: 'abc', Names: ['web/app'] }, 'web/app'],
      [
        'falls back to the short id when Names is empty',
        { Id: 'abcdef0123456789', Names: [] },
        'abcdef012345',
      ],
      [
        'falls back to the short id when Names is absent',
        { Id: 'abcdef0123456789' },
        'abcdef012345',
      ],
      [
        'falls back to the short id for a bare slash name',
        { Id: 'abcdef0123456789', Names: ['/'] },
        'abcdef012345',
      ],
    ])('failure warning %s', async (_title, summary, expectedName) => {
      mockDockerApi.listContainers.mockResolvedValue([summary]);
      docker.addImageDetailsToContainer = vi.fn().mockRejectedValue(new Error('boom'));

      await docker.getContainers();

      expect(docker.log.warn).toHaveBeenCalledWith(
        `${expectedName}: Failed to fetch image detail (boom)`,
      );
    });

    test('still reports a failure for a summary with neither a name nor an id', async () => {
      mockDockerApi.listContainers.mockResolvedValue([{ Labels: {} }]);
      docker.addImageDetailsToContainer = vi.fn().mockRejectedValue(new Error('boom'));

      await expect(docker.getContainers()).resolves.toEqual([]);
      expect(docker.log.warn).toHaveBeenCalledWith(
        'undefined: Failed to fetch image detail (boom)',
      );
    });

    test('publishes the watched container count under the watcher type and name', async () => {
      const gauge = { set: vi.fn() };
      prometheus.getWatchContainerGauge.mockReturnValue(gauge);
      mockDockerApi.listContainers.mockResolvedValue([dockerSummary('a1', 'one')]);

      await docker.getContainers();

      expect(gauge.set).toHaveBeenCalledWith({ type: 'docker', name: 'test' }, 1);
    });

    describe('same-source cleanup of renamed watchers', () => {
      const sameSocket = { socket: '/var/run/docker.sock' };
      const rows = [
        { id: 'same-source', watcher: 'renamed', agent: '', name: 'svc' },
        { id: 'empty-watcher', watcher: '', agent: '', name: 'svc' },
        { id: 'not-docker', watcher: 'queue', agent: '', name: 'svc' },
        { id: 'other-socket', watcher: 'far', agent: '', name: 'svc' },
        { id: 'other-agent', watcher: 'renamed', agent: 'remote', name: 'svc' },
      ];

      test('replaces only the rows of a docker watcher on the same source and agent', async () => {
        storeContainer.getContainersRaw.mockReturnValue(rows);
        registry.getState.mockReturnValue({
          registry: {},
          watcher: {
            'docker.renamed': { type: 'docker', name: 'renamed', configuration: sameSocket },
            // an entry stored under the empty id must never be consulted
            '': { type: 'docker', name: '', configuration: sameSocket },
            'docker.queue': { type: 'queue', name: 'queue', configuration: sameSocket },
            'docker.far': {
              type: 'docker',
              name: 'far',
              configuration: { socket: '/run/other.sock' },
            },
            'remote.docker.renamed': {
              type: 'docker',
              name: 'renamed',
              agent: 'remote',
              configuration: sameSocket,
            },
          },
        });
        mockDockerApi.listContainers.mockResolvedValue([dockerSummary('new-id', 'svc')]);

        await docker.getContainers();

        expect(storeContainer.deleteContainer.mock.calls).toEqual([
          ['same-source', { replacementExpected: true }],
        ]);
      });
    });
  });

  describe('getSwarmServiceLabels', () => {
    const inspectReturning = (value: unknown) => ({
      inspect: vi.fn().mockResolvedValue(value),
    });

    test('a strict lookup fails when the docker api cannot inspect services', async () => {
      mockDockerApi.getService = undefined;

      await expect(docker.getSwarmServiceLabels('svc', 'cid', true)).rejects.toThrow(
        'Docker API does not support service inspection',
      );
    });

    test('a lenient lookup degrades to no labels when the docker api cannot inspect services', async () => {
      mockDockerApi.getService = undefined;

      await expect(docker.getSwarmServiceLabels('svc', 'cid')).resolves.toEqual({});
      expect(docker.log.debug).toHaveBeenCalledWith(
        'Docker API does not support getService; skipping swarm label lookup for container cid',
      );
    });

    test.each([
      ['an undefined inspect result', undefined, {}],
      ['a service with no spec', {}, {}],
      ['a spec with only deploy labels', { Spec: { Labels: { a: '1' } } }, { a: '1' }],
      ['a spec with an empty task template', { Spec: { TaskTemplate: {} } }, {}],
      [
        'a task template with only task labels',
        { Spec: { TaskTemplate: { ContainerSpec: { Labels: { b: '2' } } } } },
        { b: '2' },
      ],
      [
        'task labels overriding deploy labels',
        {
          Spec: {
            Labels: { a: 'deploy', c: '3' },
            TaskTemplate: { ContainerSpec: { Labels: { a: 'task' } } },
          },
        },
        { a: 'task', c: '3' },
      ],
    ])('a strict lookup copes with %s', async (_title, inspected, expected) => {
      mockDockerApi.getService.mockReturnValue(inspectReturning(inspected));

      await expect(docker.getSwarmServiceLabels('svc', 'cid', true)).resolves.toEqual(expected);
    });

    test('a lenient lookup warns and returns nothing when inspection fails', async () => {
      mockDockerApi.getService.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('denied')),
      });

      await expect(docker.getSwarmServiceLabels('svc', 'cid')).resolves.toEqual({});
      expect(docker.log.warn).toHaveBeenCalledWith(
        'Unable to inspect swarm service svc for container cid (denied); deploy-level labels will not be available',
      );
    });

    test('a strict lookup rethrows an inspection failure', async () => {
      mockDockerApi.getService.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('denied')),
      });

      await expect(docker.getSwarmServiceLabels('svc', 'cid', true)).rejects.toThrow('denied');
    });

    test('says so when the service carries no labels at all', async () => {
      mockDockerApi.getService.mockReturnValue(inspectReturning({ Spec: {} }));

      await docker.getSwarmServiceLabels('svc', 'cid');

      expect(docker.log.debug).toHaveBeenCalledWith(
        'Swarm service svc (container cid) has no labels in Spec.Labels or TaskTemplate.ContainerSpec.Labels',
      );
    });

    test('lists only the dd.* keys of each label set', async () => {
      mockDockerApi.getService.mockReturnValue(
        inspectReturning({
          Spec: {
            Labels: { 'dd.group': 'g', team: 'x' },
            TaskTemplate: {
              ContainerSpec: {
                Labels: { 'dd.watch': 'true', team: 'x', 'dd.tag.include': '^1' },
              },
            },
          },
        }),
      );

      await docker.getSwarmServiceLabels('svc', 'cid');

      expect(docker.log.debug).toHaveBeenCalledWith(
        'Swarm service svc (container cid): deploy labels=dd.group, task labels=dd.watch,dd.tag.include',
      );
    });

    test('names none when a set has no dd.* keys', async () => {
      mockDockerApi.getService.mockReturnValue(
        inspectReturning({
          Spec: { Labels: { team: 'x' }, TaskTemplate: { ContainerSpec: { Labels: {} } } },
        }),
      );

      await docker.getSwarmServiceLabels('svc', 'cid');

      expect(docker.log.debug).toHaveBeenCalledWith(
        'Swarm service svc (container cid): deploy labels=none, task labels=none',
      );
    });

    test('reports a task-only label set without claiming the service has no labels', async () => {
      mockDockerApi.getService.mockReturnValue(
        inspectReturning({
          Spec: { TaskTemplate: { ContainerSpec: { Labels: { 'dd.watch': 'false' } } } },
        }),
      );

      await docker.getSwarmServiceLabels('svc', 'cid');

      expect(docker.log.debug).toHaveBeenCalledWith(
        'Swarm service svc (container cid): deploy labels=none, task labels=dd.watch',
      );
    });
  });

  describe('resolveImageName', () => {
    test('trusts the tag of a hybrid image:tag@sha256 reference', () => {
      parseImageName.mockImplementation((value) => ({ path: value, tag: 'parsed' }));

      const parsed = docker.resolveImageName('nginx:1.2.3@sha256:abc', { RepoTags: ['x:1'] });

      expect(parseImageName).toHaveBeenCalledWith('nginx:1.2.3');
      expect(parsed).toEqual({ path: 'nginx:1.2.3', tag: 'parsed' });
    });

    test('falls through to RepoTags when the hybrid reference parses without a tag', () => {
      parseImageName.mockImplementation((value) => ({ path: value }));

      docker.resolveImageName('nginx:1.2.3@sha256:abc', { RepoTags: ['repo:9'] });

      expect(parseImageName).toHaveBeenNthCalledWith(1, 'nginx:1.2.3');
      expect(parseImageName).toHaveBeenNthCalledWith(2, 'repo:9');
    });

    test('does not treat a leading colon as the tag separator of a hybrid reference', () => {
      parseImageName.mockImplementation((value) => ({ path: value, tag: 'parsed' }));

      docker.resolveImageName(':v1@sha256:abc', { RepoTags: ['repo:9'] });

      expect(parseImageName).toHaveBeenCalledTimes(1);
      expect(parseImageName).toHaveBeenCalledWith('repo:9');
    });

    test('does not treat a leading @sha256 as a hybrid reference', () => {
      parseImageName.mockImplementation((value) => ({ path: value, tag: 'parsed' }));

      docker.resolveImageName('@sha256:abc', { RepoTags: ['repo:9'] });

      expect(parseImageName).toHaveBeenCalledTimes(1);
      expect(parseImageName).toHaveBeenCalledWith('repo:9');
    });

    test('warns with the container name before falling back to a digest-only image', () => {
      const result = docker.resolveImageName('sha256:abc', { RepoTags: [] }, 'web');

      expect(docker.log.warn).toHaveBeenCalledWith(
        'web: Cannot get a reliable tag for this image [sha256:abc]',
      );
      expect(result).toEqual({ path: 'sha256:abc', tag: 'unknown' });
    });

    test('warns without a prefix when the container name is unknown', () => {
      docker.resolveImageName('sha256:abc', {});

      expect(docker.log.warn).toHaveBeenCalledWith(
        'Cannot get a reliable tag for this image [sha256:abc]',
      );
    });
  });

  describe('resolveDigestOnlyImage', () => {
    test('uses the repo digest name and the digest as the tag', () => {
      parseImageName.mockImplementation((value) => ({ path: value }));

      const result = docker.resolveDigestOnlyImage(
        { RepoDigests: ['ghcr.io/acme/app@sha256:feed'] },
        'sha256:raw',
      );

      expect(parseImageName).toHaveBeenCalledWith('ghcr.io/acme/app');
      expect(result).toEqual({ path: 'ghcr.io/acme/app', tag: 'sha256:feed' });
    });

    test('ignores a repo digest with no name in front of the @', () => {
      const result = docker.resolveDigestOnlyImage({ RepoDigests: ['@sha256:feed'] }, 'sha256:raw');

      expect(result).toEqual({ path: 'sha256:raw', tag: 'unknown' });
    });

    test('keeps a raw image id as is', () => {
      expect(docker.resolveDigestOnlyImage({}, 'sha256:raw')).toEqual({
        path: 'sha256:raw',
        tag: 'unknown',
      });
    });

    test('prefixes a digest-pinned reference that is not itself a raw id', () => {
      expect(docker.resolveDigestOnlyImage({ RepoDigests: [] }, 'nginx@sha256:raw')).toEqual({
        path: 'sha256:nginx@sha256:raw',
        tag: 'unknown',
      });
    });
  });

  describe('resolveTagName', () => {
    test('logs and keeps the parsed tag when the inspect path yields no semver', () => {
      const tag = docker.resolveTagName(
        { tag: '1.0' },
        {},
        'Config.Labels.version',
        undefined,
        'cid',
      );

      expect(tag).toBe('1.0');
      expect(docker.log.debug).toHaveBeenCalledWith(
        'No semver value found at inspect path Config.Labels.version for container cid; falling back to parsed image tag',
      );
    });
  });

  describe('fast resync replacement lookup', () => {
    test('findContainerIdByName reports no id and stays quiet when nothing matches', async () => {
      mockDockerApi.listContainers.mockResolvedValue([
        { Id: 'x', Names: ['/other'] },
        { Id: 'nameless' },
      ]);

      await expect(docker.findContainerIdByName('dashy')).resolves.toBeUndefined();
      expect(docker.log.debug).not.toHaveBeenCalled();
    });
  });
});
