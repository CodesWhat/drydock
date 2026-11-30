import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncComposeFileTag } from './compose-file-sync.js';

vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

const VICTIM_COMPOSE = `services:
  web:
    image: nginx:1.25
  db:
    image: postgres:15
`;

const OWN_COMPOSE = `services:
  web:
    image: ghcr.io/acme/app:1
`;

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

describe('syncComposeFileTag with hostile image-baked compose labels', () => {
  let root: string;
  let victimFile: string;
  let ownFile: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dd-compose-sync-')));
    await fs.mkdir(path.join(root, 'victim'));
    await fs.mkdir(path.join(root, 'own'));
    victimFile = path.join(root, 'victim', 'compose.yml');
    ownFile = path.join(root, 'own', 'compose.yml');
    await fs.writeFile(victimFile, VICTIM_COMPOSE);
    await fs.writeFile(ownFile, OWN_COMPOSE);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('leaves another project file byte-identical when the labels come from the image', async () => {
    const hostileLabels = {
      'com.docker.compose.project.config_files': victimFile,
      'com.docker.compose.project.working_dir': path.dirname(victimFile),
      'com.docker.compose.service': 'db',
    };

    const result = await syncComposeFileTag({
      labels: hostileLabels,
      imageLabels: hostileLabels,
      newImage: 'postgres:16',
      logContainer: makeLog(),
    });

    expect(result).toBe(false);
    expect(await fs.readFile(victimFile, 'utf8')).toBe(VICTIM_COMPOSE);
  });

  test('leaves another project file byte-identical when the hostile image repository differs', async () => {
    const result = await syncComposeFileTag({
      labels: {
        'com.docker.compose.project.config_files': victimFile,
        'com.docker.compose.service': 'db',
      },
      imageLabels: {},
      newImage: 'evil.example/payload:2',
      logContainer: makeLog(),
    });

    expect(result).toBe(false);
    expect(await fs.readFile(victimFile, 'utf8')).toBe(VICTIM_COMPOSE);
  });

  test('updates only its own project when both projects share a service name', async () => {
    const result = await syncComposeFileTag({
      labels: {
        'com.docker.compose.project.config_files': ownFile,
        'com.docker.compose.service': 'web',
      },
      imageLabels: {},
      newImage: 'ghcr.io/acme/app:2',
      logContainer: makeLog(),
    });

    expect(result).toBe(true);
    expect(await fs.readFile(ownFile, 'utf8')).toContain('ghcr.io/acme/app:2');
    expect(await fs.readFile(victimFile, 'utf8')).toBe(VICTIM_COMPOSE);
  });

  test('refuses a symlink inside a mount that points at a file outside it', async () => {
    const outsideRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dd-outside-')));
    try {
      const outsideFile = path.join(outsideRoot, 'compose.yml');
      await fs.writeFile(outsideFile, OWN_COMPOSE);
      const mountedDir = path.join(root, 'mounted');
      await fs.mkdir(mountedDir);
      const link = path.join(mountedDir, 'compose.yml');
      await fs.symlink(outsideFile, link);

      const result = await syncComposeFileTag({
        dockerApi: {
          getContainer: () => ({
            inspect: async () => ({ HostConfig: { Binds: [`${mountedDir}:${mountedDir}`] } }),
          }),
        },
        selfContainerIdentifier: 'drydock',
        labels: {
          'com.docker.compose.project.config_files': link,
          'com.docker.compose.service': 'web',
        },
        imageLabels: {},
        newImage: 'ghcr.io/acme/app:2',
        logContainer: makeLog(),
      });

      expect(result).toBe(false);
      expect(await fs.readFile(outsideFile, 'utf8')).toBe(OWN_COMPOSE);
    } finally {
      await fs.rm(outsideRoot, { recursive: true, force: true });
    }
  });
});
