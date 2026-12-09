import * as event from '../event/index.js';
import type { Container } from '../model/container.js';
import { applyDeclarativeUpdatePolicy } from '../model/update-policy.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';
import * as groupPolicy from './group-policy.js';
import * as labelOverride from './label-override.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
  groupPolicy.createCollections(db);
  labelOverride.createCollections(db);
});

afterEach(() => {
  labelOverride.clearCollectionForTesting();
  groupPolicy.clearCollectionForTesting();
  db.close();
});

const COMPOSE_PAYMENTS = { 'com.docker.compose.project': 'payments' };

function watched(id: string, overrides: Record<string, unknown> = {}, name = 'web'): Container {
  return createContainerFixture({
    id,
    name,
    displayName: name,
    watcher: 'local',
    labels: {},
    ...overrides,
  }) as unknown as Container;
}

function setOverrides(
  target: Pick<Container, 'name' | 'watcher' | 'agent' | 'labels'>,
  fields: Record<string, unknown>,
) {
  return container.mutateLabelOverrides(
    target,
    Object.entries(fields).map(([field, value]) => ({ field, op: 'set' as const, value })),
    'user:admin',
  );
}

function raw(id: string) {
  return container.getContainerRaw(id) as Container;
}

function column(id: string, name: string) {
  return (
    db.prepare(`SELECT ${name} AS value FROM containers WHERE id = ?`).get(id) as never as {
      value: unknown;
    }
  ).value;
}

function seedRow(rawContainer: unknown) {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error('seed failed validation');
  }
  container.insertImportedContainerRow(db, row);
}

