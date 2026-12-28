import {
  DOCKER_API_OPERATIONS,
  DOCKER_BUILD_OPERATIONS,
  matchDockerApiRequest,
  normalizeDockerApiPath,
} from './api-surface.js';

const concretePath = (template: string) =>
  template.replace('{name}', 'ghcr.io/owner/repo:1.2.3').replace('{id}', 'abc123');

const allEndpoints = Object.entries(DOCKER_API_OPERATIONS).flatMap(([operation, entry]) =>
  entry.endpoints.map((endpoint) => ({ operation, tier: entry.tier, ...endpoint })),
);

// Every Docker call Drydock makes, written out by hand rather than read from the source,
// so that dropping, renaming or re-tiering a route fails here.
const EXPECTED_ROUTES = [
  ['api.listContainers', 'GET', '/containers/json', 'read'],
  ['api.listImages', 'GET', '/images/json', 'read'],
  ['api.info', 'GET', '/info', 'read'],
  ['api.version', 'GET', '/version', 'read'],
  ['api.getEvents', 'GET', '/events', 'read'],
  ['api.getService', 'GET', '/services/abc123', 'read'],
  ['api.listNetworks', 'GET', '/networks', 'read'],
  ['api.df', 'GET', '/system/df', 'cleanup'],
  ['api.pruneNetworks', 'POST', '/networks/prune', 'cleanup'],
  ['api.pruneBuilder', 'POST', '/build/prune', 'cleanup'],
  ['api.pruneImages', 'POST', '/images/prune', 'cleanup'],
  ['api.pull', 'POST', '/images/create', 'update'],
  ['api.createContainer', 'POST', '/containers/create', 'update'],
  ['api.createVolume', 'POST', '/volumes/create', 'scanner'],
  ['api.listVolumes', 'GET', '/volumes', 'scanner'],
  ['container.inspect', 'GET', '/containers/abc123/json', 'read'],
  ['container.stats', 'GET', '/containers/abc123/stats', 'read'],
  ['container.logs', 'GET', '/containers/abc123/logs', 'scanner'],
  ['container.attach', 'POST', '/containers/abc123/attach', 'scanner'],
  ['container.putArchive', 'PUT', '/containers/abc123/archive', 'scanner'],
  ['container.getArchive', 'GET', '/containers/abc123/archive', 'scanner'],
  ['container.start', 'POST', '/containers/abc123/start', 'update'],
  ['container.stop', 'POST', '/containers/abc123/stop', 'update'],
  ['container.restart', 'POST', '/containers/abc123/restart', 'update'],
  ['container.kill', 'POST', '/containers/abc123/kill', 'update'],
  ['container.rename', 'POST', '/containers/abc123/rename', 'update'],
  ['container.wait', 'POST', '/containers/abc123/wait', 'update'],
  ['container.remove', 'DELETE', '/containers/abc123', 'update'],
  ['container.exec', 'POST', '/containers/abc123/exec', 'exec'],
  ['exec.start', 'POST', '/exec/abc123/start', 'exec'],
  ['exec.inspect', 'GET', '/exec/abc123/json', 'exec'],
  ['image.inspect', 'GET', '/images/ghcr.io/owner/repo:1.2.3/json', 'read'],
  ['image.remove', 'DELETE', '/images/ghcr.io/owner/repo:1.2.3', 'update'],
  ['volume.remove', 'DELETE', '/volumes/abc123', 'cleanup'],
  ['volume.inspect', 'GET', '/volumes/abc123', 'cleanup'],
  ['network.connect', 'POST', '/networks/abc123/connect', 'update'],
] as const;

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
    ['/v10.41/containers/json', '/containers/json'],
    ['/networks/v1.2/prune', '/networks/v1.2/prune'],
    ['/', '/'],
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
  test.each(Object.values(DOCKER_BUILD_OPERATIONS).flatMap((operation) => operation.endpoints))(
    'keeps the image build call $method $path out of the bridge',
    ({ method, path }) => {
      expect(matchDockerApiRequest(method, concretePath(path))).toEqual({ allowed: false });
    },
  );

  test('covers every mapped endpoint exactly once per method and path', () => {
    const keys = allEndpoints.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('maps exactly the expected operations', () => {
    expect(Object.keys(DOCKER_API_OPERATIONS).sort()).toEqual(
      EXPECTED_ROUTES.map(([operation]) => operation).sort(),
    );
  });

  test.each(EXPECTED_ROUTES)('%s is allowed as %s %s in the %s tier', (_, method, path, tier) => {
    expect(matchDockerApiRequest(method, path)).toEqual({ allowed: true, tier });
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
    ['POST', '/networks/v1.2/prune'],
  ])('denies %s %s', (method, target) => {
    expect(matchDockerApiRequest(method, target)).toEqual({ allowed: false });
  });

  test.each([
    ['a C1 control', '\u0080'],
    ['next line', '\u0085'],
    ['a no-break space', '\u00a0'],
    ['a line separator', '\u2028'],
    ['an ideographic space', '\u3000'],
    ['a byte order mark', '\ufeff'],
    ['a zero-width space', '\u200b'],
    ['a bidi override', '\u202e'],
    ['a soft hyphen', '\u00ad'],
  ])('denies a path holding %s', (_case, character) => {
    expect(normalizeDockerApiPath(`/containers/a${character}b/json`)).toBeUndefined();
    expect(matchDockerApiRequest('GET', `/containers/a${character}b/json`)).toEqual({
      allowed: false,
    });
  });

  test.each(['po\u017ft', 'po\ufb06', 'PO\ufb05'])(
    'denies the method %s, which only reads as POST after case folding',
    (method) => {
      expect(matchDockerApiRequest(method, '/images/create')).toEqual({ allowed: false });
    },
  );

  test('still matches a method written in lower or mixed case', () => {
    expect(matchDockerApiRequest('post', '/images/create').allowed).toBe(true);
    expect(matchDockerApiRequest('PoSt', '/images/create').allowed).toBe(true);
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
