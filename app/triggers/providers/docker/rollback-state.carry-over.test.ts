import type { Container } from '../../../model/container.js';
import { computeUpdateEligibility } from '../../../model/update-eligibility.js';
import * as storeContainer from '../../../store/container.js';
import type { Database } from '../../../store/db/driver.js';
import * as groupPolicy from '../../../store/group-policy.js';
import * as labelOverride from '../../../store/label-override.js';
import * as updateLifecycleCacheStore from '../../../store/update-lifecycle-cache.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { clearUpdateRollback, recordUpdateRollback } from './rollback-state.js';

vi.mock('../../../event/index.js');

let db: Database;

beforeEach(() => {
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
  groupPolicy.createCollections(db);
  labelOverride.createCollections(db);
  updateLifecycleCacheStore.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  updateLifecycleCacheStore.clearCollectionForTesting();
  labelOverride.clearCollectionForTesting();
  groupPolicy.clearCollectionForTesting();
  db.close();
});

const composeLabels = {
  'com.docker.compose.project': 'shop',
  'com.docker.compose.service': 'web',
};

function record(id: string, overrides: Record<string, unknown> = {}) {
  return createContainerFixture({
    id,
    name: 'web',
    watcher: 'local',
    result: { tag: '2.0.0' },
    ...overrides,
  }) as unknown as Container;
}

const rollback = { targetDigest: '2.0.0', reason: 'manual-rollback' };

/** What the watcher does when it finds a recreated container. */
function removeOld(replacementExpected = true) {
  storeContainer.deleteContainer('old-id', { replacementExpected });
}

function addReplacement(overrides: Record<string, unknown> = {}) {
  storeContainer.insertContainer(record('new-id', overrides));
}

function blockedReasons(id: string) {
  return computeUpdateEligibility(storeContainer.getContainer(id) as Container, {
    triggers: {},
    getActiveOperation: () => undefined,
  }).blockers.map((blocker) => blocker.reason);
}

describe.each([
  ['a Docker container', {}],
  ['a Compose service', { labels: composeLabels }],
])('carrying a rollback over to the replacement of %s', (_label, overrides) => {
  let removed: Container;

  beforeEach(() => {
    removed = storeContainer.insertContainer(record('old-id', overrides)) as Container;
  });

  function expectCarried() {
    expect(storeContainer.getContainer('new-id')?.updateRollback).toMatchObject(rollback);
  }

  test('when the watcher replaces the record after the write', () => {
    recordUpdateRollback(removed, rollback);
    removeOld();
    addReplacement(overrides);
    expectCarried();
  });

  test('when the write lands between the removal and the replacement', () => {
    removeOld();
    recordUpdateRollback(removed, rollback);
    addReplacement(overrides);
    expectCarried();
  });

  test('when the replacement is stored before the write', () => {
    removeOld();
    addReplacement(overrides);
    recordUpdateRollback(removed, rollback);
    expectCarried();
  });

  test('when the removal does not expect a replacement', () => {
    recordUpdateRollback(removed, rollback);
    removeOld(false);
    addReplacement(overrides);
    expectCarried();
  });

  test('when Drydock restarted before the watcher saw the replacement', () => {
    recordUpdateRollback(removed, rollback);
    storeContainer._resetContainerStoreStateForTests();
    removeOld();
    addReplacement(overrides);
    expectCarried();
  });

  test('blocks the undone version and offers a newer one', () => {
    recordUpdateRollback(removed, rollback);
    removeOld();
    addReplacement(overrides);
    expect(blockedReasons('new-id')).toContain('last-update-rolled-back');

    storeContainer.updateContainer({
      ...(storeContainer.getContainer('new-id') as Container),
      result: { tag: '3.0.0' },
    });
    expect(blockedReasons('new-id')).not.toContain('last-update-rolled-back');
  });
});

