import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPullStream, openPullStream, pullResponseCases } from '../../test/pull-stream.js';
import { createDockerScannerBackend, type DockerScannerRegistryAuth } from './docker.js';

const PINNED_IMAGE = `registry.example.com/security/trivy@sha256:${'a'.repeat(64)}`;

type HarnessOptions = {
  exitCode?: number;
  inspect?: Record<string, unknown>;
  stdout?: string;
  stderr?: string;
  logsStdout?: string;
  logsStderr?: string;
  logs?: () => Promise<unknown>;
  streamEndsOnDemux?: boolean;
  wait?: () => Promise<{ StatusCode: number }>;
  containerInspect?: () => Promise<unknown>;
  hardening?: { scratchTarget?: string };
  putArchive?: (stream: Readable, options: { path: string }) => Promise<unknown>;
  containers?: Array<{
    Id: string;
    Created?: number;
    Labels?: Record<string, string> | null;
  }>;
  volumeUsers?: Array<{ Id: string }>;
  volumes?: Array<{
    Name: string;
    Labels?: Record<string, string> | null;
    CreatedAt?: string;
  }>;
};

function createHarness(options: HarnessOptions = {}) {
  const stream = new EventEmitter();
  const logsStream = new EventEmitter();
  const container = {
    logs: vi.fn<(opts: { abortSignal?: AbortSignal }) => Promise<unknown>>(
      options.logs || (async () => logsStream),
    ),
    attach: vi.fn(async () => stream),
    start: vi.fn(async () => undefined),
    wait: vi.fn(options.wait || (async () => ({ StatusCode: options.exitCode ?? 0 }))),
    stop: vi.fn(async () => undefined),
    kill: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    inspect: vi.fn(options.containerInspect || (async () => ({ State: { OOMKilled: false } }))),
    putArchive: vi.fn(options.putArchive || (async () => undefined)),
  };
  const createContainer = vi.fn(async (_config: Record<string, unknown>) => container);
  const inspect = vi.fn(async () =>
    Promise.resolve(
      options.inspect || {
        Id: `sha256:${'b'.repeat(64)}`,
        RepoDigests: [`registry.example.com/security/trivy@sha256:${'a'.repeat(64)}`],
        Config: { Labels: { 'org.opencontainers.image.version': '0.70.0' } },
      },
    ),
  );
  const pull = vi.fn((_image, _pullOptions, callback) =>
    callback(null, createPullStream({ status: 'done' })),
  );
  const demuxStream = vi.fn((source, stdout, stderr) => {
    if (source === stream) {
      if (options.stdout) stdout.write(Buffer.from(options.stdout));
      if (options.stderr) stderr.write(Buffer.from(options.stderr));
      if (options.streamEndsOnDemux !== false) queueMicrotask(() => stream.emit('end'));
      return;
    }
    const logsOut = options.logsStdout ?? options.stdout;
    const logsErr = options.logsStderr ?? options.stderr;
    if (logsOut) stdout.write(Buffer.from(logsOut));
    if (logsErr) stderr.write(Buffer.from(logsErr));
    queueMicrotask(() => source.emit?.('end'));
  });
  const volumeRemove = vi.fn(async (_options: { force: boolean }) => undefined as unknown);
  const containerRemove = vi.fn(
    async (_options: { force: boolean; v: boolean }) => undefined as unknown,
  );
  const client = {
    createContainer,
    createVolume: vi.fn(async (_options: unknown) => undefined as unknown),
    getVolume: vi.fn((_name: string) => ({ remove: volumeRemove })),
    listVolumes: vi.fn(async (_options: unknown) => ({
      Volumes: (options.volumes ?? []) as Array<{
        Name: string;
        Labels?: Record<string, string> | null;
        CreatedAt?: string;
      }> | null,
    })),
    // The label filter finds leftovers for the reaper; the volume filter finds a volume's users.
    listContainers: vi.fn(async (listOptions: { filters: Record<string, string[]> }) =>
      listOptions.filters.volume ? (options.volumeUsers ?? []) : (options.containers ?? []),
    ),
    getContainer: vi.fn((_id: string) => ({ remove: containerRemove })),
    volumeRemove,
    containerRemove,
    getImage: vi.fn(() => ({ inspect })),
    modem: { demuxStream },
    pull,
  };
  const backend = createDockerScannerBackend({
    client,
    cacheDir: '/var/lib/drydock/scanner-cache/trivy',
    hardening: options.hardening,
  });

  return {
    backend,
    client,
    container,
    createContainer,
    demuxStream,
    inspect,
    pull,
    stream,
    logsStream,
  };
}

