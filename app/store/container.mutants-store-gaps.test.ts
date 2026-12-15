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

function changed(existing: Record<string, unknown>, incoming: Record<string, unknown>) {
  return container.hasContainerChanged(existing as never, incoming as never);
}

describe('health status change payload', () => {
  test('omits failingStreak when the container carries none', () => {
    const emitted = vi.spyOn(event, 'emitContainerHealthStatusChange');

    container.insertContainer(
      createContainerFixture({
        id: 'c1',
        name: 'web',
        watcher: 'local',
        health: 'unhealthy',
        details: { ports: [], volumes: [], env: [], startedAt: '2026-01-01T00:00:00.000Z' },
      }),
    );

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0]).not.toHaveProperty('failingStreak');
  });
});

describe('security state comparison', () => {
  test('a changed number inside the security state is a change', () => {
    const withSummary = (critical: number) => ({
      id: 'a',
      name: 'n',
      security: { scan: { summary: { critical, high: 0 } } },
    });
    expect(changed(withSummary(1), withSummary(1))).toBe(false);
    expect(changed(withSummary(1), withSummary(2))).toBe(true);
  });

  test('a null inside the security state does not throw and differs from a value', () => {
    const withValue = (value: unknown) => ({ id: 'a', name: 'n', security: { scan: value } });
    expect(changed(withValue(null), withValue(null))).toBe(false);
    expect(changed(withValue(null), withValue('x'))).toBe(true);
  });
});
