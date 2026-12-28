import Acr from './Acr.js';

const acr = new Acr();
acr.configuration = {
  clientid: 'clientid',
  clientsecret: 'clientsecret',
};

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    acr.validateConfiguration({
      clientid: 'clientid',
      clientsecret: 'clientsecret',
    }),
  ).toStrictEqual({
    clientid: 'clientid',
    clientsecret: 'clientsecret',
  });
});

test('validatedConfiguration should throw error when configuration item is missing', async () => {
  expect(() => {
    acr.validateConfiguration({});
  }).toThrow('"clientid" is required');
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(acr.maskConfiguration()).toEqual({
    clientid: 'clientid',
    clientsecret: '[REDACTED]',
  });
});

test('match should return true when registry url is from acr', async () => {
  expect(
    acr.match({
      registry: {
        url: 'test.azurecr.io',
      },
    }),
  ).toBeTruthy();
});

test('match should return false when registry url is not from acr', async () => {
  expect(
    acr.match({
      registry: {
        url: 'est.notme.io',
      },
    }),
  ).toBeFalsy();
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    acr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'test.azurecr.io/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://test.azurecr.io/test/image/v2',
    },
  });
});

test('authenticate should add basic auth', async () => {
  await expect(acr.authenticate(undefined, { headers: {} })).resolves.toEqual({
    headers: {
      Authorization: 'Basic Y2xpZW50aWQ6Y2xpZW50c2VjcmV0',
    },
  });
});

test('authenticate should create headers object when request options are missing', async () => {
  await expect(acr.authenticate(undefined, undefined)).resolves.toEqual({
    headers: {
      Authorization: 'Basic Y2xpZW50aWQ6Y2xpZW50c2VjcmV0',
    },
  });
});

test('authenticate should not mutate input request options', async () => {
  const requestOptions = {
    headers: {
      Accept: 'application/json',
    },
  };

  const result = await acr.authenticate(undefined, requestOptions);

  expect(result).not.toBe(requestOptions);
  expect(requestOptions).toEqual({
    headers: {
      Accept: 'application/json',
    },
  });
  expect(result).toEqual({
    headers: {
      Accept: 'application/json',
      Authorization: 'Basic Y2xpZW50aWQ6Y2xpZW50c2VjcmV0',
    },
  });
});

test('getAuthPull should return clientid and clientsecret', async () => {
  const result = await acr.getAuthPull();
  expect(result).toEqual({
    username: 'clientid',
    password: 'clientsecret',
  });
});

test('authenticate should return httpsAgent in returned options when insecure=true', async () => {
  const acrInsecure = new Acr();
  acrInsecure.configuration = {
    clientid: 'clientid',
    clientsecret: 'clientsecret',
    insecure: true,
  };

  const result = await acrInsecure.authenticate(undefined, { headers: {} });

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

test('authenticate should NOT attach httpsAgent when no TLS config is set', async () => {
  const result = await acr.authenticate(undefined, { headers: {} });
  expect(result.httpsAgent).toBeUndefined();
});

test('normalizeImage should not double-prepend https when url already has it', async () => {
  expect(
    acr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'https://test.azurecr.io/v2',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://test.azurecr.io/v2',
    },
  });
});

test.each(['evilazurecr.io', 'azurecrXio', 'azurecr.io.attacker.com'])(
  'match should reject the azurecr.io lookalike %s',
  (registryUrl) => {
    expect(acr.match({ registry: { url: registryUrl } })).toBe(false);
  },
);

test.each(['azurecr.io', 'test.azurecr.io'])('match should still accept %s', (registryUrl) => {
  expect(acr.match({ registry: { url: registryUrl } })).toBe(true);
});

describe('login server instance pin', () => {
  const base = { clientid: 'clientid', clientsecret: 'clientsecret' };

  test('validateConfiguration accepts a login server inside azurecr.io and normalizes its case', () => {
    expect(acr.validateConfiguration({ ...base, loginserver: ' MyReg.AzureCR.io ' })).toStrictEqual(
      {
        ...base,
        loginserver: 'myreg.azurecr.io',
      },
    );
    expect(
      acr.validateConfiguration({ ...base, loginserver: 'myreg.westeurope.data.azurecr.io' }),
    ).toStrictEqual({ ...base, loginserver: 'myreg.westeurope.data.azurecr.io' });
  });

  test.each([
    'azurecr.io',
    'evilazurecr.io',
    'myreg.azurecr.io.attacker.com',
    'myreg.example.com',
    'https://myreg.azurecr.io',
    'myreg.azurecr.io/v2',
    'myreg.azurecr.io:443',
    '',
  ])('validateConfiguration rejects the login server %j', (loginserver) => {
    expect(() => acr.validateConfiguration({ ...base, loginserver })).toThrow(/loginserver/);
  });

  test('getInstanceHost returns the configured login server', () => {
    const pinned = new Acr();
    pinned.configuration = { ...base, loginserver: 'myreg.azurecr.io' };
    expect(pinned.getInstanceHost()).toBe('myreg.azurecr.io');
  });

  test('getInstanceHost is undefined when no login server is configured', () => {
    expect(acr.getInstanceHost()).toBeUndefined();
    const unconfigured = new Acr();
    expect(unconfigured.getInstanceHost()).toBeUndefined();
  });

  test('match keeps accepting the whole azurecr.io family when a login server is set', () => {
    const pinned = new Acr();
    pinned.configuration = { ...base, loginserver: 'myreg.azurecr.io' };
    expect(pinned.match({ registry: { url: 'other.azurecr.io' } })).toBe(true);
  });
});