describe('label override mutations at the store', () => {
  test('a target with no watcher or name has no scope and is refused under the wildcard field', () => {
    let thrown: unknown;
    try {
      container.mutateLabelOverrides(
        { name: '', watcher: '', agent: undefined, labels: {} },
        [],
        'user:admin',
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(labelOverride.LabelOverrideValidationError);
    expect((thrown as labelOverride.LabelOverrideValidationError).field).toBe('*');
  });

  test('announces each rewritten record with its content after a mutation', () => {
    container.insertContainer(watched('web-1', { displayName: 'Web' }));
    container.insertContainer(watched('web-2', { displayName: 'Web' }));
    vi.mocked(event.emitContainerUpdated).mockClear();

    setOverrides(watched('x'), { displayName: 'TV' });

    const payloads = vi.mocked(event.emitContainerUpdated).mock.calls.map(([payload]) => payload);
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) {
      expect(payload).toMatchObject({ displayName: 'TV', watcher: 'local', name: 'web' });
    }
    expect(payloads.map((payload) => payload.id).sort()).toEqual(['web-1', 'web-2']);
  });

  test('announces each rewritten record with its content after deleting the override row', () => {
    container.insertContainer(watched('web-1', { displayName: 'Web' }));
    setOverrides(watched('x'), { displayName: 'TV' });
    const [record] = labelOverride.getLabelOverrides();
    vi.mocked(event.emitContainerUpdated).mockClear();

    const result = container.deleteLabelOverrideAndRefresh(record.id, record.revision);

    expect(result.refreshed).toBe(1);
    expect(vi.mocked(event.emitContainerUpdated).mock.calls).toEqual([
      [expect.objectContaining({ id: 'web-1', displayName: 'Web', watcher: 'local' })],
    ]);
  });

  test('only rewrites records of the mutated scope, not other scopes of the same watcher', () => {
    container.insertContainer(watched('web-1', { displayName: 'Web' }, 'web'));
    container.insertContainer(watched('api-1', { displayName: 'Api' }, 'api'));
    setOverrides(watched('x', {}, 'api'), { displayName: 'API' });
    db.prepare("UPDATE containers SET display_name = 'tampered' WHERE id = 'api-1'").run();

    const result = setOverrides(watched('x', {}, 'web'), { displayName: 'TV' });

    expect(result.refreshed).toBe(1);
    expect(column('api-1', 'display_name')).toBe('tampered');
    expect(column('web-1', 'display_name')).toBe('TV');
  });

  test('rewrites a record whose effective values stay the same but whose override state changed', () => {
    container.insertContainer(watched('web-1', { displayName: 'Web' }));
    expect(column('web-1', 'label_owned')).toBeNull();
    vi.mocked(event.emitContainerUpdated).mockClear();

    const result = setOverrides(watched('x'), { displayName: 'Web' });

    expect(result.refreshed).toBe(1);
    expect(column('web-1', 'label_owned')).not.toBeNull();
    expect(raw('web-1').labelOwned?.sources.displayName).toBe('override');
  });

  test('keeps the declared layer when an unmarked write carries the effective values back', () => {
    container.insertContainer(
      watched('web-1', { displayName: 'Sonarr', labels: { 'dd.display.name': 'Sonarr' } }),
    );
    setOverrides(watched('x'), { displayName: 'TV' });
    const { labelOwned: _labelOwned, ...withoutState } = raw('web-1');

    const updated = container.updateContainer(withoutState as Container);

    expect(updated.displayName).toBe('TV');
    expect(updated.labelOwned?.declared.displayName).toBe('Sonarr');
    expect(updated.labelOwned?.declaredSources.displayName).toBe('label');
    expect(raw('web-1').labelOwned?.declared.displayName).toBe('Sonarr');
  });
});

describe('unreadable stored label-owned state', () => {
  function corruptState(id: string, edit: (state: Record<string, any>) => unknown) {
    const state = JSON.parse(String(column(id, 'label_owned')));
    db.prepare('UPDATE containers SET label_owned = ? WHERE id = ?').run(
      JSON.stringify(edit(state)),
      id,
    );
    container._resetContainerStoreStateForTests();
    container.createCollections(db);
  }

  test('rebuilds an unreadable field from the row without inventing declared values', () => {
    container.insertContainer(
      watched('web-1', {
        displayName: 'Sonarr',
        labels: { 'dd.display.name': 'Sonarr' },
        actionTriggerExclude: 'docker.keep',
      }),
    );
    setOverrides(watched('x'), { displayName: 'TV' });
    corruptState('web-1', (state) => ({ ...state, v: 2 }));

    expect(raw('web-1').labelOwned?.declaredSources.actionTriggerExclude).not.toBe('unset');

    const written = container.updateContainerFields('web-1', { health: 'healthy' });

    expect(written?.labelOwned?.declared.actionTriggerExclude).toBe('docker.keep');
    expect(Object.hasOwn(written?.labelOwned?.declared ?? {}, 'dependsOn')).toBe(false);
    expect(Object.hasOwn(written?.labelOwned?.declared ?? {}, 'notificationTriggerInclude')).toBe(
      false,
    );
  });
});

describe('group policy reconciliation', () => {
  function watchedMember(id: string, overrides: Record<string, unknown> = {}) {
    const built = createContainerFixture({
      id,
      name: id,
      watcher: 'local',
      labels: COMPOSE_PAYMENTS,
      ...overrides,
    }) as unknown as Container;
    return applyDeclarativeUpdatePolicy(built, { env: {}, label: {} });
  }

  function setPolicy(group: string, updatePolicy: object, actions?: object) {
    return groupPolicy.insertGroupPolicy(group, { updatePolicy, actions }, 'user:admin');
  }

  test('does not read a record in full unless a policy or a group layer reaches it', () => {
    container.insertContainer(watchedMember('member'));
    const prepared = vi.spyOn(db, 'prepare');

    expect(container.reconcileGroupPolicySnapshots()).toBe(0);

    const statements = prepared.mock.calls.map(([sql]) => sql);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('group_policy');
  });

  test('heals a snapshot whose only difference is the policy revision and actions', () => {
    const policy = setPolicy('payments', { maturityMode: 'mature' }, { updateMode: 'manual' });
    container.insertContainer(watchedMember('member'));
    groupPolicy.replaceGroupPolicy(
      policy.id,
      1,
      { updatePolicy: { maturityMode: 'mature' }, actions: { updateMode: 'notify' } },
      'u',
    );

    expect(container.reconcileGroupPolicySnapshots()).toBe(1);
    expect(raw('member').groupPolicy).toMatchObject({ revision: 2 });
  });

  test('heals a record whose stored effective policy drifted from its snapshot', () => {
    setPolicy('payments', { maturityMode: 'mature' });
    container.insertContainer(watchedMember('member'));
    db.prepare('UPDATE containers SET update_policy = ? WHERE id = ?').run(
      '{"maturityMode":"all"}',
      'member',
    );

    expect(container.reconcileGroupPolicySnapshots()).toBe(1);
    expect(column('member', 'update_policy')).toBe('{"maturityMode":"mature"}');
  });

  test('heals a record whose stored policy sources drifted from its snapshot', () => {
    setPolicy('payments', { maturityMode: 'mature' });
    container.insertContainer(watchedMember('member'));
    db.prepare('UPDATE containers SET update_policy_sources = ? WHERE id = ?').run(
      '{"maturityMode":"override"}',
      'member',
    );

    expect(container.reconcileGroupPolicySnapshots()).toBe(1);
    expect(column('member', 'update_policy_sources')).toBe('{"maturityMode":"group"}');
  });

  test('re-resolving a group counts only the members of that group', () => {
    setPolicy('payments', { maturityMode: 'mature' });
    container.insertContainer(watchedMember('member'));
    seedRow(createContainerFixture({ id: 'other', name: 'other', watcher: 'local', labels: {} }));

    expect(container.reResolveGroupPolicyMembers('payments')).toEqual({
      reResolved: 1,
      failed: [],
    });
  });
});
