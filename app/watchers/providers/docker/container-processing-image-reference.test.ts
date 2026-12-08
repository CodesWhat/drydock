import * as storeContainer from '../../../store/container.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { mapContainerToContainerReport, watchContainer } from './container-processing.js';

vi.mock('../../../event');
vi.mock('../../../maturity/gate-watch.js', () => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));
vi.mock('./release-notes-enrichment.js', () => ({
  enrichContainerWithReleaseNotes: vi.fn().mockResolvedValue(undefined),
}));

let db: ReturnType<typeof createMigratedMemoryDatabase>;

beforeEach(() => {
  vi.resetAllMocks();
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
});

afterEach(() => {
  db.close();
});

function localFixture(overrides: Record<string, unknown> = {}) {
  return { ...createContainerFixture(), watcher: 'local', name: 'myapp', ...overrides } as any;
}

function createDependencies(findNewVersion: any) {
  const debug = vi.fn();
  const dependencies = {
    ensureLogger: vi.fn(),
    log: { child: vi.fn(() => ({ error: vi.fn(), warn: vi.fn(), debug })) },
    findNewVersion,
    getStoredContainer: storeContainer.getContainer,
    mapContainerToContainerReport: vi.fn(),
    debug,
  } as any;
  dependencies.mapContainerToContainerReport = (c: any, started: number) =>
    mapContainerToContainerReport(c, dependencies, started);
  return dependencies;
}

function withImage(container: any, patch: Record<string, unknown>) {
  const next = structuredClone(container);
  Object.assign(next.image.tag, patch);
  return next;
}

describe('watchContainer with an image reference accepted during the watch', () => {
  test('an older scan does not overwrite a newly accepted image reference', async () => {
    const original = localFixture({ id: 'c1' });
    storeContainer.insertContainer(original);
    const newer = withImage(storeContainer.getContainer('c1'), { value: '9.9.9' });
    const dependencies = createDependencies(
      vi.fn(async () => {
        storeContainer.updateContainer(newer);
        return undefined;
      }),
    );

    const report = await watchContainer(storeContainer.getContainer('c1') as any, dependencies);

    expect(report.changed).toBe(false);
    expect(report.superseded).toBe(true);
    expect(storeContainer.getContainer('c1')?.image.tag.value).toBe('9.9.9');
    expect(dependencies.debug).toHaveBeenCalledWith(
      expect.stringContaining('image reference changed'),
    );
  });

  test.each([
    ['registry url', (c: any) => ((c.image.registry.url = 'quay.io'), c)],
    ['name', (c: any) => ((c.image.name = 'library/other'), c)],
    ['digest value', (c: any) => ((c.image.digest.value = `sha256:${'9'.repeat(64)}`), c)],
  ])('a changed %s also skips the stale scan', async (_label, mutate) => {
    storeContainer.insertContainer(localFixture({ id: 'c1' }));
    const newer = mutate(structuredClone(storeContainer.getContainer('c1')));
    const dependencies = createDependencies(
      vi.fn(async () => {
        storeContainer.updateContainer(newer);
        return undefined;
      }),
    );

    const report = await watchContainer(storeContainer.getContainer('c1') as any, dependencies);

    expect(report.changed).toBe(false);
  });

  test('a scan that already carries the newly accepted reference persists', async () => {
    storeContainer.insertContainer(localFixture({ id: 'c1' }));
    const newer = withImage(storeContainer.getContainer('c1'), { value: '9.9.9' });
    const dependencies = createDependencies(
      vi.fn(async () => {
        storeContainer.updateContainer(newer);
        return undefined;
      }),
    );
    const carrying = withImage(storeContainer.getContainer('c1'), { value: '9.9.9' });

    const report = await watchContainer(carrying, dependencies);

    expect(report.container.image.tag.value).toBe('9.9.9');
    expect(report.superseded).toBeUndefined();
    expect(dependencies.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('image reference changed'),
    );
  });

  test('an unchanged stored reference persists as before', async () => {
    storeContainer.insertContainer(localFixture({ id: 'c1' }));
    const dependencies = createDependencies(vi.fn().mockResolvedValue(undefined));

    await watchContainer(storeContainer.getContainer('c1') as any, dependencies);

    expect(dependencies.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('image reference changed'),
    );
  });

  test('a container not in the store yet is watched normally', async () => {
    const dependencies = createDependencies(vi.fn().mockResolvedValue(undefined));

    await watchContainer(localFixture({ id: 'fresh' }), dependencies);

    expect(storeContainer.getContainer('fresh')).toBeDefined();
  });

  test('a container removed during the watch is not treated as a changed reference', async () => {
    storeContainer.insertContainer(localFixture({ id: 'c1' }));
    const dependencies = createDependencies(
      vi.fn(async () => {
        storeContainer.deleteContainer('c1');
        return undefined;
      }),
    );

    await watchContainer(storeContainer.getContainer('c1') as any, dependencies);

    expect(dependencies.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('image reference changed'),
    );
  });
});
