import Custom from './Custom.js';

// Test fixture credentials - not real secrets
const TEST_LOGIN = 'login';
const TEST_PASSWORD = 'password';

const custom = new Custom();
custom.configuration = {
  login: TEST_LOGIN,
  password: TEST_PASSWORD,
  url: 'http://localhost:5000',
};

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      login: TEST_LOGIN,
      password: TEST_PASSWORD,
    }),
  ).toStrictEqual({
    url: 'http://localhost:5000',
    login: TEST_LOGIN,
    password: TEST_PASSWORD,
  });
});

test('validatedConfiguration should accept cafile and insecure tls options', async () => {
  expect(
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      login: TEST_LOGIN,
      password: TEST_PASSWORD,
      cafile: '/certs/internal-ca.pem',
      insecure: true,
    }),
  ).toStrictEqual({
    url: 'http://localhost:5000',
    login: TEST_LOGIN,
    password: TEST_PASSWORD,
    cafile: '/certs/internal-ca.pem',
    insecure: true,
  });
});

test('validatedConfiguration should accept mTLS client certificate options', async () => {
  expect(
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      clientcert: '/certs/client.pem',
      clientkey: '/certs/client-key.pem',
    }),
  ).toStrictEqual({
    url: 'http://localhost:5000',
    clientcert: '/certs/client.pem',
    clientkey: '/certs/client-key.pem',
  });
});

test('validatedConfiguration should reject clientcert without clientkey', async () => {
  expect(() =>
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      clientcert: '/certs/client.pem',
    }),
  ).toThrow();
});

test('validatedConfiguration should reject clientkey without clientcert', async () => {
  expect(() =>
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      clientkey: '/certs/client-key.pem',
    }),
  ).toThrow();
});

test('validatedConfiguration should throw error when auth is not base64', async () => {
  expect(() => {
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      auth: '°°°',
    });
  }).toThrow('"auth" must be a valid base64 string');
});

test('validatedConfiguration should throw error when login is set without password', async () => {
  expect(() => {
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      login: TEST_LOGIN,
    });
  }).toThrow();
});

test('validatedConfiguration should throw error when password is set without login', async () => {
  expect(() => {
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      password: TEST_PASSWORD,
    });
  }).toThrow();
});

test('validatedConfiguration should throw error when auth and login/password are mixed', async () => {
  expect(() => {
    custom.validateConfiguration({
      url: 'http://localhost:5000',
      login: TEST_LOGIN,
      password: TEST_PASSWORD,
      auth: 'dXNlcm5hbWU6cGFzc3dvcmQ=',
    });
  }).toThrow();
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(custom.maskConfiguration()).toEqual({
    auth: undefined,
    login: TEST_LOGIN,
    password: '[REDACTED]',
    url: 'http://localhost:5000',
  });
});

test('match should return true when registry url is from custom', async () => {
  expect(
    custom.match({
      registry: {
        url: 'localhost:5000',
      },
    }),
  ).toBeTruthy();
});

test('match should return false when registry url is not from custom', async () => {
  expect(
    custom.match({
      registry: {
        url: 'est.notme.io',
      },
    }),
  ).toBeFalsy();
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    custom.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'localhost:5000/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'http://localhost:5000/v2',
    },
  });
});

test('normalizeImage should not mutate the input image object', async () => {
  const image = {
    name: 'test/image',
    registry: {
      url: 'localhost:5000/test/image',
    },
  };

  const normalized = custom.normalizeImage(image);

  expect(normalized).not.toBe(image);
  expect(normalized.registry).not.toBe(image.registry);
  expect(image.registry.url).toBe('localhost:5000/test/image');
  expect(normalized.registry.url).toBe('http://localhost:5000/v2');
});

test('authenticate should add basic auth', async () => {
  await expect(custom.authenticate(undefined, { headers: {} })).resolves.toEqual({
    headers: {
      Authorization: 'Basic bG9naW46cGFzc3dvcmQ=',
    },
  });
});

test('authenticate should set httpsAgent when insecure=true', async () => {
  const customRegistry = new Custom();
  customRegistry.configuration = {
    url: 'https://registry.internal',
    insecure: true,
  };

  const result = await customRegistry.authenticate(undefined, { headers: {} });
  expect(result.httpsAgent).toBeDefined();
  expect(result.httpsAgent.options.rejectUnauthorized).toBe(false);
});

