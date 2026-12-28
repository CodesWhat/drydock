/**
 * Integration test for API key resource restrictions.
 *
 * Everything below the HTTP boundary is real: the api-keys SQLite table and its
 * migration, the container store, the authenticator chain, `requireAuthentication`,
 * the restricted-key guard, the real container list and detail handlers, the
 * real container actions router and the real api-keys router. Only what would
 * reach Docker (the trigger a container action calls, and the update queue) is
 * a stand-in.
 *
 * The claim proven here is the slice's Done-when: a key restricted to one agent
 * cannot read or act on a container of another agent, and sessions and
 * unrestricted keys behave exactly as before.
 */
import http from 'node:http';
import express, { type Application, type Response as ExpressResponse, type Request } from 'express';

const { mockRecordAuditEvent, mockRequestContainerUpdates, dockerCalls } = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  mockRequestContainerUpdates: vi.fn(),
  dockerCalls: [] as string[],
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('../event/index.js');
vi.mock('./sse.js', () => ({ closeSseClientsForRevokedApiKeys: vi.fn() }));
vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getServerConfiguration: vi.fn(() => ({ feature: { containeractions: true, delete: true } })),
}));
vi.mock('../updates/request-update.js', () => ({
  requestContainerUpdates: mockRequestContainerUpdates,
}));
vi.mock('../registry/index.js', () => {
  const dockerTrigger = (agent?: string) => ({
    type: 'docker',
    ...(agent ? { agent } : {}),
    getWatcher: () => ({
      dockerApi: {
        getContainer: (id: string) => ({
          start: async () => {
            dockerCalls.push(`start:${id}`);
          },
          stop: async () => {
            dockerCalls.push(`stop:${id}`);
          },
          restart: async () => {
            dockerCalls.push(`restart:${id}`);
          },
          inspect: async () => ({ State: { Status: 'running' } }),
        }),
      },
    }),
  });
  return {
    getState: () => ({
      watcher: {},
      registry: {},
      trigger: {
        'docker.local': dockerTrigger(),
        'edge-a.docker.default': dockerTrigger('edge-a'),
        'edge-b.docker.default': dockerTrigger('edge-b'),
      },
    }),
  };
});

import { LOCAL_AGENT_RESTRICTION_VALUE } from '../agent/reserved-name.js';
import * as apiKeyStore from '../store/api-key.js';
import * as storeContainer from '../store/container.js';
import type { Database } from '../store/db/driver.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { apiKeyAuthenticator } from './api-key-auth.js';
import * as apiKeysRouter from './api-keys.js';
import { requireAuthentication } from './auth.js';
import type { AuthRequest } from './auth-types.js';
import {
  type Authenticator,
  clearAuthenticators,
  registerAuthenticator,
} from './authenticator-chain.js';
import { _resetAuthzDenialStateForTests } from './authz-denial.js';
import { createCrudHandlers } from './container/crud.js';
import { toApiContainer, toApiContainers } from './container/shared.js';
import { sortContainers } from './container/sorting.js';
import * as containerActionsRouter from './container-actions.js';
import { RESTRICTED_KEY_DENIED_MESSAGE, restrictedKeyGuard } from './restricted-key-guard.js';
import { scoped } from './route-scopes.js';

const NOT_FOUND = { error: 'Container not found', code: 'not-found' };

/** Stands in for a session: `X-Test-Session: <username>` signs the request in as that person. */
const headerSessionAuthenticator: Authenticator = {
  id: 'test-session',
  persistsSession: false,
  countsTowardReadiness: false,
  authenticate: (req: AuthRequest) => {
    const username = req.headers['x-test-session'];
    return Promise.resolve(
      typeof username === 'string' ? { kind: 'session' as const, username } : undefined,
    );
  },
};

const updateOperationStore = {
  listActiveOperations: () => [],
  getOperationsByContainerIdentity: () => [],
  getOperationsByContainerId: () => [],
  getInProgressOperationByContainerIdentity: () => undefined,
  getInProgressOperationByContainerId: () => undefined,
  getActiveOperationByContainerIdentity: () => undefined,
  getActiveOperationByContainerId: () => undefined,
};

