import { PassThrough } from 'node:stream';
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
  execInHelper,
  type HelperDockerApi,
  openHelper,
  reapVolumeBrowserHelpers,
  resolveHelperImage,
} from './helper.js';

const SELF_IMAGE = `sha256:${'a'.repeat(64)}`;
const RUN = '0b9d2a52-7c1e-4e55-8f0a-6f1f3c9a2d11';
const NOT_CONTAINERIZED =
  "Volume browsing reuses Drydock's own image for its helper, and Drydock's container could not be found on this watcher's Docker host";

function frame(kind: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

function createDocker(selfInspect: Record<string, unknown> = {}) {
  const container = {
    start: vi.fn().mockResolvedValue(undefined),
    exec: vi.fn(),
    getArchive: vi.fn(),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const docker = {
    getVolume: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({}) })),
    getContainer: vi.fn((_id: string) => ({
      inspect: vi.fn().mockResolvedValue({
        Id: 'self',
        Image: SELF_IMAGE,
        Config: { Hostname: 'abc' },
        ...selfInspect,
      }),
      remove: container.remove,
    })),
    getImage: vi.fn((_id: string) => ({ inspect: vi.fn().mockResolvedValue({}) })),
    createContainer: vi.fn().mockResolvedValue(container),
    listContainers: vi.fn().mockResolvedValue([]),
  };
  return { docker: docker as unknown as HelperDockerApi, container, mocks: docker };
}

async function rejectionOf(promise: Promise<unknown>): Promise<VolumeBrowserError> {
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
  mockReadFileSync.mockReturnValue('');
});

describe('abortable listener hygiene', () => {
  test('listens for the abort once and stops listening when the work settles', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');

    await abortable(Promise.resolve(1), controller.signal);
    await Promise.resolve();

    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
  });
});

