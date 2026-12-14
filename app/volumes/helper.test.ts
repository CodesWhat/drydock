import { VolumeBrowserError } from './errors.js';

const mockGetSelfContainerIdentifier = vi.hoisted(() => vi.fn());
const mockReadFileSync = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
}));
vi.mock('../triggers/providers/dockercompose/ComposePathBindMounts.js', () => ({
  getSelfContainerIdentifier: (...args: unknown[]) => mockGetSelfContainerIdentifier(...args),
}));

import {
  abortable,
  assertControllerOnDaemon,
  execInHelper,
  type HelperDockerApi,
  openHelper,
  readOwnContainerId,
  reapVolumeBrowserHelpers,
  resolveHelperImage,
} from './helper.js';

const SELF_IMAGE = `sha256:${'a'.repeat(64)}`;

function frame(kind: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

function createDocker(
  options: { selfInspect?: Record<string, unknown>; imageInspect?: () => Promise<unknown> } = {},
) {
  const container = {
    start: vi.fn().mockResolvedValue(undefined),
    exec: vi.fn(),
    getArchive: vi.fn(),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const docker = {
    getVolume: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({}) })),
    getContainer: vi.fn((_id: string) => ({
      inspect: vi
        .fn()
        .mockResolvedValue(
          options.selfInspect ?? { Id: 'self', Image: SELF_IMAGE, Config: { Hostname: 'abc' } },
        ),
      remove: container.remove,
    })),
    getImage: vi.fn((_id: string) => ({
      inspect: vi.fn(options.imageInspect ?? (() => Promise.resolve({ Id: SELF_IMAGE }))),
    })),
    createContainer: vi.fn().mockResolvedValue(container),
    listContainers: vi.fn().mockResolvedValue([]),
  };
  return { docker: docker as unknown as HelperDockerApi, container, mocks: docker };
}

async function reasonOf(promise: Promise<unknown>): Promise<VolumeBrowserError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VolumeBrowserError);
    return error as VolumeBrowserError;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSelfContainerIdentifier.mockReturnValue('abc');
  // No hostname bind mount in the mount table: not in a container, unless a test says so.
  mockReadFileSync.mockReturnValue('');
});

describe('abortable', () => {
  test('passes a result through', async () => {
    const controller = new AbortController();
    await expect(abortable(Promise.resolve(7), controller.signal)).resolves.toBe(7);
  });

  test('passes a rejection through', async () => {
    const controller = new AbortController();
    await expect(abortable(Promise.reject(new Error('nope')), controller.signal)).rejects.toThrow(
      'nope',
    );
  });

  test('rejects with the abort reason when aborted first', async () => {
    const controller = new AbortController();
    const pending = abortable(new Promise(() => undefined), controller.signal);
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
  });

  test('rejects at once when already aborted and swallows the late result', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already'));
    await expect(abortable(Promise.reject(new Error('late')), controller.signal)).rejects.toThrow(
      'already',
    );
  });
});

