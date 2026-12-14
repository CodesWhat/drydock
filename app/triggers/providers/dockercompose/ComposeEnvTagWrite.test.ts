import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ComposeEnvTagError } from './ComposeEnvTag.js';
import {
  type ComposeEnvTagStageInput,
  sha256Hex,
  stageComposeEnvTagUpdate,
  writeComposeEnvFileAtomic,
} from './ComposeEnvTagWrite.js';

const BASE_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../.stryker-tmp/compose-env-tag-write',
);

let caseCounter = 0;

async function makeCaseDirectory(): Promise<string> {
  caseCounter += 1;
  const directory = path.join(BASE_DIRECTORY, `case-${process.pid}-${caseCounter}`);
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

async function listTemporaryFiles(directory: string): Promise<string[]> {
  return (await fs.readdir(directory)).filter((name) => name.includes('.tmp-'));
}

function makeLog() {
  return { warn: vi.fn(), debug: vi.fn() };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sha256Hex', () => {
  test('hashes text and bytes the same way', () => {
    expect(sha256Hex('TAG=1\n')).toBe(sha256Hex(Buffer.from('TAG=1\n')));
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('writeComposeEnvFileAtomic', () => {
  test('replaces the file through a synced temp file and keeps its mode', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');
    await fs.chmod(envFile, 0o640);
    const order: string[] = [];
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        order.push('sync');
        return realSync();
      });
      return handle;
    });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      order.push(`rename:${path.dirname(String(from))}`);
      return realRename(from, to);
    });

    await writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=1.0.0\n'), makeLog());

    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.1.0\n');
    expect((await fs.stat(envFile)).mode & 0o7777).toBe(0o640);
    expect(order).toEqual(['sync', `rename:${directory}`]);
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('keeps the mode and logs when the owner cannot be preserved', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');
    await fs.chmod(envFile, 0o600);
    vi.spyOn(fs, 'chown').mockRejectedValue(new Error('EPERM'));
    const log = makeLog();

    await writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=1.0.0\n'), log);

    expect((await fs.stat(envFile)).mode & 0o7777).toBe(0o600);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Unable to preserve owner'));
  });

  test('refuses and leaves the file untouched when its bytes changed after the read', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');

    await expect(
      writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=0.9.0\n'), makeLog()),
    ).rejects.toMatchObject({ name: 'ComposeEnvTagError', code: 'env-file-drifted' });

    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.0.0\n');
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('reports a failed rename as not writable and removes the temp file', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');
    vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));

    await expect(
      writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=1.0.0\n'), makeLog()),
    ).rejects.toMatchObject({
      code: 'env-file-not-writable',
      message: `Cannot write the env file ${envFile}: EBUSY`,
    });

    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.0.0\n');
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('closes the handle and removes the temp file when the write fails mid-way', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');
    const realOpen = fs.open.bind(fs);
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, 'writeFile').mockRejectedValue(new Error('ENOSPC'));
      const realClose = handle.close.bind(handle);
      const closeSpy = vi.fn(async () => {
        await realClose();
        throw new Error('close failed');
      });
      closeSpies.push(closeSpy);
      handle.close = closeSpy as unknown as typeof handle.close;
      return handle;
    });

    await expect(
      writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=1.0.0\n'), makeLog()),
    ).rejects.toMatchObject({
      code: 'env-file-not-writable',
      message: `Cannot write the env file ${envFile}: ENOSPC`,
    });

    expect(closeSpies).toHaveLength(1);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.0.0\n');
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('reports a temp file that cannot be created as not writable', async () => {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');
    vi.spyOn(fs, 'open').mockRejectedValue(new Error('EACCES'));

    await expect(
      writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=1.0.0\n'), makeLog()),
    ).rejects.toMatchObject({ code: 'env-file-not-writable' });
  });
});

