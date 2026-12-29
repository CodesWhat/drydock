import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import { syncComposeFileTag } from '../docker/compose-file-sync.js';
import Docker from '../docker/Docker.js';
import { DockerReadTimeoutError } from '../docker/docker-read-deadline.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  makeDockerContainerHandle,
  setupDockercomposeTestContext,
} from './Dockercompose.test.helpers.js';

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

describe('compose reads that decide an update', () => {
  test('a stalled inline config read fails the refresh with the old container kept', async () => {
    const container = makeContainer({ id: 'old-id', name: 'nginx' });
    trigger.configuration.dryrun = false;
    mockDockerApi.getContainer.mockReturnValue({
      ...makeDockerContainerHandle({ id: 'old-id', name: 'nginx' }),
      getArchive: stalled,
    });
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'inspectContainer').mockResolvedValue({
      Id: 'old-id',
      Name: '/nginx',
      Config: { Image: 'nginx:1.0.0', Env: [], Labels: {} },
      HostConfig: {},
      NetworkSettings: { Networks: {} },
      State: { Running: true },
    });
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: { nginx: { configs: [{ source: 'app', target: '/etc/app.conf' }] } },
      configs: { app: { content: 'x' } },
    });
    const remove = vi.spyOn(Docker.prototype, 'stopAndRemoveContainer');

    await expectStalled(
      trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container),
    );
    expect(remove).not.toHaveBeenCalled();
  });

  const preflight = (second: Record<string, unknown>) => {
    mockDockerApi.getImage.mockReturnValue({ inspect: stalled });
    vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
    vi.spyOn(trigger, 'resolveRegistryManager').mockReturnValue(getState().registry.hub);
    vi.spyOn(trigger, 'getPullAuthForReference').mockResolvedValue({});
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    const compatibility = vi
      .spyOn(trigger, 'verifyPulledImageCompatibility')
      .mockResolvedValue(undefined);
    const mapping = (name: string, extra = {}) => ({
      service: 'web',
      container: { ...makeContainer({ name, id: name }), ...extra },
    });
    const run = trigger.buildComposeFileOnceRuntimeContextByService([
      mapping('web-1'),
      mapping('web-2', second),
    ]);
    return { run, compatibility };
  };

  test('the shared preflight fails when only a later replica is held to a digest', async () => {
    const { run, compatibility } = preflight({
      dispatchedDigest: { digest: `sha256:${'a'.repeat(64)}` },
    });

    await expectStalled(run);
    expect(compatibility).not.toHaveBeenCalled();
  });

  test('the shared preflight goes on when no replica is held to a digest', async () => {
    const { run, compatibility } = preflight({});
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(run).resolves.toHaveProperty('size', 1);
    expect(compatibility).toHaveBeenCalledOnce();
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
  test('a stalled bind mount inspect skips the sync rather than guess the path', async () => {
    const log = logger();
    const read = vi.spyOn(fs, 'readFile');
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

    await expect(run).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(STALLED));
    expect(read).not.toHaveBeenCalled();
  });

  test('the deadline error is told apart from a gateway answer', () => {
    expect(new DockerReadTimeoutError('slow').statusCode).toBe(504);
  });
});

describe('the image check of a compose replacement', () => {
  const verify = (inspect: () => Promise<unknown>) =>
    trigger.assertReplacementContainerImage(
      { inspect },
      'sha256:pulled',
      'nginx:2',
      { name: 'web' },
      mockLog,
      false,
    );
  const pulled = () => Promise.resolve({ Image: 'sha256:pulled' });

  test('asks once more after an inspect that never answers', async () => {
    const inspect = vi.fn(pulled).mockImplementationOnce(stalled);
    const run = verify(inspect);

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(run).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  test('refuses the replacement when neither inspect answers', async () => {
    const inspect = vi.fn(stalled);
    const refused = expect(verify(inspect)).rejects.toThrow(
      `Inspect of recreated container web ${STALLED}`,
    );

    await vi.advanceTimersByTimeAsync(60_000);

    await refused;
    expect(inspect).toHaveBeenCalledTimes(2);
  });
});