describe('helper image resolution', () => {
  test('words the refusal', async () => {
    const { docker } = createDocker({ Config: { Hostname: 'other' } });

    const error = await rejectionOf(resolveHelperImage(docker));

    expect(error.status).toBe(501);
    expect(error.message).toBe(NOT_CONTAINERIZED);
  });

  test.each([
    ['a prefix before sha256', `x${SELF_IMAGE}`],
    ['trailing characters after the digest', `${SELF_IMAGE}00`],
  ])('refuses an image id with %s', async (_label, Image) => {
    const { docker, mocks } = createDocker({ Image });

    expect((await rejectionOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getImage).not.toHaveBeenCalled();
  });

  test('refuses an image that is not a string even when it would print as an id', async () => {
    const { docker, mocks } = createDocker({ Image: [SELF_IMAGE] });

    expect((await rejectionOf(resolveHelperImage(docker))).reason).toBe('not-containerized');
    expect(mocks.getImage).not.toHaveBeenCalled();
  });
});

describe('helper container options', () => {
  test('runs from the root directory', async () => {
    const { docker, mocks } = createDocker();

    const lease = await openHelper(docker, 'data', 30_000);

    expect(mocks.createContainer.mock.calls[0]?.[0].WorkingDir).toBe('/');
    await lease.release();
  });

  test('words the timeout', async () => {
    vi.useFakeTimers();
    try {
      const { docker, mocks } = createDocker();
      mocks.getContainer.mockImplementation(() => ({
        inspect: () => new Promise(() => undefined),
        remove: vi.fn(),
      }));

      const pending = rejectionOf(openHelper(docker, 'data', 5_000));
      await vi.advanceTimersByTimeAsync(5_000);
      const error = await pending;

      expect(error.status).toBe(504);
      expect(error.message).toBe('The volume browser request timed out');
    } finally {
      vi.useRealTimers();
    }
  });

  test('release waits for the helper to be removed', async () => {
    const { docker, container } = createDocker();
    let finishRemoval: () => void = () => undefined;
    container.remove.mockReturnValue(
      new Promise<void>((resolve) => {
        finishRemoval = resolve;
      }),
    );
    const lease = await openHelper(docker, 'data', 30_000);
    let released = false;

    const releasing = lease.release().then(() => {
      released = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(container.remove).toHaveBeenCalledWith({ force: true });
    expect(released).toBe(false);

    finishRemoval();
    await releasing;
    expect(released).toBe(true);
  });
});

describe('reaping helpers', () => {
  const helper = (id: string, labels: Record<string, string>, imageId = SELF_IMAGE) => ({
    Id: id,
    ImageID: imageId,
    Labels: labels,
  });
  const good = { 'dd.helper': 'volume-browser', 'dd.helper.run': RUN };

  test('keeps a container whose run id only contains a valid one', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([
      helper('prefixed', { ...good, 'dd.helper.run': `zz${RUN}` }),
    ]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(0);

    expect(container.remove).not.toHaveBeenCalled();
  });

  test('keeps a container that carries another value of the helper label', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([helper('imposter', { ...good, 'dd.helper': 'other' })]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(0);

    expect(container.remove).not.toHaveBeenCalled();
  });

  test('keeps going past a refused container when there is no logger', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([
      helper('foreign', good, `sha256:${'d'.repeat(64)}`),
      helper('stale', good),
    ]);

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(1);

    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  test('does not need a debug logger to refuse a container', async () => {
    const { docker, mocks, container } = createDocker();
    mocks.listContainers.mockResolvedValue([
      helper('foreign', good, `sha256:${'d'.repeat(64)}`),
      helper('stale', good),
    ]);
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(1);

    expect(container.remove).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('does not need a debug logger when there is no trusted image', async () => {
    const { docker } = createDocker({ Config: { Hostname: 'other' } });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(reapVolumeBrowserHelpers(docker, log)).resolves.toBe(0);

    expect(log.warn).not.toHaveBeenCalled();
  });

  test('swallows a daemon failure when there is no logger', async () => {
    const { docker, mocks } = createDocker();
    mocks.listContainers.mockRejectedValue(new Error('daemon down'));

    await expect(reapVolumeBrowserHelpers(docker)).resolves.toBe(0);
  });
});

describe('exec in the helper', () => {
  function leaseWith(chunks: Buffer[]) {
    const exec = { start: vi.fn().mockResolvedValue(chunks) };
    const container = { exec: vi.fn().mockResolvedValue(exec) };
    return { container, signal: new AbortController().signal, release: vi.fn() } as never;
  }

  test('accepts stdout exactly at the 8 MiB cap', async () => {
    const piece = frame(1, 'x'.repeat(1024 * 1024));
    const lease = leaseWith(Array.from({ length: 8 }, () => piece));

    const output = await execInHelper(lease, ['node']);

    expect(output.stdout).toHaveLength(8 * 1024 * 1024);
  });

  test('words the output cap refusal', async () => {
    const piece = frame(1, 'x'.repeat(1024 * 1024));
    const lease = leaseWith([...Array.from({ length: 8 }, () => piece), frame(1, 'x')]);

    const error = await rejectionOf(execInHelper(lease, ['node']));

    expect(error.message).toBe('The helper produced more output than the browser accepts');
  });

  test('ignores an error on the exec connection after the command answered', async () => {
    const stream = new PassThrough();
    const on = vi.spyOn(stream, 'on');
    const container = {
      exec: vi.fn().mockResolvedValue({ start: vi.fn().mockResolvedValue(stream) }),
    };
    const lease = { container, signal: new AbortController().signal, release: vi.fn() } as never;
    const body = new PassThrough();

    const running = execInHelper(lease, ['node'], { stdin: body });
    await new Promise((resolve) => setImmediate(resolve));
    stream.push(frame(1, '{}'));
    stream.push(null);
    body.end();

    await expect(running).resolves.toStrictEqual({ stdout: '{}', stderr: '' });
    // The first listener on the connection is the one that swallows late errors; everything
    // else (pipe, async iteration) attaches after it.
    expect(on.mock.calls[0]?.[0]).toBe('error');
    expect(() => stream.emit('error', new Error('broken pipe'))).not.toThrow();
  });
});
