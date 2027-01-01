import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { agents } from './data/agents';
import { auditEntries } from './data/audit';
import { containers } from './data/containers';
import { resetOperations } from './data/operations';
import { subscribeDemoEvents } from './events';
import { handlers } from './handlers';
import { resetApprovals } from './handlers/approvals';
import { resetImageInventory } from './handlers/images';
import { FakeEventSource } from './sse';

const server = setupServer(...handlers);

beforeAll(() => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('http://localhost'),
  });
  server.listen({ onUnhandledRequest: 'error' });
});
afterAll(() => server.close());

// Finished updates rewrite the mock state, so every test starts from a fresh copy.
const seedContainers = structuredClone(containers);
const seedAudit = [...auditEntries];
beforeEach(() => {
  resetOperations();
  containers.splice(0, containers.length, ...structuredClone(seedContainers));
  auditEntries.splice(0, auditEntries.length, ...seedAudit);
});

const base = 'http://localhost';
const jsonHeaders = { 'Content-Type': 'application/json' };

async function getJson(path: string) {
  const response = await fetch(`${base}${path}`);
  expect(response.status, `GET ${path}`).toBe(200);
  expect(response.headers.get('content-type'), `GET ${path}`).toMatch(/application\/json/);
  return response.json();
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('API Explorer contract', () => {
  test('publishes working read-only demo operations', async () => {
    const api = await getJson('/api/v1/openapi.json');
    expect(api.openapi).toBe('3.1.0');
    expect(Object.keys(api.paths)).toEqual([
      '/api/v1/containers',
      '/api/v1/containers/{id}',
      '/api/v1/app',
    ]);

    for (const entry of Object.values(api.paths)) {
      expect(Object.keys(entry as object)).toEqual(['get']);
    }

    const list = await getJson('/api/v1/containers?limit=1');
    expect(list.data).toHaveLength(1);
    const [parameter] = api.paths['/api/v1/containers/{id}'].get.parameters;
    expect(parameter.schema.example).toBe(list.data[0].id);
    const detail = await getJson(
      `/api/v1/containers/${encodeURIComponent(parameter.schema.example)}`,
    );
    expect(detail.id).toBe(list.data[0].id);
    expect(await getJson('/api/v1/app')).toMatchObject({ name: 'Drydock' });
  });
});

describe('approvals contract', () => {
  test('summary counts match the pending list', async () => {
    const summary = await getJson('/api/v1/approvals/summary');
    const list = await getJson('/api/v1/approvals?status=pending');
    expect(summary).toEqual({
      pending: expect.any(Number),
      deferred: expect.any(Number),
      decidedToday: expect.any(Number),
    });
    expect(summary.pending).toBe(list.total);
    expect(summary.pending).toBeGreaterThan(1);
  });

  test('list returns the paginated envelope and references demo containers', async () => {
    const list = await getJson('/api/v1/approvals?status=all');
    expect(list).toMatchObject({
      data: expect.any(Array),
      total: list.data.length,
      limit: expect.any(Number),
      offset: 0,
      hasMore: false,
    });
    const ids = new Set(containers.map((c) => c.id));
    for (const approval of list.data) {
      expect(ids.has(approval.containerId)).toBe(true);
      expect(approval).toMatchObject({
        id: expect.any(String),
        containerName: expect.any(String),
        fromRef: expect.any(String),
        toRef: expect.any(String),
        decision: expect.stringMatching(/^(pending|approved|rejected|deferred)$/),
        createdAtMs: expect.any(Number),
      });
    }
  });

  test('detail returns approval plus holdReasons and 404s unknown ids', async () => {
    const list = await getJson('/api/v1/approvals?status=pending');
    const detail = await getJson(`/api/v1/approvals/${list.data[0].id}`);
    expect(detail.approval.id).toBe(list.data[0].id);
    expect(detail.holdReasons).toEqual([]);
    expect((await fetch(`${base}/api/v1/approvals/nope`)).status).toBe(404);
  });

  test('decisions validate bodies and update in-memory state', async () => {
    const list = await getJson('/api/v1/approvals?status=pending');
    const [first, second, third] = list.data;
    const before = await getJson('/api/v1/approvals/summary');

    for (const body of ['null', '[]', '{']) {
      expect((await postJson(`/api/v1/approvals/${first.id}/reject`, body)).status).toBe(400);
    }
    expect((await postJson('/api/v1/approvals/nope/reject', {})).status).toBe(404);

    const rejected = await (
      await postJson(`/api/v1/approvals/${first.id}/reject`, { note: 'not now' })
    ).json();
    expect(rejected.approval).toMatchObject({ id: first.id, decision: 'rejected' });

    const deferred = await (
      await postJson(`/api/v1/approvals/${second.id}/defer`, { days: 3 })
    ).json();
    expect(deferred.approval).toMatchObject({ id: second.id, decision: 'deferred' });
    expect(deferred.approval.deferredUntil).toEqual(expect.any(String));

    const approved = await (await postJson(`/api/v1/approvals/${third.id}/approve`, {})).json();
    expect(approved).toEqual({ operationId: expect.any(String), message: expect.any(String) });

    const summary = await getJson('/api/v1/approvals/summary');
    expect(summary.pending).toBe(list.total - 3);
    expect(summary.deferred).toBe(before.deferred + 1);
    expect(summary.decidedToday).toBe(before.decidedToday + 3);
  });

  test('bulk requires confirmation, a valid action and returns accepted/rejected lists', async () => {
    const confirm = { 'X-DD-Confirm-Action': 'approvals-bulk-approve' };
    expect(
      (await postJson('/api/v1/approvals/bulk', { ids: ['x'], action: 'approve' })).status,
    ).toBe(428);
    expect((await postJson('/api/v1/approvals/bulk', '{', confirm)).status).toBe(400);
    expect(
      (await postJson('/api/v1/approvals/bulk', { ids: ['x'], action: 'nuke' }, confirm)).status,
    ).toBe(400);
    const result = await (
      await postJson('/api/v1/approvals/bulk', { ids: ['missing-id'], action: 'reject' }, confirm)
    ).json();
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([
      { id: 'missing-id', statusCode: 404, message: expect.any(String) },
    ]);
  });
});

describe('triggers contract', () => {
  test('actions and notification-triggers split by provider type', async () => {
    const actions = await getJson('/api/v1/actions');
    const notificationTriggers = await getJson('/api/v1/notification-triggers');
    expect(actions.data.length).toBeGreaterThan(0);
    expect(notificationTriggers.data.length).toBeGreaterThan(0);
    for (const action of actions.data) {
      expect(['docker', 'dockercompose', 'portainer', 'command']).toContain(action.type);
    }
    for (const trigger of notificationTriggers.data) {
      expect(['docker', 'dockercompose', 'portainer', 'command']).not.toContain(trigger.type);
      expect(trigger).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    }
    const ids = notificationTriggers.data.map((t: { id: string }) => t.id);
    expect(ids).toContain('slack.homelab');
  });

  test('trigger detail resolves from the matching collection', async () => {
    const detail = await getJson('/api/v1/notification-triggers/slack/homelab');
    expect(detail).toMatchObject({ id: 'slack.homelab', type: 'slack', name: 'homelab' });
    const action = await getJson('/api/v1/actions/docker/local');
    expect(action).toMatchObject({ type: 'docker', name: 'local' });
    expect((await fetch(`${base}/api/v1/actions/slack/homelab`)).status).toBe(404);
  });

  test('every notification rule trigger id exists in the notification triggers', async () => {
    const rules = await getJson('/api/v1/notifications');
    const triggers = await getJson('/api/v1/notification-triggers');
    const known = new Set(triggers.data.map((t: { id: string }) => t.id));
    for (const rule of rules.data) {
      for (const id of rule.triggers) {
        expect(known.has(id), `${rule.id} -> ${id}`).toBe(true);
      }
    }
  });
});

describe('images contract', () => {
  test('inventory returns images and hosts derived from the demo containers', async () => {
    const payload = await getJson('/api/v1/images');
    expect(payload).toMatchObject({
      data: expect.any(Array),
      total: payload.data.length,
      hosts: expect.any(Array),
    });
    expect(payload.hosts.length).toBeGreaterThan(0);
    for (const host of payload.hosts) {
      expect(host).toMatchObject({ id: expect.any(String), name: expect.any(String) });
      expect(typeof host.supported).toBe('boolean');
    }
    const repoTags = payload.data.flatMap((image: { repoTags: string[] }) => image.repoTags);
    expect(repoTags).toContain('grafana/grafana:11.3.0');
    const grafana = payload.data.find((image: { repoTags: string[] }) =>
      image.repoTags.includes('grafana/grafana:11.3.0'),
    );
    expect(grafana).toMatchObject({
      id: expect.stringMatching(/^sha256:/),
      repoDigests: expect.any(Array),
      size: expect.any(Number),
      reclaimable: expect.any(Number),
      created: expect.any(String),
      containers: 1,
      dangling: false,
      watcher: 'local',
    });
    expect(payload.data.some((image: { dangling: boolean }) => image.dangling)).toBe(true);
  });

  test('host filter, prune preview and prune', async () => {
    const all = await getJson('/api/v1/images');
    const host = all.hosts[0].id;
    const filtered = await getJson(`/api/v1/images?host=${host}`);
    expect(filtered.data.length).toBeLessThanOrEqual(all.data.length);
    expect((await fetch(`${base}/api/v1/images?host=nope`)).status).toBe(404);

    const preview = await getJson(`/api/v1/images/prune-preview?host=${host}&mode=dangling`);
    expect(preview).toEqual({
      host,
      mode: 'dangling',
      images: expect.any(Number),
      reclaimable: expect.any(Number),
    });
    expect((await fetch(`${base}/api/v1/images/prune-preview?host=${host}&mode=bad`)).status).toBe(
      400,
    );

    expect((await postJson('/api/v1/images/prune', '{')).status).toBe(400);
    const pruned = await (
      await postJson('/api/v1/images/prune', { host, mode: 'dangling' })
    ).json();
    expect(pruned).toEqual({
      message: expect.any(String),
      result: {
        host,
        mode: 'dangling',
        imagesDeleted: preview.images,
        spaceReclaimed: preview.reclaimable,
      },
    });
    const after = await getJson(`/api/v1/images/prune-preview?host=${host}&mode=dangling`);
    expect(after.images).toBe(0);
  });
});

async function send(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(`${base}${path}`, {
    method,
    headers: { ...jsonHeaders, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('container actions contract', () => {
  test('bulk update accepts updatable containers, rejects the rest, and tracks operations', async () => {
    expect((await postJson('/api/v1/containers/update', { containerIds: [] })).status).toBe(400);
    const updatable = containers.find((c) => c.updateAvailable);
    const current = containers.find((c) => !c.updateAvailable);
    expect(updatable && current).toBeTruthy();
    const result = await (
      await postJson('/api/v1/containers/update', {
        containerIds: [updatable?.id, current?.id, 'nope'],
      })
    ).json();
    expect(result.message).toEqual(expect.any(String));
    expect(result.accepted).toEqual([
      {
        containerId: updatable?.id,
        containerName: updatable?.name,
        operationId: expect.any(String),
      },
    ]);
    expect(result.rejected.map((r: { statusCode: number }) => r.statusCode)).toEqual([400, 404]);

    const operation = await getJson(`/api/v1/update-operations/${result.accepted[0].operationId}`);
    expect(operation).toMatchObject({
      id: result.accepted[0].operationId,
      containerId: updatable?.id,
      status: expect.stringMatching(/^(queued|in-progress|succeeded)$/),
    });
    expect((await fetch(`${base}/api/v1/update-operations/missing`)).status).toBe(404);

    const cancelled = await send('POST', `/api/v1/operations/${operation.id}/cancel`);
    expect([200, 202]).toContain(cancelled.status);
    const after = await getJson(`/api/v1/update-operations/${operation.id}`);
    expect(after.status).toBe('rolled-back');
    expect((await send('POST', `/api/v1/operations/${operation.id}/cancel`)).status).toBe(409);
    expect((await send('POST', '/api/v1/operations/missing/cancel')).status).toBe(404);
  });

  test('dependency graph, chain preview and group update agree', async () => {
    const graph = await getJson('/api/v1/containers/dependencies');
    expect(graph).toMatchObject({
      nodes: expect.any(Array),
      edges: expect.any(Array),
      cycles: [],
      unresolved: [],
      crossHostIgnored: [],
    });
    const ids = new Set(containers.map((c) => c.id));
    for (const node of graph.nodes) expect(ids.has(node.id)).toBe(true);
    const grafana = containers.find((c) => c.name === 'grafana');
    const preview = await (
      await send('POST', `/api/v1/containers/${grafana?.id}/update-chain-preview`)
    ).json();
    expect(preview.waves.length).toBeGreaterThan(1);
    expect(preview.waves.at(-1).containers.map((c: { name: string }) => c.name)).toContain(
      'grafana',
    );
    expect(preview.warnings).toEqual({ cycles: [], unresolved: [] });
    expect((await send('POST', '/api/v1/containers/nope/update-chain-preview')).status).toBe(404);

    expect((await send('POST', `/api/v1/dependency-groups/${grafana?.id}/update`, {})).status).toBe(
      428,
    );
    const confirm = { 'X-DD-Confirm-Action': 'dependency-group-update' };
    const mismatch = await send(
      'POST',
      `/api/v1/dependency-groups/${grafana?.id}/update`,
      { expectedContainerIds: ['x'] },
      confirm,
    );
    expect(mismatch.status).toBe(409);
    const expected = preview.waves.flatMap((w: { containers: { id: string }[] }) =>
      w.containers.map((c) => c.id),
    );
    const ran = await (
      await send(
        'POST',
        `/api/v1/dependency-groups/${grafana?.id}/update`,
        { expectedContainerIds: expected },
        confirm,
      )
    ).json();
    expect(ran.accepted.length + ran.rejected.length).toBe(expected.length);
    for (const item of ran.accepted) {
      expect(item).toMatchObject({ wave: expect.any(Number), actionKind: expect.any(String) });
    }
  });

  test('scan-all, intermediate release notes and log components', async () => {
    const scan = await (await postJson('/api/v1/containers/scan-all', { requestId: 'r1' })).json();
    expect(scan).toEqual({
      cycleId: expect.any(String),
      scheduledCount: expect.any(Number),
      requestId: 'r1',
    });
    expect(scan.scheduledCount).toBeGreaterThan(0);

    const grafana = containers.find((c) => c.name === 'grafana');
    const notes = await getJson(
      `/api/v1/containers/${grafana?.id}/intermediate-release-notes?from=11.3.0&to=11.4.0`,
    );
    expect(notes.releaseNotes.length).toBeGreaterThan(0);
    expect(notes.hiddenCount).toBe(0);
    expect(
      (await fetch(`${base}/api/v1/containers/${grafana?.id}/intermediate-release-notes`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${base}/api/v1/containers/nope/intermediate-release-notes?from=1&to=2`)).status,
    ).toBe(404);

    const components = await getJson('/api/v1/log/components');
    expect(components).toContain('api');
  });

  test('stats summary covers the running containers', async () => {
    const { data } = await getJson('/api/v1/stats/summary');
    const running = containers.filter((c) => c.status === 'running').length;
    expect(data).toMatchObject({
      timestamp: expect.any(String),
      watchedCount: running,
      avgCpuPercent: expect.any(Number),
      totalMemoryUsageBytes: expect.any(Number),
      totalMemoryLimitBytes: expect.any(Number),
      totalMemoryPercent: expect.any(Number),
    });
    expect(data.topCpu.length).toBeGreaterThan(0);
    expect(data.topMemory[0]).toMatchObject({
      id: expect.any(String),
      cpuPercent: expect.any(Number),
    });
  });
});

describe('label overrides contract', () => {
  test('patch is visible on the next get, stale revisions conflict, delete resets', async () => {
    const id = containers[0].id;
    const path = `/api/v1/containers/${id}/label-overrides`;
    const initial = await getJson(path);
    expect(initial).toMatchObject({
      containerId: id,
      overrideId: null,
      revision: 0,
      readOnlyReason: null,
      scope: { kind: 'container', appliesTo: [{ id, name: containers[0].name }] },
      warnings: [],
    });
    expect(Object.keys(initial.fields)).toContain('displayName');
    expect((await fetch(`${base}/api/v1/containers/nope/label-overrides`)).status).toBe(404);

    const patched = await (
      await send('PATCH', path, {
        revision: 0,
        changes: [{ field: 'displayName', op: 'set', value: 'Demo Grafana' }],
      })
    ).json();
    expect(patched.changed).toEqual(['displayName']);
    expect(patched.revision).toBe(1);
    const after = await getJson(path);
    expect(after.fields.displayName.effective).toEqual({
      value: 'Demo Grafana',
      source: 'override',
    });
    expect(after.fields.displayName.override.value).toBe('Demo Grafana');

    const stale = await send('PATCH', path, {
      revision: 0,
      changes: [{ field: 'displayName', op: 'remove' }],
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).snapshot.revision).toBe(1);
    expect(
      (
        await send('PATCH', path, {
          revision: 1,
          changes: [{ field: 'bogus', op: 'set', value: 'x' }],
        })
      ).status,
    ).toBe(400);

    const reset = await send('DELETE', `${path}?revision=1&overrideId=${after.overrideId}`);
    expect(reset.status).toBe(200);
    const final = await getJson(path);
    expect(final.fields.displayName.override).toBeNull();
    expect(final.revision).toBe(0);
  });
});

describe('preferences contract', () => {
  test('patch is visible on the next get and validates the api version', async () => {
    const empty = await getJson('/api/v1/preferences');
    expect(empty).toMatchObject({ apiVersion: 1, username: 'demo', preferences: null });
    expect((await send('PATCH', '/api/v1/preferences', { apiVersion: 2 })).status).toBe(409);
    expect(
      (
        await send('PATCH', '/api/v1/preferences', {
          apiVersion: 1,
          schemaVersion: 0,
          preferences: {},
        })
      ).status,
    ).toBe(400);
    const saved = await (
      await send('PATCH', '/api/v1/preferences', {
        apiVersion: 1,
        schemaVersion: 3,
        preferences: { layout: { sidebarCollapsed: true } },
      })
    ).json();
    expect(saved.schemaVersion).toBe(3);
    const after = await getJson('/api/v1/preferences');
    expect(after.preferences).toEqual({ layout: { sidebarCollapsed: true } });
    expect(after.updatedAt).toEqual(expect.any(String));
  });
});

describe('config editor contract', () => {
  test.each([
    ['watchers', 'watchers', 'cron'],
    ['triggers', 'triggers', 'threshold'],
    ['actions', 'actions', 'auto'],
  ])('%s snapshot and patch', async (segment, key, field) => {
    const path = `/api/v1/config/editor/${segment}`;
    const snapshot = await getJson(path);
    expect(snapshot).toMatchObject({ available: true, revision: expect.any(String) });
    const rows = snapshot[key];
    expect(rows.length).toBeGreaterThan(0);
    const descriptor = rows[0].fields[field];
    expect(descriptor.path).toEqual(expect.any(Array));

    const stale = await send('PATCH', path, { revision: 'stale', changes: [] });
    expect(stale.status).toBe(409);
    const outcome = await send('PATCH', path, {
      revision: snapshot.revision,
      changes: [{ path: descriptor.path, operation: 'set', value: 'demo-value' }],
    });
    expect(outcome.status).toBe(200);
    expect(await outcome.json()).toMatchObject({
      saved: true,
      applied: true,
      errors: [],
      restartRequired: [],
      changedKeys: [
        `DD_${descriptor.path
          .join('_')
          .toUpperCase()
          .replace(/[^A-Z0-9_]/g, '_')}`,
      ],
    });
    const after = await getJson(path);
    expect(after.revision).not.toBe(snapshot.revision);
    expect(after[key][0].fields[field]).toMatchObject({ present: true, value: 'demo-value' });
  });
});

describe('trigger skips contract', () => {
  test('notification triggers return a page, actions return an empty page, unknown 404', async () => {
    const page = await getJson(
      '/api/v1/notification-triggers/slack/homelab/skips?limit=1&offset=0',
    );
    expect(page).toMatchObject({ total: expect.any(Number), limit: 1, offset: 0 });
    expect(page.data).toHaveLength(1);
    expect(page.hasMore).toBe(page.total > 1);
    expect(page.data[0]).toMatchObject({
      containerId: expect.any(String),
      reason: expect.any(String),
      at: expect.any(String),
    });
    const action = await getJson('/api/v1/actions/docker/local/skips');
    expect(action).toMatchObject({ data: [], total: 0, hasMore: false });
    expect((await fetch(`${base}/api/v1/notification-triggers/nope/nope/skips`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/actions/nope/nope/agent/skips`)).status).toBe(404);
  });
});

describe('group policies contract', () => {
  test('create, replace and delete are reflected in the list', async () => {
    const list = await getJson('/api/v1/group-policies');
    expect(list.total).toBe(list.data.length);
    expect(list.data[0]).toMatchObject({
      id: expect.any(String),
      group: 'monitoring',
      revision: 1,
      members: { count: expect.any(Number), agents: [null] },
    });
    expect(list.data[0].members.count).toBeGreaterThan(0);

    const dup = await send('POST', '/api/v1/group-policies', { group: 'monitoring' });
    expect(dup.status).toBe(409);
    expect((await send('POST', '/api/v1/group-policies', { group: '' })).status).toBe(400);

    const created = await send('POST', '/api/v1/group-policies', {
      group: 'media',
      actions: { updateMode: 'manual' },
    });
    expect(created.status).toBe(201);
    const { policy, applied, warnings } = await created.json();
    expect(policy).toMatchObject({
      group: 'media',
      revision: 1,
      actions: { updateMode: 'manual' },
    });
    expect(applied.members).toBe(policy.members.count);
    expect(warnings).toEqual([]);
    expect(
      (await getJson('/api/v1/group-policies')).data.map((p: { group: string }) => p.group),
    ).toContain('media');

    expect(
      (
        await send('PUT', `/api/v1/group-policies/${policy.id}`, {
          revision: 9,
          actions: { updateMode: 'notify' },
        })
      ).status,
    ).toBe(409);
    const replaced = await (
      await send('PUT', `/api/v1/group-policies/${policy.id}`, {
        revision: 1,
        actions: { updateMode: 'notify' },
      })
    ).json();
    expect(replaced).toMatchObject({ changed: true, policy: { revision: 2 } });
    expect(replaced.policy.actions.updateMode).toBe('notify');
    expect((await send('PUT', '/api/v1/group-policies/nope', { revision: 1 })).status).toBe(404);

    expect((await send('DELETE', `/api/v1/group-policies/${policy.id}?revision=1`)).status).toBe(
      409,
    );
    const deleted = await send('DELETE', `/api/v1/group-policies/${policy.id}?revision=2`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ changed: true, policy: { id: policy.id } });
    expect(
      (await getJson('/api/v1/group-policies')).data.map((p: { id: string }) => p.id),
    ).not.toContain(policy.id);
  });
});

describe('api keys contract', () => {
  test('create returns a clearly fake credential once, revoke needs confirmation', async () => {
    const page = await getJson('/api/v1/api-keys?limit=50');
    expect(page).toMatchObject({ data: expect.any(Array), total: page.data.length });
    expect(page.nextCursor).toBeUndefined();
    for (const key of page.data) expect(key).not.toHaveProperty('apiKey');

    expect((await send('POST', '/api/v1/api-keys', { name: 'x', scopes: ['nope'] })).status).toBe(
      400,
    );
    expect((await send('POST', '/api/v1/api-keys', { name: '', scopes: ['read'] })).status).toBe(
      400,
    );
    const created = await send('POST', '/api/v1/api-keys', { name: 'demo-key', scopes: ['read'] });
    expect(created.status).toBe(201);
    const key = await created.json();
    expect(key).toMatchObject({ name: 'demo-key', scopes: ['read'], status: 'active' });
    expect(key.apiKey).toMatch(/^dd_demo_/);
    expect(key.displayPrefix).toBe(key.apiKey.slice(0, key.displayPrefix.length));
    const listed = await getJson('/api/v1/api-keys');
    const row = listed.data.find((k: { keyId: string }) => k.keyId === key.keyId);
    expect(row).toBeTruthy();
    expect(row).not.toHaveProperty('apiKey');

    expect((await send('DELETE', `/api/v1/api-keys/${key.keyId}`)).status).toBe(428);
    const revoked = await send('DELETE', `/api/v1/api-keys/${key.keyId}`, undefined, {
      'X-DD-Confirm-Action': 'api-key-revoke',
    });
    expect(await revoked.json()).toEqual({
      keyId: key.keyId,
      revokedKeyIds: [key.keyId],
      cascadeCount: 1,
    });
    const after = await getJson('/api/v1/api-keys');
    expect(after.data.find((k: { keyId: string }) => k.keyId === key.keyId).status).toBe('revoked');
    expect(
      (
        await send('DELETE', '/api/v1/api-keys/nope', undefined, {
          'X-DD-Confirm-Action': 'api-key-revoke',
        })
      ).status,
    ).toBe(404);
  });
});

describe('Users tab contract', () => {
  test('reports the signed-in demo user as an admin, so the profile can show a role', async () => {
    expect((await getJson('/auth/user')).role).toBe('admin');
  });

  test('lists the signed-in demo user as an environment-managed account', async () => {
    const user = await getJson('/auth/user');
    expect(await getJson('/api/v1/users')).toEqual({
      data: [
        {
          id: 'basic',
          username: user.username,
          role: 'admin',
          disabled: false,
          source: 'environment',
          createdAt: null,
          updatedAt: null,
          twoFactor: false,
        },
      ],
    });
  });
});

describe('totp and login challenge contract', () => {
  test('enrol, confirm, regenerate codes and remove the factor', async () => {
    const start = await getJson('/api/v1/auth/totp-factor');
    expect(start).toEqual({
      status: 'unenrolled',
      recoveryCodesRemaining: 0,
      managementAllowed: true,
    });

    expect((await send('POST', '/api/v1/auth/totp-enrollments', {})).status).toBe(400);
    const enrollment = await (
      await send('POST', '/api/v1/auth/totp-enrollments', { password: 'demo' })
    ).json();
    expect(enrollment).toMatchObject({
      id: expect.any(String),
      secret: expect.any(String),
      otpauthUri: expect.stringMatching(/^otpauth:\/\/totp\//),
      expiresAt: expect.any(String),
      replacesFactor: false,
    });
    const pending = await getJson('/api/v1/auth/totp-factor');
    expect(pending.pendingEnrollment).toMatchObject({ id: enrollment.id });

    expect(
      (await send('PUT', `/api/v1/auth/totp-enrollments/${enrollment.id}`, { code: 'abc' })).status,
    ).toBe(401);
    const confirmed = await (
      await send('PUT', `/api/v1/auth/totp-enrollments/${enrollment.id}`, { code: '123456' })
    ).json();
    expect(confirmed.recoveryCodes.length).toBeGreaterThan(0);
    const active = await getJson('/api/v1/auth/totp-factor');
    expect((await getJson('/api/v1/users')).data[0].twoFactor).toBe(true);
    expect(active).toMatchObject({
      status: 'active',
      managementAllowed: true,
      activatedAt: expect.any(String),
      recoveryCodesRemaining: confirmed.recoveryCodes.length,
    });
    expect(active.pendingEnrollment).toBeUndefined();

    expect(
      (await send('POST', '/api/v1/auth/totp-recovery-code-sets', { password: 'demo' })).status,
    ).toBe(401);
    const regenerated = await (
      await send('POST', '/api/v1/auth/totp-recovery-code-sets', {
        password: 'demo',
        code: '123456',
      })
    ).json();
    expect(regenerated.recoveryCodes).not.toEqual(confirmed.recoveryCodes);

    expect((await send('DELETE', '/api/v1/auth/totp-factor', { password: 'demo' })).status).toBe(
      401,
    );
    expect(
      (await send('DELETE', '/api/v1/auth/totp-factor', { password: 'demo', code: '123456' }))
        .status,
    ).toBe(204);
    expect((await getJson('/api/v1/auth/totp-factor')).status).toBe('unenrolled');

    const second = await (
      await send('POST', '/api/v1/auth/totp-enrollments', { password: 'demo' })
    ).json();
    expect((await send('DELETE', `/api/v1/auth/totp-enrollments/${second.id}`)).status).toBe(204);
    expect((await getJson('/api/v1/auth/totp-factor')).pendingEnrollment).toBeUndefined();
  });

  test('login challenge completion, cancel and api key review acknowledge', async () => {
    const done = await send('PUT', '/auth/login-challenges/abc', {
      code: '123456',
      remember: false,
    });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ username: 'demo' });
    expect((await send('DELETE', '/auth/login-challenges/abc')).status).toBe(204);
    expect((await send('POST', '/auth/api-key-review/acknowledge')).status).toBe(204);
  });
});

describe('agent roster and host counts', () => {
  test('roster lists every agent by name in the shape the containers page reads', async () => {
    const roster = await getJson('/api/v1/agents/roster');
    expect(roster).toEqual({
      data: agents.map((agent) => ({ name: agent.name })),
      total: agents.length,
    });
    expect(roster.data.length).toBeGreaterThan(0);
  });

  test('agent container counts match the containers assigned to that agent', async () => {
    const list = await getJson('/api/v1/agents');
    for (const agent of list.data) {
      const owned = containers.filter(
        (container) => 'agent' in container && container.agent === agent.name,
      );
      expect(owned.length, agent.name).toBeGreaterThan(0);
      expect(agent.containers).toEqual({
        total: owned.length,
        running: owned.filter((container) => container.status === 'running').length,
        stopped: owned.filter((container) => container.status !== 'running').length,
      });
    }
  });

  test('local watcher metadata counts the containers not owned by an agent', async () => {
    const list = await getJson('/api/v1/watchers');
    const local = list.data.filter((watcher: { agent?: string }) => !watcher.agent);
    expect(local.length).toBeGreaterThan(0);
    const owned = containers.filter((container) => !('agent' in container && container.agent));
    expect(local[0].metadata.containers).toEqual({
      total: owned.length,
      running: owned.filter((container) => container.status === 'running').length,
      stopped: owned.filter((container) => container.status !== 'running').length,
    });
    expect(local[0].metadata.containers.total).toBeGreaterThan(0);
    expect(local[0].metadata.images).toEqual(expect.any(Number));
  });

  test('host counts add up to the whole container seed', async () => {
    const list = await getJson('/api/v1/watchers');
    const local = list.data.find((watcher: { agent?: string }) => !watcher.agent);
    const agentList = await getJson('/api/v1/agents');
    const agentTotal = agentList.data.reduce(
      (sum: number, agent: { containers: { total: number } }) => sum + agent.containers.total,
      0,
    );
    expect(local.metadata.containers.total + agentTotal).toBe(containers.length);
  });
});

describe('container rollback and update history', () => {
  const seeded = containers.filter((container) => container.updateAvailable).slice(0, 3);

  test('backups carry the fields the rollback panel reads', async () => {
    let withBackups = 0;
    for (const container of containers) {
      const payload = await getJson(`/api/v1/containers/${container.id}/backups`);
      for (const backup of payload.data) {
        withBackups += 1;
        expect(backup).toMatchObject({
          id: expect.any(String),
          containerId: container.id,
          containerName: container.name,
          imageName: container.image.name,
          imageTag: expect.any(String),
          timestamp: expect.any(String),
          triggerName: expect.any(String),
        });
        expect(backup.imageTag).not.toBe(container.image.tag.value);
        expect(Number.isNaN(Date.parse(backup.timestamp))).toBe(false);
      }
    }
    expect(withBackups).toBeGreaterThanOrEqual(3);
    for (const container of seeded) {
      const payload = await getJson(`/api/v1/containers/${container.id}/backups`);
      expect(payload.data.length, container.name).toBeGreaterThan(0);
    }
  });

  test('update operations carry the fields the history panel reads', async () => {
    const statuses = new Set<string>();
    for (const container of seeded) {
      const payload = await getJson(`/api/v1/containers/${container.id}/update-operations`);
      expect(payload.data.length, container.name).toBeGreaterThan(0);
      for (const operation of payload.data) {
        statuses.add(operation.status);
        expect(operation).toMatchObject({
          id: expect.any(String),
          kind: 'container-update',
          status: expect.stringMatching(/^(succeeded|rolled-back|failed)$/),
          phase: expect.any(String),
          containerId: container.id,
          containerName: container.name,
          fromVersion: expect.any(String),
          toVersion: expect.any(String),
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
          completedAt: expect.any(String),
        });
      }
    }
    expect(statuses.has('succeeded')).toBe(true);
    expect(statuses.size).toBeGreaterThan(1);
  });
});

describe('audit log', () => {
  const actionLabels = new Set([
    'update-available',
    'update-applied',
    'update-failed',
    'notification-delivery-failed',
    'security-alert',
    'agent-disconnect',
    'container-added',
    'container-start',
    'container-restart',
    'rollback',
    'auto-rollback',
    'auth-login',
    'config-written',
    'update-policy-override-set',
    'update-approved',
    'api-key-created',
  ]);

  test('entries have the fields the audit table renders', async () => {
    const payload = await getJson('/api/v1/audit?limit=200');
    expect(payload).toMatchObject({
      data: expect.any(Array),
      total: payload.data.length,
      limit: 200,
      offset: 0,
      hasMore: false,
    });
    expect(payload.data.length).toBeGreaterThanOrEqual(20);
    for (const entry of payload.data) {
      expect(entry).toMatchObject({
        id: expect.any(String),
        timestamp: expect.any(String),
        action: expect.any(String),
        containerName: expect.any(String),
        status: expect.stringMatching(/^(success|error|info)$/),
      });
      expect(actionLabels.has(entry.action), entry.action).toBe(true);
      expect(Number.isNaN(Date.parse(entry.timestamp))).toBe(false);
    }
  });

  test('container, action and actions filters narrow the list', async () => {
    const all = await getJson('/api/v1/audit?limit=200');
    const name = all.data.find(
      (entry: { containerName: string }) => entry.containerName,
    ).containerName;
    const byContainer = await getJson(`/api/v1/audit?container=${name}`);
    expect(byContainer.data.length).toBeGreaterThan(0);
    expect(
      byContainer.data.every((entry: { containerName: string }) => entry.containerName === name),
    ).toBe(true);

    const byAction = await getJson('/api/v1/audit?action=update-available');
    expect(byAction.data.length).toBeGreaterThan(0);
    expect(
      byAction.data.every((entry: { action: string }) => entry.action === 'update-available'),
    ).toBe(true);

    const byActions = await getJson('/api/v1/audit?actions=update-available,update-applied');
    expect(byActions.data.length).toBeGreaterThanOrEqual(byAction.data.length);
    expect(
      byActions.data.every((entry: { action: string }) =>
        ['update-available', 'update-applied'].includes(entry.action),
      ),
    ).toBe(true);
  });

  test('downloads matching JSON rows with the same list filters and no pagination', async () => {
    const matches = [
      {
        id: 'test-older',
        timestamp: '2026-08-15T11:00:00.000Z',
        action: 'update-applied',
        containerName: 'test-audit',
        actor: 'Demo Operator',
        status: 'success' as const,
      },
      {
        id: 'test-newer',
        timestamp: '2026-08-15T18:00:00.000Z',
        action: 'update-applied',
        containerName: 'test-audit',
        actor: 'Demo Operator',
        status: 'success' as const,
      },
    ];
    auditEntries.push(
      ...matches,
      { ...matches[0], id: 'other-action', action: 'update-available' },
      { ...matches[0], id: 'other-actor', actor: 'Another Operator' },
      { ...matches[0], id: 'other-container', containerName: 'another-container' },
      { ...matches[0], id: 'too-early', timestamp: '2026-08-15T09:59:59.999Z' },
      { ...matches[0], id: 'too-late', timestamp: '2026-08-16T00:00:00.000Z' },
    );
    const filters = new URLSearchParams({
      action: 'update-applied',
      actions: 'update-available',
      container: 'test-audit',
      actor: 'Demo Operator',
      from: '2026-08-15T12:00:00.000+02:00',
      to: '2026-08-15',
    });

    const list = await getJson(`/api/v1/audit?${filters}&limit=1`);
    expect(list).toMatchObject({ data: [matches[1]], total: 2, hasMore: true });

    const response = await fetch(
      `${base}/api/v1/audit/export?${filters}&format=json&limit=1&offset=1`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="drydock-audit-\d[\dTZ-]+\.json"$/,
    );
    expect(response.headers.get('x-total-count')).toBe('2');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toEqual([matches[1], matches[0]]);
  });

  test('downloads CSV by default with the API column order and safe cells', async () => {
    auditEntries.push({
      id: 'test-csv',
      timestamp: '2026-08-15T18:00:00.000Z',
      action: 'update-applied',
      containerName: 'test-audit',
      status: 'success',
      details: '=HYPERLINK("demo","line\nnext")',
    });

    const response = await fetch(
      `${base}/api/v1/audit/export?container=test-audit&actions=update-applied,rollback&actor=system`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="drydock-audit-\d[\dTZ-]+\.csv"$/,
    );
    expect(response.headers.get('x-total-count')).toBe('1');
    expect(await response.text()).toBe(
      'id,timestamp,actor,actorRole,action,containerName,containerIdentityKey,containerImage,fromVersion,toVersion,updateKind,semverDiff,triggerName,status,details\r\n' +
        'test-csv,2026-08-15T18:00:00.000Z,,,update-applied,test-audit,,,,,,,,success,"\'=HYPERLINK(""demo"",""line\nnext"")"\r\n',
    );
  });

  test.each([
    ['format=xml', 'Invalid format query parameter'],
    ['from=invalid', 'Invalid from query parameter'],
    ['from=2026-08-16&to=2026-08-15', 'Invalid date range: from must not be after to'],
  ])('rejects an invalid audit export query (%s)', async (query, error) => {
    const response = await fetch(`${base}/api/v1/audit/export?${query}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error, code: 'bad-request' });
  });

  test('pages through the list with offset and limit', async () => {
    const first = await getJson('/api/v1/audit?limit=10&offset=0');
    const second = await getJson('/api/v1/audit?limit=10&offset=10');
    expect(first.data).toHaveLength(10);
    expect(first.hasMore).toBe(true);
    expect(second.data[0].id).not.toBe(first.data[0].id);
  });
});

describe('dashboard update history', () => {
  test.each([7, 30, 90])('returns %i consecutive UTC days with matching totals', async (count) => {
    const result = await getJson(`/api/v1/operations/summary?range=${count}d`);
    expect(result.range).toBe(`${count}d`);
    expect(result.days).toHaveLength(count);
    for (const [index, day] of result.days.entries()) {
      expect(day.date).toBe(
        new Date(Date.parse(result.from) + index * 86_400_000).toISOString().slice(0, 10),
      );
    }
    expect(result.days.at(-1).date).toBe(result.to.slice(0, 10));
    for (const field of ['applied', 'rolledBack', 'failed']) {
      expect(result.totals[field]).toBe(
        result.days.reduce((sum: number, day: Record<string, number>) => sum + day[field], 0),
      );
    }
    expect(result.totals.applied).toBeGreaterThan(0);
  });

  test('defaults to a month and rejects invalid ranges', async () => {
    expect((await getJson('/api/v1/operations/summary')).range).toBe('30d');
    expect((await fetch(`${base}/api/v1/operations/summary?range=2d`)).status).toBe(400);
  });
});

describe('finished updates', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    resetApprovals();
    resetImageInventory();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const byName = (name: string) => {
    const found = containers.find((c) => c.name === name);
    if (!found) throw new Error(`no demo container named ${name}`);
    return found;
  };
  const finish = () => vi.advanceTimersByTimeAsync(4_000);
  const singleUpdate = (id: string) => postJson(`/api/v1/containers/${id}/update`, {});
  const bulkUpdate = async (...ids: string[]) =>
    (await postJson('/api/v1/containers/update', { containerIds: ids })).json();
  const pendingCount = async () => {
    const { data } = await getJson('/api/v1/containers');
    return data.filter((c: { updateAvailable: boolean }) => c.updateAvailable).length;
  };

  function expectUpdated(container: Record<string, any>, tag: string) {
    expect(container.image.tag.value).toBe(tag);
    expect(container.updateAvailable).toBe(false);
    expect(container).not.toHaveProperty('result');
    expect(container).not.toHaveProperty('updateKind');
    expect(container).not.toHaveProperty('updateDetectedAt');
    expect(container.security.updateScan).toBeUndefined();
  }

  test.each(['single', 'bulk'])('%s update moves the container to the new tag', async (route) => {
    const { id } = byName('authelia');
    const before = await pendingCount();
    const newScan = byName('authelia').security.updateScan;
    if (route === 'single') {
      const body = await (await singleUpdate(id)).json();
      expect(body).toEqual({
        success: true,
        action: 'update',
        id,
        operationId: expect.any(String),
      });
      expect(await getJson(`/api/v1/update-operations/${body.operationId}`)).toMatchObject({
        status: 'queued',
        fromVersion: '4.38.16',
        toVersion: '4.39.0',
      });
    } else {
      expect((await bulkUpdate(id)).accepted).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(3_999);
    expect((await getJson(`/api/v1/containers/${id}`)).updateAvailable).toBe(true);
    await vi.advanceTimersByTimeAsync(1);

    // Nothing polled the operation: the container read alone has to show it.
    const after = await getJson(`/api/v1/containers/${id}`);
    expectUpdated(after, '4.39.0');
    expect(after.security.scan).toEqual(newScan);
    expect(await pendingCount()).toBe(before - 1);
    const { statuses } = await getJson('/api/v1/containers/recent-status');
    expect(statuses).not.toHaveProperty(id);
    const groups = await getJson('/api/v1/containers/groups');
    const member = groups.data
      .flatMap((group: { containers: { id: string }[] }) => group.containers)
      .find((c: { id: string }) => c.id === id);
    expect(member.updateAvailable).toBe(false);
  });

  test('a cancelled update changes nothing', async () => {
    const { id } = byName('grafana');
    const { operationId } = await (await singleUpdate(id)).json();
    await send('POST', `/api/v1/operations/${operationId}/cancel`);
    await finish();
    const after = await getJson(`/api/v1/containers/${id}`);
    expect(after.image.tag.value).toBe('11.3.0');
    expect(after.updateAvailable).toBe(true);
    expect((await singleUpdate(id)).status).toBe(200);
  });

  test('a restart entry in a dependency chain changes nothing', async () => {
    const { id } = byName('authelia');
    const ran = await (
      await send(
        'POST',
        `/api/v1/dependency-groups/${id}/update`,
        {},
        { 'X-DD-Confirm-Action': 'dependency-group-update' },
      )
    ).json();
    expect(ran.accepted).toEqual([expect.objectContaining({ actionKind: 'restart' })]);
    await finish();
    const after = await getJson(`/api/v1/containers/${id}`);
    expect(after.image.tag.value).toBe('4.38.16');
    expect(after.updateAvailable).toBe(true);
  });

  test('refuses a second request while one is active and once nothing is pending', async () => {
    const { id } = byName('grafana');
    await singleUpdate(id);
    const queued = await singleUpdate(id);
    expect(queued.status).toBe(409);
    expect(await queued.json()).toEqual({ error: 'Container update already queued' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await bulkUpdate(id)).rejected).toEqual([
      expect.objectContaining({
        statusCode: 409,
        message: 'Container update already in progress',
      }),
    ]);
    await finish();
    const done = await singleUpdate(id);
    expect(done.status).toBe(400);
    expect(await done.json()).toEqual({ error: 'No update available for this container' });
    expect((await bulkUpdate(id)).rejected).toEqual([
      expect.objectContaining({
        statusCode: 400,
        message: 'No update available for this container',
      }),
    ]);
  });

  test('applies once and records it in history, backups and the audit log', async () => {
    const { id } = byName('grafana');
    const applied: unknown[] = [];
    const unsubscribe = subscribeDemoEvents((type) => {
      if (type === 'update-applied') applied.push(type);
    });
    const { operationId } = await (await singleUpdate(id)).json();
    await finish();
    await getJson(`/api/v1/update-operations/${operationId}`);
    await vi.advanceTimersByTimeAsync(60_000);
    await getJson(`/api/v1/update-operations/${operationId}`);
    unsubscribe();
    expect(applied).toHaveLength(1);

    const history = await getJson(`/api/v1/containers/${id}/update-operations`);
    expect(history.data.filter((op: { id: string }) => op.id === operationId)).toEqual([
      expect.objectContaining({ status: 'succeeded', fromVersion: '11.3.0', toVersion: '11.4.0' }),
    ]);
    const backups = await getJson(`/api/v1/containers/${id}/backups`);
    expect(backups.data[0]).toMatchObject({ imageTag: '11.3.0' });
    const audit = await getJson('/api/v1/audit?limit=1&container=grafana');
    expect(audit.data[0]).toMatchObject({
      action: 'update-applied',
      fromVersion: '11.3.0',
      toVersion: '11.4.0',
    });
  });

  test('clears the pending approval and moves the image inventory', async () => {
    const { id } = byName('grafana');
    const pending = () => getJson(`/api/v1/approvals?status=pending&containerId=${id}`);
    expect((await pending()).total).toBe(1);
    await singleUpdate(id);
    await finish();
    expect((await pending()).total).toBe(0);
    const images = await getJson('/api/v1/images');
    const use = (tag: string) =>
      images.data.find((image: { repoTags: string[] }) =>
        image.repoTags.includes(`grafana/grafana:${tag}`),
      )?.containers;
    expect(use('11.4.0')).toBe(1);
    expect(use('11.3.0')).toBe(0);
  });

  test('approving an update runs it', async () => {
    const { id } = byName('jellyfin');
    const list = await getJson(`/api/v1/approvals?status=pending&containerId=${id}`);
    const approved = await (
      await postJson(`/api/v1/approvals/${list.data[0].id}/approve`, {})
    ).json();
    await finish();
    expectUpdated(await getJson(`/api/v1/containers/${id}`), '10.10.6');
    expect(await getJson(`/api/v1/update-operations/${approved.operationId}`)).toMatchObject({
      status: 'succeeded',
    });
  });

  test('the event stream reports each step and the updated container', async () => {
    const { id } = byName('grafana');
    const source = new FakeEventSource('/api/v1/events/ui');
    const seen: Array<[string, any]> = [];
    for (const type of [
      'dd:update-operation-changed',
      'dd:update-applied',
      'dd:container-updated',
    ]) {
      source.addEventListener(type, (event) => seen.push([type, JSON.parse(event.data)]));
    }
    await Promise.resolve();
    await singleUpdate(id);
    await finish();
    source.close();

    expect(
      seen.map(([type, data]) =>
        data.status && type === 'dd:update-operation-changed' ? data.status : type,
      ),
    ).toEqual(['queued', 'in-progress', 'succeeded', 'dd:update-applied', 'dd:container-updated']);
    expect(seen.at(-1)?.[1]).toMatchObject({ id, updateAvailable: false });
  });
});
