import { setupServer } from 'msw/node';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { containers } from './data/containers';
import { getOperation, resetOperations, viewOperation } from './data/operations';
import { subscribeDemoEvents } from './events';
import { agentHandlers } from './handlers/agents';
import { buildHandlers } from './handlers/builds';
import { fontHandlers } from './handlers/fonts';
import { notificationHandlers } from './handlers/notifications';
import { settingsHandlers } from './handlers/settings';

const server = setupServer(
  ...buildHandlers,
  ...agentHandlers,
  ...settingsHandlers,
  ...notificationHandlers,
  ...fontHandlers,
);

beforeAll(() => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('http://localhost'),
  });
  server.listen({ onUnhandledRequest: 'error' });
});
afterAll(() => server.close());

async function readJson(response: Response) {
  expect(response.ok).toBe(true);
  return response.json();
}

describe('demo mock contracts', () => {
  test.each(['keys', 'enrollment-codes'])('marks Edge %s unavailable in the demo', async (path) => {
    const response = await fetch(`http://localhost/api/v1/portwing/${path}`);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: expect.stringContaining('in the demo') });
  });

  test('rejects malformed and non-object JSON request bodies', async () => {
    const requests = [
      ['PATCH', 'http://localhost/api/v1/settings'],
      ['PATCH', 'http://localhost/api/v1/notifications/update-available'],
      ['POST', 'http://localhost/api/v1/notifications/update-available/preview'],
    ] as const;

    for (const [method, url] of requests) {
      for (const body of ['null', '[]', '{']) {
        const response = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body,
        });

        expect(response.status, `${method} ${url} should reject ${body}`).toBe(400);
      }
    }
  });

  test('notification updates cannot overwrite identity or add arbitrary fields', async () => {
    const updated = await readJson(
      await fetch('http://localhost/api/v1/notifications/update-available', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rewritten-id',
          arbitrary: 'injected',
        }),
      }),
    );

    expect(updated).toMatchObject({ id: 'update-available' });
    expect(updated).not.toHaveProperty('arbitrary');

    const persisted = await readJson(await fetch('http://localhost/api/v1/notifications'));
    const persistedRule = persisted.data.find(
      (rule: { id: string }) => rule.id === 'update-available',
    );
    expect(persistedRule).toMatchObject({ id: 'update-available' });
    expect(persistedRule).not.toHaveProperty('arbitrary');
    expect(persisted.data.some((rule: { id: string }) => rule.id === 'rewritten-id')).toBe(false);
  });

  test('settings expose updateMode and persist PATCH updates', async () => {
    const initial = await readJson(await fetch('http://localhost/api/v1/settings'));
    expect(initial).toEqual({ internetlessMode: false, updateMode: 'manual' });

    const updated = await readJson(
      await fetch('http://localhost/api/v1/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updateMode: 'auto' }),
      }),
    );
    expect(updated).toEqual({ internetlessMode: false, updateMode: 'auto' });

    const persisted = await readJson(await fetch('http://localhost/api/v1/settings'));
    expect(persisted.updateMode).toBe('auto');
  });

  test('notification rules use canonical ids and persist bell/template updates', async () => {
    const initial = await readJson(await fetch('http://localhost/api/v1/notifications'));
    const updateAvailable = initial.data.find(
      (rule: { id: string }) => rule.id === 'update-available',
    );
    expect(updateAvailable).toMatchObject({
      id: 'update-available',
      bellEnabled: true,
      bellThreshold: 'all',
      templates: {},
    });

    const templates = {
      'slack.homelab': {
        simpleTitle: 'Custom ${container.name}',
      },
    };
    const updated = await readJson(
      await fetch('http://localhost/api/v1/notifications/update-available', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bellEnabled: false, bellThreshold: 'major', templates }),
      }),
    );
    expect(updated).toMatchObject({
      bellEnabled: false,
      bellThreshold: 'major',
      templates,
    });

    const persisted = await readJson(await fetch('http://localhost/api/v1/notifications'));
    expect(
      persisted.data.find((rule: { id: string }) => rule.id === 'update-available'),
    ).toMatchObject(updated);
  });

  test('notification template preview returns every required rendered field', async () => {
    const preview = await readJson(
      await fetch('http://localhost/api/v1/notifications/update-available/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          triggerId: 'slack.homelab',
          templates: { simpleTitle: 'Preview ${container.name}' },
        }),
      }),
    );

    expect(preview).toEqual({
      simpleTitle: 'Preview Grafana',
      simpleBody: expect.any(String),
      batchTitle: expect.any(String),
    });
  });

  test('serves font CSS for ibm-plex-mono and 404s unknown fonts', async () => {
    const response = await fetch('http://localhost/fonts/ibm-plex-mono/400.css');
    expect(response.status).toBe(200);
    const css = await response.text();
    expect(css).toContain("font-family: 'IBM Plex Mono'");
    expect(css).toContain('ibm-plex-mono@latest/latin-400-normal.woff2');

    const missing = await fetch('http://localhost/fonts/not-a-font/400.css');
    expect(missing.status).toBe(404);
  });
});

