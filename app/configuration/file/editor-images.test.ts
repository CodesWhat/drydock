import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { validateOpenApiJsonResponse } from '../../api/openapi-contract.js';
import { getWatcherImagesSnapshot, writeWatcherImages } from './editor-images.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: vi.fn(actual.access),
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
  };
});

const { mockState } = vi.hoisted(() => ({ mockState: { watcher: {} as Record<string, unknown> } }));
vi.mock('../../registry/index.js', () => ({ getState: () => mockState }));

const FIXTURE = `# Images watched by staging.
# Sorted by team.

- nginx:1.25 # web tier
- image: ghcr.io/acme/app:1.4.0 # api
  name: acme-app
  # only stable tags
  tag:
    include: '^1\\.' # stable
  labels:
    dd.display.name: Acme
    dd.watch.digest: false

# cache
- redis:7
`;

const SCRATCH = path.resolve(__dirname, '../../../.stryker-tmp');

let directory: string;
let listPath: string;
let watcher: {
  type: string;
  name: string;
  agent?: string;
  configuration: { path: string };
  reload: ReturnType<typeof vi.fn>;
  lastLoadError?: string;
};

function writeList(content: string, mode = 0o644) {
  fs.writeFileSync(listPath, content, { mode });
  fs.chmodSync(listPath, mode);
}

function readList() {
  return fs.readFileSync(listPath, 'utf8');
}

async function revision() {
  return (await getWatcherImagesSnapshot('staging'))?.revision as string;
}

async function patch(changes: unknown[], currentRevision?: string) {
  return writeWatcherImages('staging', {
    revision: currentRevision ?? (await revision()),
    changes,
  });
}

function leftoverTempFiles() {
  return fs.readdirSync(directory).filter((name) => name.includes('.tmp-'));
}

function errno(code: string) {
  return Object.assign(new Error(code), { code });
}

