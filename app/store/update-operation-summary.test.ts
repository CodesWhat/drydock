import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

const NOW_MS = Date.parse('2026-12-15T10:00:00.000Z');

let database: Database;
let sequence = 0;

function insertRow(options: {
  status: string;
  completedAt?: string | null;
  updatedAt?: string;
  agent?: string | null;
  phase?: string;
}) {
  sequence += 1;
  const completedAt =
    options.completedAt === undefined ? '2026-12-15T08:00:00.000Z' : options.completedAt;
  database
    .prepare(
      `INSERT INTO update_operations
        (id, container_name, status, phase, agent, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `op-${sequence}`,
      `container-${sequence}`,
      options.status,
      options.phase ?? 'succeeded',
      options.agent ?? null,
      '2026-01-01T00:00:00.000Z',
      options.updatedAt ?? completedAt ?? '2026-12-15T08:00:00.000Z',
      completedAt,
    );
}

beforeEach(() => {
  sequence = 0;
  database = createMigratedMemoryDatabase();
  updateOperation.createCollections(database);
});

afterEach(() => {
  database.close();
});

describe('getOperationOutcomeSummary', () => {
  test('zero-fills every UTC day of the range, today last', () => {
    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.range).toBe('7d');
    expect(summary.from).toBe('2026-12-09T00:00:00.000Z');
    expect(summary.to).toBe('2026-12-15T10:00:00.000Z');
    expect(summary.days.map((day) => day.date)).toStrictEqual([
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
    ]);
    expect(summary.days.every((day) => day.applied + day.failed + day.rolledBack === 0)).toBe(true);
    expect(summary.totals).toStrictEqual({ applied: 0, failed: 0, rolledBack: 0 });
    expect(summary.agents).toBeUndefined();
  });

  test.each([
    ['30d', 30],
    ['90d', 90],
  ] as const)('%s yields %i day buckets', (range, count) => {
    expect(updateOperation.getOperationOutcomeSummary(range, { nowMs: NOW_MS }).days).toHaveLength(
      count,
    );
  });

  test('maps succeeded, failed and rolled-back to applied, failed and rolledBack', () => {
    insertRow({ status: 'succeeded' });
    insertRow({ status: 'succeeded' });
    insertRow({ status: 'failed' });
    insertRow({ status: 'rolled-back' });
    insertRow({ status: 'rolled-back', completedAt: '2026-12-13T23:59:59.999Z' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.days.find((day) => day.date === '2026-12-15')).toStrictEqual({
      date: '2026-12-15',
      applied: 2,
      failed: 1,
      rolledBack: 1,
    });
    expect(summary.days.find((day) => day.date === '2026-12-13')).toStrictEqual({
      date: '2026-12-13',
      applied: 0,
      failed: 0,
      rolledBack: 1,
    });
    expect(summary.totals).toStrictEqual({ applied: 2, failed: 1, rolledBack: 2 });
  });

  test('leaves dry runs and staged writes out, since neither replaced a container', () => {
    insertRow({ status: 'succeeded' });
    insertRow({ status: 'succeeded', phase: 'recovered-active' });
    insertRow({ status: 'succeeded', phase: 'dryrun' });
    insertRow({ status: 'succeeded', phase: 'staged', agent: 'edge-1' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', {
      nowMs: NOW_MS,
      byAgent: true,
    });

    expect(summary.totals).toStrictEqual({ applied: 2, failed: 0, rolledBack: 0 });
    expect(summary.days.at(-1)).toStrictEqual({
      date: '2026-12-15',
      applied: 2,
      failed: 0,
      rolledBack: 0,
    });
    expect(summary.agents).toStrictEqual([{ agent: null, applied: 2, failed: 0, rolledBack: 0 }]);
  });

  test('ignores queued, in-progress, expired and skipped-dependency operations', () => {
    insertRow({ status: 'queued', completedAt: null, updatedAt: '2026-12-15T09:00:00.000Z' });
    insertRow({ status: 'in-progress', completedAt: null, updatedAt: '2026-12-15T09:00:00.000Z' });
    insertRow({ status: 'expired' });
    insertRow({ status: 'skipped-dependency' });

    expect(
      updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS }).totals,
    ).toStrictEqual({ applied: 0, failed: 0, rolledBack: 0 });
  });

  test('drops operations completed before the window', () => {
    insertRow({ status: 'succeeded', completedAt: '2026-12-08T23:59:59.999Z' });
    insertRow({ status: 'succeeded', completedAt: '2026-12-09T00:00:00.000Z' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.totals.applied).toBe(1);
    expect(summary.days[0]).toStrictEqual({
      date: '2026-12-09',
      applied: 1,
      failed: 0,
      rolledBack: 0,
    });
  });

  test('buckets by completion time, not the later updated_at', () => {
    insertRow({
      status: 'failed',
      completedAt: '2026-12-10T12:00:00.000Z',
      updatedAt: '2026-12-15T09:00:00.000Z',
    });

    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.days.find((day) => day.date === '2026-12-10')?.failed).toBe(1);
    expect(summary.days.find((day) => day.date === '2026-12-15')?.failed).toBe(0);
  });

  test('normalizes a zone offset to the UTC date', () => {
    insertRow({ status: 'succeeded', completedAt: '2026-12-14T23:30:00-05:00' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.days.find((day) => day.date === '2026-12-15')?.applied).toBe(1);
  });

  test('includes agent-run operations and breaks them out with byAgent', () => {
    insertRow({ status: 'succeeded' });
    insertRow({ status: 'succeeded', agent: 'edge-b' });
    insertRow({ status: 'failed', agent: 'edge-a' });
    insertRow({ status: 'rolled-back', agent: 'edge-b' });

    const plain = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });
    expect(plain.totals).toStrictEqual({ applied: 2, failed: 1, rolledBack: 1 });
    expect(plain.agents).toBeUndefined();

    const byAgent = updateOperation.getOperationOutcomeSummary('7d', {
      nowMs: NOW_MS,
      byAgent: true,
    });
    expect(byAgent.agents).toStrictEqual([
      { agent: null, applied: 1, failed: 0, rolledBack: 0 },
      { agent: 'edge-a', applied: 0, failed: 1, rolledBack: 0 },
      { agent: 'edge-b', applied: 1, failed: 0, rolledBack: 1 },
    ]);
  });

  test('ends the range at the current time when the caller names none', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW_MS);
      insertRow({ status: 'succeeded' });

      const summary = updateOperation.getOperationOutcomeSummary('7d');

      expect(summary.from).toBe('2026-12-09T00:00:00.000Z');
      expect(summary.to).toBe('2026-12-15T10:00:00.000Z');
      expect(summary.days.at(-1)).toStrictEqual({
        date: '2026-12-15',
        applied: 1,
        failed: 0,
        rolledBack: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('skips a completion stamped after the range instead of counting it', () => {
    insertRow({ status: 'succeeded', completedAt: '2026-12-16T05:00:00.000Z' });
    insertRow({ status: 'failed', completedAt: '2026-12-15T08:00:00.000Z' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.totals).toStrictEqual({ applied: 0, failed: 1, rolledBack: 0 });
    expect(summary.days).toHaveLength(7);
    expect(summary.days.at(-1)?.date).toBe('2026-12-15');
  });

  test('groups an empty-string agent with the local operations', () => {
    insertRow({ status: 'succeeded' });
    insertRow({ status: 'failed', agent: '' });
    insertRow({ status: 'succeeded', agent: 'edge-a' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', {
      nowMs: NOW_MS,
      byAgent: true,
    });

    expect(summary.agents).toStrictEqual([
      { agent: null, applied: 1, failed: 1, rolledBack: 0 },
      { agent: 'edge-a', applied: 1, failed: 0, rolledBack: 0 },
    ]);
  });

  test('orders byAgent entries local first, then alphabetically', () => {
    insertRow({ status: 'succeeded', agent: 'zeta' });
    insertRow({ status: 'succeeded', agent: 'alpha' });
    insertRow({ status: 'succeeded', agent: 'mid' });
    insertRow({ status: 'succeeded' });

    const summary = updateOperation.getOperationOutcomeSummary('7d', {
      nowMs: NOW_MS,
      byAgent: true,
    });

    expect(summary.agents?.map((entry) => entry.agent)).toStrictEqual([
      null,
      'alpha',
      'mid',
      'zeta',
    ]);
  });

  test('returns zero-filled days when the store is not initialized', async () => {
    vi.resetModules();
    const fresh = await import('./update-operation.js');

    const summary = fresh.getOperationOutcomeSummary('7d', { nowMs: NOW_MS });

    expect(summary.days).toHaveLength(7);
    expect(summary.totals).toStrictEqual({ applied: 0, failed: 0, rolledBack: 0 });
  });

  test('serves the query from the status and updated_at index', () => {
    const plan = database
      .prepare(
        `EXPLAIN QUERY PLAN SELECT date(COALESCE(completed_at, updated_at)) AS day, status, agent, COUNT(*)
         FROM update_operations
         WHERE status IN ('succeeded', 'failed', 'rolled-back')
           AND updated_at >= ?
           AND COALESCE(completed_at, updated_at) >= ?
         GROUP BY day, status, agent`,
      )
      .all('2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');

    expect(JSON.stringify(plan)).toContain('update_operations_status_updated_at');
  });
});
