import Gar from './Gar.js';

// Fake credentials, assembled at runtime so no literal looks like a real key.
const CLIENT_EMAIL = ['svc', 'account@example.test'].join('-');
const PRIVATE_KEY = ['fixture', 'private', 'key', 'material'].join('-');

vi.mock('axios', () => ({
  default: vi.fn().mockResolvedValue({ data: { token: 'xxxxx' } }),
}));

const TOKEN_FAILURE = (gar: Gar) =>
  `Unable to authenticate registry ${gar.getId()}: GAR token endpoint response does not contain token`;

let gar: Gar;

async function getAxios() {
  const { default: axios } = await import('axios');
  return axios as unknown as ReturnType<typeof vi.fn>;
}

beforeEach(async () => {
  gar = new Gar();
  gar.configuration = { clientemail: CLIENT_EMAIL, privatekey: PRIVATE_KEY };
  const axios = await getAxios();
  axios.mockReset();
  axios.mockResolvedValue({ data: { token: 'xxxxx' } });
});

function challengeOptions(instance: Gar = gar) {
  return (
    instance as unknown as { getBearerChallengeAuthOptions: () => Record<string, any> }
  ).getBearerChallengeAuthOptions();
}

describe('Gar mutation guards', () => {
  describe('configuration schema', () => {
    test('accepts an empty string as anonymous configuration', () => {
      expect(gar.validateConfiguration('' as never)).toStrictEqual({});
    });

    test('rejects a bare non-empty string instead of silently going anonymous', () => {
      expect(() => gar.validateConfiguration('some-bare-value' as never)).toThrow(
        /clientemail.*privatekey|service account/i,
      );
    });

    test('requires both the client email and the private key in object form', () => {
      expect(() => gar.validateConfiguration({ clientemail: CLIENT_EMAIL })).toThrow(
        '"privatekey" is required',
      );
      expect(() => gar.validateConfiguration({ privatekey: PRIVATE_KEY })).toThrow(
        '"clientemail" is required',
      );
    });
  });

  describe('bearer challenge options', () => {
    test('encodes the service account as a _json_key basic credential', () => {
      const credentials = challengeOptions().credentials as string;

      expect(Buffer.from(credentials, 'base64').toString('utf8')).toBe(
        `_json_key:${JSON.stringify({ client_email: CLIENT_EMAIL, private_key: PRIVATE_KEY })}`,
      );
    });

    test('sends no credentials when no client email is configured', () => {
      const anonymous = new Gar();
      anonymous.configuration = { privatekey: PRIVATE_KEY };

      expect(challengeOptions(anonymous).credentials).toBeUndefined();
    });

    test('names the registry in the token failure message', () => {
      expect(challengeOptions().tokenFailureMessage).toBe(TOKEN_FAILURE(gar));
    });

    test('extractor prefers token, falls back to access_token and tolerates a missing body', () => {
      const { tokenExtractor } = challengeOptions();

      expect(tokenExtractor({ data: { token: 'primary', access_token: 'secondary' } })).toBe(
        'primary',
      );
      expect(tokenExtractor({ data: { access_token: 'secondary' } })).toBe('secondary');
      expect(tokenExtractor({ data: { token: '', access_token: 'secondary' } })).toBe('secondary');
      expect(tokenExtractor({ data: {} })).toBeUndefined();
      expect(tokenExtractor({})).toBeUndefined();
    });
  });

  describe('match', () => {
    test.each([
      'us-docker.pkg.dev',
      'us-central1-docker.pkg.dev',
      'europe-west1-docker.pkg.dev',
      'https://asia-docker.pkg.dev/v2',
      'US-CENTRAL1-DOCKER.PKG.DEV',
      'mirror.us-docker.pkg.dev',
      'a.b.us-central1-docker.pkg.dev',
    ])('matches the Artifact Registry host %s', (url) => {
      expect(gar.match({ registry: { url } })).toBe(true);
    });

    test.each([
      ['a host that only starts with an Artifact Registry host', 'us-docker.pkg.dev.attacker.test'],
      ['an Artifact Registry host used as a path', 'attacker.test/us-docker.pkg.dev'],
      ['an Artifact Registry host in a query string', 'https://attacker.test/?h=us-docker.pkg.dev'],
      ['an Artifact Registry host in userinfo', 'https://us-docker.pkg.dev@attacker.test/v2'],
      ['a prefix label with a character outside the host alphabet', 'foo_bar.us-docker.pkg.dev'],
      ['a lookalike that glues text onto the suffix', 'xus-docker.pkg.dev.test'],
      ['the bare pkg.dev domain', 'docker.pkg.dev'],
      ['the Maven flavour of pkg.dev', 'us-maven.pkg.dev'],
      ['the legacy gcr.io registry', 'gcr.io'],
      ['an empty url', ''],
    ])('does not match %s', (_label, url) => {
      expect(gar.match({ registry: { url } })).toBe(false);
    });

    test('does not throw when the image has no registry or no registry url', () => {
      expect(gar.match({})).toBe(false);
      expect(gar.match({ registry: {} })).toBe(false);
      expect(gar.match({ registry: { url: undefined } })).toBe(false);
    });
  });

  describe('authenticate', () => {
    const image = {
      name: 'project/repository/image',
      registry: { url: 'us-central1-docker.pkg.dev' },
    };

    test('requests a pull-scoped token for the image from the registry host', async () => {
      const axios = await getAxios();

      await gar.authenticate(image, { headers: {} });

      const request = axios.mock.calls[0][0] as { url: string; method: string };
      const url = new URL(request.url);
      expect(url.protocol).toBe('https:');
      expect(url.hostname).toBe('us-central1-docker.pkg.dev');
      expect(url.pathname).toBe('/v2/token');
      expect(url.searchParams.get('scope')).toBe('repository:project/repository/image:pull');
      expect(url.searchParams.get('service')).toBe('us-central1-docker.pkg.dev');
      expect([...url.searchParams.keys()].sort()).toStrictEqual(['scope', 'service']);
    });

    test('authenticates the token request with the service account as basic credentials', async () => {
      const axios = await getAxios();

      await gar.authenticate(image, { headers: {} });

      const request = axios.mock.calls[0][0] as { headers: Record<string, string> };
      const [scheme, encoded] = request.headers.Authorization.split(' ');
      expect(scheme).toBe('Basic');
      expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(
        `_json_key:${JSON.stringify({ client_email: CLIENT_EMAIL, private_key: PRIVATE_KEY })}`,
      );
    });

    test('uses the host of a url-form registry, lower-cased, for the token request', async () => {
      const axios = await getAxios();

      await gar.authenticate(
        { name: 'p/r/i', registry: { url: 'https://Europe-West1-Docker.pkg.dev/v2' } },
        { headers: {} },
      );

      const url = new URL((axios.mock.calls[0][0] as { url: string }).url);
      expect(url.hostname).toBe('europe-west1-docker.pkg.dev');
      expect(url.searchParams.get('service')).toBe('europe-west1-docker.pkg.dev');
    });

    test('fails with the GAR message when the token endpoint returns no token', async () => {
      const axios = await getAxios();
      axios.mockResolvedValueOnce({ data: {} });

      await expect(gar.authenticate(image, { headers: {} })).rejects.toThrow(TOKEN_FAILURE(gar));
    });

    test('fails with the GAR message when the token endpoint returns no body', async () => {
      const axios = await getAxios();
      axios.mockResolvedValueOnce({});

      await expect(gar.authenticate(image, { headers: {} })).rejects.toThrow(TOKEN_FAILURE(gar));
    });

    test('rejects without calling the token endpoint when the image has no registry', async () => {
      const axios = await getAxios();

      const failure = await gar.authenticate({ name: 'p/r/i' }, { headers: {} }).catch((e) => e);

      expect(failure).toBeInstanceOf(Error);
      expect(String(failure.message)).not.toMatch(/Cannot read properties/);
      expect(axios).not.toHaveBeenCalled();
    });

    test('leaves the request untouched and sends nothing when no client email is configured', async () => {
      const axios = await getAxios();
      const anonymous = new Gar();
      anonymous.configuration = {};

      const options = await anonymous.authenticate(image, { headers: { Accept: 'x' } });

      expect(options).toStrictEqual({ headers: { Accept: 'x' } });
      expect(axios).not.toHaveBeenCalled();
    });
  });

  describe('getAuthPull', () => {
    test('needs both the client email and the private key', async () => {
      const noKey = new Gar();
      noKey.configuration = { clientemail: CLIENT_EMAIL };
      const noEmail = new Gar();
      noEmail.configuration = { privatekey: PRIVATE_KEY };

      await expect(noKey.getAuthPull()).resolves.toBeUndefined();
      await expect(noEmail.getAuthPull()).resolves.toBeUndefined();
    });
  });

  describe('configuration error message', () => {
    const expected =
      'GAR configuration must be an empty value (anonymous) or an object with "clientemail" and "privatekey" (service account)';

    test('explains the accepted shapes when the configuration matches neither', () => {
      expect(() => gar.validateConfiguration('not-empty' as never)).toThrow(expected);
    });

    test('explains the accepted shapes when the configuration is the wrong type', () => {
      expect(() => gar.validateConfiguration(5 as never)).toThrow(expected);
    });
  });
});