beforeEach(() => {
  vi.clearAllMocks();
  fs.mkdirSync(SCRATCH, { recursive: true });
  directory = fs.mkdtempSync(path.join(SCRATCH, 'images-'));
  listPath = path.join(directory, 'images.yml');
  writeList(FIXTURE);
  watcher = {
    type: 'file',
    name: 'staging',
    configuration: { path: listPath },
    reload: vi.fn(async () => undefined),
  };
  mockState.watcher = { 'file.staging': watcher };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('reading the image list', () => {
  test('returns the entries as written and resolved, a revision, and that it can be written', async () => {
    const snapshot = await getWatcherImagesSnapshot('staging');

    expect(snapshot).toMatchObject({
      watcher: 'staging',
      path: listPath,
      available: true,
      writable: true,
    });
    expect(snapshot?.readOnlyReason).toBeUndefined();
    expect(snapshot?.revision).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(snapshot?.entries.map((entry) => [entry.name, entry.image])).toEqual([
      ['nginx', 'nginx:1.25'],
      ['acme-app', 'ghcr.io/acme/app:1.4.0'],
      ['redis', 'redis:7'],
    ]);
    expect(snapshot?.entries[0]).toEqual({
      name: 'nginx',
      image: 'nginx:1.25',
      labels: {},
      raw: 'nginx:1.25',
    });
    expect(snapshot?.entries[1].labels).toEqual({
      'dd.display.name': 'Acme',
      'dd.watch.digest': 'false',
      'dd.tag.include': '^1\\.',
    });
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/watchers/{name}/images',
        method: 'get',
        statusCode: '200',
        payload: snapshot,
      }),
    ).toEqual({ valid: true, errors: [] });
  });

  test('reports a missing file as unavailable and creates nothing', async () => {
    fs.unlinkSync(listPath);

    const snapshot = await getWatcherImagesSnapshot('staging');

    expect(snapshot).toEqual({
      watcher: 'staging',
      path: listPath,
      available: false,
      writable: false,
      readOnlyReason: 'file-missing',
      entries: [],
    });
    expect(fs.existsSync(listPath)).toBe(false);
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/watchers/{name}/images',
        method: 'get',
        statusCode: '200',
        payload: snapshot,
      }),
    ).toEqual({ valid: true, errors: [] });
  });

  test.each([
    ['a read-only filesystem on the file', [errno('EROFS')], 'read-only-filesystem'],
    ['a file the process cannot write', [errno('EACCES')], 'file-not-writable'],
    [
      'a directory the process cannot write',
      [undefined, errno('EACCES')],
      'directory-not-writable',
    ],
    [
      'a read-only filesystem on the directory',
      [undefined, errno('EROFS')],
      'read-only-filesystem',
    ],
  ])('reports %s as read-only', async (_label, failures, reason) => {
    for (const failure of failures) {
      if (failure) {
        vi.mocked(fsPromises.access).mockRejectedValueOnce(failure);
      } else {
        vi.mocked(fsPromises.access).mockResolvedValueOnce(undefined);
      }
    }

    const snapshot = await getWatcherImagesSnapshot('staging');

    expect(snapshot).toMatchObject({ available: true, writable: false, readOnlyReason: reason });
    expect(snapshot?.entries).toHaveLength(3);
  });

  test('detects a file that is really read-only on disk', async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    writeList(FIXTURE, 0o444);

    expect(await getWatcherImagesSnapshot('staging')).toMatchObject({
      writable: false,
      readOnlyReason: 'file-not-writable',
    });
  });

  test('reports a list that does not validate, with a per-entry error and no entries', async () => {
    writeList('- nginx:1.25\n- colour: red\n');

    const snapshot = await getWatcherImagesSnapshot('staging');

    expect(snapshot).toMatchObject({
      available: true,
      writable: false,
      readOnlyReason: 'file-invalid',
      entries: [],
      errors: [
        { entry: 2, message: 'unknown field "colour"' },
        { entry: 2, message: 'image is required and must be a string' },
      ],
    });
    expect(snapshot?.revision).toBeDefined();
  });

  test('reports a file-level problem without an entry number', async () => {
    writeList('images: []\n');

    expect((await getWatcherImagesSnapshot('staging'))?.errors).toEqual([
      { message: 'the file must contain a YAML list of images' },
    ]);
  });

  test('refuses a list over 1 MiB', async () => {
    writeList(`# ${'x'.repeat(1024 * 1024)}\n- nginx:1\n`);

    expect(await getWatcherImagesSnapshot('staging')).toMatchObject({
      available: true,
      writable: false,
      readOnlyReason: 'file-too-large',
      entries: [],
    });
  });

  test('lets an unexpected read failure through', async () => {
    vi.mocked(fsPromises.readFile).mockRejectedValueOnce(errno('EIO'));

    await expect(getWatcherImagesSnapshot('staging')).rejects.toThrow('EIO');
  });

  test.each([
    ['an unknown name', 'other', undefined],
    ['a watcher of another type', 'staging', { type: 'docker' }],
    ['an agent watcher', 'staging', { agent: 'edge' }],
  ])('has no list for %s', async (_label, name, overrides) => {
    mockState.watcher = { 'file.staging': { ...watcher, ...overrides } };

    expect(await getWatcherImagesSnapshot(name)).toBeUndefined();
    expect(await writeWatcherImages(name, {})).toBeUndefined();
  });
});