describe('resolveHelperImage', () => {
  test("uses the image id of Drydock's own container, found by hostname", async () => {
    const { docker, mocks } = createDocker();

    await expect(resolveHelperImage(docker)).resolves.toBe(SELF_IMAGE);

    expect(mocks.getContainer.mock.calls).toEqual([['abc']]);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('never falls back to the configured image name, which a tag can repoint', async () => {
    const { docker, mocks } = createDocker({
      selfInspect: { Config: { Hostname: 'abc', Image: 'codeswhat/drydock:1.9' } },
    });

    const error = await reasonOf(resolveHelperImage(docker));

    expect(error.status).toBe(501);
    expect(error.reason).toBe('not-containerized');
    expect(mocks.getImage).not.toHaveBeenCalled();
  });

  test('refuses an image that is a name rather than an immutable sha256 id', async () => {
    for (const Image of ['codeswhat/drydock:1.9', 'sha256:abc123', `sha256:${'A'.repeat(64)}`]) {
      const { docker } = createDocker({ selfInspect: { Image, Config: { Hostname: 'abc' } } });

      expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    }
  });

  test('requires the image id to exist on the target daemon', async () => {
    const { docker, mocks } = createDocker({
      imageInspect: () => Promise.reject(new Error('no such image')),
    });

    const error = await reasonOf(resolveHelperImage(docker));

    expect(error.status).toBe(501);
    expect(error.reason).toBe('not-containerized');
    expect(mocks.getImage).toHaveBeenCalledWith(SELF_IMAGE);
  });

  test('inspects the container id from the mount table, not the hostname, when it has one', async () => {
    mockReadFileSync.mockReturnValue(
      `36 35 8:1 /var/lib/docker/containers/${OWN_ID}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`,
    );
    mockGetSelfContainerIdentifier.mockReturnValue('custom-host');
    const { docker, mocks } = createDocker({
      selfInspect: { Id: OWN_ID, Image: SELF_IMAGE, Config: { Hostname: 'custom-host' } },
    });

    await expect(resolveHelperImage(docker)).resolves.toBe(SELF_IMAGE);

    expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID]]);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('refuses a container that answers to the mount table id but reports another', async () => {
    mockReadFileSync.mockReturnValue(
      `36 35 8:1 /var/lib/docker/containers/${OWN_ID}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`,
    );
    const { docker, mocks } = createDocker({
      selfInspect: { Id: 'c'.repeat(64), Image: SELF_IMAGE, Config: { Hostname: 'abc' } },
    });

    expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID]]);
    expect(mocks.getImage).not.toHaveBeenCalled();
  });

  test('does not fall back to the hostname when the mount table id is not on the daemon', async () => {
    mockReadFileSync.mockReturnValue(
      `36 35 8:1 /var/lib/docker/containers/${OWN_ID}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`,
    );
    const { docker, mocks } = createDocker();
    mocks.getContainer.mockImplementation(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      remove: vi.fn(),
    }));

    expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID]]);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('answers 501 without listing when the hostname inspect belongs to something else', async () => {
    const { docker, mocks } = createDocker({
      selfInspect: { Image: SELF_IMAGE, Config: { Hostname: 'someone-else' } },
    });

    expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getContainer.mock.calls).toEqual([['abc']]);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('answers 501 without listing when the hostname is not a container', async () => {
    const { docker, mocks } = createDocker();
    mocks.getContainer.mockImplementationOnce(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      remove: vi.fn(),
    }));

    expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('answers 501 without asking the daemon when there is no id and no usable hostname', async () => {
    mockGetSelfContainerIdentifier.mockReturnValue(null);
    const { docker, mocks } = createDocker();

    expect((await reasonOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getContainer).not.toHaveBeenCalled();
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  test('answers 501 when Drydock is not running in a container on the host', async () => {
    const { docker } = createDocker({ selfInspect: { Config: { Hostname: 'other' } } });

    const error = await reasonOf(resolveHelperImage(docker));

    expect(error.status).toBe(501);
    expect(error.reason).toBe('not-containerized');
  });

  test('answers 501 when the container reports no image at all', async () => {
    const { docker } = createDocker({ selfInspect: { Config: { Hostname: 'abc' } } });

    expect((await reasonOf(resolveHelperImage(docker))).status).toBe(501);
  });
});

const OWN_ID = 'b'.repeat(64);

describe('readOwnContainerId', () => {
  const mountinfo = (source: string) =>
    `36 35 8:1 ${source} /etc/hostname rw,relatime - ext4 /dev/sda1 rw\n`;

  test('reads the container id off the hostname bind mount', () => {
    mockReadFileSync.mockReturnValue(
      `1 0 0:1 / / rw - overlay overlay rw\n${mountinfo(`/var/lib/docker/containers/${OWN_ID}/hostname`)}`,
    );

    expect(readOwnContainerId()).toBe(OWN_ID);
    expect(mockReadFileSync).toHaveBeenCalledWith('/proc/self/mountinfo', 'utf8');
  });

  test('reads it under the podman layout too', () => {
    mockReadFileSync.mockReturnValue(
      mountinfo(`/var/lib/containers/storage/overlay-containers/${OWN_ID}/userdata/hostname`),
    );

    expect(readOwnContainerId()).toBe(OWN_ID);
  });

  test('answers undefined when no mount carries an id', () => {
    mockReadFileSync.mockReturnValue(mountinfo('/etc/hostname'));

    expect(readOwnContainerId()).toBeUndefined();
  });

  test('answers undefined when the file cannot be read', () => {
    mockReadFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(readOwnContainerId()).toBeUndefined();
  });
});

describe('assertControllerOnDaemon', () => {
  beforeEach(() => {
    mockReadFileSync.mockReturnValue(
      `36 35 8:1 /var/lib/docker/containers/${OWN_ID}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`,
    );
  });

  test('passes when the daemon holds a container with Drydock own id', async () => {
    const { docker, mocks } = createDocker({ selfInspect: { Id: OWN_ID } });

    await expect(assertControllerOnDaemon(docker)).resolves.toBeUndefined();

    expect(mocks.getContainer).toHaveBeenCalledWith(OWN_ID);
  });

  test('refuses a daemon with no container of that id', async () => {
    const { docker, mocks } = createDocker();
    mocks.getContainer.mockImplementation(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      remove: vi.fn(),
    }));

    const error = await reasonOf(assertControllerOnDaemon(docker));

    expect(error.status).toBe(501);
    expect(error.reason).toBe('not-containerized');
  });

  test('refuses a container that answers to the id but reports another one', async () => {
    const { docker } = createDocker({ selfInspect: { Id: 'c'.repeat(64) } });

    expect((await reasonOf(assertControllerOnDaemon(docker))).reason).toBe('not-containerized');
  });

  test('refuses when Drydock cannot read its own id, without asking the daemon', async () => {
    mockReadFileSync.mockReturnValue('');
    const { docker, mocks } = createDocker();

    expect((await reasonOf(assertControllerOnDaemon(docker))).reason).toBe('not-containerized');
    expect(mocks.getContainer).not.toHaveBeenCalled();
  });
});

