import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELPER_SCRIPT } from './browser.js';

/**
 * The helper script's `write` mode, run for real with node against a directory
 * that stands in for the volume. The script pins the parent directory by file
 * descriptor through /proc/self/fd, which only Linux has; elsewhere it falls
 * back to plain paths so everything except the swap race still runs on a dev
 * machine. The race test is Linux-only and runs in CI.
 */
const SCRATCH = fileURLToPath(new URL('../../.stryker-tmp/volume-write', import.meta.url));
const IS_LINUX = process.platform === 'linux';
const IS_ROOT = process.getuid?.() === 0;
const TEMP_PREFIX = '.dd-upload-';

let base: string;
let root: string;
let outside: string;

function spawnWrite(rel: string, size: number, overwrite = false) {
  const child = spawn(
    process.execPath,
    ['-e', HELPER_SCRIPT, '--', 'write', root, rel, '1000', String(overwrite), String(size)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  // A refusal exits the script before the body is read; the pipe then breaks.
  child.stdin.on('error', () => undefined);
  let stdout = '';
  child.stdout.on('data', (data: Buffer) => {
    stdout += data.toString();
  });
  const finished = new Promise<Record<string, unknown>>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`no result on stdout: ${JSON.stringify(stdout)}`));
      }
    });
  });
  return { child, finished };
}

async function write(
  rel: string,
  content: string | Buffer,
  options: { overwrite?: boolean; size?: number } = {},
) {
  const body = Buffer.from(content);
  const { child, finished } = spawnWrite(rel, options.size ?? body.length, options.overwrite);
  child.stdin.end(body);
  return finished;
}

const tempFiles = (directory: string) =>
  fs.readdirSync(directory).filter((name) => name.startsWith(TEMP_PREFIX));

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for the helper');
}

const mode = (file: string) => fs.lstatSync(file).mode & 0o777;
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

