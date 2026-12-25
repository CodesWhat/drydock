/**
 * Mutation-killing tests for `label-override.ts`, through the HTTP routes: what each refusal
 * says, that a request is answered once, and that a refused or empty save never reaches the
 * store.
 */
import http from 'node:http';
import express from 'express';
import { createContainerFixture } from '../test/helpers.js';

const { state } = vi.hoisted(() => ({
  state: { trigger: {} as Record<string, unknown>, watcher: {} as Record<string, unknown> },
}));
vi.mock('../registry/index.js', () => ({ getState: () => state }));

import type { Container } from '../model/container.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import type { Database } from '../store/db/driver.js';
import * as labelOverrideStore from '../store/label-override.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as labelOverrideRouter from './label-override.js';

const COMPOSE = { 'com.docker.compose.project': 'media', 'com.docker.compose.service': 'sonarr' };
const STALE_MESSAGE =
  'Label overrides were changed by someone else. Reload them and apply the change again';

let db: Database;
let server: http.Server;
let port: number;
/** Errors the routers handed on to the app, which a request answered once never does. */
const forwardedErrors: unknown[] = [];

function watched(id: string, overrides: Record<string, unknown> = {}, name = 'web'): Container {
  return createContainerFixture({
    id,
    name,
    displayName: name,
    watcher: 'local',
    labels: {},
    ...overrides,
  }) as unknown as Container;
}

function replica(id: string, name: string) {
  return watched(id, { labels: COMPOSE }, name);
}

async function call(method: string, path: string, body?: unknown, principal = 'session') {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-principal': principal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

const path = (id: string) => `/api/v1/containers/${id}/label-overrides`;
const get = (id: string) => call('GET', path(id));
const patch = (id: string, body: unknown) => call('PATCH', path(id), body);
const reset = (id: string, query: string) => call('DELETE', `${path(id)}?${query}`);
const deleteRow = (rowId: string, query: string) =>
  call('DELETE', `/api/v1/label-overrides/${rowId}?${query}`);
const rowId = () => labelOverrideStore.getLabelOverrides()[0].id;

function set(field: string, value: unknown) {
  return { field, op: 'set', value };
}

const remove = (field: string) => ({ field, op: 'remove' });

async function save(id: string, revision: number, ...changes: unknown[]) {
  const result = await patch(id, {
    revision,
    ...(revision > 0 ? { overrideId: rowId() } : {}),
    changes,
  });
  expect(result.status).toBe(200);
  return result.json;
}

function audits(action?: string) {
  return auditStore
    .getAuditEntries({ limit: 100 })
    .entries.filter((entry) => action === undefined || entry.action === action);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-test-principal'] === 'session') {
      (req as unknown as { principal: unknown }).principal = {
        kind: 'session',
        username: 'admin',
      };
    }
    next();
  });
  app.use('/api/v1/containers', labelOverrideRouter.init());
  app.use('/api/v1/label-overrides', labelOverrideRouter.initCollection());
  app.use(
    (error: unknown, _req: express.Request, _res: express.Response, next: express.NextFunction) => {
      forwardedErrors.push(error);
      next(error);
    },
  );
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.restoreAllMocks();
  forwardedErrors.length = 0;
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
  labelOverrideStore.createCollections(db);
  auditStore.createCollections(db);
  state.trigger = {};
  state.watcher = {};
});

afterEach(() => {
  labelOverrideStore.clearCollectionForTesting();
  db.close();
});

describe('refusals say why', () => {
  beforeEach(() => {
    storeContainer.insertContainer(watched('1'));
    storeContainer.insertContainer(watched('2', {}, 'web-old-1760000000000'));
  });

  test.each([
    ['an unknown container', () => get('nope'), 404, 'Container not found'],
    [
      'a body with no changes',
      () => patch('1', { revision: 0 }),
      400,
      'Invalid label override request',
    ],
    [
      'a write to a rollback container',
      () => patch('2', { revision: 0, changes: [set('displayName', 'x')] }),
      409,
      'A temporary rollback container cannot have label overrides',
    ],
    [
      'a stale revision',
      () => patch('1', { revision: 3, overrideId: 'gone', changes: [set('displayName', 'x')] }),
      409,
      STALE_MESSAGE,
    ],
    [
      'a dependency cycle',
      async () => {
        storeContainer.insertContainer(
          watched('3', { dependsOn: ['web'], dependsOnSource: 'label' }, 'db'),
        );
        return patch('1', { revision: 0, changes: [set('dependsOn', ['db'])] });
      },
      422,
      'The dependencies would create a cycle',
    ],
    [
      'an unknown override row',
      () => deleteRow('nope', 'revision=1'),
      404,
      'Label override not found',
    ],
  ])('%s', async (_name, request, status, message) => {
    const result = await request();

    expect(result.status).toBe(status);
    expect(result.json.error).toBe(message);
  });

  test('a container with no scope', async () => {
    vi.spyOn(storeContainer, 'getContainer').mockReturnValue({ id: 'x', name: 'x' } as Container);

    const result = await get('x');

    expect(result.status).toBe(409);
    expect(result.json.error).toBe('The container has no label override scope');
  });
});

