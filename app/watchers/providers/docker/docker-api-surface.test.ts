// Pins the Docker Engine API calls Drydock makes against the sockguard preset
// documented in content/docs/current/guides/socket-proxy/index.mdx. A new
// Dockerode call anywhere in app/ fails the first test until it is added to
// DOCKER_API_OPERATIONS, and every operation's endpoint must then be allowed
// by the documented preset and listed on the docs page. The scan is textual
// (receiver name plus method), so a call through an unusual receiver name can
// slip past it; it exists to make an ordinary new call loud, not to prove the
// surface closed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

type Tier = 'read' | 'update' | 'cleanup' | 'scanner' | 'exec';

interface Endpoint {
  method: string;
  path: string;
}

interface Operation {
  tier: Tier;
  endpoints: Endpoint[];
}

const ep = (method: string, endpointPath: string): Endpoint => ({ method, path: endpointPath });

// Operation keys are `<kind>.<method>` for Dockerode handles (container, image,
// network, exec) and `api.<method>` for calls on the client itself.
const DOCKER_API_OPERATIONS: Record<string, Operation> = {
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

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const REPO_ROOT = path.resolve(APP_ROOT, '..');
const DOCS_PAGE = path.join(REPO_ROOT, 'content/docs/current/guides/socket-proxy/index.mdx');

const EXCLUDED_FILE = /\.(test|typecheck|d)\.ts$|\.test\.helpers\.ts$/;
const EXCLUDED_DIR = new Set(['node_modules', 'dist', 'coverage', 'test', '.stryker-tmp']);

// Receivers that look like Docker handles by name but aren't.
const NON_DOCKER_RECEIVER = /^(gaugeContainer|containerStatsAggregator|imagePreloader)$/;

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIR.has(entry.name)) {
        files.push(...listSourceFiles(path.join(dir, entry.name)));
      }
    } else if (entry.name.endsWith('.ts') && !EXCLUDED_FILE.test(entry.name)) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const CLIENT_METHODS =
  'listContainers|listImages|listNetworks|listVolumes|info|version|df|getEvents|getService|pull|createContainer|createVolume|pruneImages|pruneNetworks|pruneBuilder';
const CLIENT_CALL = new RegExp(
  `\\b(?:dockerApi|helperDockerApi|client|docker|api)[?!]*\\s*\\.(${CLIENT_METHODS})\\(`,
  'g',
);
const HANDLE_VERBS =
  'inspect|stats|logs|attach|putArchive|getArchive|start|stop|restart|kill|rename|wait|remove|exec|connect';
// A verb called on a named handle: `container.stop(`, `oldContainer.rename(`.
const HANDLE_CALL = new RegExp(`\\b([A-Za-z_]\\w*)[?!]*\\s*\\.(${HANDLE_VERBS})\\(`, 'g');
// A verb chained straight off a getter: `api.getImage(id).remove(`.
const CHAINED_CALL = new RegExp(
  `\\.get(Container|Image|Network|Volume|Exec)\\((?:[^()]|\\([^()]*\\))*\\)[?!]*\\s*\\.(${HANDLE_VERBS})\\(`,
  'g',
);

function handleKind(receiver: string): string | undefined {
  if (NON_DOCKER_RECEIVER.test(receiver)) {
    return undefined;
  }
  if (/exec/i.test(receiver)) {
    return 'exec';
  }
  if (/volume/i.test(receiver)) {
    return 'volume';
  }
  if (/network/i.test(receiver)) {
    return 'network';
  }
  if (/image/i.test(receiver)) {
    return 'image';
  }
  if (/container|^targetHandle$|^inspected$/i.test(receiver)) {
    return 'container';
  }
  return undefined;
}

function scanOperations(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const record = (operation: string, file: string) => {
    if (!found.has(operation)) {
      found.set(operation, new Set());
    }
    found.get(operation)?.add(path.relative(APP_ROOT, file));
  };
  for (const file of listSourceFiles(APP_ROOT)) {
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    for (const match of source.matchAll(CLIENT_CALL)) {
      record(`api.${match[1]}`, file);
    }
    for (const match of source.matchAll(HANDLE_CALL)) {
      const kind = handleKind(match[1]);
      if (kind) {
        record(`${kind}.${match[2]}`, file);
      }
    }
    for (const match of source.matchAll(CHAINED_CALL)) {
      record(`${match[1].toLowerCase()}.${match[2]}`, file);
    }
  }
  return found;
}

function loadPresetRules(title = 'sockguard.yaml'): Array<{
  method: string;
  path: string;
  action: string;
}> {
  const page = fs.readFileSync(DOCS_PAGE, 'utf8');
  const fence = new RegExp(`\`\`\`yaml title="${escapeRegExp(title)}"\\n([\\s\\S]*?)\`\`\``).exec(
    page,
  );
  if (!fence) {
    throw new Error(`socket-proxy docs page has no yaml block titled ${title}`);
  }
  const preset = parse(fence[1]) as {
    rules: Array<{ match: { method: string; path: string }; action: string }>;
  };
  return preset.rules.map((rule) => ({
    method: rule.match.method,
    path: rule.match.path,
    action: rule.action,
  }));
}