beforeEach(() => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  base = fs.mkdtempSync(path.join(SCRATCH, 'case-'));
  root = path.join(base, 'vol');
  outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'original');
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('the helper script write mode', () => {
  test('writes a new file with mode 0644 and leaves no temp file', async () => {
    const result = await write('/sub/notes.txt', 'hello');

    expect(result).toStrictEqual({ ok: true, replaced: false });
    const written = path.join(root, 'sub', 'notes.txt');
    expect(fs.readFileSync(written, 'utf8')).toBe('hello');
    expect(mode(written)).toBe(0o644);
    expect(tempFiles(path.join(root, 'sub'))).toStrictEqual([]);
  });

  test('gives a new file the owner and group of its parent directory', async () => {
    await write('/sub/notes.txt', 'hello');

    const parent = fs.lstatSync(path.join(root, 'sub'));
    const written = fs.lstatSync(path.join(root, 'sub', 'notes.txt'));
    expect([written.uid, written.gid]).toStrictEqual([parent.uid, parent.gid]);
  });

  test.runIf(IS_ROOT)('gives a new file the parent owner when that is not the caller', async () => {
    fs.chownSync(path.join(root, 'sub'), 1234, 5678);

    await write('/sub/notes.txt', 'hello');

    const written = fs.lstatSync(path.join(root, 'sub', 'notes.txt'));
    expect([written.uid, written.gid]).toStrictEqual([1234, 5678]);
  });

  test('writes into the volume root', async () => {
    expect(await write('/top.txt', 'top')).toStrictEqual({ ok: true, replaced: false });

    expect(fs.readFileSync(path.join(root, 'top.txt'), 'utf8')).toBe('top');
    expect(tempFiles(root)).toStrictEqual([]);
  });

  test('writes an empty file', async () => {
    expect(await write('/sub/empty', '')).toStrictEqual({ ok: true, replaced: false });

    expect(fs.statSync(path.join(root, 'sub', 'empty')).size).toBe(0);
  });

  test('streams a multi-megabyte body in pieces and keeps every byte', async () => {
    const body = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let index = 0; index < body.length; index += 1) {
      body[index] = (index * 31 + 7) & 0xff;
    }
    const { child, finished } = spawnWrite('/sub/big.bin', body.length);
    const step = 256 * 1024;
    for (let offset = 0; offset < body.length; offset += step) {
      if (!child.stdin.write(body.subarray(offset, offset + step))) {
        await new Promise((resolve) => child.stdin.once('drain', resolve));
      }
    }
    child.stdin.end();

    expect(await finished).toStrictEqual({ ok: true, replaced: false });
    expect(sha(fs.readFileSync(path.join(root, 'sub', 'big.bin')))).toBe(sha(body));
  });

  test('refuses an existing file without overwrite and leaves it untouched', async () => {
    const result = await write('/a.txt', 'replacement');

    expect(result).toStrictEqual({ ok: false, code: 'exists' });
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('original');
    expect(tempFiles(root)).toStrictEqual([]);
  });

  test('replaces an existing file with overwrite and keeps its permission bits', async () => {
    fs.chmodSync(path.join(root, 'a.txt'), 0o600);
    const before = fs.lstatSync(path.join(root, 'a.txt'));

    const result = await write('/a.txt', 'replacement', { overwrite: true });

    expect(result).toStrictEqual({ ok: true, replaced: true });
    const after = fs.lstatSync(path.join(root, 'a.txt'));
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('replacement');
    expect(after.mode & 0o777).toBe(0o600);
    expect([after.uid, after.gid]).toStrictEqual([before.uid, before.gid]);
    expect(tempFiles(root)).toStrictEqual([]);
  });

  test.runIf(IS_ROOT)('keeps the owner of a file that overwrite replaces', async () => {
    fs.chownSync(path.join(root, 'a.txt'), 2000, 2001);
    fs.chownSync(path.join(root, 'sub'), 1000, 1001);

    await write('/a.txt', 'replacement', { overwrite: true });

    const after = fs.lstatSync(path.join(root, 'a.txt'));
    expect([after.uid, after.gid]).toStrictEqual([2000, 2001]);
  });

  test('gives a new file mode 0644 even when overwrite is on', async () => {
    const result = await write('/sub/fresh.txt', 'x', { overwrite: true });

    expect(result).toStrictEqual({ ok: true, replaced: false });
    expect(mode(path.join(root, 'sub', 'fresh.txt'))).toBe(0o644);
  });

  test('refuses a directory as the target and leaves it alone', async () => {
    fs.writeFileSync(path.join(root, 'sub', 'keep'), 'k');

    expect(await write('/sub', 'x', { overwrite: true })).toStrictEqual({
      ok: false,
      code: 'is-directory',
    });
    expect(await write('/sub', 'x')).toStrictEqual({ ok: false, code: 'is-directory' });
    expect(fs.readFileSync(path.join(root, 'sub', 'keep'), 'utf8')).toBe('k');
    expect(tempFiles(root)).toStrictEqual([]);
  });

  test('refuses a symlink as the target and never writes through it', async () => {
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'victim');
    fs.symlinkSync(victim, path.join(root, 'link-file'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'dangling'));

    expect(await write('/link-file', 'x', { overwrite: true })).toStrictEqual({
      ok: false,
      code: 'symlink',
    });
    expect(await write('/dangling', 'x', { overwrite: true })).toStrictEqual({
      ok: false,
      code: 'symlink',
    });
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim');
    expect(fs.readdirSync(outside)).toStrictEqual(['victim.txt']);
    expect(fs.lstatSync(path.join(root, 'link-file')).isSymbolicLink()).toBe(true);
  });

  test('refuses a fifo as the target', async () => {
    const { spawnSync } = await import('node:child_process');
    spawnSync('mkfifo', [path.join(root, 'pipe')]);

    expect(await write('/pipe', 'x', { overwrite: true })).toStrictEqual({
      ok: false,
      code: 'special-file',
    });
    expect(tempFiles(root)).toStrictEqual([]);
  });

  test('refuses a path that goes through a symlinked directory and writes nothing', async () => {
    fs.symlinkSync(outside, path.join(root, 'link-dir'));
    fs.mkdirSync(path.join(outside, 'deeper'));
    fs.symlinkSync(outside, path.join(root, 'sub', 'inner-link'));

    expect(await write('/link-dir/notes.txt', 'x')).toStrictEqual({ ok: false, code: 'symlink' });
    expect(await write('/link-dir/deeper/notes.txt', 'x')).toStrictEqual({
      ok: false,
      code: 'symlink',
    });
    expect(await write('/sub/inner-link/notes.txt', 'x', { overwrite: true })).toStrictEqual({
      ok: false,
      code: 'symlink',
    });
    expect(fs.readdirSync(outside)).toStrictEqual(['deeper']);
    expect(fs.readdirSync(path.join(outside, 'deeper'))).toStrictEqual([]);
  });

  test('needs the parent directory to exist and to be a directory', async () => {
    expect(await write('/nope/new.txt', 'x')).toStrictEqual({ ok: false, code: 'not-found' });
    expect(await write('/a.txt/new.txt', 'x')).toStrictEqual({
      ok: false,
      code: 'not-a-directory',
    });
    expect(await write('/a.txt/deeper/new.txt', 'x')).toStrictEqual({
      ok: false,
      code: 'not-a-directory',
    });
  });

  test('refuses an empty path and dot segments', async () => {
    expect(await write('/', 'x')).toStrictEqual({ ok: false, code: 'bad-path' });
    expect(await write('/sub/../a.txt', 'x')).toStrictEqual({ ok: false, code: 'bad-path' });
    expect(await write('/sub/./a.txt', 'x')).toStrictEqual({ ok: false, code: 'bad-path' });
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('original');
  });

  test.skipIf(IS_ROOT)('reports a directory it may not search', async () => {
    const locked = path.join(root, 'locked-up');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      expect(await write('/locked-up/new.txt', 'x')).toStrictEqual({
        ok: false,
        code: 'permission-denied',
      });
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  test.skipIf(IS_ROOT)(
    'reports a directory it may not write to and leaves no temp file',
    async () => {
      const locked = path.join(root, 'read-only');
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o555);
      try {
        expect(await write('/read-only/new.txt', 'x')).toStrictEqual({
          ok: false,
          code: 'permission-denied',
        });
        expect(tempFiles(locked)).toStrictEqual([]);
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  test('fails past the declared size, with no temp file and no target', async () => {
    const result = await write('/sub/notes.txt', 'way more than four bytes', { size: 4 });

    expect(result).toStrictEqual({ ok: false, code: 'length-mismatch' });
    expect(tempFiles(path.join(root, 'sub'))).toStrictEqual([]);
    expect(fs.existsSync(path.join(root, 'sub', 'notes.txt'))).toBe(false);
  });

  test('fails when the body ends before the declared size', async () => {
    const result = await write('/sub/notes.txt', 'abc', { size: 10 });

    expect(result).toStrictEqual({ ok: false, code: 'length-mismatch' });
    expect(tempFiles(path.join(root, 'sub'))).toStrictEqual([]);
    expect(fs.existsSync(path.join(root, 'sub', 'notes.txt'))).toBe(false);
  });

  test('removes the temp file when stdin is torn down mid-body', async () => {
    const sub = path.join(root, 'sub');
    const { child, finished } = spawnWrite('/sub/notes.txt', 100);
    child.stdin.write('partial');
    await waitFor(() => tempFiles(sub).length === 1);

    child.stdin.destroy();
    await finished;

    expect(tempFiles(sub)).toStrictEqual([]);
    expect(fs.existsSync(path.join(sub, 'notes.txt'))).toBe(false);
  });

  test('removes the temp file when the helper is terminated mid-body', async () => {
    const sub = path.join(root, 'sub');
    const { child, finished } = spawnWrite('/sub/notes.txt', 100);
    // A killed helper prints no result.
    finished.catch(() => undefined);
    const closed = new Promise((resolve) => child.on('close', resolve));
    child.stdin.write('partial');
    await waitFor(() => tempFiles(sub).length === 1);

    child.kill('SIGTERM');
    await closed;

    expect(tempFiles(sub)).toStrictEqual([]);
    expect(fs.existsSync(path.join(sub, 'notes.txt'))).toBe(false);
  });

  test('refuses a final name that turns into a symlink while the body streams', async () => {
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'victim');
    const sub = path.join(root, 'sub');
    const { child, finished } = spawnWrite('/sub/target', 8, true);
    child.stdin.write('1234');
    await waitFor(() => tempFiles(sub).length === 1);

    fs.symlinkSync(victim, path.join(sub, 'target'));
    child.stdin.end('5678');

    expect(await finished).toStrictEqual({ ok: false, code: 'symlink' });
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim');
    expect(tempFiles(sub)).toStrictEqual([]);
  });

  test('refuses a final name that appears while the body streams, without overwrite', async () => {
    const sub = path.join(root, 'sub');
    const { child, finished } = spawnWrite('/sub/target', 8);
    child.stdin.write('1234');
    await waitFor(() => tempFiles(sub).length === 1);

    fs.writeFileSync(path.join(sub, 'target'), 'someone else');
    child.stdin.end('5678');

    expect(await finished).toStrictEqual({ ok: false, code: 'exists' });
    expect(fs.readFileSync(path.join(sub, 'target'), 'utf8')).toBe('someone else');
    expect(tempFiles(sub)).toStrictEqual([]);
  });

  test.runIf(IS_LINUX)(
    'keeps writing into the directory it pinned when a workload swaps it for a symlink mid-body',
    async () => {
      const sub = path.join(root, 'sub');
      const moved = path.join(root, 'sub-moved');
      const { child, finished } = spawnWrite('/sub/notes.txt', 8);
      child.stdin.write('1234');
      // The walk is done and the body has started: the helper holds the directory.
      await waitFor(() => tempFiles(sub).length === 1);

      // What a workload sharing the volume can do: replace the checked parent
      // with a symlink to somewhere else.
      fs.renameSync(sub, moved);
      fs.symlinkSync(outside, sub);
      child.stdin.end('5678');

      expect(await finished).toStrictEqual({ ok: true, replaced: false });
      // A write that followed the swapped path would land here.
      expect(fs.readdirSync(outside)).toStrictEqual([]);
      expect(fs.readFileSync(path.join(moved, 'notes.txt'), 'utf8')).toBe('12345678');
      expect(tempFiles(moved)).toStrictEqual([]);
    },
  );

  test.runIf(IS_LINUX)(
    'cannot be redirected by swapping a middle component of a deeper path',
    async () => {
      fs.mkdirSync(path.join(root, 'a'));
      fs.mkdirSync(path.join(root, 'a', 'b'));
      const pinned = path.join(root, 'a', 'b');
      const { child, finished } = spawnWrite('/a/b/notes.txt', 8, true);
      child.stdin.write('1234');
      await waitFor(() => tempFiles(pinned).length === 1);

      fs.renameSync(path.join(root, 'a'), path.join(root, 'a-moved'));
      fs.symlinkSync(outside, path.join(root, 'a'));
      child.stdin.end('5678');

      expect(await finished).toStrictEqual({ ok: true, replaced: false });
      expect(fs.readdirSync(outside)).toStrictEqual([]);
      expect(fs.readFileSync(path.join(root, 'a-moved', 'b', 'notes.txt'), 'utf8')).toBe(
        '12345678',
      );
    },
  );
});

describe('the helper script stale temp sweep', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const oldName = `${TEMP_PREFIX}0123456789abcdef`;
  const freshName = `${TEMP_PREFIX}fedcba9876543210`;

  const age = (file: string, ms: number) => {
    const when = new Date(Date.now() - ms);
    fs.utimesSync(file, when, when);
  };

  function runScript(args: string[], preload?: string): Promise<Record<string, unknown>> {
    const nodeArgs = preload ? ['-r', preload] : [];
    const child = spawn(process.execPath, [...nodeArgs, '-e', HELPER_SCRIPT, '--', ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(args[0] === 'write' ? 'hello' : '');
    let stdout = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', () => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`no result on stdout: ${JSON.stringify(stdout)}`));
        }
      });
    });
  }

  const upload = (preload?: string) =>
    runScript(['write', root, '/sub/notes.txt', '1000', 'false', '5'], preload);

  test('removes a temp file older than an hour', async () => {
    const stale = path.join(root, 'sub', oldName);
    fs.writeFileSync(stale, 'left behind');
    age(stale, 2 * HOUR_MS);

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readFileSync(path.join(root, 'sub', 'notes.txt'), 'utf8')).toBe('hello');
  });

  test('keeps a temp file younger than an hour', async () => {
    const fresh = path.join(root, 'sub', freshName);
    fs.writeFileSync(fresh, 'in flight');
    age(fresh, HOUR_MS / 2);

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    expect(fs.readFileSync(fresh, 'utf8')).toBe('in flight');
  });

  test('neither follows nor removes a symlink named like a temp file', async () => {
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'keep me');
    age(victim, 2 * HOUR_MS);
    const link = path.join(root, 'sub', oldName);
    fs.symlinkSync(victim, link);
    const when = new Date(Date.now() - 2 * HOUR_MS);
    fs.lutimesSync(link, when, when);

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
  });

  test('keeps a directory named like a temp file', async () => {
    const directory = path.join(root, 'sub', oldName);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'inner'), 'x');
    age(directory, 2 * HOUR_MS);

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    expect(fs.readFileSync(path.join(directory, 'inner'), 'utf8')).toBe('x');
  });

  test('keeps names that do not match the temp pattern exactly', async () => {
    const names = [
      '.dd-upload-0123456789abcde',
      '.dd-upload-0123456789abcdef0',
      '.dd-upload-0123456789ABCDEF',
      '.dd-upload-0123456789abcdeg',
      'x.dd-upload-0123456789abcdef',
      '.dd-upload-0123456789abcdef.bak',
    ];
    for (const name of names) {
      const file = path.join(root, 'sub', name);
      fs.writeFileSync(file, 'x');
      age(file, 2 * HOUR_MS);
    }

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    for (const name of names) {
      expect(fs.existsSync(path.join(root, 'sub', name))).toBe(true);
    }
  });

  test('sweeps at most 100 temp files per write', async () => {
    const sub = path.join(root, 'sub');
    for (let index = 0; index < 105; index += 1) {
      const file = path.join(sub, `${TEMP_PREFIX}${index.toString(16).padStart(16, '0')}`);
      fs.writeFileSync(file, 'x');
      age(file, 2 * HOUR_MS);
    }

    expect(await upload()).toStrictEqual({ ok: true, replaced: false });

    expect(tempFiles(sub)).toHaveLength(5);
  });

  describe.each([
    ['listing the directory fails', 'readdirSync'],
    ['removing a stale file fails', 'unlinkSync'],
  ])('when %s', (_label, method) => {
    test('the upload still succeeds', async () => {
      const stale = path.join(root, 'sub', oldName);
      fs.writeFileSync(stale, 'left behind');
      age(stale, 2 * HOUR_MS);
      const preload = path.join(base, 'preload.cjs');
      fs.writeFileSync(
        preload,
        [
          "const fs = require('node:fs');",
          `const real = fs.${method};`,
          `fs.${method} = function (target, ...rest) {`,
          `  if ('${method}' === 'readdirSync' || String(target).endsWith('${oldName}')) {`,
          "    throw Object.assign(new Error('injected'), { code: 'EIO' });",
          '  }',
          '  return real.call(this, target, ...rest);',
          '};',
        ].join('\n'),
      );

      expect(await upload(preload)).toStrictEqual({ ok: true, replaced: false });

      expect(fs.readFileSync(path.join(root, 'sub', 'notes.txt'), 'utf8')).toBe('hello');
      expect(fs.existsSync(stale)).toBe(true);
    });
  });

  test('list mode hides temp entries', async () => {
    const sub = path.join(root, 'sub');
    fs.writeFileSync(path.join(sub, oldName), 'x');
    fs.writeFileSync(path.join(sub, 'visible.txt'), 'x');
    fs.writeFileSync(path.join(sub, '.dd-upload-short'), 'x');

    const result = await runScript(['list', root, '/sub', '1000']);

    const names = (result.entries as { name: string }[]).map((entry) => entry.name).sort();
    expect(names).toStrictEqual(['.dd-upload-short', 'visible.txt']);
    expect(result.truncated).toBe(false);
  });
});