describe('a refused request is answered once', () => {
  const body = { revision: 0, changes: [set('displayName', 'x')] };

  test.each([
    ['GET an unknown container', () => get('nope'), 404],
    ['PATCH an unknown container', () => patch('nope', body), 404],
    ['PATCH a rollback container', () => patch('2', body), 409],
    ['DELETE on an unknown container', () => reset('nope', 'revision=0'), 404],
    ['DELETE on a rollback container', () => reset('2', 'revision=0'), 409],
  ])('%s hands no error on to the app', async (_name, request, status) => {
    storeContainer.insertContainer(watched('2', {}, 'web-old-1760000000000'));

    expect((await request()).status).toBe(status);
    expect(forwardedErrors).toEqual([]);
  });
});

test('a write on a request that carries no principal is recorded as an unknown user', async () => {
  storeContainer.insertContainer(watched('1'));

  const result = await call(
    'PATCH',
    path('1'),
    { revision: 0, changes: [set('displayName', 'x')] },
    'none',
  );

  expect(result.status).toBe(200);
  expect(result.json.fields.displayName.override.updatedBy).toBe('user:unknown');
});

describe('the containers of a scope', () => {
  test('are listed by name, whatever order the store holds them in', async () => {
    storeContainer.insertContainer(replica('1', 'media-sonarr-b'));
    storeContainer.insertContainer(replica('2', 'media-sonarr-c'));
    storeContainer.insertContainer(replica('3', 'media-sonarr-a'));
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue(
      ['1', '2', '3'].map((id) => storeContainer.getContainer(id) as Container),
    );

    const { json } = await get('1');

    expect(json.scope.appliesTo.map((member: { name: string }) => member.name)).toEqual([
      'media-sonarr-a',
      'media-sonarr-b',
      'media-sonarr-c',
    ]);
  });

  test('a stored record with no scope is passed over by both reads', async () => {
    storeContainer.insertContainer(watched('1'));
    await save('1', 0, set('displayName', 'TV'));
    const stored = storeContainer.getContainers();
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      ...stored,
      { id: 'broken' } as Container,
    ]);

    const editor = await get('1');
    const list = await call('GET', '/api/v1/label-overrides');

    expect(editor.status).toBe(200);
    expect(editor.json.scope.appliesTo).toEqual([{ id: '1', name: 'web' }]);
    expect(list.status).toBe(200);
    expect(list.json.data[0].matchedContainerIds).toEqual(['1']);
  });

  test('never include a temporary rollback container in a list row', async () => {
    storeContainer.insertContainer(watched('1'));
    storeContainer.insertContainer(watched('2', {}, 'web-old-1760000000000'));
    await save('1', 0, set('displayName', 'TV'));

    const list = await call('GET', '/api/v1/label-overrides');

    expect(list.json.data[0].matchedContainerIds).toEqual(['1']);
  });
});