describe('demo route table', () => {
  test('registers every method and path exactly once', async () => {
    const { handlers } = await import('./handlers');
    const seen = new Map<string, number>();
    for (const handler of handlers) {
      const { method, path } = (handler as unknown as { info: { method: string; path: string } })
        .info;
      const key = `${String(method).toUpperCase()} ${String(path)}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const duplicates = [...seen].filter(([, count]) => count > 1).map(([key]) => key);

    expect(duplicates).toEqual([]);
    expect(seen.get('DELETE /api/v1/icons/cache')).toBe(1);
    expect(seen.get('GET /api/v1/agents/:name/log')).toBe(1);
  }, 30_000);
});

test('agent log snapshots are arrays and support filters', async () => {
  for (const path of ['log', 'log/entries']) {
    const url = 'http://localhost/api/v1/agents/local/' + path;
    expect(await readJson(await fetch(url))).toHaveLength(5);
    const filtered = await readJson(await fetch(url + '?component=registry'));
    expect(filtered).toEqual([expect.objectContaining({ component: 'registry' })]);
  }
});

test('shows failed builds, simulates rebuild and cancellation, and removes history', async () => {
  const root = 'http://localhost/api/v1/builds';
  const { data } = await readJson(await fetch(root));
  const failed = data.find((row: { status: string }) => row.status === 'failed');
  expect((await readJson(await fetch(`${root}/capabilities`))).enabled).toBe(true);
  expect((await readJson(await fetch(`${root}/${failed.id}/log`))).data[1].stream).toBe('stderr');
  const { data: child } = await readJson(
    await fetch(`${root}/${failed.id}/rebuild`, { method: 'POST' }),
  );
  expect(child.parentId).toBe(failed.id);
  const url = `${root}/${child.id}`;
  expect((await fetch(url, { method: 'DELETE' })).status).toBe(409);
  expect((await readJson(await fetch(`${url}/cancel`, { method: 'POST' }))).data.status).toBe(
    'cancelled',
  );
  expect((await fetch(url, { method: 'DELETE' })).status).toBe(204);
  expect((await fetch(url)).status).toBe(404);
});

test('simulates a new image without retaining build secrets', async () => {
  const root = 'http://localhost/api/v1/builds';
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const body = {
      tag: 'demo:local',
      source: { type: 'dockerfile', dockerfile: 'FROM scratch' },
      secrets: [{ id: 'test', value: 'never echo this' }],
    };
    const { data } = await readJson(
      await fetch(root, { method: 'POST', body: JSON.stringify(body) }),
    );
    expect(data.status).toBe('running');
    expect(data.dockerfile).toBe('FROM scratch');
    expect(JSON.stringify(data)).not.toContain('never echo this');
    await vi.advanceTimersByTimeAsync(3500);
    const url = `${root}/${data.id}`;
    expect((await readJson(await fetch(url))).data.status).toBe('succeeded');
    expect((await fetch(`${url}/log.txt`)).status).toBe(200);
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(204);
  } finally {
    vi.useRealTimers();
  }
});

test('recreates the container on an older image and reports each request', async () => {
  const root = 'http://localhost/api/v1/builds';
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const unsubscribe = subscribeDemoEvents((type) => events.push(type));
  try {
    const { data: rows } = await readJson(await fetch(root));
    const built = rows.find((row: { tag: string }) => row.tag === 'searxng/searxng:2024.11.1');
    const { data: build } = await readJson(await fetch(`${root}/${built.id}`));
    expect(build.actions.recreate).toEqual({ allowed: true, reason: null });
    const container = containers.find((candidate) => candidate.name === 'searxng');
    const send = (body: unknown, id = built.id) =>
      fetch(`${root}/${id}/recreate`, { method: 'POST', body: JSON.stringify(body) });
    expect(container.id).toMatch(/^[a-f0-9]{64}$/);
    const gone = 'f'.repeat(64);
    const valid = { imageId: build.imageId, containers: [container.id] };
    // The body is read first, as the server does, whatever the build ID names.
    for (const body of [
      {},
      { ...valid, imageId: 'sha256:moved' },
      { ...valid, containers: [] },
      { ...valid, containers: ['gone'] },
      { ...valid, containers: [container.id, container.id] },
      { ...valid, extra: true },
    ]) {
      expect((await send(body, 'gone')).status).toBe(400);
    }
    expect((await send(valid, 'gone')).status).toBe(404);
    expect((await send({ ...valid, imageId: `sha256:${gone}` })).status).toBe(409);
    // One missing container refuses the selection before anything is queued.
    expect((await send({ ...valid, containers: [container.id, gone] })).status).toBe(404);
    const accepted = await send(valid);
    expect(accepted.status).toBe(202);
    const { data: results } = await accepted.json();
    expect(results).toEqual([
      { containerId: container.id, name: 'searxng', operationId: expect.any(String) },
    ]);
    // The server records both ends of a recreation as short image IDs.
    const operation = viewOperation(getOperation(results[0].operationId));
    expect(operation.fromVersion).toMatch(/^sha256:[a-f0-9]{12}$/);
    expect(operation.toVersion).toBe(build.imageId.slice(0, 19));
    expect(operation.toVersion).not.toBe(operation.fromVersion);
    const again = await send(valid);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Container update already queued' });
    expect((container.image as { id?: string }).id).toBeUndefined();
    await vi.advanceTimersByTimeAsync(4000);
    expect((container.image as { id?: string }).id).toBe(build.imageId);
    expect(events).toContain('update-operation-changed');
    expect(events).toContain('container-updated');
  } finally {
    unsubscribe();
    resetOperations();
    vi.useRealTimers();
  }
});
