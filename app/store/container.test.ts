import fs from 'node:fs';
import path from 'node:path';
import * as event from '../event/index.js';
import { createContainerFixture } from '../test/helpers.js';
import {
  createMemoryDatabase,
  createMigratedMemoryDatabase,
  createTemporaryStoreDirectory,
  removeTemporaryStoreDirectory,
} from '../test/sqlite-db.js';
import { getContainerStatusSummary } from '../util/container-summary.js';
import { updateContainerFromInspect } from '../watchers/providers/docker/container-event-update.js';
import { pruneOldContainers } from '../watchers/providers/docker/container-init.js';
import { mapContainerToContainerReport } from '../watchers/providers/docker/container-processing.js';
import { addImageDetailsToContainerOrchestration } from '../watchers/providers/docker/docker-image-details-orchestration.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';
import { MIGRATIONS, migrate } from './db/migrations.js';
import * as updateLifecycleCacheStore from './update-lifecycle-cache.js';
import * as updatePolicyRetentionCacheStore from './update-policy-retention-cache.js';

vi.mock('./migrate');
vi.mock('../event');

let db: Database;

beforeEach(async () => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
});

afterEach(() => {
  db.close();
});

/**
 * Writes a container straight into the `containers` table the way a document
 * already on disk at startup arrives, bypassing `insertContainer`'s business
 * logic (security-state/lifecycle-cache carry-forward, timestamp derivation)
 * the same way the pre-migration `createFilterableCollection` seed array
 * bypassed Loki's own `insert`. The row still has to satisfy
 * `validateContainer` — every read path (`getContainer`/`getContainerRaw`)
 * re-validates on the way out, in production as well as here.
 */
function seedContainer(rawContainer: unknown): void {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error(`test fixture failed container validation: ${JSON.stringify(rawContainer)}`);
  }
  container.insertImportedContainerRow(db, row);
}

describe('createCollections', () => {
  test('wires the store to the given database', () => {
    container.insertContainer(createContainerFixture({ id: 'wired' }));

    container.createCollections(db);

    expect(container.getContainer('wired')?.id).toBe('wired');
  });
});

describe('container list re-validation cost', () => {
  function countParsesDuring(run: () => void): number {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      run();
      return parse.mock.calls.length;
    } finally {
      parse.mockRestore();
    }
  }

  test('a cache miss only re-parses the rows that changed', () => {
    for (const id of ['a', 'b', 'c', 'd']) {
      container.insertContainer(createContainerFixture({ id, name: id }));
    }
    container._resetContainerStoreStateForTests();
    const fullParse = countParsesDuring(() => container.getContainersRaw());
    expect(fullParse).toBeGreaterThan(0);

    // The empty query is an always-invalidate key, so this write drops it.
    container.updateContainerFields('b', { displayName: 'changed' });
    const afterWrite = countParsesDuring(() => container.getContainersRaw());

    expect(afterWrite).toBeGreaterThan(0);
    expect(afterWrite).toBeLessThanOrEqual(fullParse / 2);
    expect(container.getContainersRaw().find((item) => item.id === 'b')?.displayName).toBe(
      'changed',
    );
  });

  test('reuses the same container object for an unchanged row and drops removed rows', () => {
    container.insertContainer(createContainerFixture({ id: 'keep', name: 'keep' }));
    container.insertContainer(createContainerFixture({ id: 'gone', name: 'gone' }));
    const first = container.getContainersRaw().find((item) => item.id === 'keep');

    container.updateContainerFields('gone', { displayName: 'touched' });
    const second = container.getContainersRaw().find((item) => item.id === 'keep');
    expect(second).toBe(first);

    container.deleteContainer('gone');
    expect(container.getContainersRaw().map((item) => item.id)).toEqual(['keep']);
  });

  test('re-validates a row rewritten behind the store by another writer', () => {
    container.insertContainer(createContainerFixture({ id: 'x', name: 'x' }));
    expect(container.getContainersRaw()[0].displayName).not.toBe('external');

    db.prepare('UPDATE containers SET display_name = ? WHERE id = ?').run('external', 'x');
    container._resetContainerStoreStateForTests();

    expect(container.getContainersRaw()[0].displayName).toBe('external');
  });
});

describe('buildImportedContainerRow', () => {
  test('returns undefined for a document that fails validation', () => {
    expect(container.buildImportedContainerRow({ id: 'missing-required-fields' })).toBeUndefined();
  });
});

describe('rowToContainer defensive fallbacks', () => {
  test('defaults the grouped link/tag/trigger config when their JSON columns are null', () => {
    // Every real write path (insertContainer/updateContainer/the containers
    // importer) always stores an object for these three grouped columns, so
    // a null column only shows up on a row a writer never produced —
    // exercised here directly since there's no way to reach it through the
    // public write API.
    seedContainer(createContainerFixture({ id: 'legacy-null-config' }));
    db.prepare(
      'UPDATE containers SET link_config = NULL, tag_config = NULL, trigger_config = NULL WHERE id = ?',
    ).run('legacy-null-config');

    const containerRead = container.getContainer('legacy-null-config');

    expect(containerRead?.link).toBeUndefined();
    expect(containerRead?.tagFamily).toBeUndefined();
    expect(containerRead?.actionTriggerInclude).toBeUndefined();
  });

  test('round-trips the link label templates and serves the rendered links', () => {
    seedContainer(
      createContainerFixture({
        id: 'link-labels-container',
        linkDocTemplate: 'https://docs.test/${major}',
        linkChangelogTemplate: 'https://changes.test/${original}',
        linkUpstreamTemplate: 'https://github.test/org/repo',
      }),
    );

    const containerRead = container.getContainer('link-labels-container');

    expect(containerRead?.linkDocTemplate).toBe('https://docs.test/${major}');
    expect(containerRead?.linkChangelogTemplate).toBe('https://changes.test/${original}');
    expect(containerRead?.linkUpstreamTemplate).toBe('https://github.test/org/repo');
    expect(containerRead?.links).toEqual({
      doc: 'https://docs.test/',
      changelog: 'https://changes.test/version',
      upstream: 'https://github.test/org/repo',
    });
    expect(JSON.parse(JSON.stringify(containerRead)).links).toEqual(containerRead?.links);
  });

  test('round-trips the persisted tag ceiling', () => {
    seedContainer(createContainerFixture({ id: 'ceiling-container', tagCeiling: 'minor' }));
    expect(container.getContainer('ceiling-container')?.tagCeiling).toBe('minor');
  });

  test('preserves a persisted error message', () => {
    seedContainer(
      createContainerFixture({
        id: 'errored-container',
        error: { message: 'connection refused' },
      }),
    );

    expect(container.getContainer('errored-container')?.error).toEqual({
      message: 'connection refused',
    });
  });
});

test('insertContainer should insert doc and emit an event', async () => {
  const containerToSave = createContainerFixture();
  const spyEvent = vi.spyOn(event, 'emitContainerAdded');

  container.insertContainer(containerToSave);

  expect(container.getContainer(containerToSave.id)?.id).toBe(containerToSave.id);
  expect(spyEvent).toHaveBeenCalled();
});

test('updateContainer should update doc and emit an event', async () => {
  const containerToSave = createContainerFixture();
  const spyEvent = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(containerToSave);

  expect(container.getContainer(containerToSave.id)?.id).toBe(containerToSave.id);
  expect(spyEvent).toHaveBeenCalled();
});

describe('category-scoped trigger label normalization (#494)', () => {
  function saveAndCapture(overrides) {
    return container.insertContainer({ ...createContainerFixture(), ...overrides });
  }

  test('derives both scoped fields independently from both labels', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker', 'dd.notification.include': 'slack' },
      triggerInclude: 'docker',
    });

    expect(saved.actionTriggerInclude).toBe('docker');
    expect(saved.notificationTriggerInclude).toBe('slack');
  });

  test('a lone action label does not leak onto the notification field via the mirror', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker' },
      triggerInclude: 'docker',
    });

    expect(saved.actionTriggerInclude).toBe('docker');
    expect(saved.notificationTriggerInclude).toBeUndefined();
  });

  test('a lone notification label does not leak onto the action field via the mirror', () => {
    const saved = saveAndCapture({
      labels: { 'dd.notification.exclude': 'slack' },
      triggerExclude: 'slack',
    });

    expect(saved.notificationTriggerExclude).toBe('slack');
    expect(saved.actionTriggerExclude).toBeUndefined();
  });

  test('recovers the notification value the old collapsed mirror discarded', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker', 'dd.notification.include': 'slack' },
      triggerInclude: 'docker',
      actionTriggerInclude: undefined,
      notificationTriggerInclude: undefined,
    });

    expect(saved.notificationTriggerInclude).toBe('slack');
  });

  test('falls back to the mirror for both categories when the container has no labels', () => {
    const saved = saveAndCapture({
      labels: undefined,
      triggerInclude: 'docker',
      triggerExclude: 'compose',
    });

    expect(saved.actionTriggerInclude).toBe('docker');
    expect(saved.notificationTriggerInclude).toBe('docker');
    expect(saved.actionTriggerExclude).toBe('compose');
    expect(saved.notificationTriggerExclude).toBe('compose');
  });

  test('falls back to the mirror for a direction the labels say nothing about', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker' },
      triggerInclude: 'docker',
      triggerExclude: 'compose',
    });

    expect(saved.notificationTriggerInclude).toBeUndefined();
    expect(saved.actionTriggerExclude).toBe('compose');
    expect(saved.notificationTriggerExclude).toBe('compose');
  });

  test('never overwrites an already-populated scoped field', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker' },
      actionTriggerInclude: 'explicit',
      triggerInclude: 'docker',
    });

    expect(saved.actionTriggerInclude).toBe('explicit');
  });

  test('preserves the deprecated mirror untouched', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.include': 'docker', 'dd.notification.include': 'slack' },
      triggerInclude: 'docker',
    });

    expect(saved.triggerInclude).toBe('docker');
  });

  test('derives actionTriggerAuto from dd.action.auto (no mirror to fall back to)', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.auto': 'docker:patch' },
    });

    expect(saved.actionTriggerAuto).toBe('docker:patch');
  });

  test('leaves actionTriggerAuto unset when there are no labels', () => {
    const saved = saveAndCapture({ labels: undefined });

    expect(saved.actionTriggerAuto).toBeUndefined();
  });

  test('never overwrites an already-populated actionTriggerAuto field', () => {
    const saved = saveAndCapture({
      labels: { 'dd.action.auto': 'docker:patch' },
      actionTriggerAuto: 'explicit',
    });

    expect(saved.actionTriggerAuto).toBe('explicit');
  });
});

test('updateContainer should update the existing row in place for existing containers', async () => {
  seedContainer(
    createContainerFixture({
      id: 'container-update-with-update-method',
      status: 'running',
    }),
  );
  const containerToSave = createContainerFixture({
    id: 'container-update-with-update-method',
    status: 'stopped',
  });
  const spyEvent = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(containerToSave);

  expect(container.getContainers()).toHaveLength(1);
  expect(container.getContainer('container-update-with-update-method')?.status).toBe('stopped');
  expect(spyEvent).toHaveBeenCalled();
});

test('updateContainer should preserve updatePolicy when omitted from payload', async () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { skipTags: ['2.0.0'] },
    }),
  );
  const containerToSave = createContainerFixture();

  const updated = container.updateContainer(containerToSave);
  expect(updated.updatePolicy).toEqual({
    skipTags: ['2.0.0'],
  });
});

test('updateContainer should clear updatePolicy when explicitly set to undefined', async () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { skipTags: ['2.0.0'] },
    }),
  );
  const containerToSave = createContainerFixture({ updatePolicy: undefined });

  const updated = container.updateContainer(containerToSave);
  expect(updated.updatePolicy).toBeUndefined();
});

test('updateContainer should preserve controller overrides across declarative refreshes', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all', skipTags: ['ui-tag'] },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: { skipTags: ['old-label'] },
      },
      updatePolicyOverrides: { maturityMode: 'all', skipTags: ['ui-tag'] },
      updatePolicySources: {
        maturityMode: 'override',
        maturityMinAgeDays: 'env',
        skipTags: 'override',
      },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 14, skipTags: ['new-label'] },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: { maturityMinAgeDays: 14, skipTags: ['new-label'] },
      },
      updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'label', skipTags: 'label' },
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({ maturityMode: 'all', skipTags: ['ui-tag'] });
  expect(updated.updatePolicy).toEqual({
    maturityMode: 'all',
    maturityMinAgeDays: 14,
    skipTags: ['ui-tag'],
  });
  expect(updated.updatePolicySources).toEqual({
    maturityMode: 'override',
    maturityMinAgeDays: 'label',
    skipTags: 'override',
  });
});

test('updateContainer should keep overrides when a declarative label is removed', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { skipTags: [] },
      updatePolicyDeclarative: { env: {}, label: { skipTags: ['old-label'] } },
      updatePolicyOverrides: { skipTags: [] },
      updatePolicySources: { skipTags: 'override' },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: undefined,
      updatePolicyDeclarative: { env: {}, label: {} },
      updatePolicySources: {},
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({ skipTags: [] });
  expect(updated.updatePolicy).toEqual({ skipTags: [] });
  expect(updated.updatePolicySources).toEqual({ skipTags: 'override' });
});

test('updateContainer should preserve existing overrides for a non-authoritative empty override layer', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: { maturityMode: 'override' },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: {},
      updatePolicySources: { maturityMode: 'env' },
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({ maturityMode: 'all' });
  expect(updated.updatePolicy).toEqual({ maturityMode: 'all' });
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'override' });
});

test('updateContainer should clear overrides for an authoritative empty override layer', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: { maturityMode: 'override' },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: {},
      updatePolicySources: { maturityMode: 'env' },
    }),
    { authoritativeEmptyOverrides: true },
  );

  expect(updated.updatePolicyOverrides).toEqual({});
  expect(updated.updatePolicy).toEqual({ maturityMode: 'mature' });
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'env' });
});

test('updateContainer should normalize an authoritative undefined override layer to empty', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: { maturityMode: 'override' },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: undefined,
      updatePolicySources: { maturityMode: 'env' },
    }),
    { authoritativeEmptyOverrides: true },
  );

  expect(updated.updatePolicyOverrides).toEqual({});
  expect(updated.updatePolicy).toEqual({ maturityMode: 'mature' });
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'env' });
});

test('updateContainer should honor a non-empty incoming override layer without an authority flag', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all', maturityMinAgeDays: 7 },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: {},
      },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: {
        maturityMode: 'override',
        maturityMinAgeDays: 'env',
      },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 21 },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: {},
      },
      updatePolicyOverrides: { maturityMinAgeDays: 21 },
      updatePolicySources: {
        maturityMode: 'env',
        maturityMinAgeDays: 'override',
      },
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({ maturityMinAgeDays: 21 });
  expect(updated.updatePolicy).toEqual({ maturityMode: 'mature', maturityMinAgeDays: 21 });
  expect(updated.updatePolicySources).toEqual({
    maturityMode: 'env',
    maturityMinAgeDays: 'override',
  });
});

test('updateContainer should preserve overrides when an empty layer omits declarative policy', () => {
  seedContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'all' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: { maturityMode: 'override' },
    }),
  );

  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicyOverrides: {},
    }),
  );

  expect(updated.updatePolicyDeclarative).toEqual({
    env: { maturityMode: 'mature' },
    label: {},
  });
  expect(updated.updatePolicyOverrides).toEqual({ maturityMode: 'all' });
  expect(updated.updatePolicy).toEqual({ maturityMode: 'all' });
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'override' });
});

test('updateContainer should keep an empty override layer on the first write', () => {
  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: {},
      updatePolicySources: { maturityMode: 'env' },
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({});
  expect(updated.updatePolicy).toEqual({ maturityMode: 'mature' });
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'env' });
});

test('updateContainer should resolve a declarative policy without a current stored container', () => {
  const updated = container.updateContainer(
    createContainerFixture({
      updatePolicy: { maturityMode: 'mature' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicySources: { maturityMode: 'env' },
    }),
  );

  expect(updated.updatePolicyOverrides).toEqual({});
  expect(updated.updatePolicySources).toEqual({ maturityMode: 'env' });
});

test('updateContainer should preserve updateRollback when omitted from payload', async () => {
  seedContainer(
    createContainerFixture({
      updateRollback: {
        recordedAt: '2026-04-01T00:00:00.000Z',
        targetDigest: '3.13.7-alpine',
        reason: 'start_new_failed',
        lastError: 'container exited',
      },
    }),
  );
  const containerToSave = createContainerFixture();

  const updated = container.updateContainer(containerToSave);
  expect(updated.updateRollback).toEqual({
    recordedAt: '2026-04-01T00:00:00.000Z',
    targetDigest: '3.13.7-alpine',
    reason: 'start_new_failed',
    lastError: 'container exited',
  });
});

test('updateContainer should clear updateRollback when explicitly set to undefined', async () => {
  seedContainer(
    createContainerFixture({
      updateRollback: {
        recordedAt: '2026-04-01T00:00:00.000Z',
        targetDigest: '3.13.7-alpine',
        reason: 'start_new_failed',
        lastError: 'container exited',
      },
    }),
  );
  const containerToSave = createContainerFixture({ updateRollback: undefined });

  const updated = container.updateContainer(containerToSave);
  expect(updated.updateRollback).toBeUndefined();
});

test('updateContainer should preserve security scan when omitted from payload', async () => {
  const existingSecurity = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: new Date().toISOString(),
      status: 'blocked',
      blockSeverities: ['CRITICAL', 'HIGH'],
      blockingCount: 1,
      summary: {
        unknown: 0,
        low: 0,
        medium: 0,
        high: 1,
        critical: 0,
      },
      vulnerabilities: [
        {
          id: 'CVE-123',
          severity: 'HIGH',
        },
      ],
    },
  };
  seedContainer(createContainerFixture({ security: existingSecurity }));
  const containerToSave = createContainerFixture();

  const updated = container.updateContainer(containerToSave);
  expect(updated.security).toEqual(existingSecurity);
});

test('updateContainer should clear security when explicitly set to undefined', async () => {
  seedContainer(
    createContainerFixture({
      security: {
        scan: {
          scanner: 'trivy',
          image: 'registry/image:1.2.3',
          scannedAt: new Date().toISOString(),
          status: 'passed',
          blockSeverities: [],
          blockingCount: 0,
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
          vulnerabilities: [],
        },
      },
    }),
  );
  const containerToSave = createContainerFixture({ security: undefined });

  const updated = container.updateContainer(containerToSave);
  expect(updated.security).toBeUndefined();
});

test('updateContainer should store classified runtime env redacted and without the sensitive marker (#1523)', async () => {
  seedContainer(
    createContainerFixture({
      id: 'container-runtime-classification',
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'DB_PASSWORD', value: 'super-secret-password' }],
      },
    }),
  );
  const containerToSave = createContainerFixture({
    id: 'container-runtime-classification',
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'PATH', value: '/usr/bin', sensitive: false },
      ],
    },
  });

  const updated = container.updateContainer(containerToSave);

  expect(updated.details.env).toEqual([
    { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'PATH', value: '/usr/bin' },
  ]);
  expect(container.getContainerRaw('container-runtime-classification').details.env).toEqual([
    { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'PATH', value: '/usr/bin' },
  ]);
});

test('updateContainer should never write a raw sensitive env value to disk (#1523)', async () => {
  container.insertContainer(
    createContainerFixture({
      id: 'container-no-plaintext',
      details: {
        ports: [],
        volumes: [],
        env: [
          { key: 'DB_PASSWORD', value: 'super-secret-password' },
          { key: 'DATABASE_URL', value: 'postgres://user:pw-in-url@db/app' },
          { key: 'PATH', value: '/usr/bin' },
        ],
      },
    }),
  );
  container.updateContainer(
    createContainerFixture({
      id: 'container-no-plaintext',
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'API_TOKEN', value: 'another-secret' }],
      },
    }),
  );

  const stored = JSON.stringify(db.prepare('SELECT details FROM containers').all());
  expect(stored).not.toContain('super-secret-password');
  expect(stored).not.toContain('pw-in-url');
  expect(stored).not.toContain('another-secret');
  expect(stored).toContain('API_TOKEN');
});

test('insertContainer should redact sensitive env values in the stored row (#1523)', async () => {
  container.insertContainer(
    createContainerFixture({
      id: 'container-insert-redacted',
      details: {
        ports: [],
        volumes: [],
        env: [
          { key: 'DB_PASSWORD', value: 'super-secret-password' },
          { key: 'PATH', value: '/usr/bin' },
        ],
      },
    }),
  );

  expect(container.getContainerRaw('container-insert-redacted').details.env).toEqual([
    { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'PATH', value: '/usr/bin' },
  ]);
});

test('a URL-only credential keeps its reveal marker through the SQLite round trip (#1523)', async () => {
  seedContainer(
    createContainerFixture({
      id: 'url-only-env',
      details: {
        ports: [],
        volumes: [],
        env: [
          { key: 'MY_DSN', value: 'postgres://u:p@h/db' },
          { key: 'DB_PASSWORD', value: 'hunter2' },
          { key: 'LOG_LEVEL', value: 'debug' },
        ],
      },
    }),
  );

  const stored = JSON.stringify(
    db.prepare('SELECT details FROM containers WHERE id = ?').get('url-only-env'),
  );
  expect(stored).not.toContain('postgres://');
  expect(stored).not.toContain('hunter2');
  expect(container.getContainer('url-only-env')?.details.env).toEqual([
    { key: 'MY_DSN', value: '[REDACTED]', sensitive: true },
    { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'LOG_LEVEL', value: 'debug', sensitive: false },
  ]);
});

describe('redactStoredRuntimeEnv', () => {
  function writeRawDetails(id: string, details: unknown): void {
    seedContainer(createContainerFixture({ id }));
    db.prepare('UPDATE containers SET details = ? WHERE id = ?').run(JSON.stringify(details), id);
  }

  test('rewrites rows written before #1523 and leaves clean rows alone', () => {
    writeRawDetails('raw-row', {
      ports: [],
      volumes: [],
      env: [
        { key: 'DB_PASSWORD', value: 'super-secret-password' },
        { key: 'PATH', value: '/usr/bin' },
      ],
    });
    writeRawDetails('clean-row', {
      ports: [],
      volumes: [],
      env: [{ key: 'PATH', value: '/usr/bin' }],
    });
    container.getContainersRaw();

    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 1, values: 1 });

    const stored = JSON.stringify(db.prepare('SELECT details FROM containers').all());
    expect(stored).not.toContain('super-secret-password');
    expect(container.getContainerRaw('raw-row').details.env).toEqual([
      { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
      { key: 'PATH', value: '/usr/bin' },
    ]);
    expect(container.getContainersRaw().find((c) => c.id === 'raw-row')?.details.env[0].value).toBe(
      '[REDACTED]',
    );
  });

  test('is idempotent and reports zero on an already redacted store', () => {
    writeRawDetails('raw-row', {
      ports: [],
      volumes: [],
      env: [{ key: 'API_TOKEN', value: 'secret' }],
    });

    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 1, values: 1 });
    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 0, values: 0 });
  });

  test('drops malformed env entries without counting them as redacted values', () => {
    writeRawDetails('odd', {
      ports: [],
      volumes: [],
      env: [
        null,
        { value: 'no-key' },
        { key: 'ENCRYPTION_KEY', value: '[REDACTED]', sensitive: true },
      ],
    });

    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 1, values: 0 });
  });

  test('counts values and containers, and rescrubs key-named values left by the earlier scrub (#1523)', () => {
    writeRawDetails('a', {
      ports: [],
      volumes: [],
      env: [
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'ENCRYPTION_KEY', value: 'enc-plain' },
        { key: 'LITELLM_MASTER_KEY', value: 'master-plain' },
      ],
    });
    writeRawDetails('b', {
      ports: [],
      volumes: [],
      env: [
        { key: 'LITELLM_SALT_KEY', value: 'salt-plain' },
        { key: 'MONKEY', value: 'banana' },
      ],
    });

    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 2, values: 3 });

    const stored = JSON.stringify(db.prepare('SELECT details FROM containers').all());
    expect(stored).not.toContain('enc-plain');
    expect(stored).not.toContain('master-plain');
    expect(stored).not.toContain('salt-plain');
    expect(stored).toContain('banana');
  });
});

describe('redactStoredRegistryUrls', () => {
  function seedWithRegistryUrl(id: string, url: string): void {
    const fixture = createContainerFixture({ id });
    seedContainer({
      ...fixture,
      image: {
        ...fixture.image,
        registry: { ...fixture.image.registry, name: 'custom.private', url },
      },
    });
  }

  test('strips userinfo that v1.8 persisted in image.registry.url and leaves clean rows alone', () => {
    seedWithRegistryUrl('legacy', 'https://ci-user:s3cr3t-pass@registry.example.com:5000/v2');
    seedWithRegistryUrl('clean', 'https://registry.example.com:5000/v2');

    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 1 });

    const stored = JSON.stringify(db.prepare('SELECT image FROM containers').all());
    expect(stored).not.toContain('s3cr3t-pass');
    expect(stored).not.toContain('ci-user');
    expect(container.getContainerRaw('legacy').image.registry.url).toBe(
      'https://registry.example.com:5000/v2',
    );
    expect(container.getContainer('legacy').image.registry.url).toBe(
      'https://registry.example.com:5000/v2',
    );
    expect(container.getContainersRaw().find((c) => c.id === 'legacy')?.image.registry.url).toBe(
      'https://registry.example.com:5000/v2',
    );
    expect(container.getContainerRaw('clean').image.registry.url).toBe(
      'https://registry.example.com:5000/v2',
    );
  });

  test('is idempotent', () => {
    seedWithRegistryUrl('legacy', 'https://u:p@registry.example.com/v2');

    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 1 });
    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 0 });
  });

  test('leaves a row alone when an @ elsewhere in the image does not come from the url', () => {
    const fixture = createContainerFixture({ id: 'digest-pinned' });
    seedContainer({
      ...fixture,
      image: {
        ...fixture.image,
        name: 'library/app@sha256',
        registry: { ...fixture.image.registry, url: 'https://registry.example.com/v2' },
      },
    });

    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 0 });
  });

  test('skips rows whose image has no registry url string', () => {
    seedContainer(createContainerFixture({ id: 'plain' }));
    for (const image of ['{"name":"a@b"}', 'null', '{"name":"a@b","registry":{"url":42}}']) {
      db.prepare('UPDATE containers SET image = ? WHERE id = ?').run(image, 'plain');
      expect(container.redactStoredRegistryUrls()).toEqual({ containers: 0 });
    }
  });
});

test('updateContainer should reject incoming details when env is missing', async () => {
  seedContainer(
    createContainerFixture({
      id: 'container-details-non-array',
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'DB_PASSWORD', value: 'super-secret-password' }],
      },
    }),
  );
  expect(() =>
    container.updateContainer(
      createContainerFixture({
        id: 'container-details-non-array',
        details: {
          ports: [],
          volumes: [],
        },
      }),
    ),
  ).toThrow('"details.env"');
});

test('updateContainer should keep incoming details when classified env list is empty', async () => {
  seedContainer(
    createContainerFixture({
      id: 'container-details-empty-env',
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'DB_PASSWORD', value: 'super-secret-password' }],
      },
    }),
  );
  const updated = container.updateContainer(
    createContainerFixture({
      id: 'container-details-empty-env',
      details: {
        ports: [],
        volumes: [],
        env: [],
      },
    }),
  );

  expect(updated.details.env).toEqual([]);
});

