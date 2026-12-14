import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { VolumeBrowserError } from './errors.js';

const mockGetSelfContainerIdentifier = vi.hoisted(() => vi.fn());
const mockResolveSelfContainerIdentity = vi.hoisted(() => vi.fn());

vi.mock('../triggers/providers/dockercompose/ComposePathBindMounts.js', () => ({
  getSelfContainerIdentifier: (...args: unknown[]) => mockGetSelfContainerIdentifier(...args),
}));
vi.mock('../triggers/providers/docker/SelfContainerIdentity.js', () => ({
  resolveSelfContainerIdentity: (...args: unknown[]) => mockResolveSelfContainerIdentity(...args),
}));

import {
  getMaxDownloadBytes,
  getMaxUploadBytes,
  HELPER_SCRIPT,
  listVolumeFiles,
  openVolumeDownload,
  uploadVolumeFile,
} from './browser.js';
import type { HelperDockerApi } from './helper.js';
import { normalizeVolumePath } from './path.js';

const execFileAsync = promisify(execFile);

function frame(kind: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

function tarFile(name: string, content: string, typeflag = '0'): Buffer {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 'latin1');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write(typeflag, 156, 'latin1');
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
    putArchive: vi.fn(),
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
    mocks: docker,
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

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const file = (name: string, size = 1) => ({
  name,
  type: 'file',
  size,
  mtime: '2026-12-01T00:00:00.000Z',
  mode: 0o644,
});
const dir = (name: string) => ({ ...file(name, 4096), type: 'dir', mode: 0o755 });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSelfContainerIdentifier.mockReturnValue('abc');
  mockResolveSelfContainerIdentity.mockResolvedValue(null);
});

describe('getMaxDownloadBytes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('defaults to 512 MiB', () => {
    expect(getMaxDownloadBytes()).toBe(512 * 1024 * 1024);
  });

  test('is configurable', () => {
    vi.stubEnv('DD_VOLUME_BROWSER_MAX_DOWNLOAD_BYTES', '2048');
    expect(getMaxDownloadBytes()).toBe(2048);
  });

  test('ignores an unusable value', () => {
    vi.stubEnv('DD_VOLUME_BROWSER_MAX_DOWNLOAD_BYTES', 'lots');
    expect(getMaxDownloadBytes()).toBe(512 * 1024 * 1024);
  });
});

describe('getMaxUploadBytes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('defaults to 512 MiB', () => {
    expect(getMaxUploadBytes()).toBe(512 * 1024 * 1024);
  });

  test('is configurable', () => {
    vi.stubEnv('DD_VOLUME_BROWSER_MAX_UPLOAD_BYTES', '4096');
    expect(getMaxUploadBytes()).toBe(4096);
  });

  test('ignores an unusable value', () => {
    vi.stubEnv('DD_VOLUME_BROWSER_MAX_UPLOAD_BYTES', 'lots');
    expect(getMaxUploadBytes()).toBe(512 * 1024 * 1024);
  });
});

