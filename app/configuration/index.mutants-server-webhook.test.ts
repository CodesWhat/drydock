import * as configuration from './index.js';

// Pins DD_SERVER_* and DD_SERVER_WEBHOOK_* parsing behavior that Stryker flagged as unverified.

let envSnapshot: Record<string, string | undefined>;

beforeEach(() => {
  envSnapshot = { ...configuration.ddEnvVars };
  for (const key of Object.keys(configuration.ddEnvVars)) {
    if (key.startsWith('DD_SERVER_')) {
      delete configuration.ddEnvVars[key];
    }
  }
});

afterEach(() => {
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  Object.assign(configuration.ddEnvVars, envSnapshot);
});

describe('getServerConfiguration nested defaults', () => {
  test('tls keeps enabled=false by default when only key and cert are supplied', () => {
    configuration.ddEnvVars.DD_SERVER_TLS_KEY = '/certs/server.key';
    configuration.ddEnvVars.DD_SERVER_TLS_CERT = '/certs/server.crt';

    expect(configuration.getServerConfiguration().tls).toStrictEqual({
      enabled: false,
      key: '/certs/server.key',
      cert: '/certs/server.crt',
    });
  });

  test('cors keeps enabled=false by default when only methods are supplied', () => {
    configuration.ddEnvVars.DD_SERVER_CORS_METHODS = 'GET,POST';

    expect(configuration.getServerConfiguration().cors).toStrictEqual({
      enabled: false,
      methods: 'GET,POST',
    });
  });

  test('compression keeps enabled=true by default when only the threshold is supplied', () => {
    configuration.ddEnvVars.DD_SERVER_COMPRESSION_THRESHOLD = '2048';

    expect(configuration.getServerConfiguration().compression).toStrictEqual({
      enabled: true,
      threshold: 2048,
    });
  });

  test('unknown DD_SERVER_* keys are stripped rather than rejected', () => {
    configuration.ddEnvVars.DD_SERVER_NOSUCHSETTING = 'x';
    configuration.ddEnvVars.DD_SERVER_PORT = '4000';

    const server = configuration.getServerConfiguration();

    expect(server.port).toBe(4000);
    expect(server).not.toHaveProperty('nosuchsetting');
  });
});

describe('getServerConfiguration section defaults', () => {
  test('a section with only an unknown key still resolves its own field defaults', () => {
    configuration.ddEnvVars.DD_SERVER_UI_NOSUCHSETTING = 'x';
    configuration.ddEnvVars.DD_SERVER_COOKIE_NOSUCHSETTING = 'x';
    configuration.ddEnvVars.DD_SERVER_FEATURE_NOSUCHSETTING = 'x';

    const server = configuration.getServerConfiguration();

    expect(server.ui).toStrictEqual({ enabled: true });
    expect(server.cookie).toStrictEqual({ samesite: 'lax' });
    expect(server.feature).toStrictEqual({
      delete: true,
      containeractions: true,
      imagebuilds: false,
    });
  });

  test('without any feature settings the feature flags default to enabled', () => {
    expect(configuration.getServerConfiguration().feature).toStrictEqual({
      delete: true,
      containeractions: true,
      imagebuilds: false,
    });
  });

  test('disabling one feature flag leaves the other enabled', () => {
    configuration.ddEnvVars.DD_SERVER_FEATURE_DELETE = 'false';
    expect(configuration.getServerConfiguration().feature).toStrictEqual({
      delete: false,
      containeractions: true,
      imagebuilds: false,
    });

    delete configuration.ddEnvVars.DD_SERVER_FEATURE_DELETE;
    configuration.ddEnvVars.DD_SERVER_FEATURE_CONTAINERACTIONS = 'false';
    expect(configuration.getServerConfiguration().feature).toStrictEqual({
      delete: true,
      containeractions: false,
      imagebuilds: false,
    });
  });

  test.each([
    ['8080', 8080],
    ['0', 0],
    ['65535', 65535],
  ])('port %s is accepted', (port, expected) => {
    configuration.ddEnvVars.DD_SERVER_PORT = port;

    expect(configuration.getServerConfiguration().port).toBe(expected);
  });

  test.each(['-1', '65536', '80.5'])('port %s is rejected', (port) => {
    configuration.ddEnvVars.DD_SERVER_PORT = port;

    expect(() => configuration.getServerConfiguration()).toThrow('"port"');
  });
});

describe('getWebhookConfiguration empty values', () => {
  test('accepts an empty static secret', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_STATICSECRET = '';

    expect(configuration.getWebhookConfiguration().staticsecret).toBe('');
  });

  test('accepts an empty per-registry mode list and secret', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = '';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_SECRET = '';

    expect(configuration.getWebhookConfiguration().registries?.ghcr).toStrictEqual({
      modes: '',
      secret: '',
    });
  });

  test.each([
    ['WATCHALL', 'watchall'],
    ['WATCH', 'watch'],
    ['UPDATE', 'update'],
  ])('accepts an empty %s endpoint token', (envName, key) => {
    configuration.ddEnvVars[`DD_SERVER_WEBHOOK_TOKENS_${envName}`] = '';

    expect((configuration.getWebhookConfiguration().tokens as Record<string, string>)[key]).toBe(
      '',
    );
  });
});

