import type { Readable } from 'node:stream';
import { createPullStream, openPullStream, pullResponseCases } from '../../../test/pull-stream.js';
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

function createStreamingDockerApi(stream: Readable) {
  return { pull: vi.fn().mockResolvedValue(stream) };
}

test.each(pullResponseCases())('a pull handles $name', async ({ open, error }) => {
  const stream = open();
  const logContainer = createMockLog('info', 'warn', 'debug');
  const pull = docker.pullImage(createStreamingDockerApi(stream), undefined, 'a/b:1', logContainer);

  if (error) {
    await expect(pull).rejects.toThrow(error);
    expect(stream.destroyed).toBe(true);
    expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining(error));
    expect(logContainer.info).not.toHaveBeenCalledWith('Image a/b:1 pulled with success');
  } else {
    await expect(pull).resolves.toBeUndefined();
    expect(logContainer.info).toHaveBeenCalledWith('Image a/b:1 pulled with success');
    expect(logContainer.debug).toHaveBeenCalledWith('Pull progress for a/b:1: Pull complete');
  }
  expect(getPullPacingState('docker.io').active).toBe(0);
});

test('a split GHCR rate limit message waits 1ms, not the fallback backoff', async () => {
  vi.useFakeTimers();
  try {
    const { open } = pullResponseCases().find(({ name }) => name.startsWith('a multibyte')) as {
      open: () => Readable;
    };
    const logContainer = createMockLog('info', 'warn', 'debug');

    await expect(
      docker.pullImage(createStreamingDockerApi(open()), undefined, 'a/b:1', logContainer),
    ).rejects.toThrow('toomanyrequests');

    expect(getPullPacingState('docker.io').blockedUntil).toBe(Date.now() + 1);
  } finally {
    vi.useRealTimers();
  }
});

test('the failed stream is destroyed before the next pull gets the slot', async () => {
  docker.configuration = { ...configurationValid, pullconcurrency: 1 };
  const first = openPullStream('{"error":"denied"}\n');
  let firstDestroyedAtSecondPull: boolean | undefined;
  const second = {
    pull: vi.fn(async () => {
      firstDestroyedAtSecondPull = first.destroyed;
      return createPullStream();
    }),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  const failed = expect(
    docker.pullImage(createStreamingDockerApi(first), undefined, 'a/b:1', logContainer),
  ).rejects.toThrow('denied');
  await docker.pullImage(second, undefined, 'a/c:1', logContainer);

  await failed;
  expect(firstDestroyedAtSecondPull).toBe(true);
});