test('insertContainer should redact sensitive env values in SSE event payload', async () => {
  const containerToSave = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'API_TOKEN', value: 'super-secret' },
        { key: 'PATH', value: '/usr/local/bin' },
      ],
    },
  });
  const spyEvent = vi.spyOn(event, 'emitContainerAdded');
  container.insertContainer(containerToSave);

  const emittedPayload = spyEvent.mock.calls[0][0];
  expect(emittedPayload.details.env[0]).toEqual({
    key: 'API_TOKEN',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(emittedPayload.details.env[1]).toEqual({
    key: 'PATH',
    value: '/usr/local/bin',
    sensitive: false,
  });
});

test('updateContainer should redact sensitive env values in SSE event payload', async () => {
  const containerToSave = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'DB_PASSWORD', value: 'secret-pass' },
        { key: 'NODE_ENV', value: 'production' },
      ],
    },
  });
  const spyEvent = vi.spyOn(event, 'emitContainerUpdated');
  container.updateContainer(containerToSave);

  const emittedPayload = spyEvent.mock.calls[0][0];
  expect(emittedPayload.details.env[0]).toEqual({
    key: 'DB_PASSWORD',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(emittedPayload.details.env[1]).toEqual({
    key: 'NODE_ENV',
    value: 'production',
    sensitive: false,
  });
});

test('insertContainer should stamp updateDetectedAt when update is available', async () => {
  const base = createContainerFixture();
  const containerWithUpdate = {
    ...base,
    image: {
      ...base.image,
      tag: { ...base.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  const inserted = container.insertContainer(containerWithUpdate);

  expect(typeof inserted.updateDetectedAt).toBe('string');
});

test('insertContainer should stamp firstSeenAt when update is available', async () => {
  const base = createContainerFixture();
  const containerWithUpdate = {
    ...base,
    image: {
      ...base.image,
      tag: { ...base.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  const inserted = container.insertContainer(containerWithUpdate);

  expect(typeof inserted.firstSeenAt).toBe('string');
});

test('updateContainer should preserve updateDetectedAt when update has not changed', async () => {
  const existingDetectedAt = '2026-02-24T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: existingDetectedAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBe(existingDetectedAt);
});

test('updateContainer should preserve firstSeenAt when update has not changed', async () => {
  const existingFirstSeenAt = '2026-02-24T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    firstSeenAt: existingFirstSeenAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  const updated = container.updateContainer(containerToSave);

  expect(updated.firstSeenAt).toBe(existingFirstSeenAt);
});

describe('per-candidate first sighting', () => {
  const FROZEN_NOW = new Date('2026-06-01T12:00:00.000Z');
  const EARLIER = '2026-05-01T09:15:00.000Z';

  function withCandidates(candidates: unknown, extra: Record<string, unknown> = {}) {
    const fixture = createContainerFixture();
    return {
      ...fixture,
      image: {
        ...fixture.image,
        tag: { ...fixture.image.tag, value: '1.0.0' },
      },
      result: { tag: '3.0.0', updateCandidates: candidates },
      ...extra,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FROZEN_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('insertContainer starts each candidate at zero age', () => {
    const inserted = container.insertContainer(
      withCandidates({
        minor: { tag: '1.5.0', semverDiff: 'minor' },
        major: { tag: '3.0.0', semverDiff: 'major' },
      }),
    );
    expect(inserted.result?.updateCandidates?.minor?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
    expect(inserted.result?.updateCandidates?.major?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
    // Persisted with the record, not just on the returned copy.
    expect(container.getContainer(inserted.id)?.result?.updateCandidates?.minor?.firstSeenAt).toBe(
      FROZEN_NOW.toISOString(),
    );
  });

  test('updateContainer keeps a stored candidate first sighting and starts a new tag at now', () => {
    seedContainer(
      withCandidates(
        {
          minor: { tag: '1.5.0', semverDiff: 'minor', firstSeenAt: EARLIER },
          major: { tag: '3.0.0', semverDiff: 'major', firstSeenAt: EARLIER },
        },
        { updateDetectedAt: EARLIER, firstSeenAt: EARLIER },
      ),
    );
    // The local watch path hands back freshly computed candidates with no first sighting.
    const updated = container.updateContainer(
      withCandidates({
        minor: { tag: '1.6.0', semverDiff: 'minor' },
        major: { tag: '3.0.0', semverDiff: 'major' },
      }),
    );
    expect(updated.result?.updateCandidates?.major?.firstSeenAt).toBe(EARLIER);
    expect(updated.result?.updateCandidates?.minor?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
    expect(container.getContainer(updated.id)?.result?.updateCandidates?.major?.firstSeenAt).toBe(
      EARLIER,
    );
  });

  test('updateContainer treats stored candidates with no first sighting as just seen', () => {
    seedContainer(
      withCandidates(
        {
          minor: { tag: '1.5.0', semverDiff: 'minor' },
          major: { tag: '3.0.0', semverDiff: 'major' },
        },
        { updateDetectedAt: EARLIER, firstSeenAt: EARLIER },
      ),
    );
    const updated = container.updateContainer(
      withCandidates({
        minor: { tag: '1.5.0', semverDiff: 'minor' },
        major: { tag: '3.0.0', semverDiff: 'major' },
      }),
    );
    expect(updated.result?.updateCandidates?.minor?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
    expect(updated.result?.updateCandidates?.major?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
  });

  test('updateContainer does not inherit candidate ages from a record with no update', () => {
    const fixture = createContainerFixture();
    seedContainer({
      ...fixture,
      result: { tag: fixture.image.tag.value },
    });
    const updated = container.updateContainer(
      withCandidates({
        minor: { tag: '1.5.0', semverDiff: 'minor' },
        major: { tag: '3.0.0', semverDiff: 'major' },
      }),
    );
    expect(updated.result?.updateCandidates?.minor?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
  });

  test('updateContainer leaves a container with no candidates alone', () => {
    seedContainer(withCandidates(undefined));
    const updated = container.updateContainer(withCandidates(undefined));
    expect(updated.result?.updateCandidates).toBeUndefined();
  });

  test('updateContainerFields keeps the stored candidate first sighting through an unrelated patch', () => {
    seedContainer(
      withCandidates(
        {
          minor: { tag: '1.5.0', semverDiff: 'minor', firstSeenAt: EARLIER },
          major: { tag: '3.0.0', semverDiff: 'major', firstSeenAt: EARLIER },
        },
        { updateDetectedAt: EARLIER, firstSeenAt: EARLIER },
      ),
    );
    const id = withCandidates(undefined).id;
    const patched = container.updateContainerFields(id, { displayName: 'renamed' });
    expect(patched?.result?.updateCandidates?.minor?.firstSeenAt).toBe(EARLIER);
  });

  test('updateContainerFields starts a candidate that a patch brings in at now', () => {
    seedContainer(withCandidates(undefined, { updateDetectedAt: EARLIER, firstSeenAt: EARLIER }));
    const id = withCandidates(undefined).id;
    const patched = container.updateContainerFields(id, {
      result: {
        tag: '3.0.0',
        updateCandidates: {
          minor: { tag: '1.5.0', semverDiff: 'minor' },
          major: { tag: '3.0.0', semverDiff: 'major' },
        },
      },
    });
    expect(patched?.result?.updateCandidates?.minor?.firstSeenAt).toBe(FROZEN_NOW.toISOString());
  });
});

test('updateContainer should preserve explicit incoming updateDetectedAt when provided', async () => {
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: '2026-02-24T09:15:00.000Z',
  });
  const nextFixture = createContainerFixture();
  const explicitDetectedAt = '2026-02-24T10:00:00.000Z';
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: explicitDetectedAt,
  };

  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBe(explicitDetectedAt);
});

test('updateContainer should set updateDetectedAt when previous update lacks timestamp', async () => {
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: undefined,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  const updated = container.updateContainer(containerToSave);

  expect(typeof updated.updateDetectedAt).toBe('string');
});

test('updateContainer should refresh updateDetectedAt when update result changes', async () => {
  const existingDetectedAt = '2026-02-24T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: existingDetectedAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.1.0' },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBeDefined();
  expect(updated.updateDetectedAt).not.toBe(existingDetectedAt);
});

test('updateContainer should refresh firstSeenAt when update result changes', async () => {
  const existingFirstSeenAt = '2026-02-24T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    firstSeenAt: existingFirstSeenAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.1.0' },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.firstSeenAt).toBeDefined();
  expect(updated.firstSeenAt).not.toBe(existingFirstSeenAt);
});

test('updateContainer should reset updateDetectedAt when candidate update changes mid-soak (local watch path)', async () => {
  // Reproduces the bug: in the local watch path the container flowing into
  // updateContainer already carries the prior updateDetectedAt from the store
  // record. When the registry finds a *different* update the clock must reset,
  // not inherit the old detection time.
  vi.useFakeTimers();
  try {
    const frozenNow = new Date('2026-06-01T12:00:00.000Z');
    vi.setSystemTime(frozenNow);
    const oldDetectedAt = '2026-05-31T09:15:00.000Z';
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: {
        ...existingFixture.image,
        tag: { ...existingFixture.image.tag, value: '1.0.0' },
      },
      result: { tag: '2.0.0' },
      updateDetectedAt: oldDetectedAt,
    });
    const nextFixture = createContainerFixture();
    // containerToSave simulates the local watch path: the old updateDetectedAt is
    // carried forward from the previous store record, but the result tag changed.
    const containerToSave = {
      ...nextFixture,
      image: {
        ...nextFixture.image,
        tag: { ...nextFixture.image.tag, value: '1.0.0' },
      },
      result: { tag: '2.1.0' },
      updateDetectedAt: oldDetectedAt,
    };

    const updated = container.updateContainer(containerToSave);

    // Result changed (2.0.0 → 2.1.0), so the clock must reset to now even
    // though containerToSave carried the old timestamp.
    expect(updated.updateDetectedAt).toBe(frozenNow.toISOString());
  } finally {
    vi.useRealTimers();
  }
});

test('updateContainer should reset firstSeenAt when candidate update changes mid-soak (local watch path)', async () => {
  // Same scenario as above but for firstSeenAt.
  vi.useFakeTimers();
  try {
    const frozenNow = new Date('2026-06-01T12:00:00.000Z');
    vi.setSystemTime(frozenNow);
    const oldFirstSeenAt = '2026-05-31T09:15:00.000Z';
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: {
        ...existingFixture.image,
        tag: { ...existingFixture.image.tag, value: '1.0.0' },
      },
      result: { tag: '2.0.0' },
      firstSeenAt: oldFirstSeenAt,
    });
    const nextFixture = createContainerFixture();
    // containerToSave simulates the local watch path: the old firstSeenAt is
    // carried forward from the previous store record, but the result tag changed.
    const containerToSave = {
      ...nextFixture,
      image: {
        ...nextFixture.image,
        tag: { ...nextFixture.image.tag, value: '1.0.0' },
      },
      result: { tag: '2.1.0' },
      firstSeenAt: oldFirstSeenAt,
    };

    const updated = container.updateContainer(containerToSave);

    // Result changed (2.0.0 → 2.1.0), so firstSeenAt must reset to now even
    // though containerToSave carried the old timestamp.
    expect(updated.firstSeenAt).toBe(frozenNow.toISOString());
  } finally {
    vi.useRealTimers();
  }
});

test('updateContainer should preserve updateDetectedAt when a recheck only changes display metadata (suggestedTag/created) (#565)', async () => {
  // A manual per-container recheck bypasses the registry poll cache, so
  // suggestedTag and created can wobble between scans even when the actual
  // candidate (tag + digest) hasn't changed. That must not restart the
  // maturity soak.
  const existingDetectedAt = '2026-02-20T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    result: {
      tag: '2.0.0',
      suggestedTag: '2.0.0-alpine',
      digest: 'sha256:bbb',
      created: '2024-01-01T00:00:00.000Z',
    },
    updateDetectedAt: existingDetectedAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    // Same tag and digest as the stored record, only the display metadata drifted.
    result: {
      tag: '2.0.0',
      suggestedTag: '2.0.0-bullseye',
      digest: 'sha256:bbb',
      created: '2024-06-01T00:00:00.000Z',
    },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBe(existingDetectedAt);
});

test('updateContainer should reset updateDetectedAt when a created-only candidate changes', () => {
  vi.useFakeTimers();
  try {
    const frozenNow = new Date('2026-06-03T12:00:00.000Z');
    vi.setSystemTime(frozenNow);
    const existingDetectedAt = '2026-06-01T12:00:00.000Z';
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      result: {
        tag: 'version',
        created: '2026-06-01T00:00:00.000Z',
      },
      updateDetectedAt: existingDetectedAt,
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      result: {
        tag: 'version',
        created: '2026-06-02T00:00:00.000Z',
      },
      updateDetectedAt: existingDetectedAt,
    };

    const updated = container.updateContainer(containerToSave);

    expect(updated.updateDetectedAt).toBe(frozenNow.toISOString());
  } finally {
    vi.useRealTimers();
  }
});

test('updateContainer should reset updateDetectedAt when the candidate tag genuinely changes (#565)', async () => {
  const existingDetectedAt = '2026-02-20T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    result: {
      tag: '2.0.0',
      digest: 'sha256:bbb',
    },
    updateDetectedAt: existingDetectedAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    // Digest unchanged, but the candidate tag itself moved.
    result: {
      tag: '2.1.0',
      digest: 'sha256:bbb',
    },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBeDefined();
  expect(updated.updateDetectedAt).not.toBe(existingDetectedAt);
});

test('updateContainer should reset updateDetectedAt when the candidate digest genuinely changes (#565)', async () => {
  const existingDetectedAt = '2026-02-20T09:15:00.000Z';
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    result: {
      tag: '2.0.0',
      digest: 'sha256:bbb',
    },
    updateDetectedAt: existingDetectedAt,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
      digest: { watch: true, value: 'sha256:aaa' },
    },
    // Tag unchanged, but the candidate digest itself moved.
    result: {
      tag: '2.0.0',
      digest: 'sha256:ccc',
    },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBeDefined();
  expect(updated.updateDetectedAt).not.toBe(existingDetectedAt);
});

test('updateContainer should stamp updateDetectedAt when containerCurrent had no raw update', async () => {
  // Covers the path where a container transitions from no-update to having one.
  const existingFixture = createContainerFixture();
  seedContainer({
    // Default fixture: image tag === result tag → no raw update
    ...existingFixture,
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  // containerCurrent had no raw update; containerNext has one → stamp now.
  expect(typeof updated.updateDetectedAt).toBe('string');
});

test('updateContainer should clear updateDetectedAt when update is no longer available', async () => {
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: '2026-02-24T09:15:00.000Z',
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '1.0.0' },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.updateDetectedAt).toBeUndefined();
});

test('updateContainer should clear firstSeenAt when update is no longer available', async () => {
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    firstSeenAt: '2026-02-24T09:15:00.000Z',
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '1.0.0' },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  expect(updated.firstSeenAt).toBeUndefined();
});

