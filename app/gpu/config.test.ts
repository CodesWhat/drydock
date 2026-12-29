import { ddEnvVars } from '../configuration/index.js';
import { GpuConfigurationError, getGpuConfiguration } from './config.js';

const env = (values: Record<string, string>) => getGpuConfiguration(values);

describe('getGpuConfiguration', () => {
  test('is empty with nothing set', () => {
    expect(env({})).toEqual({ intervalSeconds: 15, sources: [] });
  });

  test('reads a source with its defaults', () => {
    expect(env({ DD_GPU_NAS_URL: 'http://nas:9400/metrics' })).toEqual({
      intervalSeconds: 15,
      sources: [
        {
          name: 'nas',
          url: 'http://nas:9400/metrics',
          watcher: 'local',
          alerts: { forSeconds: 300 },
        },
      ],
    });
  });

  test('reads every setting and lowercases the watcher name', () => {
    const configuration = env({
      DD_GPU_INTERVAL: '30',
      DD_GPU_NAS_URL: 'https://nas:9400/metrics',
      DD_GPU_NAS_WATCHER: 'Remote',
      DD_GPU_NAS_AGENT: 'Edge-1',
      DD_GPU_NAS_USER: 'prom',
      DD_GPU_NAS_PASSWORD: 'pw',
      DD_GPU_NAS_CAFILE: '/certs/ca.pem',
      DD_GPU_NAS_ALERT_UTILIZATION: '95',
      DD_GPU_NAS_ALERT_MEMORY: '90',
      DD_GPU_NAS_ALERT_TEMPERATURE: '85',
      DD_GPU_NAS_ALERT_FOR: '60',
      DD_GPU_AMD_URL: 'http://nas:5000/metrics',
      DD_GPU_AMD_BEARER: 'abc',
    });
    expect(configuration.intervalSeconds).toBe(30);
    expect(configuration.sources).toEqual([
      {
        name: 'amd',
        url: 'http://nas:5000/metrics',
        watcher: 'local',
        bearer: 'abc',
        alerts: { forSeconds: 300 },
      },
      {
        name: 'nas',
        url: 'https://nas:9400/metrics',
        watcher: 'remote',
        agent: 'Edge-1',
        user: 'prom',
        password: 'pw',
        cafile: '/certs/ca.pem',
        alerts: { utilization: 95, memory: 90, temperature: 85, forSeconds: 60 },
      },
    ]);
  });

  test('takes 0 as the way to turn a limit off', () => {
    const [source] = env({
      DD_GPU_NAS_URL: 'http://a/',
      DD_GPU_NAS_ALERT_MEMORY: '0',
      DD_GPU_NAS_ALERT_TEMPERATURE: '0',
    }).sources;
    expect(source.alerts).toEqual({ memory: 0, temperature: 0, forSeconds: 300 });
  });

  test('ignores variables that only share the prefix', () => {
    expect(env({ DD_GPUS_NAS_URL: 'x', DD_GPU_NAS_URL: 'http://a/' }).sources).toHaveLength(1);
  });

  test('reads the live environment by default', () => {
    ddEnvVars.DD_GPU_LIVE_URL = 'http://live/metrics';
    try {
      expect(getGpuConfiguration().sources.map((source) => source.name)).toEqual(['live']);
    } finally {
      delete ddEnvVars.DD_GPU_LIVE_URL;
    }
  });

  const URL_VALUE = 'http://a/metrics';
  test.each([
    [{ DD_GPU_NAS_WATCHER: 'x' }, 'DD_GPU_NAS_URL is required'],
    [{ DD_GPU_NAS_URL: 'ftp://s3cret/' }, 'DD_GPU_NAS_URL must be an http or https URL'],
    [{ DD_GPU_NAS_URL: 's3cret' }, 'DD_GPU_NAS_URL must be an http or https URL'],
    [
      { DD_GPU_NAS_URL: 'http://u:s3cret@nas/' },
      'DD_GPU_NAS_URL must not carry a user name or password, use DD_GPU_NAS_USER and DD_GPU_NAS_PASSWORD',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_PASSWORD: 's3cret' },
      'needs both _USER and _PASSWORD',
    ],
    [{ DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_USER: 'u' }, 'needs both _USER and _PASSWORD'],
    [
      {
        DD_GPU_NAS_URL: URL_VALUE,
        DD_GPU_NAS_USER: 'u',
        DD_GPU_NAS_PASSWORD: 's3cret',
        DD_GPU_NAS_BEARER: 's3cret',
      },
      'DD_GPU_NAS takes _BEARER or _USER and _PASSWORD, not both',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_TLS: 's3cret' },
      'DD_GPU_NAS_TLS is not a known setting',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_ALERT_UTILIZATION: '-1' },
      'DD_GPU_NAS_ALERT_UTILIZATION must be at least 0',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_ALERT_MEMORY: '101' },
      'DD_GPU_NAS_ALERT_MEMORY must be at most 100',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_ALERT_TEMPERATURE: 'hot' },
      'DD_GPU_NAS_ALERT_TEMPERATURE must be a number',
    ],
    [
      { DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_ALERT_FOR: '1.5' },
      'DD_GPU_NAS_ALERT_FOR must be a whole number',
    ],
    [{ DD_GPU_NAS_URL: URL_VALUE, DD_GPU_NAS_ALERT: 's3cret' }, 'DD_GPU_NAS_ALERT is not valid'],
    [{ DD_GPU_INTERVAL: '4' }, 'DD_GPU_INTERVAL must be at least 5'],
    [{ DD_GPU_INTERVAL_URL: URL_VALUE }, 'interval is a reserved name'],
    [{ DD_GPU_URL: URL_VALUE }, 'DD_GPU_URL is not valid'],
    [{ 'DD_GPU_A B_URL': URL_VALUE }, 'letters, digits and hyphens'],
  ])('refuses %j without printing a value', (values, message) => {
    let thrown: unknown;
    try {
      env(values as Record<string, string>);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GpuConfigurationError);
    expect((thrown as Error).message).toContain(message);
    expect((thrown as Error).message).not.toContain('s3cret');
  });

  test('names the setting at fault for the config validator', () => {
    expect(() => env({ DD_GPU_NAS_URL: 'nope' })).toThrow(
      expect.objectContaining({ details: [{ path: ['nas', 'url'] }] }),
    );
  });
});
