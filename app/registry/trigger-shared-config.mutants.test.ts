import { describe, expect, test, vi } from 'vitest';
import {
  applySharedTriggerConfigurationByName,
  applyTriggerGroupDefaults,
} from './trigger-shared-config.js';

describe('applySharedTriggerConfigurationByName mutation guards', () => {
  test('shares all four recognised keys and nothing else across providers', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { main: { threshold: 'minor', once: true, mode: 'simple', order: 3, extra: 'a' } },
      slack: { main: {} },
    });

    expect(result.slack.main).toStrictEqual({
      threshold: 'minor',
      once: true,
      mode: 'simple',
      order: 3,
    });
  });

  test('matches trigger names case-insensitively when sharing', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { Main: { mode: 'batch' } },
      slack: { main: {} },
      smtp: { MAIN: {} },
    });

    expect(result.slack.main).toStrictEqual({ mode: 'batch' });
    expect(result.smtp.MAIN).toStrictEqual({ mode: 'batch' });
  });

  test('only shares keys that every declaring provider agrees on, ignoring providers without the key', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { main: { once: true } },
      slack: { main: { threshold: 'all' } },
      smtp: { main: {} },
    });

    // "once" is declared by one trigger only: undefined from the others must not count as a value
    expect(result.smtp.main).toStrictEqual({ once: true, threshold: 'all' });
  });

  test('does not share a key when providers disagree', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { main: { mode: 'simple' } },
      slack: { main: { mode: 'batch' } },
      smtp: { main: {} },
    });

    expect(result.smtp.main).toStrictEqual({});
    expect(result.docker.main).toStrictEqual({ mode: 'simple' });
  });

  test('keeps explicit trigger values over shared ones', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { main: { threshold: 'all' } },
      slack: { main: { threshold: 'all' } },
      smtp: { main: { threshold: 'major' } },
    });

    expect(result.smtp.main).toStrictEqual({ threshold: 'major' });
  });

  test('passes null, primitive and array provider values through untouched', () => {
    const result = applySharedTriggerConfigurationByName({
      nothing: null,
      text: 'plain',
      list: ['a'],
      docker: { main: { threshold: 'all' } },
    });

    expect(result.nothing).toBeNull();
    expect(result.text).toBe('plain');
    expect(result.list).toStrictEqual(['a']);
  });

  test('tolerates null and array trigger values inside a provider', () => {
    const result = applySharedTriggerConfigurationByName({
      docker: { broken: null, listed: ['x'], main: { threshold: 'all' } },
      slack: { main: {} },
    });

    expect(result.docker.broken).toBeNull();
    expect(result.docker.listed).toStrictEqual(['x']);
    expect(result.slack.main).toStrictEqual({ threshold: 'all' });
  });

  test('provider-level shared keys flow into each trigger of that provider, case-insensitively', () => {
    const result = applySharedTriggerConfigurationByName({
      slack: { THRESHOLD: 'minor', Mode: 'batch', plain: 'x', one: {}, two: { mode: 'simple' } },
    });

    expect(result.slack).toStrictEqual({
      plain: 'x',
      one: { threshold: 'minor', mode: 'batch' },
      two: { threshold: 'minor', mode: 'simple' },
    });
  });

  test('provider-level shared keys that are records are not shared', () => {
    const result = applySharedTriggerConfigurationByName({
      slack: { threshold: { nested: true }, one: {} },
    });

    expect(result.slack.one).toStrictEqual({});
    expect(result.slack.threshold).toStrictEqual({ nested: true });
  });

  test('handles an undefined configuration object', () => {
    expect(applySharedTriggerConfigurationByName(undefined as never)).toStrictEqual({});
  });
});

describe('applyTriggerGroupDefaults mutation guards', () => {
  const known = new Set(['docker', 'slack']);

  test('returns nullish and empty configurations as they came in', () => {
    const empty = {};
    expect(applyTriggerGroupDefaults(null, known)).toBeNull();
    expect(applyTriggerGroupDefaults(undefined, known)).toBeUndefined();
    expect(applyTriggerGroupDefaults(empty, known)).toBe(empty);
  });

  test('returns the same object when no trigger group is detected', () => {
    const configurations = { docker: { main: { mode: 'simple' } } };
    expect(applyTriggerGroupDefaults(configurations, known)).toBe(configurations);
  });

  test('an empty object entry is not a trigger group', () => {
    const configurations = { mygroup: {} };
    const onDetected = vi.fn();
    expect(applyTriggerGroupDefaults(configurations, known, onDetected)).toBe(configurations);
    expect(onDetected).not.toHaveBeenCalled();
  });

  test('an entry with any non-shared key is not a trigger group', () => {
    const configurations = { mygroup: { threshold: 'all', other: 'x' } };
    const onDetected = vi.fn();
    expect(applyTriggerGroupDefaults(configurations, known, onDetected)).toBe(configurations);
    expect(onDetected).not.toHaveBeenCalled();
  });

  test('an entry whose shared key holds a record is not a trigger group', () => {
    const configurations = { mygroup: { threshold: { a: 1 } } };
    expect(applyTriggerGroupDefaults(configurations, known)).toBe(configurations);
  });

  test('shared keys in a group are recognised case-insensitively', () => {
    const onDetected = vi.fn();
    const result = applyTriggerGroupDefaults(
      { MyGroup: { THRESHOLD: 'all', Mode: 'batch' }, docker: { mygroup: {} } },
      known,
      onDetected,
    );
    expect(onDetected).toHaveBeenCalledWith('mygroup', { THRESHOLD: 'all', Mode: 'batch' });
    expect(result).toStrictEqual({ docker: { mygroup: { THRESHOLD: 'all', Mode: 'batch' } } });
  });

  test('a known provider name stays a provider even when its value looks like a group', () => {
    const configurations = { Docker: { mode: 'simple' }, slack: { threshold: 'all' } };
    const onDetected = vi.fn();
    expect(applyTriggerGroupDefaults(configurations, known, onDetected)).toBe(configurations);
    expect(onDetected).not.toHaveBeenCalled();
  });

  test('applies group defaults to matching triggers and leaves explicit values alone', () => {
    const result = applyTriggerGroupDefaults(
      {
        Main: { threshold: 'all', mode: 'batch' },
        docker: { MAIN: { mode: 'simple' }, other: { x: 1 }, scalar: 'text', nil: null },
        text: 'plain',
      },
      known,
    );
    expect(result).toStrictEqual({
      docker: {
        MAIN: { threshold: 'all', mode: 'simple' },
        other: { x: 1 },
        scalar: 'text',
        nil: null,
      },
      text: 'plain',
    });
  });
});
