import * as event from '../event/index.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

function seedContainer(rawContainer: unknown): void {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error(`test fixture failed container validation: ${JSON.stringify(rawContainer)}`);
  }
  container.insertImportedContainerRow(db, row);
}

function fixture(overrides: Record<string, unknown> = {}) {
  return createContainerFixture({
    details: { ports: [], volumes: [], env: [], startedAt: '2026-01-01T00:00:00.000Z' },
    ...overrides,
  });
}

describe('container health-status change emission', () => {
  test('a container first seen unhealthy emits none to unhealthy with identity and a timestamp', () => {
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');
    const before = Date.now();

    const inserted = container.insertContainer(
      fixture({ id: 'c1', name: 'web', watcher: 'local', health: 'unhealthy' }),
    );

    expect(emitted).toHaveBeenCalledTimes(1);
    const payload = emitted.mock.calls[0][0];
    expect(payload).toMatchObject({
      containerId: 'c1',
      containerName: 'web',
      watcher: 'local',
      previousHealth: 'none',
      health: 'unhealthy',
    });
    expect(payload.agent).toBeUndefined();
    expect(payload.container).toMatchObject({ id: inserted.id });
    expect(new Date(payload.timestamp).getTime()).toBeGreaterThanOrEqual(before);
  });

  test('a container first seen without a healthcheck does not emit', () => {
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');
    container.insertContainer(fixture({ health: undefined }));
    expect(emitted).not.toHaveBeenCalled();
  });

  test('a rollback-named container never emits on insert', () => {
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');
    container.insertContainer(fixture({ name: 'web-old-1773933154786', health: 'unhealthy' }));
    expect(emitted).not.toHaveBeenCalled();
  });

  test('updateContainer emits healthy to unhealthy once and carries the agent', () => {
    const existing = fixture({ agent: 'edge-1', health: 'healthy' });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({ ...existing, health: 'unhealthy' });

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0]).toMatchObject({
      agent: 'edge-1',
      previousHealth: 'healthy',
      health: 'unhealthy',
    });
  });

  test('the same status repeating does not re-emit', () => {
    const existing = fixture({ health: 'unhealthy' });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({ ...existing });
    container.updateContainer({ ...existing, status: 'restarting' });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('a restart that stays unhealthy does not emit a status change', () => {
    const existing = fixture({ health: 'unhealthy' });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({
      ...existing,
      details: { ...existing.details, startedAt: '2026-01-02T00:00:00.000Z' },
    });

    expect(emitted).not.toHaveBeenCalled();
  });

  test.each([
    { previous: 'unhealthy', incoming: 'starting' },
    { previous: 'starting', incoming: 'healthy' },
    { previous: 'unhealthy', incoming: 'healthy' },
    { previous: 'healthy', incoming: undefined, expected: 'none' },
    { previous: undefined, incoming: 'starting', expectedPrevious: 'none' },
  ])(
    'emits $previous to $incoming',
    ({ previous, incoming, expected, expectedPrevious }: Record<string, string | undefined>) => {
      const existing = fixture({ health: previous });
      seedContainer(existing);
      const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

      container.updateContainer({ ...existing, health: incoming });

      expect(emitted).toHaveBeenCalledTimes(1);
      expect(emitted.mock.calls[0][0]).toMatchObject({
        previousHealth: expectedPrevious ?? previous,
        health: expected ?? incoming,
      });
    },
  );

  test('updateContainerFields emits a health-only patch and passes the failing streak through', () => {
    seedContainer(fixture({ id: 'patched', health: 'starting' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    const updated = container.updateContainerFields('patched', {
      health: 'unhealthy',
      healthFailingStreak: 3,
    });

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0]).toMatchObject({
      containerId: 'patched',
      previousHealth: 'starting',
      health: 'unhealthy',
      failingStreak: 3,
    });
    expect(updated).not.toHaveProperty('healthFailingStreak');
    expect(container.getContainer('patched')).not.toHaveProperty('healthFailingStreak');
  });

  test('updateContainer passes the failing streak through and never stores it', () => {
    const existing = fixture({ id: 'full', health: 'healthy' });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    const updated = container.updateContainer({
      ...existing,
      health: 'unhealthy',
      healthFailingStreak: 5,
    });

    expect(emitted.mock.calls[0][0]).toMatchObject({ failingStreak: 5 });
    expect(updated).not.toHaveProperty('healthFailingStreak');
  });

  test('a patch with an unchanged status does not emit even when it carries a streak', () => {
    seedContainer(fixture({ id: 'same', health: 'unhealthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainerFields('same', { health: 'unhealthy', healthFailingStreak: 4 });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('the payload container has runtime env redacted', () => {
    const env = [{ key: 'DB_PASSWORD', value: 'secret-pass' }];
    const existing = fixture({
      health: 'healthy',
      details: { ports: [], volumes: [], env, startedAt: '2026-01-01T00:00:00.000Z' },
    });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({ ...existing, health: 'unhealthy' });

    expect(JSON.stringify(emitted.mock.calls[0][0])).not.toContain('secret-pass');
  });

  test('rollback-named containers never emit on update', () => {
    const existing = fixture({ name: 'web-old-1773933154786', health: 'healthy' });
    seedContainer(existing);
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({ ...existing, health: 'unhealthy' });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('the existing unhealthy notification event still fires alongside the status change', () => {
    const existing = fixture({ health: 'healthy' });
    seedContainer(existing);
    const notified = vi.spyOn(event, 'emitContainerHealthTransition');
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.updateContainer({ ...existing, health: 'unhealthy' });

    expect(notified).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveBeenCalledTimes(1);
  });
});
