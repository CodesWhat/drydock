/**
 * Mutation-testing pins for the approval ledger store: row-to-record field presence, the
 * prune timer and insert-count triggers, the retention boundary and free-text search.
 */
import type { ApprovalRecordInput } from '../model/approval.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as approvalStore from './approval.js';
import type { Database } from './db/driver.js';

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function createInput(overrides: Partial<ApprovalRecordInput> = {}): ApprovalRecordInput {
  return {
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
    ...overrides,
  };
}

/** Insert a row and mark it decided at `decidedAtMs`, so retention can age it out. */
function insertDecided(containerId: string, decidedAtMs: number): string {
  const row = approvalStore.insertApproval(createInput({ containerId }));
  approvalStore.updateApproval(row.id, {
    decision: 'approved',
    decidedAt: new Date(decidedAtMs).toISOString(),
    decidedBy: 'tester',
  });
  return row.id;
}

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  approvalStore.createCollections(db);
});

afterEach(() => {
  approvalStore.resetApprovalStoreForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
});

describe('row to record mapping', () => {
  test('a freshly inserted row has no optional property at all', () => {
    const record = approvalStore.insertApproval(createInput(), { now: 1_700_000_000_000 });

    expect(record).toStrictEqual({
      schemaVersion: 1,
      id: record.id,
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
      createdAt: new Date(1_700_000_000_000).toISOString(),
      createdAtMs: 1_700_000_000_000,
      decision: 'pending',
    });
  });

  test('every optional column that holds a value comes back, including falsy ones', () => {
    const inserted = approvalStore.insertApproval(
      createInput({
        agent: 'edge-1',
        releaseNotesUrl: 'https://example.invalid/notes',
        scanCritical: 0,
        scanHigh: 2,
        scanMedium: 3,
        scanLow: 4,
        scanUnknown: 5,
        scanAt: '2026-01-02T03:04:05.000Z',
      }),
      { now: 1_700_000_000_000 },
    );
    approvalStore.updateApproval(inserted.id, {
      decision: 'approved',
      decidedAt: '2026-01-03T00:00:00.000Z',
      decidedBy: 'tester',
      decisionNote: '',
      deferredUntil: '2026-02-01T00:00:00.000Z',
      operationId: 'op-1',
      outcome: 'failed',
      resolvedAt: '2026-01-04T00:00:00.000Z',
      resolution: 'superseded',
    });

    expect(approvalStore.getApprovalById(inserted.id)).toStrictEqual({
      schemaVersion: 1,
      id: inserted.id,
      containerId: 'container-1',
      containerIdentityKey: '::local::nginx',
      containerName: 'nginx',
      watcher: 'local',
      agent: 'edge-1',
      image: 'library/nginx',
      fromRef: '1.2.3',
      toRef: '1.2.4',
      candidateRef: '1.2.4',
      updateKind: 'tag',
      semverDiff: 'patch',
      releaseNotesUrl: 'https://example.invalid/notes',
      scanCritical: 0,
      scanHigh: 2,
      scanMedium: 3,
      scanLow: 4,
      scanUnknown: 5,
      scanAt: '2026-01-02T03:04:05.000Z',
      createdAt: new Date(1_700_000_000_000).toISOString(),
      createdAtMs: 1_700_000_000_000,
      decision: 'approved',
      decidedAt: '2026-01-03T00:00:00.000Z',
      decidedBy: 'tester',
      decisionNote: '',
      deferredUntil: '2026-02-01T00:00:00.000Z',
      operationId: 'op-1',
      outcome: 'failed',
      resolvedAt: '2026-01-04T00:00:00.000Z',
      resolution: 'superseded',
    });
  });

  test.each([
    ['agent', { agent: 'edge-1' }],
    ['releaseNotesUrl', { releaseNotesUrl: 'https://example.invalid/notes' }],
    ['scanCritical', { scanCritical: 7 }],
    ['scanHigh', { scanHigh: 7 }],
    ['scanMedium', { scanMedium: 7 }],
    ['scanLow', { scanLow: 7 }],
    ['scanUnknown', { scanUnknown: 7 }],
    ['scanAt', { scanAt: '2026-01-02T03:04:05.000Z' }],
  ])('only %s is present when it is the only optional column set', (field, extra) => {
    const record = approvalStore.insertApproval(createInput(extra));

    const present = Object.keys(record).filter((key) =>
      [
        'agent',
        'releaseNotesUrl',
        'scanCritical',
        'scanHigh',
        'scanMedium',
        'scanLow',
        'scanUnknown',
        'scanAt',
      ].includes(key),
    );
    expect(present).toEqual([field]);
  });

  test.each([
    ['decidedAt', { decidedAt: '2026-01-03T00:00:00.000Z' }],
    ['decidedBy', { decidedBy: 'tester' }],
    ['decisionNote', { decisionNote: 'note' }],
    ['deferredUntil', { deferredUntil: '2026-02-01T00:00:00.000Z' }],
    ['operationId', { operationId: 'op-1' }],
    ['outcome', { outcome: 'applied' as const }],
    ['resolvedAt', { resolvedAt: '2026-01-04T00:00:00.000Z' }],
    ['resolution', { resolution: 'superseded' as const }],
  ])('only %s is present when it is the only decision column set', (field, patch) => {
    const inserted = approvalStore.insertApproval(createInput());
    approvalStore.updateApproval(inserted.id, patch);

    const record = approvalStore.getApprovalById(inserted.id) as Record<string, unknown>;
    const present = Object.keys(record).filter((key) =>
      [
        'decidedAt',
        'decidedBy',
        'decisionNote',
        'deferredUntil',
        'operationId',
        'outcome',
        'resolvedAt',
        'resolution',
      ].includes(key),
    );
    expect(present).toEqual([field]);
  });
});

