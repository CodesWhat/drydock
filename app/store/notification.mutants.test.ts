/**
 * Mutation-testing pins for the notification rules store: the exact default rule catalog,
 * the validation schema (trimming, patterns, defaults, stripping) and the dispatch decision
 * for invalid input and unconfigured options.
 */
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as notification from './notification.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

function insertRawRule(
  database: Database,
  rule: { id: string; name: string; description?: string },
): void {
  database
    .prepare(
      `INSERT INTO notification_rules (id, name, description, enabled, bell_enabled, bell_threshold)
       VALUES (?, ?, ?, 1, 0, 'all')`,
    )
    .run(rule.id, rule.name, rule.description ?? '');
}

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
});

afterEach(() => {
  db.close();
});

// id, enabled, bellEnabled, description. Name is asserted too so a swapped entry is caught.
const EXPECTED_DEFAULTS: [string, string, boolean, boolean, string][] = [
  ['update-available', 'Update Available', true, true, 'When a container has a new version'],
  ['update-applied', 'Update Applied', true, true, 'After a container is successfully updated'],
  ['update-failed', 'Update Failed', true, true, 'When an update fails or is rolled back'],
  ['security-alert', 'Security Alert', true, true, 'Critical/High vulnerability detected'],
  ['agent-disconnect', 'Agent Disconnected', false, true, 'When a remote agent loses connection'],
  [
    'agent-reconnect',
    'Agent Reconnected',
    false,
    false,
    'When a remote agent reconnects after losing connection',
  ],
  [
    'container-unhealthy',
    'Container Unhealthy',
    false,
    false,
    "When a container's Docker health check enters the unhealthy state",
  ],
  ['container-stopped', 'Container Stopped', false, false, 'When a watched container stops'],
  [
    'container-exited',
    'Container Exited',
    false,
    false,
    'When a watched container exits with a non-zero exit code',
  ],
  [
    'container-oom-killed',
    'Container OOM Killed',
    false,
    false,
    'When the kernel kills a watched container for running out of memory',
  ],
  [
    'container-restart-loop',
    'Container Restart Loop',
    false,
    false,
    'When a watched container keeps crashing and restarting',
  ],
  [
    'auth-abuse',
    'Repeated Failed Logins',
    false,
    false,
    'When failed logins lock out an account or a source address',
  ],
  [
    'container-resource-threshold',
    'Container Resource Threshold',
    false,
    false,
    'When container CPU or memory usage reaches its limit or recovers',
  ],
  [
    'gpu-threshold',
    'GPU Threshold',
    false,
    false,
    'When a GPU stays over a limit or stops being monitored, and when it recovers',
  ],
  [
    'agent-version-mismatch',
    'Agent Version Mismatch',
    false,
    false,
    'When a remote agent connects on a different version than this controller',
  ],
  [
    'maturity-cleared',
    'Maturity Gate Cleared',
    true,
    true,
    'When an update held back by the maturity policy becomes applicable',
  ],
  [
    'update-pending-approval',
    'Update Pending Approval',
    false,
    false,
    'When a manual-mode update enters the approval queue',
  ],
  [
    'autoheal-gave-up',
    'Auto-heal Gave Up',
    true,
    false,
    'When auto-heal stops restarting a container that is still unhealthy',
  ],
  [
    'container-rolled-back',
    'Container Rolled Back',
    true,
    false,
    'When a failed health check rolls a container back to its previous version',
  ],
];

describe('default rule catalog', () => {
  test('every default rule ships with its exact enabled, bell and description values', () => {
    notification.createCollections(db);

    expect(notification.getNotificationRules()).toEqual(
      EXPECTED_DEFAULTS.map(([id, name, enabled, bellEnabled, description]) => ({
        id,
        name,
        description,
        enabled,
        triggers: [],
        bellEnabled,
        bellThreshold: 'all',
        templates: {},
      })),
    );
  });
});

