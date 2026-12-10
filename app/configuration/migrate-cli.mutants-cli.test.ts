import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runConfigMigrateCommandIfRequested } from './migrate-cli.js';

// Pins the CLI output, exit codes and file handling that Stryker flagged as untested.
function createIoCollector() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (message: string) => out.push(message),
      err: (message: string) => err.push(message),
    },
    out,
    err,
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-migrate-mutants-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeFile(name: string, content: string) {
  const filePath = path.join(tempDir, name);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function run(args: string[]) {
  const collector = createIoCollector();
  const code = runConfigMigrateCommandIfRequested(['config', 'migrate', ...args], {
    cwd: tempDir,
    io: collector.io,
  });
  return { code, out: collector.out, err: collector.err };
}

const POLICY_WARNING =
  'Check your action and notification labels before deploying. An omitted category keeps its default: action triggers default to AUTO=oninclude, so a container without dd.action.include gets no automatic update, and notification triggers default to AUTO=true, so they still fire for every container.';

describe('help output', () => {
  test('prints the full usage text', () => {
    const { code, out, err } = run(['--help']);

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([
      'Usage: node dist/index.js config migrate [--file <path>] [--dry-run] [--source <name>]',
      '',
      'Migrates legacy config inputs from supported source platforms to drydock format.',
      '',
      'Options:',
      '  --file <path>   Migrate a specific file (can be passed multiple times)',
      '  --dry-run       Show what would change without writing files',
      '  --source <name> Migration source: auto, wud, watchtower, trigger',
      '  --help          Show this help',
      '',
      'With --source watchtower (or auto), Watchtower labels and WATCHTOWER_* variables that have no drydock equal are left as is and listed as notes.',
    ]);
  });

  test('an unknown argument prints the error, then the full usage, and exits 1', () => {
    const { code, out, err } = run(['--nope']);

    expect(code).toBe(1);
    expect(err).toEqual(['Error: Unknown argument: --nope']);
    expect(out[0]).toBe(
      'Usage: node dist/index.js config migrate [--file <path>] [--dry-run] [--source <name>]',
    );
    expect(out).toHaveLength(11);
  });

  test('an unsupported source lists the supported ones', () => {
    const { code, err } = run(['--source', 'bogus']);

    expect(code).toBe(1);
    expect(err[0]).toBe(
      'Error: Unsupported source "bogus". Supported: auto, wud, watchtower, trigger',
    );
  });

  test('a flag-looking value is not taken as the --file or --source value', () => {
    expect(run(['--file', '--dry-run']).err[0]).toBe('Error: --file requires a path value');
    expect(run(['--source', '--dry-run']).err[0]).toBe('Error: --source requires a value');
  });
});

describe('migrating files', () => {
  test('writes the migrated content and reports each file and the totals', () => {
    const envPath = writeFile('.env', 'WUD_SERVER_PORT=3000\nWUD_WATCHER_LOCAL_HOST=socket\n');

    const { code, out, err } = run(['--file', '.env']);

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(fs.readFileSync(envPath, 'utf-8')).toBe(
      'DD_SERVER_PORT=3000\nDD_WATCHER_LOCAL_HOST=socket\n',
    );
    expect(out).toEqual([
      `UPDATED ${envPath} (env=2, labels=0)`,
      '',
      'Summary: scanned=1, updated=1, missing=0, env_rewrites=2, label_rewrites=0',
    ]);
  });

  test('a dry run reports what would change and leaves the file alone', () => {
    const original = 'WUD_SERVER_PORT=3000\n';
    const envPath = writeFile('.env', original);

    const { code, out } = run(['--file', '.env', '--dry-run']);

    expect(code).toBe(0);
    expect(fs.readFileSync(envPath, 'utf-8')).toBe(original);
    expect(out).toEqual([
      `DRY-RUN ${envPath} (env=1, labels=0)`,
      '',
      'Summary: scanned=1, updated=1, missing=0, env_rewrites=1, label_rewrites=0',
      'Dry-run mode: no files were modified.',
    ]);
  });

  test('a file with nothing to migrate is reported as unchanged', () => {
    const envPath = writeFile('.env', 'DD_SERVER_PORT=3000\n');

    const { code, out } = run(['--file', '.env']);

    expect(code).toBe(0);
    expect(out).toEqual([
      `UNCHANGED ${envPath}`,
      '',
      'Summary: scanned=1, updated=0, missing=0, env_rewrites=0, label_rewrites=0',
    ]);
  });

  test('missing files are counted and a run with no files says what it checked', () => {
    const none = run(['--file', 'missing.env', '--file', 'other.env']);

    expect(none.code).toBe(0);
    expect(none.out).toEqual([
      'No config files found to migrate.',
      'Checked files: missing.env, other.env',
    ]);

    const defaults = run([]);

    expect(defaults.out).toEqual([
      'No config files found to migrate.',
      'Checked defaults: .env, .env.local, .env.example, docker-compose.yml, docker-compose.yaml, compose.yml, compose.yaml (use --file to target specific files)',
    ]);

    writeFile('.env', 'WUD_A=1\n');
    const mixed = run(['--file', '.env', '--file', 'missing.env']);

    expect(mixed.out.at(-1)).toBe(
      'Summary: scanned=1, updated=1, missing=1, env_rewrites=1, label_rewrites=0',
    );
  });

  test('totals add up across files', () => {
    writeFile('a.env', 'WUD_A=1\nWUD_B=2\n');
    writeFile('b.yml', 'labels:\n  - wud.watch=true\n  - wud.group=g\n');
    writeFile('c.env', 'DD_C=3\n');

    const { out } = run(['--file', 'a.env', '--file', 'b.yml', '--file', 'c.env']);

    expect(out.at(-1)).toBe(
      'Summary: scanned=3, updated=2, missing=0, env_rewrites=2, label_rewrites=2',
    );
  });

  test('the same file passed twice is migrated once', () => {
    writeFile('.env', 'WUD_A=1\n');

    const { out } = run(['--file', '.env', '--file', './.env']);

    expect(out.at(-1)).toBe(
      'Summary: scanned=1, updated=1, missing=0, env_rewrites=1, label_rewrites=0',
    );
  });

  test('a path outside the working directory is rejected', () => {
    const { code, err } = run(['--file', '../outside.env']);

    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^Error: .*--file path/);
  });

  test('a symlink is refused and not counted as scanned', () => {
    const target = writeFile('real.env', 'WUD_A=1\n');
    fs.symlinkSync(target, path.join(tempDir, 'link.env'));

    const { code, out, err } = run(['--file', 'link.env']);

    expect(code).toBe(0);
    expect(err).toEqual([`Refusing to process symlink: ${path.join(tempDir, 'link.env')}`]);
    expect(out).toEqual(['No config files found to migrate.', 'Checked files: link.env']);
    expect(fs.readFileSync(target, 'utf-8')).toBe('WUD_A=1\n');
  });

  test('a migration error stops the run with the file named and exit code 1', () => {
    const envPath = writeFile('.env', 'WUD_SERVER_PORT=1\nDD_X=1\nDD_X=2\n');

    const { code, out, err } = run(['--file', '.env']);

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([
      `Error: Failed to migrate "${envPath}": Migration would duplicate DD_X. Reconcile these keys before migrating.`,
    ]);
    expect(fs.readFileSync(envPath, 'utf-8')).toBe('WUD_SERVER_PORT=1\nDD_X=1\nDD_X=2\n');
  });
});

