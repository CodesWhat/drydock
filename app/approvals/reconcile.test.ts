/**
 * Tests for the approval reconciler (spec-ca-2-approval-queue.md, slice 2).
 *
 * Driven through the real event bus and a real in-memory SQLite store, so the wiring is
 * exercised rather than described. The trigger registry, the global update mode and
 * self-update availability are the only doubles.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as events from '../event/index.js';
import {
  clearAllListenersForTests,
  emitContainerRemoved,
  emitContainerReport,
  emitContainerReports,
  emitContainerUpdateApplied,
  emitContainerUpdateFailed,
} from '../event/index.js';
import type { ActionPolicyTrigger } from '../model/action-policy.js';
import type { Container } from '../model/container.js';
import * as approvalStore from '../store/approval.js';
import type { Database } from '../store/db/driver.js';
import * as groupPolicyStore from '../store/group-policy.js';
import * as operationStore from '../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as reconcile from './reconcile.js';

const {
  getServerConfigurationMock,
  getConfiguredPublicUrlMock,
  getStateMock,
  getUpdateModeMock,
  isSelfUpdateAvailableMock,
  warnMock,
} = vi.hoisted(() => ({
  getServerConfigurationMock: vi.fn(),
  getConfiguredPublicUrlMock: vi.fn(),
  getStateMock: vi.fn(),
  getUpdateModeMock: vi.fn(),
  isSelfUpdateAvailableMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getConfiguredPublicUrl: getConfiguredPublicUrlMock,
  getServerConfiguration: getServerConfigurationMock,
}));
vi.mock('../registry/index.js', () => ({ getState: getStateMock }));
vi.mock('../store/settings.js', () => ({ getUpdateMode: getUpdateModeMock }));
vi.mock('../triggers/providers/docker/self-update-availability.js', () => ({
  isSelfUpdateAvailable: isSelfUpdateAvailableMock,
}));
vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: warnMock, debug: vi.fn(), error: vi.fn() }),
  },
}));

function createTrigger(
  auto: 'all' | 'none' | 'onauto' = 'none',
  id = 'docker.local',
  threshold?: string,
): Record<string, ActionPolicyTrigger> {
  return {
    [id]: {
      type: 'docker',
      configuration: { auto, ...(threshold !== undefined ? { threshold } : {}) },
      getId: () => id,
    } as unknown as ActionPolicyTrigger,
  };
}

function createContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'container-1',
    name: 'nginx',
    displayName: 'nginx',
    displayIcon: 'icon',
    status: 'running',
    watcher: 'local',
    image: {
      id: 'image-1',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'library/nginx',
      tag: { value: '1.2.3', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: { tag: '1.2.4' },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.2.3',
      remoteValue: '1.2.4',
      semverDiff: 'patch',
    },
    ...overrides,
  } as Container;
}

function allRows() {
  return approvalStore.listApprovals({ status: 'all' }).records;
}

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  approvalStore.createCollections(db);
  operationStore.createCollections(db);
  getStateMock.mockReturnValue({ trigger: createTrigger('none') });
  getConfiguredPublicUrlMock.mockReturnValue(undefined);
  getServerConfigurationMock.mockReturnValue({ feature: { containeractions: true } });
  getUpdateModeMock.mockReturnValue('manual');
  isSelfUpdateAvailableMock.mockReturnValue(true);
  reconcile.init();
});

afterEach(() => {
  reconcile.deregisterForTests();
  approvalStore.resetApprovalStoreForTests();
  clearAllListenersForTests();
  vi.clearAllMocks();
  db.close();
});

describe('init', () => {
  test('is idempotent, so a row is created once per report and not once per call', async () => {
    reconcile.init();
    reconcile.init();

    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toHaveLength(1);
  });

  test('deregisters its listeners', async () => {
    reconcile.init();
    reconcile.deregisterForTests();

    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toHaveLength(0);
  });
});

describe('reconcileContainer', () => {
  test('inserts a pending row on first sighting', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toMatchObject([
      {
        containerId: 'container-1',
        containerName: 'nginx',
        candidateRef: '1.2.4',
        fromRef: '1.2.3',
        toRef: '1.2.4',
        decision: 'pending',
      },
    ]);
  });

  test('is idempotent across watch cycles', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    await emitContainerReport({ container: createContainer(), changed: false });
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toHaveLength(1);
  });

  test('reconciles every container in a bulk report', async () => {
    await emitContainerReports([
      { container: createContainer(), changed: true },
      {
        container: createContainer({ id: 'container-2', name: 'redis' }),
        changed: true,
      },
    ]);

    expect(allRows()).toHaveLength(2);
  });

  test('creates no row for a container with no raw update', async () => {
    const container = createContainer({
      result: { tag: '1.2.3' },
      updateKind: { kind: 'unknown' },
    });

    await emitContainerReport({ container, changed: false });

    expect(allRows()).toHaveLength(0);
  });

  // Spec edge case 8.
  test('creates no row for a hard-blocked container', async () => {
    getStateMock.mockReturnValue({ trigger: createTrigger('onauto') });

    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toHaveLength(0);
  });

  // Spec edge case 9.
  test('creates a row for a soft-blocked container', async () => {
    const container = createContainer({
      updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' },
    });

    await emitContainerReport({ container, changed: false });

    expect(allRows()).toHaveLength(1);
  });

  // Spec edge case 13.
  test('honours the self-update-unavailable hard blocker', async () => {
    isSelfUpdateAvailableMock.mockReturnValue(false);
    const container = createContainer({
      image: { ...createContainer().image, name: 'codeswhat/drydock' },
    });

    await emitContainerReport({ container, changed: true });

    expect(allRows()).toHaveLength(0);
  });

  test('ignores a report with no container id', async () => {
    await emitContainerReport({
      container: createContainer({ id: '' }),
      changed: true,
    });

    expect(allRows()).toHaveLength(0);
  });

  test('ignores a report with no container at all', async () => {
    await emitContainerReport({ changed: true } as never);

    expect(allRows()).toHaveLength(0);
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('creates no row when the candidate carries neither a tag nor a digest', async () => {
    const container = createContainer({
      image: { ...createContainer().image, created: '2026-01-01T00:00:00.000Z' },
      result: { created: '2026-02-01T00:00:00.000Z' },
      updateKind: { kind: 'unknown' },
    });

    await emitContainerReport({ container, changed: true });

    expect(allRows()).toHaveLength(0);
    expect(warnMock).not.toHaveBeenCalled();
  });

  // Spec edge case 10 (the #411 class of bug).
  test('same-named containers on two agents get independent rows', async () => {
    const first = createContainer({ id: 'c-a', agent: 'edge-1' });
    const second = createContainer({ id: 'c-b', agent: 'edge-2' });

    getStateMock.mockReturnValue({
      trigger: {
        'edge-1.docker.local': {
          type: 'docker',
          agent: 'edge-1',
          configuration: { auto: 'none' },
          getId: () => 'edge-1.docker.local',
        } as unknown as ActionPolicyTrigger,
        'edge-2.docker.local': {
          type: 'docker',
          agent: 'edge-2',
          configuration: { auto: 'none' },
          getId: () => 'edge-2.docker.local',
        } as unknown as ActionPolicyTrigger,
      },
    });

    await emitContainerReports([
      { container: first, changed: true },
      { container: second, changed: true },
    ]);

    expect(
      allRows()
        .map((row) => row.containerIdentityKey)
        .sort(),
    ).toStrictEqual(['edge-1::local::nginx', 'edge-2::local::nginx']);
  });
});

// Spec edge case 1.
describe('supersession', () => {
  test('a newer candidate supersedes the pending row and leaves the count at one', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: {
          kind: 'tag',
          localValue: '1.2.3',
          remoteValue: '1.2.5',
          semverDiff: 'patch',
        },
      }),
      changed: true,
    });

    const rows = allRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.candidateRef === '1.2.4')).toMatchObject({
      resolution: 'superseded',
    });
    const queued = rows.find((row) => row.candidateRef === '1.2.5');
    expect(queued).toMatchObject({ decision: 'pending' });
    expect(queued?.resolvedAt).toBeUndefined();
    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('supersedes a stale row even when the newer candidate is itself hard-blocked', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    getStateMock.mockReturnValue({ trigger: createTrigger('onauto') });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    expect(allRows()).toMatchObject([{ candidateRef: '1.2.4', resolution: 'superseded' }]);
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('supersedes a deferred row, because the deferral is on a candidate that is gone', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, {
      decision: 'deferred',
      deferredUntil: '2999-01-01T00:00:00.000Z',
    });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    expect(allRows().find((candidate) => candidate.id === row.id)).toMatchObject({
      resolution: 'superseded',
    });
    expect(approvalStore.countApprovals().deferred).toBe(0);
  });

  test('leaves a decided row alone, because the operator already answered for it', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, {
      decision: 'rejected',
      decidedAt: '2026-01-01T00:00:00.000Z',
      decidedBy: 'scott',
    });

    await emitContainerReport({ container: createContainer(), changed: true });

    const rejected = allRows().find((candidate) => candidate.id === row.id);
    expect(rejected).toMatchObject({ decision: 'rejected' });
    expect(rejected?.resolution).toBeUndefined();
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('does not supersede a row that was already resolved', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, {
      resolution: 'container-removed',
      resolvedAt: '2026-01-01T00:00:00.000Z',
    });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    expect(allRows().find((candidate) => candidate.id === row.id)).toMatchObject({
      resolution: 'container-removed',
      resolvedAt: '2026-01-01T00:00:00.000Z',
    });
  });
});

describe('a candidate whose ref flips between digest and tag (#1500)', () => {
  const withDigest = () =>
    createContainer({
      result: { tag: '1.2.4', digest: 'sha256:aaa' },
    });
  const withoutDigest = () => createContainer({ result: { tag: '1.2.4' } });

  test('keeps one open row through digest, tag, digest', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });
    await emitContainerReport({ container: withoutDigest(), changed: true });
    await emitContainerReport({ container: withDigest(), changed: true });

    const rows = allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ candidateRef: 'sha256:aaa', decision: 'pending' });
    expect(rows[0].resolution).toBeUndefined();
    expect(approvalStore.listApprovals({ status: 'pending' }).records).toHaveLength(1);
    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('keeps one open row through tag, digest, tag', async () => {
    await emitContainerReport({ container: withoutDigest(), changed: true });
    await emitContainerReport({ container: withDigest(), changed: true });
    await emitContainerReport({ container: withoutDigest(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('still supersedes when the tag itself changes', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5', digest: 'sha256:bbb' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    const rows = allRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.candidateRef === 'sha256:aaa')).toMatchObject({
      resolution: 'superseded',
    });
    expect(rows.find((row) => row.candidateRef === 'sha256:bbb')).toMatchObject({
      decision: 'pending',
    });
  });

  test('does not treat two different digest updates as one candidate', async () => {
    const digestUpdate = (digest: string) =>
      createContainer({
        image: {
          ...createContainer().image,
          digest: { watch: true, value: 'sha256:old' },
        },
        result: { tag: '1.2.3', digest },
        updateKind: { kind: 'digest', localValue: 'sha256:old', remoteValue: digest },
      });
    await emitContainerReport({ container: digestUpdate('sha256:aaa'), changed: true });
    await emitContainerReport({ container: digestUpdate('sha256:bbb'), changed: true });

    expect(allRows().find((row) => row.candidateRef === 'sha256:aaa')).toMatchObject({
      resolution: 'superseded',
    });
    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('a superseded row for the same ref does not block a still-pending candidate', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });
    const [stale] = allRows();
    approvalStore.updateApproval(stale.id, {
      resolution: 'superseded',
      resolvedAt: '2026-01-01T00:00:00.000Z',
    });

    await emitContainerReport({ container: withDigest(), changed: true });

    const rows = allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: stale.id, decision: 'pending' });
    expect(rows[0].resolution).toBeUndefined();
    expect(rows[0].resolvedAt).toBeUndefined();
    expect(approvalStore.listApprovals({ status: 'pending' }).records).toHaveLength(1);
  });

  test('a withdrawn deferred row comes back as a plain pending row', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });
    const [stale] = allRows();
    approvalStore.updateApproval(stale.id, {
      decision: 'deferred',
      deferredUntil: '2999-01-01T00:00:00.000Z',
      decisionNote: 'later',
      resolution: 'candidate-withdrawn',
      resolvedAt: '2026-01-01T00:00:00.000Z',
    });

    await emitContainerReport({ container: withDigest(), changed: true });

    const [row] = allRows();
    expect(row).toMatchObject({ id: stale.id, decision: 'pending' });
    expect(row.deferredUntil).toBeUndefined();
    expect(row.decisionNote).toBeUndefined();
    expect(row.resolution).toBeUndefined();
  });

  test('an operator-rejected row for the same candidate keeps blocking a requeue', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, {
      decision: 'rejected',
      decidedAt: '2026-01-01T00:00:00.000Z',
      decidedBy: 'scott',
    });

    await emitContainerReport({ container: withDigest(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(approvalStore.countApprovals().pending).toBe(0);
  });
});

describe('an operator decision survives the ref flipping between digest and tag', () => {
  const withDigest = (digest = 'sha256:aaa') =>
    createContainer({ result: { tag: '1.2.4', digest } });
  const withoutDigest = () => createContainer({ result: { tag: '1.2.4' } });
  let notified: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notified = vi.fn();
    events.registerApprovalPendingNotification(notified);
  });

  function reject(id: string) {
    approvalStore.updateApproval(id, {
      decision: 'rejected',
      decidedAt: '2026-01-01T00:00:00.000Z',
      decidedBy: 'scott',
    });
  }

  test('a rejected digest-backed candidate is not requeued by a tag-only report with that tag skipped', async () => {
    await emitContainerReport({ container: withDigest(), changed: true });
    const [row] = allRows();
    reject(row.id);
    notified.mockClear();

    const skipped = createContainer({
      result: { tag: '1.2.4' },
      updatePolicy: { skipTags: ['1.2.4'] },
    });
    await emitContainerReport({ container: skipped, changed: true });
    await emitContainerReport({ container: withDigest(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(allRows()[0]).toMatchObject({ id: row.id, decision: 'rejected' });
    expect(approvalStore.countApprovals().pending).toBe(0);
    expect(notified).not.toHaveBeenCalled();
  });

  test('a rejected tag-only candidate is not requeued once its digest arrives', async () => {
    await emitContainerReport({ container: withoutDigest(), changed: true });
    const [row] = allRows();
    reject(row.id);
    notified.mockClear();

    await emitContainerReport({ container: withDigest(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(approvalStore.countApprovals().pending).toBe(0);
    expect(notified).not.toHaveBeenCalled();
  });

  test('resolves a pending duplicate of a rejected candidate as superseded', async () => {
    const seed = (candidateRef: string) =>
      approvalStore.insertApproval({
        containerId: 'container-1',
        containerIdentityKey: '::local::nginx',
        containerName: 'nginx',
        watcher: 'local',
        image: 'library/nginx',
        fromRef: '1.2.3',
        toRef: '1.2.4',
        candidateRef,
        updateKind: 'tag',
        semverDiff: 'patch',
      });
    const rejected = seed('sha256:aaa');
    reject(rejected.id);
    const duplicate = seed('1.2.4');

    await emitContainerReport({ container: withDigest(), changed: true });

    const rows = allRows();
    expect(rows.find((r) => r.id === rejected.id)).toMatchObject({ decision: 'rejected' });
    expect(rows.find((r) => r.id === rejected.id)?.resolution).toBeUndefined();
    expect(rows.find((r) => r.id === duplicate.id)).toMatchObject({ resolution: 'superseded' });
    expect(approvalStore.countApprovals().pending).toBe(0);
    expect(notified).not.toHaveBeenCalled();
  });

  test.each([
    ['digest then tag', () => withDigest(), withoutDigest],
    ['tag then digest', withoutDigest, () => withDigest()],
  ])(
    'an approved candidate still running is not queued again, %s',
    async (_label, first, second) => {
      await emitContainerReport({ container: first(), changed: true });
      const [row] = allRows();
      approvalStore.updateApproval(row.id, { decision: 'approved', operationId: 'op-1' });
      notified.mockClear();

      await emitContainerReport({ container: second(), changed: true });

      expect(allRows()).toHaveLength(1);
      expect(approvalStore.countApprovals().pending).toBe(0);
      expect(notified).not.toHaveBeenCalled();
    },
  );

  test('resolves a pending duplicate of an approved candidate as superseded', async () => {
    const seed = (candidateRef: string) =>
      approvalStore.insertApproval({
        containerId: 'container-1',
        containerIdentityKey: '::local::nginx',
        containerName: 'nginx',
        watcher: 'local',
        image: 'library/nginx',
        fromRef: '1.2.3',
        toRef: '1.2.4',
        candidateRef,
        updateKind: 'tag',
        semverDiff: 'patch',
      });
    const approved = seed('sha256:aaa');
    approvalStore.updateApproval(approved.id, { decision: 'approved', operationId: 'op-1' });
    const duplicate = seed('1.2.4');

    await emitContainerReport({ container: withDigest(), changed: true });

    expect(allRows().find((r) => r.id === duplicate.id)).toMatchObject({
      resolution: 'superseded',
    });
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('two different known digests for the same tag supersede the pending candidate', async () => {
    await emitContainerReport({ container: withDigest('sha256:aaa'), changed: true });
    await emitContainerReport({ container: withDigest('sha256:bbb'), changed: true });

    const rows = allRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.candidateRef === 'sha256:aaa')).toMatchObject({
      resolution: 'superseded',
    });
    expect(rows.find((r) => r.candidateRef === 'sha256:bbb')).toMatchObject({
      decision: 'pending',
    });
  });
});

describe('candidate withdrawal', () => {
  test('marks a pending row withdrawn once the candidate disappears', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.3' },
        updateKind: { kind: 'unknown' },
      }),
      changed: true,
    });

    expect(allRows()).toMatchObject([{ resolution: 'candidate-withdrawn' }]);
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('leaves a row pending when the candidate stands but a hard blocker appeared', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    getStateMock.mockReturnValue({ trigger: createTrigger('onauto') });

    await emitContainerReport({ container: createContainer(), changed: false });

    const [row] = allRows();
    expect(allRows()).toHaveLength(1);
    expect(row).toMatchObject({ decision: 'pending' });
    expect(row.resolution).toBeUndefined();
  });
});

// Spec edge case 2.
describe('container removal', () => {
  test('resolves every open row for the removed container', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    emitContainerRemoved({ id: 'container-1' });

    expect(allRows()).toMatchObject([{ resolution: 'container-removed' }]);
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('leaves other containers alone', async () => {
    await emitContainerReports([
      { container: createContainer(), changed: true },
      { container: createContainer({ id: 'container-2' }), changed: true },
    ]);

    emitContainerRemoved({ id: 'container-1' });

    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('ignores a removal payload with no id', () => {
    expect(() => emitContainerRemoved({})).not.toThrow();
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('leaves a decided row as the operator left it', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, { decision: 'rejected', decidedBy: 'scott' });

    emitContainerRemoved({ id: 'container-1' });

    expect(allRows()[0]).toMatchObject({ decision: 'rejected' });
    expect(allRows()[0].resolution).toBeUndefined();
  });
});

// Spec edge cases 6 and 7 — the mode-flip pair that falsifies the predicate cheaply.
describe('trigger threshold under auto mode', () => {
  const majorCandidate = () =>
    createContainer({
      result: { tag: '2.0.0' },
      updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '2.0.0', semverDiff: 'major' },
    });

  beforeEach(() => {
    getUpdateModeMock.mockReturnValue('auto');
  });

  test('keeps a major candidate pending when the auto action threshold is minor', async () => {
    getStateMock.mockReturnValue({ trigger: createTrigger('all', 'docker.local', 'minor') });

    await emitContainerReport({ container: majorCandidate(), changed: true });

    expect(allRows()).toMatchObject([{ candidateRef: '2.0.0', decision: 'pending' }]);
    expect(allRows()[0].resolution).toBeUndefined();
  });

  test('resolves a minor candidate as auto-applied under the same threshold', async () => {
    getStateMock.mockReturnValue({ trigger: createTrigger('all', 'docker.local', 'minor') });
    const container = createContainer({
      result: { tag: '1.3.0' },
      updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.3.0', semverDiff: 'minor' },
    });
    await emitContainerReport({ container, changed: true });
    expect(allRows()).toHaveLength(0);

    // A row that was queued earlier is resolved once the trigger will apply it itself.
    getUpdateModeMock.mockReturnValue('manual');
    await emitContainerReport({ container, changed: false });
    getUpdateModeMock.mockReturnValue('auto');
    await emitContainerReport({ container, changed: false });

    expect(allRows()).toMatchObject([{ resolution: 'auto-applied', decidedBy: 'system' }]);
  });

  test('resolves a major candidate as auto-applied when the threshold is all', async () => {
    getStateMock.mockReturnValue({ trigger: createTrigger('all', 'docker.local', 'all') });

    await emitContainerReport({ container: majorCandidate(), changed: true });

    expect(allRows()).toHaveLength(0);
  });
});

describe('a trigger that separates update types', () => {
  function separateTriggers(auto: 'all' | 'none') {
    return {
      trigger: {
        'docker.local': {
          type: 'docker',
          configuration: { auto, threshold: 'minor', separateupdatetypes: true },
          getId: () => 'docker.local',
        } as unknown as ActionPolicyTrigger,
      },
    };
  }

  const majorPrimary = () =>
    createContainer({
      result: {
        tag: '2.0.0',
        updateCandidates: { minor: { tag: '1.3.0', semverDiff: 'minor' } },
      },
      updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '2.0.0', semverDiff: 'major' },
    });

  test('queues the candidate inside the threshold instead of the primary', async () => {
    getStateMock.mockReturnValue(separateTriggers('none'));

    await emitContainerReport({ container: majorPrimary(), changed: true });

    expect(allRows()).toMatchObject([
      { candidateRef: '1.3.0', toRef: '1.3.0', semverDiff: 'minor', decision: 'pending' },
    ]);
  });

  test('queues nothing under auto mode, where the trigger applies the candidate itself', async () => {
    getUpdateModeMock.mockReturnValue('auto');
    getStateMock.mockReturnValue(separateTriggers('all'));

    await emitContainerReport({ container: majorPrimary(), changed: true });

    expect(allRows()).toHaveLength(0);
  });
});

describe('update-mode flips', () => {
  test('auto to manual queues the previously auto-dispatched candidate, without duplicating', async () => {
    getUpdateModeMock.mockReturnValue('auto');
    getStateMock.mockReturnValue({ trigger: createTrigger('all') });

    await emitContainerReport({ container: createContainer(), changed: true });
    expect(allRows()).toHaveLength(0);

    getUpdateModeMock.mockReturnValue('manual');
    await emitContainerReport({ container: createContainer(), changed: false });
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toHaveLength(1);
    expect(approvalStore.countApprovals().pending).toBe(1);
  });

  test('manual to auto resolves the orphaned row as auto-applied by the system', async () => {
    getStateMock.mockReturnValue({ trigger: createTrigger('all') });
    await emitContainerReport({ container: createContainer(), changed: true });
    expect(approvalStore.countApprovals().pending).toBe(1);

    getUpdateModeMock.mockReturnValue('auto');
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toMatchObject([{ resolution: 'auto-applied', decidedBy: 'system' }]);
    expect(approvalStore.countApprovals().pending).toBe(0);
  });

  test('a manual-resolved container keeps its row when the mode flips to auto', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    getUpdateModeMock.mockReturnValue('auto');
    await emitContainerReport({ container: createContainer(), changed: false });

    const [row] = allRows();
    expect(allRows()).toHaveLength(1);
    expect(row).toMatchObject({ decision: 'pending' });
    expect(row.resolution).toBeUndefined();
  });
});

// Spec 7.3: a group policy saved after a report was built still applies to that report.
describe('a group policy saved mid-scan', () => {
  const memberLabels = { 'com.docker.compose.project': 'payments' };

  beforeEach(() => {
    groupPolicyStore.createCollections(db);
    getUpdateModeMock.mockReturnValue('auto');
    getStateMock.mockReturnValue({ trigger: createTrigger('all') });
  });

  afterEach(() => {
    groupPolicyStore.clearCollectionForTesting();
  });

  test('queues a candidate the stale snapshot would have read as auto-dispatched', async () => {
    const stale = createContainer({ labels: memberLabels });
    await emitContainerReport({ container: stale, changed: true });
    expect(allRows()).toHaveLength(0);

    groupPolicyStore.insertGroupPolicy('payments', { actions: { updateMode: 'manual' } }, 'u');
    await emitContainerReport({ container: stale, changed: false });

    expect(allRows()).toMatchObject([{ containerId: 'container-1', decision: 'pending' }]);
  });

  test('does not resolve an open row as auto-applied on the stale read', async () => {
    getUpdateModeMock.mockReturnValue('manual');
    const stale = createContainer({ labels: memberLabels });
    await emitContainerReport({ container: stale, changed: true });
    expect(approvalStore.countApprovals().pending).toBe(1);

    groupPolicyStore.insertGroupPolicy('payments', { actions: { updateMode: 'manual' } }, 'u');
    getUpdateModeMock.mockReturnValue('auto');
    await emitContainerReport({ container: stale, changed: false });

    expect(allRows()).toHaveLength(1);
    expect(allRows()[0].resolution).toBeUndefined();
    expect(approvalStore.countApprovals().pending).toBe(1);
  });
});

// Spec edge case 3.
describe('operation outcomes', () => {
  function seedApprovedRow(operationId = 'op-1'): string {
    const record = approvalStore.insertApproval({
      containerId: 'container-1',
      containerIdentityKey: '::local::nginx',
      containerName: 'nginx',
      watcher: 'local',
      image: 'library/nginx',
      fromRef: '1.2.3',
      toRef: '1.2.4',
      candidateRef: '1.2.4',
      updateKind: 'tag',
      semverDiff: 'patch',
    });
    approvalStore.updateApproval(record.id, {
      decision: 'approved',
      decidedAt: '2026-01-01T00:00:00.000Z',
      operationId,
    });
    return record.id;
  }

  test('stamps applied on the row carrying the operation id', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateApplied({ containerName: 'nginx', operationId: 'op-1' });

    expect(approvalStore.getApprovalById(id)?.outcome).toBe('applied');
  });

  test('records no outcome for a dry run, which applied nothing', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateApplied({
      containerName: 'nginx',
      operationId: 'op-1',
      phase: 'dryrun',
    });

    expect(approvalStore.getApprovalById(id)?.outcome).toBeUndefined();
  });

  test('stamps rolled-back when the failure carries a rollback reason', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateFailed({
      containerName: 'nginx',
      error: 'health gate failed',
      operationId: 'op-1',
      rollbackReason: 'health-gate',
    });

    expect(approvalStore.getApprovalById(id)?.outcome).toBe('rolled-back');
  });

  test('uses the persisted failed status when recovery includes a diagnostic rollback reason', async () => {
    const id = seedApprovedRow();
    operationStore.insertOperation({ id: 'op-1', containerName: 'nginx' });
    operationStore.markOperationTerminal('op-1', {
      status: 'failed',
      phase: 'recovery-failed',
      rollbackReason: 'original_container_intact',
    });

    await vi.waitFor(() => expect(approvalStore.getApprovalById(id)?.outcome).toBe('failed'));
  });

  test('stamps failed when the failure carries no rollback reason', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateFailed({
      containerName: 'nginx',
      error: 'pull failed',
      operationId: 'op-1',
    });

    expect(approvalStore.getApprovalById(id)?.outcome).toBe('failed');
  });

  test('ignores a legacy string applied payload, which carries no operation id', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateApplied('nginx');

    expect(approvalStore.getApprovalById(id)?.outcome).toBeUndefined();
  });

  test('ignores an applied payload with no operation id', async () => {
    const id = seedApprovedRow();

    await emitContainerUpdateApplied({ containerName: 'nginx' });

    expect(approvalStore.getApprovalById(id)?.outcome).toBeUndefined();
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('ignores an operation id no row carries', async () => {
    const id = seedApprovedRow('op-1');

    await emitContainerUpdateApplied({ containerName: 'nginx', operationId: 'op-2' });

    expect(approvalStore.getApprovalById(id)?.outcome).toBeUndefined();
    expect(warnMock).not.toHaveBeenCalled();
  });
});

describe('an approved candidate whose update failed', () => {
  let notified: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notified = vi.fn();
    events.registerApprovalPendingNotification(notified);
  });

  async function approveAndFail(): Promise<string> {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, {
      decision: 'approved',
      decidedAt: '2026-01-01T00:00:00.000Z',
      decidedBy: 'scott',
      operationId: 'op-1',
    });
    await emitContainerUpdateFailed({ containerName: 'nginx', operationId: 'op-1' } as never);
    expect(allRows()[0]).toMatchObject({ decision: 'approved', outcome: 'failed' });
    notified.mockClear();
    return row.id;
  }

  test('returns to Pending on the next unchanged report, once', async () => {
    const id = await approveAndFail();

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toHaveLength(1);
    expect(allRows()[0]).toMatchObject({ id, decision: 'pending' });
    expect(allRows()[0].outcome).toBeUndefined();
    expect(approvalStore.countApprovals().pending).toBe(1);
    expect(notified).toHaveBeenCalledTimes(1);

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toHaveLength(1);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, 'rolled-back'] as const)(
    'reopens an interrupted prepare failure with a missing or stale stored outcome (%s)',
    async (outcome) => {
      await emitContainerReport({ container: createContainer(), changed: true });
      const [row] = allRows();
      approvalStore.updateApproval(row.id, {
        decision: 'approved',
        operationId: 'op-recovery',
        outcome,
      });
      operationStore.insertOperation({
        id: 'op-recovery',
        containerName: 'nginx',
        status: 'in-progress',
        phase: 'prepare',
      });

      reconcile.deregisterForTests();
      operationStore.markOperationTerminal('op-recovery', {
        status: 'failed',
        phase: 'recovery-failed',
        rollbackReason: 'original_container_intact',
      });
      expect(approvalStore.getApprovalById(row.id)?.outcome).toBe(outcome);
      reconcile.init();
      notified.mockClear();

      await emitContainerReport({ container: createContainer(), changed: false });
      await emitContainerReport({ container: createContainer(), changed: false });

      expect(allRows()).toMatchObject([{ id: row.id, decision: 'pending' }]);
      expect(allRows()[0].outcome).toBeUndefined();
      expect(allRows()[0].operationId).toBeUndefined();
      expect(notified).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ approvalId: row.id }),
      );
    },
  );

  test.each([
    [{ status: 'rolled-back' }, 'rolled-back'],
    [{ status: 'succeeded' }, 'applied'],
    [{ status: 'succeeded', phase: 'staged' }, undefined],
    [{ status: 'succeeded', phase: 'dryrun' }, undefined],
    [{ status: 'expired' }, undefined],
  ] as const)('keeps a decided row after a missed %j outcome', async (terminal, expected) => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, { decision: 'approved', operationId: 'op-recovery' });
    operationStore.insertOperation({ id: 'op-recovery', containerName: 'nginx' });
    reconcile.deregisterForTests();
    operationStore.markOperationTerminal('op-recovery', terminal);
    reconcile.init();
    notified.mockClear();

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toMatchObject([{ id: row.id, decision: 'approved' }]);
    expect(allRows()[0].outcome).toBe(expected);
    expect(notified).not.toHaveBeenCalled();
  });

  test('keeps a reservation decided before dispatch attaches its operation id', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, { decision: 'approved' });
    notified.mockClear();

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()).toMatchObject([{ id: row.id, decision: 'approved' }]);
    expect(allRows()[0].outcome).toBeUndefined();
    expect(notified).not.toHaveBeenCalled();
  });

  test('stays decided while a hard blocker holds the candidate, and returns when it lifts', async () => {
    const id = await approveAndFail();
    getStateMock.mockReturnValue({ trigger: createTrigger('onauto') });

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()[0]).toMatchObject({ id, decision: 'approved', outcome: 'failed' });
    expect(notified).not.toHaveBeenCalled();

    getStateMock.mockReturnValue({ trigger: createTrigger('none') });
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()[0]).toMatchObject({ id, decision: 'pending' });
  });

  test('a rolled-back approval stays decided', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    const [row] = allRows();
    approvalStore.updateApproval(row.id, { decision: 'approved', operationId: 'op-2' });
    await emitContainerUpdateFailed({
      containerName: 'nginx',
      operationId: 'op-2',
      rollbackReason: 'health',
    } as never);

    await emitContainerReport({ container: createContainer(), changed: false });

    expect(allRows()[0]).toMatchObject({ decision: 'approved', outcome: 'rolled-back' });
    expect(approvalStore.countApprovals().pending).toBe(0);
  });
});

describe('failure isolation', () => {
  test('a store failure never breaks the watch cycle', async () => {
    const insertSpy = vi.spyOn(approvalStore, 'insertApproval').mockImplementation(() => {
      throw new Error('collection gone');
    });

    try {
      await expect(
        emitContainerReport({ container: createContainer(), changed: true }),
      ).resolves.toBeUndefined();
    } finally {
      insertSpy.mockRestore();
    }

    expect(warnMock).toHaveBeenCalledWith('Approval reconciliation failed: collection gone');
  });

  test('a rejected event dispatch is logged rather than left unhandled', async () => {
    const emitSpy = vi
      .spyOn(events, 'emitApprovalEvent')
      .mockRejectedValue(new Error('bus is down'));

    try {
      await emitContainerReport({ container: createContainer(), changed: true });
      await vi.waitFor(() =>
        expect(warnMock).toHaveBeenCalledWith('Approval event dispatch failed: bus is down'),
      );
    } finally {
      emitSpy.mockRestore();
    }

    expect(allRows()).toHaveLength(1);
  });
});

describe('pending-approval notification', () => {
  let notified: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notified = vi.fn();
    events.registerApprovalPendingNotification(notified);
  });

  test('fires once on row insert with the row refs and a deep link when DD_PUBLIC_URL is set', async () => {
    getConfiguredPublicUrlMock.mockReturnValue('https://dd.example.com');

    await emitContainerReport({ container: createContainer(), changed: true });

    const [row] = allRows();
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified).toHaveBeenCalledWith({
      container: expect.objectContaining({ id: 'container-1', name: 'nginx' }),
      approvalId: row.id,
      fromRef: '1.2.3',
      toRef: '1.2.4',
      approvalUrl: `https://dd.example.com/approvals?id=${row.id}`,
    });
  });

  test('omits the link when no public URL is configured', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified.mock.calls[0][0]).not.toHaveProperty('approvalUrl');
  });

  test('does not re-notify when the same pending candidate is seen again', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(notified).toHaveBeenCalledTimes(1);
  });

  test('does not re-notify once the candidate row is decided and re-seen', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    approvalStore.updateApproval(allRows()[0].id, { decision: 'rejected' });
    await emitContainerReport({ container: createContainer(), changed: false });

    expect(notified).toHaveBeenCalledTimes(1);
  });

  test('notifies again for a superseding candidate', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    expect(notified).toHaveBeenCalledTimes(2);
  });

  test('still creates the row but sends no notification under update mode notify', async () => {
    getUpdateModeMock.mockReturnValue('notify');

    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(notified).not.toHaveBeenCalled();
  });

  test('still creates the row but sends no notification when container actions are disabled', async () => {
    getServerConfigurationMock.mockReturnValue({ feature: { containeractions: false } });

    await emitContainerReport({ container: createContainer(), changed: true });

    expect(allRows()).toHaveLength(1);
    expect(notified).not.toHaveBeenCalled();
  });

  test('does not notify for a hard-blocked container', async () => {
    isSelfUpdateAvailableMock.mockReturnValue(false);
    await emitContainerReport({
      container: createContainer({
        image: { ...createContainer().image, name: 'codeswhat/drydock' },
      }),
      changed: true,
    });

    expect(notified).not.toHaveBeenCalled();
  });

  test('a rejected notification dispatch is logged rather than left unhandled', async () => {
    const emitSpy = vi
      .spyOn(events, 'emitApprovalPendingNotification')
      .mockRejectedValue(new Error('bus is down'));

    try {
      await emitContainerReport({ container: createContainer(), changed: true });
      await vi.waitFor(() =>
        expect(warnMock).toHaveBeenCalledWith('Approval pending notification failed: bus is down'),
      );
    } finally {
      emitSpy.mockRestore();
    }

    expect(allRows()).toHaveLength(1);
  });
});

// Spec edge case 14 / the DR-4 lesson.
describe('queue-change events', () => {
  function approvalEvents() {
    return vi
      .mocked(events.emitApprovalEvent)
      .mock.calls.map(([payload]: [events.ApprovalEventPayload]) => payload);
  }

  beforeEach(() => {
    vi.spyOn(events, 'emitApprovalEvent');
  });

  afterEach(() => {
    vi.mocked(events.emitApprovalEvent).mockRestore();
  });

  test('announces a created row with five scalars and no container payload', async () => {
    await emitContainerReport({
      container: createContainer({
        security: {
          updateScan: {
            status: 'passed',
            image: 'library/nginx:1.2.4',
            scannedAt: '2026-01-01T00:00:00.000Z',
            summary: { critical: 1, high: 2, medium: 3, low: 4, unknown: 5 },
            vulnerabilities: Array.from({ length: 500 }, (_unused, index) => ({
              id: `CVE-2026-${index}`,
              severity: 'HIGH',
            })),
          },
        },
      } as unknown as Partial<Container>),
      changed: true,
    });

    const [payload] = approvalEvents();
    expect(Object.keys(payload).sort()).toStrictEqual([
      'containerId',
      'containerName',
      'decision',
      'id',
      'kind',
      'pendingCount',
    ]);
    expect(payload).toMatchObject({
      kind: 'created',
      containerId: 'container-1',
      containerName: 'nginx',
      decision: 'pending',
      pendingCount: 1,
    });
    expect(JSON.stringify(payload).length).toBeLessThan(256 * 1024);
  });

  test('announces a resolved row with the count it leaves behind', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });

    emitContainerRemoved({ id: 'container-1' });

    expect(approvalEvents().map((payload) => [payload.kind, payload.pendingCount])).toStrictEqual([
      ['created', 1],
      ['resolved', 0],
    ]);
  });

  test('announces one resolved event per row a supersession retires', async () => {
    await emitContainerReport({ container: createContainer(), changed: true });
    await emitContainerReport({
      container: createContainer({
        result: { tag: '1.2.5' },
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
      }),
      changed: true,
    });

    expect(approvalEvents().map((payload) => payload.kind)).toStrictEqual([
      'created',
      'resolved',
      'created',
    ]);
  });
});

// Spec edge case 12 / the DR-8 agent-mode invariant.
describe('the ledger is controller-owned', () => {
  test('no module under app/agent reaches the approval store or the reconciler', () => {
    const agentDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../agent');
    const offenders: string[] = [];

    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(entryPath);
          continue;
        }
        if (!entry.name.endsWith('.ts')) {
          continue;
        }
        const source = fs.readFileSync(entryPath, 'utf-8');
        if (source.includes('store/approval') || source.includes('approvals/reconcile')) {
          offenders.push(entryPath);
        }
      }
    };

    walk(agentDirectory);

    expect(offenders).toStrictEqual([]);
  });

  test('an ingest the ownership gate dropped mints nothing, because it emits no report', async () => {
    // `canIngestAuthoritativeContainer` returns false for a foreign id, so
    // `processAuthoritativeContainers` pushes nothing and emits an empty batch. That
    // empty batch is the only thing the ledger ever sees from a rejected sync frame.
    await emitContainerReports([]);

    expect(allRows()).toHaveLength(0);
  });
});