describe('stageComposeEnvTagUpdate', () => {
  const composeDocuments = [
    {
      services: {
        app: { image: 'ghcr.io/acme/app:${TAG}' },
        migrate: { image: 'ghcr.io/acme/app:${TAG}', restart: 'no' },
        db: { image: 'postgres:16' },
      },
    },
  ];

  async function makeEnvFile(text: string | Buffer, mode = 0o644) {
    const directory = await makeCaseDirectory();
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, text);
    await fs.chmod(envFile, mode);
    return { directory, envFile };
  }

  const input = (
    envFile: string,
    overrides: Partial<ComposeEnvTagStageInput> = {},
  ): ComposeEnvTagStageInput => ({
    composeDocuments,
    service: 'app',
    newTag: '1.1.0',
    envFile,
    runningTag: '1.0.0',
    processEnv: {},
    log: makeLog(),
    ...overrides,
  });

  test('writes the new tag and changes nothing else in the file', async () => {
    const before = '# stack\r\nexport TAG="1.0.0" # pinned\r\nOTHER=1\r\n\r\nLAST=2';
    const { directory, envFile } = await makeEnvFile(before, 0o640);

    const result = await stageComposeEnvTagUpdate(input(envFile));

    expect(result).toEqual({
      envFile,
      variable: 'TAG',
      previousValue: '1.0.0',
      nextValue: '1.1.0',
      services: ['app', 'migrate'],
      written: true,
    });
    expect(await fs.readFile(envFile, 'utf8')).toBe(
      '# stack\r\nexport TAG="1.1.0" # pinned\r\nOTHER=1\r\n\r\nLAST=2',
    );
    expect((await fs.stat(envFile)).mode & 0o7777).toBe(0o640);
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('treats a file that already holds the new tag as staged without writing', async () => {
    const { envFile } = await makeEnvFile('TAG=1.1.0\n');
    const writeSpy = vi.spyOn(fs, 'open');

    const result = await stageComposeEnvTagUpdate(input(envFile));

    expect(result).toMatchObject({ previousValue: '1.1.0', nextValue: '1.1.0', written: false });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.1.0\n');
  });

  test('checks everything on a dry run but writes nothing', async () => {
    const { envFile } = await makeEnvFile('TAG=1.0.0\n');

    const result = await stageComposeEnvTagUpdate(input(envFile, { dryRun: true }));

    expect(result).toMatchObject({ previousValue: '1.0.0', nextValue: '1.1.0', written: false });
    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.0.0\n');

    await fs.writeFile(envFile, 'TAG=0.5.0\n');
    await expect(stageComposeEnvTagUpdate(input(envFile, { dryRun: true }))).rejects.toMatchObject({
      code: 'env-file-drifted',
    });
  });

  test('refuses with env-file-drifted when the variable no longer holds the running tag', async () => {
    const { directory, envFile } = await makeEnvFile('TAG=0.9.0\nOTHER=1\n');

    const error = await stageComposeEnvTagUpdate(input(envFile)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ComposeEnvTagError);
    expect(error).toMatchObject({
      code: 'env-file-drifted',
      message: expect.stringContaining('TAG in'),
    });
    expect((error as Error).message).toContain('is 0.9.0, but the container runs 1.0.0');
    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=0.9.0\nOTHER=1\n');
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test('refuses with env-file-drifted when the bytes change between the read and the rename', async () => {
    const { directory, envFile } = await makeEnvFile('TAG=1.0.0\n');
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      // Someone else edits the file after it was read and before the swap.
      await fs.writeFile(envFile, 'TAG=1.0.0\nADDED=by-someone-else\n');
      return handle;
    });

    await expect(stageComposeEnvTagUpdate(input(envFile))).rejects.toMatchObject({
      code: 'env-file-drifted',
    });

    expect(await fs.readFile(envFile, 'utf8')).toBe('TAG=1.0.0\nADDED=by-someone-else\n');
    expect(await listTemporaryFiles(directory)).toEqual([]);
  });

  test.each([
    ['the variable is missing', 'OTHER=1\n', 'variable-not-in-env-file'],
    ['the variable is defined twice', 'TAG=1.0.0\nTAG=1.0.0\n', 'variable-duplicated'],
    ['the value cannot be read safely', 'TAG="1.0.0" x\n', 'env-value-unsupported'],
  ])('relays the preview refusal when %s', async (_name, text, code) => {
    const { envFile } = await makeEnvFile(text);

    await expect(stageComposeEnvTagUpdate(input(envFile))).rejects.toMatchObject({ code });

    expect(await fs.readFile(envFile, 'utf8')).toBe(text);
  });

  test('refuses when the variable is set in the process environment', async () => {
    const { envFile } = await makeEnvFile('TAG=1.0.0\n');

    await expect(
      stageComposeEnvTagUpdate(input(envFile, { processEnv: { TAG: '0.1.0' } })),
    ).rejects.toMatchObject({ code: 'variable-in-process-env' });
  });

  test('refuses a service that does not take its tag from a variable', async () => {
    const { envFile } = await makeEnvFile('TAG=1.0.0\n');

    await expect(stageComposeEnvTagUpdate(input(envFile, { service: 'db' }))).rejects.toMatchObject(
      { code: 'image-not-interpolated' },
    );
  });

  test('refuses an invalid new tag', async () => {
    const { envFile } = await makeEnvFile('TAG=1.0.0\n');

    await expect(
      stageComposeEnvTagUpdate(input(envFile, { newTag: undefined })),
    ).rejects.toMatchObject({ code: 'invalid-tag' });
  });

  test('refuses an env file that is not valid UTF-8 rather than rewriting its bytes', async () => {
    const bytes = Buffer.concat([
      Buffer.from('TAG=1.0.0\nNOTE='),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('\n'),
    ]);
    const { envFile } = await makeEnvFile(bytes);

    await expect(stageComposeEnvTagUpdate(input(envFile))).rejects.toMatchObject({
      code: 'env-value-unsupported',
      message: expect.stringContaining('not valid UTF-8'),
    });

    expect((await fs.readFile(envFile)).equals(bytes)).toBe(true);
  });

  test('keeps a byte order mark', async () => {
    const { envFile } = await makeEnvFile('﻿TAG=1.0.0\n');

    await stageComposeEnvTagUpdate(input(envFile));

    expect(await fs.readFile(envFile, 'utf8')).toBe('﻿TAG=1.1.0\n');
  });

  test('refuses a missing env file as unreadable', async () => {
    const directory = await makeCaseDirectory();

    await expect(
      stageComposeEnvTagUpdate(input(path.join(directory, 'missing.env'))),
    ).rejects.toMatchObject({
      code: 'env-file-unreadable',
      message: expect.stringContaining('missing.env'),
    });
  });
});