describe('trigger label warnings', () => {
  test('a policy review warning names the file and is printed once per file', () => {
    const filePath = writeFile('compose.yaml', 'labels:\n  - wud.trigger.include=docker.a\n');

    const { code, err } = run(['--file', 'compose.yaml']);

    expect(code).toBe(0);
    expect(err).toEqual([`Warning for ${filePath}: ${POLICY_WARNING}`]);
  });

  test('no warning is printed when the migration needs no review', () => {
    writeFile('compose.yaml', 'labels:\n  - wud.trigger.exclude=docker.a\n  - wud.watch=true\n');

    const { code, err } = run(['--file', 'compose.yaml']);

    expect(code).toBe(0);
    expect(err).toEqual([]);
  });

  test('an unreadable label blocks the write and leaves the file untouched', () => {
    const original = 'labels:\n  wud.trigger.include: docker.a,$X\n';
    const filePath = writeFile('compose.yaml', original);

    const { code, err } = run(['--file', 'compose.yaml']);

    expect(code).toBe(1);
    expect(err).toEqual([
      `Error: Failed to migrate "${filePath}": Classify unreadable trigger labels manually as dd.action.* or dd.notification.* before writing.`,
    ]);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(original);
  });

  test('a dry run previews an unreadable label with a warning and still succeeds', () => {
    const filePath = writeFile('compose.yaml', 'labels:\n  wud.trigger.include: docker.a,$X\n');

    const { code, out, err } = run(['--file', 'compose.yaml', '--dry-run']);

    expect(code).toBe(0);
    expect(err).toEqual([
      `Warning for ${filePath}: Check your action and notification labels. The preview lists unreadable legacy values as dd.action.* for manual review. A write would leave this file untouched.`,
    ]);
    expect(out[0]).toBe(`DRY-RUN ${filePath} (env=0, labels=1)`);
  });
});