test('insertContainer should stamp updateDetectedAt when raw update exists under mature mode', async () => {
  const base = createContainerFixture();
  const containerWithUpdate = {
    ...base,
    image: {
      ...base.image,
      tag: { ...base.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
  };

  const inserted = container.insertContainer(containerWithUpdate);

  // Raw update exists (1.0.0 → 2.0.0) so updateDetectedAt must be stamped,
  // even though maturity suppression makes updateAvailable false.
  expect(typeof inserted.updateDetectedAt).toBe('string');
});

test('updateContainer should preserve updateDetectedAt while update is suppressed by mature mode', async () => {
  const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
  const existingFixture = createContainerFixture();
  seedContainer({
    ...existingFixture,
    image: {
      ...existingFixture.image,
      tag: { ...existingFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updateDetectedAt: twelveHoursAgo,
    updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
  });
  const nextFixture = createContainerFixture();
  const containerToSave = {
    ...nextFixture,
    image: {
      ...nextFixture.image,
      tag: { ...nextFixture.image.tag, value: '1.0.0' },
    },
    result: { tag: '2.0.0' },
    updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
  };

  container.createCollections(db);
  const updated = container.updateContainer(containerToSave);

  // The raw update (1.0.0 → 2.0.0) is unchanged; the 12-hour-old timestamp must
  // be preserved so the maturity clock keeps ticking. Before the fix it was wiped
  // to undefined because updateAvailable is false while still suppressed.
  expect(updated.updateDetectedAt).toBe(twelveHoursAgo);
});

describe('maturityGatePendingSince stamping', () => {
  test('insertContainer stamps maturityGatePendingSince when raw update exists under mature mode and the clock has not elapsed', async () => {
    const base = createContainerFixture();
    const containerWithUpdate = {
      ...base,
      image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const inserted = container.insertContainer(containerWithUpdate);

    expect(typeof inserted.maturityGatePendingSince).toBe('string');
  });

  test('insertContainer does not stamp maturityGatePendingSince in all mode', async () => {
    const base = createContainerFixture();
    const containerWithUpdate = {
      ...base,
      image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'all' },
    };

    const inserted = container.insertContainer(containerWithUpdate);

    expect(inserted.maturityGatePendingSince).toBeUndefined();
  });

  test('insertContainer does not stamp maturityGatePendingSince when there is no raw update', async () => {
    const containerToSave = createContainerFixture({
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });

    const inserted = container.insertContainer(containerToSave);

    expect(inserted.maturityGatePendingSince).toBeUndefined();
  });

  test('updateContainer preserves maturityGatePendingSince while still soaking', async () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    expect(updated.maturityGatePendingSince).toBe(twelveHoursAgo);
  });

  test('updateContainer keeps maturityGatePendingSince set even after the maturity clock elapses (write path never auto-clears on gate-open)', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: eightDaysAgo,
      maturityGatePendingSince: eightDaysAgo,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    // The clock has elapsed, so the update is applicable again...
    expect(updated.updateAvailable).toBe(true);
    // ...but the write path leaves the marker in place; only the detection
    // helper (maybeEmitMaturityGateCleared) is responsible for clearing it,
    // paired with the notification emit.
    expect(updated.maturityGatePendingSince).toBe(eightDaysAgo);
  });

  test('updateContainer clears maturityGatePendingSince when update is no longer available', async () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '1.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    expect(updated.maturityGatePendingSince).toBeUndefined();
  });

  test('updateContainer resets maturityGatePendingSince when the candidate update changes mid-soak and the new candidate is still pending', () => {
    vi.useFakeTimers();
    try {
      const frozenNow = new Date('2026-06-01T12:00:00.000Z');
      vi.setSystemTime(frozenNow);
      const oldPendingSince = '2026-05-31T09:15:00.000Z';
      const existingFixture = createContainerFixture();
      seedContainer({
        ...existingFixture,
        image: {
          ...existingFixture.image,
          tag: { ...existingFixture.image.tag, value: '1.0.0' },
        },
        result: { tag: '2.0.0' },
        updateDetectedAt: oldPendingSince,
        maturityGatePendingSince: oldPendingSince,
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      });
      const nextFixture = createContainerFixture();
      // containerToSave simulates the local watch path: the old timestamps are
      // carried forward from the previous store record, but the candidate changed.
      const containerToSave = {
        ...nextFixture,
        image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
        result: { tag: '2.1.0' },
        updateDetectedAt: oldPendingSince,
        maturityGatePendingSince: oldPendingSince,
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      };

      const updated = container.updateContainer(containerToSave);

      expect(updated.maturityGatePendingSince).toBe(frozenNow.toISOString());
      expect(updated.maturityGatePendingSince).not.toBe(oldPendingSince);
    } finally {
      vi.useRealTimers();
    }
  });

  test('updateContainer does not stamp maturityGatePendingSince when the candidate update changes mid-soak but the new candidate is already mature', () => {
    const oldPendingSince = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const veryOldDetectedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const existingFixture = createContainerFixture();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: oldPendingSince,
      maturityGatePendingSince: oldPendingSince,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });
    const nextFixture = createContainerFixture();
    // A trusted publishedAt far in the past means the new candidate clears the
    // maturity gate immediately, even though the previous candidate's marker
    // (and updateDetectedAt) is still carried forward from the store record.
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.1.0', publishedAt: veryOldDetectedAt, publishedAtTrusted: true },
      updateDetectedAt: oldPendingSince,
      maturityGatePendingSince: oldPendingSince,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    expect(updated.maturityGatePendingSince).toBeUndefined();
  });

  test('updateContainer stamps a fresh maturityGatePendingSince when a container newly switches into mature mode mid-soak', () => {
    const existingFixture = createContainerFixture();
    const oldDetectedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: oldDetectedAt,
      updatePolicy: { maturityMode: 'all' },
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    expect(typeof updated.maturityGatePendingSince).toBe('string');
  });

  test('updateContainer does not stamp maturityGatePendingSince when a container switches into mature mode but the clock already cleared the window', () => {
    const existingFixture = createContainerFixture();
    const oldDetectedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    seedContainer({
      ...existingFixture,
      image: { ...existingFixture.image, tag: { ...existingFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: oldDetectedAt,
      updatePolicy: { maturityMode: 'all' },
    });
    const nextFixture = createContainerFixture();
    const containerToSave = {
      ...nextFixture,
      image: { ...nextFixture.image, tag: { ...nextFixture.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    };

    const updated = container.updateContainer(containerToSave);

    expect(updated.maturityGatePendingSince).toBeUndefined();
  });
});

describe('clearMaturityGatePendingSince', () => {
  test('returns false and does nothing when the container does not exist', () => {
    expect(container.clearMaturityGatePendingSince('missing-id')).toBe(false);
  });

  test('returns false and does nothing when the marker is not set', () => {
    seedContainer(createContainerFixture({ id: 'no-marker' }));

    expect(container.clearMaturityGatePendingSince('no-marker')).toBe(false);
  });

  test('clears the marker and returns true when set', () => {
    seedContainer(
      createContainerFixture({
        id: 'has-marker',
        maturityGatePendingSince: '2026-05-31T09:15:00.000Z',
      }),
    );

    expect(container.clearMaturityGatePendingSince('has-marker')).toBe(true);
    expect(container.getContainerRaw('has-marker').maturityGatePendingSince).toBeUndefined();
  });
});

test('getContainers should return all containers sorted by name', async () => {
  const containerExample = createContainerFixture();
  seedContainer({ ...containerExample, id: 'container-3', name: 'container3' });
  seedContainer({ ...containerExample, id: 'container-2', name: 'container2' });
  seedContainer({ ...containerExample, id: 'container-1', name: 'container1' });

  const results = container.getContainers();
  expect(results[0].name).toEqual('container1');
  expect(results[1].name).toEqual('container2');
  expect(results[2].name).toEqual('container3');
});

test('getContainers should sort by tag when watcher and name are equal', async () => {
  const containerExample = createContainerFixture();
  seedContainer({
    ...containerExample,
    id: 'tag-sort-a',
    watcher: 'same-watcher',
    name: 'same-name',
    image: {
      ...containerExample.image,
      tag: { ...containerExample.image.tag, value: '2.0.0' },
    },
  });
  seedContainer({
    ...containerExample,
    id: 'tag-sort-b',
    watcher: 'same-watcher',
    name: 'same-name',
    image: {
      ...containerExample.image,
      tag: { ...containerExample.image.tag, value: '1.0.0' },
    },
  });

  const results = container.getContainers();
  expect(results[0].image.tag.value).toEqual('1.0.0');
  expect(results[1].image.tag.value).toEqual('2.0.0');
});

test('getContainers should apply pagination options', async () => {
  const containerExample = createContainerFixture();
  seedContainer({ ...containerExample, id: 'container-3', name: 'container3' });
  seedContainer({ ...containerExample, id: 'container-2', name: 'container2' });
  seedContainer({ ...containerExample, id: 'container-1', name: 'container1' });

  const results = container.getContainers({}, { limit: 1, offset: 1 });

  expect(results).toHaveLength(1);
  expect(results[0].name).toEqual('container2');
});

test('getContainers should apply a caller sort before pagination and cloning', async () => {
  const containerExample = createContainerFixture();
  seedContainer({ ...containerExample, id: 'container-3', name: 'container3' });
  seedContainer({ ...containerExample, id: 'container-2', name: 'container2' });
  seedContainer({ ...containerExample, id: 'container-1', name: 'container1' });

  const results = container.getContainers(
    {},
    {
      limit: 1,
      offset: 0,
      sort: (items) => [...items].reverse(),
    },
  );

  expect(results).toHaveLength(1);
  expect(results[0].name).toEqual('container3');
});

test('getContainers should support offset-only pagination when limit is zero', async () => {
  const containerExample = createContainerFixture();
  seedContainer({ ...containerExample, id: 'container-3', name: 'container3' });
  seedContainer({ ...containerExample, id: 'container-2', name: 'container2' });
  seedContainer({ ...containerExample, id: 'container-1', name: 'container1' });

  const results = container.getContainers({}, { limit: 0, offset: 1 });

  expect(results).toHaveLength(2);
  expect(results[0].name).toEqual('container2');
  expect(results[1].name).toEqual('container3');
});

test('getContainerCount should return filtered totals and reuse cached query results', async () => {
  seedContainer(
    createContainerFixture({ id: 'watcher-a-1', name: 'watcher-a-1', watcher: 'watcher-a' }),
  );
  seedContainer(
    createContainerFixture({ id: 'watcher-a-2', name: 'watcher-a-2', watcher: 'watcher-a' }),
  );
  seedContainer(
    createContainerFixture({ id: 'watcher-b-1', name: 'watcher-b-1', watcher: 'watcher-b' }),
  );
  // A cache hit never calls db.prepare again — spying on the real driver
  // stands in for the old assertion that the (now-retired) LokiJS collection's
  // find() was not called a second time for the same query.
  const prepareSpy = vi.spyOn(db, 'prepare');

  const total = container.getContainerCount({ watcher: 'watcher-a' });
  expect(total).toBe(2);
  expect(prepareSpy).toHaveBeenCalledTimes(1);

  const pagedResults = container.getContainers({ watcher: 'watcher-a' }, { limit: 1, offset: 0 });
  expect(pagedResults).toHaveLength(1);
  expect(prepareSpy).toHaveBeenCalledTimes(1);

  const cachedTotal = container.getContainerCount({ watcher: 'watcher-a' });
  expect(cachedTotal).toBe(2);
  expect(prepareSpy).toHaveBeenCalledTimes(1);
});

test('getContainers should redact sensitive env values by default', async () => {
  const containerExample = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'API_TOKEN', value: 'super-secret' },
        { key: 'PATH', value: '/usr/local/bin' },
      ],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainers();

  expect(result[0].details.env[0]).toEqual({
    key: 'API_TOKEN',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(result[0].details.env[1]).toEqual({
    key: 'PATH',
    value: '/usr/local/bin',
    sensitive: false,
  });
  expect(container.getContainerRaw(containerExample.id)?.details.env[0].value).toBe('[REDACTED]');
});

test('store/container should not define duplicate runtime env classification logic', () => {
  const source = fs.readFileSync(path.resolve(__dirname, './container.ts'), 'utf8');

  expect(source).not.toContain('function classifyContainerRuntimeDetails(');
});

test('getContainers should always redact sensitive env values', async () => {
  const containerExample = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'API_TOKEN', value: 'super-secret' },
        { key: 'NODE_ENV', value: 'production' },
      ],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainers({});

  expect(result[0].details.env[0]).toEqual({
    key: 'API_TOKEN',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(result[0].details.env[1]).toEqual({
    key: 'NODE_ENV',
    value: 'production',
    sensitive: false,
  });
});

test('getContainersRaw should return env values redacted at rest', async () => {
  const containerExample = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'API_TOKEN', value: 'super-secret' },
        { key: 'NODE_ENV', value: 'production' },
      ],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainersRaw({});

  expect(result[0].details.env[0]).toEqual({
    key: 'API_TOKEN',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(result[0].details.env[1]).toEqual({
    key: 'NODE_ENV',
    value: 'production',
  });
});

test('getContainersRaw should reuse cached raw objects without cloning after cache hit', async () => {
  seedContainer(createContainerFixture());
  // A cache hit never calls db.prepare again — spying on the real driver
  // stands in for the old assertion that the (now-retired) LokiJS
  // collection's find() was not called a second time.
  const prepareSpy = vi.spyOn(db, 'prepare');

  const firstResult = container.getContainersRaw({});
  const secondResult = container.getContainersRaw({});

  expect(prepareSpy).toHaveBeenCalledTimes(1);
  expect(secondResult[0]).toBe(firstResult[0]);
});

test('cloneContainer should preserve Date and RegExp values', () => {
  // Date and RegExp do not survive the JSON TEXT column labels are stored
  // in (a RegExp flattens to '{}'), so this exercises cloneContainer's own
  // structuredClone-based copy directly rather than a stored-and-reread
  // round trip — the guarantee under test is cloning, not persistence.
  const buildDate = new Date('2026-03-05T09:00:00.000Z');
  const namePattern = /^drydock-container$/i;
  const containerExample = createContainerFixture();
  containerExample.labels = {
    buildDate,
    namePattern,
  } as unknown as Record<string, string>;

  const cloned = container.cloneContainer(containerExample);

  expect(cloned.labels.buildDate).toBeInstanceOf(Date);
  expect((cloned.labels.buildDate as unknown as Date).toISOString()).toBe(
    '2026-03-05T09:00:00.000Z',
  );
  expect(cloned.labels.namePattern).toBeInstanceOf(RegExp);
  expect((cloned.labels.namePattern as unknown as RegExp).source).toBe('^drydock-container$');
  expect((cloned.labels.namePattern as unknown as RegExp).flags).toBe('i');
});

test('getContainersForGpu should project identity, state and GPU assignment', () => {
  const containerExample = createContainerFixture({
    agent: 'edge-agent',
    status: 'running',
    details: {
      ports: [],
      volumes: [],
      env: [{ key: 'SECRET', value: 'my-secret' }],
      gpus: [{ vendor: 'NVIDIA', by: 'all' }],
    },
  });
  seedContainer(containerExample);

  expect(container.getContainersForGpu()).toEqual([
    {
      id: containerExample.id,
      name: containerExample.name,
      watcher: containerExample.watcher,
      agent: 'edge-agent',
      status: 'running',
      gpus: [{ vendor: 'NVIDIA', by: 'all' }],
    },
  ]);
});

test('getContainersForStats should return projected stat fields only', async () => {
  const containerExample = createContainerFixture({
    agent: 'edge-agent',
    result: { tag: 'newer' },
    security: {
      scan: {
        scanner: 'trivy',
        image: 'org/img:v1',
        scannedAt: '2026-01-01T00:00:00.000Z',
        status: 'passed',
        blockSeverities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [
          {
            id: 'CVE-2025-0001',
            severity: 'HIGH',
            title: 'test vuln',
            primaryUrl: 'https://cve.mitre.org/cgi-bin/cvename.cgi?name=CVE-2025-0001',
          },
        ],
      },
    },
    details: {
      ports: ['80/tcp'],
      volumes: ['/data:/data'],
      env: [{ key: 'SECRET', value: 'my-secret' }],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainersForStats({});

  expect(result).toHaveLength(1);
  const projection = result[0];

  // Required stat fields are present
  expect(projection.id).toBe(containerExample.id);
  expect(projection.name).toBe(containerExample.name);
  expect(projection.watcher).toBe(containerExample.watcher);
  expect(projection.agent).toBe('edge-agent');
  expect(projection.status).toBe('unknown');
  expect(typeof projection.updateAvailable).toBe('boolean');
  expect(projection.image.id).toBe(containerExample.image.id);
  expect(projection.image.name).toBe(containerExample.image.name);
  expect(projection.security).toEqual({
    scan: {
      summary: { critical: 0, high: 0 },
    },
  });

  // Heavy fields are NOT present on the projection
  expect((projection.security!.scan as Record<string, unknown>).vulnerabilities).toBeUndefined();
  expect((projection as Record<string, unknown>).details).toBeUndefined();
  expect((projection as Record<string, unknown>).labels).toBeUndefined();
  expect((projection as Record<string, unknown>).result).toBeUndefined();
});

test('getContainersForStats should reflect live updateAvailable from stored container', async () => {
  const containerExample = createContainerFixture({
    result: { tag: 'newer-tag' },
  });
  // image.tag.value is 'version', result.tag is 'newer-tag' => updateAvailable true
  seedContainer(containerExample);

  const result = container.getContainersForStats({});

  expect(result[0].updateAvailable).toBe(true);
});

test('getContainersForStats feeds the same status summary and image count as getContainers', async () => {
  seedContainer(createContainerFixture({ id: 'a', name: 'a', status: 'running' }));
  seedContainer(
    createContainerFixture({ id: 'b', name: 'b', status: 'exited', result: { tag: 'newer' } }),
  );
  seedContainer(createContainerFixture({ id: 'c', name: 'c', status: 'running' }));

  const images = (list: Array<{ id?: unknown; image?: { id?: unknown; name?: unknown } }>) =>
    new Set(list.map((c) => c.image?.id ?? c.image?.name ?? c.id)).size;
  const full = container.getContainers({});
  const projected = container.getContainersForStats({});

  expect(getContainerStatusSummary(projected)).toEqual(getContainerStatusSummary(full));
  expect(images(projected)).toBe(images(full));
  expect(projected.map((c) => [c.id, c.name, c.watcher, c.agent])).toEqual(
    full.map((c) => [c.id, c.name, c.watcher, c.agent]),
  );
});

test('getContainersForStats should return empty array when collection is not initialized', async () => {
  vi.resetModules();
  const freshContainer = await import('./container.js');
  const result = freshContainer.getContainersForStats();
  expect(result).toEqual([]);
});

test('getContainersForStats mutation isolation: mutating projection does not affect store', async () => {
  const containerExample = createContainerFixture();
  seedContainer(containerExample);

  const result = container.getContainersForStats({});
  const projection = result[0];

  // Mutate the projected image sub-object
  (projection.image as Record<string, unknown>).id = 'MUTATED';
  (projection.image as Record<string, unknown>).name = 'MUTATED';
  projection.watcher = 'MUTATED';

  // The stored container's values are unchanged — re-fetch to confirm
  const rawResult = container.getContainersRaw({});
  expect(rawResult[0].image.id).toBe(containerExample.image.id);
  expect(rawResult[0].image.name).toBe(containerExample.image.name);
  expect(rawResult[0].watcher).toBe(containerExample.watcher);
});

test('getContainersForStats should return undefined agent for containers without agent field', async () => {
  const containerExample = createContainerFixture();
  // No agent field
  seedContainer(containerExample);

  const result = container.getContainersForStats({});

  expect(result[0].agent).toBeUndefined();
});

test('cloneContainer should preserve Map values', () => {
  // A Map does not survive the JSON TEXT column labels are stored in (it
  // would flatten to '{}'), so this exercises cloneContainer's own
  // structuredClone-based copy directly rather than a stored-and-reread
  // round trip — the guarantee under test is cloning, not persistence.
  const metadataByKey = new Map([['release', '2026.03.05']]);
  const containerExample = createContainerFixture();
  containerExample.labels = {
    metadataByKey,
  } as unknown as Record<string, string>;

  const cloned = container.cloneContainer(containerExample);

  expect(cloned.labels.metadataByKey).toBeInstanceOf(Map);
  expect((cloned.labels.metadataByKey as unknown as Map<string, string>).get('release')).toBe(
    '2026.03.05',
  );
});

test('getContainer should return 1 container by id', async () => {
  const containerExample = createContainerFixture({ id: '132456789' });
  seedContainer(containerExample);
  const result = container.getContainer('132456789');
  expect(result?.name).toEqual(containerExample.name);
});

test('getContainer should redact sensitive env values by default', async () => {
  const containerExample = createContainerFixture({
    id: '132456789',
    details: {
      ports: [],
      volumes: [],
      env: [{ key: 'DB_PASSWORD', value: 'raw-secret' }],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainer('132456789');

  expect(result?.details.env[0]).toEqual({
    key: 'DB_PASSWORD',
    value: '[REDACTED]',
    sensitive: true,
  });
  expect(container.getContainerRaw('132456789')?.details.env[0].value).toBe('[REDACTED]');
});

test('getContainer should always redact sensitive env values', async () => {
  const containerExample = createContainerFixture({
    id: '132456789',
    details: {
      ports: [],
      volumes: [],
      env: [{ key: 'DB_PASSWORD', value: 'raw-secret' }],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainer('132456789');

  expect(result?.details.env[0]).toEqual({
    key: 'DB_PASSWORD',
    value: '[REDACTED]',
    sensitive: true,
  });
});

test('getContainerRaw should return env values redacted at rest', async () => {
  const containerExample = createContainerFixture({
    id: '132456789',
    details: {
      ports: [],
      volumes: [],
      env: [{ key: 'DB_PASSWORD', value: 'raw-secret' }],
    },
  });
  seedContainer(containerExample);

  const result = container.getContainerRaw('132456789');

  expect(result?.details.env[0]).toEqual({
    key: 'DB_PASSWORD',
    value: '[REDACTED]',
    sensitive: true,
  });
});

test('getContainerRaw should return undefined when not found', async () => {
  const result = container.getContainerRaw('nonexistent');
  expect(result).toBeUndefined();
});

test('getContainer should return undefined when not found', async () => {
  const result = container.getContainer('123456789');
  expect(result).toEqual(undefined);
});

test('getContainers should return empty array when collection is not initialized', async () => {
  vi.resetModules();
  const freshContainer = await import('./container.js');
  const result = freshContainer.getContainers();
  expect(result).toEqual([]);
});

test('getContainers should filter by query parameters', async () => {
  const containerExample = createContainerFixture({ id: 'c1', watcher: 'test' });
  seedContainer(containerExample);
  const result = container.getContainers({ watcher: 'test' });
  expect(result).toHaveLength(1);
  expect(result[0].id).toBe('c1');
});

test('getContainers should ignore unsafe prototype-related query keys', async () => {
  const containerExample = createContainerFixture({ id: 'c1', watcher: 'safe-watcher' });
  seedContainer(containerExample);

  const result = container.getContainers({
    watcher: 'safe-watcher',
    '__proto__.polluted': 'x',
    'constructor.prototype.bad': 'x',
    prototype: 'x',
  } as Record<string, unknown>);
  expect(result).toHaveLength(1);
  expect(result[0].id).toBe('c1');
});

test('getContainers should reuse cache for equivalent queries with different key order', async () => {
  seedContainer(createContainerFixture());
  // A cache hit never calls db.prepare again — spying on the real driver
  // stands in for the old assertion that the (now-retired) LokiJS
  // collection's find() was not called a second time.
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers({ watcher: 'watcher-1', status: 'running' });
  container.getContainers({ status: 'running', watcher: 'watcher-1' });

  expect(prepareSpy).toHaveBeenCalledTimes(1);
});

test('getContainers should exclude temporary rollback containers when requested by internal query flag', async () => {
  seedContainer(
    createContainerFixture({
      id: 'visible-container',
      name: 'service',
    }),
  );
  seedContainer(
    createContainerFixture({
      id: 'rollback-container',
      name: 'service-old-1773933154786',
    }),
  );

  const results = container.getContainers({ excludeRollbackContainers: true });
  const total = container.getContainerCount({ excludeRollbackContainers: true });

  expect(results.map((item) => item.name)).toEqual(['service']);
  expect(total).toBe(1);
});

test('getContainers should invalidate excludeRollbackContainers query caches after rollback-name transitions', async () => {
  seedContainer(
    createContainerFixture({
      id: 'transitioning-container',
      name: 'service',
    }),
  );
  // A cache hit never calls db.prepare again — spying on the real driver
  // stands in for the old assertion that the (now-retired) LokiJS
  // collection's find() was not called a second time.
  const prepareSpy = vi.spyOn(db, 'prepare');

  expect(container.getContainerCount({ excludeRollbackContainers: true })).toBe(1);
  const readCountAfterWarm = prepareSpy.mock.calls.length;

  expect(container.getContainerCount({ excludeRollbackContainers: true })).toBe(1);
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterWarm);

  container.updateContainer(
    createContainerFixture({
      id: 'transitioning-container',
      name: 'service-old-1773933154786',
    }),
  );

  expect(container.getContainerCount({ excludeRollbackContainers: true })).toBe(0);
  expect(prepareSpy.mock.calls.length).toBeGreaterThan(readCountAfterWarm);
});

test('getContainers cache invalidation should safely handle query paths that traverse non-objects', async () => {
  seedContainer(
    createContainerFixture({
      id: 'container-path-traversal',
      name: 'container-path-traversal',
    }),
  );
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers({ 'name.value': 'never-matches' });
  const readCountAfterWarm = prepareSpy.mock.calls.length;
  container.getContainers({ 'name.value': 'never-matches' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterWarm);

  // updateContainer issues its own db.prepare calls (a SELECT by id plus an
  // UPDATE) that share the same spy as getContainers's full-table scan, so
  // the read-count baseline has to be retaken here rather than reusing
  // readCountAfterWarm from before the write.
  container.updateContainer(
    createContainerFixture({
      id: 'container-path-traversal',
      name: 'container-path-traversal',
      status: 'running',
    }),
  );
  const readCountAfterUpdate = prepareSpy.mock.calls.length;

  container.getContainers({ 'name.value': 'never-matches' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterUpdate);
});

test('deleteContainer should do nothing when container is not found', async () => {
  const spyEvent = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer('nonexistent-id');
  expect(spyEvent).not.toHaveBeenCalled();
});

test('deleteContainer should delete doc and emit an event', async () => {
  const containerExample = createContainerFixture();
  seedContainer(containerExample);
  const spyEvent = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer(containerExample.id);
  expect(spyEvent).toHaveBeenCalled();
  expect(container.getContainer(containerExample.id)).toBeUndefined();
});

test('deleteContainer should redact sensitive env values in the remove event payload', async () => {
  const containerExample = createContainerFixture({
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'DB_PASSWORD', value: 'secret-pass' },
        { key: 'NODE_ENV', value: 'production' },
      ],
    },
  });
  seedContainer(containerExample);
  const spyEvent = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer(containerExample.id);

  const emittedPayload = spyEvent.mock.calls[0][0];
  expect(JSON.stringify(emittedPayload)).not.toContain('secret-pass');
  expect(emittedPayload.details.env).toEqual([
    { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'NODE_ENV', value: 'production', sensitive: false },
  ]);
});

test('deleteContainer should forward replacementExpected on the remove event payload', async () => {
  const containerExample = createContainerFixture();
  seedContainer(containerExample);
  const spyEvent = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer(containerExample.id, { replacementExpected: true });
  expect(spyEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      id: containerExample.id,
      replacementExpected: true,
    }),
  );
});

test('updateContainer should default security to undefined when container and store both lack it', async () => {
  const containerToSave = createContainerFixture();
  const updated = container.updateContainer(containerToSave);
  expect(updated.security).toBeUndefined();
});

test('insertContainer should pick up cached security state when container has none', async () => {
  const securityData = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: new Date().toISOString(),
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      vulnerabilities: [],
    },
  };
  container.cacheSecurityState('test', 'test', securityData);
  const result = container.insertContainer(createContainerFixture());
  expect(result.security).toEqual(securityData);
});

test('insertContainer should clear cached security state after consuming it', async () => {
  const securityData = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: new Date().toISOString(),
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      vulnerabilities: [],
    },
  };
  container.cacheSecurityState('test', 'test', securityData);
  container.insertContainer(createContainerFixture());
  expect(container.getCachedSecurityState('test', 'test')).toBeUndefined();
});

test('cacheSecurityState should refresh existing cache entries', async () => {
  container.clearAllCachedSecurityState();
  container.cacheSecurityState('refresh', 'entry', { status: 'old' });
  container.cacheSecurityState('refresh', 'entry', { status: 'new' });

  expect(container.getCachedSecurityState('refresh', 'entry')).toEqual({ status: 'new' });
  container.clearCachedSecurityState('refresh', 'entry');
});

test('cacheSecurityState should bound prune work per write', async () => {
  container.clearAllCachedSecurityState();
  const originalEntries = Map.prototype.entries;
  let totalEntrySteps = 0;
  let maxEntryStepsPerWrite = 0;

  const entriesSpy = vi.spyOn(Map.prototype, 'entries').mockImplementation(function () {
    const iterator = originalEntries.call(this);
    return {
      next() {
        totalEntrySteps += 1;
        return iterator.next();
      },
      [Symbol.iterator]() {
        return this;
      },
    } as IterableIterator<[unknown, unknown]>;
  });

  try {
    for (let index = 0; index < 30; index += 1) {
      const entryStepsBeforeWrite = totalEntrySteps;
      container.cacheSecurityState('counter-prune', `entry-${index}`, { status: 'ok', index });
      maxEntryStepsPerWrite = Math.max(
        maxEntryStepsPerWrite,
        totalEntrySteps - entryStepsBeforeWrite,
      );
    }

    expect(maxEntryStepsPerWrite).toBeLessThanOrEqual(12);
  } finally {
    entriesSpy.mockRestore();
    container.clearAllCachedSecurityState();
  }
});

test('cacheSecurityState should prune expired entries before adding fresh entries', async () => {
  vi.useFakeTimers();
  try {
    container.clearAllCachedSecurityState();
    vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
    container.cacheSecurityState('ttl-prune', 'stale', { status: 'old' });
    vi.advanceTimersByTime(container.SECURITY_STATE_CACHE_TTL_MS + 1);
    container.cacheSecurityState('ttl-prune', 'fresh', { status: 'new' });

    expect(container.getCachedSecurityState('ttl-prune', 'stale')).toBeUndefined();
    expect(container.getCachedSecurityState('ttl-prune', 'fresh')).toEqual({ status: 'new' });
  } finally {
    vi.useRealTimers();
    container.clearAllCachedSecurityState();
  }
});

test('insertContainer should not overwrite explicit security state with cache', async () => {
  const cachedSecurity = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:old',
      scannedAt: new Date().toISOString(),
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      vulnerabilities: [],
    },
  };
  const explicitSecurity = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:new',
      scannedAt: new Date().toISOString(),
      status: 'blocked',
      blockSeverities: ['CRITICAL'],
      blockingCount: 1,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
      vulnerabilities: [{ id: 'CVE-999', severity: 'CRITICAL' }],
    },
  };
  container.cacheSecurityState('test', 'test', cachedSecurity);
  const result = container.insertContainer(createContainerFixture({ security: explicitSecurity }));
  expect(result.security).toEqual(explicitSecurity);
});

// #386: security-state cache must not cross-contaminate between controller-local and agent containers
test('insertContainer local container (no agent) should still consume cached security state', async () => {
  const securityData = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: new Date().toISOString(),
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      vulnerabilities: [],
    },
  };
  container.cacheSecurityState('local', 'nginx', securityData);
  const result = container.insertContainer(
    createContainerFixture({ watcher: 'local', name: 'nginx', agent: undefined }),
  );
  expect(result.security).toEqual(securityData);
  expect(container.getCachedSecurityState('local', 'nginx')).toBeUndefined();
});

test('insertContainer agent container should NOT consume or clear cached security state for same watcher+name', async () => {
  const securityData = {
    scan: {
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: new Date().toISOString(),
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      vulnerabilities: [],
    },
  };
  container.cacheSecurityState('local', 'nginx', securityData);
  const result = container.insertContainer(
    createContainerFixture({ watcher: 'local', name: 'nginx', agent: 'ml' }),
  );
  // agent container must NOT receive the controller's cached security state
  expect(result.security).toBeUndefined();
  // controller's local cache entry must remain intact
  expect(container.getCachedSecurityState('local', 'nginx')).toEqual(securityData);
  container.clearCachedSecurityState('local', 'nginx');
});

test('getCachedSecurityState should expire entries after cache TTL', async () => {
  vi.useFakeTimers();
  try {
    container.clearAllCachedSecurityState();
    vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));

    const securityData = {
      scan: {
        scanner: 'trivy',
        image: 'registry/image:1.2.3',
        scannedAt: new Date().toISOString(),
        status: 'passed',
        blockSeverities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [],
      },
    };
    container.cacheSecurityState('ttl', 'entry', securityData);

    vi.advanceTimersByTime(container.SECURITY_STATE_CACHE_TTL_MS + 1);

    expect(container.getCachedSecurityState('ttl', 'entry')).toBeUndefined();
  } finally {
    vi.useRealTimers();
    container.clearAllCachedSecurityState();
  }
});

test('cacheSecurityState should evict oldest entries when max size is exceeded', async () => {
  container.clearAllCachedSecurityState();
  const maxEntries = container.SECURITY_STATE_CACHE_MAX_ENTRIES;
  for (let index = 0; index <= maxEntries; index += 1) {
    container.cacheSecurityState('limit', `container-${index}`, { status: 'ok', index });
  }

  expect(container.getCachedSecurityState('limit', 'container-0')).toBeUndefined();
  expect(container.getCachedSecurityState('limit', `container-${maxEntries}`)).toEqual({
    status: 'ok',
    index: maxEntries,
  });

  for (let index = 0; index <= maxEntries; index += 1) {
    container.clearCachedSecurityState('limit', `container-${index}`);
  }
});

test('getContainers should evict oldest query cache entries when size cap is exceeded', async () => {
  seedContainer(createContainerFixture());
  const prepareSpy = vi.spyOn(db, 'prepare');
  const maxEntries = container.CONTAINERS_QUERY_CACHE_MAX_ENTRIES;

  for (let index = 0; index <= maxEntries; index += 1) {
    container.getContainers({ watcher: `watcher-${index}` });
  }
  const readCountAfterUniqueQueries = prepareSpy.mock.calls.length;

  container.getContainers({ watcher: 'watcher-0' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterUniqueQueries + 1);
});

test('getContainers query cache eviction should happen before inserting new entries at capacity', () => {
  seedContainer(createContainerFixture());

  const maxEntries = container.CONTAINERS_QUERY_CACHE_MAX_ENTRIES;
  for (let index = 0; index < maxEntries; index += 1) {
    container.getContainers({ watcher: `pre-evict-${index}` });
  }

  const queryCache = container._getContainersQueryCacheForTests();
  const originalSet = queryCache.set.bind(queryCache);
  const cacheSizesBeforeSet: number[] = [];
  const setSpy = vi.spyOn(queryCache, 'set').mockImplementation((cacheKey, cacheValue) => {
    cacheSizesBeforeSet.push(queryCache.size);
    return originalSet(cacheKey, cacheValue);
  });

  try {
    container.getContainers({ watcher: 'pre-evict-next' });
    expect(cacheSizesBeforeSet).toEqual([maxEntries - 1]);
  } finally {
    setSpy.mockRestore();
  }
});

test('getContainers should retain unaffected query caches across inserts', async () => {
  seedContainer(
    createContainerFixture({
      id: 'watcher-a-1',
      name: 'watcher-a-1',
      watcher: 'watcher-a',
    }),
  );
  seedContainer(
    createContainerFixture({
      id: 'watcher-b-1',
      name: 'watcher-b-1',
      watcher: 'watcher-b',
    }),
  );
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers({ watcher: 'watcher-a' });
  container.getContainers({ watcher: 'watcher-b' });
  const readCountAfterWarm = prepareSpy.mock.calls.length;
  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterWarm);

  container.insertContainer(
    createContainerFixture({
      id: 'watcher-a-2',
      name: 'watcher-a-2',
      watcher: 'watcher-a',
    }),
  );
  const readCountBeforeAffectedAndUnaffectedReads = prepareSpy.mock.calls.length;

  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads);

  container.getContainers({ watcher: 'watcher-a' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads + 1);
});

test('getContainers should retain unaffected query caches across updates', async () => {
  seedContainer(
    createContainerFixture({
      id: 'watcher-a-1',
      name: 'watcher-a-1',
      watcher: 'watcher-a',
    }),
  );
  seedContainer(
    createContainerFixture({
      id: 'watcher-b-1',
      name: 'watcher-b-1',
      watcher: 'watcher-b',
    }),
  );
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers({ watcher: 'watcher-a' });
  container.getContainers({ watcher: 'watcher-b' });
  const readCountAfterWarm = prepareSpy.mock.calls.length;
  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterWarm);

  container.updateContainer(
    createContainerFixture({
      id: 'watcher-a-1',
      name: 'watcher-a-1',
      watcher: 'watcher-a',
      status: 'running',
    }),
  );
  const readCountBeforeAffectedAndUnaffectedReads = prepareSpy.mock.calls.length;

  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads);

  container.getContainers({ watcher: 'watcher-a' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads + 1);
});

test('getContainers should retain unaffected query caches across deletes', async () => {
  seedContainer(
    createContainerFixture({
      id: 'watcher-a-1',
      name: 'watcher-a-1',
      watcher: 'watcher-a',
    }),
  );
  seedContainer(
    createContainerFixture({
      id: 'watcher-b-1',
      name: 'watcher-b-1',
      watcher: 'watcher-b',
    }),
  );
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers({ watcher: 'watcher-a' });
  container.getContainers({ watcher: 'watcher-b' });
  const readCountAfterWarm = prepareSpy.mock.calls.length;
  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterWarm);

  container.deleteContainer('watcher-a-1');
  const readCountBeforeAffectedAndUnaffectedReads = prepareSpy.mock.calls.length;

  container.getContainers({ watcher: 'watcher-b' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads);

  container.getContainers({ watcher: 'watcher-a' });
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeAffectedAndUnaffectedReads + 1);
});

test('getContainers should cache validated results and invalidate cache after writes', async () => {
  seedContainer(createContainerFixture());
  const prepareSpy = vi.spyOn(db, 'prepare');

  container.getContainers();
  const readCountAfterFirstGet = prepareSpy.mock.calls.length;
  container.getContainers();
  expect(prepareSpy.mock.calls.length).toBe(readCountAfterFirstGet);

  container.insertContainer(
    createContainerFixture({
      id: 'cache-test-insert',
      name: 'cache-test-insert',
    }),
  );
  const readCountBeforeGetAfterWrite = prepareSpy.mock.calls.length;
  container.getContainers();
  expect(prepareSpy.mock.calls.length).toBe(readCountBeforeGetAfterWrite + 1);
});

test('getContainers should isolate nested objects from cached query results', async () => {
  seedContainer(createContainerFixture());
  const prepareSpy = vi.spyOn(db, 'prepare');

  const firstRead = container.getContainers();
  firstRead[0].image.tag.value = 'tampered';

  const secondRead = container.getContainers();

  expect(prepareSpy).toHaveBeenCalledTimes(1);
  expect(secondRead[0].image.tag.value).toBe('version');
});

test('getContainers should clone cached cyclic structures without throwing', () => {
  const containerExample = createContainerFixture();
  const cyclicLabels: Record<string, unknown> = { key: 'value' };
  cyclicLabels.self = cyclicLabels;
  containerExample.labels = cyclicLabels as Record<string, string>;

  container._setContainersQueryCacheEntriesForTests([['[]', [containerExample]]]);

  let result: ReturnType<typeof container.getContainers> = [];
  expect(() => {
    result = container.getContainers({});
  }).not.toThrow();

  const clonedLabels = result[0].labels as Record<string, unknown>;
  expect(clonedLabels).not.toBe(containerExample.labels);
  expect(clonedLabels.self).toBe(clonedLabels);
});

test('security state prune should remove expired entries and trim oldest active entries', () => {
  const nowMs = Date.now();
  const maxEntries = container.SECURITY_STATE_CACHE_MAX_ENTRIES;
  container._setSecurityStateCacheEntryForTests('expired::entry', {
    security: { stale: true },
    expiresAt: nowMs - 1,
  });
  for (let index = 0; index <= maxEntries; index += 1) {
    container._setSecurityStateCacheEntryForTests(`active::${index}`, {
      security: { index },
      expiresAt: nowMs + 60_000,
    });
  }

  container._pruneSecurityStateCacheForTests(nowMs);

  expect(container.getCachedSecurityState('expired', 'entry')).toBeUndefined();
  expect(container.getCachedSecurityState('active', '0')).toBeUndefined();
  expect(container.getCachedSecurityState('active', `${maxEntries}`)).toEqual({
    index: maxEntries,
  });
});

