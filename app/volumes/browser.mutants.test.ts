import { Readable } from 'node:stream';
import { VolumeBrowserError } from './errors.js';

const mockGetSelfContainerIdentifier = vi.hoisted(() => vi.fn());

// The host's real mount table says nothing about the fake daemon: Drydock is found by hostname here.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) =>
    args[0] === '/proc/self/mountinfo' ? '' : actual.readFileSync(...args);
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});
vi.mock('../triggers/providers/dockercompose/ComposePathBindMounts.js', () => ({
  getSelfContainerIdentifier: (...args: unknown[]) => mockGetSelfContainerIdentifier(...args),
}));

import { listVolumeFiles, openVolumeDownload } from './browser.js';
import type { HelperDockerApi } from './helper.js';
import { normalizeVolumePath } from './path.js';

function frame(kind: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

function tarFile(name: string, content: string): Buffer {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 'latin1');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write('0', 156, 'latin1');
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
    Buffer.alloc(1024),
  ]);
}

function createDocker() {
  const exec = { start: vi.fn() };
  const container = {
    start: vi.fn().mockResolvedValue(undefined),
    exec: vi.fn().mockResolvedValue(exec),
    getArchive: vi.fn(),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const volume = { inspect: vi.fn().mockResolvedValue({ Name: 'data' }) };
  const docker = {
    getVolume: vi.fn(() => volume),
    getContainer: vi.fn(() => ({
      inspect: vi
        .fn()
        .mockResolvedValue({ Image: `sha256:${'a'.repeat(64)}`, Config: { Hostname: 'abc' } }),
      remove: container.remove,
    })),
    getImage: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({}) })),
    createContainer: vi.fn().mockResolvedValue(container),
    listContainers: vi.fn().mockResolvedValue([]),
  };
  return {
    docker: docker as unknown as HelperDockerApi,
    container,
    exec,
    volume,
    printed(value: unknown, stderr = '') {
      exec.start.mockResolvedValue([
        frame(1, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`),
        ...(stderr ? [frame(2, stderr)] : []),
      ]);
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<VolumeBrowserError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VolumeBrowserError);
    return error as VolumeBrowserError;
  }
  throw new Error('expected a rejection');
}

const file = (name: string, size = 1) => ({
  name,
  type: 'file',
  size,
  mtime: '2026-12-01T00:00:00.000Z',
  mode: 0o644,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSelfContainerIdentifier.mockReturnValue('abc');
});

describe('volume browser error messages', () => {
  test.each([
    ['not-found', 'Path not found in the volume'],
    ['not-a-directory', 'The path is not a directory'],
    ['symlink', 'The path goes through a symlink; symlinks are listed but never followed'],
    ['bad-path', 'The path is not valid'],
    ['permission-denied', 'The helper is not allowed to read this path'],
    ['is-directory', 'The target is a directory; an upload only writes a regular file'],
    ['special-file', 'The target is a device, socket or fifo'],
    ['exists', 'A file already exists at that path; pass overwrite=true to replace it'],
    ['length-mismatch', 'The request body does not match its Content-Length'],
    ['io', 'The helper could not read the path'],
    ['something-new', 'The helper failed'],
  ])('tells the caller what the helper code %s means', async (code, message) => {
    const { docker, printed } = createDocker();
    printed({ ok: false, code });

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/x')));

    expect(error.message).toBe(message);
  });

  test('says the volume is not on this watcher', async () => {
    const { docker, volume } = createDocker();
    volume.inspect.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 }));

    const error = await rejection(listVolumeFiles(docker, 'nope', normalizeVolumePath('/')));

    expect(error.message).toBe('Volume not found on this watcher');
  });

  test('says the helper returned no listing', async () => {
    const { docker, printed } = createDocker();
    printed({ ok: true });

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.status).toBe(502);
    expect(error.message).toBe('The helper returned no listing');
  });
});

describe('volume browser unusable helper output', () => {
  test('refuses a literal null result instead of dereferencing it', async () => {
    const { docker, printed } = createDocker();
    printed('null\n');

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.status).toBe(502);
    expect(error.reason).toBe('helper-failed');
    expect(error.message).toBe('The helper returned no usable result');
  });

  test('quotes only the first 200 characters of stderr', async () => {
    const { docker, printed } = createDocker();
    printed('not json', `${'a'.repeat(200)}${'b'.repeat(50)}`);

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.message).toBe(`The helper returned no usable result: ${'a'.repeat(200)}`);
  });

  test('trims stderr before it is quoted', async () => {
    const { docker, printed } = createDocker();
    printed('not json', `${' '.repeat(250)}boom\n`);

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.message).toBe('The helper returned no usable result: boom');
  });
});

describe('volume browser download messages and size boundary', () => {
  const options = { raw: false, maxBytes: 1024 };
  const statResult = (entry: Record<string, unknown>) => ({ ok: true, entry });

  test('words the symlink refusal', async () => {
    const { docker, printed } = createDocker();
    printed(statResult({ ...file('link'), type: 'symlink', target: '/etc' }));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/link'), options),
    );

    expect(error.message).toBe('The path is a symlink; symlinks are listed but never followed');
  });

  test('words the special file refusal', async () => {
    const { docker, printed } = createDocker();
    printed(statResult({ ...file('pipe'), type: 'other' }));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/pipe'), options),
    );

    expect(error.message).toBe('Only regular files and directories can be downloaded');
  });

  test('words the raw directory refusal', async () => {
    const { docker, printed } = createDocker();
    printed(statResult({ ...file('sub', 4096), type: 'dir' }));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), { ...options, raw: true }),
    );

    expect(error.message).toBe('raw downloads need a regular file');
  });

  test('words the size refusal and names the cap, for a statted file', async () => {
    const { docker, printed } = createDocker();
    printed(statResult(file('big.bin', 1025)));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/big.bin'), options),
    );

    expect(error.reason).toBe('too-large');
    expect(error.message).toBe('The file is larger than the 1024 byte download limit');
  });

  test('allows a statted file exactly at the cap', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('exact.bin', 1024)));
    container.getArchive.mockResolvedValue(Readable.from([Buffer.alloc(0)], { objectMode: false }));

    const download = await openVolumeDownload(
      docker,
      'data',
      normalizeVolumePath('/exact.bin'),
      options,
    );

    expect(download.contentType).toBe('application/x-tar');
    await download.lease.release();
  });

  test('words the size refusal for a raw file that grew past the cap', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('growing', 10)));
    container.getArchive.mockResolvedValue(
      Readable.from([tarFile('growing', 'x'.repeat(1025))], { objectMode: false }),
    );

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/growing'), {
        raw: true,
        maxBytes: 1024,
      }),
    );

    expect(error.reason).toBe('too-large');
    expect(error.message).toBe('The file is larger than the 1024 byte download limit');
  });

  test('serves a raw file that grew to exactly the cap', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('exact', 10)));
    container.getArchive.mockResolvedValue(
      Readable.from([tarFile('exact', 'x'.repeat(1024))], { objectMode: false }),
    );

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/exact'), {
      raw: true,
      maxBytes: 1024,
    });

    expect(download.contentLength).toBe(1024);
    download.stream.destroy();
    await download.lease.release();
  });
});
