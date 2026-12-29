// The Docker Engine API calls Drydock makes, by operation. This is the single
// source of truth for two things: the surface test
// (app/watchers/providers/docker/docker-api-surface.test.ts) pins it against the
// sockguard preset on the socket-proxy docs page, and PortwingDockerBridge
// enforces it as its route allowlist. A new Dockerode call without an entry here
// fails the surface test, so the bridge never silently blocks a call Drydock
// needs.

export type DockerApiTier = 'read' | 'update' | 'cleanup' | 'scanner' | 'exec';

export interface DockerApiEndpoint {
  method: string;
  path: string;
}

export interface DockerApiOperation {
  tier: DockerApiTier;
  endpoints: DockerApiEndpoint[];
}

const ep = (method: string, endpointPath: string): DockerApiEndpoint => ({
  method,
  path: endpointPath,
});

// Operation keys are `<kind>.<method>` for Dockerode handles (container, image,
// network, exec) and `api.<method>` for calls on the client itself. `{id}` is
// one path segment; `{name}` is an image reference, which can contain slashes.
export const DOCKER_API_OPERATIONS: Record<string, DockerApiOperation> = {
  'api.listContainers': { tier: 'read', endpoints: [ep('GET', '/containers/json')] },
  'api.listImages': { tier: 'read', endpoints: [ep('GET', '/images/json')] },
  'api.info': { tier: 'read', endpoints: [ep('GET', '/info')] },
  'api.version': { tier: 'read', endpoints: [ep('GET', '/version')] },
  'api.getEvents': { tier: 'read', endpoints: [ep('GET', '/events')] },
  'api.getService': { tier: 'read', endpoints: [ep('GET', '/services/{id}')] },
  'api.listNetworks': { tier: 'read', endpoints: [ep('GET', '/networks')] },
  'api.df': { tier: 'cleanup', endpoints: [ep('GET', '/system/df')] },
  'api.pruneNetworks': { tier: 'cleanup', endpoints: [ep('POST', '/networks/prune')] },
  'api.pruneBuilder': { tier: 'cleanup', endpoints: [ep('POST', '/build/prune')] },
  'api.pruneImages': { tier: 'cleanup', endpoints: [ep('POST', '/images/prune')] },
  'api.pull': { tier: 'update', endpoints: [ep('POST', '/images/create')] },
  'api.createContainer': { tier: 'update', endpoints: [ep('POST', '/containers/create')] },
  'api.createVolume': { tier: 'scanner', endpoints: [ep('POST', '/volumes/create')] },
  'api.listVolumes': { tier: 'scanner', endpoints: [ep('GET', '/volumes')] },
  'container.inspect': { tier: 'read', endpoints: [ep('GET', '/containers/{id}/json')] },
  'container.stats': { tier: 'read', endpoints: [ep('GET', '/containers/{id}/stats')] },
  'container.logs': { tier: 'scanner', endpoints: [ep('GET', '/containers/{id}/logs')] },
  'container.attach': { tier: 'scanner', endpoints: [ep('POST', '/containers/{id}/attach')] },
  'container.putArchive': { tier: 'scanner', endpoints: [ep('PUT', '/containers/{id}/archive')] },
  'container.getArchive': { tier: 'scanner', endpoints: [ep('GET', '/containers/{id}/archive')] },
  'container.start': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/start')] },
  'container.stop': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/stop')] },
  'container.restart': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/restart')] },
  'container.kill': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/kill')] },
  'container.rename': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/rename')] },
  'container.wait': { tier: 'update', endpoints: [ep('POST', '/containers/{id}/wait')] },
  'container.remove': { tier: 'update', endpoints: [ep('DELETE', '/containers/{id}')] },
  'container.exec': { tier: 'exec', endpoints: [ep('POST', '/containers/{id}/exec')] },
  'exec.start': { tier: 'exec', endpoints: [ep('POST', '/exec/{id}/start')] },
  'exec.inspect': { tier: 'exec', endpoints: [ep('GET', '/exec/{id}/json')] },
  'image.inspect': { tier: 'read', endpoints: [ep('GET', '/images/{name}/json')] },
  'image.remove': { tier: 'update', endpoints: [ep('DELETE', '/images/{name}')] },
  'volume.remove': { tier: 'cleanup', endpoints: [ep('DELETE', '/volumes/{id}')] },
  'volume.inspect': { tier: 'cleanup', endpoints: [ep('GET', '/volumes/{id}')] },
  'network.connect': { tier: 'update', endpoints: [ep('POST', '/networks/{id}/connect')] },
};