describe('retained rollback records', () => {
  let removed: Container;

  beforeEach(() => {
    removed = storeContainer.insertContainer(record('old-id')) as Container;
  });

  function storedRollback(id: string) {
    return storeContainer.getContainer(id)?.updateRollback;
  }

  test('go to the replacement only, once', () => {
    removeOld();
    recordUpdateRollback(removed, rollback);

    storeContainer.insertContainer(record('other-id', { name: 'worker' }));
    expect(storedRollback('other-id')).toBeUndefined();
    storeContainer.insertContainer(record('old-id'));
    expect(storedRollback('old-id')).toBeUndefined();
    storeContainer.deleteContainer('old-id');
    addReplacement();
    expect(storedRollback('new-id')).toMatchObject(rollback);
    storeContainer.deleteContainer('new-id');
    storeContainer.insertContainer(record('later-id'));
    expect(storedRollback('later-id')).toBeUndefined();
  });

  test('do not replace a record the replacement already carries', () => {
    recordUpdateRollback(removed, rollback);
    removeOld();
    addReplacement({
      updateRollback: {
        recordedAt: new Date().toISOString(),
        targetDigest: '9.0.0',
        reason: 'from-agent',
        lastError: '',
      },
    });
    expect(storedRollback('new-id')?.targetDigest).toBe('9.0.0');
  });

  test('are dropped when a later update clears the rollback', () => {
    recordUpdateRollback(removed, rollback);
    storeContainer.updateContainer({
      ...(storeContainer.getContainer('old-id') as Container),
      updateRollback: undefined,
    });
    removeOld();
    addReplacement();
    expect(storedRollback('new-id')).toBeUndefined();
  });

  test('expire', () => {
    vi.useFakeTimers();
    removeOld();
    recordUpdateRollback(removed, rollback);
    vi.advanceTimersByTime(8 * 24 * 60 * 60 * 1000);
    addReplacement();
    expect(storedRollback('new-id')).toBeUndefined();
  });

  test('are capped, dropping the oldest', () => {
    const retain = (name: string) =>
      storeContainer.retainUpdateRollback(
        { id: `${name}-old`, name, watcher: 'local' },
        { recordedAt: new Date().toISOString(), targetDigest: name, reason: 'r', lastError: '' },
      );
    const last = storeContainer.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
    for (let index = 0; index <= last; index += 1) {
      retain(`app-${index}`);
    }
    storeContainer.insertContainer(record('first', { name: 'app-0' }));
    storeContainer.insertContainer(record('last', { name: `app-${last}` }));
    expect(storedRollback('first')).toBeUndefined();
    expect(storedRollback('last')?.targetDigest).toBe(`app-${last}`);
  });

  test('need a container identity', () => {
    expect(() =>
      storeContainer.retainUpdateRollback(
        { name: '', watcher: 'local' },
        { recordedAt: new Date().toISOString(), targetDigest: 'x', reason: 'r', lastError: '' },
      ),
    ).not.toThrow();
  });
});

describe('clearing a rollback record after a good update', () => {
  test('a record held for a replacement does not reach it', () => {
    storeContainer.insertContainer(record('old-id'));
    recordUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' }, rollback);
    removeOld();

    clearUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' });
    addReplacement();

    expect(storeContainer.getContainer('new-id')?.updateRollback).toBeUndefined();
  });

  test('a record already on the replacement is cleared', () => {
    storeContainer.insertContainer(record('old-id'));
    recordUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' }, rollback);
    removeOld();
    addReplacement();

    clearUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' });

    expect(storeContainer.getContainer('new-id')?.updateRollback).toBeUndefined();
  });

  test('a record written while both rows were stored leaves nothing behind', () => {
    storeContainer.insertContainer(record('old-id'));
    addReplacement();
    recordUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' }, rollback);
    removeOld();

    clearUpdateRollback({ id: 'old-id', name: 'web', watcher: 'local' });
    storeContainer.deleteContainer('new-id', { replacementExpected: true });
    storeContainer.insertContainer(record('newer-id'));

    expect(storeContainer.getContainer('newer-id')?.updateRollback).toBeUndefined();
  });
});