describe('editing the image list', () => {
  test('adds, edits and removes entries and reports image references only', async () => {
    const before = await revision();

    const outcome = await patch([
      { operation: 'add', entry: 'quay.io/org/tool:2' },
      {
        operation: 'set',
        name: 'acme-app',
        entry: {
          image: 'ghcr.io/acme/app:1.5.0',
          name: 'acme-app',
          tag: { include: '^1\\.' },
          labels: { 'dd.display.name': 'Acme', 'dd.watch.digest': false },
        },
      },
      { operation: 'remove', name: 'redis' },
    ]);

    expect(outcome).toMatchObject({
      status: 200,
      saved: true,
      applied: true,
      added: ['quay.io/org/tool:2'],
      changed: [{ from: 'ghcr.io/acme/app:1.4.0', to: 'ghcr.io/acme/app:1.5.0' }],
      removed: ['redis:7'],
      errors: [],
    });
    expect(outcome?.revision).not.toBe(before);
    expect(outcome?.revision).toBe(await revision());
    expect(outcome?.entries?.map((entry) => entry.name)).toEqual(['nginx', 'acme-app', 'org-tool']);
    // The comment above a removed entry goes with it; everything else is untouched.
    expect(readList()).toBe(
      `${FIXTURE.replace('1.4.0', '1.5.0').replace('\n# cache\n- redis:7\n', '')}- quay.io/org/tool:2\n`,
    );
    const { status, ...payload } = outcome as NonNullable<typeof outcome>;
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/watchers/{name}/images',
        method: 'patch',
        statusCode: String(status),
        payload,
      }),
    ).toEqual({ valid: true, errors: [] });
    expect(leftoverTempFiles()).toEqual([]);
  });

  test('adds the first entry of an empty list as a normal block list', async () => {
    writeList('[]\n');

    const outcome = await patch([
      { operation: 'add', entry: { image: 'nginx:1.25', labels: { 'dd.display.name': 'Web' } } },
    ]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toBe('- image: nginx:1.25\n  labels:\n    dd.display.name: Web\n');
  });

  test('removes the last entry down to an explicit empty list', async () => {
    writeList('- nginx:1.25\n');

    const outcome = await patch([{ operation: 'remove', name: 'nginx' }]);

    expect(outcome).toMatchObject({ saved: true, removed: ['nginx:1.25'], entries: [] });
    expect(readList()).toBe('[]\n');
  });

  test('keeps comments, untouched entries, quoting and long lines byte for byte', async () => {
    const longPattern = `'^v?(1|2)\\.[0-9]+\\.[0-9]+(-alpine)?$ => $1 with a long explanation that goes past eighty columns'`;
    const content = `# header\n\n- nginx:1.25 # web tier\n- image: a/b:1\n  name: keep\n  tag:\n    transform: ${longPattern}\n    include: "^1"\n\n# trailing\n`;
    writeList(content);

    const outcome = await patch([{ operation: 'set', name: 'nginx', entry: 'nginx:1.26' }]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toBe(content.replace('nginx:1.25', 'nginx:1.26'));
  });

  test('edits an entry in place, keeping the comments on the keys that did not change', async () => {
    const outcome = await patch([
      {
        operation: 'set',
        name: 'acme-app',
        entry: {
          image: 'ghcr.io/acme/app:1.4.0',
          name: 'acme-app',
          tag: { include: '^2\\.', exclude: 'rc' },
          labels: { 'dd.watch.digest': true, 'dd.group': 'prod' },
        },
      },
    ]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toBe(
      FIXTURE.replace("include: '^1\\.' # stable", "include: '^2\\.' # stable\n    exclude: rc")
        .replace('    dd.display.name: Acme\n', '')
        .replace('dd.watch.digest: false', 'dd.watch.digest: true\n    dd.group: prod'),
    );
  });

  test('drops keys the new entry no longer has', async () => {
    const outcome = await patch([
      { operation: 'set', name: 'acme-app', entry: { image: 'ghcr.io/acme/app:1.4.0' } },
    ]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toContain('- image: ghcr.io/acme/app:1.4.0 # api\n\n# cache');
    expect(readList()).not.toContain('only stable tags');
    expect(outcome?.entries?.[1]).toMatchObject({ name: 'acme-app', labels: {} });
  });

  test('turns a bare image into a map and a map into a bare image', async () => {
    const outcome = await patch([
      { operation: 'set', name: 'nginx', entry: { image: 'nginx:1.26', name: 'nginx' } },
      { operation: 'set', name: 'acme-app', entry: 'ghcr.io/acme/app:2' },
    ]);

    expect(outcome).toMatchObject({
      saved: true,
      changed: [
        { from: 'nginx:1.25', to: 'nginx:1.26' },
        { from: 'ghcr.io/acme/app:1.4.0', to: 'ghcr.io/acme/app:2' },
      ],
    });
    expect(outcome?.entries?.map((entry) => [entry.name, entry.image])).toEqual([
      ['nginx', 'nginx:1.26'],
      ['acme-app', 'ghcr.io/acme/app:2'],
      ['redis', 'redis:7'],
    ]);
    expect(readList()).toContain('image: nginx:1.26');
    expect(readList()).toContain('- ghcr.io/acme/app:2');
  });

  test('keeps an alias to a shared block when its entry only changes its image', async () => {
    const content =
      '- image: a:1\n  name: a\n  labels: &shared\n    dd.display.name: Shared\n- image: b:1\n  name: b\n  labels: *shared\n';
    writeList(content);

    const outcome = await patch([
      {
        operation: 'set',
        name: 'b',
        entry: { image: 'b:2', name: 'b', labels: { 'dd.display.name': 'Shared' } },
      },
    ]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toBe(content.replace('b:1', 'b:2'));
  });

  test('refuses an edit that would leave an alias without its anchor', async () => {
    const content =
      '- image: a:1\n  name: a\n  labels: &shared\n    dd.display.name: Shared\n- image: b:1\n  name: b\n  labels: *shared\n';
    writeList(content);

    const outcome = await patch([
      {
        operation: 'set',
        name: 'a',
        entry: { image: 'a:1', name: 'a', labels: { 'dd.display.name': 'Changed' } },
      },
    ]);

    expect(outcome).toMatchObject({
      status: 400,
      saved: false,
      errors: [{ message: 'The edit would leave an alias in the list without its anchor' }],
    });
    expect(readList()).toBe(content);
  });

  test('replaces an aliased whole entry as a new node', async () => {
    const content = '- &base\n  image: a:1\n  name: a\n- image: b:1\n  name: b\n';
    writeList(content);

    const outcome = await patch([{ operation: 'set', name: 'b', entry: 'b:2' }]);

    expect(outcome?.saved).toBe(true);
    expect(readList()).toBe(content.replace('image: b:1\n  name: b', 'b:2'));
  });

  test('keeps the mode of the file', async () => {
    writeList(FIXTURE, 0o640);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome?.saved).toBe(true);
    expect(fs.statSync(listPath).mode & 0o7777).toBe(0o640);
  });

  test('applies two edits made in a row, the second against the first one revision', async () => {
    const first = await patch([{ operation: 'add', entry: 'a/one:1' }]);
    const second = await patch([{ operation: 'add', entry: 'a/two:1' }], first?.revision);

    expect(second?.saved).toBe(true);
    expect(second?.entries?.map((entry) => entry.image).slice(-2)).toEqual(['a/one:1', 'a/two:1']);
  });
});

describe('rejecting an invalid edit', () => {
  test('names each invalid entry by change and position, and writes nothing', async () => {
    const outcome = await patch([
      { operation: 'add', entry: 'quay.io/org/ok:1' },
      { operation: 'add', entry: { image: 'has space:1' } },
      { operation: 'add', entry: { image: 'nginx:1.27', name: 'bad name!' } },
      { operation: 'set', name: 'redis', entry: { image: 'redis:7', tag: { include: '[' } } },
    ]);

    expect(outcome).toMatchObject({ status: 400, saved: false, applied: false });
    expect(outcome?.errors).toEqual([
      {
        change: 3,
        entry: 3,
        message: expect.stringMatching(/^dd\.tag\.include is not a valid regular expression/),
      },
      { change: 1, entry: 5, message: 'image "has space:1" must not contain whitespace' },
      {
        change: 2,
        entry: 6,
        message:
          'name must start with a letter or digit and use only letters, digits, ".", "_" and "-"',
      },
    ]);
    expect(readList()).toBe(FIXTURE);
    expect(watcher.reload).not.toHaveBeenCalled();
    expect(leftoverTempFiles()).toEqual([]);
    const { status, ...payload } = outcome as NonNullable<typeof outcome>;
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/watchers/{name}/images',
        method: 'patch',
        statusCode: String(status),
        payload,
      }),
    ).toEqual({ valid: true, errors: [] });
  });

  test('rejects a name that is already used, and says which change did it', async () => {
    const outcome = await patch([{ operation: 'add', entry: 'nginx:1.99' }]);

    expect(outcome?.errors).toEqual([
      { change: 0, entry: 4, message: 'name "nginx" is already used, set a unique name' },
    ]);
    expect(readList()).toBe(FIXTURE);
  });

  test('reports a clash on an entry the request did not touch without a change number', async () => {
    const outcome = await patch([
      { operation: 'set', name: 'nginx', entry: { image: 'nginx:1.25', name: 'redis' } },
    ]);

    expect(outcome?.errors).toEqual([
      { entry: 3, message: 'name "redis" is already used, set a unique name' },
    ]);
  });

  test('rejects an entry that is not a string or a map before it reaches the file', async () => {
    const outcome = await patch([
      { operation: 'set', name: 'nginx', entry: { image: 'nginx:1', labels: 'x', name: { a: 1 } } },
    ]);

    expect(outcome?.status).toBe(400);
    expect(readList()).toBe(FIXTURE);
  });

  test('rejects an unknown entry name', async () => {
    const outcome = await patch([
      { operation: 'remove', name: 'missing' },
      { operation: 'set', name: 'also-missing', entry: 'a/b:1' },
      { operation: 'remove', name: 'redis' },
    ]);

    expect(outcome).toMatchObject({ status: 400, saved: false });
    expect(outcome?.errors).toEqual([
      { change: 0, message: 'no entry is named "missing"' },
      { change: 1, message: 'no entry is named "also-missing"' },
    ]);
    expect(readList()).toBe(FIXTURE);
  });

  const revisionOf = '0123456789012345678901234567890123456789012';
  test.each([
    ['not an object', 'nope'],
    ['an array', []],
    ['a missing revision', { changes: [{ operation: 'remove', name: 'redis' }] }],
    ['an extra key', { revision: revisionOf, changes: [{ operation: 'remove', name: 'a' }], x: 1 }],
    ['a malformed revision', { revision: 'short', changes: [{ operation: 'remove', name: 'a' }] }],
    ['a non-string revision', { revision: 5, changes: [{ operation: 'remove', name: 'a' }] }],
    ['changes that are not a list', { revision: revisionOf, changes: {} }],
    ['an empty change list', { revision: revisionOf, changes: [] }],
    [
      'more than 32 changes',
      {
        revision: revisionOf,
        changes: Array.from({ length: 33 }, (_, i) => ({ operation: 'remove', name: `n${i}` })),
      },
    ],
    ['a change that is not an object', { revision: revisionOf, changes: ['x'] }],
    ['an unknown operation', { revision: revisionOf, changes: [{ operation: 'move' }] }],
    ['an inherited operation name', { revision: revisionOf, changes: [{ operation: 'toString' }] }],
    [
      'an extra key in a change',
      { revision: revisionOf, changes: [{ operation: 'remove', name: 'a', entry: 'x' }] },
    ],
    [
      'a missing key in a change',
      { revision: revisionOf, changes: [{ operation: 'set', name: 'a' }] },
    ],
    ['a numeric entry', { revision: revisionOf, changes: [{ operation: 'add', entry: 5 }] }],
    ['a list entry', { revision: revisionOf, changes: [{ operation: 'add', entry: ['a'] }] }],
    [
      'a name that is not a string',
      { revision: revisionOf, changes: [{ operation: 'remove', name: 5 }] },
    ],
    ['an empty name', { revision: revisionOf, changes: [{ operation: 'remove', name: '' }] }],
    [
      'a name over 253 characters',
      { revision: revisionOf, changes: [{ operation: 'remove', name: 'n'.repeat(254) }] },
    ],
    [
      'the same name twice',
      {
        revision: revisionOf,
        changes: [
          { operation: 'remove', name: 'redis' },
          { operation: 'set', name: 'redis', entry: 'redis:8' },
        ],
      },
    ],
  ])('rejects a request with %s', async (_label, body) => {
    const outcome = await writeWatcherImages('staging', body);

    expect(outcome).toMatchObject({
      status: 400,
      saved: false,
      errors: [{ message: 'Invalid image list edit request' }],
    });
    expect(readList()).toBe(FIXTURE);
  });
});