describe('getWebhookConfiguration endpoint token defaults', () => {
  test.each([
    ['WATCHALL', { watchall: 'x', watch: '', update: '' }],
    ['WATCH', { watchall: '', watch: 'x', update: '' }],
    ['UPDATE', { watchall: '', watch: '', update: 'x' }],
  ])('setting only %s leaves the other endpoint tokens empty', (envName, expected) => {
    configuration.ddEnvVars[`DD_SERVER_WEBHOOK_TOKENS_${envName}`] = 'x';

    expect(configuration.getWebhookConfiguration().tokens).toStrictEqual(expected);
  });
});

describe('getWebhookConfiguration enabled validation', () => {
  beforeEach(() => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_ENABLED = 'true';
  });

  test('a shared secret alone satisfies the auth requirement', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_SECRET = 'shared-secret';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('a static secret alone satisfies the auth requirement', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_STATICSECRET = 'a-static-secret-of-16+';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('a per-registry secret alone satisfies the auth requirement', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_QUAY_SECRET = 'a-quay-secret-of-16+';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('a single legacy token alone satisfies the auth requirement', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKEN = 'legacy-token';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('all three endpoint tokens alone satisfy the auth requirement', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKENS_WATCHALL = 'a';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKENS_WATCH = 'b';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKENS_UPDATE = 'c';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('a shared secret without endpoint tokens does not trip the endpoint-token check', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_SECRET = 'shared-secret';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
    expect(configuration.getWebhookConfiguration().tokens).toStrictEqual({
      watchall: '',
      watch: '',
      update: '',
    });
  });

  test.each([
    [{ DD_SERVER_WEBHOOK_TOKENS_WATCHALL: 'a' }],
    [{ DD_SERVER_WEBHOOK_TOKENS_WATCH: 'b' }],
    [{ DD_SERVER_WEBHOOK_TOKENS_UPDATE: 'c' }],
    [{ DD_SERVER_WEBHOOK_TOKENS_WATCHALL: 'a', DD_SERVER_WEBHOOK_TOKENS_WATCH: 'b' }],
  ])('rejects incomplete endpoint tokens %j', (partialTokens) => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_SECRET = 'shared-secret';
    Object.assign(configuration.ddEnvVars, partialTokens);

    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'All endpoint-specific webhook tokens (DD_SERVER_WEBHOOK_TOKENS_WATCHALL, DD_SERVER_WEBHOOK_TOKENS_WATCH, DD_SERVER_WEBHOOK_TOKENS_UPDATE) must be configured together',
    );
  });

  test('rejects an enabled webhook with no auth at all', () => {
    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'At least one webhook auth mechanism',
    );
  });

  test('rejects an enabled webhook whose only values are empty strings', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_SECRET = '';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKEN = '';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_STATICSECRET = '';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_TOKENS_WATCHALL = '';

    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'At least one webhook auth mechanism',
    );
  });
});

describe('registry webhook auth modes', () => {
  beforeEach(() => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_SECRET = 'shared-secret';
  });

  test('names the provider env var and the allowed values for an invalid mode', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_QUAY_MODES = 'hmac,bogus';

    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'Invalid registry webhook auth mode "bogus" for quay (DD_SERVER_WEBHOOK_REGISTRIES_QUAY_MODES). Allowed values: hmac, path, query, bearer',
    );
  });

  test('de-duplicates, trims and lower-cases the configured modes', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = ' HMAC , hmac,,Path ';

    expect(configuration.getRegistryWebhookAuthConfiguration().ghcr.modes).toStrictEqual([
      'hmac',
      'path',
    ]);
  });

  test('an enabled webhook rejects hmac plus a static-secret mode without a static secret', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_ENABLED = 'true';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = 'hmac,path';

    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'Registry webhook ghcr allows static-secret auth but no secret is configured (DD_SERVER_WEBHOOK_STATICSECRET or DD_SERVER_WEBHOOK_REGISTRIES_GHCR_SECRET)',
    );
  });

  test('an enabled webhook rejects a static-secret-only mode without a static secret', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_ENABLED = 'true';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_HARBOR_MODES = 'bearer';

    expect(() => configuration.getWebhookConfiguration()).toThrow(
      'Registry webhook harbor allows static-secret auth but no secret is configured (DD_SERVER_WEBHOOK_STATICSECRET or DD_SERVER_WEBHOOK_REGISTRIES_HARBOR_SECRET)',
    );
  });

  test('an enabled webhook accepts hmac-only modes without a static secret', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_ENABLED = 'true';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = 'hmac';

    expect(() => configuration.getWebhookConfiguration()).not.toThrow();
  });

  test('an enabled webhook accepts static-secret modes once a per-registry secret is set', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_ENABLED = 'true';
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = 'hmac,path';
    const fakeStaticSecret = 'x'.repeat(24);
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_SECRET = fakeStaticSecret;

    expect(configuration.getRegistryWebhookAuthConfiguration().ghcr).toStrictEqual({
      modes: ['hmac', 'path'],
      staticSecret: fakeStaticSecret,
    });
  });

  test('a disabled webhook does not require a static secret for static-secret modes', () => {
    configuration.ddEnvVars.DD_SERVER_WEBHOOK_REGISTRIES_GHCR_MODES = 'path';

    expect(configuration.getRegistryWebhookAuthConfiguration().ghcr.modes).toStrictEqual(['path']);
  });
});