describe('rule normalization', () => {
  test('rejects a custom rule id with a character outside the allowed set at either end', () => {
    insertRawRule(db, { id: 'bad_id', name: 'Underscore prefix' });
    expect(() => notification.createCollections(db)).toThrow();

    const second = createMigratedMemoryDatabase();
    try {
      insertRawRule(second, { id: 'ab!', name: 'Bang suffix' });
      expect(() => notification.createCollections(second)).toThrow();
    } finally {
      second.close();
    }
  });

  test('trims a custom rule id and name and lowercases the id', () => {
    insertRawRule(db, { id: '  My-Rule  ', name: '  Padded Name  ' });

    notification.createCollections(db);

    expect(notification.getNotificationRule('my-rule')).toMatchObject({
      id: 'my-rule',
      name: 'Padded Name',
    });
  });

  test('keeps only template keys inside the allowed character set', () => {
    notification.createCollections(db);

    const updated = notification.updateNotificationRule('update-available', {
      templates: {
        'good.key:1_A-b': { simpleTitle: 'kept' },
        '!leading': { simpleTitle: 'dropped' },
        'trailing!': { simpleTitle: 'dropped' },
        'has space': { simpleTitle: 'dropped' },
      },
    });

    expect(updated?.templates).toEqual({ 'good.key:1_A-b': { simpleTitle: 'kept' } });
    expect(notification.getNotificationRule('update-available')?.templates).toEqual({
      'good.key:1_A-b': { simpleTitle: 'kept' },
    });
  });

  test('accepts an empty string for every template field', () => {
    notification.createCollections(db);

    notification.updateNotificationRule('update-available', {
      templates: { 'smtp.ops': { simpleTitle: '', simpleBody: '', batchTitle: '' } },
    });

    expect(
      notification.getNotificationTemplate('update-available', 'smtp.ops', 'simpleTitle'),
    ).toBe('');
    expect(notification.getNotificationTemplate('update-available', 'smtp.ops', 'simpleBody')).toBe(
      '',
    );
    expect(notification.getNotificationTemplate('update-available', 'smtp.ops', 'batchTitle')).toBe(
      '',
    );
  });

  test('fills the schema defaults for fields an update clears to undefined', () => {
    notification.createCollections(db);
    notification.updateNotificationRule('agent-reconnect', {
      description: 'custom',
      enabled: false,
      bellEnabled: true,
      bellThreshold: 'major',
    });

    const updated = notification.updateNotificationRule('agent-reconnect', {
      description: undefined,
      enabled: undefined,
      bellEnabled: undefined,
      bellThreshold: undefined,
      templates: undefined,
    });

    expect(updated).toMatchObject({
      description: '',
      enabled: true,
      bellEnabled: false,
      bellThreshold: 'all',
      templates: {},
    });
  });

  test('trims, dedupes and sorts triggers, dropping blanks', () => {
    notification.createCollections(db);

    const updated = notification.updateNotificationRule('update-available', {
      triggers: ['  b.one', 'a.two', 'b.one ', '', '   '],
    });

    expect(updated?.triggers).toEqual(['a.two', 'b.one']);
  });

  test('strips unknown fields from an update instead of rejecting it', () => {
    notification.createCollections(db);

    const updated = notification.updateNotificationRule('update-available', {
      foo: 'bar',
    } as never);

    expect(updated).toBeDefined();
    expect(updated).not.toHaveProperty('foo');
  });

  test('keeps triggers and templates when an update does not name them', () => {
    notification.createCollections(db);
    notification.updateNotificationRule('update-available', {
      triggers: ['c.two', 'a.one'],
      templates: { 'a.one': { simpleBody: 'body' } },
    });

    const updated = notification.updateNotificationRule('update-available', { name: 'Renamed' });

    expect(updated).toMatchObject({
      name: 'Renamed',
      triggers: ['a.one', 'c.two'],
      templates: { 'a.one': { simpleBody: 'body' } },
    });
    expect(notification.getNotificationRule('update-available')?.triggers).toEqual([
      'a.one',
      'c.two',
    ]);
  });
});

describe('getNotificationTemplate', () => {
  test('is undefined for an unknown rule or an unknown trigger', () => {
    notification.createCollections(db);

    expect(
      notification.getNotificationTemplate('no-such-rule', 'x', 'simpleTitle'),
    ).toBeUndefined();
    expect(
      notification.getNotificationTemplate('update-available', 'no.trigger', 'simpleTitle'),
    ).toBeUndefined();
  });
});

describe('dispatch decision', () => {
  test.each([
    ['undefined rule id', undefined, 'slack.ops'],
    ['null rule id', null, 'slack.ops'],
    ['empty rule id', '', 'slack.ops'],
    ['undefined trigger id', 'update-available', undefined],
    ['null trigger id', 'update-available', null],
    ['empty trigger id', 'update-available', ''],
    ['both empty', '', ''],
  ])(
    'reports invalid-input for %s even when fallbacks would allow it',
    (_label, ruleId, triggerId) => {
      notification.createCollections(db);

      expect(
        notification.getTriggerDispatchDecisionForRule(ruleId as never, triggerId as never, {
          allowAllWhenNoTriggers: true,
          defaultWhenRuleMissing: true,
        }),
      ).toEqual({ enabled: false, reason: 'invalid-input' });
      expect(notification.isTriggerEnabledForRule(ruleId as never, triggerId as never)).toBe(false);
    },
  );

  test('denies a missing rule and an empty allow-list when no options are passed', () => {
    notification.createCollections(db);

    expect(notification.getTriggerDispatchDecisionForRule('no-such-rule', 'slack.ops')).toEqual({
      enabled: false,
      reason: 'missing-rule',
    });
    expect(notification.getTriggerDispatchDecisionForRule('update-available', 'slack.ops')).toEqual(
      { enabled: false, reason: 'empty-trigger-list' },
    );
  });

  test('looks the rule up case-insensitively', () => {
    notification.createCollections(db);

    expect(
      notification.getTriggerDispatchDecisionForRule('UPDATE-AVAILABLE', 'Slack.Ops', {
        allowAllWhenNoTriggers: true,
      }),
    ).toEqual({ enabled: true, reason: 'allow-all-when-empty' });
  });
});