test('security state size enforcement should stop when iterator returns undefined keys', () => {
  const maxEntries = container.SECURITY_STATE_CACHE_MAX_ENTRIES;
  for (let index = 0; index <= maxEntries; index += 1) {
    container._setSecurityStateCacheEntryForTests(`edge_${index}`, {
      security: { index },
      expiresAt: Date.now() + 60_000,
    });
  }

  const securityCache = container._getSecurityStateCacheForTests();
  const keysSpy = vi.spyOn(securityCache, 'keys').mockImplementation(
    () =>
      ({
        next: () => ({ done: false, value: undefined }),
        [Symbol.iterator]() {
          return this;
        },
      }) as IterableIterator<string>,
  );

  try {
    container._enforceSecurityStateCacheSizeLimitForTests();
    expect(securityCache.size).toBe(maxEntries + 1);
  } finally {
    keysSpy.mockRestore();
  }
});

test('container query cache invalidation should tolerate malformed cache keys', () => {
  container._setContainersQueryCacheEntriesForTests([
    ['{"invalid":"shape"}', []],
    ['[["watcher","test"],["broken-entry"]]', []],
    ['{invalid-json', []],
  ]);

  expect(() => container._invalidateContainersCacheForMutationForTests({}, {})).not.toThrow();
  expect(container._getContainersQueryCacheForTests().size).toBe(0);
});

test('container query cache invalidation should avoid parsing cache keys during mutation lookups', () => {
  const watcherAKey = '[["watcher","watcher-a"]]';
  const watcherBKey = '[["watcher","watcher-b"]]';
  container._setContainersQueryCacheEntriesForTests([
    [watcherAKey, []],
    [watcherBKey, []],
  ]);

  const parseSpy = vi.spyOn(JSON, 'parse');
  try {
    parseSpy.mockClear();
    container._invalidateContainersCacheForMutationForTests(undefined, { watcher: 'watcher-a' });

    expect(parseSpy).not.toHaveBeenCalled();
    expect(container._getContainersQueryCacheForTests().has(watcherAKey)).toBe(false);
    expect(container._getContainersQueryCacheForTests().has(watcherBKey)).toBe(true);
  } finally {
    parseSpy.mockRestore();
  }
});

test('container query cache indexing should reuse existing reverse-index sets for shared values', () => {
  const cacheKeyOne = '[["watcher","watcher-a"],["status","running"]]';
  const cacheKeyTwo = '[["watcher","watcher-a"],["name","api"]]';
  container._setContainersQueryCacheEntriesForTests([
    [cacheKeyOne, []],
    [cacheKeyTwo, []],
  ]);

  const watcherValueSet = container
    ._getContainersQueryCacheReverseIndexForTests()
    .get('watcher')
    ?.get(JSON.stringify('watcher-a'));
  expect(watcherValueSet?.has(cacheKeyOne)).toBe(true);
  expect(watcherValueSet?.has(cacheKeyTwo)).toBe(true);

  container._deleteContainersQueryCacheEntryForTests(cacheKeyOne);
  expect(watcherValueSet?.has(cacheKeyTwo)).toBe(true);
});

test('container query cache invalidation should keep candidate entries when full query does not match', () => {
  const cacheKey = '[["watcher","watcher-a"],["status","paused"]]';
  container._setContainersQueryCacheEntriesForTests([[cacheKey, []]]);

  container._invalidateContainersCacheForMutationForTests(undefined, {
    watcher: 'watcher-a',
    status: 'running',
  });

  expect(container._getContainersQueryCacheForTests().has(cacheKey)).toBe(true);
});

test('security state incremental prune should reset iterator when cache is empty', () => {
  const nowMs = Date.now();
  container._setSecurityStateCacheEntryForTests('incremental_seed', {
    security: { seeded: true },
    expiresAt: nowMs + 60_000,
  });
  container._pruneSecurityStateCacheIncrementallyForTests(nowMs);
  container.clearAllCachedSecurityState();

  expect(() => container._pruneSecurityStateCacheIncrementallyForTests(nowMs)).not.toThrow();
});

test('container query cache indexing should tolerate non-serializable query values', () => {
  const originalStringify = JSON.stringify;
  const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
    if (value === 'trigger-nonjson') {
      throw new Error('cannot stringify');
    }
    return originalStringify(value as never, replacer as never, space as never);
  });

  try {
    const cacheKey = '[["watcher","trigger-nonjson"]]';
    container._setContainersQueryCacheEntriesForTests([[cacheKey, []]]);
    container._invalidateContainersCacheForMutationForTests(undefined, {
      watcher: 'trigger-nonjson',
    });
    expect(container._getContainersQueryCacheForTests().has(cacheKey)).toBe(false);
  } finally {
    stringifySpy.mockRestore();
  }
});

test('container query cache entry delete should ignore orphan cache metadata misses', () => {
  const cache = container._getContainersQueryCacheForTests();
  cache.set('orphan-cache-key', []);

  expect(() =>
    container._deleteContainersQueryCacheEntryForTests('orphan-cache-key'),
  ).not.toThrow();
  expect(cache.has('orphan-cache-key')).toBe(false);
});

test('container query cache entry delete should tolerate missing reverse-index path maps', () => {
  const cacheKey = '[["watcher","watcher-a"]]';
  container._setContainersQueryCacheEntriesForTests([[cacheKey, []]]);
  container._getContainersQueryCacheReverseIndexForTests().delete('watcher');

  expect(() => container._deleteContainersQueryCacheEntryForTests(cacheKey)).not.toThrow();
  expect(container._getContainersQueryCacheForTests().has(cacheKey)).toBe(false);
});

test('container query cache entry delete should tolerate missing reverse-index value sets', () => {
  const cacheKey = '[["watcher","watcher-a"]]';
  container._setContainersQueryCacheEntriesForTests([[cacheKey, []]]);
  const pathValueMap = container._getContainersQueryCacheReverseIndexForTests().get('watcher');
  pathValueMap?.delete(JSON.stringify('watcher-a'));

  expect(() => container._deleteContainersQueryCacheEntryForTests(cacheKey)).not.toThrow();
  expect(container._getContainersQueryCacheForTests().has(cacheKey)).toBe(false);
});

test('container query cache invalidation should evict candidate keys with missing parsed entries', () => {
  const cacheKey = '[["watcher","watcher-a"]]';
  container._setContainersQueryCacheEntriesForTests([[cacheKey, []]]);
  container._getContainersQueryCacheParsedEntriesForTests().delete(cacheKey);

  container._invalidateContainersCacheForMutationForTests(undefined, { watcher: 'watcher-a' });

  expect(container._getContainersQueryCacheForTests().has(cacheKey)).toBe(false);
});

test('getContainers query cache eviction should stop when iterator returns undefined keys', () => {
  seedContainer(createContainerFixture());

  const maxEntries = container.CONTAINERS_QUERY_CACHE_MAX_ENTRIES;
  for (let index = 0; index <= maxEntries; index += 1) {
    container.getContainers({ watcher: `evict-${index}` });
  }

  const queryCache = container._getContainersQueryCacheForTests();
  const keysSpy = vi.spyOn(queryCache, 'keys').mockImplementation(
    () =>
      ({
        next: () => ({ done: false, value: undefined }),
        [Symbol.iterator]() {
          return this;
        },
      }) as IterableIterator<string>,
  );
  try {
    container.getContainers({ watcher: 'evict-extra' });
    expect(queryCache.size).toBe(maxEntries + 1);
  } finally {
    keysSpy.mockRestore();
  }
});

test('getContainers defensive cache eviction should remove oldest key after a transient iterator miss', () => {
  seedContainer(createContainerFixture());

  const maxEntries = container.CONTAINERS_QUERY_CACHE_MAX_ENTRIES;
  for (let index = 0; index < maxEntries; index += 1) {
    container.getContainers({ watcher: `defensive-${index}` });
  }

  const queryCache = container._getContainersQueryCacheForTests();
  const oldestKey = '[["watcher","defensive-0"]]';
  const originalKeys = queryCache.keys.bind(queryCache);
  const keysSpy = vi
    .spyOn(queryCache, 'keys')
    .mockImplementationOnce(
      () =>
        ({
          next: () => ({ done: false, value: undefined }),
          [Symbol.iterator]() {
            return this;
          },
        }) as IterableIterator<string>,
    )
    .mockImplementation(() => originalKeys());

  try {
    container.getContainers({ watcher: 'defensive-next' });

    expect(queryCache.size).toBe(maxEntries);
    expect(queryCache.has(oldestKey)).toBe(false);
  } finally {
    keysSpy.mockRestore();
  }
});

test('getValueByPath helper should reject unsafe and invalid traversal paths', () => {
  expect(
    container._getValueByPathForTests({ safe: { value: 'ok' } }, '__proto__.polluted'),
  ).toBeUndefined();
  expect(container._getValueByPathForTests({ name: 'plain-string' }, 'name.value')).toBeUndefined();
});

describe('hasContainerChanged', () => {
  test('should return false for identical containers', () => {
    const a = createContainerFixture();
    const b = createContainerFixture();
    expect(container.hasContainerChanged(a, b)).toBe(false);
  });

  test('should return true when updateAvailable changes', () => {
    const a = createContainerFixture({ updateAvailable: false });
    const b = createContainerFixture({ updateAvailable: true });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when result.tag changes', () => {
    const a = createContainerFixture({ result: { tag: '1.0.0' } });
    const b = createContainerFixture({ result: { tag: '2.0.0' } });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when result.digest changes', () => {
    const a = createContainerFixture({ result: { tag: 'v1', digest: 'sha256:aaa' } });
    const b = createContainerFixture({ result: { tag: 'v1', digest: 'sha256:bbb' } });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when status changes', () => {
    const a = createContainerFixture({ status: 'running' });
    const b = createContainerFixture({ status: 'stopped' });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when error appears', () => {
    const a = createContainerFixture();
    const b = createContainerFixture({ error: { message: 'connection refused' } });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when error is cleared', () => {
    const a = createContainerFixture({ error: { message: 'connection refused' } });
    const b = createContainerFixture();
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when image.tag.value changes', () => {
    const a = createContainerFixture();
    const imageB = {
      ...createContainerFixture().image,
      tag: { value: 'new-version', semver: false },
    };
    const b = createContainerFixture({ image: imageB });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when declarative update policy metadata changes', () => {
    const a = createContainerFixture({
      updatePolicy: {
        maturityMode: 'mature',
        maturityMinAgeDays: 7,
        skipDigests: ['sha256:a'],
      },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7, skipDigests: ['sha256:a'] },
        label: {},
      },
      updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'env' },
      updatePolicyOverrides: { skipDigests: ['sha256:a'] },
    });
    const b = createContainerFixture({
      updatePolicy: {
        maturityMode: 'mature',
        maturityMinAgeDays: 14,
        skipDigests: ['sha256:a'],
      },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7, skipDigests: ['sha256:a'] },
        label: { maturityMinAgeDays: 14 },
      },
      updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'label' },
      updatePolicyOverrides: { skipDigests: ['sha256:a'] },
    });

    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return true when security state changes', () => {
    const a = createContainerFixture({ security: undefined });
    const b = createContainerFixture({
      security: { scan: { scanner: 'trivy', status: 'passed' } },
    });
    expect(container.hasContainerChanged(a, b)).toBe(true);
  });

  test('should return false when security has same data in different key order', () => {
    const a = createContainerFixture({
      security: {
        scan: {
          scanner: 'trivy',
          image: 'registry/image:1.2.3',
          scannedAt: '2024-01-01T00:00:00.000Z',
          status: 'passed',
          blockSeverities: [],
          blockingCount: 0,
          summary: {
            unknown: 0,
            low: 0,
            medium: 0,
            high: 0,
            critical: 0,
          },
          vulnerabilities: [],
        },
      },
    });
    const b = createContainerFixture({
      security: {
        scan: {
          vulnerabilities: [],
          summary: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            unknown: 0,
          },
          blockingCount: 0,
          blockSeverities: [],
          status: 'passed',
          scannedAt: '2024-01-01T00:00:00.000Z',
          image: 'registry/image:1.2.3',
          scanner: 'trivy',
        },
      },
    });

    expect(container.hasContainerChanged(a, b)).toBe(false);
  });

  test('should reuse cached security hashes across repeated comparisons', () => {
    let securityOwnKeysCount = 0;
    const security = new Proxy(
      {
        scan: {
          scanner: 'trivy',
          image: 'registry/image:1.2.3',
          scannedAt: '2024-01-01T00:00:00.000Z',
          status: 'passed',
          blockSeverities: [],
          blockingCount: 0,
          summary: {
            unknown: 0,
            low: 0,
            medium: 0,
            high: 0,
            critical: 0,
          },
          vulnerabilities: [],
        },
      },
      {
        ownKeys(target) {
          securityOwnKeysCount += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    const a = createContainerFixture({
      id: 'container-security-hash-cache',
      security,
    });
    const b = createContainerFixture({
      id: 'container-security-hash-cache',
      security: {
        scan: {
          vulnerabilities: [],
          summary: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            unknown: 0,
          },
          blockingCount: 0,
          blockSeverities: [],
          status: 'passed',
          scannedAt: '2024-01-01T00:00:00.000Z',
          image: 'registry/image:1.2.3',
          scanner: 'trivy',
        },
      },
    });

    expect(container.hasContainerChanged(a, b)).toBe(false);
    const initialSecurityOwnKeysCount = securityOwnKeysCount;
    expect(initialSecurityOwnKeysCount).toBeGreaterThan(0);

    expect(container.hasContainerChanged(a, b)).toBe(false);
    expect(securityOwnKeysCount).toBe(initialSecurityOwnKeysCount);
  });

  test('updateContainer should reuse the stored security hash when the next payload omits security', () => {
    container.createCollections(db);

    let securityOwnKeysCount = 0;
    const security = new Proxy(
      {
        scan: {
          vulnerabilities: [],
          summary: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            unknown: 0,
          },
          blockingCount: 0,
          blockSeverities: [],
          status: 'passed',
          scannedAt: '2024-01-01T00:00:00.000Z',
          image: 'registry/image:1.2.3',
          scanner: 'trivy',
        },
      },
      {
        ownKeys(target) {
          securityOwnKeysCount += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    const existingContainer = createContainerFixture({
      id: 'stored-security-hash-cache',
      updateAvailable: false,
      security,
    });

    container.insertContainer(existingContainer);
    const initialSecurityOwnKeysCount = securityOwnKeysCount;
    expect(initialSecurityOwnKeysCount).toBeGreaterThan(0);

    const updatedContainer = container.updateContainer({
      ...existingContainer,
      updateAvailable: true,
      security: undefined,
    });

    expect(updatedContainer).toBeDefined();
    expect(securityOwnKeysCount).toBe(initialSecurityOwnKeysCount);
  });

  test('should compare primitive security values without object hashing', () => {
    const a = createContainerFixture({ security: false as any });
    const b = createContainerFixture({ security: false as any });
    const c = createContainerFixture({ security: true as any });

    expect(container.hasContainerChanged(a, b)).toBe(false);
    expect(container.hasContainerChanged(a, c)).toBe(true);
  });

  test('should return false when only timestamp-like metadata differs', () => {
    const a = createContainerFixture({ updateDetectedAt: '2024-01-01T00:00:00Z' });
    const b = createContainerFixture({ updateDetectedAt: '2024-12-31T23:59:59Z' });
    expect(container.hasContainerChanged(a, b)).toBe(false);
  });
});

test('updateContainer should not emit when container data is unchanged', async () => {
  const containerToSave = createContainerFixture({
    id: 'unchanged-container',
    status: 'running',
    updateAvailable: false,
  });
  seedContainer(containerToSave);
  const spyEvent = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(containerToSave);

  // updateContainerRow always writes the current row regardless of whether
  // anything changed — there's no SQL equivalent of "was collection.update
  // called"; the behavior this test actually guards is that an unchanged
  // write doesn't emit a spurious update event.
  expect(container.getContainer('unchanged-container')?.status).toBe('running');
  expect(spyEvent).not.toHaveBeenCalled();
});

test('pending fresh state helpers should ignore invalid container identities', () => {
  container.markPendingFreshStateAfterManualUpdate({}, 100);
  container.markPendingFreshStateAfterManualUpdate({ watcher: '', name: 'nginx' }, 200);

  expect(container.getPendingFreshStateAfterManualUpdateAt({ watcher: 'docker', name: '' })).toBe(
    undefined,
  );
  expect(container._getPendingFreshStateAfterManualUpdateForTests().size).toBe(0);

  container.clearPendingFreshStateAfterManualUpdate({ watcher: 'docker', name: '' });
  expect(container._getPendingFreshStateAfterManualUpdateForTests().size).toBe(0);
});

test('pending fresh state helpers should store and clear agent-qualified keys', () => {
  container.markPendingFreshStateAfterManualUpdate(
    { agent: 'edge-a', watcher: 'docker', name: 'nginx' },
    123,
  );
  container.markPendingFreshStateAfterManualUpdate({ watcher: 'docker', name: 'redis' }, 456);

  expect(
    container.getPendingFreshStateAfterManualUpdateAt({
      agent: 'edge-a',
      watcher: 'docker',
      name: 'nginx',
    }),
  ).toBe(123);
  expect(
    container.getPendingFreshStateAfterManualUpdateAt({ watcher: 'docker', name: 'redis' }),
  ).toBe(456);
  expect([...container._getPendingFreshStateAfterManualUpdateForTests().entries()]).toEqual([
    ['edge-a::docker::nginx', 123],
    ['::docker::redis', 456],
  ]);

  container.clearPendingFreshStateAfterManualUpdate({
    agent: 'edge-a',
    watcher: 'docker',
    name: 'nginx',
  });
  container.clearPendingFreshStateAfterManualUpdate({ watcher: 'docker', name: 'redis' });

  expect(container._getPendingFreshStateAfterManualUpdateForTests().size).toBe(0);
});

// Rollback container SSE suppression tests

test('insertContainer with a rollback-named container should NOT emit emitContainerAdded', () => {
  const spyAdded = vi.spyOn(event, 'emitContainerAdded');
  container.insertContainer(createContainerFixture({ name: 'service-old-1773933154786' }));
  expect(spyAdded).not.toHaveBeenCalled();
});

test('insertContainer with a normal container name DOES emit emitContainerAdded', () => {
  const spyAdded = vi.spyOn(event, 'emitContainerAdded');
  container.insertContainer(createContainerFixture({ name: 'service' }));
  expect(spyAdded).toHaveBeenCalledTimes(1);
});

test('updateContainer where the resulting name matches the rollback pattern does NOT emit emitContainerUpdated', () => {
  const spyUpdated = vi.spyOn(event, 'emitContainerUpdated');
  container.updateContainer(createContainerFixture({ name: 'api-old-1773933154786' }));
  expect(spyUpdated).not.toHaveBeenCalled();
});

test('updateContainer where a rollback-named container is renamed back to a normal name DOES emit emitContainerUpdated', () => {
  seedContainer(
    createContainerFixture({
      id: 'un-rollback-container',
      name: 'service-old-1773933154786',
      status: 'running',
    }),
  );
  const spyUpdated = vi.spyOn(event, 'emitContainerUpdated');

  // Simulate rollback monitor restoring the original name — the final name is no longer rollback-patterned
  container.updateContainer(
    createContainerFixture({
      id: 'un-rollback-container',
      name: 'service',
      status: 'running',
    }),
  );

  expect(spyUpdated).toHaveBeenCalledTimes(1);
  expect(spyUpdated.mock.calls[0][0]).toMatchObject({ name: 'service' });
});

test('updateContainer with a name-only delta (docker rename) DOES emit emitContainerUpdated', () => {
  seedContainer(
    createContainerFixture({ id: 'renamed-container', name: 'old-name', status: 'running' }),
  );
  const spyUpdated = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(
    createContainerFixture({ id: 'renamed-container', name: 'new-name', status: 'running' }),
  );

  expect(spyUpdated).toHaveBeenCalledTimes(1);
  expect(spyUpdated.mock.calls[0][0]).toMatchObject({ name: 'new-name' });
});

test('updateContainer with a displayName-only delta DOES emit emitContainerUpdated', () => {
  seedContainer(
    createContainerFixture({
      id: 'redisplayed-container',
      name: 'same-name',
      displayName: 'Old Display Name',
      status: 'running',
    }),
  );
  const spyUpdated = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(
    createContainerFixture({
      id: 'redisplayed-container',
      name: 'same-name',
      displayName: 'New Display Name',
      status: 'running',
    }),
  );

  expect(spyUpdated).toHaveBeenCalledTimes(1);
  expect(spyUpdated.mock.calls[0][0]).toMatchObject({ displayName: 'New Display Name' });
});

test('updateContainer with no delta at all does NOT emit emitContainerUpdated', () => {
  seedContainer(
    createContainerFixture({ id: 'unchanged-container', name: 'steady', status: 'running' }),
  );
  const spyUpdated = vi.spyOn(event, 'emitContainerUpdated');

  container.updateContainer(
    createContainerFixture({ id: 'unchanged-container', name: 'steady', status: 'running' }),
  );

  expect(spyUpdated).not.toHaveBeenCalled();
});

describe('container unhealthy transition emission', () => {
  function healthFixture(overrides: Record<string, any>) {
    const fixture = createContainerFixture(overrides);
    return {
      ...fixture,
      details: {
        ports: [],
        volumes: [],
        env: [],
        ...fixture.details,
        ...(overrides.details ?? {}),
      },
    };
  }
  function initialize(existing?: any) {
    if (existing) {
      seedContainer(existing);
    }
  }

  test('fresh unhealthy insert has no previous baseline and does not emit', () => {
    initialize();
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
    container.insertContainer(createContainerFixture({ health: 'unhealthy' }));
    expect(emitted).not.toHaveBeenCalled();
  });

  test('update fallback stores first-observation unhealthy without emitting a transition', () => {
    initialize();
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
    const incoming = healthFixture({ id: 'unknown-unhealthy', health: 'unhealthy' });

    const result = container.updateContainer(incoming);

    expect(result).toMatchObject({ id: 'unknown-unhealthy', health: 'unhealthy' });
    expect(container.getContainer('unknown-unhealthy')).toMatchObject({
      id: 'unknown-unhealthy',
      health: 'unhealthy',
    });
    expect(emitted).not.toHaveBeenCalled();
  });

  test('unhealthy transition payload redacts sensitive env values', () => {
    const env = [
      { key: 'DB_PASSWORD', value: 'secret-pass' },
      { key: 'NODE_ENV', value: 'production' },
    ];
    const existing = healthFixture({ health: 'healthy', details: { env } });
    initialize(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
    container.updateContainer({ ...existing, health: 'unhealthy' });

    const emittedPayload = emitted.mock.calls[0][0];
    expect(JSON.stringify(emittedPayload)).not.toContain('secret-pass');
    expect(emittedPayload.container?.details.env).toEqual([
      { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
      { key: 'NODE_ENV', value: 'production', sensitive: false },
    ]);
  });

  test('healthy to unhealthy emits even when health is the only changed field', () => {
    const existing = healthFixture({ health: 'healthy', details: { startedAt: '2026-01-01' } });
    initialize(existing);
    const emittedHealthTransition = vi.spyOn(event, 'emitContainerHealthTransition');
    const emittedContainerUpdate = vi.spyOn(event, 'emitContainerUpdated');
    container.updateContainer({ ...existing, health: 'unhealthy' });
    expect(emittedHealthTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: existing.name,
        previousHealth: 'healthy',
        health: 'unhealthy',
      }),
    );
    expect(emittedContainerUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existing.id,
        health: 'unhealthy',
      }),
    );
  });

  test.each([
    {
      title: 'health was never observed and startedAt is unchanged',
      existingDetails: { startedAt: '2026-01-01T00:00:00.000Z' },
      incomingDetails: { startedAt: '2026-01-01T00:00:00.000Z' },
    },
    {
      title: 'health was never observed and startedAt is absent on both sides',
      existingDetails: {},
      incomingDetails: {},
    },
    {
      title: 'startedAt appears for the first time on a record without observed health',
      existingDetails: {},
      incomingDetails: { startedAt: '2026-01-01T00:00:00.000Z' },
    },
  ])('does not emit when $title', ({ existingDetails, incomingDetails }) => {
    const existing = healthFixture({ health: undefined, details: existingDetails });
    initialize(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer({
      ...existing,
      health: 'unhealthy',
      details: { ...existing.details, ...incomingDetails },
    });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('does not treat differing startedAt values as a restart without an observed health baseline', () => {
    const existing = healthFixture({
      health: undefined,
      details: { startedAt: '2026-01-01T00:00:00.000Z' },
    });
    initialize(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer({
      ...existing,
      health: 'unhealthy',
      details: { ...existing.details, startedAt: '2026-01-02T00:00:00.000Z' },
    });

    expect(emitted).not.toHaveBeenCalled();
  });

  test.each([
    { previous: 'unhealthy', incoming: 'unhealthy', change: { status: 'stopped' } },
    { previous: 'unhealthy', incoming: 'healthy', change: {} },
    { previous: 'unhealthy', incoming: undefined, change: {} },
  ])(
    'does not emit for previous=$previous incoming=$incoming',
    ({ previous, incoming, change }) => {
      const existing = healthFixture({
        health: previous,
        status: 'running',
        details: { startedAt: '2026-01-01T00:00:00.000Z' },
      });
      initialize(existing);
      const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
      container.updateContainer({ ...existing, ...change, health: incoming });
      expect(emitted).not.toHaveBeenCalled();
    },
  );

  test('consecutive unhealthy observations emit again when startedAt changes', () => {
    const existing = healthFixture({
      health: 'unhealthy',
      details: { startedAt: '2026-01-01T00:00:00.000Z' },
    });
    initialize(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
    container.updateContainer({
      ...existing,
      details: { ...existing.details, startedAt: '2026-01-02T00:00:00.000Z' },
    });
    expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ previousHealth: 'unhealthy' }));
  });

  test('rollback tracking containers suppress otherwise valid unhealthy transitions', () => {
    const existing = healthFixture({
      name: 'foo-old-1234567890',
      health: 'healthy',
      details: { startedAt: '2026-01-01T00:00:00.000Z' },
    });
    initialize(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');
    container.updateContainer({ ...existing, health: 'unhealthy' });
    expect(emitted).not.toHaveBeenCalled();
  });
});

test('deleteContainer with a rollback-named container does NOT emit emitContainerRemoved', () => {
  seedContainer(
    createContainerFixture({
      id: 'rollback-to-delete',
      name: 'worker-old-1773933154786',
    }),
  );
  const spyRemoved = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer('rollback-to-delete');
  expect(spyRemoved).not.toHaveBeenCalled();
});

test('deleteContainer with a normal container name DOES emit emitContainerRemoved', () => {
  seedContainer(
    createContainerFixture({
      id: 'normal-to-delete',
      name: 'worker',
    }),
  );
  const spyRemoved = vi.spyOn(event, 'emitContainerRemoved');
  container.deleteContainer('normal-to-delete');
  expect(spyRemoved).toHaveBeenCalledTimes(1);
});

// ─── Operator-injection / ReDoS guard (I-4) ──────────────────────────────────

describe('getSafeContainerQueryEntries / operator injection guard', () => {
  test('drops entry whose value is an operator object ($regex)', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    // A $regex operator object must not reach the SQL scan's exact-match filter.
    const result = container.getContainers({ watcher: { $regex: '.*' } } as Record<
      string,
      unknown
    >);
    // No filter was applied — the operator-bearing entry was dropped, so every
    // stored container comes back. The important guarantee is that the operator
    // object was never turned into a match condition, so re2js's ReDoS
    // guarantee holds regardless of storage engine.
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
  });

  test('drops entry whose value is an operator object ($ne)', () => {
    seedContainer(createContainerFixture({ id: 'c1', status: 'running' }));

    const result = container.getContainers({ status: { $ne: null } } as Record<string, unknown>);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
  });

  test('drops entry whose value is an array', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    const result = container.getContainers({ watcher: ['docker', 'podman'] } as Record<
      string,
      unknown
    >);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
  });

  test('operator-object entry does NOT appear in cache key', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    // First call with operator value
    container.getContainers({ watcher: { $regex: 'dock.*' } } as Record<string, unknown>);
    const cacheAfterOperator = container._getContainersQueryCacheForTests();
    // Cache key must be the same as an empty-query call (no watcher entry serialised)
    const emptyQueryKey = JSON.stringify([]);
    expect(cacheAfterOperator.has(emptyQueryKey)).toBe(true);
  });

  test('string value passes through and filters correctly', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));
    seedContainer(createContainerFixture({ id: 'c2', watcher: 'podman' }));

    const result = container.getContainers({ watcher: 'docker' });
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['watcher', 'docker']])),
    ).toBe(true);
  });

  test('boolean value passes through and filters correctly', () => {
    // updateAvailable is derived from image/result at validation time (see
    // model/container.ts), so a literal override on the raw fixture cannot
    // survive a real write the way it could on a raw, never-validated Loki
    // document — give c1 a genuine tag mismatch instead so updateAvailable
    // computes to true on its own.
    const base = createContainerFixture({ id: 'c1' });
    seedContainer({
      ...base,
      image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
    });
    seedContainer(createContainerFixture({ id: 'c2' }));

    const result = container.getContainers({ updateAvailable: true });
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['updateAvailable', true]])),
    ).toBe(true);
  });

  test('number value passes through', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    container.getContainers({ someNumericField: 42 } as Record<string, unknown>);
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['someNumericField', 42]])),
    ).toBe(true);
  });

  test('null value passes through (literal null match)', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    container.getContainers({ someField: null } as Record<string, unknown>);
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['someField', null]])),
    ).toBe(true);
  });

  test('undefined value passes through (literal undefined match)', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    container.getContainers({ someField: undefined } as Record<string, unknown>);
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['someField', undefined]])),
    ).toBe(true);
  });

  test('proto-pollution key guard still drops __proto__ keys', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    // JSON.parse creates an own enumerable '__proto__' data property without
    // mutating Object.prototype (it bypasses the __proto__ setter).
    const query = JSON.parse('{"watcher":"docker","__proto__":"bad"}') as Record<string, unknown>;
    const result = container.getContainers(query);
    // Only the safe 'watcher' key should have been applied as a filter.
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['watcher', 'docker']])),
    ).toBe(true);
  });

  test('proto-pollution key guard still drops prototype and constructor keys', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    const result = container.getContainers({
      'foo.prototype.bar': 'x',
      'baz.constructor.qux': 'y',
      watcher: 'docker',
    } as Record<string, unknown>);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
    expect(
      container._getContainersQueryCacheForTests().has(JSON.stringify([['watcher', 'docker']])),
    ).toBe(true);
  });

  test('getContainersRaw with operator value does not forward the operator', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    const result = container.getContainersRaw({ watcher: { $regex: 'dock.*' } } as Record<
      string,
      unknown
    >);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
  });

  test('getContainerCount with operator value counts all (operator neutralised)', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));
    seedContainer(createContainerFixture({ id: 'c2', watcher: 'podman' }));

    // Operator is dropped → filter is empty → all containers counted
    const count = container.getContainerCount({ watcher: { $regex: '.*' } } as Record<
      string,
      unknown
    >);
    expect(count).toBe(2);
  });

  test('getContainersForStats with operator value does not forward the operator', () => {
    seedContainer(createContainerFixture({ id: 'c1', watcher: 'docker' }));

    const result = container.getContainersForStats({ watcher: { $ne: 'docker' } } as Record<
      string,
      unknown
    >);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('c1');
  });
});