describe('Watchtower report', () => {
  const NOTE_ONLY = 'labels:\n  - com.centurylinklabs.watchtower.monitor-only=true\n';
  const CONVERTED_ONLY = 'labels:\n  - com.centurylinklabs.watchtower.enable=true\n';

  test('a converted label is counted without a note hint', () => {
    writeFile('a.yml', CONVERTED_ONLY);

    const { out } = run(['--file', 'a.yml', '--source', 'watchtower']);

    expect(out.at(-1)).toBe('Watchtower report: converted=1, manual=0');
    expect(out.some((line) => line.includes('NOTE'))).toBe(false);
  });

  test('a label with no equal is listed as a note and counted as manual', () => {
    const filePath = writeFile('a.yml', NOTE_ONLY);

    const { out } = run(['--file', 'a.yml', '--source', 'watchtower']);

    expect(out.filter((line) => line.startsWith(`  NOTE ${filePath}: `))).toHaveLength(1);
    expect(out.at(-1)).toBe('Watchtower report: converted=0, manual=1 (see NOTE lines above)');
  });

  test('notes and conversions add up across files', () => {
    writeFile('a.yml', `${NOTE_ONLY}${CONVERTED_ONLY.replace('labels:\n', '')}`);
    writeFile('b.yml', 'WATCHTOWER_POLL_INTERVAL=30\n');
    writeFile('c.yml', CONVERTED_ONLY);

    const { out } = run([
      '--file',
      'a.yml',
      '--file',
      'b.yml',
      '--file',
      'c.yml',
      '--source',
      'auto',
    ]);

    expect(out.at(-1)).toBe('Watchtower report: converted=2, manual=2 (see NOTE lines above)');
  });

  test('no report line is printed when nothing was converted or noted', () => {
    writeFile('a.env', 'WUD_A=1\n');

    const { out } = run(['--file', 'a.env']);

    expect(out.some((line) => line.startsWith('Watchtower report'))).toBe(false);
  });

  test('AUTO notes are printed under the file line', () => {
    const filePath = writeFile('a.env', 'WUD_TRIGGER_DOCKER_A_X=1\n');

    const { out } = run(['--file', 'a.env', '--source', 'wud']);

    expect(out[0]).toBe(`UPDATED ${filePath} (env=1, labels=0)`);
    expect(
      out[1].startsWith(`  NOTE ${filePath}: Added AUTO=true to action trigger docker.a.`),
    ).toBe(true);
    expect(out).toHaveLength(4);
    expect(out.some((line) => line.startsWith('Watchtower report'))).toBe(false);
  });
});

describe('file handling', () => {
  test('a write failure message carries the plain error text', () => {
    const envPath = writeFile('.env', 'WUD_SERVER_HOST=localhost\n');
    vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
      throw new Error('no space left on device');
    });

    const { code, err } = run(['--file', '.env']);

    expect(code).toBe(1);
    expect(err).toEqual([`Error: Failed to write "${envPath}": no space left on device`]);
  });

  test('an open failure that throws nothing at all is still reported', () => {
    const envPath = writeFile('.env', 'WUD_SERVER_HOST=localhost\n');
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw undefined;
    });

    const { code, err } = run(['--file', '.env']);

    expect(code).toBe(1);
    expect(err).toEqual([`Error: Failed to inspect "${envPath}": undefined`]);
  });

  test('a partial write continues from the byte where it stopped', () => {
    const envPath = writeFile('.env', 'WUD_SERVER_HOST=localhost\n');
    const expected = 'DD_SERVER_HOST=localhost\n';
    const realWriteSync = fs.writeSync.bind(fs);
    const calls: Array<[number, number, number, number | null | undefined]> = [];
    vi.spyOn(fs, 'writeSync').mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null | undefined,
    ) => {
      calls.push([buffer.length, offset, length, position]);
      const chunk = calls.length === 1 ? 3 : length;
      return realWriteSync(fd, buffer, offset, chunk, position);
    }) as typeof fs.writeSync);

    const { code } = run(['--file', '.env']);

    expect(code).toBe(0);
    expect(fs.readFileSync(envPath, 'utf-8')).toBe(expected);
    expect(calls).toEqual([
      [expected.length, 0, expected.length, 0],
      [expected.length, 3, expected.length - 3, 3],
    ]);
  });

  test('the file is closed after a successful run and after a failure', () => {
    writeFile('ok.env', 'WUD_A=1\n');
    writeFile('bad.env', 'WUD_A=1\nDD_X=1\nDD_X=2\n');
    const closeSpy = vi.spyOn(fs, 'closeSync');

    run(['--file', 'ok.env']);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    run(['--file', 'bad.env']);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });
});
