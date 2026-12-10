import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { syncComposeFileTag } from './compose-file-sync.js';

const CONFIG_FILES = 'com.docker.compose.project.config_files';
const WORKING_DIR = 'com.docker.compose.project.working_dir';
const SERVICE = 'com.docker.compose.service';

const COMPOSE_TEXT = `services:
  app:
    image: nginx:1.0
  db:
    image: postgres:15
`;

let rootDir: string;
let caseCounter = 0;

beforeAll(() => {
  rootDir = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'dd-compose-sync-')));
});

afterAll(() => {
  fsSync.rmSync(rootDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeCaseDir(): string {
  caseCounter += 1;
  const dir = path.join(rootDir, `case-${caseCounter}`);
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeCompose(filePath: string, text = COMPOSE_TEXT): string {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  fsSync.writeFileSync(filePath, text);
  return filePath;
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

function makeDockerApi(binds: string[]) {
  const inspect = vi.fn().mockResolvedValue({ HostConfig: { Binds: binds } });
  const getContainer = vi.fn().mockReturnValue({ inspect });
  return { getContainer };
}

function readFile(filePath: string): string {
  return fsSync.readFileSync(filePath, 'utf8');
}

describe('compose-file-sync mutants: compose label gate', () => {
  test('a config_files label without a service label is skipped silently', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('a service label without a config_files label is skipped silently', async () => {
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('no compose labels at all is skipped silently', async () => {
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { other: 'x' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('unverifiable image labels warn with the exact message', async () => {
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: '/x/docker-compose.yml', [SERVICE]: 'app' },
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Skipping compose file sync because the image labels could not be verified',
    );
  });
});

describe('compose-file-sync mutants: image-owned labels', () => {
  test('an image-owned config_files label alone blocks the sync', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: { [CONFIG_FILES]: file },
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Skipping compose file sync because the compose labels come from the image',
    );
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('an image-owned service label alone blocks the sync', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: { [SERVICE]: 'app' },
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Skipping compose file sync because the compose labels come from the image',
    );
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('an image label with a different value than the container label is not an image-owned label', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: { [CONFIG_FILES]: '/somewhere/else.yml', [SERVICE]: 'other' },
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('an image-owned working_dir label is ignored when resolving a relative path', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const relativeFile = path.relative(process.cwd(), file);
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: {
        [CONFIG_FILES]: relativeFile,
        [WORKING_DIR]: '/image/baked/dir',
        [SERVICE]: 'app',
      },
      imageLabels: { [WORKING_DIR]: '/image/baked/dir' },
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });
});

describe('compose-file-sync mutants: path resolution', () => {
  test('a relative path without a working_dir label resolves against the process cwd', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: path.relative(process.cwd(), file), [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('a relative path with a working_dir label resolves against that directory', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'stack', 'docker-compose.yml'));
    const result = await syncComposeFileTag({
      labels: {
        [CONFIG_FILES]: 'docker-compose.yml',
        [WORKING_DIR]: path.join(dir, 'stack'),
        [SERVICE]: 'app',
      },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('only the first of several config files is used', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: ` ${file} ,${path.join(dir, 'override.yml')}`, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('an empty first config file entry is skipped without touching anything', async () => {
    const log = makeLog();
    const dockerApi = makeDockerApi([]);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: ' ,/x/docker-compose.yml', [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi,
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('a relative path never asks the docker API for bind mounts', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const dockerApi = makeDockerApi([`/host:${dir}`]);
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: path.relative(process.cwd(), file), [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi,
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('an absolute path without a docker API does not log a bind mount inspection failure', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('a failing bind mount inspection logs the cause and keeps the original path', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const dockerApi = {
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('socket closed')),
      }),
    };
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi,
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(log.debug).toHaveBeenCalledWith(
      'Unable to inspect bind mounts for compose file sync path remapping (socket closed)',
    );
  });
});

describe('compose-file-sync mutants: allowed roots containment', () => {
  test('a host path is remapped through the bind mount and synced', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'a', 'app', 'docker-compose.yml'));
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: '/host/a/app/docker-compose.yml', [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'a')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('a file inside only one of several roots is accepted', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'a', 'app', 'docker-compose.yml'));
    fsSync.mkdirSync(path.join(dir, 'b'), { recursive: true });
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: '/host/a/app/docker-compose.yml', [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([
        `/host/a:${path.join(dir, 'a')}`,
        `/host/b:${path.join(dir, 'b')}`,
      ]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('a root that no longer exists does not break containment for the others', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'a', 'app', 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: '/host/a/app/docker-compose.yml', [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([
        `/host/a:${path.join(dir, 'a')}`,
        `/host/missing-root-with-a-longer-name:${path.join(dir, 'missing')}`,
      ]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(log.warn).not.toHaveBeenCalled();
    expect(readFile(file)).toContain('image: nginx:2.0');
  });

  test('a path outside every root is rejected lexically with the exact warning', async () => {
    const dir = makeCaseDir();
    const outside = path.join(dir, 'outside', 'docker-compose.yml');
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: outside, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'a')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Skipping compose file sync for ${outside} because it is outside Drydock's mounted paths`,
    );
  });

  test('the parent of a root is outside it', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'sub')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Skipping compose file sync for ${file} because it is outside Drydock's mounted paths`,
    );
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('the directory directly above a root is outside it', async () => {
    const dir = makeCaseDir();
    fsSync.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: dir, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'sub')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Skipping compose file sync for ${dir} because it is outside Drydock's mounted paths`,
    );
  });

  test('a sibling directory sharing the root name prefix is outside it', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'stacks-extra', 'docker-compose.yml'));
    fsSync.mkdirSync(path.join(dir, 'stacks'), { recursive: true });
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'stacks')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('a symlink inside a root that points outside it is rejected', async () => {
    const dir = makeCaseDir();
    const target = writeCompose(path.join(dir, 'outside', 'docker-compose.yml'));
    fsSync.mkdirSync(path.join(dir, 'root'), { recursive: true });
    const link = path.join(dir, 'root', 'docker-compose.yml');
    fsSync.symlinkSync(target, link);
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: link, [SERVICE]: 'app' },
      imageLabels: {},
      dockerApi: makeDockerApi([`/host/a:${path.join(dir, 'root')}`]),
      selfContainerIdentifier: 'drydock',
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(readFile(target)).toBe(COMPOSE_TEXT);
  });
});

describe('compose-file-sync mutants: repository matching', () => {
  test('a service pointing at another repository is left alone with the exact warning', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'redis:7',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Skipping compose file sync for service 'app' in ${file} because its image does not match redis:7`,
    );
    expect(readFile(file)).toBe(COMPOSE_TEXT);
  });

  test('a service that is not in the compose file is skipped with the same warning', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'ghost' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Skipping compose file sync for service 'ghost' in ${file} because its image does not match nginx:2.0`,
    );
  });

  test('an interpolated image reference is never treated as a match', async () => {
    const dir = makeCaseDir();
    const text = 'services:\n  app:\n    image: ${APP_IMAGE}\n';
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: '${APP_IMAGE}:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(readFile(file)).toBe(text);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  test('digest pinned and mixed case references still match by repository', async () => {
    const dir = makeCaseDir();
    const digest = `sha256:${'a'.repeat(64)}`;
    const text = `services:\n  app:\n    image: NGINX:1.0@${digest}\n`;
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('nginx:2.0');
  });

  test('a registry port is not mistaken for a tag separator', async () => {
    const dir = makeCaseDir();
    const text = 'services:\n  app:\n    image: registry.local:5000/team/app\n';
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'registry.local:5000/team/app:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('registry.local:5000/team/app:2.0');
  });

  test.each([
    ['docker.io/team/app:1.0', 'team/app:2.0'],
    ['index.docker.io/team/app:1.0', 'team/app:2.0'],
    ['registry-1.docker.io/team/app:1.0', 'team/app:2.0'],
    ['library/nginx:1.0', 'docker.io/nginx:2.0'],
    ['docker.io/library/nginx:1.0', 'nginx:2.0'],
    ['team/app:1.0', 'index.docker.io/team/app:2.0'],
    ['team/app:1.0', 'registry-1.docker.io/team/app:2.0'],
  ])('docker hub aliases %s and %s name the same repository', async (current, next) => {
    const dir = makeCaseDir();
    const text = `services:\n  app:\n    image: ${current}\n`;
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: next,
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain(next);
  });

  test('whitespace around a quoted image reference is ignored when comparing repositories', async () => {
    const dir = makeCaseDir();
    const text = 'services:\n  app:\n    image: " nginx:1.0 "\n';
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(true);
    expect(readFile(file)).toContain('nginx:2.0');
  });

  test('a non docker hub registry host is not stripped', async () => {
    const dir = makeCaseDir();
    const text = 'services:\n  app:\n    image: ghcr.io/team/app:1.0\n';
    const file = writeCompose(path.join(dir, 'docker-compose.yml'), text);
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'team/app:2.0',
      logContainer: makeLog(),
    });
    expect(result).toBe(false);
    expect(readFile(file)).toBe(text);
  });
});

describe('compose-file-sync mutants: writing', () => {
  test('a no-op update logs at debug and reports false', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:1.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.debug).toHaveBeenCalledWith(`Compose file ${file} already has image nginx:1.0`);
    expect(log.info).not.toHaveBeenCalled();
  });

  test('a successful write logs the info line and leaves no temp file behind', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    const writeSpy = vi.spyOn(fs, 'writeFile');
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      `Updated compose file ${file} service 'app' to nginx:2.0`,
    );
    const tmpPath = String(writeSpy.mock.calls[0][0]);
    expect(path.dirname(tmpPath)).toBe(dir);
    expect(path.basename(tmpPath)).toMatch(/^\.docker-compose\.yml\.tmp-\d+-\d+-[0-9a-f]+$/);
    expect(path.basename(tmpPath).split('-').at(-1)).not.toBe('');
    expect(fsSync.existsSync(tmpPath)).toBe(false);
  });

  test('temp file names differ between writes', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const writeSpy = vi.spyOn(fs, 'writeFile');
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: makeLog(),
    });
    await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:3.0',
      logContainer: makeLog(),
    });
    const names = writeSpy.mock.calls.map((call) => String(call[0]));
    expect(new Set(names).size).toBe(2);
  });

  test('a failed rename falls back to overwriting in place and removes the temp file', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('EBUSY'));
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(true);
    expect(log.debug).toHaveBeenCalledWith(
      `Atomic rename failed for ${file}; falling back to direct overwrite`,
    );
    expect(readFile(file)).toContain('image: nginx:2.0');
    expect(fsSync.readdirSync(dir)).toStrictEqual(['docker-compose.yml']);
  });

  test('a failed rename and a failed overwrite removes the temp file and warns', async () => {
    const dir = makeCaseDir();
    const file = writeCompose(path.join(dir, 'docker-compose.yml'));
    const log = makeLog();
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('EBUSY'));
    const realWrite = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      if (String(target) === file) {
        throw new Error('disk full');
      }
      return realWrite(target, data, options);
    });
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `Unable to sync compose file ${file} for service 'app' (disk full)`,
    );
    expect(fsSync.readdirSync(dir)).toStrictEqual(['docker-compose.yml']);
  });

  test('an unreadable compose file warns with the cause', async () => {
    const dir = makeCaseDir();
    const file = path.join(dir, 'missing.yml');
    const log = makeLog();
    const result = await syncComposeFileTag({
      labels: { [CONFIG_FILES]: file, [SERVICE]: 'app' },
      imageLabels: {},
      newImage: 'nginx:2.0',
      logContainer: log,
    });
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn.mock.calls[0][0]).toMatch(
      /^Unable to sync compose file .*missing\.yml for service 'app' \(ENOENT/,
    );
  });
});