describe('createDockerScannerBackend', () => {
  describe('truncated attach stream', () => {
    const runOptions = {
      image: PINNED_IMAGE,
      args: ['image', 'alpine:3.20'],
      timeoutMs: 1_000,
      maxOutputBytes: 8 * 1024 * 1024,
    };

    test('returns the full logs payload when the attach stream closed early with partial output', async () => {
      const full = `{"matches":[${'"x",'.repeat(1_000_000)}"end"]}`;
      const { backend, container } = createHarness({
        stdout: '{"matches":["x","x',
        logsStdout: full,
        stderr: 'attach notice',
        logsStderr: 'logs notice',
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 0 };
        },
      });

      const result = await backend.run(runOptions);

      expect(result.stdout).toBe(full);
      expect(result.stderr).toBe('logs notice');
      expect(container.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        follow: true,
        abortSignal: expect.any(AbortSignal),
      });
      expect(container.logs.mock.invocationCallOrder[0]).toBeLessThan(
        container.remove.mock.invocationCallOrder[0],
      );
    });

    test('ignores a late error on the logs stream once the output is read', async () => {
      const logsSource = new EventEmitter();
      const { backend } = createHarness({
        stdout: 'partial',
        logsStdout: '{"matches":[]}',
        logs: async () => logsSource,
      });

      await expect(backend.run(runOptions)).resolves.toMatchObject({ stdout: '{"matches":[]}' });
      logsSource.emit('error', new Error('late logs error'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    test.each([
      ['a string', '{"matches":["a long', ' description"]}'],
      ['one of several documents', '{"id":1}\n{"name":"split', ' here"}'],
    ])('uses the attach output when the logs break %s across lines', async (_case, head, tail) => {
      const { backend } = createHarness({
        stdout: head + tail,
        logsStdout: `${head}\n${tail}\n`,
      });

      const result = await backend.run(runOptions);

      expect(result.stdout).toBe(head + tail);
    });

    test('keeps the logs output when the attach output is not JSON either', async () => {
      const { backend } = createHarness({ stdout: 'plain te', logsStdout: 'plain text' });

      expect((await backend.run(runOptions)).stdout).toBe('plain text');
    });

    test('applies the byte cap to logs output', async () => {
      const { backend, container } = createHarness({
        stdout: 'ok',
        logsStdout: 'x'.repeat(64),
      });

      await expect(backend.run({ ...runOptions, maxOutputBytes: 10 })).rejects.toThrow(
        'exceeded 10 bytes',
      );
      expect(container.remove).toHaveBeenCalled();
      expect(container.logs.mock.calls[0][0].abortSignal?.aborted).toBe(true);
    });

    test('throws a truncated-stream error when logs fail and the stream closed before exit', async () => {
      const { backend } = createHarness({
        stdout: '{"matches":["x',
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 0 };
        },
      });

      await expect(backend.run(runOptions)).rejects.toThrow(
        /attach stream closed before the scanner exited/,
      );
    });

    test('keeps complete attach output when logs fail and the stream closed before the wait response', async () => {
      const { backend } = createHarness({
        stdout: '{"matches":[]}',
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 0 };
        },
      });

      await expect(backend.run(runOptions)).resolves.toMatchObject({ stdout: '{"matches":[]}' });
    });

    test('treats empty attach output as truncated when logs fail and the stream closed early', async () => {
      const { backend } = createHarness({
        stdout: '',
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 0 };
        },
      });

      await expect(backend.run(runOptions)).rejects.toThrow(/attach stream closed/);
    });

    test('accepts line-delimited JSON attach output when logs fail', async () => {
      const { backend } = createHarness({
        stdout: '{"a":1}\n{"b":2}\n',
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 0 };
        },
      });

      await expect(backend.run(runOptions)).resolves.toMatchObject({ exitCode: 0 });
    });

    test('keeps the nonzero-exit diagnostics when logs fail and the stream closed early', async () => {
      const { backend } = createHarness({
        stdout: '{"matches":["x',
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { StatusCode: 2 };
        },
      });

      await expect(backend.run(runOptions)).rejects.not.toThrow(/attach stream closed/);
    });

    test('falls back to attach output when logs fail but the stream ended after exit', async () => {
      const holder: { stream?: EventEmitter } = {};
      const harness = createHarness({
        stdout: '{"matches":[]}',
        streamEndsOnDemux: false,
        logs: async () => {
          throw new Error('logs unavailable');
        },
        wait: async () => {
          setTimeout(() => holder.stream?.emit('end'), 5);
          return { StatusCode: 0 };
        },
      });
      holder.stream = harness.stream;

      await expect(harness.backend.run(runOptions)).resolves.toMatchObject({
        stdout: '{"matches":[]}',
      });
    });

    test('reports a timeout that happens while reading logs', async () => {
      const { backend } = createHarness({
        stdout: 'partial',
        logs: () => new Promise(() => undefined),
      });

      await expect(backend.run({ ...runOptions, timeoutMs: 50 })).rejects.toThrow(
        'timed out after 50ms',
      );
    });

    test('reports an abort that happens while reading logs', async () => {
      const controller = new AbortController();
      const { backend } = createHarness({
        stdout: 'partial',
        logs: () => {
          queueMicrotask(() => controller.abort(new Error('scan cancelled')));
          return new Promise(() => undefined);
        },
      });

      await expect(backend.run({ ...runOptions, signal: controller.signal })).rejects.toThrow(
        'scan cancelled',
      );
    });

    test('treats a stream without event hooks as ended after exit when logs fail', async () => {
      const { backend, container, client } = createHarness({
        stdout: '{"matches":[]}',
        logs: async () => {
          throw new Error('logs unavailable');
        },
      });
      container.attach.mockResolvedValueOnce({} as never);
      client.modem.demuxStream.mockImplementationOnce((_s, out) => {
        out.write(Buffer.from('{"matches":[]}'));
      });

      await expect(backend.run(runOptions)).resolves.toMatchObject({ stdout: '{"matches":[]}' });
    });
  });
  test('requires a Docker client', () => {
    expect(() =>
      createDockerScannerBackend({
        client: undefined as never,
        cacheDir: '/scanner-cache',
      }),
    ).toThrow('requires a client');
  });

  test.each(['scanner-cache', '/', '/bad\0cache', '/var/run/docker.sock'])(
    'rejects unsafe cache directory %j',
    (cacheDir) => {
      const { client } = createHarness();
      expect(() => createDockerScannerBackend({ client, cacheDir })).toThrow(
        'safe absolute provider cache directory',
      );
    },
  );

  test.each([
    { hardening: { cacheTarget: 'cache' }, message: 'cacheTarget' },
    { hardening: { cacheTarget: '/' }, message: 'cacheTarget' },
    { hardening: { cacheTarget: '/bad\0target' }, message: 'cacheTarget' },
    { hardening: { scratchTarget: 'scratch' }, message: 'scratchTarget' },
    { hardening: { scratchTarget: '/' }, message: 'scratchTarget' },
    { hardening: { cacheTarget: '/cache', scratchTarget: '/cache' }, message: 'scratchTarget' },
    { hardening: { memoryBytes: 1.5 }, message: 'memoryBytes' },
    { hardening: { pidsLimit: 0 }, message: 'pidsLimit' },
    { hardening: { tmpfsSizeBytes: -1 }, message: 'tmpfsSizeBytes' },
    { hardening: { networkMode: ' ' }, message: 'networkMode' },
    { hardening: { networkMode: 'bad\0network' }, message: 'networkMode' },
  ])('rejects invalid hardening option: $message', ({ hardening, message }) => {
    const { client } = createHarness();
    expect(() =>
      createDockerScannerBackend({
        client,
        cacheDir: '/scanner-cache',
        hardening,
      }),
    ).toThrow(message);
  });

  test('rejects unpinned worker image references', async () => {
    const { backend, pull, createContainer } = createHarness();

    await expect(backend.pullImage('aquasec/trivy:latest')).rejects.toThrow(
      'must be pinned by sha256 digest',
    );
    await expect(
      backend.run({
        image: 'aquasec/trivy:latest',
        args: ['image', 'alpine:3.20'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('must be pinned by sha256 digest');
    await expect(backend.inspectImage('aquasec/trivy:latest')).rejects.toThrow(
      'must be pinned by sha256 digest',
    );
    expect(pull).not.toHaveBeenCalled();
    expect(createContainer).not.toHaveBeenCalled();
  });

  test('pulls a pinned worker image and reads its progress stream with registry auth', async () => {
    const { backend, pull } = createHarness();
    const pullStream = createPullStream({ status: 'done' });
    const read = vi.spyOn(pullStream, 'on');
    pull.mockImplementationOnce((_image, _options, callback) => callback(null, pullStream));
    const auth = {
      username: 'scanner-user',
      password: 'scanner-token',
      serveraddress: 'registry.example.com',
    };

    await backend.pullImage(PINNED_IMAGE, auth);

    expect(pull).toHaveBeenCalledWith(PINNED_IMAGE, { authconfig: auth }, expect.any(Function));
    expect(read).toHaveBeenCalledWith('data', expect.any(Function));
    expect(pullStream.readableEnded).toBe(true);
  });

  test('single-flights concurrent pulls for the same pinned worker image', async () => {
    const { backend, pull } = createHarness();
    const pullStream = openPullStream();
    const read = vi.spyOn(pullStream, 'on');
    pull.mockImplementationOnce((_image, _options, callback) => callback(null, pullStream));

    const first = backend.pullImage(PINNED_IMAGE);
    const second = backend.pullImage(PINNED_IMAGE);
    await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
    pullStream.end();

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(read.mock.calls.filter(([event]) => event === 'data')).toHaveLength(1);
  });

  test('clears failed pull single-flight state so a later pull can retry', async () => {
    const { backend, pull } = createHarness();
    pull.mockImplementationOnce((_image, _options, callback) =>
      callback(null, createPullStream({ error: 'denied' })),
    );

    await expect(backend.pullImage(PINNED_IMAGE)).rejects.toThrow('denied');
    await expect(backend.pullImage(PINNED_IMAGE)).resolves.toBeUndefined();

    expect(pull).toHaveBeenCalledTimes(2);
  });

  test('reports Docker pull callback failures and missing progress streams', async () => {
    const pullFailure = createHarness();
    pullFailure.pull.mockImplementationOnce((_image, _options, callback) =>
      callback(new Error('pull failed')),
    );
    await expect(pullFailure.backend.pullImage(PINNED_IMAGE)).rejects.toThrow('pull failed');

    const missingStream = createHarness();
    missingStream.pull.mockImplementationOnce((_image, _options, callback) =>
      callback(null, undefined),
    );
    await expect(missingStream.backend.pullImage(PINNED_IMAGE)).rejects.toThrow(
      'no progress stream',
    );
  });

  test.each(pullResponseCases())('a worker image pull handles $name', async ({ open, error }) => {
    const { backend, pull } = createHarness();
    const pullStream = open();
    pull.mockImplementationOnce((_image, _options, callback) => callback(null, pullStream));

    if (error) {
      await expect(backend.pullImage(PINNED_IMAGE)).rejects.toThrow(error);
      expect(pullStream.destroyed).toBe(true);
      await expect(backend.pullImage(PINNED_IMAGE)).resolves.toBeUndefined();
    } else {
      await expect(backend.pullImage(PINNED_IMAGE)).resolves.toBeUndefined();
    }
  });

  test('destroys a silent pull stream when the pull times out', async () => {
    const { backend, pull } = createHarness();
    const pullStream = openPullStream();
    pull.mockImplementationOnce((_image, _options, callback) => callback(null, pullStream));

    await expect(backend.pullImage(PINNED_IMAGE, undefined, 10)).rejects.toThrow(
      'timed out after 10ms',
    );

    expect(pullStream.destroyed).toBe(true);
    // The reader lets go when the destroyed stream reports its close.
    await vi.waitFor(() => expect(pullStream.listenerCount('data')).toBe(0));
  });

  test('destroys a pull stream that arrives after the timeout without reading it', async () => {
    const { backend, pull } = createHarness();
    let deliver: ((error: Error | null, stream?: unknown) => void) | undefined;
    pull.mockImplementationOnce((_image, _options, callback) => {
      deliver = callback;
    });
    const pullStream = openPullStream();

    await expect(backend.pullImage(PINNED_IMAGE, undefined, 10)).rejects.toThrow(
      'timed out after 10ms',
    );
    deliver?.(null, pullStream);

    expect(pullStream.destroyed).toBe(true);
    expect(pullStream.listenerCount('data')).toBe(0);
  });

  test('reports a progress stream that cannot be read', async () => {
    const { backend, pull } = createHarness();
    pull.mockImplementationOnce((_image, _options, callback) =>
      callback(null, {
        on: () => {
          throw new Error('progress unavailable');
        },
      }),
    );

    await expect(backend.pullImage(PINNED_IMAGE)).rejects.toThrow('progress unavailable');
  });

  test('validates registry authentication without passing unknown fields', async () => {
    const { backend, pull } = createHarness();

    await expect(backend.pullImage(PINNED_IMAGE, { username: `bad\0user` })).rejects.toThrow(
      'without null bytes',
    );
    await backend.pullImage(PINNED_IMAGE, {
      username: 'safe',
      unknown: 'discarded',
    } as DockerScannerRegistryAuth & {
      unknown: string;
    });

    expect(pull).toHaveBeenLastCalledWith(
      PINNED_IMAGE,
      { authconfig: { username: 'safe' } },
      expect.any(Function),
    );
  });

  test('runs without a shell or socket bind and applies hardened defaults', async () => {
    const { backend, createContainer, container, pull } = createHarness({
      stdout: '{"matches":[]}',
      stderr: 'scanner notice',
    });

    const result = await backend.run({
      image: PINNED_IMAGE,
      args: ['-o', 'json', 'alpine:3.20'],
      env: { GRYPE_DB_CACHE_DIR: '/cache' },
      timeoutMs: 2_000,
      maxOutputBytes: 16_384,
    });

    expect(pull).not.toHaveBeenCalled();
    expect(createContainer).toHaveBeenCalledWith({
      Image: PINNED_IMAGE,
      Cmd: ['-o', 'json', 'alpine:3.20'],
      Labels: { 'dd.watch': 'false', 'dd.scan-worker': 'true' },
      Env: ['GRYPE_DB_CACHE_DIR=/cache'],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      OpenStdin: false,
      HostConfig: {
        AutoRemove: false,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        PidsLimit: 256,
        Memory: 1024 * 1024 * 1024,
        NetworkMode: 'none',
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=64m' },
        Mounts: [
          {
            Type: 'bind',
            Source: '/var/lib/drydock/scanner-cache/trivy',
            Target: '/cache',
            ReadOnly: false,
          },
        ],
      },
    });
    const createSpec = createContainer.mock.calls[0][0];
    expect(createSpec).not.toHaveProperty('Entrypoint');
    expect(JSON.stringify(createSpec)).not.toContain('/var/run/docker.sock');
    expect(container.attach).toHaveBeenCalledWith({
      stream: true,
      stdout: true,
      stderr: true,
    });
    expect(container.start).toHaveBeenCalledOnce();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
    expect(result).toEqual({ exitCode: 0, stdout: '{"matches":[]}', stderr: 'scanner notice' });
  });

  test('pulls the worker only when the pinned image is missing locally', async () => {
    const { backend, inspect, pull } = createHarness();
    inspect.mockRejectedValueOnce(Object.assign(new Error('not found'), { statusCode: 404 }));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['version'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(pull).toHaveBeenCalledOnce();
  });

  test('bounds explicit worker image pulls', async () => {
    const { backend, pull } = createHarness();
    pull.mockImplementationOnce(() => undefined);

    await expect(backend.pullImage(PINNED_IMAGE, undefined, 10)).rejects.toThrow(
      'timed out after 10ms',
    );
  });

  test('adds a disk-backed anonymous scratch volume that is removed with the worker', async () => {
    const { client, container } = createHarness();
    const backend = createDockerScannerBackend({
      client,
      cacheDir: 'volume:drydock-scanner-cache-grype',
      hardening: { scratchTarget: '/scratch' },
    });

    await backend.run({
      image: PINNED_IMAGE,
      args: ['version'],
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
    });

    expect(client.createContainer.mock.calls[0][0].HostConfig.Mounts).toEqual([
      {
        Type: 'volume',
        Source: 'drydock-scanner-cache-grype',
        Target: '/cache',
        ReadOnly: false,
      },
      { Type: 'volume', Target: '/scratch', ReadOnly: false },
    ]);
    expect(client.createContainer.mock.calls[0][0].HostConfig.Mounts[1]).not.toHaveProperty(
      'Source',
    );
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('uses explicit bounded hardening and network overrides', async () => {
    const { client } = createHarness();
    const backend = createDockerScannerBackend({
      client,
      cacheDir: '/scanner-cache',
      hardening: {
        cacheTarget: '/var/cache/grype',
        memoryBytes: 768 * 1024 * 1024,
        networkMode: 'scanner-net',
        pidsLimit: 32,
        tmpfsSizeBytes: 32 * 1024 * 1024,
      },
    });

    await backend.run({
      image: PINNED_IMAGE,
      args: ['version'],
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
    });

    expect(client.createContainer.mock.calls[0][0].HostConfig).toMatchObject({
      Memory: 768 * 1024 * 1024,
      NetworkMode: 'scanner-net',
      PidsLimit: 32,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=32m' },
      Mounts: [
        {
          Type: 'bind',
          Source: '/scanner-cache',
          Target: '/var/cache/grype',
          ReadOnly: false,
        },
      ],
    });
  });

  test('mounts a named Docker volume as the scanner cache', async () => {
    const { client } = createHarness();
    const backend = createDockerScannerBackend({
      client,
      cacheDir: 'volume:drydock-grype-cache',
    });

    await backend.run({
      image: PINNED_IMAGE,
      args: ['version'],
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
    });

    expect(client.createContainer.mock.calls[0][0].HostConfig).toMatchObject({
      Mounts: [
        {
          Type: 'volume',
          Source: 'drydock-grype-cache',
          Target: '/cache',
          ReadOnly: false,
        },
      ],
    });
  });

  test('propagates non-not-found image inspection failures without pulling', async () => {
    const { backend, createContainer, inspect, pull } = createHarness();
    inspect.mockRejectedValueOnce(
      Object.assign(new Error('daemon unavailable'), { statusCode: 503 }),
    );

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['version'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('daemon unavailable');

    expect(pull).not.toHaveBeenCalled();
    expect(createContainer).not.toHaveBeenCalled();
  });

  test('rejects when image preparation exhausts the worker runtime budget', async () => {
    const { backend, createContainer } = createHarness();
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(2_001);

    try {
      await expect(
        backend.run({
          image: PINNED_IMAGE,
          args: ['version'],
          timeoutMs: 1_000,
          maxOutputBytes: 1_024,
        }),
      ).rejects.toThrow('Scanner worker timed out after 1000ms');
    } finally {
      now.mockRestore();
    }

    expect(createContainer).not.toHaveBeenCalled();
  });

  test.each([
    { args: [], env: undefined, timeoutMs: 1_000, maxOutputBytes: 1_024, message: 'args' },
    {
      args: ['scan\0image'],
      env: undefined,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'args',
    },
    {
      args: ['scan'],
      env: { 'INVALID-KEY': 'value' },
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'environment variable name',
    },
    {
      args: ['scan'],
      env: { TOKEN: 'bad\0value' },
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'environment variable value',
    },
    {
      args: ['scan'],
      env: { TOKEN: 42 } as never,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'environment variable value',
    },
    {
      args: new Array(257).fill('scan'),
      env: undefined,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'args',
    },
    {
      args: [42] as never,
      env: undefined,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'args',
    },
    {
      args: ['x'.repeat(64 * 1024 + 1)],
      env: undefined,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'args',
    },
    {
      args: ['scan'],
      env: Object.fromEntries(new Array(129).fill(0).map((_, index) => [`KEY_${index}`, 'x'])),
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      message: 'env',
    },
    { args: ['scan'], env: undefined, timeoutMs: 0, maxOutputBytes: 1_024, message: 'timeoutMs' },
    {
      args: ['scan'],
      env: undefined,
      timeoutMs: 1_000,
      maxOutputBytes: 0,
      message: 'maxOutputBytes',
    },
  ])('rejects invalid run input before pulling: $message', async (input) => {
    const { backend, pull } = createHarness();

    await expect(backend.run({ image: PINNED_IMAGE, ...input })).rejects.toThrow(input.message);
    expect(pull).not.toHaveBeenCalled();
  });

  test('bounds combined demultiplexed output and removes the worker', async () => {
    const { backend, container, demuxStream } = createHarness();
    demuxStream.mockImplementationOnce((_stream, stdout, stderr) => {
      stdout.write('123456');
      stderr.write('abcdef');
      stderr.write('ignored');
    });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 10,
      }),
    ).rejects.toThrow('exceeded 10 bytes');

    expect(container.stop).toHaveBeenCalledWith({ t: 0 });
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('detects an output limit after an already-resolved wait and stream completion', async () => {
    const { backend, container } = createHarness({ stdout: '123456', stderr: 'abcdef' });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 10,
      }),
    ).rejects.toThrow('exceeded 10 bytes');
    expect(container.stop).toHaveBeenCalledWith({ t: 0 });
  });

  test('stops and removes a worker that exceeds its timeout', async () => {
    const { backend, container } = createHarness({ wait: () => new Promise(() => undefined) });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 10,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('timed out after 10ms');

    expect(container.stop).toHaveBeenCalledWith({ t: 0 });
    expect(container.kill).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('stops and removes a worker when its scan is aborted', async () => {
    const { backend, container } = createHarness({ wait: () => new Promise(() => undefined) });
    const controller = new AbortController();
    const removeEventListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const abortError = Object.assign(new Error('worker cancelled'), { name: 'AbortError' });

    const runPromise = backend.run({
      image: PINNED_IMAGE,
      args: ['scan'],
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(container.wait).toHaveBeenCalledOnce());
    controller.abort(abortError);

    await expect(runPromise).rejects.toBe(abortError);
    expect(container.stop).toHaveBeenCalledWith({ t: 0 });
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
    expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('rejects an already-aborted run with a fallback AbortError', async () => {
    const { backend, client } = createHarness();
    const controller = new AbortController();
    controller.abort('cancelled without an Error reason');

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 50,
        maxOutputBytes: 1_024,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'Scanner worker aborted' });
    expect(client.createContainer).not.toHaveBeenCalled();
  });

  test('catches an abort that races cancellation listener installation', async () => {
    const { backend, client } = createHarness();
    const abortError = Object.assign(new Error('listener setup cancellation'), {
      name: 'AbortError',
    });
    let aborted = false;
    const signal = {
      get aborted() {
        return aborted;
      },
      get reason() {
        return abortError;
      },
      addEventListener: vi.fn(() => {
        aborted = true;
      }),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 50,
        maxOutputBytes: 1_024,
        signal,
      }),
    ).rejects.toBe(abortError);
    expect(client.createContainer).not.toHaveBeenCalled();
  });

  test.each([
    [
      'container creation',
      ({ client }) => {
        client.createContainer.mockImplementationOnce(() => new Promise(() => undefined));
      },
    ],
    [
      'stream attachment',
      ({ container }) => {
        container.attach.mockImplementationOnce(() => new Promise(() => undefined));
      },
    ],
    [
      'container start',
      ({ container }) => {
        container.start.mockImplementationOnce(() => new Promise(() => undefined));
      },
    ],
  ])('applies the scanner deadline during %s', async (_phase, stallPhase) => {
    const harness = createHarness();
    stallPhase(harness);

    const outcome = await Promise.race([
      harness.backend
        .run({
          image: PINNED_IMAGE,
          args: ['scan'],
          timeoutMs: 10,
          maxOutputBytes: 1_024,
        })
        .catch((error) => error),
      new Promise<Error>((resolve) => {
        setTimeout(() => resolve(new Error('scanner run remained pending')), 100);
      }),
    ]);

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('Scanner worker timed out after 10ms');
  });

  test('reports the configured timeout even when the deadline is armed mid-flight', async () => {
    const harness = createHarness();
    harness.container.start.mockImplementationOnce(() => new Promise(() => undefined));
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_003);

    try {
      const outcome = await Promise.race([
        harness.backend
          .run({
            image: PINNED_IMAGE,
            args: ['scan'],
            timeoutMs: 10,
            maxOutputBytes: 1_024,
          })
          .catch((error) => error),
        new Promise<Error>((resolve) => {
          setTimeout(() => resolve(new Error('scanner run remained pending')), 100);
        }),
      ]);

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe('Scanner worker timed out after 10ms');
    } finally {
      now.mockRestore();
    }
  });

  test.each([
    ['successful cleanup', undefined],
    ['failed cleanup', new Error('remove failed')],
  ])('removes a container that is created after the deadline (%s)', async (_scenario, failure) => {
    const harness = createHarness();
    let resolveCreated!: (container: typeof harness.container) => void;
    harness.client.createContainer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreated = resolve;
        }),
    );
    if (failure) {
      harness.container.remove.mockRejectedValueOnce(failure);
    }

    await expect(
      harness.backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 10,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('timed out after 10ms');

    resolveCreated(harness.container);
    await vi.waitFor(() => {
      expect(harness.container.remove).toHaveBeenCalledWith({ force: true, v: true });
    });
  });

  test('kills a timed-out worker when stopping fails', async () => {
    const { backend, container } = createHarness({ wait: () => new Promise(() => undefined) });
    container.stop.mockRejectedValueOnce(new Error('stop failed'));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 10,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('timed out after 10ms');

    expect(container.kill).toHaveBeenCalledOnce();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('reports nonzero exits with bounded stderr and always removes the worker', async () => {
    const { backend, container } = createHarness({ exitCode: 7, stderr: 'database unavailable' });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('exited with status 7: database unavailable');

    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  describe('exit status 137', () => {
    const run = (backend: ReturnType<typeof createHarness>['backend']) =>
      backend.run({ image: PINNED_IMAGE, args: ['scan'], timeoutMs: 1_000, maxOutputBytes: 1_024 });

    test('names an OOM kill and the setting when Docker confirms OOMKilled', async () => {
      const { backend, container } = createHarness({
        exitCode: 137,
        containerInspect: async () => ({ State: { OOMKilled: true } }),
      });

      await expect(run(backend)).rejects.toThrow(
        'Scanner worker was killed by the kernel for running out of memory (exit 137, OOMKilled) at the 1 GiB worker limit; raise DD_SECURITY_WORKER_MEMORY',
      );
      expect(container.inspect.mock.invocationCallOrder[0]).toBeLessThan(
        container.remove.mock.invocationCallOrder[0],
      );
    });

    test('says most likely when OOMKilled is false', async () => {
      const { backend } = createHarness({ exitCode: 137 });

      await expect(run(backend)).rejects.toThrow(
        'Scanner worker was killed (exit 137), most likely out of memory at the 1 GiB worker limit; raise DD_SECURITY_WORKER_MEMORY',
      );
    });

    test('says most likely when inspect returns no state', async () => {
      const { backend } = createHarness({ exitCode: 137, containerInspect: async () => ({}) });

      await expect(run(backend)).rejects.toThrow('most likely out of memory');
    });

    test('says most likely when inspect fails and keeps stderr', async () => {
      const { backend } = createHarness({
        exitCode: 137,
        stderr: 'Killed',
        containerInspect: async () => {
          throw new Error('no such container');
        },
      });

      await expect(run(backend)).rejects.toThrow(
        /most likely out of memory at the 1 GiB worker limit; raise DD_SECURITY_WORKER_MEMORY: Killed$/,
      );
    });

    test('formats the configured limit readably', async () => {
      const harness = createHarness({ exitCode: 137 });
      const gib = createDockerScannerBackend({
        client: harness.client,
        cacheDir: '/var/lib/drydock/scanner-cache/trivy',
        hardening: { memoryBytes: 2 * 1024 * 1024 * 1024 },
      });
      await expect(run(gib)).rejects.toThrow('at the 2 GiB worker limit');

      const odd = createDockerScannerBackend({
        client: harness.client,
        cacheDir: '/var/lib/drydock/scanner-cache/trivy',
        hardening: { memoryBytes: 10_000_001 },
      });
      await expect(run(odd)).rejects.toThrow('at the 10000001 B worker limit');

      const mib = createDockerScannerBackend({
        client: harness.client,
        cacheDir: '/var/lib/drydock/scanner-cache/trivy',
        hardening: { memoryBytes: 768 * 1024 * 1024 },
      });
      await expect(run(mib)).rejects.toThrow('at the 768 MiB worker limit');
    });
  });

  describe('process and thread limit', () => {
    const run = (backend: ReturnType<typeof createHarness>['backend']) =>
      backend.run({ image: PINNED_IMAGE, args: ['scan'], timeoutMs: 1_000, maxOutputBytes: 1_024 });

    test.each([
      'runtime: failed to create new OS thread (have 65 already; errno=11)',
      'fatal error: newosproc',
      'pthread_create failed: Resource temporarily unavailable',
    ])('names the pids limit and setting for stderr %j', async (stderr) => {
      const { backend } = createHarness({ exitCode: 2, stderr });

      const error = await run(backend).catch((e: Error) => e);

      expect((error as Error).message).toContain(
        'Scanner worker hit its process/thread limit of 256; raise DD_SECURITY_WORKER_PIDS_LIMIT',
      );
      expect((error as Error).message).toContain('ulimit on the drydock container does not apply');
      expect((error as Error).message).toContain(stderr);
    });

    test('reports the configured limit', async () => {
      const harness = createHarness({ exitCode: 2, stderr: 'fatal error: newosproc' });
      const backend = createDockerScannerBackend({
        client: harness.client,
        cacheDir: '/var/lib/drydock/scanner-cache/trivy',
        hardening: { pidsLimit: 1024 },
      });

      await expect(run(backend)).rejects.toThrow('process/thread limit of 1024');
    });

    test('does not add the hint for unrelated failures', async () => {
      const { backend } = createHarness({ exitCode: 2, stderr: 'database unavailable' });

      const error = await run(backend).catch((e: Error) => e);

      expect((error as Error).message).toBe(
        'Scanner worker exited with status 2: database unavailable',
      );
    });
  });

  test('reports a nonzero exit without appending an empty stderr suffix', async () => {
    const { backend } = createHarness({ exitCode: 2 });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow(/^Scanner worker exited with status 2$/);
  });

  test('always removes a created worker when start fails', async () => {
    const { backend, container } = createHarness();
    container.start.mockRejectedValueOnce(new Error('start failed'));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('start failed');

    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('does not leak an output-limit rejection when startup fails first', async () => {
    const { backend, container, demuxStream } = createHarness();
    demuxStream.mockImplementationOnce((_stream, stdout) => stdout.write('too much output'));
    container.start.mockRejectedValueOnce(new Error('start failed'));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1,
      }),
    ).rejects.toThrow('start failed');
    await new Promise((resolve) => setImmediate(resolve));
  });

  test('does not attempt container removal when creation fails', async () => {
    const { backend, client, container } = createHarness();
    client.createContainer.mockRejectedValueOnce(new Error('create failed'));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('create failed');
    expect(container.remove).not.toHaveBeenCalled();
  });

  test('accepts attach streams without event methods', async () => {
    const { backend, container } = createHarness();
    container.attach.mockResolvedValueOnce({});

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  test('accepts close as the terminal attached-stream event', async () => {
    const { backend, demuxStream, stream } = createHarness();
    demuxStream.mockImplementationOnce(() => queueMicrotask(() => stream.emit('close')));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  test('times out when the worker exits but its attached stream never completes', async () => {
    const { backend, container, demuxStream } = createHarness();
    demuxStream.mockImplementationOnce(() => undefined);

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 10,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('timed out after 10ms');
    expect(container.stop).toHaveBeenCalledWith({ t: 0 });
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test.each([new Error('stream failed'), 'stream failed'])(
    'reports attached stream failures and removes the worker',
    async (streamFailure) => {
      const { backend, container, demuxStream, stream } = createHarness({
        wait: () => new Promise(() => undefined),
      });
      demuxStream.mockImplementationOnce(() => {
        queueMicrotask(() => stream.emit('error', streamFailure));
      });

      await expect(
        backend.run({
          image: PINNED_IMAGE,
          args: ['scan'],
          timeoutMs: 1_000,
          maxOutputBytes: 1_024,
        }),
      ).rejects.toThrow('stream failed');
      expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
    },
  );

  test('rejects an invalid worker exit status', async () => {
    const { backend } = createHarness({ wait: async () => ({ StatusCode: Number.NaN }) });

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('invalid exit status');
  });

  test('reports the digest from the requested pinned reference', async () => {
    const { backend } = createHarness({
      inspect: {
        Id: `sha256:${'c'.repeat(64)}`,
        RepoDigests: [`registry.example.com/security/trivy@sha256:${'b'.repeat(64)}`],
        Config: { Labels: {} },
      },
    });

    await expect(backend.inspectImage(PINNED_IMAGE)).resolves.toMatchObject({
      digest: `sha256:${'a'.repeat(64)}`,
    });
  });

  test('does not hide a successful result when best-effort removal fails', async () => {
    const { backend, container } = createHarness();
    container.remove.mockRejectedValueOnce(new Error('remove failed'));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['version'],
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  test('inspects the pinned worker digest and OCI version', async () => {
    const { backend, inspect } = createHarness();

    await expect(backend.inspectImage(PINNED_IMAGE)).resolves.toEqual({
      image: PINNED_IMAGE,
      id: `sha256:${'b'.repeat(64)}`,
      digest: `sha256:${'a'.repeat(64)}`,
      version: '0.70.0',
    });
    expect(inspect).toHaveBeenCalledOnce();
  });

  test('falls back to the requested digest when inspect metadata has no digest or version', async () => {
    const { backend } = createHarness({ inspect: {} });

    await expect(backend.inspectImage(PINNED_IMAGE)).resolves.toEqual({
      image: PINNED_IMAGE,
      digest: `sha256:${'a'.repeat(64)}`,
    });
  });
});

describe('createDockerScannerBackend input volume', () => {
  const SCAN_ID = 'scan-1';
  const VOLUME = 'drydock-scan-input-scan-1';
  const runOptions = {
    image: PINNED_IMAGE,
    args: ['docker-archive:/scratch/local-image.tar'],
    timeoutMs: 1_000,
    maxOutputBytes: 1024,
  };
  const inputVolume = { scanId: SCAN_ID, target: '/scratch', scratchTarget: '/work' };

  test('a worker mounts the staged volume read-only and moves its scratch volume', async () => {
    const { backend, createContainer, container } = createHarness({
      stdout: '{}',
      hardening: { scratchTarget: '/scratch' },
    });

    await backend.run({ ...runOptions, inputVolume });

    const config = createContainer.mock.calls[0][0] as {
      Labels: Record<string, string>;
      HostConfig: { Mounts: Array<Record<string, unknown>>; ReadonlyRootfs: boolean };
    };
    expect(config.HostConfig.Mounts).toEqual([
      expect.objectContaining({ Target: '/cache' }),
      { Type: 'volume', Target: '/work', ReadOnly: false },
      { Type: 'volume', Source: VOLUME, Target: '/scratch', ReadOnly: true },
    ]);
    expect(config.HostConfig.ReadonlyRootfs).toBe(true);
    expect(config.Labels).toEqual({
      'dd.watch': 'false',
      'dd.scan-worker': 'true',
      'dd.scan-input': SCAN_ID,
      'dd.helper': 'scan-input-worker',
    });
    expect(container.putArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  test('a worker without an input volume keeps the plain scratch mount and labels', async () => {
    const { backend, createContainer } = createHarness({
      stdout: '{}',
      hardening: { scratchTarget: '/scratch' },
    });

    await backend.run(runOptions);

    const config = createContainer.mock.calls[0][0] as {
      Labels: Record<string, string>;
      HostConfig: { Mounts: Array<Record<string, unknown>> };
    };
    expect(config.HostConfig.Mounts).toEqual([
      expect.objectContaining({ Target: '/cache' }),
      { Type: 'volume', Target: '/scratch', ReadOnly: false },
    ]);
    expect(config.Labels).toEqual({ 'dd.watch': 'false', 'dd.scan-worker': 'true' });
  });

  test('fails with what to configure when the worker has no scratch volume', async () => {
    const { backend, createContainer } = createHarness({ stdout: '{}' });

    await expect(backend.run({ ...runOptions, inputVolume })).rejects.toThrow(
      /locally built image.*scratch volume.*DD_SECURITY_.*_COMMAND/s,
    );
    expect(createContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['a scan id with a slash', { ...inputVolume, scanId: '../x' }, /scanId/],
    ['a relative target', { ...inputVolume, target: 'scratch' }, /inputVolume\.target/],
    ['a relative scratch target', { ...inputVolume, scratchTarget: 'work' }, /scratchTarget/],
    [
      'the same path for both mounts',
      { ...inputVolume, scratchTarget: '/scratch' },
      /must differ from inputVolume\.target/,
    ],
  ])('rejects %s', async (_label, badVolume, message) => {
    const { backend } = createHarness({ stdout: '{}', hardening: { scratchTarget: '/scratch' } });

    await expect(backend.run({ ...runOptions, inputVolume: badVolume })).rejects.toThrow(message);
  });
});

describe('createDockerScannerBackend stageInput', () => {
  const SCAN_ID = 'scan-1';
  const VOLUME = 'drydock-scan-input-scan-1';
  let directory: string;
  let archivePath: string;

  function stageOptions(overrides: Record<string, unknown> = {}) {
    return {
      image: PINNED_IMAGE,
      scanId: SCAN_ID,
      archive: { hostPath: archivePath, fileName: 'local-image.tar' },
      target: '/scratch',
      timeoutMs: 1_000,
      ...overrides,
    };
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-backend-test-'));
    archivePath = path.join(directory, 'local-image.tar');
    fs.writeFileSync(archivePath, 'image-bytes');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('creates a labelled volume and uploads the archive once through a stager that never starts', async () => {
    let uploaded = Buffer.alloc(0);
    const { backend, client, container, createContainer } = createHarness({
      putArchive: async (stream) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.from(chunk));
        }
        uploaded = Buffer.concat(chunks);
      },
    });

    await backend.stageInput(stageOptions());

    expect(client.createVolume).toHaveBeenCalledWith({
      Name: VOLUME,
      Labels: { 'dd.scan-input': SCAN_ID, 'dd.helper': 'scan-input' },
    });
    const config = createContainer.mock.calls[0][0] as {
      Image: string;
      Labels: Record<string, string>;
      HostConfig: {
        ReadonlyRootfs: boolean;
        CapDrop: string[];
        NetworkMode: string;
        Mounts: Array<Record<string, unknown>>;
      };
    };
    expect(config.Image).toBe(PINNED_IMAGE);
    expect(config.Labels).toEqual({
      'dd.watch': 'false',
      'dd.scan-worker': 'true',
      'dd.scan-input': SCAN_ID,
      'dd.helper': 'scan-input-stager',
    });
    expect(config.HostConfig).toMatchObject({
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      NetworkMode: 'none',
    });
    expect(config.HostConfig.Mounts).toEqual([
      expect.objectContaining({ Target: '/cache' }),
      { Type: 'volume', Source: VOLUME, Target: '/scratch', ReadOnly: false },
    ]);
    expect(container.putArchive).toHaveBeenCalledTimes(1);
    expect(container.putArchive).toHaveBeenCalledWith(expect.anything(), {
      path: '/scratch',
      abortSignal: expect.any(AbortSignal),
    });
    expect(uploaded.subarray(0, 15).toString('utf8')).toBe('local-image.tar');
    expect(uploaded.subarray(512, 512 + 11).toString('utf8')).toBe('image-bytes');
    expect(container.start).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
    expect(client.getVolume).not.toHaveBeenCalled();
  });

  test('pulls the worker image first when it is missing', async () => {
    const { backend, client, pull } = createHarness();
    client.getImage.mockImplementationOnce(() => ({
      inspect: async () => {
        throw Object.assign(new Error('no such image'), { statusCode: 404 });
      },
    }));

    await backend.stageInput(stageOptions());

    expect(pull).toHaveBeenCalledOnce();
    expect(client.createVolume).toHaveBeenCalledOnce();
  });

  test('names the copy as the failure and removes the stager and the volume', async () => {
    const { backend, client, container } = createHarness({
      putArchive: async () => {
        throw new Error('no space left on device');
      },
    });

    await expect(backend.stageInput(stageOptions())).rejects.toThrow(
      /Could not copy the exported image into the scanner worker.*no space left/s,
    );

    expect(container.start).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
    expect(client.getVolume).toHaveBeenCalledWith(VOLUME);
    expect(client.volumeRemove).toHaveBeenCalledWith({ force: true });
  });

  test('reports a copy failure that is not an Error object', async () => {
    const { backend } = createHarness({
      putArchive: async () => {
        throw 'connection reset';
      },
    });

    await expect(backend.stageInput(stageOptions())).rejects.toThrow(
      /Could not copy the exported image.*connection reset/s,
    );
  });

  test('a missing host file is reported as a failed copy', async () => {
    const { backend, container } = createHarness();

    await expect(
      backend.stageInput(
        stageOptions({ archive: { hostPath: `${directory}/missing.tar`, fileName: 'x.tar' } }),
      ),
    ).rejects.toThrow(/Could not copy the exported image into the scanner worker \(ENOENT/);
    expect(container.putArchive).not.toHaveBeenCalled();
  });

  test('a failure creating the volume leaves nothing to remove but the volume', async () => {
    const { backend, client, createContainer } = createHarness();
    client.createVolume.mockRejectedValueOnce(new Error('volume driver unavailable'));

    await expect(backend.stageInput(stageOptions())).rejects.toThrow('volume driver unavailable');

    expect(createContainer).not.toHaveBeenCalled();
    expect(client.volumeRemove).toHaveBeenCalledOnce();
  });

  test('cleanup failures do not hide the staging failure', async () => {
    const { backend, client } = createHarness({
      putArchive: async () => {
        throw new Error('no space left on device');
      },
    });
    client.listContainers.mockRejectedValueOnce(new Error('proxy denied'));

    await expect(backend.stageInput(stageOptions())).rejects.toThrow(/no space left/);
  });

  describe('when the upload loses the race', () => {
    function createStalledCopy() {
      const copy: { stream?: Readable; options?: { abortSignal?: AbortSignal } } = {};
      const putArchive = (stream: Readable, putOptions: { path: string }) => {
        copy.stream = stream;
        copy.options = putOptions as { abortSignal?: AbortSignal };
        return new Promise<never>(() => undefined);
      };
      return { copy, putArchive };
    }

    test('a timeout destroys the read stream, aborts the upload and removes the volume', async () => {
      const { copy, putArchive } = createStalledCopy();
      const { backend, client, container } = createHarness({ putArchive });

      await expect(backend.stageInput(stageOptions({ timeoutMs: 50 }))).rejects.toThrow(
        /timed out after 50ms/,
      );

      expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
      expect(copy.stream?.destroyed).toBe(true);
      expect(copy.options?.abortSignal?.aborted).toBe(true);
      expect(client.volumeRemove).toHaveBeenCalledWith({ force: true });
    });

    test('a cancelled scan destroys the read stream, aborts the upload and removes the volume', async () => {
      const { copy, putArchive } = createStalledCopy();
      const { backend, client, container } = createHarness({ putArchive });
      const controller = new AbortController();
      const abortError = Object.assign(new Error('scan cancelled'), { name: 'AbortError' });

      const staged = backend.stageInput(
        stageOptions({ timeoutMs: 10_000, signal: controller.signal }),
      );
      await vi.waitFor(() => expect(container.putArchive).toHaveBeenCalled());
      controller.abort(abortError);

      await expect(staged).rejects.toBe(abortError);
      expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
      expect(copy.stream?.destroyed).toBe(true);
      expect(copy.options?.abortSignal?.aborted).toBe(true);
      expect(client.volumeRemove).toHaveBeenCalledWith({ force: true });
    });

    test('an already cancelled scan stages nothing', async () => {
      const { backend, client } = createHarness();
      const controller = new AbortController();
      const abortError = Object.assign(new Error('scan cancelled'), { name: 'AbortError' });
      controller.abort(abortError);

      await expect(backend.stageInput(stageOptions({ signal: controller.signal }))).rejects.toBe(
        abortError,
      );

      expect(client.createVolume).not.toHaveBeenCalled();
    });

    test('a stager still being created when the scan times out is removed with the volume once it exists', async () => {
      const lateContainer = {
        remove: vi.fn(async () => undefined),
      };
      let releaseCreate!: () => void;
      const { backend, client } = createHarness();
      client.createContainer.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseCreate = () => resolve(lateContainer);
          }),
      );

      await expect(backend.stageInput(stageOptions({ timeoutMs: 50 }))).rejects.toThrow(
        /timed out after 50ms/,
      );
      releaseCreate();

      await vi.waitFor(() =>
        expect(lateContainer.remove).toHaveBeenCalledWith({ force: true, v: true }),
      );
      await vi.waitFor(() => expect(client.volumeRemove.mock.calls.length).toBeGreaterThan(1));
    });

    test('a late stager that fails to create is ignored', async () => {
      const { backend, client } = createHarness();
      let failCreate!: () => void;
      client.createContainer.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failCreate = () => reject(new Error('create failed'));
          }),
      );

      await expect(backend.stageInput(stageOptions({ timeoutMs: 50 }))).rejects.toThrow(
        /timed out after 50ms/,
      );
      failCreate();
      await new Promise((resolve) => setImmediate(resolve));
    });
  });

  test.each([
    ['an unpinned image', { image: 'trivy:latest' }, /pinned by sha256/],
    ['a scan id with a slash', { scanId: '../x' }, /scanId/],
    ['a relative target', { target: 'scratch' }, /target/],
    ['a zero timeout', { timeoutMs: 0 }, /timeoutMs/],
    [
      'a relative host path',
      { archive: { hostPath: 'local-image.tar', fileName: 'local-image.tar' } },
      /archive\.hostPath/,
    ],
    [
      'a file name with a slash',
      { archive: { hostPath: '/tmp/x.tar', fileName: '../x.tar' } },
      /archive\.fileName/,
    ],
    [
      'an empty file name',
      { archive: { hostPath: '/tmp/x.tar', fileName: '' } },
      /archive\.fileName/,
    ],
  ])('rejects %s', async (_label, overrides, message) => {
    const { backend, client } = createHarness();

    await expect(backend.stageInput(stageOptions(overrides))).rejects.toThrow(message);
    expect(client.createVolume).not.toHaveBeenCalled();
  });
});

describe('createDockerScannerBackend removeInput', () => {
  test('force-removes the containers that mount the volume before the volume', async () => {
    const { backend, client } = createHarness({
      volumeUsers: [{ Id: 'worker-1' }, { Id: 'worker-2' }],
    });

    await backend.removeInput('scan-1');

    expect(client.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { volume: ['drydock-scan-input-scan-1'] },
    });
    expect(client.getContainer).toHaveBeenCalledWith('worker-1');
    expect(client.getContainer).toHaveBeenCalledWith('worker-2');
    expect(client.containerRemove).toHaveBeenCalledTimes(2);
    expect(client.containerRemove).toHaveBeenCalledWith({ force: true, v: true });
    expect(client.volumeRemove).toHaveBeenCalledWith({ force: true });
    expect(client.containerRemove.mock.invocationCallOrder[1]).toBeLessThan(
      client.volumeRemove.mock.invocationCallOrder[0],
    );
  });

  test('treats an already gone worker or volume as removed', async () => {
    const { backend, client } = createHarness({ volumeUsers: [{ Id: 'worker-1' }] });
    const gone = Object.assign(new Error('no such'), { statusCode: 404 });
    client.containerRemove.mockRejectedValueOnce(gone);
    client.volumeRemove.mockRejectedValueOnce(gone);

    await expect(backend.removeInput('scan-1')).resolves.toBeUndefined();
  });

  test('reports a worker that cannot be removed instead of pretending the volume is gone', async () => {
    const { backend, client } = createHarness({ volumeUsers: [{ Id: 'worker-1' }] });
    client.containerRemove.mockRejectedValueOnce(new Error('proxy denied'));

    await expect(backend.removeInput('scan-1')).rejects.toThrow('proxy denied');
    expect(client.volumeRemove).not.toHaveBeenCalled();
  });

  test('reports a volume that cannot be removed', async () => {
    const { backend, client } = createHarness();
    client.volumeRemove.mockRejectedValueOnce(
      Object.assign(new Error('volume in use'), { statusCode: 409 }),
    );

    await expect(backend.removeInput('scan-1')).rejects.toThrow('volume in use');
  });

  test('rejects a scan id that is not a plain identifier', async () => {
    const { backend, client } = createHarness();

    await expect(backend.removeInput('../etc')).rejects.toThrow(/scanId/);
    expect(client.listContainers).not.toHaveBeenCalled();
  });
});

describe('createDockerScannerBackend reapStaleInputs', () => {
  const NOW = Date.parse('2026-12-14T12:00:00Z');
  const HOUR = 60 * 60 * 1000;
  const old = new Date(NOW - 5 * HOUR).toISOString();
  const young = new Date(NOW - 10 * 60 * 1000).toISOString();

  function volume(scanId: string, createdAt: string | undefined, name?: string) {
    return {
      Name: name ?? `drydock-scan-input-${scanId}`,
      Labels: { 'dd.scan-input': scanId },
      CreatedAt: createdAt,
    };
  }

  test('removes only labelled volumes older than the threshold', async () => {
    const { backend, client } = createHarness({
      volumes: [
        volume('old-1', old),
        volume('young-1', young),
        { Name: 'drydock-scan-input-old-2', Labels: null, CreatedAt: old },
        { Name: 'drydock-scanner-cache-trivy', Labels: {}, CreatedAt: old },
        volume('undated', undefined),
        volume('renamed', old, 'someone-elses-volume'),
      ],
    });

    const result = await backend.reapStaleInputs(2 * HOUR, NOW);

    expect(result).toEqual({ containers: 0, volumes: 1 });
    expect(client.listVolumes).toHaveBeenCalledWith({ filters: { label: ['dd.scan-input'] } });
    expect(client.getVolume).toHaveBeenCalledTimes(1);
    expect(client.getVolume).toHaveBeenCalledWith('drydock-scan-input-old-1');
  });

  test('removes only scanner worker containers older than the threshold, before the volumes', async () => {
    const { backend, client } = createHarness({
      containers: [
        {
          Id: 'stale-stager',
          Created: (NOW - 5 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'a' },
        },
        {
          Id: 'fresh-worker',
          Created: (NOW - 60_000) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'b' },
        },
        { Id: 'unlabelled', Created: (NOW - 9 * HOUR) / 1000, Labels: {} },
        { Id: 'no-labels', Created: (NOW - 9 * HOUR) / 1000, Labels: null },
        { Id: 'undated', Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'c' } },
      ],
      volumes: [volume('old-1', old)],
    });

    const result = await backend.reapStaleInputs(2 * HOUR, NOW);

    expect(result).toEqual({ containers: 1, volumes: 1 });
    expect(client.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['dd.scan-worker=true'] },
    });
    expect(client.getContainer).toHaveBeenCalledWith('stale-stager');
    expect(client.getContainer).not.toHaveBeenCalledWith('fresh-worker');
    expect(client.getContainer).not.toHaveBeenCalledWith('unlabelled');
    expect(client.getContainer).not.toHaveBeenCalledWith('no-labels');
    expect(client.getContainer).not.toHaveBeenCalledWith('undated');
  });

  test('removes a leftover worker that scanned by image reference, started or not', async () => {
    const { backend, client } = createHarness({
      containers: [
        // A registry scan stages no input, so its worker carries no scan-input label.
        {
          Id: 'registry-worker',
          Created: (NOW - 5 * HOUR) / 1000,
          Labels: { 'dd.watch': 'false', 'dd.scan-worker': 'true' },
        },
      ],
    });

    await expect(backend.reapStaleInputs(2 * HOUR, NOW)).resolves.toEqual({
      containers: 1,
      volumes: 0,
    });
    expect(client.getContainer).toHaveBeenCalledWith('registry-worker');
    // `v` takes the worker's anonymous scratch volume with it.
    expect(client.containerRemove).toHaveBeenCalledWith({ force: false, v: true });
  });

  test('leaves a worker that another Drydock is still running, and its volume', async () => {
    const { backend, client } = createHarness({
      containers: [
        {
          Id: 'running-elsewhere',
          Created: (NOW - 5 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'a' },
        },
      ],
      volumeUsers: [{ Id: 'running-elsewhere' }],
      volumes: [volume('a', old)],
    });
    // What Docker answers for a running container, and for a volume something mounts.
    const refused = Object.assign(new Error('conflict'), { statusCode: 409 });
    client.containerRemove.mockRejectedValue(refused);
    client.volumeRemove.mockRejectedValue(refused);

    await expect(backend.reapStaleInputs(2 * HOUR, NOW)).resolves.toEqual({
      containers: 0,
      volumes: 0,
    });
    expect(client.containerRemove.mock.calls).toEqual([[{ force: false, v: true }]]);
    expect(client.volumeRemove.mock.calls).toEqual([[{ force: false }]]);
  });

  test('counts a leftover volume that is already gone', async () => {
    const { backend, client } = createHarness({ volumes: [volume('old-1', old)] });
    client.volumeRemove.mockRejectedValueOnce(
      Object.assign(new Error('no such volume'), { statusCode: 404 }),
    );

    await expect(backend.reapStaleInputs(2 * HOUR, NOW)).resolves.toEqual({
      containers: 0,
      volumes: 1,
    });
  });

  test('a failed removal does not stop the pass and is not counted', async () => {
    const { backend, client } = createHarness({
      containers: [
        {
          Id: 'stuck',
          Created: (NOW - 5 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'a' },
        },
        {
          Id: 'fine',
          Created: (NOW - 5 * HOUR) / 1000,
          Labels: { 'dd.scan-worker': 'true', 'dd.scan-input': 'b' },
        },
      ],
      volumes: [volume('old-1', old), volume('old-2', old)],
    });
    client.containerRemove.mockRejectedValueOnce(new Error('proxy denied'));
    client.volumeRemove.mockRejectedValueOnce(new Error('volume in use'));

    const result = await backend.reapStaleInputs(2 * HOUR, NOW);

    expect(result).toEqual({ containers: 1, volumes: 1 });
  });

  test('a daemon with no volumes reports nothing to remove', async () => {
    const { backend, client } = createHarness();
    client.listVolumes.mockResolvedValueOnce({ Volumes: null });

    await expect(backend.reapStaleInputs(HOUR, NOW)).resolves.toEqual({
      containers: 0,
      volumes: 0,
    });
  });

  test('uses the current time when none is given', async () => {
    const { backend, client } = createHarness({
      volumes: [volume('old-1', '2020-01-01T00:00:00Z')],
    });

    await expect(backend.reapStaleInputs(HOUR)).resolves.toEqual({ containers: 0, volumes: 1 });
    expect(client.getVolume).toHaveBeenCalledWith('drydock-scan-input-old-1');
  });

  test('rejects a threshold that is not a positive integer', async () => {
    const { backend, client } = createHarness();

    await expect(backend.reapStaleInputs(0, NOW)).rejects.toThrow(/olderThanMs/);
    expect(client.listContainers).not.toHaveBeenCalled();
  });
});

describe('createDockerScannerBackend reads that never answer', () => {
  const stalled = () => new Promise<never>(() => {});

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('gives up listing the containers that mount a scan input', async () => {
    const { backend, client } = createHarness();
    client.listContainers.mockImplementation(stalled);

    const refused = expect(backend.removeInput('scan-1')).rejects.toThrow(
      'Container listing did not answer within 30000ms',
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
    expect(client.volumeRemove).not.toHaveBeenCalled();
  });

  test('gives up inspecting the worker image', async () => {
    const { backend, inspect } = createHarness();
    inspect.mockImplementation(stalled);

    const refused = expect(backend.inspectImage(PINNED_IMAGE)).rejects.toThrow(
      'did not answer within 30000ms',
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
  });

  test('gives up on the image check before a run, without pulling', async () => {
    const { backend, client, inspect, pull } = createHarness();
    inspect.mockImplementation(stalled);

    const refused = expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 120_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('did not answer within 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
    expect(pull).not.toHaveBeenCalled();
    expect(client.createContainer).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('does not pull when the image check answers after a short scan timeout', async () => {
    const { backend, inspect, pull } = createHarness();
    inspect.mockImplementation(
      () =>
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(Object.assign(new Error('no such image'), { statusCode: 404 })),
            20_000,
          );
        }),
    );

    const refused = expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 10_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('timed out after 10000ms');
    await vi.advanceTimersByTimeAsync(20_000);

    await refused;
    expect(pull).not.toHaveBeenCalled();
  });

  test('never pulls a missing image for a run that forbids it', async () => {
    const { backend, inspect, pull } = createHarness();
    inspect.mockRejectedValue(Object.assign(new Error('no such image'), { statusCode: 404 }));

    await expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['version'],
        timeoutMs: 10_000,
        maxOutputBytes: 1_024,
        pullMissingImage: false,
      }),
    ).rejects.toThrow('no such image');
    expect(pull).not.toHaveBeenCalled();
  });

  test('reports a killed worker without waiting on the OOM inspect', async () => {
    const { backend } = createHarness({ exitCode: 137, containerInspect: stalled });

    const refused = expect(
      backend.run({
        image: PINNED_IMAGE,
        args: ['scan'],
        timeoutMs: 120_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toThrow('137');
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
  });
});

describe('createDockerScannerBackend clean-up requests that never answer', () => {
  const stalled = () => new Promise<never>(() => {});
  const runOptions = {
    image: PINNED_IMAGE,
    args: ['image', 'alpine:3.20'],
    timeoutMs: 1_000,
    maxOutputBytes: 1024,
  };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('gives up removing a finished worker and keeps the scan result', async () => {
    const { backend, container } = createHarness({ stdout: '{"Results":[]}' });
    container.remove.mockImplementation(stalled);

    const kept = expect(backend.run(runOptions)).resolves.toMatchObject({
      stdout: '{"Results":[]}',
    });
    await vi.advanceTimersByTimeAsync(30_000);

    await kept;
  });

  test('gives up stopping, killing and removing a timed out worker', async () => {
    const { backend, container } = createHarness({ wait: stalled });
    container.stop.mockImplementation(stalled);
    container.kill.mockImplementation(stalled);
    container.remove.mockImplementation(stalled);

    const timedOut = expect(backend.run(runOptions)).rejects.toThrow(
      'Scanner worker timed out after 1000ms',
    );
    await vi.advanceTimersByTimeAsync(91_000);

    await timedOut;
    expect(container.kill).toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalled();
  });

  test.each([
    ['worker', 'containerRemove', 'Removal of a scanner worker'],
    ['volume', 'volumeRemove', 'Removal of a scan-input volume'],
  ] as const)('gives up removing a scan input %s', async (_label, request, message) => {
    const { backend, client } = createHarness({ volumeUsers: [{ Id: 'worker-1' }] });
    client[request].mockImplementation(stalled);

    const refused = expect(backend.removeInput('scan-1')).rejects.toThrow(
      `${message} did not answer within 30000ms`,
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
  });
});
