import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import type { Database } from '../driver.js';
import { parseLokiDatabase } from '../loki-json.js';
import { notificationRulesImporter } from './notification-rules.js';

vi.mock('../../../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

function snapshotOf(documents: Record<string, unknown>[]) {
  return parseLokiDatabase(
    JSON.stringify({ collections: [{ name: 'notifications', data: documents }] }),
    'dd.json',
  );
}

describe('store/db/importers/notification-rules mutation coverage', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
  });

  afterEach(() => {
    db.close();
  });

  function run(documents: Record<string, unknown>[]): number {
    return notificationRulesImporter.importInto({
      db,
      snapshot: snapshotOf(documents),
      sessionDocuments: [],
      recordSkipped: vi.fn(),
    });
  }

  function flags(id: string) {
    return db.prepare('SELECT enabled, bell_enabled FROM notification_rules WHERE id = ?').get(id);
  }

  test('keeps an explicit false over a catalog default of true', () => {
    // update-available defaults to enabled and bell enabled.
    run([{ id: 'update-available', enabled: false, bellEnabled: false }]);
    expect(flags('update-available')).toEqual({ enabled: 0, bell_enabled: 0 });
  });

  test('keeps an explicit true over a catalog default of false', () => {
    // container-stopped defaults to disabled with the bell off.
    run([{ id: 'container-stopped', enabled: true, bellEnabled: true }]);
    expect(flags('container-stopped')).toEqual({ enabled: 1, bell_enabled: 1 });
  });

  test('ignores a non-boolean enabled and bellEnabled in favour of the catalog default', () => {
    run([{ id: 'container-stopped', enabled: 'yes', bellEnabled: 1 }]);
    expect(flags('container-stopped')).toEqual({ enabled: 0, bell_enabled: 0 });
  });

  test('trims whitespace around trigger ids', () => {
    run([{ id: 'update-applied', triggers: [' slack.ops ', 'slack.ops', ' smtp.ops'] }]);
    expect(
      db
        .prepare(
          'SELECT trigger_id FROM notification_rule_trigger WHERE rule_id = ? ORDER BY ordinal',
        )
        .all('update-applied'),
    ).toEqual([{ trigger_id: 'slack.ops' }, { trigger_id: 'smtp.ops' }]);
  });

  test('imports a rule whose templates value is null without writing template rows', () => {
    expect(run([{ id: 'update-applied', templates: null }])).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM notification_rule_template').get()).toEqual({
      n: 0,
    });
  });

  test('skips a null per-trigger template entry and keeps its siblings', () => {
    expect(
      run([
        {
          id: 'update-applied',
          templates: {
            'dead.trigger': null,
            'slack.ops': { simpleTitle: 'kept' },
          },
        },
      ]),
    ).toBe(1);
    expect(
      db.prepare('SELECT trigger_id, field, value FROM notification_rule_template').all(),
    ).toEqual([{ trigger_id: 'slack.ops', field: 'simpleTitle', value: 'kept' }]);
  });
});
