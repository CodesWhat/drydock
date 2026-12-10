import { describe, expect, test } from 'vitest';
import {
  doesNotificationTriggerReferenceMatchId,
  isNotificationTriggerType,
  normalizeNotificationTriggerIds,
  resolveNotificationTriggerIds,
} from './trigger-policy.js';

describe('isNotificationTriggerType', () => {
  test('treats a missing type as not a notification', () => {
    expect(isNotificationTriggerType(undefined)).toBe(false);
    expect(isNotificationTriggerType('')).toBe(false);
    expect(isNotificationTriggerType('   ')).toBe(false);
  });

  test('trims surrounding whitespace before classifying', () => {
    expect(isNotificationTriggerType('  docker  ')).toBe(false);
    expect(isNotificationTriggerType('  slack  ')).toBe(true);
  });

  test('classifies regardless of case', () => {
    expect(isNotificationTriggerType('DockerCompose')).toBe(false);
    expect(isNotificationTriggerType('SLACK')).toBe(true);
  });
});

describe('doesNotificationTriggerReferenceMatchId', () => {
  test('never matches when either side is missing or blank', () => {
    expect(doesNotificationTriggerReferenceMatchId(undefined, 'stryker was here!')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('stryker was here!', undefined)).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('', '')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('  ', '  ')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('slack.a', '')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('', 'slack.a')).toBe(false);
  });

  test('trims and lowercases both sides', () => {
    expect(doesNotificationTriggerReferenceMatchId('  Slack.A ', ' SLACK.a  ')).toBe(true);
    expect(doesNotificationTriggerReferenceMatchId(' A ', ' x.Slack.A ')).toBe(true);
    expect(doesNotificationTriggerReferenceMatchId('SLACK.A', 'x.slack.a')).toBe(true);
  });

  test('matches an identical three-part id', () => {
    expect(doesNotificationTriggerReferenceMatchId('x.y.z', 'x.y.z')).toBe(true);
  });

  test('matches the trailing name and the provider.name pair only', () => {
    expect(doesNotificationTriggerReferenceMatchId('z', 'x.y.z')).toBe(true);
    expect(doesNotificationTriggerReferenceMatchId('y.z', 'x.y.z')).toBe(true);
    expect(doesNotificationTriggerReferenceMatchId('x.y', 'x.y.z')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('x', 'x.y.z')).toBe(false);
  });

  test('does not invent a provider for a single-part id', () => {
    expect(doesNotificationTriggerReferenceMatchId('undefined.name', 'name')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('name', 'name')).toBe(true);
  });

  test('an id ending in a dot has no usable trigger name', () => {
    expect(doesNotificationTriggerReferenceMatchId('b.', 'a.b.')).toBe(false);
    expect(doesNotificationTriggerReferenceMatchId('', 'a.b.')).toBe(false);
  });
});

describe('resolveNotificationTriggerIds', () => {
  test('returns nothing for a missing reference', () => {
    expect(resolveNotificationTriggerIds(undefined, new Set(['Stryker was here!']))).toEqual([]);
    expect(resolveNotificationTriggerIds('  ', new Set(['  ']))).toEqual([]);
  });

  test('trims the reference before matching', () => {
    expect(resolveNotificationTriggerIds('  slack.a  ', new Set(['slack.a']))).toEqual(['slack.a']);
  });

  test('a case-insensitive exact match wins over shorthand matches', () => {
    const allowed = new Set(['Slack.A', 'other.slack.a']);
    expect(resolveNotificationTriggerIds('slack.a', allowed)).toEqual(['Slack.A']);
    expect(resolveNotificationTriggerIds('SLACK.A', new Set(['slack.a', 'other.slack.a']))).toEqual(
      ['slack.a'],
    );
  });

  test('exact matches are returned sorted', () => {
    expect(resolveNotificationTriggerIds('slack.a', new Set(['slack.a', 'Slack.A']))).toEqual([
      'Slack.A',
      'slack.a',
    ]);
  });

  test('shorthand matches are sorted and exclude non-matching ids', () => {
    const allowed = new Set(['z.slack.a', 'b.slack.a', 'slack.b', 'smtp.c']);
    expect(resolveNotificationTriggerIds('a', allowed)).toEqual(['b.slack.a', 'z.slack.a']);
  });
});

describe('normalizeNotificationTriggerIds', () => {
  test('ignores non-string entries and trims string ones', () => {
    const allowed = new Set(['slack.a', 'smtp.b']);
    expect(
      normalizeNotificationTriggerIds(
        [42, null, undefined, ' a ', { x: 1 }, 'smtp.b', 'smtp.b'] as unknown as string[],
        allowed,
      ),
    ).toEqual(['slack.a', 'smtp.b']);
  });

  test('returns nothing when the input is not an array', () => {
    expect(normalizeNotificationTriggerIds(undefined, new Set(['a']))).toEqual([]);
  });
});
