import axios from 'axios';
import Gitlab from './Gitlab.js';

// Fake credential, assembled at runtime so no literal looks like a real key.
const TEST_TOKEN = ['fixture', 'pat', 'value'].join('-');

vi.mock('axios');

let gitlab: Gitlab;

const axiosMock = axios as unknown as ReturnType<typeof vi.fn>;

function gitlabWith(configuration: Record<string, unknown> | undefined) {
  const instance = new Gitlab();
  instance.configuration = configuration as never;
  return instance;
}

function matches(configuredUrl: unknown, imageUrl: unknown): boolean {
  return gitlabWith({ url: configuredUrl, authurl: 'https://gitlab.com', token: TEST_TOKEN }).match(
    {
      registry: { url: imageUrl },
    },
  );
}

beforeEach(() => {
  gitlab = gitlabWith({
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: TEST_TOKEN,
  });
  vi.clearAllMocks();
});

describe('Gitlab mutation guards', () => {
  describe('trusted auth hosts', () => {
    const trustedHosts = (instance: Gitlab) =>
      (instance as unknown as { getTrustedAuthHosts: () => string[] }).getTrustedAuthHosts();

    test('trusts exactly the configured auth url', () => {
      expect(trustedHosts(gitlab)).toStrictEqual(['https://gitlab.com']);
    });

    test('trusts nothing when no auth url is configured', () => {
      expect(trustedHosts(gitlabWith({ url: 'https://registry.gitlab.com' }))).toStrictEqual([]);
      expect(trustedHosts(gitlabWith({ authurl: 42 }))).toStrictEqual([]);
    });

    test('trusts nothing when there is no configuration at all', () => {
      expect(trustedHosts(gitlabWith(undefined))).toStrictEqual([]);
    });

    test('accepts a token endpoint on a different host than the registry only when it is the configured authurl', async () => {
      axiosMock.mockResolvedValue({ data: { token: 'issued' } });

      await expect(
        gitlab.authenticate(
          { name: 'group/project' },
          { headers: {}, url: 'https://registry.gitlab.com/v2/group/project/manifests/latest' },
        ),
      ).resolves.toMatchObject({ headers: { Authorization: 'Bearer issued' } });
    });

    test('refuses to send the PAT to an auth host that is neither the registry nor the authurl', async () => {
      axiosMock.mockResolvedValue({ data: { token: 'must-not-be-used' } });
      const challengeTarget = gitlabWith({
        url: 'https://registry.gitlab.com',
        authurl: 'https://gitlab.com',
        token: TEST_TOKEN,
      });

      await expect(
        (challengeTarget as any).resolveBearerChallengeOptions(
          {
            headers: {},
            url: 'https://registry.gitlab.com/v2/group/project/manifests/latest',
          },
          'Bearer realm="https://attacker.example.test/jwt/auth",service="container_registry"',
          { name: 'group/project' },
        ),
      ).resolves.toBeUndefined();
      expect(axiosMock).not.toHaveBeenCalled();
    });
  });

  describe('bearer challenge options', () => {
    const options = () =>
      (
        gitlab as unknown as { getBearerChallengeAuthOptions: () => Record<string, unknown> }
      ).getBearerChallengeAuthOptions();

    test('encodes the PAT as basic credentials with an empty username', () => {
      expect(Buffer.from(options().credentials as string, 'base64').toString('utf8')).toBe(
        `:${TEST_TOKEN}`,
      );
    });

    test('sends no credentials when there is no token', () => {
      gitlab.configuration = { url: 'https://registry.gitlab.com' } as never;

      expect(options().credentials).toBeUndefined();
    });

    test('names the registry in the token failure message', () => {
      expect(options().tokenFailureMessage).toBe(
        `Unable to authenticate registry ${gitlab.getId()}: GitLab token endpoint response does not contain token`,
      );
    });
  });

  describe('authenticate', () => {
    test('fails with the GitLab message, naming the registry, when no token comes back', async () => {
      axiosMock.mockResolvedValue({ data: {} });

      await expect(gitlab.authenticate({ name: 'group/project' }, { headers: {} })).rejects.toThrow(
        `Unable to authenticate registry ${gitlab.getId()}: GitLab token endpoint response does not contain token`,
      );
    });
  });

  describe('match', () => {
    test('matches the same host with and without a scheme, path, default port or case', () => {
      expect(matches('https://registry.gitlab.com', 'registry.gitlab.com')).toBe(true);
      expect(matches('https://registry.gitlab.com', 'https://registry.gitlab.com/v2')).toBe(true);
      expect(matches('https://registry.gitlab.com', 'REGISTRY.GITLAB.COM')).toBe(true);
      expect(matches('https://registry.gitlab.com', 'registry.gitlab.com:443')).toBe(true);
      expect(matches('https://REGISTRY.gitlab.com', 'registry.gitlab.com')).toBe(true);
    });

    test('recognizes http and https schemes in either case, but only at the start', () => {
      expect(matches('http://registry.example.test:5000', 'registry.example.test:5000')).toBe(true);
      expect(matches('HTTP://registry.example.test:5000', 'registry.example.test:5000')).toBe(true);
      expect(matches('registry.example.test:5000', 'http://registry.example.test:5000')).toBe(true);
      expect(matches('registry.example.test:5000', 'HTTPS://registry.example.test:5000')).toBe(
        true,
      );
    });

    test('a scheme that appears later in the value does not count as the value scheme', () => {
      expect(
        matches(
          'registry.example.test',
          'registry.example.test/path?next=https://other.example.test',
        ),
      ).toBe(true);
      expect(
        matches(
          'registry.example.test',
          'registry.example.test/path?next=http://other.example.test',
        ),
      ).toBe(true);
    });

    test.each([
      ['a lookalike suffix', 'registry.gitlab.com.attacker.test'],
      ['a lookalike prefix', 'attacker-registry.gitlab.com'],
      ['a different subdomain', 'gitlab.com'],
      ['a different port', 'registry.gitlab.com:5050'],
      ['userinfo naming the real host', 'https://registry.gitlab.com@attacker.test/v2'],
      ['the real host in a query string', 'https://attacker.test/?h=registry.gitlab.com'],
      ['the real host in a path', 'https://attacker.test/registry.gitlab.com'],
      ['an empty value', ''],
    ])('does not match %s', (_label, imageUrl) => {
      expect(matches('https://registry.gitlab.com', imageUrl)).toBe(false);
    });

    test('a non-default port is part of the identity', () => {
      expect(matches('https://registry.example.test:5050', 'registry.example.test:5050')).toBe(
        true,
      );
      expect(matches('https://registry.example.test:5050', 'registry.example.test')).toBe(false);
      expect(matches('https://registry.example.test', 'registry.example.test:5050')).toBe(false);
    });

    test('never matches when either URL cannot be parsed, even when both are unparseable', () => {
      expect(matches('http://', 'http://')).toBe(false);
      expect(matches('http://', 'registry.gitlab.com')).toBe(false);
      expect(matches('https://registry.gitlab.com', 'http://')).toBe(false);
    });

    test('never matches an image without a registry url string', () => {
      // "undefined" parses as a host, so a missing url must be rejected before it is compared.
      const configured = 'https://undefined';
      const instance = gitlabWith({
        url: configured,
        authurl: 'https://gitlab.com',
        token: TEST_TOKEN,
      });

      expect(instance.match({})).toBe(false);
      expect(instance.match(undefined)).toBe(false);
      expect(instance.match({ registry: {} })).toBe(false);
      expect(instance.match({ registry: { url: undefined } })).toBe(false);
      expect(instance.match({ registry: { url: null } })).toBe(false);
      expect(instance.match({ registry: { url: 42 } })).toBe(false);
    });

    test('never matches when no registry url is configured', () => {
      const unconfigured = gitlabWith({ authurl: 'https://gitlab.com', token: TEST_TOKEN });

      expect(unconfigured.match({ registry: { url: 'undefined' } })).toBe(false);
      expect(unconfigured.match({ registry: { url: 'https://undefined' } })).toBe(false);
      expect(unconfigured.match({ registry: { url: 'registry.gitlab.com' } })).toBe(false);
      expect(gitlabWith({ url: 42 } as never).match({ registry: { url: 'undefined' } })).toBe(
        false,
      );
    });

    test('never matches when there is no configuration', () => {
      expect(gitlabWith(undefined).match({ registry: { url: 'registry.gitlab.com' } })).toBe(false);
    });
  });
});