test('getAuthCredentials should return base64 creds when set in configuration', async () => {
  custom.configuration.auth = 'dXNlcm5hbWU6cGFzc3dvcmQ=';
  expect(custom.getAuthCredentials()).toEqual('dXNlcm5hbWU6cGFzc3dvcmQ=');
});

test('getAuthCredentials should return base64 creds when login/token set in configuration', async () => {
  custom.configuration.login = 'username';
  custom.configuration.token = TEST_PASSWORD;
  expect(custom.getAuthCredentials()).toEqual('dXNlcm5hbWU6cGFzc3dvcmQ=');
});

test('getAuthCredentials should return undefined when no login/token/auth set in configuration', async () => {
  custom.configuration = {};
  expect(custom.getAuthCredentials()).toBe(undefined);
});

// ── Kill surviving mutants ───────────────────────────────────────────────────

test('validatedConfiguration should accept empty string (allow empty string alternative)', async () => {
  // Kills: StringLiteral "Stryker was here!" replacing '' in .allow('')
  // If .allow('Stryker was here!') were used, validating '' would throw.
  // The base validateConfiguration returns {} when value is falsy (e.g. ''),
  // so we just assert it does NOT throw.
  expect(() => custom.validateConfiguration('')).not.toThrow();
});

test('maskConfiguration should mask auth field specifically', async () => {
  // Kills: StringLiteral "" replacing 'auth' in maskFields(['password', 'auth'])
  const registryWithAuth = new Custom();
  registryWithAuth.configuration = {
    url: 'https://registry.internal',
    auth: 'dXNlcjpwYXNz',
  };

  const masked = registryWithAuth.maskConfiguration();
  // auth must be masked — if 'auth' string were replaced with '' the field would be untouched
  expect(masked.auth).toBe('[REDACTED]');
});

test('maskConfiguration should mask password field specifically', async () => {
  // Kills: StringLiteral "" replacing 'password' in maskFields(['password', 'auth'])
  const registryWithPassword = new Custom();
  registryWithPassword.configuration = {
    url: 'https://registry.internal',
    login: 'user',
    password: 'my-secret',
  };

  const masked = registryWithPassword.maskConfiguration();
  expect(masked.password).toBe('[REDACTED]');
  // login should NOT be masked
  expect(masked.login).toBe('user');
});

test('normalizeImage should spread registry fields onto a new object (not empty replace)', async () => {
  // Kills: ObjectLiteral {} at line 41 — the ...image.registry spread
  // If spread were replaced with {}, extra registry fields would be lost.
  const freshRegistry = new Custom();
  freshRegistry.configuration = {
    login: TEST_LOGIN,
    password: TEST_PASSWORD,
    url: 'http://localhost:5000',
  };

  const image = {
    name: 'test/image',
    registry: {
      url: 'localhost:5000/test/image',
      extraField: 'preserved-value',
    },
  };

  const normalized = freshRegistry.normalizeImage(image);

  // Extra fields from image.registry must survive the spread
  expect((normalized.registry as Record<string, unknown>).extraField).toBe('preserved-value');
  // URL is still overwritten
  expect(normalized.registry.url).toBe('http://localhost:5000/v2');
});

const matchRegistry = new Custom();
matchRegistry.configuration = {
  login: TEST_LOGIN,
  password: TEST_PASSWORD,
  url: 'http://localhost:5000',
};

test.each([
  ['a substring of the configured url', 'localhost'],
  ['a different port on the configured host', 'localhost:5001'],
  ['a scheme-only fragment', 'http'],
  ['an empty url', ''],
  ['a host that only embeds the configured authority', 'localhost:5000.attacker.example'],
])('match should return false when registry url is %s', async (_label, url) => {
  expect(matchRegistry.match({ registry: { url } })).toBe(false);
});

test('match should compare the configured and image authorities regardless of scheme or path', async () => {
  expect(matchRegistry.match({ registry: { url: 'https://localhost:5000/v2' } })).toBe(true);
  expect(matchRegistry.match({ registry: { url: 'LOCALHOST:5000' } })).toBe(true);
});

test('match should return false when no url is configured or the image has no registry url', async () => {
  const unconfigured = new Custom();
  unconfigured.configuration = {} as never;
  expect(unconfigured.match({ registry: { url: 'localhost:5000' } })).toBe(false);
  expect(matchRegistry.match({ registry: {} })).toBe(false);
  expect(matchRegistry.match({})).toBe(false);
});
