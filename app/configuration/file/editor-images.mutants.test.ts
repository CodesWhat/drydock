import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getWatcherImagesSnapshot, writeWatcherImages } from './editor-images.js';

// Pins request limits, refusals and list style that Stryker flagged as unverified.

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename) };
});

const { mockState } = vi.hoisted(() => ({ mockState: { watcher: {} as Record<string, unknown> } }));
vi.mock('../../registry/index.js', () => ({ getState: () => mockState }));

const ONE_MIB = 1024 * 1024;
const FIXTURE = '- nginx:1.25\n- redis:7\n';
const INVALID_REQUEST = [{ message: 'Invalid image list edit request' }];

describe('image list editor survivors', () => {
  let directory: string;
  let listPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-images-mutants-'));
    listPath = path.join(directory, 'images.yml');
    writeList(FIXTURE);
    mockState.watcher = {
      'file.staging': {
        type: 'file',
        name: 'staging',
        configuration: { path: listPath },
        reload: vi.fn(async () => undefined),
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeList(content: string) {
    fs.writeFileSync(listPath, content, { mode: 0o600 });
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

  test.each([
    ['a leading extra character', (current: string) => `!${current}`],
    ['a trailing extra character', (current: string) => `${current}!`],
  ])('treats a revision with %s as a malformed request', async (_label, spoil) => {
    const outcome = await patch([{ operation: 'remove', name: 'redis' }], spoil(await revision()));

    expect(outcome).toMatchObject({ status: 400, saved: false, errors: INVALID_REQUEST });
    expect(readList()).toBe(FIXTURE);
  });

  test('refuses a null request as malformed', async () => {
    const outcome = await writeWatcherImages('staging', null);

    expect(outcome).toMatchObject({ status: 400, saved: false, errors: INVALID_REQUEST });
    expect(readList()).toBe(FIXTURE);
  });

  test.each([
    ['a null change', null],
    ['an add that names a target instead of an entry', { operation: 'add', name: 'nginx' }],
    [
      'a set with another key in place of the entry',
      { operation: 'set', name: 'nginx', value: 'nginx:1.27' },
    ],
  ])('refuses %s as malformed', async (_label, change) => {
    const outcome = await patch([change]);

    expect(outcome).toMatchObject({ status: 400, saved: false, errors: INVALID_REQUEST });
    expect(readList()).toBe(FIXTURE);
  });

  test('accepts 32 changes in one request', async () => {
    const images = Array.from({ length: 32 }, (_, index) => `app${index}:1`);

    const outcome = await patch(images.map((entry) => ({ operation: 'add', entry })));

    expect(outcome).toMatchObject({ status: 200, saved: true, added: images });
    expect(readList()).toBe(`${FIXTURE}${images.map((image) => `- ${image}\n`).join('')}`);
  });

  test('can address an entry whose name is 253 characters long', async () => {
    const name = 'a'.repeat(253);
    writeList(`- image: nginx:1.25\n  name: ${name}\n- redis:7\n`);

    const outcome = await patch([{ operation: 'remove', name }]);

    expect(outcome).toMatchObject({ status: 200, saved: true, removed: ['nginx:1.25'] });
    expect(readList()).toBe('- redis:7\n');
  });

  test('still reads and edits a list of exactly 1 MiB', async () => {
    const padding = 'x'.repeat(ONE_MIB - FIXTURE.length - '# \n'.length);
    writeList(`${FIXTURE}# ${padding}\n`);
    expect(fs.statSync(listPath).size).toBe(ONE_MIB);

    const snapshot = await getWatcherImagesSnapshot('staging');
    expect(snapshot).toMatchObject({ available: true, writable: true });
    expect(snapshot?.entries.map((entry) => entry.image)).toEqual(['nginx:1.25', 'redis:7']);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);
    expect(outcome).toMatchObject({ status: 200, saved: true, removed: ['redis:7'] });
  });

  test('refuses an edit that would make the list too large to open again', async () => {
    const padding = 'x'.repeat(ONE_MIB - FIXTURE.length - '# \n'.length);
    const full = `${FIXTURE}# ${padding}\n`;
    writeList(full);

    const outcome = await patch([{ operation: 'add', entry: 'postgres:16' }]);

    expect(outcome).toMatchObject({
      status: 400,
      saved: false,
      errors: [{ message: 'The image list would be larger than 1 MiB' }],
    });
    expect(readList()).toBe(full);
  });

  test('refuses a stale revision before looking at what the changes name', async () => {
    const stale = await revision();
    writeList(`${FIXTURE}- extra:1\n`);
    const current = await revision();

    const outcome = await patch([{ operation: 'remove', name: 'gone' }], stale);

    expect(outcome).toEqual({
      status: 409,
      saved: false,
      applied: false,
      added: [],
      changed: [],
      removed: [],
      revision: current,
      errors: [{ message: 'The image list changed; reload the editor' }],
    });
    expect(readList()).toBe(`${FIXTURE}- extra:1\n`);
  });

  test('says the list is not available when the file is gone', async () => {
    const before = await revision();
    fs.unlinkSync(listPath);

    const outcome = await patch([{ operation: 'add', entry: 'a/b:1' }], before);

    expect(outcome?.errors).toEqual([{ message: 'The image list file is not available to edit' }]);
    expect(fs.existsSync(listPath)).toBe(false);
  });

  test('says an invalid list cannot be edited', async () => {
    writeList('- colour: red\n');

    const outcome = await patch([{ operation: 'add', entry: 'a/b:1' }]);

    expect(outcome?.errors).toEqual([
      { message: 'The image list file is invalid and cannot be edited' },
    ]);
    expect(readList()).toBe('- colour: red\n');
  });

  test('says the list changed when it changes while the edit is being prepared', async () => {
    const before = await revision();
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let reads = 0;
    vi.mocked(fsPromises.readFile).mockImplementation(((
      ...args: Parameters<typeof actual.readFile>
    ) => {
      reads += 1;
      if (reads === 2) {
        writeList(`${FIXTURE}- extra:1\n`);
      }
      return actual.readFile(...args);
    }) as typeof fsPromises.readFile);

    const outcome = await patch([{ operation: 'remove', name: 'redis' }], before);
    vi.mocked(fsPromises.readFile).mockImplementation(actual.readFile);

    expect(outcome?.errors).toEqual([{ message: 'The image list changed; reload the editor' }]);
    expect(readList()).toBe(`${FIXTURE}- extra:1\n`);
  });

  test('says the file could not be replaced when the rename is refused', async () => {
    vi.mocked(fsPromises.rename).mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'EBUSY' }),
    );

    const outcome = await patch([{ operation: 'remove', name: 'redis' }]);

    expect(outcome?.errors).toEqual([{ message: 'The image list file could not be replaced' }]);
    expect(readList()).toBe(FIXTURE);
  });

  test('keeps a list written inline in that style when an entry is added', async () => {
    writeList('[ nginx:1.25, redis:7 ]\n');

    const outcome = await patch([{ operation: 'add', entry: 'busybox:1' }]);

    expect(outcome).toMatchObject({ status: 200, saved: true });
    expect(readList()).toBe('[ nginx:1.25, redis:7, busybox:1 ]\n');
  });
});