describe('updateLifecycleCache carry-forward', () => {
  function makeDigestUpdateFixture(overrides: Record<string, unknown> = {}) {
    const base = createContainerFixture();
    return {
      ...base,
      watcher: 'local',
      name: 'myapp',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { tag: 'version', digest: 'sha256:new' },
      ...overrides,
    };
  }

  test.each([
    ['Docker 404 with no replacement in the scan', undefined],
    ['confirmed same-name replacement in the scan', true],
  ] as const)(
    'retains lifecycle and policy on %s with the right MQTT removal hint',
    async (_case, replacementExpected) => {
      const detectedAt = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
      const firstSeenAt = new Date(Date.now() - 18 * 3600 * 1000).toISOString();
      const policy = { maturityMode: 'mature', maturityMinAgeDays: 5 };
      const updateRollback = {
        recordedAt: detectedAt,
        targetDigest: 'sha256:new',
        reason: 'start_new_failed',
        lastError: 'container exited',
      };
      seedContainer(
        makeDigestUpdateFixture({
          id: 'mqtt-old',
          updateRollback,
          updateDetectedAt: detectedAt,
          firstSeenAt,
          maturityGatePendingSince: detectedAt,
          updatePolicy: policy,
        }),
      );
      const old = container.getContainer('mqtt-old')!;
      const replacement = makeDigestUpdateFixture({ id: 'mqtt-new' });
      const missing = Object.assign(new Error('No such container: mqtt-old'), { statusCode: 404 });
      const dockerApi = {
        getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(missing) })),
      };

      await pruneOldContainers(
        replacementExpected ? [replacement as typeof old] : [],
        [old],
        dockerApi,
      );
      expect(dockerApi.getContainer).toHaveBeenCalledTimes(replacementExpected ? 0 : 1);
      expect(container.getContainer('mqtt-old')).toBeUndefined();
      expect(event.emitContainerRemoved).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'mqtt-old', replacementExpected }),
      );

      const inserted = container.insertContainer(replacement);
      expect(inserted).toMatchObject({
        updateDetectedAt: detectedAt,
        firstSeenAt,
        updateRollback,
        maturityGatePendingSince: detectedAt,
        updatePolicy: policy,
      });
    },
  );

  test('carries forward updateDetectedAt and firstSeenAt on container recreation', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-1',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-1', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-1' });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
  });

  test('carries forward maturityGatePendingSince on container recreation', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-maturity-1',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-maturity-1', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-maturity-1' });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.maturityGatePendingSince).toBe(twelveHoursAgo);
  });

  test('carries forward updateDetectedAt but not maturityGatePendingSince when the old container had no maturityGatePendingSince', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-maturity-2',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-maturity-2', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-maturity-2' });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.maturityGatePendingSince).toBeUndefined();
  });

  test('does not carry forward maturityGatePendingSince when the update result changed', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-maturity-3',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-maturity-3', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-new-maturity-3',
      result: { tag: 'version', digest: 'sha256:completely-different' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.maturityGatePendingSince).not.toBe(twelveHoursAgo);
    expect(typeof inserted.maturityGatePendingSince).toBe('string');
  });

  test('does not overwrite existing incoming maturityGatePendingSince with cached value', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-maturity-4',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-maturity-4', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-new-maturity-4',
      maturityGatePendingSince: '2026-01-01T00:00:00.000Z',
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.maturityGatePendingSince).toBe('2026-01-01T00:00:00.000Z');
  });

  test('does not carry forward when the update result changed', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-2',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-2', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-new-2',
      result: { tag: 'version', digest: 'sha256:completely-different' },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).not.toBe(twelveHoursAgo);
    expect(typeof inserted.updateDetectedAt).toBe('string');
  });

  test('does not cache when deleteContainer is called without replacementExpected', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-3',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-3');
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-3' });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).not.toBe(twelveHoursAgo);
  });

  test('does not carry forward when new container has no raw update', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-4',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-4', { replacementExpected: true });
    const base = createContainerFixture();
    const newFixture = {
      ...base,
      id: 'lifecycle-new-4',
      watcher: 'local',
      name: 'myapp',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:new', repo: undefined },
      },
      result: { tag: 'version', digest: 'sha256:new' },
    };
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBeUndefined();
  });

  test('treats the lifecycle cache entry as absent when it has expired', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
      const oldFixture = makeDigestUpdateFixture({
        id: 'lifecycle-old-5',
        updateDetectedAt: twelveHoursAgo,
        firstSeenAt: twelveHoursAgo,
      });
      seedContainer(oldFixture);
      container.deleteContainer('lifecycle-old-5', { replacementExpected: true });
      vi.advanceTimersByTime(container.UPDATE_LIFECYCLE_CACHE_TTL_MS + 1);
      const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-5' });
      const inserted = container.insertContainer(newFixture);
      expect(inserted.updateDetectedAt).not.toBe(twelveHoursAgo);
      expect(typeof inserted.updateDetectedAt).toBe('string');
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not write cache when old container has no updateDetectedAt', () => {
    const oldFixture = makeDigestUpdateFixture({ id: 'lifecycle-old-6' });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-6', { replacementExpected: true });
    // No updateDetectedAt on the old container → no cache entry written
    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    expect(lifecycleCache.has('::local::myapp')).toBe(false);
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-6' });
    const inserted = container.insertContainer(newFixture);
    expect(typeof inserted.updateDetectedAt).toBe('string');
  });

  test('carries forward updateDetectedAt but not firstSeenAt when old container had no firstSeenAt', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-7',
      updateDetectedAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-7', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({ id: 'lifecycle-new-7' });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).not.toBeUndefined();
    expect(typeof inserted.firstSeenAt).toBe('string');
  });

  test('does not overwrite existing incoming updateDetectedAt with cached value', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-old-8',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-old-8', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-new-8',
      updateDetectedAt: '2026-01-01T00:00:00.000Z',
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  test('evicts oldest lifecycle cache entries when size cap is exceeded', () => {
    const maxEntries = container.UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES;
    const fixtures = [];
    const oldTimestamp = new Date(Date.now() - 1000).toISOString();
    for (let i = 0; i <= maxEntries; i++) {
      fixtures.push({
        data: makeDigestUpdateFixture({
          id: `lifecycle-evict-${i}`,
          name: `evict-app-${i}`,
          updateDetectedAt: oldTimestamp,
          firstSeenAt: oldTimestamp,
        }),
      });
    }
    for (const fixture of fixtures) {
      seedContainer(fixture.data);
    }
    for (let i = 0; i <= maxEntries; i++) {
      container.deleteContainer(`lifecycle-evict-${i}`, { replacementExpected: true });
    }
    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    expect(lifecycleCache.size).toBeLessThanOrEqual(maxEntries);
    expect(lifecycleCache.has('::local::evict-app-0')).toBe(false);
  });

  test('getResultSignature handles missing result tag and digest fields', () => {
    // Exercise the ?? null branches in getResultSignature for tag and digest
    const oldTimestamp = new Date(Date.now() - 1000).toISOString();
    const base = createContainerFixture();
    const oldFixture = {
      ...base,
      id: 'lifecycle-sig-old',
      watcher: 'local',
      name: 'myapp-sig',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { digest: 'sha256:new' }, // no 'tag' field
      updateDetectedAt: oldTimestamp,
      firstSeenAt: oldTimestamp,
    };
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-sig-old', { replacementExpected: true });
    // Insert new fixture with same result signature (no tag field, same digest)
    const newFixture = {
      ...base,
      id: 'lifecycle-sig-new',
      watcher: 'local',
      name: 'myapp-sig',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { digest: 'sha256:new' }, // no 'tag' field — matches old
    };
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(oldTimestamp);
  });

  test('getResultSignature handles missing result digest field (null-digest branch)', () => {
    const oldTimestamp = new Date(Date.now() - 1000).toISOString();
    const base = createContainerFixture();
    const oldFixture = {
      ...base,
      id: 'lifecycle-sig-digest-old',
      watcher: 'local',
      name: 'myapp-sig-digest',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { tag: 'v1.0.0' }, // no 'digest' field
      updateDetectedAt: oldTimestamp,
      firstSeenAt: oldTimestamp,
    };
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-sig-digest-old', { replacementExpected: true });
    const newFixture = {
      ...base,
      id: 'lifecycle-sig-digest-new',
      watcher: 'local',
      name: 'myapp-sig-digest',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { tag: 'v1.0.0' }, // matches old — no digest in either
    };
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(oldTimestamp);
  });

  test('_setUpdateLifecycleCacheEntryForTests writes an entry into the lifecycle cache', () => {
    const cache = container._getUpdateLifecycleCacheForTests();
    container._setUpdateLifecycleCacheEntryForTests('test_key', {
      updateDetectedAt: '2026-01-01T00:00:00.000Z',
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      resultSignature: '{}',
      expiresAt: Date.now() + 60_000,
    });
    expect(cache.has('test_key')).toBe(true);
    expect(cache.get('test_key')?.updateDetectedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  test('lifecycle cache eviction stays within max after overflow without mocking Map internals', () => {
    const maxEntries = container.UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES;
    const oldTimestamp = new Date(Date.now() - 1000).toISOString();
    const fixtures = [];
    for (let i = 0; i <= maxEntries; i++) {
      fixtures.push({
        data: makeDigestUpdateFixture({
          id: `lifecycle-overflow-${i}`,
          name: `overflow-app-${i}`,
          updateDetectedAt: oldTimestamp,
          firstSeenAt: oldTimestamp,
        }),
      });
    }
    for (const fixture of fixtures) {
      seedContainer(fixture.data);
    }
    for (let i = 0; i <= maxEntries; i++) {
      container.deleteContainer(`lifecycle-overflow-${i}`, { replacementExpected: true });
    }
    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    expect(lifecycleCache.size).toBeLessThanOrEqual(maxEntries);
  });

  test('deleteContainer replacementExpected → insertContainer carry-forward with realistic mature-mode fixture', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-a-old',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-a-old', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-a-new',
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
  });

  test('insertContainer stamps exact fresh updateDetectedAt when lifecycle cache result changed (pinned clock)', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
      const oldFixture = makeDigestUpdateFixture({
        id: 'lifecycle-b-old',
        updateDetectedAt: new Date(Date.now() - 12 * 3600 * 1000).toISOString(),
        firstSeenAt: new Date(Date.now() - 12 * 3600 * 1000).toISOString(),
      });
      seedContainer(oldFixture);
      container.deleteContainer('lifecycle-b-old', { replacementExpected: true });
      // Insert with a DIFFERENT digest — signature mismatch → fresh stamp
      const newFixture = makeDigestUpdateFixture({
        id: 'lifecycle-b-new',
        result: { tag: 'version', digest: 'sha256:completely-changed' },
      });
      const inserted = container.insertContainer(newFixture);
      expect(inserted.updateDetectedAt).toBe(new Date().toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  test('restarts recreated-container soak when a mutable tag candidate changes by created time', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-03T12:00:00.000Z'));
      const oldDetectedAt = '2026-06-01T12:00:00.000Z';
      const oldFixture = makeDigestUpdateFixture({
        id: 'lifecycle-created-old',
        image: {
          ...createContainerFixture().image,
          digest: { watch: false, repo: undefined },
        },
        result: { tag: 'version', created: '2026-06-01T00:00:00.000Z' },
        updateDetectedAt: oldDetectedAt,
        firstSeenAt: oldDetectedAt,
      });
      seedContainer(oldFixture);
      container.deleteContainer('lifecycle-created-old', { replacementExpected: true });

      const newFixture = makeDigestUpdateFixture({
        id: 'lifecycle-created-new',
        image: {
          ...createContainerFixture().image,
          digest: { watch: false, repo: undefined },
        },
        result: { tag: 'version', created: '2026-06-02T00:00:00.000Z' },
      });
      const inserted = container.insertContainer(newFixture);

      expect(inserted.updateDetectedAt).toBe('2026-06-03T12:00:00.000Z');
      expect(inserted.updateDetectedAt).not.toBe(oldDetectedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  test('mature-mode soak clock survives container recreation', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-c-old',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-c-old', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-c-new',
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
  });

  // Recreate-path companion to the #565/#568 same-container-ID fix: #568 taught
  // `hasCandidateIdentityChanged` that `created` is display-only metadata once a
  // digest is present (it can drift between scans without the candidate itself
  // changing), but never touched `getResultSignature`, which gates this recreate
  // path. A container deleted and recreated with the SAME tag+digest but a
  // drifted `created` therefore mismatched the stashed signature, discarded the
  // cache entry, and silently reset the soak clock right after an update landed.
  test('#recreate-companion-568: preserves updateDetectedAt/firstSeenAt/maturityGatePendingSince across recreation when only created drifts (digest present)', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-created-drift-old',
      result: { tag: 'version', digest: 'sha256:new', created: '2026-06-01T00:00:00.000Z' },
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-created-drift-old', { replacementExpected: true });

    // Same tag + same digest as the stashed entry — only the registry-reported
    // `created` metadata drifted between the pre-delete snapshot and the
    // post-recreate rescan.
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-created-drift-new',
      result: { tag: 'version', digest: 'sha256:new', created: '2026-06-02T00:00:00.000Z' },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
    expect(inserted.maturityGatePendingSince).toBe(twelveHoursAgo);
  });

  test('#recreate-companion-568: still resets the soak across recreation when the tag genuinely changes (digest present, created constant)', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-tag-change-old',
      result: { tag: 'version', digest: 'sha256:new', created: '2026-06-01T00:00:00.000Z' },
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-tag-change-old', { replacementExpected: true });

    // Same digest and created, but a genuinely different tag — must NOT inherit.
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-tag-change-new',
      result: { tag: 'newversion', digest: 'sha256:new', created: '2026-06-01T00:00:00.000Z' },
    });
    const inserted = container.insertContainer(newFixture);
    expect(inserted.updateDetectedAt).not.toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).not.toBe(twelveHoursAgo);
    expect(inserted.maturityGatePendingSince).not.toBe(twelveHoursAgo);
  });

  test('BLOCKER-1: firstSeenAt is restored from cache independently when incoming has updateDetectedAt but no firstSeenAt', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const incomingDetectedAt = '2026-01-01T00:00:00.000Z';
    const oldFixture = makeDigestUpdateFixture({
      id: 'blocker1-old',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('blocker1-old', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'blocker1-new',
      updateDetectedAt: incomingDetectedAt,
      // no firstSeenAt — should be restored from cache
    });
    const inserted = container.insertContainer(newFixture);
    // updateDetectedAt keeps the incoming value (not replaced from cache)
    expect(inserted.updateDetectedAt).toBe(incomingDetectedAt);
    // firstSeenAt is independently restored from cache
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
  });

  test('toCacheKey collision is gone: watcher "my_prod"/name "nginx" does not collide with watcher "my"/name "prod_nginx"', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const fixture1 = makeDigestUpdateFixture({
      id: 'collision-old',
      watcher: 'my_prod',
      name: 'nginx',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(fixture1);
    container.createCollections(db);
    container.deleteContainer('collision-old', { replacementExpected: true });

    const base = createContainerFixture();
    const fixture2 = {
      ...base,
      id: 'collision-new',
      watcher: 'my',
      name: 'prod_nginx',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { tag: 'version', digest: 'sha256:new' },
    };
    const inserted = container.insertContainer(fixture2);
    // With the new :: separator, no collision — cached entry is NOT picked up
    expect(inserted.updateDetectedAt).not.toBe(twelveHoursAgo);
  });

  test('deleteContainer does not write lifecycle cache for agent containers', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const agentFixture = makeDigestUpdateFixture({
      id: 'lifecycle-agent-guard',
      agent: 'remote-agent',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(agentFixture);
    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    const cacheSizeBefore = lifecycleCache.size;
    container.deleteContainer('lifecycle-agent-guard', { replacementExpected: true });
    expect(lifecycleCache.size).toBe(cacheSizeBefore);
  });

  test('deleteContainer does not write lifecycle cache for rollback-named containers', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const rollbackFixture = makeDigestUpdateFixture({
      id: 'lifecycle-rollback-guard',
      name: 'myapp-old-1773933154786',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(rollbackFixture);
    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    const cacheSizeBefore = lifecycleCache.size;
    container.deleteContainer('lifecycle-rollback-guard', { replacementExpected: true });
    expect(lifecycleCache.size).toBe(cacheSizeBefore);
  });

  test('deleteContainer evicts expired lifecycle cache entries before oldest live entries', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      const maxEntries = container.UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES;
      const pastTimestamp = new Date(Date.now() - 1000).toISOString();

      // Build maxEntries + 1 fixtures (all in the collection)
      const fixtures = [];
      for (let i = 0; i <= maxEntries; i++) {
        fixtures.push({
          data: makeDigestUpdateFixture({
            id: `lifecycle-expfirst-${i}`,
            name: `expfirst-app-${i}`,
            updateDetectedAt: pastTimestamp,
            firstSeenAt: pastTimestamp,
          }),
        });
      }
      for (const fixture of fixtures) {
        seedContainer(fixture.data);
      }
      // Delete the first maxEntries containers → fill cache exactly to the limit
      for (let i = 0; i < maxEntries; i++) {
        container.deleteContainer(`lifecycle-expfirst-${i}`, { replacementExpected: true });
      }
      const lifecycleCache = container._getUpdateLifecycleCacheForTests();
      expect(lifecycleCache.size).toBe(maxEntries);

      // Advance time past TTL so all existing entries expire
      vi.advanceTimersByTime(container.UPDATE_LIFECYCLE_CACHE_TTL_MS + 1);

      // Delete the last container — triggers size check → should evict expired entries first
      container.deleteContainer(`lifecycle-expfirst-${maxEntries}`, { replacementExpected: true });

      // New entry should be present
      expect(lifecycleCache.has(`::local::expfirst-app-${maxEntries}`)).toBe(true);
      // All old (now-expired) entries should be gone
      expect(lifecycleCache.has(`::local::expfirst-app-0`)).toBe(false);
      // Total size should be 1 (only the fresh entry remains)
      expect(lifecycleCache.size).toBeLessThanOrEqual(maxEntries);
    } finally {
      vi.useRealTimers();
    }
  });

  test('insertContainer does not overwrite existing incoming firstSeenAt with cached value', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const incomingFirstSeenAt = '2026-02-01T00:00:00.000Z';
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-fseat-old',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.createCollections(db);
    container.deleteContainer('lifecycle-fseat-old', { replacementExpected: true });
    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-fseat-new',
      firstSeenAt: incomingFirstSeenAt, // pre-set on incoming
    });
    const inserted = container.insertContainer(newFixture);
    // firstSeenAt must not be overwritten by cached value
    expect(inserted.firstSeenAt).toBe(incomingFirstSeenAt);
  });

  // roadmap 7-STORE slice 7 acceptance: the lifecycle cache key moved from
  // `${watcher}::${name}` to the same identity key the retention cache already
  // used. A compose recreate can mint a fresh Docker container name (Compose
  // regenerates it from project+service+ordinal) while the compose labels stay
  // put, so the identity key is stable across the rename even though the raw
  // name is not. Under the old watcher+name key this case did not carry
  // forward at all.
  test('a compose container recreated under a new name inherits its predecessor maturity clock', () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const composeLabels = {
      'com.docker.compose.project': 'stack',
      'com.docker.compose.service': 'web',
    };
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-compose-old',
      name: 'stack-web-1',
      labels: composeLabels,
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      maturityGatePendingSince: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-compose-old', { replacementExpected: true });

    const newFixture = makeDigestUpdateFixture({
      id: 'lifecycle-compose-new',
      name: 'stack-web-2',
      labels: composeLabels,
    });
    const inserted = container.insertContainer(newFixture);

    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
    expect(inserted.maturityGatePendingSince).toBe(twelveHoursAgo);
  });
});

