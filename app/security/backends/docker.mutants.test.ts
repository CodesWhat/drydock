import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createPullStream } from '../../test/pull-stream.js';
import { createDockerScannerBackend } from './docker.js';

const DIGEST = 'a'.repeat(64);
const PINNED_IMAGE = `registry.example.com/security/trivy@sha256:${DIGEST}`;

const runOptions = {
  image: PINNED_IMAGE,
  args: ['image', 'alpine:3.20'],
  timeoutMs: 1_000,
  maxOutputBytes: 1024,
};

type HarnessOptions = {
  cacheDir?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  logsStdout?: string;
  logs?: () => Promise<unknown>;
  streamEndsOnDemux?: boolean;
  wait?: () => Promise<{ StatusCode?: number }>;
  inspected?: Record<string, unknown>;
};

function createHarness(options: HarnessOptions = {}) {
  const stream = new EventEmitter();
  const container = {
    logs: vi.fn(options.logs || (async () => new EventEmitter())),
    attach: vi.fn(async () => stream as unknown),
    start: vi.fn(async () => undefined as unknown),
    wait: vi.fn(options.wait || (async () => ({ StatusCode: options.exitCode ?? 0 }))),
    stop: vi.fn(async () => undefined),
    kill: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    inspect: vi.fn(async () => ({ State: { OOMKilled: false } })),
  };
  const createContainer = vi.fn(async (_config: Record<string, unknown>) => container);
  const inspect = vi.fn(async () => options.inspected ?? { RepoDigests: [PINNED_IMAGE] });
  const pull = vi.fn((_image, _options, callback) => callback(null, createPullStream()));
  const demuxStream = vi.fn((source, stdout, stderr) => {
    if (source === stream) {
      if (options.stdout) stdout.write(Buffer.from(options.stdout));
      if (options.stderr) stderr.write(Buffer.from(options.stderr));
      if (options.streamEndsOnDemux !== false) queueMicrotask(() => stream.emit('end'));
      return;
    }
    const logsOut = options.logsStdout ?? options.stdout;
    if (logsOut) stdout.write(Buffer.from(logsOut));
    if (options.stderr) stderr.write(Buffer.from(options.stderr));
    queueMicrotask(() => source.emit?.('end'));
  });
  const client = {
    createContainer,
    getImage: vi.fn(() => ({ inspect })),
    modem: { demuxStream },
    pull,
  };
  const backend = createDockerScannerBackend({
    client: client as never,
    cacheDir: options.cacheDir ?? '/var/lib/drydock/scanner-cache/trivy',
  });
  return { backend, client, container, createContainer, inspect, pull, stream };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('pinned worker image reference', () => {
  test.each([
    ['trailing characters after the digest', `registry.example.com/trivy@sha256:${DIGEST}tail`],
    ['an extra hex digit', `registry.example.com/trivy@sha256:${DIGEST}f`],
    ['whitespace inside the name', `bad name@sha256:${DIGEST}`],
    ['a leading line', `junk\nregistry.example.com/trivy@sha256:${DIGEST}`],
    ['a trailing newline', `registry.example.com/trivy@sha256:${DIGEST}\n`],
  ])('is refused with %s', async (_label, image) => {
    const { backend, createContainer, pull } = createHarness();

    await expect(backend.run({ ...runOptions, image })).rejects.toThrow(
      'must be pinned by sha256 digest',
    );
    await expect(backend.pullImage(image)).rejects.toThrow('must be pinned by sha256 digest');
    await expect(backend.inspectImage(image)).rejects.toThrow('must be pinned by sha256 digest');
    expect(createContainer).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
  });
});

describe('cache directory', () => {
  test('a volume reference must be exactly volume:<name>', () => {
    const { client } = createHarness();

    for (const cacheDir of ['volume:abc/def', 'volume:abc def', `volume:${'a'.repeat(129)}`]) {
      expect(() => createDockerScannerBackend({ client: client as never, cacheDir })).toThrow(
        'safe absolute provider cache directory',
      );
    }
  });

  test('an absolute path that merely contains volume: is a bind mount', async () => {
    const { backend, createContainer } = createHarness({ cacheDir: '/srv/volume:cache' });

    await backend.run(runOptions);

    const config = createContainer.mock.calls[0][0] as {
      HostConfig: { Mounts: Array<Record<string, unknown>> };
    };
    expect(config.HostConfig.Mounts[0]).toMatchObject({
      Type: 'bind',
      Source: '/srv/volume:cache',
    });
  });
});

describe('run option bounds', () => {
  test('accepts exactly the maximum number of arguments and refuses one more', async () => {
    const { backend } = createHarness();

    await expect(
      backend.run({ ...runOptions, args: Array.from({ length: 256 }, () => 'a') }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      backend.run({ ...runOptions, args: Array.from({ length: 257 }, () => 'a') }),
    ).rejects.toThrow('args must contain between 1 and 256 entries');
  });

  test('bounds an argument by its bytes, not its characters', async () => {
    const { backend } = createHarness();

    await expect(
      backend.run({ ...runOptions, args: ['x'.repeat(64 * 1024)] }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(backend.run({ ...runOptions, args: ['x'.repeat(64 * 1024 + 1)] })).rejects.toThrow(
      'bounded strings',
    );
    await expect(backend.run({ ...runOptions, args: ['é'.repeat(32 * 1024 + 1)] })).rejects.toThrow(
      'bounded strings',
    );
  });

  test('accepts exactly the maximum number of environment entries and refuses one more', async () => {
    const { backend } = createHarness();
    const env = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`VAR_${index}`, 'v']));

    await expect(backend.run({ ...runOptions, env: env(128) })).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(backend.run({ ...runOptions, env: env(129) })).rejects.toThrow(
      'env must contain at most 128 entries',
    );
  });

  test.each([
    ['a null byte', 'x\0y'],
    ['a non-string', 5],
  ])('refuses an environment value with %s', async (_label, value) => {
    const { backend, createContainer } = createHarness();

    await expect(backend.run({ ...runOptions, env: { A: value as never } })).rejects.toThrow(
      'Invalid environment variable value for A',
    );
    expect(createContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['a null byte', { username: 'bot\0' }, 'username'],
    ['a non-string', { password: 5 }, 'password'],
  ])('refuses registry auth with %s', async (_label, auth, key) => {
    const { backend, pull } = createHarness();

    await expect(backend.pullImage(PINNED_IMAGE, auth as never)).rejects.toThrow(
      `Registry auth ${key} must be a string without null bytes`,
    );
    expect(pull).not.toHaveBeenCalled();
  });

  test('pullImage names timeoutMs when it is not a positive integer', async () => {
    const { backend } = createHarness();

    await expect(backend.pullImage(PINNED_IMAGE, undefined, 0)).rejects.toThrow(
      'timeoutMs must be a positive integer',
    );
  });

  test('refuses to build a backend without a client', () => {
    expect(() => createDockerScannerBackend(undefined as never)).toThrow(
      'Docker scanner backend requires a client',
    );
  });
});

describe('output limits and truncation', () => {
  test('output of exactly the cap is accepted', async () => {
    const { backend } = createHarness({ stdout: 'x'.repeat(10) });

    await expect(backend.run({ ...runOptions, maxOutputBytes: 10 })).resolves.toMatchObject({
      stdout: 'x'.repeat(10),
    });
  });

  test('an attach stream over the cap fails the scan even when the logs would fit', async () => {
    const { backend, container } = createHarness({
      stdout: 'x'.repeat(64),
      logsStdout: 'ok',
    });

    await expect(backend.run({ ...runOptions, maxOutputBytes: 10 })).rejects.toThrow(
      'Scanner worker output exceeded 10 bytes',
    );
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  const failingLogs = async () => {
    throw new Error('logs unavailable');
  };
  const slowWait = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { StatusCode: 0 };
  };

  test('line-delimited output with a cut-off last line is truncated, not complete', async () => {
    const { backend } = createHarness({
      stdout: '{"a":1}\n{"b":',
      logs: failingLogs,
      wait: slowWait,
    });

    await expect(backend.run(runOptions)).rejects.toThrow(/attach stream closed/);
  });

  test('output that is only whitespace is truncated', async () => {
    const { backend } = createHarness({ stdout: ' \n ', logs: failingLogs, wait: slowWait });

    await expect(backend.run(runOptions)).rejects.toThrow(/attach stream closed/);
  });

  test('a stream that had not closed when the worker exited keeps its attach output', async () => {
    const holder: { stream?: EventEmitter } = {};
    const harness = createHarness({
      stdout: '{"matches":[',
      streamEndsOnDemux: false,
      logs: failingLogs,
      wait: async () => {
        setTimeout(() => holder.stream?.emit('end'), 5);
        return { StatusCode: 0 };
      },
    });
    holder.stream = harness.stream;

    await expect(harness.backend.run(runOptions)).resolves.toMatchObject({
      stdout: '{"matches":[',
    });
  });

  test('a stream with no event hooks cannot be shown to have closed early', async () => {
    const harness = createHarness({ logs: failingLogs });
    harness.container.attach.mockResolvedValueOnce({} as never);
    harness.client.modem.demuxStream.mockImplementationOnce((_source, out) => {
      out.write(Buffer.from('{"matches":['));
    });

    await expect(harness.backend.run(runOptions)).resolves.toMatchObject({
      stdout: '{"matches":[',
    });
  });
});

describe('failure handling', () => {
  test('a non-zero exit reports the trimmed stderr', async () => {
    const { backend } = createHarness({ exitCode: 2, stderr: 'oops\n' });

    await expect(backend.run(runOptions)).rejects.toMatchObject({
      message: 'Scanner worker exited with status 2: oops',
    });
  });

  test('a plain failure leaves the worker to be removed once and never stops or inspects it', async () => {
    const { backend, container } = createHarness({ exitCode: 2 });

    await expect(backend.run(runOptions)).rejects.toThrow('exited with status 2');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.inspect).not.toHaveBeenCalled();
    expect(container.stop).not.toHaveBeenCalled();
    expect(container.kill).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  test('a synchronous createContainer failure is the error that comes back', async () => {
    const { backend, createContainer } = createHarness();
    createContainer.mockImplementationOnce(() => {
      throw new Error('sync create failure');
    });

    await expect(backend.run(runOptions)).rejects.toThrow('sync create failure');
  });

  test('an image inspect that rejects with nothing is rethrown as it came', async () => {
    const { backend, inspect, pull } = createHarness();
    inspect.mockRejectedValueOnce(null as never);

    await expect(backend.run(runOptions)).rejects.toBeNull();
    expect(pull).not.toHaveBeenCalled();
  });

  test('a start that rejects with nothing does not stop the worker', async () => {
    const { backend, container } = createHarness();
    container.start.mockImplementationOnce(() => Promise.reject(undefined));

    await expect(backend.run(runOptions)).rejects.toBeUndefined();
    expect(container.stop).not.toHaveBeenCalled();
  });

  test('a failure that is not the abort does not stop the worker, even after an abort fired', async () => {
    const controller = new AbortController();
    const { backend, container } = createHarness({
      wait: async () => {
        controller.abort(new Error('cancelled late'));
        return {};
      },
    });

    await expect(backend.run({ ...runOptions, signal: controller.signal })).rejects.toThrow(
      'invalid exit status',
    );
    expect(container.stop).not.toHaveBeenCalled();
  });

  test('an already-aborted run touches nothing', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled early'));
    const { backend, client, createContainer } = createHarness();

    await expect(backend.run({ ...runOptions, signal: controller.signal })).rejects.toThrow(
      'cancelled early',
    );
    expect(client.getImage).not.toHaveBeenCalled();
    expect(createContainer).not.toHaveBeenCalled();
  });

  test('an abort with a non-Error reason becomes an AbortError and the listener is cleaned up', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const { backend, container } = createHarness();
    container.start.mockImplementationOnce(() => {
      queueMicrotask(() => controller.abort('cancelled'));
      return new Promise(() => undefined);
    });

    await expect(backend.run({ ...runOptions, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Scanner worker aborted',
    });

    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
  });

  test('a run whose image preparation used the whole budget times out before creating a worker', async () => {
    vi.useFakeTimers();
    const { backend, inspect, createContainer } = createHarness();
    inspect.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 1_000);
      return {};
    });

    await expect(backend.run({ ...runOptions, timeoutMs: 1_000 })).rejects.toThrow(
      'Scanner worker timed out after 1000ms',
    );
    expect(createContainer).not.toHaveBeenCalled();
  });

  test('no timer is left running after a run or a pull', async () => {
    vi.useFakeTimers();
    const { backend } = createHarness();

    await backend.run(runOptions);
    expect(vi.getTimerCount()).toBe(0);

    await backend.pullImage(PINNED_IMAGE);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('inspectImage', () => {
  test('omits an id and a version that are missing, empty or not strings', async () => {
    for (const inspected of [
      { RepoDigests: [PINNED_IMAGE] },
      { Id: '', Config: {} },
      { Id: 123, Config: { Labels: {} } },
      { Config: { Labels: { 'org.opencontainers.image.version': '' } } },
      { Config: { Labels: { 'org.opencontainers.image.version': 5 } } },
    ]) {
      const { backend } = createHarness({ inspected });

      await expect(backend.inspectImage(PINNED_IMAGE)).resolves.toStrictEqual({
        image: PINNED_IMAGE,
        digest: `sha256:${DIGEST}`,
      });
    }
  });

  test('returns the id and version when both are present', async () => {
    const { backend } = createHarness({
      inspected: {
        Id: `sha256:${'b'.repeat(64)}`,
        Config: { Labels: { 'org.opencontainers.image.version': '0.70.0' } },
      },
    });

    await expect(backend.inspectImage(PINNED_IMAGE)).resolves.toStrictEqual({
      image: PINNED_IMAGE,
      id: `sha256:${'b'.repeat(64)}`,
      digest: `sha256:${DIGEST}`,
      version: '0.70.0',
    });
  });
});

describe('input archive copy', () => {
  function createArchiveBackend() {
    const harness = createHarness({ stdout: '{}' });
    const container = harness.container as typeof harness.container & {
      putArchive: ReturnType<typeof vi.fn>;
    };
    container.putArchive = vi.fn(async () => undefined);
    const client = {
      ...harness.client,
      createVolume: vi.fn(async () => undefined),
      getVolume: vi.fn(() => ({ remove: vi.fn(async () => undefined) })),
      listContainers: vi.fn(async () => []),
      getContainer: vi.fn(() => ({ remove: vi.fn(async () => undefined) })),
    };
    const backend = createDockerScannerBackend({
      client: client as never,
      cacheDir: '/var/lib/drydock/scanner-cache/trivy',
      hardening: { scratchTarget: '/scratch' },
    });
    return { ...harness, backend, container };
  }

  const stageOptions = {
    image: PINNED_IMAGE,
    scanId: 'scan-1',
    target: '/scratch',
    timeoutMs: 1_000,
  };

  test('a missing host file is reported as a failed copy and uploads nothing', async () => {
    const { backend, container } = createArchiveBackend();

    await expect(
      backend.stageInput({
        ...stageOptions,
        archive: {
          hostPath: '/nonexistent-drydock-test-dir/local-image.tar',
          fileName: 'local-image.tar',
        },
      }),
    ).rejects.toThrow(
      /^Could not copy the exported image into the scanner worker \(ENOENT[^)]*\)\. The copy uses PUT \/containers\/\{id\}\/archive/,
    );
    expect(container.putArchive).not.toHaveBeenCalled();
    expect(container.start).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('cancelling while the host file is still being sized leaves no stream to destroy', async () => {
    const { backend } = createArchiveBackend();
    let failStat: ((error: Error) => void) | undefined;
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failStat = reject;
        }),
    );
    const controller = new AbortController();
    const abortError = Object.assign(new Error('scan cancelled'), { name: 'AbortError' });

    const run = backend.stageInput({
      ...stageOptions,
      signal: controller.signal,
      archive: { hostPath: '/tmp/drydock-test-local-image.tar', fileName: 'local-image.tar' },
    });
    await vi.waitFor(() => expect(statSpy).toHaveBeenCalled());
    controller.abort(abortError);

    await expect(run).rejects.toBe(abortError);
    failStat?.(new Error('stat interrupted'));
    await new Promise((resolve) => setImmediate(resolve));
    statSpy.mockRestore();
  });
});

describe('stream failures', () => {
  test('an attach stream error ends the run with that error', async () => {
    const harness = createHarness({ streamEndsOnDemux: false });
    harness.client.modem.demuxStream.mockImplementation(() => {
      queueMicrotask(() => harness.stream.emit('error', new Error('socket hang up')));
    });

    await expect(harness.backend.run(runOptions)).rejects.toThrow('socket hang up');
  });

  test('an attach stream error that is not an Error is wrapped in one', async () => {
    const harness = createHarness({ streamEndsOnDemux: false });
    harness.client.modem.demuxStream.mockImplementation(() => {
      queueMicrotask(() => harness.stream.emit('error', 'plain failure'));
    });

    const error = await harness.backend.run(runOptions).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('plain failure');
  });

  test('a logs stream error falls back to the output seen on the attach stream', async () => {
    const harness = createHarness({ logs: async () => new EventEmitter() });
    harness.client.modem.demuxStream.mockImplementation(
      (source: EventEmitter, stdout: NodeJS.WritableStream) => {
        if (source === harness.stream) {
          stdout.write(Buffer.from('{"from":"attach"}'));
          queueMicrotask(() => source.emit('end'));
          return;
        }
        queueMicrotask(() => source.emit('error', new Error('logs cut')));
      },
    );

    await expect(harness.backend.run(runOptions)).resolves.toMatchObject({
      exitCode: 0,
      stdout: '{"from":"attach"}',
    });
  });
});

describe('scan input names', () => {
  function createStageBackend() {
    const { client } = createHarness();
    const volumeRemove = vi.fn(async () => undefined);
    const stageClient = {
      ...client,
      createVolume: vi.fn(async () => undefined),
      getVolume: vi.fn(() => ({ remove: volumeRemove })),
      listContainers: vi.fn(async () => [] as Array<{ Id: string; Created?: number }>),
      getContainer: vi.fn((_id: string) => ({ remove: vi.fn(async () => undefined) })),
      listVolumes: vi.fn(async () => ({
        Volumes: [] as Array<{
          Name: string;
          Labels: Record<string, string>;
          CreatedAt: string;
        }>,
      })),
    };
    const backend = createDockerScannerBackend({
      client: stageClient as never,
      cacheDir: '/var/lib/drydock/scanner-cache/trivy',
    });
    return { backend, client: stageClient, volumeRemove };
  }

  const stageOptions = {
    image: PINNED_IMAGE,
    scanId: 'scan-1',
    archive: { hostPath: '/tmp/drydock-test-local-image.tar', fileName: 'local-image.tar' },
    target: '/scratch',
    timeoutMs: 1_000,
  };

  test.each([
    ['a path after a plain start', 'scan-1/../x'],
    ['a space', 'scan 1'],
    ['more than 64 characters', 'a'.repeat(65)],
  ])('refuses a scan id with %s', async (_label, scanId) => {
    const { backend, client } = createStageBackend();

    await expect(backend.removeInput(scanId)).rejects.toThrow('scanId must be a plain identifier');
    expect(client.listContainers).not.toHaveBeenCalled();
    expect(client.getVolume).not.toHaveBeenCalled();
  });

  test.each([
    ['a path after a plain start', 'image.tar/../../x'],
    ['a space', 'local image.tar'],
    ['more than 100 characters', 'a'.repeat(101)],
  ])('refuses an archive file name with %s', async (_label, fileName) => {
    const { backend, client } = createStageBackend();

    await expect(
      backend.stageInput({ ...stageOptions, archive: { ...stageOptions.archive, fileName } }),
    ).rejects.toThrow('archive.fileName must be a plain file name');
    expect(client.createVolume).not.toHaveBeenCalled();
  });

  test('a removal that rejects with nothing is rethrown as it came', async () => {
    const { backend, volumeRemove } = createStageBackend();
    volumeRemove.mockImplementationOnce(() => Promise.reject(undefined));

    await expect(backend.removeInput('scan-1')).rejects.toBeUndefined();
  });

  test('an already cancelled stage never calls Docker, so it removes no volume', async () => {
    const { backend, client } = createStageBackend();
    const controller = new AbortController();
    controller.abort('cancelled');

    await expect(
      backend.stageInput({ ...stageOptions, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'Scanner worker aborted' });

    expect(client.getImage).not.toHaveBeenCalled();
    expect(client.listContainers).not.toHaveBeenCalled();
    expect(client.getVolume).not.toHaveBeenCalled();
  });

  describe('reaping', () => {
    const NOW = Date.parse('2026-12-14T12:00:00Z');
    const HOUR = 60 * 60 * 1000;

    test('force-removes a stale container together with its anonymous volumes', async () => {
      const { backend, client } = createStageBackend();
      const remove = vi.fn(async () => undefined);
      client.listContainers.mockResolvedValueOnce([
        {
          Id: 'stale',
          Created: (NOW - 3 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'a' },
        },
      ] as never);
      client.getContainer.mockReturnValueOnce({ remove });

      await expect(backend.reapStaleInputs(2 * HOUR, NOW)).resolves.toEqual({
        containers: 1,
        volumes: 0,
      });
      expect(remove).toHaveBeenCalledWith({ force: true, v: true });
    });

    test('keeps a container and a volume that are exactly as old as the threshold', async () => {
      const { backend, client } = createStageBackend();
      client.listContainers.mockResolvedValueOnce([
        {
          Id: 'boundary',
          Created: (NOW - 2 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'a' },
        },
      ] as never);
      client.listVolumes.mockResolvedValueOnce({
        Volumes: [
          {
            Name: 'drydock-scan-input-a',
            Labels: { 'dd.scan-input': 'a' },
            CreatedAt: new Date(NOW - 2 * HOUR).toISOString(),
          },
        ],
      });

      await expect(backend.reapStaleInputs(2 * HOUR, NOW)).resolves.toEqual({
        containers: 0,
        volumes: 0,
      });
      expect(client.getContainer).not.toHaveBeenCalled();
      expect(client.getVolume).not.toHaveBeenCalled();
    });
  });
});