describe('PATCH', () => {
  beforeEach(() => {
    storeContainer.insertContainer(watched('1'));
  });

  test('a different value for a saved field is a change', async () => {
    await save('1', 0, set('displayName', 'TV'));

    const json = await save('1', 1, set('displayName', 'Radio'));

    expect(json).toMatchObject({ revision: 2, changed: ['displayName'] });
    expect(json.fields.displayName.effective.value).toBe('Radio');
  });

  test('a save that changes nothing never reaches the store', async () => {
    await save('1', 0, set('displayName', 'TV'));
    const write = vi.spyOn(storeContainer, 'mutateLabelOverrides');
    const auditCount = audits().length;

    const json = await save('1', 1, set('displayName', 'TV'), remove('displayIcon'));

    expect(json.changed).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(audits()).toHaveLength(auditCount);
  });

  test.each([
    ['a new value', 0, undefined, set('displayName', 'Other')],
    ['a value that is already saved', 0, undefined, set('displayName', 'TV')],
    ['a reference no trigger answers to', 0, undefined, set('actionTriggerInclude', ['ghost'])],
    ['the right revision of another row', 1, 'another-row', set('displayName', 'Other')],
    ['the right revision of another row, saved value', 1, 'another-row', set('displayName', 'TV')],
  ])(
    'refuses a stale save of %s before it reaches the store',
    async (_name, revision, overrideId, change) => {
      await save('1', 0, set('displayName', 'TV'));
      const write = vi.spyOn(storeContainer, 'mutateLabelOverrides');
      const auditCount = audits().length;

      const result = await patch('1', { revision, overrideId, changes: [change] });

      expect(result.status).toBe(409);
      expect(result.json).toMatchObject({
        code: 'stale-revision',
        snapshot: { revision: 1, overrideId: rowId() },
      });
      expect(write).not.toHaveBeenCalled();
      expect(audits()).toHaveLength(auditCount);
    },
  );

  test('the first save ignores the id of a row that is gone', async () => {
    const result = await patch('1', {
      revision: 0,
      overrideId: 'deleted-row',
      changes: [set('displayName', 'TV')],
    });

    expect(result.status).toBe(200);
    expect(result.json.revision).toBe(1);
  });

  test('a mixed save audits what was set apart from what was removed', async () => {
    await save('1', 0, set('displayName', 'TV'));

    await save('1', 1, set('displayIcon', 'si:x'), remove('displayName'));

    const auditedFields = (action: string) =>
      audits(action).map((entry) => Object.keys(JSON.parse(entry.details as string).fields));
    expect(auditedFields('label-override-set')).toEqual(
      expect.arrayContaining([['displayName'], ['displayIcon']]),
    );
    expect(auditedFields('label-override-set')).toHaveLength(2);
    expect(auditedFields('label-override-cleared')).toEqual([['displayName']]);
  });
});

describe('DELETE', () => {
  beforeEach(() => {
    storeContainer.insertContainer(watched('1'));
  });

  test.each([
    ['a container reset', () => reset('1', 'revision=x')],
    ['a row delete', () => deleteRow('any', 'revision=x')],
  ])('%s names the bad revision', async (_name, request) => {
    const result = await request();

    expect(result.status).toBe(400);
    expect(result.json.errors).toEqual([{ field: 'revision', code: 'invalid-revision' }]);
  });

  test.each([
    ['a container reset', () => reset('1', `revision=12&overrideId=${rowId()}`)],
    ['a row delete', () => deleteRow(rowId(), 'revision=12')],
  ])('%s reads a revision of more than one digit', async (_name, request) => {
    await save('1', 0, set('displayName', 'TV'));

    const result = await request();

    expect(result.status).toBe(409);
    expect(result.json.code).toBe('stale-revision');
  });

  test.each([
    ['a stale revision of the row', () => `revision=2&overrideId=${rowId()}`],
    ['revision 0 once a row exists', () => 'revision=0'],
    ['the right revision of another row', () => 'revision=1&overrideId=another-row'],
  ])('a reset refuses %s before it reaches the store', async (_name, query) => {
    await save('1', 0, set('displayName', 'TV'));
    const erase = vi.spyOn(storeContainer, 'deleteLabelOverrideAndRefresh');

    const result = await reset('1', query());

    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({ code: 'stale-revision', snapshot: { revision: 1 } });
    expect(erase).not.toHaveBeenCalled();
    expect(labelOverrideStore.getLabelOverrides()).toHaveLength(1);
    expect(audits('label-override-cleared')).toEqual([]);
  });

  test('a row delete refuses a stale revision before it reaches the store', async () => {
    await save('1', 0, set('displayName', 'TV'));
    const erase = vi.spyOn(storeContainer, 'deleteLabelOverrideAndRefresh');

    const result = await deleteRow(rowId(), 'revision=2');

    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({
      error: STALE_MESSAGE,
      code: 'stale-revision',
      current: { id: rowId(), revision: 1, matchedContainerIds: ['1'] },
    });
    expect(erase).not.toHaveBeenCalled();
    expect(audits('label-override-cleared')).toEqual([]);
  });
});