// #556: updateLifecycleCache (see the "updateLifecycleCache carry-forward" describe block
// above) previously lived only in a bare process-memory Map, invisible to store.save()'s
// SIGTERM flush. These tests wire up the real update-lifecycle-cache.ts module alongside a
// fake in-memory "collection" that stands in for the on-disk dd.json across a simulated
// process restart, and assert the write-through/delete-through/rehydration contract.
describe('updateLifecycleCache store persistence (#556)', () => {
  function makeDigestUpdateFixture(overrides: Record<string, unknown> = {}) {
    const base = createContainerFixture();
    return {
      ...base,
      watcher: 'local',
      name: 'myapp',
      image: {
        ...base.image,
        digest: { watch: true, value: 'sha256:old', repo: undefined },
      },
      result: { tag: 'version', digest: 'sha256:new' },
      ...overrides,
    };
  }

  let lifecycleDb: Database;

  function mountLifecycleStore(
    initialDocs: updateLifecycleCacheStore.UpdateLifecycleCacheRecord[] = [],
  ) {
    updateLifecycleCacheStore.createCollections(lifecycleDb);
    for (const doc of initialDocs) {
      updateLifecycleCacheStore.upsertRecord(doc);
    }
  }

  beforeEach(() => {
    lifecycleDb = createMigratedMemoryDatabase();
    updateLifecycleCacheStore.clearCollectionForTesting();
  });

  afterEach(() => {
    lifecycleDb.close();
    updateLifecycleCacheStore.clearCollectionForTesting();
  });

  test('deleteContainer write-throughs the stash to the durable store', () => {
    mountLifecycleStore();
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-persist-old-1',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-persist-old-1', { replacementExpected: true });

    const [record] = updateLifecycleCacheStore.listRecords();
    expect(record).toMatchObject({
      cacheKey: '::local::myapp',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
  });

  test('insertContainer deletes the persisted record on a consumed cache hit', () => {
    mountLifecycleStore();
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-persist-old-2',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-persist-old-2', { replacementExpected: true });
    expect(updateLifecycleCacheStore.listRecords()).toHaveLength(1);

    container.insertContainer(makeDigestUpdateFixture({ id: 'lifecycle-persist-new-2' }));

    expect(updateLifecycleCacheStore.listRecords()).toEqual([]);
  });

  test('insertContainer deletes the persisted record when the entry has expired', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      mountLifecycleStore();
      const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
      const oldFixture = makeDigestUpdateFixture({
        id: 'lifecycle-persist-old-3',
        updateDetectedAt: twelveHoursAgo,
        firstSeenAt: twelveHoursAgo,
      });
      seedContainer(oldFixture);
      container.deleteContainer('lifecycle-persist-old-3', { replacementExpected: true });
      expect(updateLifecycleCacheStore.listRecords()).toHaveLength(1);
      vi.advanceTimersByTime(container.UPDATE_LIFECYCLE_CACHE_TTL_MS + 1);

      container.insertContainer(makeDigestUpdateFixture({ id: 'lifecycle-persist-new-3' }));

      expect(updateLifecycleCacheStore.listRecords()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('insertContainer deletes the persisted record when the result signature no longer matches', () => {
    mountLifecycleStore();
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-persist-old-4',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
      result: { tag: 'version', digest: 'sha256:new' },
    });
    seedContainer(oldFixture);
    container.deleteContainer('lifecycle-persist-old-4', { replacementExpected: true });
    expect(updateLifecycleCacheStore.listRecords()).toHaveLength(1);

    container.insertContainer(
      makeDigestUpdateFixture({
        id: 'lifecycle-persist-new-4',
        result: { tag: 'other-version', digest: 'sha256:mismatch' },
      }),
    );

    expect(updateLifecycleCacheStore.listRecords()).toEqual([]);
  });

  test('evicting the oldest lifecycle cache entry also deletes its persisted record', () => {
    mountLifecycleStore();
    const maxEntries = container.UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES;
    const oldTimestamp = new Date(Date.now() - 1000).toISOString();
    const fixtures = [];
    for (let i = 0; i <= maxEntries; i++) {
      fixtures.push({
        data: makeDigestUpdateFixture({
          id: `lifecycle-persist-evict-${i}`,
          name: `persist-evict-app-${i}`,
          updateDetectedAt: oldTimestamp,
          firstSeenAt: oldTimestamp,
        }),
      });
    }
    for (const fixture of fixtures) {
      seedContainer(fixture.data);
    }
    for (let i = 0; i <= maxEntries; i++) {
      container.deleteContainer(`lifecycle-persist-evict-${i}`, { replacementExpected: true });
    }

    const persisted = updateLifecycleCacheStore.listRecords();
    expect(persisted.length).toBeLessThanOrEqual(maxEntries);
    expect(persisted.some((record) => record.cacheKey === '::local::persist-evict-app-0')).toBe(
      false,
    );
  });

  test('rehydrateUpdateLifecycleCacheFromStore repopulates the in-memory Map from non-expired persisted records only', () => {
    const nowMs = Date.now();
    mountLifecycleStore([
      {
        cacheKey: '::local::live-app',
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        firstSeenAt: '2025-12-01T00:00:00.000Z',
        resultSignature: '{"tag":"live"}',
        expiresAt: nowMs + 60_000,
      },
      {
        cacheKey: '::local::expired-app',
        updateDetectedAt: '2025-01-01T00:00:00.000Z',
        resultSignature: '{"tag":"expired"}',
        expiresAt: nowMs - 1,
      },
    ]);

    container.rehydrateUpdateLifecycleCacheFromStore();

    const lifecycleCache = container._getUpdateLifecycleCacheForTests();
    expect(lifecycleCache.has('::local::live-app')).toBe(true);
    expect(lifecycleCache.get('::local::live-app')?.updateDetectedAt).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(lifecycleCache.has('::local::expired-app')).toBe(false);
  });

  test('rehydrateUpdateLifecycleCacheFromStore prunes expired records from the durable store, not just the in-memory Map (#678)', () => {
    const nowMs = Date.now();
    mountLifecycleStore([
      {
        cacheKey: '::local::live-app-2',
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        resultSignature: '{"tag":"live"}',
        expiresAt: nowMs + 60_000,
      },
      {
        cacheKey: '::local::expired-app-2',
        updateDetectedAt: '2025-01-01T00:00:00.000Z',
        resultSignature: '{"tag":"expired"}',
        expiresAt: nowMs - 1,
      },
    ]);

    container.rehydrateUpdateLifecycleCacheFromStore();

    // The expired record must not just be skipped in-memory — it must be deleted
    // from the durable collection too, or it accumulates as a dead row forever
    // (the collection only ever grows via the write-through path otherwise).
    const persistedKeys = updateLifecycleCacheStore.listRecords().map((record) => record.cacheKey);
    expect(persistedKeys).toEqual(['::local::live-app-2']);
  });

  // Finding 2 (roadmap 7-STORE slice 7 review): rehydration used to iterate
  // listRecords() in whatever order the SELECT with no ORDER BY happened to
  // return, so a just-refreshed entry could resurface ahead of the row it
  // should have outlived. refresh_order fixes the order; this pins it down
  // end to end through container.ts's own rehydrate function.
  test('rehydrateUpdateLifecycleCacheFromStore restores refresh order: insert A, insert B, refresh A, and B lists first', () => {
    mountLifecycleStore([
      {
        cacheKey: 'A',
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        resultSignature: '{}',
        expiresAt: Date.now() + 90_000,
      },
      {
        cacheKey: 'B',
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        resultSignature: '{}',
        expiresAt: Date.now() + 90_000,
      },
    ]);
    updateLifecycleCacheStore.upsertRecord({
      cacheKey: 'A',
      updateDetectedAt: '2026-01-02T00:00:00.000Z',
      resultSignature: '{"tag":"refreshed"}',
      expiresAt: Date.now() + 90_000,
    });

    // Reopen: simulate a restart the way store/index.ts's createCollections()
    // does — rewire the module to the same durable database and rehydrate.
    container._resetContainerStoreStateForTests();
    updateLifecycleCacheStore.clearCollectionForTesting();
    updateLifecycleCacheStore.createCollections(lifecycleDb);
    container.rehydrateUpdateLifecycleCacheFromStore();

    // B was never refreshed again, so it is the least-recently-refreshed
    // entry and must sort first — the Map-insertion-order eviction in
    // container.ts evicts index 0 first, which must be B, not A.
    expect([...container._getUpdateLifecycleCacheForTests().keys()]).toEqual(['B', 'A']);
  });

  test('end-to-end: a simulated process restart still carries updateDetectedAt/firstSeenAt forward', () => {
    mountLifecycleStore();
    const twelveHoursAgo = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const oldFixture = makeDigestUpdateFixture({
      id: 'lifecycle-persist-restart-old',
      updateDetectedAt: twelveHoursAgo,
      firstSeenAt: twelveHoursAgo,
    });
    seedContainer(oldFixture);
    // 1. Self-update fires: the old container is torn down and its lifecycle entry is
    //    stashed into both the in-memory Map and (write-through) the durable store.
    container.deleteContainer('lifecycle-persist-restart-old', { replacementExpected: true });
    expect(updateLifecycleCacheStore.listRecords()).toHaveLength(1);

    // 2. SIGTERM: simulate the old process exiting — the in-memory Map is gone, but the
    //    durable store (our stand-in for the persisted dd.json) survives untouched.
    container._resetContainerStoreStateForTests();
    expect(container._getUpdateLifecycleCacheForTests().size).toBe(0);

    // 3. New process boots: store/index.ts's createCollections() would call
    //    rehydrateUpdateLifecycleCacheFromStore() right after re-creating the collections.
    container.rehydrateUpdateLifecycleCacheFromStore();
    expect(container._getUpdateLifecycleCacheForTests().has('::local::myapp')).toBe(true);

    // 4. The watcher discovers the replacement container under the same watcher+name —
    //    insertContainer's Map lookup now hits even though it's a brand-new process.
    const inserted = container.insertContainer(
      makeDigestUpdateFixture({ id: 'lifecycle-persist-restart-new' }),
    );
    expect(inserted.updateDetectedAt).toBe(twelveHoursAgo);
    expect(inserted.firstSeenAt).toBe(twelveHoursAgo);
  });
});

