import * as configuration from './index.js';

const KEYS = ['DD_ROLLBACK_AUTO', 'DD_ROLLBACK_WINDOW', 'DD_ROLLBACK_INTERVAL'] as const;

afterEach(() => {
  for (const key of KEYS) {
    delete configuration.ddEnvVars[key];
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('auto-rollback installation defaults', () => {
  test('keeps the existing behavior when no environment default is set', () => {
    expect(configuration.getRollbackDefaults()).toEqual({
      auto: false,
      window: 300000,
      interval: 10000,
    });
  });

  test.each([
    ['true', true],
    ['false', false],
    ['TRUE', true],
    ['FALSE', false],
  ])('reads DD_ROLLBACK_AUTO=%s as %s', (value, expected) => {
    configuration.ddEnvVars.DD_ROLLBACK_AUTO = value;
    expect(configuration.getRollbackDefaults().auto).toBe(expected);
  });

  test('reads DD_ROLLBACK_WINDOW and DD_ROLLBACK_INTERVAL in milliseconds', () => {
    configuration.ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
    configuration.ddEnvVars.DD_ROLLBACK_INTERVAL = ' 5000 ';
    expect(configuration.getRollbackDefaults()).toEqual({
      auto: false,
      window: 120000,
      interval: 5000,
    });
  });

  test.each(['', 'auto', 'yes', '0', '1'])('rejects DD_ROLLBACK_AUTO=%j', (value) => {
    configuration.ddEnvVars.DD_ROLLBACK_AUTO = value;
    expect(() => configuration.getRollbackDefaults()).toThrow(/boolean/);
  });

  test.each(['', '0', '-5', '5.5', '120000ms', 'NaN', '99999999999999999999'])(
    'rejects DD_ROLLBACK_WINDOW=%j',
    (value) => {
      configuration.ddEnvVars.DD_ROLLBACK_WINDOW = value;
      expect(() => configuration.getRollbackDefaults()).toThrow(/DD_ROLLBACK_WINDOW/);
    },
  );

  test.each(['', '0', '-5', '5.5', '10s', 'NaN'])('rejects DD_ROLLBACK_INTERVAL=%j', (value) => {
    configuration.ddEnvVars.DD_ROLLBACK_INTERVAL = value;
    expect(() => configuration.getRollbackDefaults()).toThrow(/DD_ROLLBACK_INTERVAL/);
  });

  test.each([
    ['DD_ROLLBACK_AUTO', 'not-a-boolean', /boolean/],
    ['DD_ROLLBACK_WINDOW', 'soon', /DD_ROLLBACK_WINDOW/],
    ['DD_ROLLBACK_INTERVAL', '0', /DD_ROLLBACK_INTERVAL/],
  ])('fails startup on an invalid %s', async (name, value, message) => {
    vi.stubEnv(name, value);
    vi.resetModules();
    await expect(import('./index.js')).rejects.toThrow(message);
  });
});
