import yaml from 'yaml';
import { configFileInterpolatedKeys, configFileSources, ddEnvVars } from '../index.js';
import { triggerFieldDescriptor as describeField } from './editor-trigger-field.js';
import { resetConfigFileLayer } from './layer.js';

const { state } = vi.hoisted(() => ({ state: { trigger: {} as Record<string, unknown> } }));
vi.mock('../../registry/index.js', () => ({ getState: () => state }));

type Category = 'action' | 'notification';

describe('trigger field descriptor mutants', () => {
  let sources: typeof configFileSources;
  let previous: typeof ddEnvVars;
  let interpolated: Set<string>;

  beforeEach(() => {
    sources = { ...configFileSources };
    previous = { ...ddEnvVars };
    interpolated = new Set(configFileInterpolatedKeys);
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    configFileInterpolatedKeys.clear();
    state.trigger = {};
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    Object.assign(configFileSources, sources);
    Object.assign(ddEnvVars, previous);
    configFileInterpolatedKeys.clear();
    for (const key of interpolated) configFileInterpolatedKeys.add(key);
    resetConfigFileLayer();
  });

  function build(
    raw: string,
    {
      category = 'action' as Category,
      type = 'docker',
      name = 'mirror',
      field = 'order',
      configuration = {} as Record<string, unknown>,
      agent = undefined as string | undefined,
    } = {},
  ) {
    const document = {
      path: '/unused/drydock.yml',
      raw,
      doc: yaml.parseDocument(raw),
      revision: 'test-revision',
    };
    const prefix = [category, type, name];
    return {
      document,
      category,
      trigger: { type, name, configuration, ...(agent ? { agent } : {}) },
      field,
      node: document.doc.getIn(prefix, true),
      prefix,
    };
  }

  const FILE_WITHOUT_ORDER = 'action:\n  docker:\n    mirror:\n      mode: x\n';

  describe('inherited action order', () => {
    test('a plain inherited order is reported with its effective value', () => {
      expect(describeField(build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } }))).toEqual({
        present: false,
        source: 'default',
        path: ['action', 'docker', 'mirror', 'order'],
        effectiveValue: 5,
      });
    });

    test.each([
      [
        'a provider-level reference in the file',
        'action:\n  docker:\n    mirror:\n      mode: x\n    order: ${ORD}\n',
      ],
      [
        'a provider-level reference under a provider with no live trigger',
        'action:\n  command:\n    order: ${ORD}\n  docker:\n    mirror:\n      mode: x\n',
      ],
      [
        'a same-named trigger of another provider',
        'action:\n  command:\n    mirror:\n      order: ${ORD}\n  docker:\n    mirror:\n      mode: x\n',
      ],
      [
        'a trigger-named section',
        'action:\n  mirror:\n    order: ${ORD}\n  docker:\n    mirror:\n      mode: x\n',
      ],
      [
        'a provider-level alias',
        'defaults: &d 5\naction:\n  command:\n    order: *d\n  docker:\n    mirror:\n      mode: x\n',
      ],
    ])('hides the effective value behind %s', (_label, raw) => {
      const result = describeField(build(raw, { configuration: { order: 5 } }));
      expect(result.effectiveValue).toBeUndefined();
      expect(result.present).toBe(false);
    });

    test('an uppercase section key still counts', () => {
      const result = describeField(
        build('ACTION:\n  Command:\n    ORDER: ${ORD}\n  docker:\n    mirror:\n      mode: x\n', {
          configuration: { order: 5 },
        }),
      );
      expect(result.effectiveValue).toBeUndefined();
    });

    test('a live trigger type referenced only through an environment file hides the value', () => {
      state.trigger = { 'webhook.hook': { type: 'webhook' } };
      vi.stubEnv('DD_ACTION_WEBHOOK_ORDER__FILE', '/run/secrets/order');
      const result = describeField(build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } }));
      expect(result.effectiveValue).toBeUndefined();
    });

    test('a configured provider referenced only through an environment file hides the value', () => {
      ddEnvVars.DD_ACTION_GOTIFY_OTHER_URL = 'https://gotify.example';
      vi.stubEnv('DD_ACTION_GOTIFY_ORDER__FILE', '/run/secrets/order');
      const result = describeField(build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } }));
      expect(result.effectiveValue).toBeUndefined();
    });

    test('a provider-name environment reference for this trigger name hides the value', () => {
      vi.stubEnv('DD_ACTION_MIRROR_ORDER__FILE', '/run/secrets/order');
      const result = describeField(build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } }));
      expect(result.effectiveValue).toBeUndefined();
    });

    test('an unrelated provider or an unreferenced order keeps the value', () => {
      const raw = 'action:\n  command:\n    order: 7\n  docker:\n    mirror:\n      mode: x\n';
      expect(describeField(build(raw, { configuration: { order: 5 } })).effectiveValue).toBe(5);
    });

    test('an order present in the file is never hidden by another reference', () => {
      const raw =
        'action:\n  command:\n    order: ${ORD}\n  docker:\n    mirror:\n      order: 3\n';
      expect(describeField(build(raw, { configuration: { order: 3 } }))).toEqual({
        present: true,
        source: 'file',
        path: ['action', 'docker', 'mirror', 'order'],
        value: 3,
        effectiveValue: 3,
      });
    });

    test('an environment-owned order is not hidden by a reference', () => {
      vi.stubEnv('DD_ACTION_DOCKER_MIRROR_ORDER', '4');
      const raw = 'action:\n  command:\n    order: ${ORD}\n  docker:\n    mirror:\n      mode: x\n';
      const result = describeField(build(raw, { configuration: { order: 4 } }));
      expect(result.readOnlyReason).toBe('environment-owned');
      expect(result.effectiveValue).toBe(4);
    });

    test('only the order field of an action is subject to inheritance hiding', () => {
      const raw = 'action:\n  command:\n    order: ${ORD}\n  docker:\n    mirror:\n      mode: x\n';
      expect(
        describeField(build(raw, { field: 'threshold', configuration: { threshold: 'major' } }))
          .effectiveValue,
      ).toBe('major');
    });

    test('a notification order is not subject to inheritance hiding', () => {
      const raw = 'notification:\n  discord:\n    order: ${ORD}\n    private:\n      mode: x\n';
      expect(
        describeField(
          build(raw, {
            category: 'notification',
            type: 'discord',
            name: 'private',
            configuration: { order: 5 },
          }),
        ).effectiveValue,
      ).toBe(5);
    });

    test('works without a configuration file', () => {
      const input = build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } });
      expect(
        describeField({ ...input, document: undefined, node: undefined, prefix: undefined }),
      ).toEqual({
        present: false,
        source: 'default',
        readOnlyReason: 'configuration-file-unavailable',
        effectiveValue: 5,
      });
    });

    test('a missing file with a prefix still reads no raw node', () => {
      const input = build(FILE_WITHOUT_ORDER, { configuration: { order: 5 } });
      expect(describeField({ ...input, document: undefined })).toEqual({
        present: false,
        source: 'default',
        readOnlyReason: 'configuration-file-unavailable',
        effectiveValue: 5,
      });
    });
  });

  describe('action concurrency', () => {
    const RAW = 'action:\n  docker:\n    mirror:\n      mode: x\n';

    test('falls back to the global default when nothing is configured', () => {
      expect(describeField(build(RAW, { field: 'concurrency' })).effectiveValue).toBe(1);
      ddEnvVars.DD_UPDATE_CONCURRENCY = '6';
      expect(describeField(build(RAW, { field: 'concurrency' })).effectiveValue).toBe(6);
    });

    test('an own concurrency wins over the default and over a referenced global', () => {
      const raw = `${RAW}update:\n  concurrency: \${C}\n`;
      expect(
        describeField(build(raw, { field: 'concurrency', configuration: { concurrency: 3 } }))
          .effectiveValue,
      ).toBe(3);
    });

    test('a referenced global default hides the inherited value', () => {
      const raw = `${RAW}update:\n  concurrency: \${C}\n`;
      expect(describeField(build(raw, { field: 'concurrency' })).effectiveValue).toBeUndefined();
    });

    test('a literal global default in the file does not hide the inherited value', () => {
      const raw = `${RAW}update:\n  concurrency: 4\n`;
      ddEnvVars.DD_UPDATE_CONCURRENCY = '4';
      expect(describeField(build(raw, { field: 'concurrency' })).effectiveValue).toBe(4);
    });

    test('a global concurrency environment file reference hides the inherited value', () => {
      vi.stubEnv('DD_UPDATE_CONCURRENCY__FILE', '/run/secrets/concurrency');
      expect(describeField(build(RAW, { field: 'concurrency' })).effectiveValue).toBeUndefined();
    });

    test('a notification has no default concurrency to resolve', () => {
      const raw = 'notification:\n  discord:\n    private:\n      mode: x\n';
      const input = build(raw, {
        category: 'notification',
        type: 'discord',
        name: 'private',
        field: 'concurrency',
      });
      expect(describeField(input).effectiveValue).toBeUndefined();
      input.trigger.configuration.concurrency = 2;
      expect(describeField(input).effectiveValue).toBe(2);
    });

    test('other action fields read the configuration directly', () => {
      expect(
        describeField(build(RAW, { field: 'threshold', configuration: { threshold: 'minor' } }))
          .effectiveValue,
      ).toBe('minor');
      expect(describeField(build(RAW, { field: 'threshold' })).effectiveValue).toBeUndefined();
    });
  });

  describe('read-only reasons', () => {
    test('a trigger missing from the file is not editable in place', () => {
      const input = build('notification:\n  discord: {}\n', {
        category: 'notification',
        type: 'discord',
        name: 'private',
        field: 'threshold',
        configuration: { threshold: 'major' },
      });
      expect(describeField(input)).toEqual({
        present: false,
        source: 'default',
        readOnlyReason: 'trigger-not-in-file',
        effectiveValue: 'major',
      });
    });

    test.each([
      ['mode', 'simple'],
      ['securitydigesttitle', 'Alerts'],
      ['securitydigestbody', 'Body'],
    ])('a %s field of a non-MQTT provider has no restriction', (field, value) => {
      const raw = yaml.stringify({ notification: { discord: { private: { [field]: value } } } });
      const input = build(raw, {
        category: 'notification',
        type: 'discord',
        name: 'private',
        field,
        configuration: { [field]: value },
      });
      expect(describeField(input)).toEqual({
        present: true,
        source: 'file',
        path: ['notification', 'discord', 'private', field],
        value,
        effectiveValue: value,
      });
    });

    test('both digest templates are unsupported on MQTT, other fields are not', () => {
      for (const [field, reason] of [
        ['securitydigesttitle', 'provider-unsupported'],
        ['securitydigestbody', 'provider-unsupported'],
        ['securitydigestmode', undefined],
      ] as const) {
        const raw = yaml.stringify({ notification: { mqtt: { private: { [field]: 'v' } } } });
        const input = build(raw, {
          category: 'notification',
          type: 'mqtt',
          name: 'private',
          field,
          configuration: { [field]: 'v' },
        });
        expect(describeField(input).readOnlyReason).toBe(reason);
      }
    });

    test('a partial interpolation references an ordinary field but not a digest template', () => {
      const interpolated = '${scan.alertCount} alerts';
      const ordinary = build(
        yaml.stringify({ notification: { discord: { private: { threshold: interpolated } } } }),
        { category: 'notification', type: 'discord', name: 'private', field: 'threshold' },
      );
      expect(describeField(ordinary)).toEqual({
        present: true,
        source: 'reference',
        readOnlyReason: 'referenced-field',
      });

      const template = build(
        yaml.stringify({
          notification: { discord: { private: { securitydigestbody: interpolated } } },
        }),
        {
          category: 'notification',
          type: 'discord',
          name: 'private',
          field: 'securitydigestbody',
          configuration: { securitydigestbody: interpolated },
        },
      );
      expect(describeField(template)).toEqual({
        present: true,
        source: 'file',
        path: ['notification', 'discord', 'private', 'securitydigestbody'],
        value: interpolated,
        effectiveValue: interpolated,
      });
    });

    test('a whole-value reference hides a digest template too', () => {
      const input = build(
        yaml.stringify({
          notification: { discord: { private: { securitydigesttitle: '${TITLE}' } } },
        }),
        {
          category: 'notification',
          type: 'discord',
          name: 'private',
          field: 'securitydigesttitle',
        },
      );
      expect(describeField(input).readOnlyReason).toBe('referenced-field');
    });
  });

  describe('environment ownership', () => {
    test('a value the configuration loader took from the environment is environment-owned', () => {
      configFileSources.DD_NOTIFICATION_DISCORD_PRIVATE_THRESHOLD = 'env';
      expect(
        describeField(
          build('notification:\n  discord:\n    private:\n      threshold: all\n', {
            category: 'notification',
            type: 'discord',
            name: 'private',
            field: 'threshold',
            configuration: { threshold: 'major' },
          }),
        ),
      ).toEqual({
        present: true,
        source: 'env',
        readOnlyReason: 'environment-owned',
        value: 'all',
        effectiveValue: 'major',
      });
    });

    test('a value the loader took from the file is not environment-owned', () => {
      configFileSources.DD_NOTIFICATION_DISCORD_PRIVATE_THRESHOLD = 'file';
      expect(
        describeField(
          build('notification:\n  discord:\n    private:\n      threshold: all\n', {
            category: 'notification',
            type: 'discord',
            name: 'private',
            field: 'threshold',
            configuration: { threshold: 'major' },
          }),
        ).source,
      ).toBe('file');
    });
  });
});
