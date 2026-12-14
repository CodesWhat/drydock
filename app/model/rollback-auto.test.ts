import { ddEnvVars } from '../configuration/index.js';
import { resolveEffectiveRollback } from './rollback-auto.js';

afterEach(() => {
  delete ddEnvVars.DD_ROLLBACK_AUTO;
  delete ddEnvVars.DD_ROLLBACK_WINDOW;
  delete ddEnvVars.DD_ROLLBACK_INTERVAL;
});

describe('resolveEffectiveRollback auto', () => {
  test.each([
    ['true', 'true', true],
    ['true', 'false', true],
    ['false', 'true', false],
    ['false', 'false', false],
    ['TRUE', undefined, true],
  ])('label %s wins over global default %s', (label, globalDefault, expected) => {
    if (globalDefault !== undefined) {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
    }
    expect(resolveEffectiveRollback({ labels: { 'dd.rollback.auto': label } }).auto).toBe(expected);
  });

  test.each([
    ['true', true],
    ['false', false],
    [undefined, false],
  ])('inherits global default %s when there is no label', (globalDefault, expected) => {
    if (globalDefault !== undefined) {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
    }
    expect(resolveEffectiveRollback({ labels: {} }).auto).toBe(expected);
    expect(resolveEffectiveRollback({}).auto).toBe(expected);
  });
});

describe('resolveEffectiveRollback window and interval', () => {
  test('uses the built-in values with no label and no global default', () => {
    expect(resolveEffectiveRollback({ labels: {} })).toEqual({
      auto: false,
      window: 300000,
      interval: 10000,
    });
  });

  test('inherits the global defaults when there are no labels', () => {
    ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
    ddEnvVars.DD_ROLLBACK_INTERVAL = '5000';
    expect(resolveEffectiveRollback({})).toMatchObject({ window: 120000, interval: 5000 });
  });

  test('labels win over the global defaults, one setting at a time', () => {
    ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
    ddEnvVars.DD_ROLLBACK_INTERVAL = '5000';
    expect(resolveEffectiveRollback({ labels: { 'dd.rollback.window': '90000' } })).toMatchObject({
      window: 90000,
      interval: 5000,
    });
    expect(resolveEffectiveRollback({ labels: { 'dd.rollback.interval': '2000' } })).toMatchObject({
      window: 120000,
      interval: 2000,
    });
  });

  test.each(['abc', '0', '-5', '1.5', '', '99999999999999999999'])(
    'falls back to the global default for the invalid label %j',
    (label) => {
      ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
      ddEnvVars.DD_ROLLBACK_INTERVAL = '5000';
      expect(
        resolveEffectiveRollback({
          labels: { 'dd.rollback.window': label, 'dd.rollback.interval': label },
        }),
      ).toMatchObject({ window: 120000, interval: 5000 });
    },
  );
});
