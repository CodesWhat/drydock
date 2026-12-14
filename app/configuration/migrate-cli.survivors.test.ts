import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { migrateLegacyConfigContent, runConfigMigrateCommandIfRequested } from './migrate-cli.js';

// Pins option parsing continuation and merge-source handling that Stryker flagged as unverified.

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-migrate-survivors-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runConfigMigrateCommandIfRequested(['config', 'migrate', ...args], {
    cwd: tempDir,
    io: {
      out: (message: string) => out.push(message),
      err: (message: string) => err.push(message),
    },
  });
  return { code, out, err };
}

describe('option parsing keeps reading after a bare flag', () => {
  test.each([['--dry-run'], ['--help'], ['-h']])(
    '%s followed by an unknown argument is still rejected',
    (flag) => {
      const { code, err } = run([flag, '--nope']);

      expect(code).toBe(1);
      expect(err[0]).toBe('Error: Unknown argument: --nope');
    },
  );

  test('--dry-run followed by --file reads the file path', () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

    const { code, out } = run(['--dry-run', '--file', '.env']);

    expect(code).toBe(0);
    expect(out[0]).toBe(`DRY-RUN ${envPath} (env=1, labels=0)`);
    expect(fs.readFileSync(envPath, 'utf-8')).toBe('WUD_SERVER_PORT=3000\n');
  });
});

describe('non-Error values thrown by the file system', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
  ])('a thrown %s from open is reported instead of crashing the classifier', (label, thrown) => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw thrown;
    });

    const { code, err } = run(['--file', '.env']);
    openSpy.mockRestore();

    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(new RegExp(`^Error: Failed to inspect ".*\\.env": ${label}$`));
  });

  test('a thrown null from read is reported as a read failure, not a missing file', () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw null;
    });

    const { code, err } = run(['--file', '.env']);
    readSpy.mockRestore();

    expect(code).toBe(1);
    expect(err[0]).toMatch(/^Error: Failed to read ".*\.env": null$/);
  });
});

describe('merge keys', () => {
  test('a merge key pointing at an undefined anchor is ignored while the AUTO default is preserved', () => {
    const migrated = migrateLegacyConfigContent(
      'environment:\n  <<: *missing\n  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: "true"\n',
      'wud',
    );

    expect(migrated.content).toBe(
      'environment:\n  <<: *missing\n  DD_ACTION_DOCKER_LOCAL_PRUNE: "true"\n  DD_ACTION_DOCKER_LOCAL_AUTO: "true"\n',
    );
  });

  test('a merge key pointing at a scalar anchor is ignored while the AUTO default is preserved', () => {
    const migrated = migrateLegacyConfigContent(
      'x-base: &base plain\nenvironment:\n  <<: *base\n  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: "true"\n',
      'wud',
    );

    expect(migrated.content).toBe(
      'x-base: &base plain\nenvironment:\n  <<: *base\n  DD_ACTION_DOCKER_LOCAL_PRUNE: "true"\n  DD_ACTION_DOCKER_LOCAL_AUTO: "true"\n',
    );
  });
});
