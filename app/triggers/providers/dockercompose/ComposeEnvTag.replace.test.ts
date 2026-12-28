import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ComposeEnvTagError,
  parseComposeEnvEntries,
  replaceComposeEnvValue,
  resolveContainedComposeEnvFile,
} from './ComposeEnvTag.js';

describe('ComposeEnvTagError', () => {
  test('carries the stable refusal code', () => {
    const error = new ComposeEnvTagError('env-file-drifted', 'changed');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ComposeEnvTagError');
    expect(error.code).toBe('env-file-drifted');
    expect(error.message).toBe('changed');
  });
});

describe('replaceComposeEnvValue', () => {
  test.each([
    ['plain', 'TAG=1.0.0\n', 'TAG=1.1.0\n'],
    ['no trailing newline', 'TAG=1.0.0', 'TAG=1.1.0'],
    ['export prefix', 'export TAG=1.0.0\n', 'export TAG=1.1.0\n'],
    ['colon separator', 'TAG: 1.0.0\n', 'TAG: 1.1.0\n'],
    ['spaces around the separator', '  TAG =  1.0.0\n', '  TAG =  1.1.0\n'],
    ['double quotes', 'TAG="1.0.0"\n', 'TAG="1.1.0"\n'],
    ['single quotes', "TAG='1.0.0'\n", "TAG='1.1.0'\n"],
    ['inline comment after an unquoted value', 'TAG=1.0.0 # pinned\n', 'TAG=1.1.0 # pinned\n'],
    ['inline comment after a quoted value', 'TAG="1.0.0" # pinned\n', 'TAG="1.1.0" # pinned\n'],
    ['trailing spaces', 'TAG=1.0.0   \n', 'TAG=1.1.0   \n'],
    ['hash inside a value is not a comment', 'TAG=1.0.0#x\n', 'TAG=1.1.0\n'],
    ['empty value', 'TAG=\n', 'TAG=1.1.0\n'],
    ['empty value then a comment', 'TAG= # none\n', 'TAG= 1.1.0 # none\n'],
    ['empty quoted value', 'TAG=""\n', 'TAG="1.1.0"\n'],
    ['CRLF line endings', 'A=1\r\nTAG=1.0.0\r\nB=2\r\n', 'A=1\r\nTAG=1.1.0\r\nB=2\r\n'],
    ['CRLF with a quoted value', 'TAG="1.0.0"\r\nB=2\r\n', 'TAG="1.1.0"\r\nB=2\r\n'],
    [
      'blank lines and comments',
      '# head\n\nA=1\n\n# note\nTAG=1.0.0\n\n',
      '# head\n\nA=1\n\n# note\nTAG=1.1.0\n\n',
    ],
    [
      'a similar key is left alone',
      'TAG_OLD=0.9\nTAG=1.0.0\nMYTAG=3\n',
      'TAG_OLD=0.9\nTAG=1.1.0\nMYTAG=3\n',
    ],
    ['a lone carriage return line is left alone', 'A=1\rB=2\nTAG=1.0.0\n', 'A=1\rB=2\nTAG=1.1.0\n'],
  ])('%s', (_name, before, after) => {
    expect(replaceComposeEnvValue(before, 'TAG', '1.1.0')).toBe(after);
  });

  test('keeps the parsed result identical apart from the one value', () => {
    const before = [
      '# stack',
      'export REG=ghcr.io',
      "NOTE='multi",
      'TAG=not-a-key',
      "line'",
      'TAG="1.0.0"  # real',
      'EMPTY=',
      '',
    ].join('\r\n');
    const after = replaceComposeEnvValue(before, 'TAG', '2.0.0-rc.1') as string;
    const expected = parseComposeEnvEntries(before).map((entry) =>
      entry.name === 'TAG' ? { ...entry, value: '2.0.0-rc.1' } : entry,
    );
    expect(parseComposeEnvEntries(after)).toEqual(expected);
    expect(after).toBe(before.replace('"1.0.0"', '"2.0.0-rc.1"'));
  });

  test('skips a line the parser treats as part of a multi-line quoted value', () => {
    const text = ['NOTE="a', 'TAG=inner', 'b"', 'TAG=1.0.0'].join('\n');
    expect(replaceComposeEnvValue(text, 'TAG', '1.1.0')).toBe(
      ['NOTE="a', 'TAG=inner', 'b"', 'TAG=1.1.0'].join('\n'),
    );
  });

  test('skips a closed quoted value that ends the file', () => {
    expect(replaceComposeEnvValue("A='x'", 'TAG', '1.1.0')).toBeUndefined();
    expect(replaceComposeEnvValue('A="x"\r\nTAG=1.0.0', 'TAG', '1.1.0')).toBe('A="x"\r\nTAG=1.1.0');
  });

  test('replaces a value inside a multi-line quote', () => {
    expect(replaceComposeEnvValue('TAG="1\n.0"\nB=2\n', 'TAG', '1.1.0')).toBe('TAG="1.1.0"\nB=2\n');
  });

  test('handles an escaped quote inside the quoted value', () => {
    expect(replaceComposeEnvValue('TAG="a\\"b"\n', 'TAG', '1.1.0')).toBe('TAG="1.1.0"\n');
  });

  test('returns undefined when the variable is absent', () => {
    expect(replaceComposeEnvValue('A=1\nB=2\n', 'TAG', '1.1.0')).toBeUndefined();
    expect(replaceComposeEnvValue('', 'TAG', '1.1.0')).toBeUndefined();
  });

  test('returns undefined for an unterminated quote, even on another key', () => {
    expect(replaceComposeEnvValue('TAG="open\nB=2\n', 'TAG', '1.1.0')).toBeUndefined();
    expect(replaceComposeEnvValue('A="open\nTAG=1.0.0\n', 'TAG', '1.1.0')).toBeUndefined();
  });

  test('returns undefined when text follows the closing quote', () => {
    expect(replaceComposeEnvValue("TAG='1.0.0' x\n", 'TAG', '1.1.0')).toBeUndefined();
  });
});