describe('concurrency', () => {
  test('refuses a stale revision with the current one and writes nothing', async () => {
    const stale = await revision();
    fs.writeFileSync(listPath, `${FIXTURE}- extra/app:1\n`);
    const current = await revision();

    const outcome = await patch([{ operation: 'remove', name: 'redis' }], stale);

    expect(outcome).toMatchObject({
      status: 409,
      saved: false,
      applied: false,
      revision: current,
      errors: [{ message: 'The image list changed; reload the editor' }],
    });
    expect(readList()).toBe(`${FIXTURE}- extra/app:1\n`);
    expect(watcher.reload).not.toHaveBeenCalled();
  });

  test('refuses when the file changes between validation and the write', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const before = await revision();
    let reads = 0;
    vi.mocked(fsPromises.readFile).mockImplementation(((
      ...args: Parameters<typeof actual.readFile>
    ) => {
      reads += 1;
      if (reads === 2) {
        fs.writeFileSync(listPath, `${FIXTURE}- extra/app:1\n`);
      }
      return actual.readFile(...args);
    }) as typeof fsPromises.readFile);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }], before);

    expect(outcome?.status).toBe(409);
    expect(outcome?.revision).toBeDefined();
    expect(readList()).toBe(`${FIXTURE}- extra/app:1\n`);
    expect(leftoverTempFiles()).toEqual([]);
  });

  test('refuses when the file disappears between validation and the write', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const before = await revision();
    let reads = 0;
    vi.mocked(fsPromises.readFile).mockImplementation(((
      ...args: Parameters<typeof actual.readFile>
    ) => {
      reads += 1;
      if (reads === 2) {
        fs.unlinkSync(listPath);
      }
      return actual.readFile(...args);
    }) as typeof fsPromises.readFile);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }], before);

    expect(outcome).toMatchObject({ status: 409, saved: false });
    expect(outcome?.revision).toBeUndefined();
    expect(fs.existsSync(listPath)).toBe(false);
  });

  test('serializes two edits made against the same revision, so the second is stale', async () => {
    const before = await revision();

    const [first, second] = await Promise.all([
      patch([{ operation: 'add', entry: 'a/one:1' }], before),
      patch([{ operation: 'add', entry: 'a/two:1' }], before),
    ]);

    expect(first?.status).toBe(200);
    expect(second?.status).toBe(409);
    expect(readList()).toContain('a/one:1');
    expect(readList()).not.toContain('a/two:1');
  });
});

