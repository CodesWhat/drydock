import * as configuration from './index.js';

const ENV_KEYS = [
  'DD_AUTOHEAL_ENABLED',
  'DD_AUTOHEAL_DELAY',
  'DD_AUTOHEAL_MAX_RETRIES',
  'DD_AUTOHEAL_COOLDOWN',
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) {
    delete configuration.ddEnvVars[key];
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('auto-heal env defaults', () => {
  test('are off with 30s delay, 3 retries and 5m cooldown when unset', () => {
    expect(configuration.getAutohealDefaults()).toStrictEqual({
      enabled: false,
      delayMs: 30_000,
      maxRetries: 3,
      cooldownMs: 300_000,
    });
  });

  test('read each DD_AUTOHEAL_* variable', () => {
    configuration.ddEnvVars.DD_AUTOHEAL_ENABLED = 'true';
    configuration.ddEnvVars.DD_AUTOHEAL_DELAY = '10s';
    configuration.ddEnvVars.DD_AUTOHEAL_MAX_RETRIES = '5';
    configuration.ddEnvVars.DD_AUTOHEAL_COOLDOWN = '10m';
    expect(configuration.getAutohealDefaults()).toStrictEqual({
      enabled: true,
      delayMs: 10_000,
      maxRetries: 5,
      cooldownMs: 600_000,
    });
  });

  test.each([
    ['DD_AUTOHEAL_ENABLED', 'yes'],
    ['DD_AUTOHEAL_DELAY', 'soon'],
    ['DD_AUTOHEAL_DELAY', '25h'],
    ['DD_AUTOHEAL_MAX_RETRIES', '101'],
    ['DD_AUTOHEAL_MAX_RETRIES', '-1'],
    ['DD_AUTOHEAL_MAX_RETRIES', '1.5'],
    ['DD_AUTOHEAL_COOLDOWN', '-5m'],
    ['DD_AUTOHEAL_COOLDOWN', '86401'],
  ])('reject %s=%s', (key, value) => {
    configuration.ddEnvVars[key] = value;
    expect(() => configuration.getAutohealDefaults()).toThrow(key);
  });

  test('accept the bounds', () => {
    configuration.ddEnvVars.DD_AUTOHEAL_DELAY = '0';
    configuration.ddEnvVars.DD_AUTOHEAL_COOLDOWN = '24h';
    configuration.ddEnvVars.DD_AUTOHEAL_MAX_RETRIES = '100';
    expect(configuration.getAutohealDefaults()).toMatchObject({
      delayMs: 0,
      cooldownMs: 86_400_000,
      maxRetries: 100,
    });
  });

  test('an invalid env value fails startup config loading', async () => {
    vi.stubEnv('DD_AUTOHEAL_MAX_RETRIES', 'lots');
    vi.resetModules();
    await expect(import('./index.js')).rejects.toThrow(/DD_AUTOHEAL_MAX_RETRIES/);
  });
});
