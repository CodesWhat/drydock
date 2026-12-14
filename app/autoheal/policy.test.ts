import { setWarnLogger } from '../log/warn.js';
import {
  AUTOHEAL_DEFAULT_COOLDOWN_MS,
  AUTOHEAL_DEFAULT_DELAY_MS,
  AUTOHEAL_DEFAULT_MAX_RETRIES,
  BUILT_IN_AUTOHEAL_DEFAULTS,
  parseAutohealBoolean,
  parseAutohealDuration,
  parseAutohealMaxRetries,
  resolveAutohealPolicy,
} from './policy.js';

const warn = vi.fn();
let counter = 0;
// The warning dedup set is process-wide, so every test uses its own name.
const nextName = () => `container-${++counter}`;

beforeEach(() => {
  warn.mockReset();
  setWarnLogger({ warn });
});

describe('parseAutohealDuration', () => {
  test.each([
    ['30', 30_000],
    ['30s', 30_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
    [' 1M ', 60_000],
    ['0', 0],
    ['24h', 86_400_000],
    ['1440m', 86_400_000],
  ])('parses %j as %d ms', (raw, expected) => {
    expect(parseAutohealDuration(raw)).toBe(expected);
  });

  test.each(['', 'abc', '-1', '1.5s', '10x', 's', '25h', '86401', '99999999999999999999h'])(
    'rejects %j',
    (raw) => {
      expect(parseAutohealDuration(raw)).toBeUndefined();
    },
  );
});

describe('parseAutohealMaxRetries', () => {
  test.each([
    ['0', 0],
    ['3', 3],
    [' 100 ', 100],
  ])('parses %j as %d', (raw, expected) => {
    expect(parseAutohealMaxRetries(raw)).toBe(expected);
  });

  test.each(['101', '-1', '1.5', '', 'x'])('rejects %j', (raw) => {
    expect(parseAutohealMaxRetries(raw)).toBeUndefined();
  });
});

describe('parseAutohealBoolean', () => {
  test.each([
    ['true', true],
    ['FALSE', false],
    [' True ', true],
  ])('parses %j as %s', (raw, expected) => {
    expect(parseAutohealBoolean(raw)).toBe(expected);
  });

  test.each(['', 'yes', '1', '0'])('rejects %j', (raw) => {
    expect(parseAutohealBoolean(raw)).toBeUndefined();
  });
});

describe('resolveAutohealPolicy', () => {
  test('built-in defaults: off, 30s delay, 3 retries, 5m cooldown', () => {
    expect(BUILT_IN_AUTOHEAL_DEFAULTS).toStrictEqual({
      enabled: false,
      delayMs: 30_000,
      maxRetries: 3,
      cooldownMs: 300_000,
    });
    expect(AUTOHEAL_DEFAULT_DELAY_MS).toBe(30_000);
    expect(AUTOHEAL_DEFAULT_MAX_RETRIES).toBe(3);
    expect(AUTOHEAL_DEFAULT_COOLDOWN_MS).toBe(300_000);
  });

  test('is off with no labels, and for undefined labels', () => {
    expect(resolveAutohealPolicy({}, BUILT_IN_AUTOHEAL_DEFAULTS)).toStrictEqual(
      BUILT_IN_AUTOHEAL_DEFAULTS,
    );
    expect(resolveAutohealPolicy(undefined, BUILT_IN_AUTOHEAL_DEFAULTS).enabled).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test('parses each label', () => {
    expect(
      resolveAutohealPolicy(
        {
          'dd.autoheal': 'true',
          'dd.autoheal.delay': '10s',
          'dd.autoheal.max-retries': '7',
          'dd.autoheal.cooldown': '2m',
        },
        BUILT_IN_AUTOHEAL_DEFAULTS,
      ),
    ).toStrictEqual({ enabled: true, delayMs: 10_000, maxRetries: 7, cooldownMs: 120_000 });
  });

  test('env defaults apply when no labels are set', () => {
    const defaults = { enabled: true, delayMs: 1000, maxRetries: 9, cooldownMs: 2000 };
    expect(resolveAutohealPolicy({}, defaults)).toStrictEqual(defaults);
  });

  test.each([
    ['dd.autoheal', 'false', { enabled: false, delayMs: 1000, maxRetries: 9, cooldownMs: 2000 }],
    ['dd.autoheal.delay', '5s', { enabled: true, delayMs: 5000, maxRetries: 9, cooldownMs: 2000 }],
    [
      'dd.autoheal.max-retries',
      '1',
      { enabled: true, delayMs: 1000, maxRetries: 1, cooldownMs: 2000 },
    ],
    [
      'dd.autoheal.cooldown',
      '1h',
      { enabled: true, delayMs: 1000, maxRetries: 9, cooldownMs: 3_600_000 },
    ],
  ])('label %s beats the env default, field by field', (label, value, expected) => {
    const defaults = { enabled: true, delayMs: 1000, maxRetries: 9, cooldownMs: 2000 };
    expect(resolveAutohealPolicy({ [label]: value }, defaults)).toStrictEqual(expected);
  });

  test('dd.autoheal=false opts a container out of a global enable', () => {
    const defaults = { ...BUILT_IN_AUTOHEAL_DEFAULTS, enabled: true };
    expect(resolveAutohealPolicy({ 'dd.autoheal': 'false' }, defaults).enabled).toBe(false);
  });

  test('dd.autoheal=true opts in when the global default is off', () => {
    expect(
      resolveAutohealPolicy({ 'dd.autoheal': 'true' }, BUILT_IN_AUTOHEAL_DEFAULTS).enabled,
    ).toBe(true);
  });

  test('an invalid label falls back to the default and warns once, naming container and label', () => {
    const name = nextName();
    const defaults = { enabled: true, delayMs: 1000, maxRetries: 9, cooldownMs: 2000 };
    const labels = { 'dd.autoheal.max-retries': '101' };
    expect(resolveAutohealPolicy(labels, defaults, { containerName: name }).maxRetries).toBe(9);
    expect(resolveAutohealPolicy(labels, defaults, { containerName: name }).maxRetries).toBe(9);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(name);
    expect(warn.mock.calls[0][0]).toContain('dd.autoheal.max-retries');
    expect(warn.mock.calls[0][0]).toContain('101');
  });

  test('a different bad value for the same label warns again', () => {
    const name = nextName();
    resolveAutohealPolicy({ 'dd.autoheal.delay': 'abc' }, BUILT_IN_AUTOHEAL_DEFAULTS, {
      containerName: name,
    });
    resolveAutohealPolicy({ 'dd.autoheal.delay': 'abd' }, BUILT_IN_AUTOHEAL_DEFAULTS, {
      containerName: name,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('invalid values for every label fall back, with an unknown container name', () => {
    const policy = resolveAutohealPolicy(
      {
        'dd.autoheal': 'maybe-unknown-name',
        'dd.autoheal.delay': '25h-unknown-name',
        'dd.autoheal.max-retries': '-1-unknown-name',
        'dd.autoheal.cooldown': 'soon-unknown-name',
      },
      BUILT_IN_AUTOHEAL_DEFAULTS,
    );
    expect(policy).toStrictEqual(BUILT_IN_AUTOHEAL_DEFAULTS);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[0][0]).toContain('(unknown)');
  });
});
