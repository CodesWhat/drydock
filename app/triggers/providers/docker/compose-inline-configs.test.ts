import { Readable } from 'node:stream';

const { mockReadFile } = vi.hoisted(() => ({ mockReadFile: vi.fn() }));

vi.mock('node:fs/promises', () => ({
  default: { readFile: mockReadFile },
}));

import {
  captureInlineConfigs,
  captureInlineConfigsFromLabels,
  type InlineConfigLogger,
  resolveInlineConfigTargets,
  restoreInlineConfigs,
} from './compose-inline-configs.js';

function createLog(): InlineConfigLogger & {
  warn: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
} {
  return { warn: vi.fn(), debug: vi.fn() };
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function tarEntry(
  name: string,
  data: Buffer,
  options: { type?: string; mode?: number; uid?: number; gid?: number } = {},
): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write(octal(options.mode ?? 0o644, 8), 100, 'latin1');
  header.write(octal(options.uid ?? 0, 8), 108, 'latin1');
  header.write(octal(options.gid ?? 0, 8), 116, 'latin1');
  header.write(octal(data.length, 12), 124, 'latin1');
  header.write(octal(1700000000, 12), 136, 'latin1');
  header.fill(0x20, 148, 156);
  header.write(options.type ?? '0', 156, 'latin1');
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function buildTar(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function readFirstEntry(archive: Buffer) {
  const header = archive.subarray(0, 512);
  const size = Number.parseInt(header.toString('latin1', 124, 136).replace(/\0.*$/, ''), 8);
  const stored = Number.parseInt(header.toString('latin1', 148, 154), 8);
  const recomputed = Buffer.from(header);
  recomputed.fill(0x20, 148, 156);
  return {
    name: header.toString('utf8', 0, 100).replace(/\0.*$/, ''),
    prefix: header.toString('utf8', 345, 500).replace(/\0.*$/, ''),
    mode: header.toString('latin1', 100, 107),
    uid: header.toString('latin1', 108, 115),
    gid: header.toString('latin1', 116, 123),
    data: archive.subarray(512, 512 + size).toString('utf8'),
    checksumValid: stored === recomputed.reduce((sum, byte) => sum + byte, 0),
    trailer: archive.subarray(archive.length - 1024).every((byte) => byte === 0),
  };
}

function fileArchive(base: string, content: string, options = {}): Buffer {
  return buildTar(tarEntry(base, Buffer.from(content), options));
}

function createOldContainer(archives: Record<string, Buffer | Error>) {
  return {
    getArchive: vi.fn(async ({ path }: { path: string }) => {
      const archive = archives[path];
      if (archive === undefined || archive instanceof Error) {
        throw archive ?? Object.assign(new Error('no such path'), { statusCode: 404 });
      }
      return Readable.from([archive]);
    }),
  };
}

describe('resolveInlineConfigTargets', () => {
  const configs = {
    inline_cfg: { content: 'hello' },
    env_cfg: { environment: 'SOME_VAR' },
    file_cfg: { file: './file.txt' },
    ext_cfg: { external: true },
  };

  test('short syntax targets /<name>', () => {
    const documents = [{ configs, services: { web: { configs: ['inline_cfg'] } } }];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/inline_cfg']);
  });

  test('long syntax uses target and defaults to /<source>', () => {
    const documents = [
      {
        configs,
        services: {
          web: {
            configs: [
              { source: 'inline_cfg', target: '/etc/repro/inline.txt', mode: 0o440 },
              { source: 'env_cfg' },
            ],
          },
        },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual([
      '/etc/repro/inline.txt',
      '/env_cfg',
    ]);
  });

  test('a relative target is relative to /', () => {
    const documents = [
      {
        configs,
        services: { web: { configs: [{ source: 'inline_cfg', target: 'etc/./app/../cfg.txt' }] } },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/etc/cfg.txt']);
  });

  test('an environment config counts as inline', () => {
    const documents = [
      { configs, services: { web: { configs: [{ source: 'env_cfg', target: '/run/env.txt' }] } } },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/run/env.txt']);
  });

  test('file and external configs are ignored', () => {
    const documents = [
      {
        configs,
        services: {
          web: { configs: ['file_cfg', { source: 'ext_cfg', target: '/x' }, 'undeclared'] },
        },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual([]);
  });

  test('only the named service contributes', () => {
    const documents = [
      {
        configs,
        services: { web: { configs: ['inline_cfg'] }, db: { configs: ['env_cfg'] } },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'db')).toEqual(['/env_cfg']);
  });

  test('merges definitions and service entries across a file chain without repeats', () => {
    const documents = [
      { configs: { late: { file: './f.txt' } }, services: { web: { configs: ['inline_cfg'] } } },
      {
        configs: { ...configs, late: { content: 'now inline' } },
        services: { web: { configs: ['inline_cfg', { source: 'late', target: '/late.txt' }] } },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/inline_cfg', '/late.txt']);
  });

  test('tolerates documents that are not compose shaped', () => {
    const documents = [
      null,
      'text',
      { configs: 'bad', services: 'bad' },
      { configs: { inline_cfg: 'bad', other: { content: 'x' } }, services: { web: 'bad' } },
      { services: { web: { configs: 'bad' } } },
      { services: { web: { configs: [42, { source: 7 }, { source: 'other', target: 9 }] } } },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/other']);
  });

  test('a relative target with a trailing slash is still rooted at /', () => {
    const documents = [
      {
        configs,
        services: { web: { configs: [{ source: 'inline_cfg', target: 'etc/dir/' }] } },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/etc/dir']);
  });

  test('drops a target that names the root and strips a trailing slash', () => {
    const documents = [
      {
        configs,
        services: {
          web: {
            configs: [
              { source: 'inline_cfg', target: '/' },
              { source: 'env_cfg', target: '/etc/dir/' },
            ],
          },
        },
      },
    ];
    expect(resolveInlineConfigTargets(documents, 'web')).toEqual(['/etc/dir']);
  });
});

describe('captureInlineConfigs', () => {
  test('keeps content, mode and owner and renames the entry to the full target path', async () => {
    const log = createLog();
    const oldContainer = createOldContainer({
      '/etc/repro/inline.txt': fileArchive('inline.txt', 'hello-inline', {
        mode: 0o440,
        uid: 1000,
        gid: 2000,
      }),
    });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/etc/repro/inline.txt'],
      log,
    });

    expect(oldContainer.getArchive).toHaveBeenCalledWith({ path: '/etc/repro/inline.txt' });
    expect(snapshot?.entries).toHaveLength(1);
    const entry = readFirstEntry(snapshot?.entries[0].archive as Buffer);
    expect(entry).toEqual({
      name: 'etc/repro/inline.txt',
      prefix: '',
      mode: '0000440',
      uid: '0001750',
      gid: '0003720',
      data: 'hello-inline',
      checksumValid: true,
      trailer: true,
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('skips a PAX record in front of the file', async () => {
    const archive = buildTar(
      tarEntry('pax', Buffer.from('30 mtime=1.5\n'), { type: 'x' }),
      tarEntry('cfg', Buffer.from('payload')),
    );
    const snapshot = await captureInlineConfigs({
      oldContainer: createOldContainer({ '/cfg': archive }),
      targets: ['/cfg'],
      log: createLog(),
    });

    expect(readFirstEntry(snapshot?.entries[0].archive as Buffer).data).toBe('payload');
  });

  test('accepts a stream that yields strings', async () => {
    const oldContainer = {
      getArchive: vi.fn(async () =>
        Readable.from([fileArchive('cfg', 'text').toString('latin1')], { objectMode: true }),
      ),
    };
    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/cfg'],
      log: createLog(),
    });

    expect(readFirstEntry(snapshot?.entries[0].archive as Buffer).data).toBe('text');
  });

  test('a missing path warns and skips that target only', async () => {
    const log = createLog();
    const oldContainer = createOldContainer({
      '/gone.txt': Object.assign(new Error('Could not find the file'), { statusCode: 404 }),
      '/kept.txt': fileArchive('kept.txt', 'kept'),
    });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/gone.txt', '/kept.txt'],
      log,
    });

    expect(snapshot?.entries.map((entry) => entry.target)).toEqual(['/kept.txt']);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'Skip inline config /gone.txt: not found in the old container',
    );
  });

  test('a non-404 error warns and continues', async () => {
    const log = createLog();
    const oldContainer = createOldContainer({
      '/boom.txt': Object.assign(new Error('daemon exploded'), { statusCode: 500 }),
      '/kept.txt': fileArchive('kept.txt', 'kept'),
    });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/boom.txt', '/kept.txt'],
      log,
    });

    expect(snapshot?.entries.map((entry) => entry.target)).toEqual(['/kept.txt']);
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to read inline config /boom.txt from the old container (daemon exploded)',
    );
  });

  test('a rejection that is not an object still warns', async () => {
    const log = createLog();
    const oldContainer = { getArchive: vi.fn().mockRejectedValue(null) };

    expect(await captureInlineConfigs({ oldContainer, targets: ['/x'], log })).toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('refuses an archive over the size cap', async () => {
    const log = createLog();
    const oldContainer = createOldContainer({
      '/big': fileArchive('big', 'x'.repeat(1024 * 1024 + 1)),
    });

    expect(await captureInlineConfigs({ oldContainer, targets: ['/big'], log })).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to read inline config /big from the old container (larger than 1048576 bytes)',
    );
  });

  test.each([
    ['an empty archive', Buffer.alloc(0)],
    ['an archive of only a directory', buildTar(tarEntry('dir/', Buffer.alloc(0), { type: '5' }))],
    ['a header with a bad size field', Buffer.alloc(1024, 0x7a)],
    ['an entry whose data is cut off', fileArchive('cfg', 'x'.repeat(2000)).subarray(0, 1024)],
  ])('%s warns and skips', async (_label, archive) => {
    const log = createLog();
    const oldContainer = createOldContainer({ '/cfg': archive });

    expect(await captureInlineConfigs({ oldContainer, targets: ['/cfg'], log })).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      'Skip inline config /cfg: the old container does not hold a plain file there',
    );
  });

  function withSizeField(field: string): Buffer {
    const archive = fileArchive('cfg', 'abc');
    archive.fill(0, 124, 136);
    archive.write(field, 124, 'latin1');
    return archive;
  }

  test.each([
    ['a signed size', withSizeField('+3')],
    ['a size with trailing junk', withSizeField('3x')],
    ['a size with a NUL inside it', withSizeField('00000\x00000003')],
  ])('%s is rejected', async (_label, archive) => {
    const oldContainer = createOldContainer({ '/cfg': archive });

    expect(
      await captureInlineConfigs({ oldContainer, targets: ['/cfg'], log: createLog() }),
    ).toBeUndefined();
  });

  test.each([
    ['a size ended by a space and a NUL', withSizeField('0000000003 \0'), 'abc'],
    ['the old-style NUL type flag', fileArchive('cfg', 'abc', { type: '\0' }), 'abc'],
    [
      'data that ends where the archive ends',
      fileArchive('cfg', 'x'.repeat(512)).subarray(0, 1024),
      'x'.repeat(512),
    ],
    ['an empty file with no trailer', fileArchive('cfg', '').subarray(0, 512), ''],
  ])('accepts %s', async (_label, archive, data) => {
    const oldContainer = createOldContainer({ '/cfg': archive });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/cfg'],
      log: createLog(),
    });

    expect(readFirstEntry(snapshot?.entries[0].archive as Buffer).data).toBe(data);
  });

  test('accepts an archive exactly at the size cap', async () => {
    // header + data + two trailer blocks
    const archive = fileArchive('cfg', 'x'.repeat(1024 * 1024 - 3 * 512));
    expect(archive).toHaveLength(1024 * 1024);
    const oldContainer = createOldContainer({ '/cfg': archive });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: ['/cfg'],
      log: createLog(),
    });

    expect(snapshot?.entries).toHaveLength(1);
  });

  test('a target path that exactly fills the tar name field is kept', async () => {
    const target = `/${'a'.repeat(100)}`;
    const oldContainer = createOldContainer({ [target]: fileArchive('a', 'x') });

    const snapshot = await captureInlineConfigs({
      oldContainer,
      targets: [target],
      log: createLog(),
    });

    expect(readFirstEntry(snapshot?.entries[0].archive as Buffer).name).toBe('a'.repeat(100));
  });

  test('a target path too long for a plain tar name is skipped', async () => {
    const log = createLog();
    const target = `/${'a'.repeat(120)}`;
    const oldContainer = createOldContainer({ [target]: fileArchive('a', 'x') });

    expect(await captureInlineConfigs({ oldContainer, targets: [target], log })).toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('no targets reads nothing', async () => {
    const oldContainer = createOldContainer({});
    expect(
      await captureInlineConfigs({ oldContainer, targets: [], log: createLog() }),
    ).toBeUndefined();
    expect(oldContainer.getArchive).not.toHaveBeenCalled();
  });
});

describe('restoreInlineConfigs', () => {
  const snapshot = {
    entries: [
      { target: '/a.txt', archive: Buffer.from('a') },
      { target: '/b.txt', archive: Buffer.from('b') },
    ],
  };

  test('puts each captured archive at the root', async () => {
    const log = createLog();
    const newContainer = { putArchive: vi.fn().mockResolvedValue(undefined) };

    await restoreInlineConfigs({ newContainer, snapshot, log });

    expect(newContainer.putArchive.mock.calls).toEqual([
      [Buffer.from('a'), { path: '/' }],
      [Buffer.from('b'), { path: '/' }],
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('a failed write warns and the rest still go in', async () => {
    const log = createLog();
    const newContainer = {
      putArchive: vi
        .fn()
        .mockRejectedValueOnce(new Error('read-only'))
        .mockResolvedValue(undefined),
    };

    await restoreInlineConfigs({ newContainer, snapshot, log });

    expect(newContainer.putArchive).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith('Unable to restore inline config /a.txt (read-only)');
  });

  test('nothing captured writes nothing', async () => {
    const newContainer = { putArchive: vi.fn() };
    await restoreInlineConfigs({ newContainer, snapshot: undefined, log: createLog() });
    expect(newContainer.putArchive).not.toHaveBeenCalled();
  });
});

describe('captureInlineConfigsFromLabels', () => {
  const composeText = `
services:
  web:
    configs:
      - source: inline_cfg
        target: /etc/repro/inline.txt
      - file_cfg
configs:
  inline_cfg:
    content: hello
  file_cfg:
    file: ./file.txt
`;
  const labels = {
    'com.docker.compose.project.config_files': '/srv/stack/compose.yaml',
    'com.docker.compose.service': 'web',
  };

  function setup(overrides: Record<string, unknown> = {}) {
    return {
      oldContainer: createOldContainer({
        '/etc/repro/inline.txt': fileArchive('inline.txt', 'hello'),
      }),
      labels,
      imageLabels: {},
      dockerApi: undefined,
      log: createLog(),
      ...overrides,
    } as Parameters<typeof captureInlineConfigsFromLabels>[0] & {
      oldContainer: ReturnType<typeof createOldContainer>;
      log: ReturnType<typeof createLog>;
    };
  }

  beforeEach(() => {
    mockReadFile.mockReset();
    mockReadFile.mockResolvedValue(composeText);
    vi.stubEnv('HOSTNAME', 'drydock-self');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('reads the labelled compose file and captures the inline targets', async () => {
    const options = setup();

    const snapshot = await captureInlineConfigsFromLabels(options);

    expect(mockReadFile).toHaveBeenCalledWith('/srv/stack/compose.yaml', 'utf8');
    expect(options.oldContainer.getArchive).toHaveBeenCalledTimes(1);
    expect(snapshot?.entries.map((entry) => entry.target)).toEqual(['/etc/repro/inline.txt']);
  });

  test.each([
    ['no labels', { labels: undefined }],
    ['no config_files label', { labels: { 'com.docker.compose.service': 'web' } }],
    [
      'no service label',
      { labels: { 'com.docker.compose.project.config_files': '/srv/stack/compose.yaml' } },
    ],
  ])('%s is not a compose container', async (_label, overrides) => {
    const options = setup(overrides);

    expect(await captureInlineConfigsFromLabels(options)).toBeUndefined();
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(options.log.debug).not.toHaveBeenCalled();
  });

  test('image labels that could not be read copy nothing', async () => {
    const options = setup({ imageLabels: undefined });

    expect(await captureInlineConfigsFromLabels(options)).toBeUndefined();
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(options.log.debug).toHaveBeenCalledTimes(1);
    expect(options.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('image labels could not be verified'),
    );
  });

  test.each([
    ['config_files', 'com.docker.compose.project.config_files'],
    ['service', 'com.docker.compose.service'],
  ])('a %s label that matches the image label is not trusted', async (_name, key) => {
    const options = setup({ imageLabels: { [key]: (labels as Record<string, string>)[key] } });

    expect(await captureInlineConfigsFromLabels(options)).toBeUndefined();
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(options.log.debug).toHaveBeenCalledTimes(1);
    expect(options.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('compose labels come from the image'),
    );
  });

  test('reads a compose file that reuses one anchor many times', async () => {
    const aliases = Array.from({ length: 150 }, (_, index) => `  k${index}: *shared`).join('\n');
    mockReadFile.mockResolvedValue(
      `x-shared: &shared {a: b}\nx-copies:\n${aliases}\n${composeText}`,
    );

    const snapshot = await captureInlineConfigsFromLabels(setup());

    expect(snapshot?.entries.map((entry) => entry.target)).toEqual(['/etc/repro/inline.txt']);
  });

  test('an unreadable compose file copies nothing and does not throw', async () => {
    mockReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const options = setup();

    expect(await captureInlineConfigsFromLabels(options)).toBeUndefined();
    expect(options.oldContainer.getArchive).not.toHaveBeenCalled();
    expect(options.log.warn).not.toHaveBeenCalled();
    expect(options.log.debug).toHaveBeenCalledTimes(1);
    expect(options.log.debug).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
  });

  test('reads a comma separated chain, resolving relative files against the working dir', async () => {
    mockReadFile.mockImplementation(async (file: string) =>
      file === '/srv/stack/override.yaml'
        ? 'services:\n  web:\n    configs:\n      - inline_cfg\n'
        : composeText,
    );
    const options = setup({
      labels: {
        ...labels,
        'com.docker.compose.project.config_files': 'compose.yaml, ,override.yaml',
        'com.docker.compose.project.working_dir': '/srv/stack',
      },
    });

    const snapshot = await captureInlineConfigsFromLabels(options);

    expect(mockReadFile.mock.calls.map((call) => call[0])).toEqual([
      '/srv/stack/compose.yaml',
      '/srv/stack/override.yaml',
    ]);
    expect(snapshot?.entries.map((entry) => entry.target)).toEqual(['/etc/repro/inline.txt']);
  });

  test('a working dir label that comes from the image is ignored', async () => {
    const options = setup({
      labels: {
        ...labels,
        'com.docker.compose.project.config_files': 'compose.yaml',
        'com.docker.compose.project.working_dir': '/image/says',
      },
      imageLabels: { 'com.docker.compose.project.working_dir': '/image/says' },
    });

    await captureInlineConfigsFromLabels(options);

    expect(mockReadFile).toHaveBeenCalledWith('compose.yaml', 'utf8');
  });

  test('maps the host path through the bind mounts Drydock itself has', async () => {
    const dockerApi = {
      getContainer: vi.fn(() => ({
        inspect: vi.fn().mockResolvedValue({
          HostConfig: { Binds: ['/srv/stack:/drydock/stacks:ro'] },
        }),
      })),
    };
    const options = setup({ dockerApi });

    await captureInlineConfigsFromLabels(options);

    expect(dockerApi.getContainer).toHaveBeenCalledWith('drydock-self');
    expect(mockReadFile).toHaveBeenCalledWith('/drydock/stacks/compose.yaml', 'utf8');
  });

  test('falls back to the label path when the bind mounts cannot be read', async () => {
    const dockerApi = {
      getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(new Error('denied')) })),
    };
    const options = setup({ dockerApi });

    await captureInlineConfigsFromLabels(options);

    expect(mockReadFile).toHaveBeenCalledWith('/srv/stack/compose.yaml', 'utf8');
  });
});

describe('captureInlineConfigs with a read deadline', () => {
  const STALLED = 'Archive of /cfg did not answer within 30000ms';
  const capture = (getArchive: () => Promise<NodeJS.ReadableStream>) =>
    captureInlineConfigs({
      oldContainer: { getArchive },
      targets: ['/cfg'],
      log: createLog(),
      readDeadline: true,
    });
  const silentStream = () => new Readable({ read() {} });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('fails when the archive never opens, and destroys a stream that arrives late', async () => {
    const stream = silentStream();
    let open: (value: Readable) => void = () => {};
    const refused = expect(
      capture(() => new Promise<Readable>((resolve) => (open = resolve))),
    ).rejects.toThrow(STALLED);
    await vi.advanceTimersByTimeAsync(30_000);
    await refused;

    open(stream);
    await vi.advanceTimersByTimeAsync(0);

    expect(stream.destroyed).toBe(true);
  });

  test('fails and destroys a stream that stops sending', async () => {
    const stream = silentStream();
    const refused = expect(capture(async () => stream)).rejects.toThrow(STALLED);
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
    expect(stream.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('has no total limit while data keeps arriving', async () => {
    const stream = silentStream();
    const archive = fileArchive('cfg', 'text');
    const captured = capture(async () => stream);

    for (const part of [archive.subarray(0, 100), archive.subarray(100)]) {
      await vi.advanceTimersByTimeAsync(29_000);
      stream.push(part);
    }
    await vi.advanceTimersByTimeAsync(29_000);
    stream.push(null);

    await expect(captured).resolves.toMatchObject({ entries: [{ target: '/cfg' }] });
    expect(vi.getTimerCount()).toBe(0);
  });
});
