import { Readable } from 'node:stream';
import {
  configurationValid,
  createMockLog,
  docker,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import { getPullPacingState, resetPullPacing } from './pull-pacing.js';

registerCommonDockerBeforeEach();

beforeEach(() => {
  resetPullPacing();
  (docker.pullImage as unknown as { mockRestore?: () => void }).mockRestore?.();
});

afterEach(() => {
  resetPullPacing();
  docker.configuration = { ...configurationValid };
});

async function createStreamingDockerApi(events: unknown[]) {
  const { default: Dockerode } = await vi.importActual<typeof import('dockerode')>('dockerode');
  const { modem } = new Dockerode({ socketPath: '/var/run/docker.sock' });
  const stream = Readable.from(events.map((event) => `${JSON.stringify(event)}\r\n`));
  return { pull: vi.fn().mockResolvedValue(stream), modem };
}

function expectPullFailed(logContainer, message: string) {
  expect(logContainer.warn).toHaveBeenCalledWith(`Error when pulling image a/b:1 (${message})`);
  expect(logContainer.info).not.toHaveBeenCalledWith('Image a/b:1 pulled with success');
}

test('a terminal error in a real progress stream rejects the pull', async () => {
  const dockerApi = await createStreamingDockerApi([
    { status: 'Pulling from a/b', id: '1' },
    { errorDetail: { message: 'manifest unknown' }, error: 'manifest unknown' },
  ]);
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer)).rejects.toThrow(
    'manifest unknown',
  );
  expectPullFailed(logContainer, 'manifest unknown');
  expect(getPullPacingState('docker.io')).toMatchObject({ active: 0, blockedUntil: undefined });
});

test('a progress event error rejects without waiting for the stream to end', async () => {
  const dockerApi = {
    pull: vi.fn().mockResolvedValue({}),
    modem: {
      followProgress: vi.fn((_stream, _done, onProgress) => {
        onProgress({ error: 'unexpected EOF' });
        onProgress({ status: 'late' });
      }),
    },
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer)).rejects.toThrow(
    'unexpected EOF',
  );
  expectPullFailed(logContainer, 'unexpected EOF');
});

test('an error found only in the pull output rejects the pull', async () => {
  const dockerApi = {
    pull: vi.fn().mockResolvedValue({}),
    modem: {
      followProgress: vi.fn((_stream, done) => done(null, [{ error: 'no space left on device' }])),
    },
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer)).rejects.toThrow(
    'no space left on device',
  );
  expectPullFailed(logContainer, 'no space left on device');
});

test('a toomanyrequests stream error backs off the registry', async () => {
  const dockerApi = await createStreamingDockerApi([
    { error: 'toomanyrequests: retry-after: 30s, allowed: 44000/minute' },
  ]);
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer)).rejects.toThrow(
    'toomanyrequests',
  );
  expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('throttled image pulls'));
  expect(getPullPacingState('docker.io').blockedUntil).toBeGreaterThan(Date.now());
});