describe('openHelper', () => {
  test('creates a locked-down helper from the image of Drydock itself', async () => {
    const { docker, mocks, container } = createDocker();

    const lease = await openHelper(docker, 'data-vol', 30_000);

    expect(mocks.createContainer).toHaveBeenCalledTimes(1);
    const options = mocks.createContainer.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      Image: SELF_IMAGE,
      Entrypoint: ['sleep'],
      Cmd: ['60'],
      User: '0:0',
      NetworkDisabled: true,
      Healthcheck: { Test: ['NONE'] },
      HostConfig: {
        Mounts: [
          {
            Type: 'volume',
            Source: 'data-vol',
            Target: '/v',
            ReadOnly: true,
            VolumeOptions: { NoCopy: true },
          },
        ],
        ReadonlyRootfs: true,
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        CapAdd: ['DAC_READ_SEARCH'],
        SecurityOpt: ['no-new-privileges'],
        Memory: 134_217_728,
        MemorySwap: 134_217_728,
        PidsLimit: 64,
        AutoRemove: true,
        Privileged: false,
      },
    });
    expect(options.Labels).toMatchObject({ 'dd.helper': 'volume-browser', 'dd.watch': 'false' });
    expect(options.Labels['dd.helper.run']).toEqual(expect.any(String));
    expect(options.HostConfig.Binds).toBeUndefined();
    expect(container.start).toHaveBeenCalledTimes(1);
    expect(lease.container).toBe(container);

    await lease.release();
  });

  test('mounts the volume read-only with only DAC_READ_SEARCH unless a write is asked for', async () => {
    const { docker, mocks } = createDocker();

    for (const options of [undefined, {}, { writable: false }]) {
      const lease = await openHelper(docker, 'data-vol', 30_000, options);
      await lease.release();
    }

    expect(mocks.createContainer).toHaveBeenCalledTimes(3);
    for (const [created] of mocks.createContainer.mock.calls) {
      expect(created.HostConfig.Mounts[0].ReadOnly).toBe(true);
      expect(created.HostConfig.CapAdd).toStrictEqual(['DAC_READ_SEARCH']);
    }
  });

  test('a writable helper mounts read-write and adds DAC_OVERRIDE and CHOWN, and nothing else changes', async () => {
    const { docker, mocks } = createDocker();
    const read = await openHelper(docker, 'data-vol', 30_000);
    const write = await openHelper(docker, 'data-vol', 30_000, { writable: true });

    const [readOptions, writeOptions] = mocks.createContainer.mock.calls.map(
      ([created]) => created,
    );
    expect(writeOptions.HostConfig.Mounts).toStrictEqual([
      {
        Type: 'volume',
        Source: 'data-vol',
        Target: '/v',
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      },
    ]);
    expect(writeOptions.HostConfig.CapAdd).toStrictEqual([
      'DAC_READ_SEARCH',
      'DAC_OVERRIDE',
      'CHOWN',
    ]);
    // Everything else, including the dd.helper.run label, is the same.
    const strip = (options: Record<string, any>) => ({
      ...options,
      Labels: { ...options.Labels, 'dd.helper.run': undefined },
      HostConfig: {
        ...options.HostConfig,
        Mounts: undefined,
        CapAdd: undefined,
      },
    });
    expect(strip(writeOptions)).toStrictEqual(strip(readOptions));
    expect(writeOptions.HostConfig).toMatchObject({
      ReadonlyRootfs: true,
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Privileged: false,
    });
    await read.release();
    await write.release();
  });

  test('keeps the helper alive for the request timeout plus a margin', async () => {
    const { docker, mocks } = createDocker();

    const lease = await openHelper(docker, 'data-vol', 600_000);

    expect(mocks.createContainer.mock.calls[0]?.[0].Cmd).toStrictEqual(['630']);
    await lease.release();
  });

  test('force-removes the helper on release, once', async () => {
    const { docker, container } = createDocker();
    const lease = await openHelper(docker, 'v', 30_000);

    await lease.release();
    await lease.release();

    expect(container.remove).toHaveBeenCalledTimes(1);
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('release does not throw when the helper is already gone', async () => {
    const { docker, container } = createDocker();
    container.remove.mockRejectedValue(new Error('404 no such container'));
    const lease = await openHelper(docker, 'v', 30_000);

    await expect(lease.release()).resolves.toBeUndefined();
  });

  test('removes the helper when it fails to start', async () => {
    const { docker, container } = createDocker();
    container.start.mockRejectedValue(new Error('cannot start'));

    await expect(openHelper(docker, 'v', 30_000)).rejects.toThrow('cannot start');

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('leaves nothing to remove when create fails', async () => {
    const { docker, container, mocks } = createDocker();
    mocks.createContainer.mockRejectedValue(new Error('no such image'));

    await expect(openHelper(docker, 'v', 30_000)).rejects.toThrow('no such image');

    expect(container.remove).not.toHaveBeenCalled();
  });

  test('creates nothing when the image cannot be resolved', async () => {
    const { docker, mocks } = createDocker({ selfInspect: { Config: { Hostname: 'other' } } });

    expect((await reasonOf(openHelper(docker, 'v', 30_000))).status).toBe(501);

    expect(mocks.createContainer).not.toHaveBeenCalled();
  });

  describe('timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    test('aborts the lease signal and removes the helper after the timeout', async () => {
      const { docker, container } = createDocker();
      const lease = await openHelper(docker, 'v', 5_000);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(lease.signal.aborted).toBe(true);
      expect((lease.signal.reason as VolumeBrowserError).status).toBe(504);
      await lease.release();
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });

    test('does not fire once released', async () => {
      const { docker } = createDocker();
      const lease = await openHelper(docker, 'v', 5_000);

      await lease.release();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(lease.signal.aborted).toBe(false);
    });

    test('times out a create that never answers and removes the helper if it shows up late', async () => {
      const { docker, container, mocks } = createDocker();
      let finishCreate: (value: unknown) => void = () => undefined;
      mocks.createContainer.mockReturnValue(
        new Promise((resolve) => {
          finishCreate = resolve;
        }),
      );

      const opening = reasonOf(openHelper(docker, 'v', 5_000));
      await vi.advanceTimersByTimeAsync(5_000);
      const error = await opening;

      expect(error.status).toBe(504);
      expect(error.reason).toBe('timeout');
      expect(container.remove).not.toHaveBeenCalled();

      finishCreate(container);
      await vi.advanceTimersByTimeAsync(0);

      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });
  });
});