describe('a list that cannot be written', () => {
  test.each([
    ['a read-only filesystem', errno('EROFS'), 'read-only-filesystem'],
    ['a file the process cannot write', errno('EACCES'), 'file-not-writable'],
  ])('refuses %s with its reason and writes nothing', async (_label, failure, reason) => {
    const before = await revision();
    vi.mocked(fsPromises.access).mockRejectedValueOnce(failure);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }], before);

    expect(outcome).toMatchObject({
      status: 409,
      saved: false,
      applied: false,
      readOnlyReason: reason,
      errors: [{ message: 'The image list file is read-only' }],
    });
    expect(vi.mocked(fsPromises.rename)).not.toHaveBeenCalled();
    expect(readList()).toBe(FIXTURE);
    expect(watcher.reload).not.toHaveBeenCalled();
  });

  test.each([
    ['EROFS', 'read-only-filesystem'],
    ['EACCES', 'file-not-writable'],
    ['EPERM', 'file-not-writable'],
    ['EBUSY', 'file-not-replaceable'],
  ])('reports a write that fails with %s and leaves no temp file', async (code, reason) => {
    vi.mocked(fsPromises.rename).mockRejectedValueOnce(errno(code));

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome).toMatchObject({ status: 409, saved: false, readOnlyReason: reason });
    expect(readList()).toBe(FIXTURE);
    expect(leftoverTempFiles()).toEqual([]);
    expect(watcher.reload).not.toHaveBeenCalled();
  });

  test('answers 500 without detail for any other write failure', async () => {
    vi.mocked(fsPromises.rename).mockRejectedValueOnce(errno('EIO'));

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome).toMatchObject({
      status: 500,
      saved: false,
      errors: [{ message: 'Unable to save the image list' }],
    });
    expect(JSON.stringify(outcome)).not.toContain('EIO');
    expect(readList()).toBe(FIXTURE);
    expect(leftoverTempFiles()).toEqual([]);
  });

  test('refuses an edit to a missing file instead of creating it', async () => {
    const before = await revision();
    fs.unlinkSync(listPath);

    const outcome = await patch([{ operation: 'add', entry: 'a/b:1' }], before);

    expect(outcome).toMatchObject({ status: 409, saved: false, readOnlyReason: 'file-missing' });
    expect(fs.existsSync(listPath)).toBe(false);
  });

  test('refuses an edit to a list over 1 MiB', async () => {
    const before = await revision();
    writeList(`# ${'x'.repeat(1024 * 1024)}\n- nginx:1\n`);

    const outcome = await patch([{ operation: 'add', entry: 'a/b:1' }], before);

    expect(outcome).toMatchObject({ status: 409, readOnlyReason: 'file-too-large' });
  });

  test('refuses an edit to a list that does not validate', async () => {
    writeList('- nginx:1.25\n- colour: red\n');

    const outcome = await patch([{ operation: 'add', entry: 'a/b:1' }]);

    expect(outcome).toMatchObject({ status: 409, saved: false, readOnlyReason: 'file-invalid' });
    expect(readList()).toBe('- nginx:1.25\n- colour: red\n');
  });
});

describe('applying the change to the watcher', () => {
  test('re-reads the list once after the write', async () => {
    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(watcher.reload).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ saved: true, applied: true, errors: [] });
  });

  test('reports saved but not applied when the watcher still has a load error', async () => {
    watcher.reload.mockImplementation(async () => {
      watcher.lastLoadError = 'could not read it';
    });

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome).toMatchObject({
      status: 200,
      saved: true,
      applied: false,
      errors: [{ message: 'The image list was saved but the watcher did not apply it' }],
    });
    expect(readList()).not.toContain('redis');
  });

  test('reports saved but not applied when the reload throws', async () => {
    watcher.reload.mockRejectedValueOnce(new Error('private detail'));

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome).toMatchObject({ status: 200, saved: true, applied: false });
    expect(JSON.stringify(outcome)).not.toContain('private detail');
  });
});
