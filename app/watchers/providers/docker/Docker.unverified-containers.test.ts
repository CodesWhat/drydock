import { getRetainedContainers, isScanIncomplete, isScanPartial } from '../../watch-outcome.js';
import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';

const SERVICE_ID = 'com.docker.swarm.service.id';

function statusError(statusCode: number, message = 'failed') {
  return Object.assign(new Error(message), { statusCode });
}

const notAManager = statusError(
  503,
  '(HTTP code 503) unexpected - This node is not a swarm manager.',
);

describe('Docker Watcher with containers it could not verify', () => {
  let docker;
  let mockDockerApi;
  let hEvent: any;
  let hStoreContainer: any;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
  });

  beforeEach(async () => {
    hEvent = await import('../../../event/index.js');
    hStoreContainer = await import('../../../store/container.js');
  });

  const stored = {
    id: 'svc-container',
    name: 'app.1.x',
    watcher: 'test',
    labels: {
      [SERVICE_ID]: 'svc',
      'dd.watch': 'true',
      'dd.tag.include': '^1',
      'dd.action.auto': 'from-an-event',
    },
  };

  const listed = {
    Id: 'svc-container',
    Image: 'example/app:1.0.0',
    Names: ['/app.1.x'],
    Labels: { [SERVICE_ID]: 'svc', 'dd.action.auto': 'image-baked' },
  };

  async function setup({ watchbydefault = false, lookupError, storedContainers = [stored] }: any) {
    await docker.register('watcher', 'docker', 'test', { watchbydefault });
    docker.log = createMockLog(['debug', 'info', 'warn', 'error']);
    mockDockerApi.listContainers.mockResolvedValue([listed]);
    mockDockerApi.getService.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(lookupError),
    });
    mockDockerApi.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { Status: 'running' } }),
    });
    hStoreContainer.getContainers.mockReturnValue(storedContainers);
    docker.addImageDetailsToContainer = vi.fn(async (container) => ({
      id: container.Id,
      name: 'app.1.x',
      watcher: 'test',
    }));
  }

  describe('a swarm service that cannot be read', () => {
    test('reuses the stored service labels and marks the scan incomplete', async () => {
      await setup({ lookupError: statusError(502) });
      const diagnostics = { enrichmentErrors: 0 };

      const result = await docker.getContainers(diagnostics);

      expect(result.map((container) => container.id)).toEqual(['svc-container']);
      expect(docker.addImageDetailsToContainer.mock.calls[0][1].includeTags).toBe('^1');
      // A label the container or its image carries is never taken from the store.
      expect(docker.addImageDetailsToContainer.mock.calls[0][0].Labels['dd.action.auto']).toBe(
        'image-baked',
      );
      expect(hStoreContainer.deleteContainer).not.toHaveBeenCalled();
      expect(diagnostics.enrichmentErrors).toBe(1);
    });

    test('keeps a record whose stored labels lost dd.watch while the failure is transient', async () => {
      await setup({
        lookupError: statusError(500),
        storedContainers: [{ ...stored, labels: undefined }],
      });
      const diagnostics = { enrichmentErrors: 0 };

      const result = await docker.getContainers(diagnostics);

      expect(result).toEqual([]);
      expect(hStoreContainer.deleteContainer).not.toHaveBeenCalled();
      expect(diagnostics.enrichmentErrors).toBe(1);
    });

    test.each([
      ['a swarm worker', notAManager],
      ['a proxy that refuses the services API', statusError(403)],
    ])('never marks the scan incomplete on %s', async (_label, lookupError) => {
      await setup({ lookupError });
      const diagnostics = { enrichmentErrors: 0 };

      const result = await docker.getContainers(diagnostics);

      expect(result).toHaveLength(1);
      expect(hStoreContainer.deleteContainer).not.toHaveBeenCalled();
      expect(diagnostics.enrichmentErrors).toBe(0);
    });

    test('still drops a record that the stored labels no longer watch on a swarm worker', async () => {
      await setup({
        lookupError: notAManager,
        storedContainers: [{ ...stored, labels: { [SERVICE_ID]: 'svc' } }],
      });

      await docker.getContainers();

      expect(hStoreContainer.deleteContainer).toHaveBeenCalledWith('svc-container');
    });

    test('leaves the containers of a readable service and of no service as listed', async () => {
      await setup({ lookupError: statusError(502), storedContainers: [] });
      mockDockerApi.listContainers.mockResolvedValue([
        listed,
        { ...listed, Id: 'plain', Labels: { 'dd.watch': 'true' } },
        { ...listed, Id: 'fine', Labels: { [SERVICE_ID]: 'ok' } },
      ]);
      mockDockerApi.getService.mockImplementation((serviceId: string) => ({
        inspect:
          serviceId === 'ok'
            ? vi.fn().mockResolvedValue({ Spec: { Labels: { 'dd.watch': 'true' } } })
            : vi.fn().mockRejectedValue(statusError(502)),
      }));
      const diagnostics = { enrichmentErrors: 0 };

      const result = await docker.getContainers(diagnostics);

      expect(result.map((container) => container.id)).toEqual(['plain', 'fine']);
      expect(diagnostics.enrichmentErrors).toBe(1);
    });

    test('never takes an update grant from the store', async () => {
      await setup({
        lookupError: statusError(503),
        storedContainers: [
          {
            ...stored,
            labels: { ...stored.labels, 'dd.action.include': 'docker.local' },
          },
        ],
      });
      mockDockerApi.listContainers.mockResolvedValue([
        { ...listed, Labels: { [SERVICE_ID]: 'svc' } },
      ]);

      await docker.getContainers();

      const [summary, overrides] = docker.addImageDetailsToContainer.mock.calls[0];
      expect(summary.Labels['dd.watch']).toBe('true');
      expect(summary.Labels).not.toHaveProperty(['dd.action.auto']);
      expect(summary.Labels).not.toHaveProperty(['dd.action.include']);
      expect(overrides.actionTriggerAuto).toBeUndefined();
      expect(overrides.actionTriggerInclude).toBeUndefined();
    });

    test('counts a new container it could not read but has nothing to keep for it', async () => {
      await setup({ lookupError: statusError(503), storedContainers: [] });
      const diagnostics = { enrichmentErrors: 0 };

      expect(await docker.getContainers(diagnostics)).toEqual([]);
      expect(diagnostics.enrichmentErrors).toBe(1);
    });
  });

  describe('watch()', () => {
    test('suppresses the snapshot and marks its reports when a prune inspect fails', async () => {
      await setup({ lookupError: statusError(403) });
      mockDockerApi.listContainers.mockResolvedValue([]);
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(statusError(503)),
      });

      const reports = await docker.watch();

      expect(docker.lastScanIncomplete).toBe(true);
      expect(isScanIncomplete(reports)).toBe(true);
      expect(hEvent.emitWatcherSnapshot).not.toHaveBeenCalled();
      expect(hStoreContainer.deleteContainer).not.toHaveBeenCalled();
    });

    test('marks its reports incomplete when Docker cannot be listed', async () => {
      await setup({ lookupError: statusError(403) });
      mockDockerApi.listContainers.mockRejectedValue(new Error('connect ECONNREFUSED'));

      expect(isScanIncomplete(await docker.watch())).toBe(true);
    });

    test('keeps a record it could not inspect in the snapshot without reporting on it', async () => {
      await setup({ lookupError: statusError(403) });
      mockDockerApi.listContainers.mockResolvedValue([]);
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(statusError(403)),
      });

      const reports = await docker.watch();

      expect(reports).toEqual([]);
      expect(isScanIncomplete(reports)).toBe(false);
      expect(getRetainedContainers(reports)).toEqual([stored]);
      expect(hEvent.emitWatcherSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ containers: [stored] }),
      );
    });

    test('marks a discovery-only scan as a subset rather than a failed scan', async () => {
      await setup({ lookupError: statusError(403), storedContainers: [] });
      docker.pendingDiscoveries.set('svc-container', { firstSeenAtMs: 0 });
      docker.watchContainer = vi.fn(async (container) => ({ container, changed: true }));
      mockDockerApi.listContainers.mockResolvedValue([
        { ...listed, Labels: { 'dd.watch': 'true' } },
      ]);

      const reports = await docker.watch({ pendingDiscoveriesOnly: true });

      expect(reports).toHaveLength(1);
      expect(isScanPartial(reports)).toBe(true);
      expect(isScanIncomplete(reports)).toBe(false);
      expect(hEvent.emitWatcherSnapshot).not.toHaveBeenCalled();
    });

    test('leaves a clean scan unmarked', async () => {
      await setup({ lookupError: statusError(403) });
      mockDockerApi.listContainers.mockResolvedValue([]);
      hStoreContainer.getContainers.mockReturnValue([]);

      const reports = await docker.watch();

      expect(isScanIncomplete(reports)).toBe(false);
      expect(isScanPartial(reports)).toBe(false);
      expect(getRetainedContainers(reports)).toEqual([]);
    });
  });
});