describe('execInHelper', () => {
  function leaseWith(chunks: Buffer[], signal = new AbortController().signal) {
    const exec = { start: vi.fn().mockResolvedValue(chunks) };
    const container = { exec: vi.fn().mockResolvedValue(exec) };
    return {
      lease: { container, signal, release: vi.fn() } as never,
      container,
      exec,
    };
  }

  test('runs the command without a shell and demultiplexes stdout and stderr', async () => {
    const payload = Buffer.concat([
      frame(1, '{"ok":'),
      frame(2, 'warn'),
      frame(0, 'ignored'),
      frame(1, 'true}'),
    ]);
    const { lease, container, exec } = leaseWith([payload.subarray(0, 11), payload.subarray(11)]);

    const output = await execInHelper(lease, ['node', '-e', 'x', '--', 'list']);

    expect(output).toStrictEqual({ stdout: '{"ok":true}', stderr: 'warn' });
    expect(container.exec).toHaveBeenCalledWith({
      Cmd: ['node', '-e', 'x', '--', 'list'],
      AttachStdout: true,
      AttachStderr: true,
      User: '0:0',
      WorkingDir: '/',
    });
    expect(exec.start).toHaveBeenCalledWith({ hijack: true, stdin: false });
  });

  test('keeps only the start of a long stderr', async () => {
    const { lease } = leaseWith([frame(2, 'e'.repeat(5000))]);

    const output = await execInHelper(lease, ['node']);

    expect(output.stderr).toHaveLength(2048);
  });

  test('refuses output beyond the cap', async () => {
    const big = frame(1, 'x'.repeat(1024 * 1024));
    const { lease } = leaseWith(Array.from({ length: 9 }, () => big));

    const error = await reasonOf(execInHelper(lease, ['node']));

    expect(error.status).toBe(502);
    expect(error.reason).toBe('output-too-large');
  });

  test('gives up when the lease is aborted', async () => {
    const controller = new AbortController();
    controller.abort(new VolumeBrowserError(504, 'timed out', 'timeout'));
    const { lease } = leaseWith([], controller.signal);

    expect((await reasonOf(execInHelper(lease, ['node']))).status).toBe(504);
  });
});

