import { watch } from 'node:fs';
import { getState } from '../../../registry/index.js';
import { syncComposeFileTag } from '../docker/compose-file-sync.js';
import Docker from '../docker/Docker.js';
import { DockerReadTimeoutError } from '../docker/docker-read-deadline.js';
import Dockercompose from './Dockercompose.js';
import { setupDockercomposeTestContext } from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch: vi.fn(),
}));

const stalled = () => new Promise<never>(() => {});
const STALLED = 'did not answer within 30000ms';
const logger = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() });

async function expectStalled(run: Promise<unknown>, message = STALLED) {
  const refused = expect(run).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(30_000);
  await refused;
}

let trigger;
let mockLog;
let mockDockerApi;

beforeEach(() => {
  ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
    DockercomposeCtor: Dockercompose,
    watchMock: watch,
    getStateMock: getState,
  }));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('compose reads before the old container is removed', () => {
  const container = { name: 'web', watcher: 'local' };

  test('a stalled label inspect does not fall back to the default compose file', async () => {
    mockDockerApi.getContainer.mockReturnValue({ inspect: stalled });
    vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });

    await expectStalled(trigger.getComposeFilesFromInspect(container));
  });

  test('a stalled bind mount inspect is not cached as no bind mounts', async () => {
    const inspect = vi.fn(stalled);
    mockDockerApi.getContainer.mockReturnValue({ inspect });
    vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
    vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue('drydock');

    await expectStalled(trigger.ensureHostToContainerBindMountsLoaded(container));
    inspect.mockResolvedValue({ HostConfig: { Binds: ['/host:/drydock'] } });
    await trigger.ensureHostToContainerBindMountsLoaded(container);

    expect(trigger.mapComposePathToContainerBindMount('/host/compose.yml')).toBe(
      '/drydock/compose.yml',
    );
  });

  test('a stalled inspect of the pulled image stops the compatibility check', async () => {
    mockDockerApi.getImage.mockReturnValue({ inspect: stalled });

    await expectStalled(
      trigger.verifyPulledImageCompatibility(mockDockerApi, 'nginx:2', mockLog, {
        requireLocalImage: true,
      }),
    );
  });

  test('stalled daemon info does not skip the architecture check', async () => {
    mockDockerApi.getImage.mockReturnValue({
      inspect: () => Promise.resolve({ Architecture: 'arm64' }),
    });

    await expectStalled(
      trigger.verifyPulledImageCompatibility(
        { ...mockDockerApi, info: stalled },
        'nginx:2',
        mockLog,
      ),
      `Daemon info ${STALLED}`,
    );
  });
});

describe('compose restore after the old container is gone', () => {
  test('pins by image ID when the original reference cannot be read in time', async () => {
    mockDockerApi.getImage.mockReturnValue({ inspect: stalled });
    mockDockerApi.info = stalled;
    const recreate = vi.spyOn(Docker.prototype, 'recreateContainer').mockResolvedValue(undefined);

    const restore = trigger.attemptRollbackRestoreOldContainer(
      mockDockerApi,
      { Id: 'old', Image: 'sha256:old' },
      'nginx:1.0.0',
      { name: 'web' },
      mockLog,
      new Error('exited'),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await restore;

    expect(recreate.mock.calls[0][6]).toMatchObject({ targetImageId: 'sha256:old' });
  });
});

describe('compose file sync', () => {
  test('a stalled bind mount inspect keeps the unmapped path, as a failed one does', async () => {
    const log = logger();
    const run = syncComposeFileTag({
      dockerApi: { getContainer: () => ({ inspect: stalled }) },
      labels: {
        'com.docker.compose.project.config_files': '/srv/compose.yml',
        'com.docker.compose.service': 'web',
      },
      imageLabels: {},
      newImage: 'nginx:2',
      selfContainerIdentifier: 'drydock',
      logContainer: log,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await run;

    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining(STALLED));
  });

  test('the deadline error is told apart from a gateway answer', () => {
    expect(new DockerReadTimeoutError('slow').statusCode).toBe(504);
  });
});
