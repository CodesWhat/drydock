import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const entrypoint = path.resolve(__dirname, '../../Docker.entrypoint.sh');
const isRoot = process.getuid?.() === 0;

function run(storePath: string) {
  return spawnSync('bash', [entrypoint, 'true'], {
    env: { PATH: process.env.PATH, DD_STORE_PATH: storePath },
    encoding: 'utf8',
  });
}

describe('Docker.entrypoint.sh store folder check', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-entrypoint-'));
  });

  afterEach(() => {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test.skipIf(isRoot)(
    'stops with the path, the user and the chown fix when the folder is read-only',
    () => {
      fs.chmodSync(dir, 0o555);
      const result = run(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`can't write to the store folder ${dir}`);
      expect(result.stderr).toContain(`uid ${process.getuid?.()}`);
      expect(result.stderr).toContain('chown -R');
    },
  );

  test.skipIf(isRoot)('starts normally when the folder is writable', () => {
    expect(run(dir).status).toBe(0);
  });

  test.skipIf(isRoot)('starts normally when the folder does not exist yet', () => {
    expect(run(path.join(dir, 'missing')).status).toBe(0);
  });
});