describe('reapVolumeBrowserHelpers', () => {
  const OLD_RUN = '0b9d2a52-7c1e-4e55-8f0a-6f1f3c9a2d11';
  const helper = (id: string, run: string = OLD_RUN, imageId: string = SELF_IMAGE) => ({
    Id: id,
    ImageID: imageId,
    Labels: { 'dd.helper': 'volume-browser', 'dd.helper.run': run },
  });
  const createLogger = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() });

  test('removes every leftover labelled helper', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([helper('h1'), helper('h2')]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(2);

    expect(mocks.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['dd.helper=volume-browser'] },
    });
    expect(mocks.getContainer).toHaveBeenCalledWith('h1');
    expect(mocks.getContainer).toHaveBeenCalledWith('h2');
    expect(container.remove).toHaveBeenCalledTimes(2);
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('reports the count to the logger', async () => {
    const { docker, mocks } = createDocker();
    mocks.listContainers.mockResolvedValue([helper('h1')]);
    const log = createLogger();

    await reapVolumeBrowserHelpers(docker, log);

    expect(log.info).toHaveBeenCalledWith('Removed 1 leftover volume browser helper container(s)');
  });

  describe('a label alone is never enough', () => {
    const OTHER_IMAGE = `sha256:${'d'.repeat(64)}`;

    test('leaves a workload from another image alone, however it got the helper label', async () => {
      const { docker, mocks, container } = createDocker();
      // An image publisher can bake dd.helper and a plausible run id into an image.
      mocks.listContainers.mockResolvedValue([helper('workload', OLD_RUN, OTHER_IMAGE)]);
      const log = createLogger();

      await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

      expect(container.remove).not.toHaveBeenCalled();
      expect(mocks.getContainer).not.toHaveBeenCalledWith('workload');
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('workload'));
      expect(log.info).not.toHaveBeenCalled();
    });

    test('leaves a container alone when the daemon reports no image id for it', async () => {
      const { docker, mocks, container } = createDocker();
      mocks.listContainers.mockResolvedValue([
        { Id: 'no-image', Labels: helper('x').Labels },
        { ...helper('blank-image'), ImageID: '' },
      ]);

      await expect(reapVolumeBrowserHelpers(docker, createLogger())).resolves.toBe(0);

      expect(container.remove).not.toHaveBeenCalled();
    });

    test('leaves a container alone when its run id is not one Drydock generates', async () => {
      const { docker, mocks, container } = createDocker();
      mocks.listContainers.mockResolvedValue([
        helper('a', 'old-run'),
        helper('b', ''),
        helper('c', `${OLD_RUN}-extra`),
        helper('d', OLD_RUN.toUpperCase()),
        { Id: 'e', ImageID: SELF_IMAGE, Labels: { 'dd.helper': 'volume-browser' } },
      ]);
      const log = createLogger();

      await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

      expect(container.remove).not.toHaveBeenCalled();
      expect(log.debug).toHaveBeenCalledTimes(5);
    });

    test('removes the matching helper and spares the lookalike in the same listing', async () => {
      const { docker, mocks } = createDocker();
      mocks.listContainers.mockResolvedValue([
        helper('real'),
        helper('lookalike', OLD_RUN, OTHER_IMAGE),
      ]);

      await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);

      expect(mocks.getContainer).toHaveBeenCalledWith('real');
      expect(mocks.getContainer).not.toHaveBeenCalledWith('lookalike');
    });

    test("removes nothing when Drydock's own image cannot be resolved", async () => {
      const { docker, mocks, container } = createDocker({
        selfInspect: { Config: { Hostname: 'other' } },
      });
      mocks.listContainers.mockResolvedValue([helper('h1')]);
      const log = createLogger();

      await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

      expect(mocks.listContainers).not.toHaveBeenCalled();
      expect(container.remove).not.toHaveBeenCalled();
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Skipping'));
    });
  });

  test('never touches a container that lacks the helper label, even if the daemon ignored the filter', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([
      { Id: 'real', Labels: { 'com.example': 'x' } },
      { Id: 'bare' },
      { Id: 'other-helper', Labels: { 'dd.helper': 'something-else' } },
    ]);
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

    expect(container.remove).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  test('skips a helper that a request in this process still owns', async () => {
    const { docker, mocks, container } = createDocker();
    const lease = await openHelper(docker, 'v', 30_000);
    const runId = mocks.createContainer.mock.calls[0]?.[0].Labels['dd.helper.run'];
    mocks.listContainers.mockResolvedValue([helper('live', runId), helper('stale')]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);

    expect(mocks.getContainer).toHaveBeenCalledWith('stale');
    expect(mocks.getContainer).not.toHaveBeenCalledWith('live');

    await lease.release();
    container.remove.mockClear();
    mocks.listContainers.mockResolvedValue([helper('live', runId)]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);
  });

  test('keeps going when one removal fails', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([helper('h1'), helper('h2')]);
    container.remove.mockRejectedValueOnce(new Error('already gone'));

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);
  });

  test('swallows a daemon failure and says so', async () => {
    const { docker, mocks } = createDocker();
    mocks.listContainers.mockRejectedValue(new Error('daemon down'));
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to reap volume browser helpers'),
    );
  });

  describe("finding Drydock's own container costs one inspect and never a scan", () => {
    const HELPER_LIST = { all: true, filters: { label: ['dd.helper=volume-browser'] } };

    beforeEach(() => {
      mockReadFileSync.mockReturnValue(
        `36 35 8:1 /var/lib/docker/containers/${OWN_ID}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`,
      );
    });

    test('a local watcher inspects its own id once and reaps', async () => {
      const { docker, mocks, container } = createDocker({
        selfInspect: { Id: OWN_ID, Image: SELF_IMAGE, Config: { Hostname: 'abc' } },
      });
      mocks.listContainers.mockResolvedValue([helper('h1')]);

      await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);

      expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID], ['h1']]);
      expect(mocks.listContainers.mock.calls).toEqual([[HELPER_LIST]]);
      expect(container.remove).toHaveBeenCalledTimes(1);
    });

    test('a custom hostname still resolves by the mount table id, with no list', async () => {
      mockGetSelfContainerIdentifier.mockReturnValue('my-custom-host');
      const { docker, mocks } = createDocker();
      mocks.getContainer.mockImplementation((id: string) => ({
        inspect:
          id === OWN_ID
            ? vi.fn().mockResolvedValue({ Id: OWN_ID, Image: SELF_IMAGE })
            : vi.fn().mockRejectedValue(new Error('404 no such container')),
        remove: vi.fn().mockResolvedValue(undefined),
      }));
      mocks.listContainers.mockResolvedValue([helper('h1')]);

      await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);

      expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID], ['h1']]);
      expect(mocks.listContainers.mock.calls).toEqual([[HELPER_LIST]]);
    });

    test('a remote watcher without that id skips the reap after exactly one inspect', async () => {
      const { docker, mocks } = createDocker();
      const inspect = vi.fn().mockRejectedValue(new Error('404 no such container'));
      mocks.getContainer.mockImplementation(() => ({ inspect, remove: vi.fn() }));
      const log = createLogger();

      await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

      expect(mocks.getContainer.mock.calls).toEqual([[OWN_ID]]);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(mocks.listContainers).not.toHaveBeenCalled();
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Skipping'));
      expect(log.warn).not.toHaveBeenCalled();
    });
  });

  test('copes with a docker api that cannot list containers and no logger', async () => {
    await expect(reapVolumeBrowserHelpers({} as HelperDockerApi)).resolves.toBe(0);
  });
});