// What image builds call. Part of the surface, but kept out of the bridge
// allowlist above: builds run on hosts Drydock reaches directly, so an agent
// bridge must refuse these.
export const DOCKER_BUILD_OPERATIONS: Record<string, { endpoints: DockerApiEndpoint[] }> = {
  'api.ping': { endpoints: [ep('GET', '/_ping')] },
  'api.build': { endpoints: [ep('POST', '/build')] },
  'api.cancelBuild': { endpoints: [ep('POST', '/build/cancel')] },
  'api.session': { endpoints: [ep('POST', '/session')] },
  'image.tag': { endpoints: [ep('POST', '/images/{name}/tag')] },
  'image.push': { endpoints: [ep('POST', '/images/{name}/push')] },
};

const API_VERSION_PREFIX = /^\/v\d+\.\d+(?=\/)/;
// Anything that is not a plain, printable, unambiguous path character: control,
// format (including bidi) and whitespace characters of any script, backslashes,
// and the percent-encodings of dot, slash and backslash that a lenient upstream
// could decode into traversal.
const UNSAFE_PATH = /[\p{Cc}\p{Cf}\s\\]|%(?:2e|2f|5c|00)/iu;

/**
 * Reduce a request target to the Docker API path it addresses: query string and
 * optional `/vX.Y` version prefix removed. Returns undefined for a target that
 * is not an absolute path or that tries traversal, empty segments, or encoded
 * separators.
 */
export function normalizeDockerApiPath(target: string): string | undefined {
  const queryStart = target.indexOf('?');
  const rawPath = queryStart === -1 ? target : target.slice(0, queryStart);
  if (!rawPath.startsWith('/') || UNSAFE_PATH.test(rawPath)) {
    return undefined;
  }
  const segments = rawPath.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return rawPath === '/' ? '/' : undefined;
  }
  return rawPath.replace(API_VERSION_PREFIX, '');
}

const SEGMENT = '[^/]+';
const IMAGE_REFERENCE = '[^/]+(?:/[^/]+)*';

function compile(template: string): RegExp {
  const pattern = template
    .split(/(\{id\}|\{name\})/)
    .map((part) => {
      if (part === '{id}') {
        return SEGMENT;
      }
      if (part === '{name}') {
        return IMAGE_REFERENCE;
      }
      return part.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${pattern}$`);
}

interface CompiledRoute {
  method: string;
  tier: DockerApiTier;
  pattern: RegExp;
}

const ROUTES: CompiledRoute[] = Object.values(DOCKER_API_OPERATIONS).flatMap((operation) =>
  operation.endpoints.map((endpoint) => ({
    method: endpoint.method,
    tier: operation.tier,
    pattern: compile(endpoint.path),
  })),
);

export type DockerApiMatch = { allowed: true; tier: DockerApiTier } | { allowed: false };

/** Whether Drydock makes this Docker API call. Method is case-insensitive. */
export function matchDockerApiRequest(method: string, target: string): DockerApiMatch {
  const path = normalizeDockerApiPath(target);
  if (path === undefined) {
    return { allowed: false };
  }
  // ASCII letters only: toUpperCase() on the whole string would also fold
  // characters such as U+017F into S.
  const upperMethod = method.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  const route = ROUTES.find(
    (candidate) => candidate.method === upperMethod && candidate.pattern.test(path),
  );
  return route ? { allowed: true, tier: route.tier } : { allowed: false };
}