function createCrud() {
  return createCrudHandlers({
    storeApi: {
      getContainersFromStore: (query, pagination) => {
        if (!pagination) {
          return storeContainer.getContainers(query);
        }
        const { sort, ...rest } = pagination;
        return storeContainer.getContainers(query, {
          ...rest,
          ...(sort ? { sort: (containers) => sortContainers(containers, sort) } : {}),
        });
      },
      getContainersForStats: storeContainer.getContainersForStats,
      getContainersRawFromStore: storeContainer.getContainersRaw,
      getContainerCountFromStore: storeContainer.getContainerCount,
      storeContainer,
      updateOperationStore,
      getContainerRaw: storeContainer.getContainerRaw,
    },
    agentApi: {
      getServerConfiguration: () => ({ feature: { delete: true } }),
      getAgent: () => undefined,
      getWatchers: () => ({}),
      getTriggers: () => ({}),
    },
    errorApi: {
      getErrorMessage: (error: unknown) => String(error),
      getErrorStatusCode: () => undefined,
    },
    securityApi: {
      redactContainerRuntimeEnv: toApiContainer,
      redactContainersRuntimeEnv: toApiContainers,
      auditStore: { insertAudit: vi.fn() },
    },
  } as never);
}

function ok(_req: Request, res: ExpressResponse): void {
  res.status(200).json({ ok: true });
}

function createTestApp(): Application {
  const app = express();
  app.use(express.json());
  app.use(requireAuthentication);
  // The same position as api.ts: after authentication, before every router.
  app.use(restrictedKeyGuard);

  const crud = createCrud();
  app.use('/api-keys', apiKeysRouter.init());
  app.get('/containers', scoped('read', crud.getContainers));
  app.get('/containers/summary', scoped('read', crud.getContainerSummary));
  app.get('/containers/:id', scoped('read', crud.getContainer));
  app.use('/containers', containerActionsRouter.init());
  app.get('/settings', scoped('read', ok));
  app.get('/events/ui', scoped('read', ok));
  return app;
}

function insert(overrides: Record<string, unknown>): void {
  storeContainer.insertContainer(createContainerFixture(overrides) as never);
}