describe('periodic prune timer', () => {
  function startWithFakeTimers(): void {
    approvalStore.resetApprovalStoreForTests();
    vi.useFakeTimers();
    approvalStore.createCollections(db);
  }

  test('fires on the hour, not before', () => {
    startWithFakeTimers();
    insertDecided('stale', Date.now() - 40 * DAY_MS);

    vi.advanceTimersByTime(HOUR_MS - 1);
    expect(approvalStore.findApprovalsByContainerId('stale')).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(approvalStore.findApprovalsByContainerId('stale')).toHaveLength(0);
  });

  test('restarting replaces the timer instead of stacking another, and reset stops it', () => {
    startWithFakeTimers();
    expect(vi.getTimerCount()).toBe(1);

    approvalStore.createCollections(db);
    expect(vi.getTimerCount()).toBe(1);

    approvalStore.resetApprovalStoreForTests();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('unrefs the timer so it cannot hold the process open', () => {
    approvalStore.resetApprovalStoreForTests();
    const unref = vi.fn();
    vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as NodeJS.Timeout);

    approvalStore.createCollections(db);

    expect(unref).toHaveBeenCalledTimes(1);
  });
});

describe('insert-count prune trigger', () => {
  test('prunes on the hundredth insert since startup, not the ninety-ninth or hundred-and-first', () => {
    const staleId = insertDecided('stale', Date.now() - 40 * DAY_MS);

    for (let i = 2; i < approvalStore.APPROVAL_PRUNE_INSERT_INTERVAL; i += 1) {
      approvalStore.insertApproval(createInput({ containerId: `filler-${i}` }));
    }
    expect(approvalStore.getApprovalById(staleId)).toBeDefined();

    approvalStore.insertApproval(createInput({ containerId: 'filler-last' }));
    expect(approvalStore.getApprovalById(staleId)).toBeUndefined();
  });
});

describe('pruneOldApprovals retention boundary', () => {
  test('keeps a row exactly at the cutoff and removes one a millisecond older', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const atCutoff = insertDecided('at-cutoff', now - 30 * DAY_MS);
    const pastCutoff = insertDecided('past-cutoff', now - 30 * DAY_MS - 1);

    expect(approvalStore.pruneOldApprovals(30, now)).toBe(1);

    expect(approvalStore.getApprovalById(atCutoff)).toBeDefined();
    expect(approvalStore.getApprovalById(pastCutoff)).toBeUndefined();
  });
});

describe('listApprovals free-text search', () => {
  test('matches case-insensitively and ignores surrounding whitespace', () => {
    approvalStore.insertApproval(createInput({ containerId: 'a', containerName: 'nginx' }));

    expect(approvalStore.listApprovals({ q: 'NGINX' }).total).toBe(1);
    expect(approvalStore.listApprovals({ q: '  NgInX  ' }).total).toBe(1);
    expect(approvalStore.listApprovals({ q: 'postgres' }).total).toBe(0);
  });

  test('searches the name, image, from-ref and to-ref columns', () => {
    approvalStore.insertApproval(
      createInput({
        containerId: 'a',
        containerName: 'alpha',
        image: 'registry/Image-Needle',
        fromRef: '0.0.1',
        toRef: '0.0.2',
        candidateRef: '0.0.2',
      }),
    );
    approvalStore.insertApproval(
      createInput({
        containerId: 'b',
        containerName: 'beta',
        image: 'other',
        fromRef: 'FromNeedle-1',
        toRef: '9.9.9',
        candidateRef: '9.9.9',
      }),
    );
    approvalStore.insertApproval(
      createInput({
        containerId: 'c',
        containerName: 'gamma',
        image: 'other',
        fromRef: '8.8.8',
        toRef: 'ToNeedle-2',
        candidateRef: 'ToNeedle-2',
      }),
    );
    approvalStore.insertApproval(
      createInput({
        containerId: 'd',
        containerName: 'NameNeedle',
        image: 'other',
        fromRef: '7.7.7',
        toRef: '7.7.8',
        candidateRef: '7.7.8',
      }),
    );

    expect(approvalStore.listApprovals({ q: 'needle' }).total).toBe(4);
    expect(approvalStore.listApprovals({ q: 'image-needle' }).records[0].containerId).toBe('a');
    expect(approvalStore.listApprovals({ q: 'fromneedle' }).records[0].containerId).toBe('b');
    expect(approvalStore.listApprovals({ q: 'toneedle' }).records[0].containerId).toBe('c');
    expect(approvalStore.listApprovals({ q: 'nameneedle' }).records[0].containerId).toBe('d');
  });

  test('a blank query applies no text filter', () => {
    approvalStore.insertApproval(createInput({ containerId: 'a' }));
    approvalStore.insertApproval(createInput({ containerId: 'b', candidateRef: '2.0.0' }));

    expect(approvalStore.listApprovals({ q: '   ' }).total).toBe(2);
  });
});
