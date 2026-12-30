import * as configuration from './index.js';

const KEV_KEYS = [
  'DD_SECURITY_KEV_ENABLED',
  'DD_SECURITY_KEV_URL',
  'DD_SECURITY_KEV_REFRESH',
  'DD_SECURITY_KEV_UNKNOWN',
  'DD_SECURITY_FASTLANE',
  'DD_SECURITY_FASTLANE_KEV',
] as const;

const DEFAULT_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

afterEach(() => {
  KEV_KEYS.forEach((key) => delete configuration.ddEnvVars[key]);
});

describe('getSecurityKevConfiguration', () => {
  test('is off by default, with the CISA feed and a 24h refresh', () => {
    expect(configuration.getSecurityKevConfiguration()).toEqual({
      enabled: false,
      url: DEFAULT_URL,
      refreshMs: 24 * 60 * 60 * 1000,
    });
  });

  test('reads the three options', () => {
    configuration.ddEnvVars.DD_SECURITY_KEV_ENABLED = 'true';
    configuration.ddEnvVars.DD_SECURITY_KEV_URL = 'http://mirror.internal:8080/kev.json';
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = '6h';

    expect(configuration.getSecurityKevConfiguration()).toEqual({
      enabled: true,
      url: 'http://mirror.internal:8080/kev.json',
      refreshMs: 6 * 60 * 60 * 1000,
    });
  });

  test.each([
    ['30m', 30 * 60 * 1000],
    ['90s', 90 * 1000],
    ['120', 120 * 1000],
    ['1m', 60 * 1000],
    ['24h', 24 * 60 * 60 * 1000],
  ])('accepts a refresh of %s', (refresh, expectedMs) => {
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = refresh;

    expect(configuration.getSecurityKevConfiguration().refreshMs).toBe(expectedMs);
  });

  test.each(['soon', '10d', '-5m', '30s', '0', '25h'])('rejects a refresh of %s', (refresh) => {
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = refresh;

    expect(() => configuration.getSecurityKevConfiguration()).toThrow('DD_SECURITY_KEV_REFRESH');
  });

  test.each(['ftp://example.com/kev.json', 'not a url', 'file:///etc/passwd'])(
    'rejects the URL %s',
    (url) => {
      configuration.ddEnvVars.DD_SECURITY_KEV_URL = url;

      expect(() => configuration.getSecurityKevConfiguration()).toThrow('DD_SECURITY_KEV_URL');
    },
  );

  test('an empty URL or refresh falls back to the default', () => {
    configuration.ddEnvVars.DD_SECURITY_KEV_URL = '';
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = '';

    expect(configuration.getSecurityKevConfiguration()).toMatchObject({
      url: DEFAULT_URL,
      refreshMs: 24 * 60 * 60 * 1000,
    });
  });

  test('trims whitespace around the URL and the refresh duration', () => {
    configuration.ddEnvVars.DD_SECURITY_KEV_URL = '  http://mirror.internal:8080/kev.json  ';
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = ' 1h ';

    expect(configuration.getSecurityKevConfiguration()).toMatchObject({
      url: 'http://mirror.internal:8080/kev.json',
      refreshMs: 3600000,
    });
  });

  test('a whitespace-only URL or refresh falls back to the default', () => {
    configuration.ddEnvVars.DD_SECURITY_KEV_URL = '   ';
    configuration.ddEnvVars.DD_SECURITY_KEV_REFRESH = '   ';

    expect(configuration.getSecurityKevConfiguration()).toMatchObject({
      url: DEFAULT_URL,
      refreshMs: 24 * 60 * 60 * 1000,
    });
  });

  test('ignores an unknown DD_SECURITY_KEV_* option', () => {
    configuration.ddEnvVars.DD_SECURITY_KEV_UNKNOWN = 'x';

    expect(configuration.getSecurityKevConfiguration().enabled).toBe(false);
  });

  test('DD_SECURITY_FASTLANE_KEV next to DD_SECURITY_FASTLANE does not break the security configuration', () => {
    configuration.ddEnvVars.DD_SECURITY_FASTLANE = 'true';
    configuration.ddEnvVars.DD_SECURITY_FASTLANE_KEV = 'true';

    expect(() => configuration.getSecurityConfiguration()).not.toThrow();
  });
});