describe('resolveContainedComposeEnvFile', () => {
  const baseDirectory = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../.stryker-tmp/compose-env-tag-containment',
  );
  const stackDirectory = path.join(baseDirectory, 'stack');
  const outsideDirectory = path.join(baseDirectory, 'outside');
  let realStackDirectory: string;
  let realOutsideDirectory: string;

  const link = async (target: string, linkPath: string) => {
    await fs.rm(linkPath, { force: true });
    await fs.symlink(target, linkPath);
  };

  beforeAll(async () => {
    await fs.mkdir(path.join(stackDirectory, 'nested'), { recursive: true });
    await fs.mkdir(path.join(stackDirectory, 'a-directory'), { recursive: true });
    await fs.mkdir(outsideDirectory, { recursive: true });
    await fs.writeFile(path.join(stackDirectory, '.env'), 'TAG=1\n');
    await fs.writeFile(path.join(stackDirectory, 'nested', 'versions.env'), 'TAG=1\n');
    await fs.writeFile(path.join(stackDirectory, '..env'), 'TAG=1\n');
    await fs.writeFile(path.join(outsideDirectory, 'secrets.env'), 'TAG=1\n');
    await link(path.join(outsideDirectory, 'secrets.env'), path.join(stackDirectory, 'out.env'));
    await link(path.join(stackDirectory, '.env'), path.join(stackDirectory, 'in.env'));
    await link(outsideDirectory, path.join(stackDirectory, 'out-dir'));
    realStackDirectory = await fs.realpath(stackDirectory);
    realOutsideDirectory = await fs.realpath(outsideDirectory);
  });

  test('resolves a relative path from the project directory', async () => {
    await expect(resolveContainedComposeEnvFile(stackDirectory, '.env')).resolves.toEqual({
      ok: true,
      envFile: path.join(realStackDirectory, '.env'),
    });
    await expect(
      resolveContainedComposeEnvFile(stackDirectory, './nested/versions.env'),
    ).resolves.toEqual({
      ok: true,
      envFile: path.join(realStackDirectory, 'nested', 'versions.env'),
    });
  });

  test('accepts an absolute path inside the project directory', async () => {
    await expect(
      resolveContainedComposeEnvFile(stackDirectory, path.join(stackDirectory, '.env')),
    ).resolves.toEqual({ ok: true, envFile: path.join(realStackDirectory, '.env') });
  });

  test('accepts a file whose name starts with two dots', async () => {
    await expect(resolveContainedComposeEnvFile(stackDirectory, '..env')).resolves.toEqual({
      ok: true,
      envFile: path.join(realStackDirectory, '..env'),
    });
  });

  test('follows a symlink that stays inside the project directory', async () => {
    await expect(resolveContainedComposeEnvFile(stackDirectory, 'in.env')).resolves.toEqual({
      ok: true,
      envFile: path.join(realStackDirectory, '.env'),
    });
  });

  test.each([
    ['a symlink pointing out', 'out.env'],
    ['a symlinked directory pointing out', 'out-dir/secrets.env'],
    ['a .. escape', '../outside/secrets.env'],
    ['a .. escape that returns through the directory name', 'nested/../../outside/secrets.env'],
  ])('refuses %s', async (_name, configured) => {
    const result = await resolveContainedComposeEnvFile(stackDirectory, configured);
    expect(result).toMatchObject({ ok: false, code: 'env-file-outside-stack' });
    expect((result as { reason: string }).reason).toContain(realOutsideDirectory);
  });

  test('refuses an absolute path elsewhere', async () => {
    const result = await resolveContainedComposeEnvFile(
      stackDirectory,
      path.join(outsideDirectory, 'secrets.env'),
    );
    expect(result).toMatchObject({ ok: false, code: 'env-file-outside-stack' });
  });

  test('refuses a directory and the project directory itself as not regular', async () => {
    await expect(resolveContainedComposeEnvFile(stackDirectory, 'a-directory')).resolves.toEqual({
      ok: false,
      code: 'env-file-not-regular',
      reason: `The env file ${path.join(realStackDirectory, 'a-directory')} is not a regular file.`,
    });
    await expect(resolveContainedComposeEnvFile(stackDirectory, '.')).resolves.toMatchObject({
      ok: false,
      code: 'env-file-not-regular',
    });
  });

  test('refuses a missing file as unreadable', async () => {
    await expect(
      resolveContainedComposeEnvFile(stackDirectory, 'missing.env'),
    ).resolves.toMatchObject({
      ok: false,
      code: 'env-file-unreadable',
      reason: expect.stringContaining('missing.env'),
    });
  });

  test('refuses when the stat of the resolved file fails', async () => {
    const io = {
      realpath: vi.fn(async (filePath: string) => filePath),
      stat: vi.fn(async () => {
        throw new Error('EIO');
      }),
    };
    await expect(resolveContainedComposeEnvFile('/stack', '.env', io)).resolves.toEqual({
      ok: false,
      code: 'env-file-unreadable',
      reason: 'Cannot resolve the env file /stack/.env: EIO',
    });
  });

  test('compares against the real project directory, not the configured one', async () => {
    const io = {
      realpath: vi.fn(async (filePath: string) =>
        filePath === '/link/stack' ? '/real/stack' : filePath.replace('/link/stack', '/real/stack'),
      ),
      stat: vi.fn(async () => ({ isFile: () => true })),
    };
    await expect(resolveContainedComposeEnvFile('/link/stack', '.env', io)).resolves.toEqual({
      ok: true,
      envFile: '/real/stack/.env',
    });
  });
});
