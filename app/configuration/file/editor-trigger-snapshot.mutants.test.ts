import yaml from 'yaml';
import { configFileInterpolatedKeys, configFileSources } from '../index.js';
import type { readEditorDocument } from './editor-snapshot.js';
import { actionTriggerSnapshot, notificationTriggerSnapshot } from './editor-trigger-snapshot.js';
import { resetConfigFileLayer } from './layer.js';

const { mockState } = vi.hoisted(() => ({
  mockState: { trigger: {} as Record<string, unknown>, watcher: {} as Record<string, unknown> },
}));
vi.mock('../../registry/index.js', () => ({ getState: () => mockState }));

type Document = Awaited<ReturnType<typeof readEditorDocument>>;

function documentOf(raw: string): NonNullable<Document> {
  return {
    path: '/virtual/drydock.yml',
    raw,
    doc: yaml.parseDocument(raw, { uniqueKeys: true, merge: false }),
    revision: 'rev-1',
  } as NonNullable<Document>;
}

const NOTIFICATION_FIELDS = [
  'threshold',
  'once',
  'mode',
  'securitymode',
  'digestcron',
  'resolvenotifications',
  'securitydigesttitle',
  'securitydigestbody',
];
const ACTION_FIELDS = ['auto', 'order', 'concurrency'];