// #496: a container recreate mints a new Docker container id, so ingestion falls to
// insertContainer instead of updateContainer. updateContainer merges updatePolicy
// forward; insertContainer historically did not, so the user's maturity gate was
// silently dropped and isUpdateSuppressed() then failed open (no policy == no gating).
describe('updatePolicyRetentionCache carry-forward (#496)', () => {
  const MATURITY_POLICY = { maturityMode: 'mature', maturityMinAgeDays: 5 };

  function makePolicyFixture(overrides: Record<string, unknown> = {}) {
    return {
      ...createContainerFixture(),
      watcher: 'local',
      name: 'myapp',
      ...overrides,
    };
  }

  function mountWith(docs: Array<{ data: unknown }>) {
    for (const doc of docs) {
      seedContainer(doc.data);
    }
  }

  let policyDb: Database;

  function mountPolicyRetentionStore(
    initialDocs: updatePolicyRetentionCacheStore.UpdatePolicyRetentionCacheRecord[] = [],
  ) {
    updatePolicyRetentionCacheStore.createCollections(policyDb);
    for (const doc of initialDocs) {
      updatePolicyRetentionCacheStore.upsertRecord(doc);
    }
  }

  beforeEach(() => {
    policyDb = createMigratedMemoryDatabase();
    updatePolicyRetentionCacheStore.clearCollectionForTesting();
  });

  afterEach(() => {
    policyDb.close();
    updatePolicyRetentionCacheStore.clearCollectionForTesting();
  });

  test('carries updatePolicy forward across a container recreate (new id, same watcher+name)', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-old-1',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-old-1', { replacementExpected: true });
    const inserted = container.insertContainer(makePolicyFixture({ id: 'policy-new-1' }));

    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
  });

  test('carries only controller overrides onto a replacement declarative policy', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-layered-old',
      updatePolicy: { maturityMode: 'all', maturityMinAgeDays: 7, skipTags: ['ui-tag'] },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: { skipTags: ['old-label'] },
      },
      updatePolicyOverrides: { maturityMode: 'all', skipTags: ['ui-tag'] },
      updatePolicySources: {
        maturityMode: 'override',
        maturityMinAgeDays: 'env',
        skipTags: 'override',
      },
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-layered-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({
        id: 'policy-layered-new',
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 14, skipTags: ['new-label'] },
        updatePolicyDeclarative: {
          env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          label: { maturityMinAgeDays: 14, skipTags: ['new-label'] },
        },
        updatePolicySources: {
          maturityMode: 'env',
          maturityMinAgeDays: 'label',
          skipTags: 'label',
        },
      }),
    );

    expect(inserted.updatePolicyOverrides).toEqual({ maturityMode: 'all', skipTags: ['ui-tag'] });
    expect(inserted.updatePolicy).toEqual({
      maturityMode: 'all',
      maturityMinAgeDays: 14,
      skipTags: ['ui-tag'],
    });
    expect(inserted.updatePolicyDeclarative?.label).toEqual({
      maturityMinAgeDays: 14,
      skipTags: ['new-label'],
    });
  });

  test('restores retained overrides when a replacement watcher stamps an empty override layer', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-layered-agent-old',
      agent: 'remote1',
      updatePolicy: { maturityMode: 'all', maturityMinAgeDays: 7, skipTags: ['ui-tag'] },
      updatePolicyDeclarative: {
        env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        label: { skipTags: ['old-label'] },
      },
      updatePolicyOverrides: { maturityMode: 'all', skipTags: ['ui-tag'] },
      updatePolicySources: {
        maturityMode: 'override',
        maturityMinAgeDays: 'env',
        skipTags: 'override',
      },
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-layered-agent-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({
        id: 'policy-layered-agent-new',
        agent: 'remote1',
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 14, skipTags: ['new-label'] },
        updatePolicyDeclarative: {
          env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          label: { maturityMinAgeDays: 14, skipTags: ['new-label'] },
        },
        // applyDeclarativeUpdatePolicy() materializes this empty object on fresh watcher data.
        updatePolicyOverrides: {},
        updatePolicySources: {
          maturityMode: 'env',
          maturityMinAgeDays: 'label',
          skipTags: 'label',
        },
      }),
    );

    expect(inserted.id).toBe('policy-layered-agent-new');
    expect(inserted.updatePolicyOverrides).toEqual({
      maturityMode: 'all',
      skipTags: ['ui-tag'],
    });
    expect(inserted.updatePolicy).toEqual({
      maturityMode: 'all',
      maturityMinAgeDays: 14,
      skipTags: ['ui-tag'],
    });
    expect(inserted.updatePolicyDeclarative?.label).toEqual({
      maturityMinAgeDays: 14,
      skipTags: ['new-label'],
    });
  });

  test('uses an explicit replacement override instead of the retained controller override', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-layered-explicit-old',
      updatePolicy: { maturityMode: 'all' },
      updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
      updatePolicyOverrides: { maturityMode: 'all' },
      updatePolicySources: { maturityMode: 'override' },
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-layered-explicit-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({
        id: 'policy-layered-explicit-new',
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 21 },
        updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
        updatePolicyOverrides: { maturityMinAgeDays: 21 },
        updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'override' },
      }),
    );

    expect(inserted.updatePolicyOverrides).toEqual({ maturityMinAgeDays: 21 });
  });

  // The reported topology. insertContainer's security/lifecycle restores are gated behind
  // isLocalContainer (#386) because runtime state is meaningless cross-agent. updatePolicy is
  // durable controller-set config, so it must survive for agent-owned containers too.
  test('carries updatePolicy forward for agent-owned containers', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-agent-old',
      agent: 'remote1',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-agent-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({ id: 'policy-agent-new', agent: 'remote1' }),
    );

    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
  });

  test('does not stash updatePolicy when the delete is not a replacement', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-perm-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-perm-old');
    const inserted = container.insertContainer(makePolicyFixture({ id: 'policy-perm-new' }));

    expect(inserted.updatePolicy).toBeUndefined();
  });

  test('does not stash when the deleted container had no updatePolicy', () => {
    mountWith([{ data: makePolicyFixture({ id: 'policy-none-old' }) }]);

    container.deleteContainer('policy-none-old', { replacementExpected: true });

    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
  });

  test('does not stash for rollback containers', () => {
    // rollback containers are named "<name>-old-<epoch>" (OLD_ROLLBACK_CONTAINER_NAME_PATTERN)
    const oldFixture = makePolicyFixture({
      id: 'policy-rb-old',
      name: 'myapp-old-1752019200',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-rb-old', { replacementExpected: true });

    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
  });

  test('an explicit incoming updatePolicy wins over the retained one', () => {
    const incoming = { maturityMode: 'all', maturityMinAgeDays: 1 };
    const oldFixture = makePolicyFixture({
      id: 'policy-explicit-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-explicit-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({ id: 'policy-explicit-new', updatePolicy: incoming }),
    );

    expect(inserted.updatePolicy).toEqual(incoming);
    // consumed either way, so a later unrelated insert cannot inherit it
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
  });

  test('a rejected insert leaves the retained updatePolicy for the next valid insert', () => {
    mountWith([
      { data: makePolicyFixture({ id: 'policy-rejected-old', updatePolicy: MATURITY_POLICY }) },
    ]);

    container.deleteContainer('policy-rejected-old', { replacementExpected: true });
    expect(() =>
      container.insertContainer({
        ...makePolicyFixture({ id: 'policy-rejected-new' }),
        details: { ports: [], volumes: [] },
      }),
    ).toThrow('"details.env"');

    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(1);
    const inserted = container.insertContainer(makePolicyFixture({ id: 'policy-rejected-new' }));
    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
  });

  test('does not apply a retained policy to an unrelated container name', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-other-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-other-old', { replacementExpected: true });
    const inserted = container.insertContainer(
      makePolicyFixture({ id: 'policy-other-new', name: 'someone-else' }),
    );

    expect(inserted.updatePolicy).toBeUndefined();
  });

  test('does not apply an expired retained policy', () => {
    vi.useFakeTimers();
    try {
      const oldFixture = makePolicyFixture({
        id: 'policy-ttl-old',
        updatePolicy: MATURITY_POLICY,
      });
      mountWith([{ data: oldFixture }]);

      container.deleteContainer('policy-ttl-old', { replacementExpected: true });
      vi.advanceTimersByTime(container.UPDATE_POLICY_RETENTION_CACHE_TTL_MS + 1);
      const inserted = container.insertContainer(makePolicyFixture({ id: 'policy-ttl-new' }));

      expect(inserted.updatePolicy).toBeUndefined();
      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('evicts oldest retained policies when the size cap is exceeded', () => {
    const maxEntries = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
    const fixtures = [];
    for (let i = 0; i <= maxEntries; i++) {
      fixtures.push({
        data: makePolicyFixture({
          id: `policy-evict-${i}`,
          name: `evict-app-${i}`,
          updatePolicy: MATURITY_POLICY,
        }),
      });
    }
    mountWith(fixtures);

    for (let i = 0; i <= maxEntries; i++) {
      container.deleteContainer(`policy-evict-${i}`, { replacementExpected: true });
    }

    const cache = container._getUpdatePolicyRetentionCacheForTests();
    expect(cache.size).toBeLessThanOrEqual(maxEntries);
    expect(cache.has('::local::evict-app-0')).toBe(false);
  });

  test('prunes expired entries before evicting live ones when the cap is hit', () => {
    vi.useFakeTimers();
    try {
      const maxEntries = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
      const fixtures = [];
      for (let i = 0; i <= maxEntries; i++) {
        fixtures.push({
          data: makePolicyFixture({
            id: `policy-expfirst-${i}`,
            name: `expfirst-app-${i}`,
            updatePolicy: MATURITY_POLICY,
          }),
        });
      }
      mountWith(fixtures);

      for (let i = 0; i < maxEntries; i++) {
        container.deleteContainer(`policy-expfirst-${i}`, { replacementExpected: true });
      }
      const cache = container._getUpdatePolicyRetentionCacheForTests();
      expect(cache.size).toBe(maxEntries);

      vi.advanceTimersByTime(container.UPDATE_POLICY_RETENTION_CACHE_TTL_MS + 1);
      container.deleteContainer(`policy-expfirst-${maxEntries}`, { replacementExpected: true });

      expect(cache.has(`::local::expfirst-app-${maxEntries}`)).toBe(true);
      expect(cache.has('::local::expfirst-app-0')).toBe(false);
      expect(cache.size).toBeLessThanOrEqual(maxEntries);
    } finally {
      vi.useRealTimers();
    }
  });

  // The cache holds agent-owned containers, so it must key on the agent-scoped identity key.
  // Keyed on watcher::name alone, two agents each running a 'local' watcher with a container
  // named 'myapp' would share one slot and leak one deployment's policy into the other's.
  test('does not leak a retained policy across agents with the same watcher and name', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-agentA-old',
      agent: 'agent-a',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-agentA-old', { replacementExpected: true });
    const otherAgent = container.insertContainer(
      makePolicyFixture({ id: 'policy-agentB-new', agent: 'agent-b' }),
    );

    expect(otherAgent.updatePolicy).toBeUndefined();
  });

  test('does not leak a retained policy from an agent container to a local one', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-agent-leak-old',
      agent: 'agent-a',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-agent-leak-old', { replacementExpected: true });
    const local = container.insertContainer(makePolicyFixture({ id: 'policy-local-new' }));

    expect(local.updatePolicy).toBeUndefined();
  });

  // deriveContainerIdentityKey prefers the compose project/service, which also survives a
  // recreate, so a compose-managed container must still inherit its policy.
  test('carries updatePolicy forward for compose-managed containers', () => {
    const labels = {
      'com.docker.compose.project': 'stack',
      'com.docker.compose.service': 'web',
    };
    const oldFixture = makePolicyFixture({
      id: 'policy-compose-old',
      labels,
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-compose-old', { replacementExpected: true });
    // compose renames the container on recreate, but project/service are stable
    const inserted = container.insertContainer(
      makePolicyFixture({ id: 'policy-compose-new', name: 'stack-web-2', labels }),
    );

    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
  });

  // restoreRetainedUpdatePolicy runs before validateContainer, so it can be handed a container
  // with no derivable identity. It must leave the cache alone rather than key off undefined.
  test('does not consume the retained policy when the incoming identity is not derivable', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-noident-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-noident-old', { replacementExpected: true });
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(1);

    // an unnamed container derives no key; the schema then rejects it outright
    expect(() =>
      container.insertContainer(makePolicyFixture({ id: 'policy-noident-new', name: '' })),
    ).toThrow();

    // the retained entry survives for the real replacement
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(1);
    const inserted = container.insertContainer(makePolicyFixture({ id: 'policy-noident-real' }));
    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
  });

  // An insert with no id derives no id key, so the id take is handed undefined. It must
  // be a no-op rather than key off undefined, and leave unrelated entries in place.
  test('an insert with no id takes no id-keyed entry and leaves the cache alone', () => {
    const cache = container._getUpdatePolicyRetentionCacheForTests();
    cache.set('id::someone-else', {
      updatePolicyOverrides: MATURITY_POLICY,
      expiresAt: Date.now() + 60_000,
    });

    expect(() =>
      container.insertContainer(makePolicyFixture({ id: '', name: 'no-id-app' })),
    ).toThrow();

    expect([...cache.keys()]).toEqual(['id::someone-else']);
  });

  test('retained policy is consumed, so a second recreate does not resurrect it', () => {
    const oldFixture = makePolicyFixture({
      id: 'policy-once-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-once-old', { replacementExpected: true });
    container.insertContainer(makePolicyFixture({ id: 'policy-once-new' }));

    // the doc that now holds the policy is 'policy-once-new'; a fresh insert with no
    // preceding replacement-delete must not inherit anything
    const later = container.insertContainer(makePolicyFixture({ id: 'policy-once-later' }));
    expect(later.updatePolicy).toBeUndefined();
  });

  test('deleteContainer write-throughs the stash to the durable store', () => {
    mountPolicyRetentionStore();
    const oldFixture = makePolicyFixture({
      id: 'policy-durable-old-1',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    container.deleteContainer('policy-durable-old-1', { replacementExpected: true });

    const [record] = updatePolicyRetentionCacheStore.listRecords();
    expect(record).toMatchObject({
      cacheKey: '::local::myapp',
      updatePolicyOverrides: MATURITY_POLICY,
    });
  });

  test('insertContainer deletes the persisted record on a consumed cache hit', () => {
    mountPolicyRetentionStore();
    const oldFixture = makePolicyFixture({
      id: 'policy-durable-old-2',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);
    container.deleteContainer('policy-durable-old-2', { replacementExpected: true });
    expect(updatePolicyRetentionCacheStore.listRecords()).toHaveLength(1);

    container.insertContainer(makePolicyFixture({ id: 'policy-durable-new-2' }));

    expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([]);
  });

  test('rehydrateUpdatePolicyRetentionCacheFromStore repopulates the in-memory Map from non-expired persisted records only', () => {
    const nowMs = Date.now();
    mountPolicyRetentionStore([
      {
        cacheKey: '::local::live-app',
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 60_000,
      },
      {
        cacheKey: '::local::expired-app',
        updatePolicyOverrides: { maturityMode: 'all' },
        expiresAt: nowMs - 1,
      },
    ]);

    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    const policyRetentionCache = container._getUpdatePolicyRetentionCacheForTests();
    expect(policyRetentionCache.has('::local::live-app')).toBe(true);
    expect(policyRetentionCache.get('::local::live-app')?.updatePolicyOverrides).toEqual(
      MATURITY_POLICY,
    );
    expect(policyRetentionCache.has('::local::expired-app')).toBe(false);
  });

  test('rehydrateUpdatePolicyRetentionCacheFromStore prunes expired records from the durable store, not just the in-memory Map', () => {
    const nowMs = Date.now();
    mountPolicyRetentionStore([
      {
        cacheKey: '::local::live-app-2',
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 60_000,
      },
      {
        cacheKey: '::local::expired-app-2',
        updatePolicyOverrides: { maturityMode: 'all' },
        expiresAt: nowMs - 1,
      },
    ]);

    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    const persistedKeys = updatePolicyRetentionCacheStore
      .listRecords()
      .map((record) => record.cacheKey);
    expect(persistedKeys).toEqual(['::local::live-app-2']);
  });

  test('rehydrateUpdatePolicyRetentionCacheFromStore re-applies the size cap, dropping the oldest records from the Map and the durable store', () => {
    // Lowering DD_UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES between processes leaves the
    // store holding more rows than the new limit allows. The stash path only trims after
    // it has already restored them, so rehydration has to enforce the cap itself.
    const nowMs = Date.now();
    const maxEntries = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
    const overCap = [];
    for (let i = 0; i <= maxEntries; i++) {
      overCap.push({
        cacheKey: `::local::overcap-app-${i}`,
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 60_000 + i,
      });
    }
    mountPolicyRetentionStore(overCap);

    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    const cache = container._getUpdatePolicyRetentionCacheForTests();
    expect(cache.size).toBe(maxEntries);
    expect(cache.has('::local::overcap-app-0')).toBe(false);
    expect(cache.has(`::local::overcap-app-${maxEntries}`)).toBe(true);

    const persistedKeys = updatePolicyRetentionCacheStore
      .listRecords()
      .map((record) => record.cacheKey);
    expect(persistedKeys).toHaveLength(maxEntries);
    expect(persistedKeys).not.toContain('::local::overcap-app-0');
  });

  test('rehydrateUpdatePolicyRetentionCacheFromStore restores refresh order so the stash path still evicts the least-recently-refreshed entry (finding 2, roadmap 7-STORE slice 7 review)', () => {
    // listRecords() orders by refresh_order, a monotonic counter bumped on every
    // upsertRecord() call — not by expiresAt, which only approximates refresh
    // order (every stash uses the same TTL) and ties on equal timestamps, and
    // not by LokiJS/SQL document order, which an upsert never moves. Inserting
    // straight from listRecords() reproduces the Map's true refresh order, which
    // is the order the stash path's eviction reads as its LRU.
    const nowMs = Date.now();
    mountPolicyRetentionStore([
      {
        // Refreshed first (oldest), yet given the highest expiresAt — proves
        // ordering follows refresh_order, not expiresAt.
        cacheKey: '::local::order-oldest',
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 90_000,
      },
      {
        cacheKey: '::local::order-middle',
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 60_000,
      },
      {
        // Refreshed last (newest), yet given the lowest expiresAt.
        cacheKey: '::local::order-newest',
        updatePolicyOverrides: MATURITY_POLICY,
        expiresAt: nowMs + 30_000,
      },
    ]);

    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
      '::local::order-oldest',
      '::local::order-middle',
      '::local::order-newest',
    ]);
  });

  test('rehydrateUpdatePolicyRetentionCacheFromStore: refreshing an entry moves it to the back, so a later reopen evicts the other entry first', () => {
    // insert A, insert B, refresh A, reopen — B never got refreshed again, so
    // it is the least-recently-refreshed entry and must come first: the
    // stash path's Map-insertion-order eviction (deleteContainer's while
    // loop) evicts index 0 first.
    mountPolicyRetentionStore([
      { cacheKey: 'A', updatePolicyOverrides: MATURITY_POLICY, expiresAt: Date.now() + 90_000 },
      { cacheKey: 'B', updatePolicyOverrides: MATURITY_POLICY, expiresAt: Date.now() + 90_000 },
    ]);
    updatePolicyRetentionCacheStore.upsertRecord({
      cacheKey: 'A',
      updatePolicyOverrides: MATURITY_POLICY,
      expiresAt: Date.now() + 90_000,
    });

    // Reopen: simulate a restart the way store/index.ts's createCollections()
    // does — rewire the module to the same durable database and rehydrate.
    container._resetContainerStoreStateForTests();
    updatePolicyRetentionCacheStore.clearCollectionForTesting();
    updatePolicyRetentionCacheStore.createCollections(policyDb);
    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual(['B', 'A']);
  });

  // #565: unlike the lifecycle/clock cache (#556), updatePolicyRetentionCache never got a
  // durable write-through store, so a self-update (recreate -> SIGTERM -> new process) lost
  // the stashed maturity policy even though the clock survived it. This pins the fix.
  test('end-to-end: a simulated process restart still carries updatePolicy forward', () => {
    mountPolicyRetentionStore();
    const oldFixture = makePolicyFixture({
      id: 'policy-persist-restart-old',
      updatePolicy: MATURITY_POLICY,
    });
    mountWith([{ data: oldFixture }]);

    // 1. Self-update fires: the old container is torn down and its policy overrides are
    //    stashed into both the in-memory Map and (write-through) the durable store.
    container.deleteContainer('policy-persist-restart-old', { replacementExpected: true });
    expect(updatePolicyRetentionCacheStore.listRecords()).toHaveLength(1);

    // 2. SIGTERM: simulate the old process exiting — the in-memory Map is gone, but the
    //    durable store (our stand-in for the persisted dd.json) survives untouched.
    container._resetContainerStoreStateForTests();
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);

    // 3. New process boots: store/index.ts's createCollections() would call
    //    rehydrateUpdatePolicyRetentionCacheFromStore() right after re-creating the
    //    collections.
    container.rehydrateUpdatePolicyRetentionCacheFromStore();
    expect(container._getUpdatePolicyRetentionCacheForTests().has('::local::myapp')).toBe(true);

    // 4. The watcher discovers the replacement container under the same watcher+name —
    //    insertContainer's Map lookup now hits even though it's a brand-new process.
    const inserted = container.insertContainer(
      makePolicyFixture({ id: 'policy-persist-restart-new' }),
    );
    expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
  });

  // #1280: an agent reports a recreate as an id-only dd:container-removed plus a
  // dd:container-added, in either order. retainUpdatePolicy is the removal half;
  // the live-predecessor lookup in insertContainer is the add-first half.
  describe('agent-reported removal of unknown intent (#1280)', () => {
    test('retainUpdatePolicy stashes under the identity key without flagging a replacement', () => {
      mountPolicyRetentionStore();
      mountWith([
        {
          data: makePolicyFixture({
            id: 'retain-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('retain-old', { retainUpdatePolicy: true });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
        'agent1::local::myapp',
      ]);
      expect(event.emitContainerRemoved).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'retain-old', replacementExpected: undefined }),
      );

      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'retain-new', agent: 'agent1' }),
      );
      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('retainUpdatePolicy combined with identityChangeExpected stashes under both keys', () => {
      mountPolicyRetentionStore();
      mountWith([
        {
          data: makePolicyFixture({
            id: 'retain-both',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('retain-both', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()].sort()).toEqual([
        'agent1::local::myapp',
        'id::retain-both',
      ]);
    });

    test('a same-id return consumes both stash keys, so the id entry cannot linger', () => {
      mountPolicyRetentionStore();
      mountWith([
        {
          data: makePolicyFixture({
            id: 'retain-both-take',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);
      container.deleteContainer('retain-both-take', {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(2);

      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'retain-both-take', agent: 'agent1' }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });

    test('retainUpdatePolicy skips the stash when another replica shares the compose identity', () => {
      const labels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      mountWith([
        {
          data: makePolicyFixture({
            id: 'replica-1',
            name: 'stack-web-1',
            agent: 'agent1',
            labels,
            updatePolicy: MATURITY_POLICY,
          }),
        },
        {
          data: makePolicyFixture({
            id: 'replica-2',
            name: 'stack-web-2',
            agent: 'agent1',
            labels,
          }),
        },
      ]);

      container.deleteContainer('replica-1', { retainUpdatePolicy: true });
      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);

      container.deleteContainer('replica-2', { retainUpdatePolicy: true });
      const inserted = container.insertContainer(
        makePolicyFixture({
          id: 'replica-2-new',
          name: 'stack-web-2',
          agent: 'agent1',
          labels,
        }),
      );
      expect(inserted.updatePolicy).toBeUndefined();
    });

    test('retainUpdatePolicy still stashes for a sole compose service container', () => {
      const labels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      mountWith([
        {
          data: makePolicyFixture({
            id: 'solo-old',
            name: 'stack-web-1',
            agent: 'agent1',
            labels,
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('solo-old', { retainUpdatePolicy: true });
      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'solo-new', name: 'stack-web-1', agent: 'agent1', labels }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('retainUpdatePolicy stashes nothing when the replacement is already stored', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'retain-late-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
        { data: makePolicyFixture({ id: 'retain-late-new', agent: 'agent1' }) },
      ]);

      container.deleteContainer('retain-late-old', { retainUpdatePolicy: true });

      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });

    // An inventory pass or snapshot that lists the replacement flags the removal as one,
    // even when the replacement was stored (and inherited) before the pass removed the
    // old record. The flag still goes out for HA, but a stash nobody takes would hand a
    // since-cleared policy to the next recreate.
    test('replacementExpected stashes nothing for an agent-owned record whose replacement is already stored', () => {
      mountPolicyRetentionStore();
      mountWith([
        {
          data: makePolicyFixture({
            id: 'flagged-late-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
        { data: makePolicyFixture({ id: 'flagged-late-new', agent: 'agent1' }) },
      ]);

      container.deleteContainer('flagged-late-old', { replacementExpected: true });

      expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([]);
      expect(event.emitContainerRemoved).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'flagged-late-old', replacementExpected: true }),
      );
    });

    test('replacementExpected still stashes for an agent-owned record when only another replica is stored', () => {
      const labels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      mountWith([
        {
          data: makePolicyFixture({
            id: 'flagged-replica-1',
            name: 'stack-web-1',
            agent: 'agent1',
            labels,
            updatePolicy: MATURITY_POLICY,
          }),
        },
        {
          data: makePolicyFixture({
            id: 'flagged-replica-2',
            name: 'stack-web-2',
            agent: 'agent1',
            labels,
          }),
        },
      ]);

      container.deleteContainer('flagged-replica-1', { replacementExpected: true });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
        'agent1::local::compose:stack/web',
      ]);
    });

    test('replacementExpected still stashes for a controller-local record with a same-name record stored', () => {
      mountWith([
        { data: makePolicyFixture({ id: 'flagged-local-old', updatePolicy: MATURITY_POLICY }) },
        { data: makePolicyFixture({ id: 'flagged-local-new' }) },
      ]);

      container.deleteContainer('flagged-local-old', { replacementExpected: true });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
        '::local::myapp',
      ]);
    });

    // Replicas of one compose service share the `compose:project/service` identity key, so
    // the key alone cannot say which replica a stash came from. The entry carries the
    // canonical container name, and an agent-owned insert only takes an entry recorded
    // under its own name.
    describe('compose replicas and the recorded container name', () => {
      const labels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      const COMPOSE_KEY = 'agent1::local::compose:stack/web';

      function replica(id: string, name: string, overrides: Record<string, unknown> = {}) {
        return makePolicyFixture({ id, name, agent: 'agent1', labels, ...overrides });
      }

      test.each([
        ['retainUpdatePolicy', { retainUpdatePolicy: true }],
        ['replacementExpected', { replacementExpected: true }],
      ] as const)(
        'a compose down/up through %s hands the policy only to the replica it came from',
        (_option, deleteOptions) => {
          mountPolicyRetentionStore();
          mountWith([
            { data: replica('web-1-old', 'stack-web-1') },
            { data: replica('web-2-old', 'stack-web-2', { updatePolicy: MATURITY_POLICY }) },
          ]);

          container.deleteContainer('web-1-old', deleteOptions);
          container.deleteContainer('web-2-old', deleteOptions);
          expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
            COMPOSE_KEY,
          ]);

          const first = container.insertContainer(replica('web-1-new', 'stack-web-1'));
          expect(first.updatePolicy).toBeUndefined();
          // The entry stays for the replica it belongs to.
          expect(updatePolicyRetentionCacheStore.listRecords()).toHaveLength(1);

          const second = container.insertContainer(replica('web-2-new', 'stack-web-2'));
          expect(second.updatePolicy).toEqual(MATURITY_POLICY);
          expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
          expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([]);
        },
      );

      test('records the canonical container name with the stash, in memory and on disk', () => {
        mountPolicyRetentionStore();
        mountWith([
          { data: replica('named-old', 'stack-web-2', { updatePolicy: MATURITY_POLICY }) },
        ]);

        container.deleteContainer('named-old', { retainUpdatePolicy: true });

        expect(container._getUpdatePolicyRetentionCacheForTests().get(COMPOSE_KEY)).toMatchObject({
          updatePolicyOverrides: MATURITY_POLICY,
          containerName: 'stack-web-2',
        });
        expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([
          expect.objectContaining({ cacheKey: COMPOSE_KEY, containerName: 'stack-web-2' }),
        ]);
      });

      test('the recorded name survives a restart and still decides the replica', () => {
        mountPolicyRetentionStore();
        mountWith([
          { data: replica('restart-old', 'stack-web-2', { updatePolicy: MATURITY_POLICY }) },
        ]);
        container.deleteContainer('restart-old', { retainUpdatePolicy: true });

        container._resetContainerStoreStateForTests();
        container.rehydrateUpdatePolicyRetentionCacheFromStore();

        expect(
          container.insertContainer(replica('restart-web-1', 'stack-web-1')).updatePolicy,
        ).toBeUndefined();
        expect(
          container.insertContainer(replica('restart-web-2', 'stack-web-2')).updatePolicy,
        ).toEqual(MATURITY_POLICY);
      });

      // An entry written before the name was recorded cannot say which replica it came
      // from. Under a shared compose key it is dropped: applying it could hand one
      // replica's policy to another, and dropping it only loses a policy.
      test('drops a nameless legacy entry under an agent compose identity key', () => {
        mountPolicyRetentionStore([
          {
            cacheKey: COMPOSE_KEY,
            updatePolicyOverrides: MATURITY_POLICY,
            expiresAt: Date.now() + 60_000,
          },
        ]);
        container.rehydrateUpdatePolicyRetentionCacheFromStore();

        const inserted = container.insertContainer(replica('legacy-compose-new', 'stack-web-1'));

        expect(inserted.updatePolicy).toBeUndefined();
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
        expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([]);
      });

      // A plain identity key already names the container, so the entry cannot belong to
      // anyone else and stays usable after the upgrade.
      test('applies a nameless legacy entry under an agent identity key that names the container', () => {
        mountPolicyRetentionStore([
          {
            cacheKey: 'agent1::local::myapp',
            updatePolicyOverrides: MATURITY_POLICY,
            expiresAt: Date.now() + 60_000,
          },
        ]);
        container.rehydrateUpdatePolicyRetentionCacheFromStore();

        const inserted = container.insertContainer(
          makePolicyFixture({ id: 'legacy-plain-new', agent: 'agent1' }),
        );

        expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      });

      // Controller-local records keep the name-agnostic restore, which is what lets a
      // compose service redeployed under a new container name keep its policy.
      test('a controller-local insert still takes an entry recorded under another name', () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'local-compose-old',
              name: 'stack-web-1',
              labels,
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        container.deleteContainer('local-compose-old', { replacementExpected: true });

        const inserted = container.insertContainer(
          makePolicyFixture({ id: 'local-compose-new', name: 'stack-web-renamed', labels }),
        );

        expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      });
    });

    test('an agent-owned insert inherits from the first live predecessor that holds overrides', () => {
      mountWith([
        { data: makePolicyFixture({ id: 'pred-empty', agent: 'agent1' }) },
        {
          data: makePolicyFixture({
            id: 'pred-policy',
            agent: 'agent1',
            name: 'myapp-old-1752019200000',
            updatePolicy: MATURITY_POLICY,
          }),
        },
        {
          data: makePolicyFixture({
            id: 'pred-other-agent',
            agent: 'agent2',
            updatePolicy: { skipTags: ['9.9.9'] },
          }),
        },
      ]);

      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'pred-new', agent: 'agent1' }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('an agent-owned insert layers the live predecessor overrides over declarative policy', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'pred-declarative-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      const inserted = container.insertContainer(
        makePolicyFixture({
          id: 'pred-declarative-new',
          agent: 'agent1',
          updatePolicyDeclarative: { env: {}, label: {} },
          updatePolicyOverrides: {},
        }),
      );

      expect(inserted.updatePolicyOverrides).toEqual(MATURITY_POLICY);
      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('a controller-local insert does not read a live same-name record', () => {
      mountWith([{ data: makePolicyFixture({ id: 'local-old', updatePolicy: MATURITY_POLICY }) }]);

      const inserted = container.insertContainer(makePolicyFixture({ id: 'local-new' }));

      expect(inserted.updatePolicy).toBeUndefined();
    });

    describe('DR-147: a stash that excludes its predecessor', () => {
      async function discoverReplacement(replacementId: string) {
        const watcher = {
          name: 'docker',
          configuration: { watchevents: false },
          dockerApi: {
            getContainer: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) }),
            getImage: vi.fn().mockReturnValue({
              inspect: vi.fn().mockResolvedValue({
                Id: 'image-1',
                Architecture: 'amd64',
                Os: 'linux',
                Created: '2026-01-01T00:00:00.000Z',
              }),
            }),
          },
          log: { warn: vi.fn(), debug: vi.fn() },
          ensureLogger: vi.fn(),
          ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
        };
        const helpers = {
          resolveLabelsFromContainer: vi.fn(() => ({})),
          mergeConfigWithImgset: vi.fn(() => ({})),
          normalizeContainer: vi.fn((c) => c),
          resolveImageName: vi.fn().mockReturnValue({ domain: 'ghcr.io', path: 'acme/app' }),
          resolveTagName: vi.fn().mockReturnValue('1.2.3'),
          getMatchingImgsetConfiguration: vi.fn().mockReturnValue(undefined),
        };
        const discovered = await addImageDetailsToContainerOrchestration(
          watcher as any,
          {
            Id: replacementId,
            Image: 'ghcr.io/acme/app:1.2.3',
            State: 'running',
            Labels: {},
            Names: ['/myapp'],
            Ports: [],
            Mounts: [],
          } as any,
          {},
          helpers as any,
        );
        return discovered as any;
      }

      const reportDependencies = {
        ensureLogger: vi.fn(),
        log: { child: () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() }) },
      } as any;

      // A long health gate or a failed cleanup leaves the renamed old container listed
      // after the discovery settle. Discovery of the replacement deletes the old row and
      // stashes its policy; the old container is then reported again under the kept name
      // ahead of the replacement in the same scan.
      test('the replacement takes the policy when the old container is re-reported first', async () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'old-container',
              watcher: 'docker',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        const replacement = await discoverReplacement('new-container');
        expect(container.getContainer('old-container')).toBeUndefined();

        mapContainerToContainerReport(
          makePolicyFixture({ id: 'old-container', watcher: 'docker' }) as any,
          reportDependencies,
        );
        mapContainerToContainerReport(replacement, reportDependencies);

        expect(container.getContainer('new-container')?.updatePolicy).toEqual(MATURITY_POLICY);
        expect(container.getContainer('old-container')?.updatePolicy).toBeUndefined();
      });

      test('the replacement still takes the policy when it is reported first', async () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'old-container',
              watcher: 'docker',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        const replacement = await discoverReplacement('new-container');

        mapContainerToContainerReport(replacement, reportDependencies);
        mapContainerToContainerReport(
          makePolicyFixture({ id: 'old-container', watcher: 'docker' }) as any,
          reportDependencies,
        );

        expect(container.getContainer('new-container')?.updatePolicy).toEqual(MATURITY_POLICY);
      });

      test('a replacement skipped by a later recreate: the next container still gets the policy', async () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'chain-a',
              watcher: 'docker',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        // A is deleted for B, but B is never inserted; C replaces B and finds no row to retarget.
        await discoverReplacement('chain-b');
        const replacementC = await discoverReplacement('chain-c');

        mapContainerToContainerReport(replacementC, reportDependencies);

        expect(container.getContainer('chain-c')?.updatePolicy).toEqual(MATURITY_POLICY);
      });

      test('the old container re-reported after the stash was consumed is a no-op', async () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'old-container',
              watcher: 'docker',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        const replacement = await discoverReplacement('new-container');
        mapContainerToContainerReport(replacement, reportDependencies);

        mapContainerToContainerReport(
          makePolicyFixture({ id: 'old-container', watcher: 'docker' }) as any,
          reportDependencies,
        );

        expect(container.getContainer('new-container')?.updatePolicy).toEqual(MATURITY_POLICY);
        expect(container.getContainer('old-container')?.updatePolicy).toBeUndefined();
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      });

      describe('isRenamedPredecessorOfReplacement', () => {
        const supersedeOldContainer = (updatePolicy?: unknown) => {
          mountWith([
            {
              data: makePolicyFixture({ id: 'old-container', watcher: 'docker', updatePolicy }),
            },
          ]);
          container.deleteContainer('old-container', {
            replacementExpected: true,
            excludedContainerId: 'old-container',
            supersededByContainerId: 'new-container',
          });
        };
        const oldContainer = () => makePolicyFixture({ id: 'old-container', watcher: 'docker' });

        test('is false while the replacement is not stored yet', () => {
          supersedeOldContainer(MATURITY_POLICY);

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(false);
        });

        test('is true once the replacement is stored, with or without overrides', () => {
          supersedeOldContainer();
          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(true);
        });

        test('is false again when the replacement is removed', () => {
          supersedeOldContainer();
          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));
          container.deleteContainer('new-container');

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(false);
        });

        test('is false once the record has expired', () => {
          supersedeOldContainer();
          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));
          vi.useFakeTimers();
          try {
            vi.setSystemTime(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);

            expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(false);
          } finally {
            vi.useRealTimers();
          }
        });

        test('a replacement insert removes a predecessor row that got in ahead of it', () => {
          supersedeOldContainer();
          container.insertContainer(oldContainer());

          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));

          expect(container.getContainers().map((c) => c.id)).toEqual(['new-container']);
        });

        test('the supersession record is bounded by the retention cache capacity', () => {
          const maxEntries = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
          for (let i = 0; i <= maxEntries; i++) {
            container.insertContainer(makePolicyFixture({ id: `cap-old-${i}`, name: `cap-${i}` }));
            container.deleteContainer(`cap-old-${i}`, {
              replacementExpected: true,
              supersededByContainerId: `cap-new-${i}`,
            });
          }
          container.insertContainer(makePolicyFixture({ id: 'cap-new-0', name: 'cap-0' }));
          container.insertContainer(
            makePolicyFixture({ id: `cap-new-${maxEntries}`, name: 'cap' }),
          );

          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({ id: 'cap-old-0', name: 'cap-0' }),
            ),
          ).toBe(false);
          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({ id: `cap-old-${maxEntries}`, name: 'cap' }),
            ),
          ).toBe(true);
        });

        test('is false for another id under the same name', () => {
          supersedeOldContainer();
          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));

          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({ id: 'other', watcher: 'docker' }),
            ),
          ).toBe(false);
        });

        test('removes a stored predecessor whose replacement is stored', () => {
          supersedeOldContainer();
          container.insertContainer(makePolicyFixture({ id: 'new-container', watcher: 'docker' }));
          container.insertContainer(oldContainer());

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(true);
          expect(container.getContainers().map((c) => c.id)).toEqual(['new-container']);
        });

        test('is false for a container that is already stored', () => {
          supersedeOldContainer();
          container.insertContainer(oldContainer());

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(false);
        });

        test('is false for an agent-owned container', () => {
          mountWith([{ data: makePolicyFixture({ id: 'agent-new', agent: 'edge' }) }]);

          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({
                id: 'agent-old',
                agent: 'edge',
                name: 'myapp-old-1760000000000',
              }),
            ),
          ).toBe(false);
        });

        test('is true for a rollback-renamed container whose replacement is stored', () => {
          mountWith([{ data: makePolicyFixture({ id: 'new-container' }) }]);

          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({ id: 'old-container', name: 'myapp-old-1760000000000' }),
            ),
          ).toBe(true);
        });

        test('is false for a rollback-renamed container with no replacement stored', () => {
          expect(
            container.isRenamedPredecessorOfReplacement(
              makePolicyFixture({ id: 'old-container', name: 'foo-old-1760000000000' }),
            ),
          ).toBe(false);
        });

        test('is false for a plain-named container with no record', () => {
          mountWith([{ data: makePolicyFixture({ id: 'new-container' }) }]);

          expect(
            container.isRenamedPredecessorOfReplacement(makePolicyFixture({ id: 'other' })),
          ).toBe(false);
        });

        test('discovery of a replacement records the supersession even with no overrides', async () => {
          mountWith([{ data: makePolicyFixture({ id: 'old-container', watcher: 'docker' }) }]);
          const replacement = await discoverReplacement('new-container');
          mapContainerToContainerReport(replacement, reportDependencies);

          expect(container.isRenamedPredecessorOfReplacement(oldContainer())).toBe(true);
        });
      });

      test('the excluded id lives on the entry and leaves nothing behind once it is evicted', () => {
        const maxEntries = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
        const fixtures = [];
        for (let i = 0; i <= maxEntries; i++) {
          fixtures.push({
            data: makePolicyFixture({
              id: `excl-old-${i}`,
              name: `excl-app-${i}`,
              updatePolicy: MATURITY_POLICY,
            }),
          });
        }
        mountWith(fixtures);

        for (let i = 0; i <= maxEntries; i++) {
          container.deleteContainer(`excl-old-${i}`, {
            replacementExpected: true,
            excludedContainerId: `excl-old-${i}`,
          });
        }

        const cache = container._getUpdatePolicyRetentionCacheForTests();
        expect(cache.size).toBeLessThanOrEqual(maxEntries);
        expect(cache.has('::local::excl-app-0')).toBe(false);
        expect(cache.get(`::local::excl-app-${maxEntries}`)?.excludedContainerId).toBe(
          `excl-old-${maxEntries}`,
        );
      });

      test('a plain recreate without an excluded id is still taken by any same-name insert', () => {
        mountWith([
          {
            data: makePolicyFixture({ id: 'plain-old', updatePolicy: MATURITY_POLICY }),
          },
        ]);
        container.deleteContainer('plain-old', { replacementExpected: true });

        const inserted = container.insertContainer(makePolicyFixture({ id: 'plain-new' }));

        expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      });

      test('an excluded id on a delete that is not a replacement is ignored', () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'ignored-old',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        container.deleteContainer('ignored-old', {
          retainUpdatePolicy: true,
          excludedContainerId: 'ignored-old',
        });

        const inserted = container.insertContainer(makePolicyFixture({ id: 'ignored-old' }));

        expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      });

      test('an agent-owned insert of the excluded id leaves the stash for another id', () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'agent-excl-old',
              agent: 'agent1',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        container.deleteContainer('agent-excl-old', {
          replacementExpected: true,
          excludedContainerId: 'agent-excl-old',
        });

        const excluded = container.insertContainer(
          makePolicyFixture({ id: 'agent-excl-old', agent: 'agent1', name: 'myapp' }),
        );
        const inserted = container.insertContainer(
          makePolicyFixture({ id: 'agent-excl-new', agent: 'agent1', name: 'myapp' }),
        );

        expect(excluded.updatePolicy).toBeUndefined();
        expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
      });
    });

    test('an agent-owned insert without a derivable identity looks nothing up', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'no-identity-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);
      const prepare = vi.spyOn(db, 'prepare');

      expect(() =>
        container.insertContainer(
          makePolicyFixture({ id: 'no-identity-new', agent: 'agent1', name: '' }),
        ),
      ).toThrow('Error when validating container properties');
      expect(prepare).not.toHaveBeenCalled();
    });

    test('retainUpdatePolicy ignores same-named records under another agent or watcher', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'scoped-old',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
        { data: makePolicyFixture({ id: 'scoped-other-agent', agent: 'agent2' }) },
        {
          data: makePolicyFixture({ id: 'scoped-other-watcher', agent: 'agent1', watcher: 'edge' }),
        },
        { data: makePolicyFixture({ id: 'scoped-local' }) },
      ]);

      container.deleteContainer('scoped-old', { retainUpdatePolicy: true });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
        'agent1::local::myapp',
      ]);
    });

    test('retainUpdatePolicy on a controller-local record only counts controller-local siblings', () => {
      mountWith([
        { data: makePolicyFixture({ id: 'local-retain-old', updatePolicy: MATURITY_POLICY }) },
        { data: makePolicyFixture({ id: 'local-retain-agent', agent: 'agent1' }) },
      ]);

      container.deleteContainer('local-retain-old', { retainUpdatePolicy: true });

      expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
        '::local::myapp',
      ]);
    });

    // The sibling lookup reads every row of one watcher on one agent. A delete with no
    // overrides to retain cannot stash anything, so it must not pay for the lookup.
    describe('identity-sibling lookup cost', () => {
      const SIBLING_LOOKUP_SQL_FRAGMENT = 'FROM containers WHERE watcher = ?';

      function siblingLookupSql(prepare: { mock: { calls: unknown[][] } }): string[] {
        return prepare.mock.calls
          .map(([sql]) => String(sql))
          .filter((sql) => sql.includes(SIBLING_LOOKUP_SQL_FRAGMENT));
      }

      test.each([
        ['retainUpdatePolicy', { retainUpdatePolicy: true }],
        ['replacementExpected', { replacementExpected: true }],
      ] as const)(
        '%s looks up no siblings for an agent-owned record with nothing to retain',
        (_option, deleteOptions) => {
          mountWith([
            { data: makePolicyFixture({ id: 'cost-empty', agent: 'agent1' }) },
            { data: makePolicyFixture({ id: 'cost-other', agent: 'agent1', name: 'redis' }) },
          ]);
          const prepare = vi.spyOn(db, 'prepare');

          container.deleteContainer('cost-empty', deleteOptions);

          expect(siblingLookupSql(prepare)).toEqual([]);
          expect(container.getContainer('cost-empty')).toBeUndefined();
          expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
        },
      );

      test('a record with overrides to retain still looks its siblings up', () => {
        mountWith([
          {
            data: makePolicyFixture({
              id: 'cost-policy',
              agent: 'agent1',
              updatePolicy: MATURITY_POLICY,
            }),
          },
        ]);
        const prepare = vi.spyOn(db, 'prepare');

        container.deleteContainer('cost-policy', { retainUpdatePolicy: true });

        expect(siblingLookupSql(prepare)).toHaveLength(1);
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(1);
      });

      // Every agent-owned insert without a stash hit runs the lookup too, and nothing
      // gates that one. An index on (watcher, COALESCE(agent, '')) keeps it to the rows
      // of one watcher on one agent, already in rowid order, so no sort step either.
      test('the lookup is served by an index on watcher and agent, with no sort step', () => {
        const prepare = vi.spyOn(db, 'prepare');
        container.insertContainer(makePolicyFixture({ id: 'cost-insert', agent: 'agent1' }));
        const [sql] = siblingLookupSql(prepare);
        prepare.mockRestore();

        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all('local', 'agent1')
          .map((step) => String(step.detail));

        expect(plan).toEqual([expect.stringContaining('USING INDEX containers_watcher_agent')]);
      });
    });

    test('an agent-owned insert never adopts from the stored record with its own id', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'self-id',
            agent: 'agent1',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);
      const duplicate = makePolicyFixture({ id: 'self-id', agent: 'agent1' });

      expect(() => container.insertContainer(duplicate)).toThrow();
      expect(duplicate).not.toHaveProperty('updatePolicy');
      expect(container.getContainer('self-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('an agent-owned insert does not adopt from a same-named record with a different compose identity', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'compose-pred',
            agent: 'agent1',
            labels: {
              'com.docker.compose.project': 'stack',
              'com.docker.compose.service': 'web',
            },
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'plain-new', agent: 'agent1' }),
      );

      expect(inserted.updatePolicy).toBeUndefined();
    });
  });

  // DR-112: the mirror image of the recreate case above. Here the Docker id is
  // untouched and the *identity* changes: a container handed from the controller's
  // local watcher to an agent that now watches the same daemon, or a watcher renamed
  // under it. The identity key changes with it, so the stash above can never match.
  // deleteContainer's identityChangeExpected keys the stash on the Docker id instead.
  describe('identity change hand-off (DR-112)', () => {
    test('carries the update policy from a controller-owned record to the agent that takes the container over', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'moved-to-agent',
            watcher: 'local',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('moved-to-agent', { identityChangeExpected: true });
      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'moved-to-agent', agent: 'edge-agent', watcher: 'remote' }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('carries the update policy across a watcher rename', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'renamed-watcher',
            watcher: 'local',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('renamed-watcher', { identityChangeExpected: true });
      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'renamed-watcher', watcher: 'home' }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('restores retained overrides when the agent stamps an empty override layer', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'moved-layered',
            watcher: 'local',
            updatePolicy: { maturityMode: 'all', maturityMinAgeDays: 7, skipTags: ['ui-tag'] },
            updatePolicyDeclarative: {
              env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
              label: { skipTags: ['old-label'] },
            },
            updatePolicyOverrides: { maturityMode: 'all', skipTags: ['ui-tag'] },
            updatePolicySources: {
              maturityMode: 'override',
              maturityMinAgeDays: 'env',
              skipTags: 'override',
            },
          }),
        },
      ]);

      container.deleteContainer('moved-layered', { identityChangeExpected: true });
      const inserted = container.insertContainer(
        makePolicyFixture({
          id: 'moved-layered',
          agent: 'edge-agent',
          watcher: 'remote',
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
          updatePolicyDeclarative: {
            env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
            label: {},
          },
          // applyDeclarativeUpdatePolicy() materializes this empty object on fresh agent data.
          updatePolicyOverrides: {},
          updatePolicySources: { maturityMode: 'env', maturityMinAgeDays: 'env' },
        }),
      );

      expect(inserted.updatePolicyOverrides).toEqual({ maturityMode: 'all', skipTags: ['ui-tag'] });
      expect(inserted.updatePolicy).toEqual({
        maturityMode: 'all',
        maturityMinAgeDays: 7,
        skipTags: ['ui-tag'],
      });
    });

    test('hands nothing to a new identity when the delete expects no replacement at all', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'plain-delete',
            watcher: 'local',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('plain-delete');
      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'plain-delete', agent: 'edge-agent', watcher: 'remote' }),
      );

      expect(inserted.updatePolicy).toBeUndefined();
    });

    test('leaves the identity-keyed stash alone, so a recreate under the same identity still inherits', () => {
      mountWith([
        {
          data: makePolicyFixture({
            id: 'recreate-old',
            watcher: 'local',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('recreate-old', { replacementExpected: true });
      const inserted = container.insertContainer(
        makePolicyFixture({ id: 'recreate-new', watcher: 'local' }),
      );

      expect(inserted.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('writes the id-keyed stash through to the durable store', () => {
      mountPolicyRetentionStore();
      mountWith([
        {
          data: makePolicyFixture({
            id: 'moved-persist',
            watcher: 'local',
            updatePolicy: MATURITY_POLICY,
          }),
        },
      ]);

      container.deleteContainer('moved-persist', { identityChangeExpected: true });

      expect(
        updatePolicyRetentionCacheStore.listRecords().map((record) => record.cacheKey),
      ).toEqual(['id::moved-persist']);
    });

    // An insert can find an entry under both of its keys. Neither key is the better
    // match in general, so the entry stashed last wins, and an expired one never
    // shadows a live one.
    describe('an entry under both keys', () => {
      const NEWER_POLICY = { skipTags: ['9.9.9'] };
      const IDENTITY_KEY = 'agent1::local::myapp';
      const ID_KEY = 'id::both-keys';

      function seedEntries(identityEntry, idEntry) {
        const cache = container._getUpdatePolicyRetentionCacheForTests();
        cache.set(IDENTITY_KEY, { containerName: 'myapp', ...identityEntry });
        cache.set(ID_KEY, { containerName: 'myapp', ...idEntry });
      }

      function insertAgentRecord() {
        return container.insertContainer(makePolicyFixture({ id: 'both-keys', agent: 'agent1' }));
      }

      // agent -> controller -> agent: the first move stashes under both keys, the
      // controller-local insert takes only the id entry, the user changes the policy, and
      // the move back stashes the new policy under the id again. The identity entry left
      // from the first move is older and must not win.
      test('an agent -> controller -> agent move restores the policy set while the controller held it', () => {
        vi.useFakeTimers();
        try {
          mountPolicyRetentionStore();
          mountWith([
            {
              data: makePolicyFixture({
                id: 'round-trip',
                agent: 'agent1',
                updatePolicy: MATURITY_POLICY,
              }),
            },
          ]);
          container.deleteContainer('round-trip', {
            identityChangeExpected: true,
            retainUpdatePolicy: true,
          });
          const local = container.insertContainer(makePolicyFixture({ id: 'round-trip' }));
          expect(local.updatePolicy).toEqual(MATURITY_POLICY);

          vi.advanceTimersByTime(60_000);
          container.updateContainer({ ...local, updatePolicy: NEWER_POLICY });
          container.deleteContainer('round-trip', { identityChangeExpected: true });

          const back = container.insertContainer(
            makePolicyFixture({ id: 'round-trip', agent: 'agent1' }),
          );

          expect(back.updatePolicy).toEqual(NEWER_POLICY);
          expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
          expect(updatePolicyRetentionCacheStore.listRecords()).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      });

      test.each([
        ['identity', 'id'],
        ['id', 'identity'],
      ] as const)('an expired %s entry does not shadow a live %s entry', (expired, live) => {
        const now = Date.now();
        const expiredEntry = { updatePolicyOverrides: MATURITY_POLICY, expiresAt: now - 1 };
        const liveEntry = { updatePolicyOverrides: NEWER_POLICY, expiresAt: now + 60_000 };
        seedEntries(
          expired === 'identity' ? expiredEntry : liveEntry,
          live === 'id' ? liveEntry : expiredEntry,
        );

        expect(insertAgentRecord().updatePolicy).toEqual(NEWER_POLICY);
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      });

      // Seeding order is stash order: a stash deletes then sets, so the Map's insertion
      // order puts the later stash last. The TTL may differ between the two stashes
      // (DD_UPDATE_POLICY_RETENTION_CACHE_TTL_MS changes across a restart), so the
      // expiresAt values below deliberately contradict the order.
      test('the id entry wins when it was stashed after an identity entry with a longer TTL', () => {
        const now = Date.now();
        seedEntries(
          { updatePolicyOverrides: MATURITY_POLICY, expiresAt: now + 600_000 },
          { updatePolicyOverrides: NEWER_POLICY, expiresAt: now + 30_000 },
        );

        expect(insertAgentRecord().updatePolicy).toEqual(NEWER_POLICY);
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      });

      test('the identity entry wins when it was stashed after an id entry with a longer TTL', () => {
        const now = Date.now();
        const cache = container._getUpdatePolicyRetentionCacheForTests();
        cache.set(ID_KEY, {
          containerName: 'myapp',
          updatePolicyOverrides: NEWER_POLICY,
          expiresAt: now + 600_000,
        });
        cache.set(IDENTITY_KEY, {
          containerName: 'myapp',
          updatePolicyOverrides: MATURITY_POLICY,
          expiresAt: now + 30_000,
        });

        expect(insertAgentRecord().updatePolicy).toEqual(MATURITY_POLICY);
        expect(cache.size).toBe(0);
      });

      test('an expired later stash does not shadow an earlier live one', () => {
        const now = Date.now();
        seedEntries(
          { updatePolicyOverrides: MATURITY_POLICY, expiresAt: now + 30_000 },
          { updatePolicyOverrides: NEWER_POLICY, expiresAt: now - 1 },
        );

        expect(insertAgentRecord().updatePolicy).toEqual(MATURITY_POLICY);
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      });

      test('two expired entries restore nothing', () => {
        const expiresAt = Date.now() - 1;
        seedEntries(
          { updatePolicyOverrides: MATURITY_POLICY, expiresAt },
          { updatePolicyOverrides: NEWER_POLICY, expiresAt },
        );

        expect(insertAgentRecord().updatePolicy).toBeUndefined();
        expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      });
    });
  });
});

describe('rollback rename policy retention regression (#535)', () => {
  test('preserves updatePolicy through rename poisoning, prune, and replacement insertion', async () => {
    const updatePolicy = { maturityMode: 'mature' as const, maturityMinAgeDays: 5 };
    const oldContainer = createContainerFixture({
      id: 'rename-policy-old',
      watcher: 'docker',
      name: 'app1',
      displayName: 'app1',
      status: 'running',
      labels: {},
      details: { ports: [], volumes: [], env: [] },
      updatePolicy,
    });
    seedContainer(oldContainer);
    const liveContainer = container.getContainer('rename-policy-old');

    updateContainerFromInspect(
      liveContainer as any,
      {
        Name: '/app1-old-1752019200000',
        State: { Status: 'running' },
        Config: { Labels: {} },
      },
      {
        getCustomDisplayNameFromLabels: () => undefined,
        updateContainer: container.updateContainer,
      },
    );

    const staleContainer = container.getContainer('rename-policy-old');
    const dockerApi = {
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      }),
    };

    await pruneOldContainers([], [staleContainer] as any, dockerApi as any);
    const inserted = container.insertContainer(
      createContainerFixture({
        id: 'rename-policy-replacement',
        watcher: 'docker',
        name: 'app1',
      }),
    );

    expect(inserted.updatePolicy).toEqual(updatePolicy);
  });

  // #1280: #537 guarded the rename *event*; a full scan that lists the outgoing
  // container between the executor's rename and its cleanup went through
  // refreshContainerIdentityFromSummary instead and poisoned the name the same way.
  test('preserves updatePolicy when a scan observes the rollback name before the replacement arrives', async () => {
    const updatePolicy = { maturityMode: 'mature' as const, maturityMinAgeDays: 5 };
    const oldContainer = createContainerFixture({
      id: 'scan-rename-old',
      watcher: 'docker',
      name: 'app1',
      displayName: 'app1',
      status: 'running',
      labels: {},
      details: { ports: [], volumes: [], env: [] },
      updatePolicy,
    });
    seedContainer(oldContainer);

    const inspect = vi.fn().mockResolvedValue({});
    const watcher = {
      name: 'docker',
      configuration: { watchevents: true },
      dockerApi: {
        getContainer: vi.fn().mockReturnValue({ inspect }),
        getImage: vi.fn().mockReturnValue({
          inspect: vi.fn().mockResolvedValue({
            Id: oldContainer.image.id,
            Architecture: oldContainer.image.architecture,
            Os: oldContainer.image.os,
            Created: oldContainer.image.created,
          }),
        }),
      },
      log: { warn: vi.fn(), debug: vi.fn() },
      ensureLogger: vi.fn(),
      ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
    };
    const helpers = {
      resolveLabelsFromContainer: vi.fn(() => ({})),
      mergeConfigWithImgset: vi.fn(() => ({})),
      normalizeContainer: vi.fn((c) => c),
      resolveImageName: vi.fn(),
      resolveTagName: vi.fn(),
      getMatchingImgsetConfiguration: vi.fn().mockReturnValue(undefined),
    };

    const scanned = await addImageDetailsToContainerOrchestration(
      watcher as any,
      {
        Id: 'scan-rename-old',
        Image: oldContainer.image.name,
        State: 'running',
        Labels: {},
        Names: ['/app1-old-1752019200000'],
        Ports: [],
        Mounts: [],
      } as any,
      {},
      helpers as any,
    );
    expect(scanned?.name).toBe('app1');
    container.updateContainer(scanned);

    const dockerApi = {
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      }),
    };
    await pruneOldContainers(
      [],
      [container.getContainer('scan-rename-old')] as any,
      dockerApi as any,
    );
    const inserted = container.insertContainer(
      createContainerFixture({
        id: 'scan-rename-replacement',
        watcher: 'docker',
        name: 'app1',
      }),
    );

    expect(inserted.updatePolicy).toEqual(updatePolicy);
  });
});

describe('updateContainerFields (roadmap 7-STORE slice 9)', () => {
  test('returns undefined when the store has not been initialized', async () => {
    vi.resetModules();
    const freshContainer = await import('./container.js');
    expect(freshContainer.updateContainerFields('missing', { status: 'running' })).toBeUndefined();
  });

  test('returns undefined when the id does not name a stored container', () => {
    expect(
      container.updateContainerFields('does-not-exist', { status: 'running' }),
    ).toBeUndefined();
  });

  test('writes only the named field and leaves every other field untouched', () => {
    seedContainer(
      createContainerFixture({
        id: 'field-patch',
        name: 'app',
        displayName: 'app',
        status: 'running',
        result: undefined,
      }),
    );

    const result = container.updateContainerFields('field-patch', { status: 'exited' });

    expect(result?.status).toBe('exited');
    expect(result?.name).toBe('app');
    expect(result?.displayName).toBe('app');
    expect(container.getContainer('field-patch')).toMatchObject({
      status: 'exited',
      name: 'app',
      displayName: 'app',
    });
  });

  test('writes multiple named fields in one call', () => {
    seedContainer(
      createContainerFixture({
        id: 'multi-field',
        name: 'old-name',
        displayName: 'old-name',
        status: 'running',
        result: undefined,
      }),
    );

    const result = container.updateContainerFields('multi-field', {
      name: 'new-name',
      displayName: 'new-name',
    });

    expect(result).toMatchObject({ name: 'new-name', displayName: 'new-name', status: 'running' });
  });

  test('recomputes updateDetectedAt inside the write when a raw update first appears', () => {
    seedContainer(
      createContainerFixture({
        id: 'lifecycle',
        result: undefined,
        updateDetectedAt: undefined,
      }),
    );

    const result = container.updateContainerFields('lifecycle', {
      result: { tag: 'newer' },
    });

    expect(result?.updateDetectedAt).toEqual(expect.any(String));
  });

  test('DR-24: a name-only delta emits exactly one containerUpdated', () => {
    seedContainer(
      createContainerFixture({
        id: 'dr24',
        name: 'old-name',
        displayName: 'old-name',
        result: undefined,
      }),
    );
    const emitted = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainerFields('dr24', { name: 'new-name' });

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ name: 'new-name' }));
  });

  test('does not emit containerUpdated when the patch does not change anything comparable', () => {
    seedContainer(createContainerFixture({ id: 'no-op', status: 'running', result: undefined }));
    const emitted = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainerFields('no-op', { status: 'running' });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('emits containerUpdated once when only release notes change', () => {
    seedContainer(
      createContainerFixture({ id: 'notes-only', status: 'running', result: { tag: '1.4.0' } }),
    );
    const emitted = vi.spyOn(event, 'emitContainerUpdated');
    const notes = {
      title: 'v1.4.0',
      body: 'notes',
      url: 'https://x',
      publishedAt: '2026-01-01T00:00:00.000Z',
      provider: 'github',
    } as const;

    container.updateContainerFields('notes-only', { sourceRepo: 'github.com/o/r' });
    container.updateContainerFields('notes-only', { currentReleaseNotes: notes });
    container.updateContainerFields('notes-only', {
      result: { tag: '1.4.0', releaseNotes: notes } as any,
    });
    // Same notes again: nothing changed, no extra event.
    container.updateContainerFields('notes-only', {
      result: { tag: '1.4.0', releaseNotes: { ...notes } } as any,
    });

    expect(emitted).toHaveBeenCalledTimes(3);
  });

  test('emits a health transition independent of other patched fields', () => {
    seedContainer(
      createContainerFixture({
        id: 'health-only',
        health: 'healthy',
        result: undefined,
        details: { startedAt: '2026-01-01T00:00:00.000Z', ports: [], volumes: [], env: [] },
      }),
    );
    const emittedHealth = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainerFields('health-only', { health: 'unhealthy' });

    expect(emittedHealth).toHaveBeenCalledWith(
      expect.objectContaining({ previousHealth: 'healthy', health: 'unhealthy' }),
    );
  });

  test('recomputes the security hash only when the patch includes security', () => {
    const scan = (critical: number) => ({
      scanner: 'trivy',
      image: 'registry/image:1.2.3',
      scannedAt: '2024-01-01T00:00:00.000Z',
      status: 'passed',
      blockSeverities: [],
      blockingCount: 0,
      summary: { unknown: 0, low: 0, medium: 0, high: 0, critical },
      vulnerabilities: [],
    });
    seedContainer(
      createContainerFixture({
        id: 'security-patch',
        result: undefined,
        security: { scan: scan(0) },
      }),
    );

    const unrelatedPatch = container.updateContainerFields('security-patch', {
      status: 'exited',
    });
    expect(unrelatedPatch?.security).toEqual({ scan: scan(0) });

    const emitted = vi.spyOn(event, 'emitContainerUpdated');
    emitted.mockClear();
    const securityPatch = container.updateContainerFields('security-patch', {
      security: { scan: scan(1) },
    });

    expect(securityPatch?.security).toEqual({ scan: scan(1) });
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  test('emits containerRemoved instead of containerUpdated when a patch renames into rollback shape', () => {
    seedContainer(
      createContainerFixture({
        id: 'rollback-in',
        name: 'app1',
        displayName: 'app1',
        result: undefined,
      }),
    );
    const emittedRemoved = vi.spyOn(event, 'emitContainerRemoved');
    const emittedUpdated = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainerFields('rollback-in', { name: 'app1-old-1752019200000' });

    expect(emittedRemoved).toHaveBeenCalledWith(expect.objectContaining({ name: 'app1' }));
    expect(emittedUpdated).not.toHaveBeenCalled();
  });

  test('emits containerUpdated when a patch renames a container out of rollback shape', () => {
    seedContainer(
      createContainerFixture({
        id: 'rollback-out',
        name: 'app1-old-1752019200000',
        displayName: 'app1-old-1752019200000',
        result: undefined,
      }),
    );
    const emittedUpdated = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainerFields('rollback-out', { name: 'app1', displayName: 'app1' });

    expect(emittedUpdated).toHaveBeenCalledTimes(1);
    expect(emittedUpdated).toHaveBeenCalledWith(expect.objectContaining({ name: 'app1' }));
  });

  // CodeRabbit: patch is typed `Partial<Container>`, so a stray `id` on the
  // patch object would be merged onto the row read by the lookup id and used
  // in `WHERE id = ?`, writing a different row (or reporting a change under
  // an id nothing here actually wrote) than the one the caller named. The
  // `Omit<Partial<Container>, 'id'>` patch type stops this at compile time;
  // this test exercises the runtime backstop for a caller that bypasses the
  // type (an untyped object, `as any`, etc.).
  test('ignores a stray id on the patch and writes only the row named by the lookup id', () => {
    seedContainer(
      createContainerFixture({
        id: 'id-protection-target',
        name: 'target-before',
        displayName: 'target-before',
        status: 'running',
        result: undefined,
      }),
    );
    seedContainer(
      createContainerFixture({
        id: 'id-protection-decoy',
        name: 'decoy-before',
        displayName: 'decoy-before',
        status: 'running',
        result: undefined,
      }),
    );

    const result = container.updateContainerFields('id-protection-target', {
      status: 'exited',
      id: 'id-protection-decoy',
    } as any);

    expect(result?.id).toBe('id-protection-target');
    expect(result?.status).toBe('exited');
    expect(container.getContainer('id-protection-target')).toMatchObject({
      id: 'id-protection-target',
      status: 'exited',
    });
    expect(container.getContainer('id-protection-decoy')).toMatchObject({
      id: 'id-protection-decoy',
      name: 'decoy-before',
      status: 'running',
    });
  });
});

describe('field-level write interleave (roadmap 7-STORE slice 9 / spec 4.3)', () => {
  const containerProcessingDependencies = {
    ensureLogger: () => {},
    log: {
      child: () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
    },
  };

  /**
   * Before this slice, both the event path (`updateContainerFromInspect`) and
   * the watch path (`mapContainerToContainerReport`) wrote the *whole*
   * container record they had in memory, built from a read that predates
   * the other path's write. Whichever one wrote last silently reverted
   * whatever the other had just persisted. Section 4.3 of
   * spec-7-store-sqlite.md calls this out explicitly: this test failed
   * against the pre-slice-9 `updateContainer`-based wiring (confirmed by
   * hand before the store change landed, per the slice's own acceptance
   * criteria) and must keep passing now that both paths write field-level
   * patches instead.
   */
  test('a rename applied by the event path during an in-flight watch cycle survives that cycle completion', () => {
    seedContainer(
      createContainerFixture({
        id: 'interleave-rename-then-scan',
        watcher: 'docker',
        name: 'old-name',
        displayName: 'old-name',
        status: 'running',
        labels: {},
        result: undefined,
      }),
    );

    // The watch cycle "starts": it reads the container before anything else
    // happens, the way container-processing.ts's caller does before the
    // async registry lookup that produces `result`.
    const watchCycleContainer = container.getContainer('interleave-rename-then-scan');

    // The event path independently reads its own copy and, "mid-cycle",
    // completes a rename through the real dependency wiring Docker.ts uses.
    const eventPathContainer = container.getContainer('interleave-rename-then-scan');
    updateContainerFromInspect(
      eventPathContainer as any,
      {
        Name: '/new-name',
        State: { Status: 'running' },
        Config: { Labels: {} },
      },
      {
        getCustomDisplayNameFromLabels: () => undefined,
        updateContainer: (id, patch) => container.updateContainerFields(id, patch),
      },
    );

    // The watch cycle now "finishes": the registry lookup it was awaiting
    // resolved to a fresh result, computed on the stale pre-rename snapshot.
    (watchCycleContainer as any).result = { tag: 'newer', digest: 'sha256:newer' };
    mapContainerToContainerReport(watchCycleContainer as any, containerProcessingDependencies);

    const stored = container.getContainer('interleave-rename-then-scan');
    expect(stored?.name).toBe('new-name');
    expect(stored?.result?.tag).toBe('newer');
  });

  test('the watch cycle result survives a rename applied by the event path after the cycle completes', () => {
    seedContainer(
      createContainerFixture({
        id: 'interleave-scan-then-rename',
        watcher: 'docker',
        name: 'old-name',
        displayName: 'old-name',
        status: 'running',
        labels: {},
        result: undefined,
      }),
    );

    // Both paths take their stale snapshot up front, before either writes.
    const watchCycleContainer = container.getContainer('interleave-scan-then-rename');
    const eventPathContainer = container.getContainer('interleave-scan-then-rename');

    // The watch cycle finishes first and persists its fresh result.
    (watchCycleContainer as any).result = { tag: 'newer', digest: 'sha256:newer' };
    mapContainerToContainerReport(watchCycleContainer as any, containerProcessingDependencies);

    // The event path, still holding its pre-scan snapshot, completes its
    // rename afterwards.
    updateContainerFromInspect(
      eventPathContainer as any,
      {
        Name: '/new-name',
        State: { Status: 'running' },
        Config: { Labels: {} },
      },
      {
        getCustomDisplayNameFromLabels: () => undefined,
        updateContainer: (id, patch) => container.updateContainerFields(id, patch),
      },
    );

    const stored = container.getContainer('interleave-scan-then-rename');
    expect(stored?.result?.tag).toBe('newer');
    expect(stored?.name).toBe('new-name');
  });
});

describe('dependency field persistence (spec 7.5 slice 1)', () => {
  const dependencyFields = {
    dependsOn: ['db', 'cache'],
    dependsOnSource: 'label',
    dependsOnAction: 'restart',
  } as const;

  function readDependencyFields(stored: Record<string, unknown> | undefined) {
    return {
      dependsOn: stored?.dependsOn,
      dependsOnSource: stored?.dependsOnSource,
      dependsOnAction: stored?.dependsOnAction,
    };
  }

  test('insertContainer keeps the dependency fields through every read path', () => {
    container.insertContainer(createContainerFixture({ id: 'deps-insert', ...dependencyFields }));

    expect(readDependencyFields(container.getContainer('deps-insert'))).toEqual(dependencyFields);
    expect(readDependencyFields(container.getContainerRaw('deps-insert'))).toEqual(
      dependencyFields,
    );
    expect(readDependencyFields(container.getContainers()[0])).toEqual(dependencyFields);
  });

  test('keeps an explicitly empty dependsOn list', () => {
    container.insertContainer(
      createContainerFixture({
        id: 'deps-empty',
        dependsOn: [],
        dependsOnSource: 'label',
        dependsOnAction: 'update',
      }),
    );

    expect(container.getContainer('deps-empty')?.dependsOn).toEqual([]);
  });

  test('updateContainer persists the dependency fields of a whole-record write', () => {
    container.insertContainer(createContainerFixture({ id: 'deps-update' }));

    container.updateContainer(
      createContainerFixture({
        id: 'deps-update',
        dependsOn: ['db'],
        dependsOnSource: 'compose',
        dependsOnAction: 'update',
      }),
    );

    expect(readDependencyFields(container.getContainer('deps-update'))).toEqual({
      dependsOn: ['db'],
      dependsOnSource: 'compose',
      dependsOnAction: 'update',
    });
  });

  test('updateContainerFields persists a dependency patch and an unrelated patch keeps it', () => {
    container.insertContainer(createContainerFixture({ id: 'deps-patch', ...dependencyFields }));

    container.updateContainerFields('deps-patch', {
      dependsOn: ['redis'],
      dependsOnSource: 'compose',
    });
    container.updateContainerFields('deps-patch', { status: 'exited' });

    expect(readDependencyFields(container.getContainer('deps-patch'))).toEqual({
      dependsOn: ['redis'],
      dependsOnSource: 'compose',
      dependsOnAction: 'restart',
    });
  });

  test('updateContainerFields clears dependency fields patched to undefined', () => {
    container.insertContainer(createContainerFixture({ id: 'deps-clear', ...dependencyFields }));

    container.updateContainerFields('deps-clear', {
      dependsOn: undefined,
      dependsOnSource: undefined,
    });

    expect(readDependencyFields(container.getContainer('deps-clear'))).toEqual({
      dependsOn: undefined,
      dependsOnSource: undefined,
      dependsOnAction: 'restart',
    });
  });

  test('a row stored before migration 7 reads back with no dependency fields after the upgrade', () => {
    const legacyDb = createMemoryDatabase();
    try {
      migrate(
        legacyDb,
        MIGRATIONS.filter((migration) => migration.version < 7),
      );
      const row: Record<string, unknown> | undefined = container.buildImportedContainerRow(
        createContainerFixture({ id: 'deps-pre-migration', ...dependencyFields }),
      );
      if (!row) {
        throw new Error('fixture failed container validation');
      }
      delete row.dependency_config;
      delete row.group_policy;
      delete row.label_owned;
      const columns = Object.keys(row);
      legacyDb
        .prepare(
          `INSERT INTO containers (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        )
        .run(...columns.map((column) => row[column] as string | number | null));

      expect(migrate(legacyDb)).toEqual([
        7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
      ]);
      container.createCollections(legacyDb);

      const stored = container.getContainer('deps-pre-migration');
      expect(stored?.name).toBe('test');
      expect(readDependencyFields(stored)).toEqual({
        dependsOn: undefined,
        dependsOnSource: undefined,
        dependsOnAction: undefined,
      });
    } finally {
      container.createCollections(db);
      legacyDb.close();
    }
  });

  test('a compose-derived dependency change observed by a full scan is persisted', async () => {
    const composeDirectory = createTemporaryStoreDirectory();
    try {
      const composeFilePath = path.join(composeDirectory, 'compose.yml');
      fs.writeFileSync(
        composeFilePath,
        [
          'services:',
          '  web:',
          '    image: organization/image',
          '    depends_on:',
          '      - db',
          '  db:',
          '    image: postgres',
          '',
        ].join('\n'),
        'utf8',
      );
      const composeLabels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
        'com.docker.compose.project.config_files': composeFilePath,
      };
      const storedContainer = createContainerFixture({
        id: 'deps-full-scan',
        watcher: 'docker',
        name: 'web',
        displayName: 'web',
        status: 'running',
        labels: composeLabels,
        details: { ports: [], volumes: [], env: [] },
      });
      seedContainer(storedContainer);

      const watcher = {
        name: 'docker',
        configuration: { watchevents: true },
        dockerApi: {
          getContainer: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) }),
          getImage: vi.fn().mockReturnValue({
            inspect: vi.fn().mockResolvedValue({
              Id: storedContainer.image.id,
              Architecture: storedContainer.image.architecture,
              Os: storedContainer.image.os,
              Created: storedContainer.image.created,
            }),
          }),
        },
        log: { warn: vi.fn(), debug: vi.fn() },
        ensureLogger: vi.fn(),
        ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
      };
      const helpers = {
        resolveLabelsFromContainer: vi.fn(() => ({})),
        mergeConfigWithImgset: vi.fn(() => ({})),
        normalizeContainer: vi.fn((c) => c),
        resolveImageName: vi.fn(),
        resolveTagName: vi.fn(),
        getMatchingImgsetConfiguration: vi.fn().mockReturnValue(undefined),
      };

      await addImageDetailsToContainerOrchestration(
        watcher as any,
        {
          Id: 'deps-full-scan',
          Image: storedContainer.image.name,
          State: 'running',
          Labels: composeLabels,
          Names: ['/web'],
          Ports: [],
          Mounts: [],
        } as any,
        {},
        helpers as any,
      );

      expect(readDependencyFields(container.getContainer('deps-full-scan'))).toEqual({
        dependsOn: ['db'],
        dependsOnSource: 'compose',
        dependsOnAction: 'update',
      });
    } finally {
      removeTemporaryStoreDirectory(composeDirectory);
    }
  });
});