// sockguard globs: `*` is one path segment, `**` is any number of segments.
function globToRegExp(glob: string): RegExp {
  const pattern = glob
    .split('**')
    .map((part) => part.split('*').map(escapeRegExp).join('[^/]+'))
    .join('.+');
  return new RegExp(`^${pattern}$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

// First matching rule wins, like the proxy. `{id}` and `{name}` stand in for
// a container/image reference, which can contain slashes for image names.
function decide(rules: ReturnType<typeof loadPresetRules>, endpoint: Endpoint): string {
  const concrete = endpoint.path.replace('{name}', 'ghcr.io/owner/repo').replace('{id}', 'abc123');
  const rule = rules.find(
    (candidate) =>
      (candidate.method === '*' || candidate.method === endpoint.method) &&
      globToRegExp(candidate.path).test(concrete),
  );
  return rule?.action ?? 'deny';
}

describe('Docker API surface', () => {
  const found = scanOperations();

  test('every Docker API call in app/ is mapped to an endpoint', () => {
    const unmapped = [...found.keys()].filter((operation) => !(operation in DOCKER_API_OPERATIONS));
    expect(
      unmapped,
      `New Docker API call(s) without a mapped endpoint: ${unmapped
        .map((operation) => `${operation} (${[...(found.get(operation) ?? [])].join(', ')})`)
        .join(
          '; ',
        )}. Add them to DOCKER_API_OPERATIONS, the sockguard preset and the socket-proxy docs page.`,
    ).toEqual([]);
  });

  test('every mapped operation is still called somewhere', () => {
    const stale = Object.keys(DOCKER_API_OPERATIONS).filter((operation) => !found.has(operation));
    expect(stale, `Remove from DOCKER_API_OPERATIONS and the docs: ${stale.join(', ')}`).toEqual(
      [],
    );
  });

  describe('sockguard preset on the docs page', () => {
    const rules = loadPresetRules();
    const endpointsFor = (...tiers: Tier[]) =>
      Object.entries(DOCKER_API_OPERATIONS)
        .filter(([, operation]) => tiers.includes(operation.tier))
        .flatMap(([operationName, operation]) =>
          operation.endpoints.map((endpoint) => ({ operationName, endpoint })),
        );

    test.each(endpointsFor('read', 'update'))(
      'allows $endpoint.method $endpoint.path ($operationName)',
      ({ endpoint }) => {
        expect(decide(rules, endpoint)).toBe('allow');
      },
    );

    test.each(endpointsFor('cleanup', 'exec', 'scanner'))(
      'keeps $endpoint.method $endpoint.path ($operationName) denied in the base preset',
      ({ endpoint }) => {
        expect(decide(rules, endpoint)).toBe('deny');
      },
    );

    describe('cleanup add-on', () => {
      // The add-on rules go above the base preset, ahead of its final deny.
      const withCleanup = [...loadPresetRules('sockguard-cleanup.yaml'), ...rules];

      test.each(endpointsFor('cleanup'))(
        'allows $endpoint.method $endpoint.path ($operationName)',
        ({ endpoint }) => {
          expect(decide(withCleanup, endpoint)).toBe('allow');
        },
      );

      test.each(endpointsFor('exec', 'scanner'))(
        'still denies $endpoint.method $endpoint.path ($operationName)',
        ({ endpoint }) => {
          expect(decide(withCleanup, endpoint)).toBe('deny');
        },
      );
    });

    test('ends with a deny-everything rule', () => {
      expect(rules.at(-1)).toEqual({ method: '*', path: '/**', action: 'deny' });
    });

    test('does not allow raw exfiltration or build endpoints', () => {
      const denied: Endpoint[] = [
        ep('POST', '/build'),
        ep('GET', '/images/get'),
        ep('GET', '/containers/abc123/export'),
        ep('POST', '/containers/abc123/exec'),
        ep('POST', '/swarm/init'),
      ];
      for (const endpoint of denied) {
        expect(decide(rules, endpoint), `${endpoint.method} ${endpoint.path}`).toBe('deny');
      }
    });
  });

  describe('docs page', () => {
    const page = fs.readFileSync(DOCS_PAGE, 'utf8');

    test.each(Object.entries(DOCKER_API_OPERATIONS))('lists the endpoint for %s', (_name, op) => {
      for (const endpoint of op.endpoints) {
        expect(page).toContain(`${endpoint.method} ${endpoint.path}`);
      }
    });

    test('documents the proxy warning option', () => {
      expect(page).toContain('DD_WATCHER_LOCAL_PROXYWARNING=false');
    });

    test('never uses the removed DD_TRIGGER_ prefix', () => {
      expect(page).not.toMatch(/DD_TRIGGER_/);
    });
  });
});
