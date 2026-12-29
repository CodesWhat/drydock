import fs from 'node:fs';
import path from 'node:path';

const mocks = vi.hoisted(() => ({ getState: vi.fn() }));

vi.mock('../../log/index.js', () => {
  const logger: Record<string, unknown> = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };
  logger.child = () => logger;
  return { default: logger };
});
vi.mock('../../event/index.js');
vi.mock('../../registry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../registry/index.js')>()),
  getState: mocks.getState,
}));

import * as storeContainer from '../../store/container.js';
import { createMigratedMemoryDatabase } from '../../test/sqlite-db.js';
import File from '../../watchers/providers/file/File.js';
import { getWatcherImagesSnapshot, writeWatcherImages } from './editor-images.js';

const SCRATCH = path.resolve(__dirname, '../../../.stryker-tmp');

let directory: string;
let listPath: string;
let db: ReturnType<typeof createMigratedMemoryDatabase>;
let watcher: File;

beforeEach(async () => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  directory = fs.mkdtempSync(path.join(SCRATCH, 'images-reload-'));
  listPath = path.join(directory, 'images.yml');
  fs.writeFileSync(listPath, '- nginx:1.25.0\n- image: redis:7\n  name: cache\n');
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);

  watcher = new File();
  watcher.name = 'staging';
  watcher.type = 'file';
  watcher.configuration = watcher.validateConfiguration({ path: listPath } as never);
  mocks.getState.mockReturnValue({
    registry: {},
    trigger: {},
    watcher: { 'file.staging': watcher },
  });
  await watcher.reload();
});

afterEach(async () => {
  await watcher.deregister();
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function containerNames() {
  return (await watcher.getContainers()).map((container) => container.name);
}

describe('the real file watcher after an edit', () => {
  test('scans the new list without waiting for the file watch or the cron', async () => {
    expect(await containerNames()).toEqual(['nginx', 'cache']);
    const snapshot = await getWatcherImagesSnapshot('staging');

    const outcome = await writeWatcherImages('staging', {
      revision: snapshot?.revision,
      changes: [
        { operation: 'add', entry: { image: 'ghcr.io/acme/app:1.4.0', name: 'acme' } },
        { operation: 'set', name: 'nginx', entry: 'nginx:1.26.0' },
        { operation: 'remove', name: 'cache' },
      ],
    });

    expect(outcome).toMatchObject({ status: 200, saved: true, applied: true });
    expect(await containerNames()).toEqual(['nginx', 'acme']);
    expect((await watcher.getContainers()).map((container) => container.image.tag.value)).toEqual([
      '1.26.0',
      '1.4.0',
    ]);
    expect(watcher.getMetadata()).toMatchObject({ imageCount: 2, lastLoadError: undefined });
  });

  test('keeps the new list in force and reports it applied after consecutive edits', async () => {
    const first = await writeWatcherImages('staging', {
      revision: (await getWatcherImagesSnapshot('staging'))?.revision,
      changes: [{ operation: 'remove', name: 'nginx' }],
    });
    const second = await writeWatcherImages('staging', {
      revision: first?.revision,
      changes: [{ operation: 'add', entry: 'quay.io/org/tool:2' }],
    });

    expect(second).toMatchObject({ status: 200, applied: true });
    expect(await containerNames()).toEqual(['cache', 'org-tool']);
  });
});