describe('listVolumeFiles', () => {
  test('runs the fixed script with the path as a plain argument and parses the listing', async () => {
    const { docker, container, exec, printed, mocks } = createDocker();
    printed({
      ok: true,
      entries: [
        file('z.txt'),
        file('a.txt'),
        dir('sub'),
        { ...file('link'), type: 'symlink', target: '/etc/passwd' },
      ],
      truncated: false,
    });
    mocks.listContainers.mockResolvedValue([{ Id: 'app', Labels: {} }]);

    const listing = await listVolumeFiles(
      docker,
      'data',
      normalizeVolumePath('/sub dir/x; rm -rf'),
    );

    expect(container.exec).toHaveBeenCalledTimes(1);
    const command = container.exec.mock.calls[0]?.[0].Cmd as string[];
    expect(command.slice(0, 2)).toStrictEqual(['node', '-e']);
    expect(command[2]).toBe(HELPER_SCRIPT);
    expect(command.slice(3)).toStrictEqual(['--', 'list', '/v', '/sub dir/x; rm -rf', '1000']);
    expect(exec.start).toHaveBeenCalledWith({ hijack: true, stdin: false });
    expect(listing).toStrictEqual({
      path: '/sub dir/x; rm -rf',
      entries: [
        dir('sub'),
        file('a.txt'),
        { ...file('link'), type: 'symlink', target: '/etc/passwd' },
        file('z.txt'),
      ],
      truncated: false,
      inUse: true,
    });
    expect(mocks.listContainers).toHaveBeenCalledWith({ filters: { volume: ['data'] } });
  });

  test('passes the truncation flag through', async () => {
    const { docker, printed } = createDocker();
    printed({ ok: true, entries: [file('a')], truncated: true });

    expect(await listVolumeFiles(docker, 'data', normalizeVolumePath('/'))).toMatchObject({
      truncated: true,
    });
  });

  test('reports a volume only the helper touches as not in use', async () => {
    const { docker, printed, mocks } = createDocker();
    printed({ ok: true, entries: [], truncated: false });
    mocks.listContainers.mockResolvedValue([
      { Id: 'helper', Labels: { 'dd.helper': 'volume-browser' } },
      { Id: 'bare' },
    ]);

    expect(await listVolumeFiles(docker, 'data', normalizeVolumePath('/'))).toMatchObject({
      inUse: true,
    });

    mocks.listContainers.mockResolvedValue([
      { Id: 'helper', Labels: { 'dd.helper': 'volume-browser' } },
    ]);
    expect(await listVolumeFiles(docker, 'data', normalizeVolumePath('/'))).toMatchObject({
      inUse: false,
    });
  });

  test('reports usage as unknown when the container list fails', async () => {
    const { docker, printed, mocks } = createDocker();
    printed({ ok: true, entries: [], truncated: false });
    mocks.listContainers.mockRejectedValue(new Error('daemon busy'));

    expect(await listVolumeFiles(docker, 'data', normalizeVolumePath('/'))).toMatchObject({
      inUse: null,
    });
  });

  test('answers 404 for a volume the host does not have, before starting a helper', async () => {
    const { docker, volume, mocks } = createDocker();
    volume.inspect.mockRejectedValue(
      Object.assign(new Error('no such volume'), { statusCode: 404 }),
    );

    const error = await rejection(listVolumeFiles(docker, 'nope', normalizeVolumePath('/')));

    expect(error.status).toBe(404);
    expect(error.reason).toBe('volume-not-found');
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });

  test('lets an unexpected volume lookup failure through', async () => {
    const { docker, volume } = createDocker();
    volume.inspect.mockRejectedValue(new Error('daemon down'));

    await expect(listVolumeFiles(docker, 'data', normalizeVolumePath('/'))).rejects.toThrow(
      'daemon down',
    );
  });

  test.each([
    ['not-found', 404, 'path-not-found'],
    ['not-a-directory', 400, 'not-a-directory'],
    ['symlink', 400, 'symlink'],
    ['bad-path', 400, 'invalid-path'],
    ['permission-denied', 403, 'permission-denied'],
    ['io', 502, 'helper-failed'],
    ['something-new', 502, 'helper-failed'],
  ])('maps the helper code %s to %i', async (code, status, reason) => {
    const { docker, printed } = createDocker();
    printed({ ok: false, code });

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/x')));

    expect(error.status).toBe(status);
    expect(error.reason).toBe(reason);
  });

  test('fails when the helper prints something that is not a result', async () => {
    const { docker, printed } = createDocker();
    printed('Segmentation fault\n', 'node: out of memory');

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.status).toBe(502);
    expect(error.reason).toBe('helper-failed');
    expect(error.message).toContain('node: out of memory');
  });

  test('fails without a detail when the helper printed nothing at all', async () => {
    const { docker, printed } = createDocker();
    printed('');

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.message).toBe('The helper returned no usable result');
  });

  test('fails when a successful result carries no entries', async () => {
    const { docker, printed } = createDocker();
    printed({ ok: true });

    expect(
      (await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')))).reason,
    ).toBe('helper-failed');
  });

  test('removes the helper after a successful listing', async () => {
    const { docker, container, printed } = createDocker();
    printed({ ok: true, entries: [], truncated: false });

    await listVolumeFiles(docker, 'data', normalizeVolumePath('/'));

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('removes the helper after a failed listing', async () => {
    const { docker, container, printed } = createDocker();
    printed({ ok: false, code: 'io' });

    await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('removes the helper and answers 504 when the helper hangs past the timeout', async () => {
    vi.useFakeTimers();
    try {
      const { docker, container, exec } = createDocker();
      exec.start.mockReturnValue(new Promise(() => undefined));

      const pending = rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await pending;

      expect(error.status).toBe(504);
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('answers 501 without creating anything when Drydock is not containerized', async () => {
    const { docker, mocks } = createDocker();
    mocks.getContainer.mockImplementation(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      remove: vi.fn(),
    }));

    const error = await rejection(listVolumeFiles(docker, 'data', normalizeVolumePath('/')));

    expect(error.status).toBe(501);
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });
});

describe('openVolumeDownload', () => {
  const options = { raw: false, maxBytes: 1024 };

  function statResult(entry: Record<string, unknown>) {
    return { ok: true, entry };
  }

  test('streams the tar of a directory for a path inside the volume', async () => {
    const { docker, container, exec, printed } = createDocker();
    printed(statResult(dir('sub')));
    const archive = Readable.from([Buffer.from('tar-bytes')]);
    container.getArchive.mockResolvedValue(archive);

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), options);

    const command = container.exec.mock.calls[0]?.[0].Cmd as string[];
    expect(command.slice(3, 7)).toStrictEqual(['--', 'stat', '/v', '/sub']);
    expect(exec.start).toHaveBeenCalledTimes(1);
    expect(container.getArchive).toHaveBeenCalledWith({ path: '/v/sub' });
    expect(download).toMatchObject({
      filename: 'data-sub.tar',
      contentType: 'application/x-tar',
    });
    expect(download.contentLength).toBeUndefined();
    expect(download.stream).toBe(archive);
    expect(download.transforms).toHaveLength(1);

    await download.lease.release();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('names the tar of the whole volume after the volume', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult({ ...dir('/'), name: '/' }));
    container.getArchive.mockResolvedValue(Readable.from([]));

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/'), options);

    expect(download.filename).toBe('data.tar');
    expect(container.getArchive).toHaveBeenCalledWith({ path: '/v' });
    await download.lease.release();
  });

  test('limits the tar to the size cap', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(dir('sub')));
    container.getArchive.mockResolvedValue(Readable.from([Buffer.alloc(2000)]));

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), options);
    const limited = download.stream.pipe(download.transforms[0] as never) as Readable;

    await expect(readAll(limited)).rejects.toMatchObject({ status: 413, reason: 'too-large' });
    await download.lease.release();
  });

  test('refuses a regular file larger than the cap before reading any of it', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('big.bin', 5000)));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/big.bin'), options),
    );

    expect(error.status).toBe(413);
    expect(container.getArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('refuses to archive a symlink and never asks Docker for it', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult({ ...file('link'), type: 'symlink', target: '/etc' }));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/link'), options),
    );

    expect(error.status).toBe(400);
    expect(error.reason).toBe('symlink');
    expect(container.getArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('refuses a path that goes through a symlinked directory', async () => {
    const { docker, container, printed } = createDocker();
    printed({ ok: false, code: 'symlink' });

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/link/secret'), options),
    );

    expect(error.status).toBe(400);
    expect(container.getArchive).not.toHaveBeenCalled();
  });

  test('refuses a device, socket or fifo', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult({ ...file('pipe'), type: 'other' }));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/pipe'), options),
    );

    expect(error.status).toBe(400);
    expect(error.reason).toBe('unsupported-type');
    expect(container.getArchive).not.toHaveBeenCalled();
  });

  test('serves a single regular file raw, with its size known up front', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('notes.txt', 5)));
    container.getArchive.mockResolvedValue(
      Readable.from([tarFile('notes.txt', 'hello')], { objectMode: false }),
    );

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/notes.txt'), {
      raw: true,
      maxBytes: 1024,
    });

    expect(download).toMatchObject({
      filename: 'notes.txt',
      contentType: 'application/octet-stream',
      contentLength: 5,
      transforms: [],
    });
    expect((await readAll(download.stream)).toString()).toBe('hello');
    await download.lease.release();
  });

  test('refuses raw for a directory', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(dir('sub')));

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), {
        raw: true,
        maxBytes: 1024,
      }),
    );

    expect(error.status).toBe(400);
    expect(error.reason).toBe('not-a-file');
    expect(container.getArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('refuses raw when the archive entry is not a regular file', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('swapped')));
    container.getArchive.mockResolvedValue(
      Readable.from([tarFile('swapped', '', '2')], { objectMode: false }),
    );

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/swapped'), {
        raw: true,
        maxBytes: 1024,
      }),
    );

    expect(error.reason).toBe('not-a-file');
  });

  test('refuses raw when the file grew past the cap since it was statted', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(file('growing', 10)));
    const archive = Readable.from([tarFile('growing', 'x'.repeat(2000))], { objectMode: false });
    container.getArchive.mockResolvedValue(archive);

    const error = await rejection(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/growing'), {
        raw: true,
        maxBytes: 1024,
      }),
    );

    expect(error.status).toBe(413);
    expect(archive.destroyed).toBe(true);
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('removes the helper when the archive request fails', async () => {
    const { docker, container, printed } = createDocker();
    printed(statResult(dir('sub')));
    container.getArchive.mockRejectedValue(new Error('archive failed'));

    await expect(
      openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), options),
    ).rejects.toThrow('archive failed');

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('answers 404 for a missing volume without starting a helper', async () => {
    const { docker, volume, mocks } = createDocker();
    volume.inspect.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 }));

    const error = await rejection(
      openVolumeDownload(docker, 'nope', normalizeVolumePath('/'), options),
    );

    expect(error.status).toBe(404);
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });

  test('uses a ten minute helper timeout', async () => {
    const { docker, container, printed, mocks } = createDocker();
    printed(statResult(dir('sub')));
    container.getArchive.mockResolvedValue(Readable.from([]));

    const download = await openVolumeDownload(docker, 'data', normalizeVolumePath('/sub'), options);

    expect(mocks.createContainer.mock.calls[0]?.[0].Cmd).toStrictEqual(['630']);
    await download.lease.release();
  });
});

