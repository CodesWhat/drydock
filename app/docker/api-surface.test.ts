import {
  DOCKER_API_OPERATIONS,
  matchDockerApiRequest,
  normalizeDockerApiPath,
} from './api-surface.js';

const concretePath = (template: string) =>
  template.replace('{name}', 'ghcr.io/owner/repo:1.2.3').replace('{id}', 'abc123');

const allEndpoints = Object.entries(DOCKER_API_OPERATIONS).flatMap(([operation, entry]) =>
  entry.endpoints.map((endpoint) => ({ operation, tier: entry.tier, ...endpoint })),
);

describe('normalizeDockerApiPath', () => {
  test.each([
    ['/version', '/version'],
    ['/v1.44/version', '/version'],
    ['/v1.44/containers/json?all=1&filters=%7B%7D', '/containers/json'],
    ['/containers/json?', '/containers/json'],
    ['/images/ghcr.io/owner/repo:1.2.3/json', '/images/ghcr.io/owner/repo:1.2.3/json'],
    ['/images/repo@sha256:abc/json', '/images/repo@sha256:abc/json'],
    ['/v1.44', '/v1.44'],
    ['/vx.y/info', '/vx.y/info'],
  ])('%s -> %s', (target, expected) => {
    expect(normalizeDockerApiPath(target)).toBe(expected);
  });

  test.each([
    'version',
    '',
    '/containers/../swarm',
    '/containers/./json',
    '/v1.44/../info',
    '/containers//json',
    '/containers/a%2Fb/json',
    '/containers/a%2fb/json',
    '/containers/%2e%2e/json',
    '/containers/%2E/json',
    '/containers/a%5Cb/json',
    '/containers/a\\b/json',
    '/containers/a%00b/json',
    '/containers/a\u0001b/json',
    '/containers/a b/json',
  ])('rejects %j', (target) => {
    expect(normalizeDockerApiPath(target)).toBeUndefined();
  });
});

describe('matchDockerApiRequest', () => {
  test('covers every mapped endpoint exactly once per method and path', () => {
    const keys = allEndpoints.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test.each(allEndpoints)('allows $method $path ($operation, $tier)', ({ method, path, tier }) => {
    const target = concretePath(path);
    expect(matchDockerApiRequest(method, target)).toEqual({ allowed: true, tier });
    expect(matchDockerApiRequest(method, `/v1.44${target}?x=1`)).toEqual({ allowed: true, tier });
    expect(matchDockerApiRequest(method.toLowerCase(), target)).toEqual({ allowed: true, tier });
  });

  test.each(allEndpoints)('denies a different method on $path ($operation)', ({ method, path }) => {
    const other = method === 'GET' ? 'PATCH' : 'GET';
    const target = concretePath(path);
    // Another mapped endpoint may legitimately share the path with that method.
    // A literal path can also fall under another endpoint's `{id}` segment, as
    // `/volumes/create` does under `/volumes/{id}`.
    const shared = allEndpoints.some(
      (candidate) =>
        candidate.method === other &&
        new RegExp(
          `^${candidate.path.replace('{id}', '[^/]+').replace('{name}', '[^/]+(?:/[^/]+)*')}$`,
        ).test(target),
    );
    expect(matchDockerApiRequest(other, target).allowed).toBe(shared);
  });

  test.each([
    ['POST', '/swarm/init'],
    ['GET', '/swarm'],
    ['GET', '/plugins'],
    ['POST', '/plugins/pull'],
    ['POST', '/build'],
    ['GET', '/images/get'],
    ['GET', '/containers/abc123/export'],
    ['DELETE', '/volumes'],
    ['POST', '/containers/abc123/update'],
    ['POST', '/containers/abc123/pause'],
    ['POST', '/networks/create'],
    ['DELETE', '/networks/abc123'],
    ['POST', '/session'],
    ['GET', '/_ping'],
    ['GET', '/'],
    ['GET', '/containers/json/extra'],
    ['GET', '/containers/abc123/json/extra'],
    ['GET', '/containers//json'],
    ['GET', '/containers/a/b/json'],
    ['GET', '/images//json'],
    ['PUT', '/containers/abc123/archive/extra'],
    ['GET', '/v1.44/swarm'],
    ['GET', '/v1.44/v1.44/info'],
    ['GET', '/info/extra'],
    ['GET', '/containers/abc123/../../swarm'],
    ['GET', '/containers/a%2Fb/json'],
  ])('denies %s %s', (method, target) => {
    expect(matchDockerApiRequest(method, target)).toEqual({ allowed: false });
  });

  test('image references may contain slashes, tags and digests', () => {
    expect(matchDockerApiRequest('GET', '/images/library/nginx:latest/json').allowed).toBe(true);
    expect(matchDockerApiRequest('GET', '/images/repo@sha256:abc/json').allowed).toBe(true);
    expect(matchDockerApiRequest('DELETE', '/images/ghcr.io/o/r:1').allowed).toBe(true);
  });

  test('container ids are one path segment', () => {
    expect(matchDockerApiRequest('GET', '/containers/a/b/json').allowed).toBe(false);
  });
});