describe('API key restrictions', () => {
  let server: http.Server;
  let port: number;
  let apiKeyDb: Database;

  beforeAll(async () => {
    const app = createTestApp();
    await new Promise<void>((resolve) => {
      // The loopback address, never the wildcard (see api-key-enforcement.integration.test.ts).
      server = http.createServer(app).listen(0, '127.0.0.1', () => {
        const address = server.address();
        port = typeof address === 'object' && address ? address.port : 0;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _resetAuthzDenialStateForTests();
    dockerCalls.length = 0;
    mockRequestContainerUpdates.mockImplementation(async (containers: { id: string }[]) => ({
      accepted: containers.map((container) => ({ container, operationId: `op-${container.id}` })),
      rejected: [],
    }));
    clearAuthenticators();
    registerAuthenticator(apiKeyAuthenticator);
    registerAuthenticator(headerSessionAuthenticator);

    apiKeyDb = createMigratedMemoryDatabase();
    apiKeyStore.createCollections(apiKeyDb);
    storeContainer._resetContainerStoreStateForTests();
    storeContainer.createCollections(createMigratedMemoryDatabase());
    insert({
      id: 'a1',
      name: 'alpha',
      watcher: 'prod',
      agent: 'edge-a',
      labels: { 'dd.group': 'media' },
    });
    insert({ id: 'a2', name: 'bravo', watcher: 'prod', agent: 'edge-a' });
    insert({
      id: 'b1',
      name: 'charlie',
      watcher: 'prod',
      agent: 'edge-b',
      labels: { 'dd.group': 'media' },
    });
    insert({ id: 'l1', name: 'delta', watcher: 'local' });
  });

  afterEach(() => {
    clearAuthenticators();
    apiKeyDb.close();
  });

  function mintKey(
    scopes: string[],
    restrictions?: apiKeyStore.ApiKeyRestrictions,
    name = 'bot',
  ): string {
    return apiKeyStore.createApiKey({
      name,
      scopes,
      ...(restrictions ? { restrictions } : {}),
      createdBy: { kind: 'user', username: 'scott' },
    }).apiKey;
  }

  function call(
    credential: { key: string } | { session: string },
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Awaited<ReturnType<typeof fetch>>> {
    const auth: Record<string, string> =
      'key' in credential
        ? { Authorization: `Bearer ${credential.key}` }
        : { 'X-Test-Session': credential.session };
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...auth,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function idsOf(response: Awaited<ReturnType<typeof fetch>>): Promise<string[]> {
    const body = (await response.json()) as { data: { id: string }[] };
    return body.data.map((container) => container.id).sort();
  }

  describe('a key restricted to agent edge-a', () => {
    const FULL = ['read', 'containers:control', 'containers:update', 'containers:watch'];

    test('lists only edge-a containers, and the total says nothing about the rest of the fleet', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const response = await call({ key }, '/containers');

      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: { id: string }[]; total: number };
      expect(body.data.map((container) => container.id).sort()).toEqual(['a1', 'a2']);
      expect(body.total).toBe(2);
    });

    test('pages over the scoped list', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const first = (await (await call({ key }, '/containers?limit=1&offset=0')).json()) as {
        data: { id: string }[];
        total: number;
        hasMore: boolean;
      };
      const second = (await (await call({ key }, '/containers?limit=1&offset=1')).json()) as {
        data: { id: string }[];
        hasMore: boolean;
      };

      expect([first.data[0].id, second.data[0].id].sort()).toEqual(['a1', 'a2']);
      expect(first.total).toBe(2);
      expect(first.hasMore).toBe(true);
      expect(second.hasMore).toBe(false);
    });

    test('reads a container of its own agent', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const response = await call({ key }, '/containers/a1');

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: 'a1', agent: 'edge-a' });
    });

    test('a container of another agent is 404, exactly like one that does not exist', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const otherAgent = await call({ key }, '/containers/b1');
      const local = await call({ key }, '/containers/l1');
      const missing = await call({ key }, '/containers/nope');

      for (const response of [otherAgent, local, missing]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(NOT_FOUND);
      }
    });

    test('acts on its own agent and nothing else', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const own = await call({ key }, '/containers/a1/restart', { method: 'POST' });
      const foreign = await call({ key }, '/containers/b1/restart', { method: 'POST' });
      const foreignStop = await call({ key }, '/containers/l1/stop', { method: 'POST' });

      expect(own.status).toBe(200);
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).toEqual(NOT_FOUND);
      expect(foreignStop.status).toBe(404);
      expect(dockerCalls).toEqual(['restart:a1']);
    });

    test('a bulk update reaches its own containers and rejects the others as not found', async () => {
      const key = mintKey(FULL, { agents: ['edge-a'] });

      const response = await call({ key }, '/containers/update', {
        method: 'POST',
        body: { containerIds: ['a1', 'b1', 'l1', 'a2'] },
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        accepted: { containerId: string }[];
        rejected: { containerId: string; statusCode: number; message: string }[];
      };
      expect(body.accepted.map((entry) => entry.containerId).sort()).toEqual(['a1', 'a2']);
      expect(body.rejected.map((entry) => entry.containerId).sort()).toEqual(['b1', 'l1']);
      expect(
        body.rejected.every(
          (entry) => entry.statusCode === 404 && entry.message === 'Container not found',
        ),
      ).toBe(true);
      expect(
        mockRequestContainerUpdates.mock.calls[0][0].map(
          (container: { id: string }) => container.id,
        ),
      ).toEqual(['a1', 'a2']);
    });

    test.each([
      ['/containers/summary', 'GET'],
      ['/events/ui', 'GET'],
      ['/settings', 'GET'],
      ['/api-keys', 'GET'],
    ])('%s is denied with 403 whatever the key scopes', async (path, method) => {
      const key = mintKey(['admin'], { agents: ['edge-a'] });

      const response = await call({ key }, path, { method });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: RESTRICTED_KEY_DENIED_MESSAGE,
        code: 'forbidden',
      });
    });

    test('a denied route is audited as an authorization denial', async () => {
      const key = mintKey(['read'], { agents: ['edge-a'] });

      await call({ key }, '/settings');

      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'auth-denied',
          details: expect.stringContaining('scope=api-key-restriction'),
        }),
      );
    });

    test('its scopes still apply inside the restrictions', async () => {
      const key = mintKey(['read'], { agents: ['edge-a'] });

      const response = await call({ key }, '/containers/a1/restart', { method: 'POST' });

      expect(response.status).toBe(403);
      expect(dockerCalls).toEqual([]);
    });
  });

  describe('the other dimensions', () => {
    test('a scoped response only names a visible network owner on the same host', async () => {
      const details = { ports: [], volumes: [], env: [], networkParent: 'a2' };
      const borrower = { watcher: 'prod', agent: 'edge-a', labels: { 'dd.group': 'media' } };
      insert({ ...borrower, id: 'n1', name: 'hidden-owner', details });
      insert({
        ...borrower,
        id: 'n2',
        name: 'visible-owner',
        details: { ...details, networkParent: 'a1' },
      });
      insert({
        ...borrower,
        id: 'n3',
        name: 'other-host',
        details: { ...details, networkParent: 'b1' },
      });
      insert({
        ...borrower,
        id: 'n4',
        name: 'unknown-owner',
        details: { ...details, networkParent: 'missing' },
      });
      const key = mintKey(['read'], { groups: ['media'] });
      const { data } = (await (await call({ key }, '/containers')).json()) as {
        data: { id: string }[];
      };
      for (const id of ['n1', 'n3', 'n4']) {
        expect(data.find((row) => row.id === id)).toHaveProperty('details');
        expect(data.find((row) => row.id === id)).not.toHaveProperty('details.networkParent');
        const detail = await call({ key }, `/containers/${id}`);
        expect(detail.status).toBe(200);
        expect(await detail.json()).not.toHaveProperty('details.networkParent');
      }
      expect(data.find((row) => row.id === 'n2')).toHaveProperty('details.networkParent', 'a1');
      expect(
        await (await call({ key: mintKey(['read']) }, '/containers/n1')).json(),
      ).toHaveProperty('details.networkParent', 'a2');

      const control = mintKey(['containers:control'], { groups: ['media'] });
      for (const action of ['start', 'stop', 'restart']) {
        const hidden = await call({ key: control }, `/containers/n1/${action}`, { method: 'POST' });
        expect(hidden.status).toBe(200);
        const body = await hidden.json();
        expect(body).toHaveProperty('result.details');
        expect(body).not.toHaveProperty('result.details.networkParent');
      }
      const visible = await call({ key: control }, '/containers/n2/restart', { method: 'POST' });
      expect(await visible.json()).toHaveProperty('result.details.networkParent', 'a1');
      const unrestricted = await call(
        { key: mintKey(['containers:control']) },
        '/containers/n1/restart',
        { method: 'POST' },
      );
      expect(await unrestricted.json()).toHaveProperty('result.details.networkParent', 'a2');
    });

    test.each([
      (guess: string) => `details.networkParent=${guess}`,
      (guess: string) => `details%2EnetworkParent=${guess}`,
      (guess: string) => `details[networkParent]=${guess}`,
      (guess: string) => `details[networkParent][$eq]=${guess}`,
      (guess: string) => `details.networkParent=${guess}&details.networkParent=${guess}`,
      (guess: string) => `Details.NetworkParent=${guess}`,
      (guess: string) => `details.networkparent=${guess}`,
      (guess: string) => `details.networkParent=${guess}&limit=1`,
    ])('a restricted key cannot test a guess at a hidden network owner: %#', async (query) => {
      insert({
        id: 'n1',
        name: 'borrower',
        watcher: 'prod',
        agent: 'edge-a',
        labels: { 'dd.group': 'media' },
        details: { ports: [], volumes: [], env: [], networkParent: 'a2' },
      });
      const key = mintKey(['read'], { groups: ['media'] });
      const answer = async (guess: string) => {
        const response = await call({ key }, `/containers?${query(guess)}`);
        const { data, total, hasMore } = (await response.json()) as {
          data: { id: string }[];
          total: number;
          hasMore: boolean;
        };
        return { status: response.status, ids: data.map((row) => row.id), total, hasMore };
      };

      expect(await answer('a2')).toEqual(await answer('wrong'));
    });

    test('an unrestricted key can still filter by network owner', async () => {
      insert({
        id: 'n1',
        name: 'borrower',
        watcher: 'prod',
        agent: 'edge-a',
        details: { ports: [], volumes: [], env: [], networkParent: 'a2' },
      });
      const key = mintKey(['read']);

      expect(await idsOf(await call({ key }, '/containers?details.networkParent=a2'))).toEqual([
        'n1',
      ]);
      expect(await idsOf(await call({ key }, '/containers?details.networkParent=wrong'))).toEqual(
        [],
      );
    });

    test('a group restriction sees the containers filed under that group', async () => {
      const key = mintKey(['read'], { groups: ['media'] });

      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['a1', 'b1']);
      expect((await call({ key }, '/containers/a2')).status).toBe(404);
    });

    test('a watcher restriction sees the containers of that watcher', async () => {
      const key = mintKey(['read'], { watchers: ['local'] });

      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['l1']);
    });

    test('restrictions combine: every dimension has to match', async () => {
      const key = mintKey(['read'], { agents: ['edge-a', 'edge-b'], groups: ['media'] });

      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['a1', 'b1']);
    });

    test("the controller's own containers are the reserved agent name, not an agent's", async () => {
      insert({ id: 'x1', name: 'echo', watcher: 'prod', agent: 'local' });
      const key = mintKey(['read'], { agents: [LOCAL_AGENT_RESTRICTION_VALUE] });

      expect(LOCAL_AGENT_RESTRICTION_VALUE).toBe('@controller');
      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['l1']);
      expect((await call({ key }, '/containers/l1')).status).toBe(200);
      expect((await call({ key }, '/containers/x1')).status).toBe(404);
    });

    test("a key restricted to an agent named `local` sees that agent, not the controller's containers", async () => {
      insert({ id: 'x1', name: 'echo', watcher: 'prod', agent: 'local' });
      const key = mintKey(['read'], { agents: ['local'] });

      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['x1']);
      expect((await call({ key }, '/containers/x1')).status).toBe(200);
      expect((await call({ key }, '/containers/l1')).status).toBe(404);
    });
  });

  describe('everyone else is unchanged', () => {
    test('an unrestricted key lists, reads and acts across every agent, and reaches other routes', async () => {
      const key = mintKey(['read', 'containers:control']);

      expect(await idsOf(await call({ key }, '/containers'))).toEqual(['a1', 'a2', 'b1', 'l1']);
      expect((await call({ key }, '/containers/b1')).status).toBe(200);
      expect((await call({ key }, '/containers/b1/restart', { method: 'POST' })).status).toBe(200);
      expect(dockerCalls).toEqual(['restart:b1']);
      expect((await call({ key }, '/settings')).status).toBe(200);
      expect((await call({ key }, '/containers/summary')).status).toBe(200);
    });

    test('a session lists, reads, acts and reaches every route', async () => {
      const session = { session: 'scott' };

      expect(await idsOf(await call(session, '/containers'))).toEqual(['a1', 'a2', 'b1', 'l1']);
      expect((await call(session, '/containers/b1')).status).toBe(200);
      expect((await call(session, '/containers/b1/restart', { method: 'POST' })).status).toBe(200);
      expect((await call(session, '/settings')).status).toBe(200);
      expect((await call(session, '/events/ui')).status).toBe(200);
      expect(dockerCalls).toEqual(['restart:b1']);
    });

    test('an unauthenticated request is still 401', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/containers`);

      expect(response.status).toBe(401);
    });
  });

  describe('minting', () => {
    const MANAGE = ['api-keys:manage', 'read'];

    test('a restricted key mints a narrower key, and the child is confined the same way', async () => {
      const parent = mintKey(MANAGE, { agents: ['edge-a', 'edge-b'] }, 'parent');

      const minted = await call({ key: parent }, '/api-keys', {
        method: 'POST',
        body: { name: 'child', scopes: ['read'], restrictions: { agents: ['edge-a'] } },
      });
      expect(minted.status).toBe(201);
      const child = ((await minted.json()) as { apiKey: string }).apiKey;

      expect(await idsOf(await call({ key: child }, '/containers'))).toEqual(['a1', 'a2']);
      expect((await call({ key: child }, '/containers/b1')).status).toBe(404);
    });

    test('a restricted key cannot mint an unrestricted or wider key', async () => {
      const parent = mintKey(MANAGE, { agents: ['edge-a'] }, 'parent');

      for (const restrictions of [
        undefined,
        { agents: ['edge-a', 'edge-b'] },
        { groups: ['media'] },
      ]) {
        const response = await call({ key: parent }, '/api-keys', {
          method: 'POST',
          body: { name: 'wider', scopes: ['read'], restrictions },
        });
        expect(response.status).toBe(403);
      }
      expect(apiKeyStore.listApiKeys()).toHaveLength(1);
    });

    test('a session mints a restricted key and the list reports the restrictions', async () => {
      const response = await call({ session: 'scott' }, '/api-keys', {
        method: 'POST',
        body: {
          name: 'media-bot',
          scopes: ['read'],
          restrictions: { agents: ['edge-a', 'local'] },
        },
      });
      expect(response.status).toBe(201);

      const list = (await (await call({ session: 'scott' }, '/api-keys')).json()) as {
        data: { restrictions?: unknown }[];
      };
      expect(list.data[0].restrictions).toEqual({ agents: ['edge-a', 'local'] });
    });
  });
});
