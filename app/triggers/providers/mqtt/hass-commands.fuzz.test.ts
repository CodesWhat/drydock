import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  buildHassReleaseSummary,
  getHassButtonCommandTopic,
  getHassButtonCommandTopicFilters,
  getHassCommandTopicFilters,
  getHassCommandTopicFromStateTopic,
  getStateTopicFromCommandTopic,
  isHassButtonPressPayload,
  isHassInstallPayload,
  parseHassButtonCommandTopic,
} from './hass-commands.js';

const BASE = 'dd/container';

/** MQTT matching for filters that only use the single-level wildcard. */
function matchesFilter(filter: string, topic: string): boolean {
  const want = filter.split('/');
  const got = topic.split('/');
  return want.length === got.length && want.every((level, i) => level === '+' || level === got[i]);
}

const level = fc.oneof(
  fc.constantFrom('local', 'nginx', 'cmd', 'agent', 'check', 'update', 'result', '+', '#', ''),
  fc.string({ unit: 'binary', maxLength: 12 }).map((value) => value.replaceAll('/', '_')),
);

const topic = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 80 }),
  fc
    .tuple(
      fc.constantFrom(BASE, BASE, 'dd', 'other', `${BASE}x`, ''),
      fc.array(level, { maxLength: 7 }),
      fc.constantFrom('', '/cmd', '/cmd/check', '/cmd/update', '/cmd/reboot', '/cmd/', 'cmd'),
    )
    .map(([base, levels, suffix]) => `${[base, ...levels].join('/')}${suffix}`),
);

const stateTopic = fc
  .tuple(
    fc.boolean(),
    fc.array(
      level.filter((value) => value !== ''),
      { minLength: 3, maxLength: 3 },
    ),
  )
  .map(([agent, [first, second, third]]) =>
    agent ? `${BASE}/agent/${first}/${second}/${third}` : `${BASE}/${second}/${third}`,
  );

const whitespace = fc
  .array(fc.constantFrom(' ', '\t', '\r', '\n'), { maxLength: 4 })
  .map((parts) => parts.join(''));

const word = fc.constantFrom(
  'install',
  'PRESS',
  'Install',
  'INSTALL',
  'press',
  'Press',
  'installer',
  'uninstall',
  'install PRESS',
  'ins tall',
  'PRESSED',
  'install\0',
  '"install"',
  '{"install":true}',
  '',
);

const payloadText = fc.oneof(
  fc.tuple(whitespace, word, whitespace).map((parts) => parts.join('')),
  fc.string({ unit: 'binary', maxLength: 40 }),
);

const payload = fc.oneof(
  payloadText,
  payloadText.map((value) => Buffer.from(value)),
  fc.uint8Array({ maxLength: 64 }).map((bytes) => Buffer.from(bytes)),
);

describe('Home Assistant MQTT command fuzz tests', () => {
  it('keeps the documented payloads', () => {
    expect(isHassInstallPayload('install')).toBe(true);
    expect(isHassButtonPressPayload(Buffer.from('PRESS'))).toBe(true);
  });

  fcTest.prop([payload])('only the documented payloads give a command', (value) => {
    const written = value.toString('utf8');
    expect(isHassInstallPayload(value)).toBe(/^\s*install\s*$/.test(written));
    expect(isHassButtonPressPayload(value)).toBe(/^\s*PRESS\s*$/.test(written));
  });

  fcTest.prop([whitespace, whitespace])(
    'surrounding whitespace never hides a documented payload',
    (before, after) => {
      expect(isHassInstallPayload(Buffer.from(`${before}install${after}`))).toBe(true);
      expect(isHassButtonPressPayload(`${before}PRESS${after}`)).toBe(true);
    },
  );

  fcTest.prop([topic, fc.oneof(fc.constant(BASE), fc.string({ unit: 'binary', maxLength: 20 }))])(
    'any topic parses without throwing, and only into a topic under the base',
    (value, base) => {
      const state = getStateTopicFromCommandTopic(value, base);
      if (state !== undefined) {
        expect(getHassCommandTopicFromStateTopic(state)).toBe(value);
        expect(value.startsWith(`${base}/`)).toBe(true);
      }
      const button = parseHassButtonCommandTopic(value, base);
      if (button !== undefined) {
        expect(['check', 'update']).toContain(button.action);
        expect(getHassButtonCommandTopic(button.stateTopic, button.action)).toBe(value);
        expect(button.stateTopic.startsWith(`${base}/`)).toBe(true);
        expect(button.stateTopic.length).toBeGreaterThan(base.length + 1);
      }
    },
  );

  fcTest.prop([stateTopic])(
    'an install topic reads back and matches only the install filters',
    (state) => {
      const command = getHassCommandTopicFromStateTopic(state);
      expect(getStateTopicFromCommandTopic(command, BASE)).toBe(state);
      expect(getHassCommandTopicFilters(BASE).some((f) => matchesFilter(f, command))).toBe(true);
      expect(getHassButtonCommandTopicFilters(BASE).some((f) => matchesFilter(f, command))).toBe(
        false,
      );
    },
  );

  fcTest.prop([stateTopic, fc.constantFrom('check' as const, 'update' as const)])(
    'a button topic reads back and never looks like an install command',
    (state, action) => {
      const command = getHassButtonCommandTopic(state, action);
      expect(parseHassButtonCommandTopic(command, BASE)).toEqual({ stateTopic: state, action });
      expect(getStateTopicFromCommandTopic(command, BASE)).toBeUndefined();
      expect(getHassButtonCommandTopicFilters(BASE).some((f) => matchesFilter(f, command))).toBe(
        true,
      );
      expect(getHassCommandTopicFilters(BASE).some((f) => matchesFilter(f, command))).toBe(false);
    },
  );

  fcTest.prop([
    fc.option(
      fc.record(
        {
          title: fc.oneof(fc.string({ unit: 'binary', maxLength: 300 }), fc.anything()),
          body: fc.oneof(
            fc.string({ unit: 'grapheme', minLength: 200, maxLength: 320 }),
            fc.anything(),
          ),
        },
        { requiredKeys: [] },
      ),
      { nil: undefined },
    ),
  ])('a release summary never exceeds 255 code points', (notes) => {
    const summary = buildHassReleaseSummary(notes);
    if (summary !== undefined) {
      expect(summary).not.toBe('');
      expect(Array.from(summary).length).toBeLessThanOrEqual(255);
    }
  });
});