describe('trigger snapshot mutation guards', () => {
  beforeEach(() => {
    resetConfigFileLayer();
    configFileInterpolatedKeys.clear();
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    mockState.watcher = {};
    mockState.trigger = {
      'discord.private': {
        type: 'discord',
        name: 'private',
        configuration: { threshold: 'major', once: true },
      },
      'docker.local': {
        type: 'docker',
        name: 'local',
        configuration: { auto: 'all', order: 7, concurrency: 3 },
      },
    };
  });

  describe('field lists and categories', () => {
    test('notification snapshot lists the notification policy fields for notification triggers only', () => {
      const snapshot = notificationTriggerSnapshot(
        documentOf('notification:\n  discord:\n    private:\n      threshold: all\n'),
      );
      expect(snapshot.triggers).toHaveLength(1);
      expect(snapshot.triggers[0]).toMatchObject({
        id: 'discord.private',
        type: 'discord',
        name: 'private',
        category: 'notification',
      });
      expect(Object.keys(snapshot.triggers[0].fields)).toEqual(NOTIFICATION_FIELDS);
    });

    test('action snapshot lists the action policy fields under actions for action triggers only', () => {
      const snapshot = actionTriggerSnapshot(
        documentOf('action:\n  docker:\n    local:\n      auto: all\n      order: 5\n'),
      );
      expect(snapshot).not.toHaveProperty('triggers');
      expect(snapshot.actions).toHaveLength(1);
      expect(snapshot.actions[0]).toMatchObject({
        id: 'docker.local',
        type: 'docker',
        name: 'local',
        category: 'action',
      });
      expect(Object.keys(snapshot.actions[0].fields)).toEqual(ACTION_FIELDS);
    });

    test('action fields resolve their paths, file values and effective values', () => {
      const snapshot = actionTriggerSnapshot(
        documentOf('action:\n  docker:\n    local:\n      auto: all\n      order: 5\n'),
      );
      const { fields } = snapshot.actions[0];
      expect(fields.auto).toEqual({
        path: ['action', 'docker', 'local', 'auto'],
        present: true,
        source: 'file',
        value: 'all',
        effectiveValue: 'all',
      });
      expect(fields.order).toEqual({
        path: ['action', 'docker', 'local', 'order'],
        present: true,
        source: 'file',
        value: 5,
        effectiveValue: 7,
      });
      expect(fields.concurrency).toEqual({
        path: ['action', 'docker', 'local', 'concurrency'],
        present: false,
        source: 'default',
        effectiveValue: 3,
      });
    });

    test('notification fields resolve their paths and values', () => {
      const snapshot = notificationTriggerSnapshot(
        documentOf('notification:\n  discord:\n    private:\n      threshold: all\n'),
      );
      const { fields } = snapshot.triggers[0];
      expect(fields.threshold).toEqual({
        path: ['notification', 'discord', 'private', 'threshold'],
        present: true,
        source: 'file',
        value: 'all',
        effectiveValue: 'major',
      });
      expect(fields.once).toEqual({
        path: ['notification', 'discord', 'private', 'once'],
        present: false,
        source: 'default',
        effectiveValue: true,
      });
    });

    test('does not list an action trigger in the notification snapshot or the reverse', () => {
      const doc = documentOf('other: 1\n');
      expect(notificationTriggerSnapshot(doc).triggers.map((trigger) => trigger.id)).toEqual([
        'discord.private',
      ]);
      expect(actionTriggerSnapshot(doc).actions.map((action) => action.id)).toEqual([
        'docker.local',
      ]);
    });

    test('uses the file key spelling in the path and matches keys case-insensitively', () => {
      const snapshot = notificationTriggerSnapshot(
        documentOf('Notification:\n  DISCORD:\n    Private:\n      threshold: all\n'),
      );
      expect(snapshot.triggers[0].fields.threshold.path).toEqual([
        'Notification',
        'DISCORD',
        'Private',
        'threshold',
      ]);
      expect(snapshot.triggers[0].fields.threshold.value).toBe('all');
    });
  });

  describe('agent triggers', () => {
    test('reports the agent and marks every field read-only', () => {
      mockState.trigger = {
        'edge1.discord.private': {
          type: 'discord',
          name: 'private',
          agent: 'edge1',
          configuration: {},
        },
      };
      const snapshot = notificationTriggerSnapshot(
        documentOf('notification:\n  discord:\n    private:\n      threshold: all\n'),
      );
      expect(snapshot.triggers[0]).toHaveProperty('agent', 'edge1');
      for (const field of Object.values(snapshot.triggers[0].fields)) {
        expect(field.readOnlyReason).toBe('agent-trigger');
      }
    });

    test('omits the agent key for local triggers', () => {
      const snapshot = notificationTriggerSnapshot(documentOf('other: 1\n'));
      expect(snapshot.triggers[0]).not.toHaveProperty('agent');
    });
  });

  describe('missing document', () => {
    test('reports unavailable with a read-only reason and no revision', () => {
      const snapshot = notificationTriggerSnapshot(undefined);
      expect(snapshot.available).toBe(false);
      expect(snapshot.readOnlyReason).toBe('configuration-file-unavailable');
      expect(snapshot).not.toHaveProperty('revision');
      expect(snapshot.triggers[0].fields.threshold).toEqual({
        present: false,
        source: 'default',
        readOnlyReason: 'configuration-file-unavailable',
        effectiveValue: 'major',
      });
    });

    test('reports available with the revision and no read-only reason for a document', () => {
      const snapshot = notificationTriggerSnapshot(documentOf('other: 1\n'));
      expect(snapshot.available).toBe(true);
      expect(snapshot.revision).toBe('rev-1');
      expect(snapshot).not.toHaveProperty('readOnlyReason');
    });
  });

  describe('partial or ambiguous placement in the file', () => {
    function threshold(raw: string) {
      return notificationTriggerSnapshot(documentOf(raw)).triggers[0].fields.threshold;
    }
    const notInFile = {
      present: false,
      source: 'default',
      readOnlyReason: 'trigger-not-in-file',
      effectiveValue: 'major',
    };

    const ambiguous = {
      present: false,
      source: 'reference',
      readOnlyReason: 'trigger-not-in-file',
    };

    test('a file without the category section leaves the trigger unplaced', () => {
      expect(threshold('other: 1\n')).toEqual(notInFile);
    });

    test('a category section without the provider leaves the trigger unplaced', () => {
      expect(threshold('notification:\n  slack:\n    private:\n      threshold: all\n')).toEqual(
        notInFile,
      );
    });

    test('a provider without the trigger name leaves the trigger unplaced', () => {
      expect(threshold('notification:\n  discord:\n    other:\n      threshold: all\n')).toEqual(
        notInFile,
      );
    });

    test('two category sections differing only by case leave the trigger unplaced', () => {
      expect(
        threshold(
          'notification:\n  discord:\n    private:\n      threshold: all\n' +
            'Notification:\n  discord:\n    private:\n      threshold: none\n',
        ),
      ).toEqual(ambiguous);
    });

    test('two provider keys differing only by case leave the trigger unplaced', () => {
      expect(
        threshold(
          'notification:\n  discord:\n    private:\n      threshold: all\n' +
            '  Discord:\n    private:\n      threshold: none\n',
        ),
      ).toEqual(ambiguous);
    });

    test('two trigger names differing only by case leave the trigger unplaced', () => {
      expect(
        threshold(
          'notification:\n  discord:\n    private:\n      threshold: all\n' +
            '    Private:\n      threshold: none\n',
        ),
      ).toEqual(ambiguous);
    });

    test('a scalar category section leaves the trigger unplaced', () => {
      expect(threshold('notification: text\n')).toEqual(notInFile);
    });
  });
});