describe('uploadVolumeFile', () => {
  const parent = { uid: 1000, gid: 1001, mode: 0o755 };
  const existing = { uid: 2000, gid: 2001, mode: 0o600 };
  const ok = (exists = false) => ({ ok: true, parent, exists, ...(exists ? { existing } : {}) });

  function setup() {
    const created = createDocker();
    const received: { archive: Buffer }[] = [];
    created.container.putArchive.mockImplementation(async (stream: Readable) => {
      received.push({ archive: await readAll(stream) });
    });
    return { ...created, received };
  }

  const upload = (
    docker: HelperDockerApi,
    path = '/sub/notes.txt',
    options: { overwrite?: boolean; size?: number; body?: Readable } = {},
  ) =>
    uploadVolumeFile(
      docker,
      'data',
      normalizeVolumePath(path),
      options.body ?? Readable.from([Buffer.from('hello')], { objectMode: false }),
      { overwrite: options.overwrite ?? false, size: options.size ?? 5 },
    );

  test('checks the path, then writes a one-entry tar into the parent directory', async () => {
    const { docker, container, mocks, printed, received } = setup();
    printed(ok());
    mocks.listContainers.mockResolvedValue([{ Id: 'app', Labels: {} }]);

    const result = await upload(docker);

    expect(result).toStrictEqual({ replaced: false, inUse: true });
    expect(container.exec).toHaveBeenCalledTimes(2);
    for (const [call] of container.exec.mock.calls) {
      expect((call.Cmd as string[]).slice(2)).toStrictEqual([
        HELPER_SCRIPT,
        '--',
        'upload',
        '/v',
        '/sub/notes.txt',
        '1000',
        'false',
      ]);
    }
    expect(container.putArchive).toHaveBeenCalledTimes(1);
    expect(container.putArchive.mock.calls[0]?.[1]).toStrictEqual({
      path: '/v/sub',
      noOverwriteDirNonDir: 'true',
      abortSignal: expect.any(AbortSignal),
    });
    const archive = received[0]?.archive as Buffer;
    expect(archive.toString('latin1', 0, 9)).toBe('notes.txt');
    expect(archive.toString('latin1', 100, 107)).toBe('0000644');
    expect(Number.parseInt(archive.toString('latin1', 108, 115), 8)).toBe(1000);
    expect(Number.parseInt(archive.toString('latin1', 116, 123), 8)).toBe(1001);
    expect(archive.subarray(512, 517).toString()).toBe('hello');
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('is the only operation that mounts the volume read-write and adds the write capabilities', async () => {
    const writing = setup();
    writing.printed(ok());
    await upload(writing.docker);

    const reading = setup();
    reading.printed({ ok: true, entries: [], truncated: false });
    await listVolumeFiles(reading.docker, 'data', normalizeVolumePath('/'));

    const downloading = setup();
    downloading.printed({ ok: true, entry: dir('sub') });
    downloading.container.getArchive.mockResolvedValue(Readable.from([]));
    const download = await openVolumeDownload(
      downloading.docker,
      'data',
      normalizeVolumePath('/sub'),
      { raw: false, maxBytes: 1024 },
    );
    await download.lease.release();

    const optionsOf = (created: { mocks: { createContainer: { mock: { calls: any[][] } } } }) =>
      created.mocks.createContainer.mock.calls[0]?.[0].HostConfig;
    expect(optionsOf(writing).Mounts[0].ReadOnly).toBe(false);
    expect(optionsOf(writing).CapAdd).toStrictEqual(['DAC_READ_SEARCH', 'DAC_OVERRIDE', 'CHOWN']);
    for (const created of [reading, downloading]) {
      expect(optionsOf(created).Mounts[0].ReadOnly).toBe(true);
      expect(optionsOf(created).CapAdd).toStrictEqual(['DAC_READ_SEARCH']);
    }
  });

  test('uploads to the volume root and gives the helper a ten minute lifetime', async () => {
    const { docker, container, printed, mocks } = setup();
    printed(ok());

    await upload(docker, '/top.txt');

    expect(container.putArchive.mock.calls[0]?.[1].path).toBe('/v');
    expect(mocks.createContainer.mock.calls[0]?.[0].Cmd).toStrictEqual(['630']);
  });

  test('replaces an existing file only with overwrite, and says so', async () => {
    const { docker, container, printed, received } = setup();
    printed(ok(true));

    const result = await upload(docker, '/sub/notes.txt', { overwrite: true });

    expect(result.replaced).toBe(true);
    const command = container.exec.mock.calls[0]?.[0].Cmd as string[];
    expect(command.at(-1)).toBe('true');
    expect(received).toHaveLength(1);
  });

  test('keeps the owner and permission bits of the file an overwrite replaces', async () => {
    const { docker, printed, received } = setup();
    printed(ok(true));

    await upload(docker, '/sub/notes.txt', { overwrite: true });

    const archive = received[0]?.archive as Buffer;
    expect(archive.toString('latin1', 100, 107)).toBe('0000600');
    expect(Number.parseInt(archive.toString('latin1', 108, 115), 8)).toBe(2000);
    expect(Number.parseInt(archive.toString('latin1', 116, 123), 8)).toBe(2001);
  });

  test('gives a new file the parent directory owner and mode 0644 even with overwrite on', async () => {
    const { docker, printed, received } = setup();
    printed(ok(false));

    await upload(docker, '/sub/notes.txt', { overwrite: true });

    const archive = received[0]?.archive as Buffer;
    expect(archive.toString('latin1', 100, 107)).toBe('0000644');
    expect(Number.parseInt(archive.toString('latin1', 108, 115), 8)).toBe(1000);
    expect(Number.parseInt(archive.toString('latin1', 116, 123), 8)).toBe(1001);
  });

  test('fails when an existing file is reported without its owner', async () => {
    const { docker, container, printed } = setup();
    printed({ ok: true, parent, exists: true });

    const error = await rejection(upload(docker, '/sub/notes.txt', { overwrite: true }));

    expect(error.status).toBe(502);
    expect(container.putArchive).not.toHaveBeenCalled();
  });

  test('answers 409 for an existing file without overwrite, and writes nothing', async () => {
    const { docker, container, printed } = setup();
    printed({ ok: false, code: 'exists' });

    const error = await rejection(upload(docker));

    expect(error.status).toBe(409);
    expect(error.reason).toBe('exists');
    expect(container.putArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test.each([
    ['symlink', 400, 'symlink'],
    ['is-directory', 400, 'not-a-file'],
    ['special-file', 400, 'unsupported-type'],
    ['not-found', 404, 'path-not-found'],
    ['not-a-directory', 400, 'not-a-directory'],
    ['bad-path', 400, 'invalid-path'],
    ['permission-denied', 403, 'permission-denied'],
  ])(
    'refuses a path the helper reports as %s with %i and writes nothing',
    async (code, status, reason) => {
      const { docker, container, printed } = setup();
      printed({ ok: false, code });

      const error = await rejection(upload(docker, '/link/x/notes.txt'));

      expect(error.status).toBe(status);
      expect(error.reason).toBe(reason);
      expect(container.putArchive).not.toHaveBeenCalled();
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    },
  );

  test('checks again right before the write and refuses a path that changed in between', async () => {
    const { docker, container, exec } = setup();
    exec.start
      .mockResolvedValueOnce([frame(1, `${JSON.stringify(ok())}\n`)])
      .mockResolvedValueOnce([frame(1, `${JSON.stringify({ ok: false, code: 'symlink' })}\n`)]);

    const error = await rejection(upload(docker));

    expect(error.reason).toBe('symlink');
    expect(container.exec).toHaveBeenCalledTimes(2);
    expect(container.putArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('takes the owner from the second check', async () => {
    const { docker, exec, received } = setup();
    exec.start
      .mockResolvedValueOnce([frame(1, `${JSON.stringify(ok())}\n`)])
      .mockResolvedValueOnce([
        frame(
          1,
          `${JSON.stringify({ ok: true, parent: { uid: 7, gid: 8, mode: 0 }, exists: false })}\n`,
        ),
      ]);

    await upload(docker);

    const archive = received[0]?.archive as Buffer;
    expect(Number.parseInt(archive.toString('latin1', 108, 115), 8)).toBe(7);
    expect(Number.parseInt(archive.toString('latin1', 116, 123), 8)).toBe(8);
  });

  test('fails when the helper does not report who owns the directory', async () => {
    const { docker, container, printed } = setup();
    printed({ ok: true, exists: false });

    const error = await rejection(upload(docker));

    expect(error.status).toBe(502);
    expect(error.reason).toBe('helper-failed');
    expect(container.putArchive).not.toHaveBeenCalled();
  });

  test('refuses a file name that is not plain before anything is written', async () => {
    const { docker, container, printed } = setup();
    printed(ok());

    const error = await rejection(upload(docker, '/'));

    expect(error.reason).toBe('invalid-filename');
    expect(container.putArchive).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('answers 404 for a missing volume without starting a helper', async () => {
    const { docker, volume, mocks } = setup();
    volume.inspect.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 }));

    const error = await rejection(upload(docker));

    expect(error.status).toBe(404);
    expect(error.reason).toBe('volume-not-found');
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });

  test('reports usage as unknown when the container list fails', async () => {
    const { docker, printed, mocks } = setup();
    printed(ok());
    mocks.listContainers.mockRejectedValue(new Error('daemon busy'));

    expect((await upload(docker)).inUse).toBeNull();
  });

  test('removes the helper and passes the error on when Docker refuses the archive', async () => {
    const { docker, container, printed } = setup();
    printed(ok());
    container.putArchive.mockRejectedValue(new Error('mounted volume is marked read-only'));

    await expect(upload(docker)).rejects.toThrow('mounted volume is marked read-only');

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('fails with the length mismatch when the body is not the size it declared', async () => {
    const { docker, container, printed } = setup();
    printed(ok());

    const error = await rejection(upload(docker, '/sub/notes.txt', { size: 9 }));

    expect(error.reason).toBe('length-mismatch');
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('aborts the Docker request and reports the cause when the body breaks mid-upload', async () => {
    const { docker, container, printed } = setup();
    printed(ok());
    const body = new Readable({
      read() {
        this.destroy(new Error('client went away'));
      },
    });
    let aborted = false;
    container.putArchive.mockImplementation(
      (stream: Readable, options: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.abortSignal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('This operation was aborted'));
          });
          stream.resume();
        }),
    );

    await expect(upload(docker, '/sub/notes.txt', { body })).rejects.toThrow('client went away');

    expect(aborted).toBe(true);
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  test('removes the helper and answers 504 when the checks hang past the timeout', async () => {
    vi.useFakeTimers();
    try {
      const { docker, container, exec } = setup();
      exec.start.mockReturnValue(new Promise(() => undefined));

      const pending = rejection(upload(docker));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const error = await pending;

      expect(error.status).toBe(504);
      expect(container.putArchive).not.toHaveBeenCalled();
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('removes the helper and answers 504 when the write itself hangs past the timeout', async () => {
    vi.useFakeTimers();
    try {
      const { docker, container, printed } = setup();
      printed(ok());
      container.putArchive.mockReturnValue(new Promise(() => undefined));

      const pending = rejection(upload(docker));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const error = await pending;

      expect(error.status).toBe(504);
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('answers 501 without creating anything when Drydock is not containerized', async () => {
    const { docker, mocks } = setup();
    mocks.getContainer.mockImplementation(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      remove: vi.fn(),
    }));

    const error = await rejection(upload(docker));

    expect(error.status).toBe(501);
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });
});

describe('the helper script, run for real against a directory', () => {
  let root: string;

  async function run(
    mode: 'list' | 'stat' | 'upload',
    rel: string,
    limit = 1000,
    extra: string[] = [],
  ) {
    const { stdout } = await execFileAsync(process.execPath, [
      '-e',
      HELPER_SCRIPT,
      '--',
      mode,
      root,
      rel,
      String(limit),
      ...extra,
    ]);
    return JSON.parse(stdout) as Record<string, any>;
  }

  const upload = (rel: string, overwrite = false) => run('upload', rel, 1000, [String(overwrite)]);

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-volume-script-'));
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', 'inner.txt'), 'x');
    fs.symlinkSync('/etc', path.join(root, 'link-dir'));
    fs.symlinkSync('a.txt', path.join(root, 'link-file'));
    fs.symlinkSync('missing-target', path.join(root, 'dangling'));
    fs.mkdirSync(path.join(root, 'many'));
    for (let index = 0; index < 5; index += 1) {
      fs.writeFileSync(path.join(root, 'many', `f${index}`), '');
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('lists a directory with lstat data and symlink targets that are not followed', async () => {
    const result = await run('list', '/');

    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(false);
    const byName = Object.fromEntries(result.entries.map((entry: any) => [entry.name, entry]));
    expect(Object.keys(byName).sort()).toStrictEqual([
      'a.txt',
      'dangling',
      'link-dir',
      'link-file',
      'many',
      'sub',
    ]);
    expect(byName['a.txt']).toMatchObject({ type: 'file', size: 5 });
    expect(byName['a.txt'].mode).toBe(fs.lstatSync(path.join(root, 'a.txt')).mode & 0o7777);
    expect(Date.parse(byName['a.txt'].mtime)).not.toBeNaN();
    expect(byName.sub).toMatchObject({ type: 'dir' });
    expect(byName['link-dir']).toMatchObject({ type: 'symlink', target: '/etc' });
    expect(byName['link-file']).toMatchObject({ type: 'symlink', target: 'a.txt' });
    expect(byName.dangling).toMatchObject({ type: 'symlink', target: 'missing-target' });
  });

  test('lists a sub directory', async () => {
    const result = await run('list', '/sub');

    expect(result.entries.map((entry: any) => entry.name)).toStrictEqual(['inner.txt']);
  });

  test('stops at the entry limit and says so', async () => {
    const result = await run('list', '/many', 3);

    expect(result.entries).toHaveLength(3);
    expect(result.truncated).toBe(true);
  });

  test('does not flag a listing that fits the limit exactly', async () => {
    const result = await run('list', '/many', 5);

    expect(result.entries).toHaveLength(5);
    expect(result.truncated).toBe(false);
  });

  test('refuses to list through a symlinked directory', async () => {
    expect(await run('list', '/link-dir')).toStrictEqual({ ok: false, code: 'symlink' });
    expect(await run('list', '/link-dir/passwd')).toStrictEqual({ ok: false, code: 'symlink' });
  });

  test('reports a missing path, a file listed as a directory and a path below a file', async () => {
    expect(await run('list', '/nope')).toStrictEqual({ ok: false, code: 'not-found' });
    expect(await run('list', '/a.txt')).toStrictEqual({ ok: false, code: 'not-a-directory' });
    expect(await run('list', '/a.txt/deeper')).toStrictEqual({
      ok: false,
      code: 'not-a-directory',
    });
  });

  test('rejects dot segments even though the caller already did', async () => {
    expect(await run('list', '/sub/..')).toStrictEqual({ ok: false, code: 'bad-path' });
    expect(await run('stat', '/./a.txt')).toStrictEqual({ ok: false, code: 'bad-path' });
  });

  test('stats a file, the root and a symlink without following it', async () => {
    const file = await run('stat', '/a.txt');
    expect(file).toMatchObject({ ok: true, entry: { name: 'a.txt', type: 'file', size: 5 } });

    const top = await run('stat', '/');
    expect(top).toMatchObject({ ok: true, entry: { name: '/', type: 'dir' } });

    const link = await run('stat', '/link-dir');
    expect(link).toMatchObject({
      ok: true,
      entry: { name: 'link-dir', type: 'symlink', target: '/etc' },
    });
  });

  test('refuses to stat through a symlink in the middle of the path', async () => {
    expect(await run('stat', '/link-dir/passwd')).toStrictEqual({ ok: false, code: 'symlink' });
  });

  test('reports a missing path on stat', async () => {
    expect(await run('stat', '/nope')).toStrictEqual({ ok: false, code: 'not-found' });
  });

  describe('upload checks', () => {
    test('accepts a new file and reports the owner and mode of its parent directory', async () => {
      const sub = fs.lstatSync(path.join(root, 'sub'));

      expect(await upload('/sub/new.txt')).toStrictEqual({
        ok: true,
        parent: { uid: sub.uid, gid: sub.gid, mode: sub.mode & 0o7777 },
        exists: false,
      });
    });

    test('accepts a new file in the volume root', async () => {
      const top = fs.lstatSync(root);

      expect(await upload('/new.txt')).toMatchObject({
        ok: true,
        parent: { uid: top.uid, gid: top.gid },
        exists: false,
      });
    });

    test('refuses an existing file unless overwrite is true, and writes nothing either way', async () => {
      expect(await upload('/a.txt')).toStrictEqual({ ok: false, code: 'exists' });
      expect(await upload('/a.txt', false)).toStrictEqual({ ok: false, code: 'exists' });
      const file = fs.lstatSync(path.join(root, 'a.txt'));
      expect(await upload('/a.txt', true)).toMatchObject({
        ok: true,
        exists: true,
        existing: { uid: file.uid, gid: file.gid, mode: file.mode & 0o777 },
      });
      expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('hello');
      expect(fs.existsSync(path.join(root, 'new.txt'))).toBe(false);
    });

    test('needs the parent directory to exist and to be a directory', async () => {
      expect(await upload('/nope/new.txt')).toStrictEqual({ ok: false, code: 'not-found' });
      expect(await upload('/a.txt/new.txt')).toStrictEqual({ ok: false, code: 'not-a-directory' });
      expect(await upload('/a.txt/deeper/new.txt')).toStrictEqual({
        ok: false,
        code: 'not-a-directory',
      });
    });

    test('refuses a symlink anywhere on the path, including the target and a dangling one', async () => {
      expect(await upload('/link-dir/new.txt')).toStrictEqual({ ok: false, code: 'symlink' });
      expect(await upload('/link-dir/deeper/new.txt')).toStrictEqual({
        ok: false,
        code: 'symlink',
      });
      expect(await upload('/link-file', true)).toStrictEqual({ ok: false, code: 'symlink' });
      expect(await upload('/dangling', true)).toStrictEqual({ ok: false, code: 'symlink' });
    });

    test('refuses a directory or a fifo as the target', async () => {
      expect(await upload('/sub', true)).toStrictEqual({ ok: false, code: 'is-directory' });

      const pipe = path.join(root, 'sub', 'pipe');
      await execFileAsync('mkfifo', [pipe]);
      try {
        expect(await upload('/sub/pipe', true)).toStrictEqual({ ok: false, code: 'special-file' });
      } finally {
        fs.unlinkSync(pipe);
      }
    });

    test('refuses an empty path and dot segments', async () => {
      expect(await upload('/')).toStrictEqual({ ok: false, code: 'bad-path' });
      expect(await upload('/sub/../a.txt')).toStrictEqual({ ok: false, code: 'bad-path' });
      expect(await upload('/sub/./a.txt')).toStrictEqual({ ok: false, code: 'bad-path' });
    });

    test.skipIf(process.getuid?.() === 0)('reports a directory it may not search', async () => {
      const locked = path.join(root, 'locked-up');
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o000);
      try {
        expect(await upload('/locked-up/new.txt')).toStrictEqual({
          ok: false,
          code: 'permission-denied',
        });
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    });
  });

  test.skipIf(process.getuid?.() === 0)('reports a directory it may not read', async () => {
    const locked = path.join(root, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      expect(await run('list', '/locked')).toStrictEqual({ ok: false, code: 'permission-denied' });
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});
