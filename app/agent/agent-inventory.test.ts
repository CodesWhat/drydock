import * as event from '../event/index.js';
import log from '../log/index.js';
import type { InventoryRefreshOptions } from '../model/inventory-refresh.js';
import * as store from '../store/container.js';
import type { Database } from '../store/db/driver.js';
import * as labelOverride from '../store/label-override.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import Hass from '../triggers/providers/mqtt/Hass.js';
import {
  forgetControllerLocalEnumeration,
  recordControllerLocalEnumeration,
} from '../watchers/controller-local-container-ids.js';
import { AgentInventoryRefresh } from './agent-inventory.js';

vi.mock('../log');
vi.mock('../log/index.js');
let db: Database;
let inventory: AgentInventoryRefresh;
let request: ReturnType<typeof vi.fn>;
let connected: boolean;
let options: InventoryRefreshOptions;
let resolve: (value: unknown) => void;

function remote(id = 'new', overrides = {}) {
  return createContainerFixture({ id, watcher: 'local', name: 'service', ...overrides });
}
function context() {
  return {
    origin: 'inventory',
    operationId: options.operationId,
    source: { type: 'docker', name: 'local' },
  };
}
function result(containers: unknown[] = [], overrides = {}) {
  return {
    context: context(),
    containers,
    removedIds: [],
    errors: [],
    authoritative: true,
    ...overrides,
  };
}
function seed(id = 'known', overrides = {}) {
  return store.insertContainer(remote(id, { agent: 'edge', ...overrides }));
}
function frame(kind: string, container: unknown, metadata = context()) {
  inventory.handleEvent(`dd:inventory-${kind}`, { context: metadata, container });
}
beforeEach(() => {
  vi.useFakeTimers();
  store._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
  connected = true;
  request = vi.fn((_type, _name, supplied) => {
    options = supplied;
    return new Promise((done) => {
      resolve = done;
    });
  });
  inventory = new AgentInventoryRefresh({ agent: 'edge', isConnected: () => connected, request });
});
afterEach(() => {
  inventory.invalidate();
  forgetControllerLocalEnumeration({ getId: () => 'docker.controller' });
  event.clearAllListenersForTests();
  db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('accepts matching SSE before HTTP and returns persisted agent-scoped inventory without reports', async () => {
  const report = vi.spyOn(event, 'emitContainerReport');
  const reports = vi.spyOn(event, 'emitContainerReports');
  const pending = inventory.refresh('docker', 'local');
  expect(options.operationId).toMatch(/^[0-9a-f-]{36}$/);
  const incoming = remote();
  frame('added', incoming);
  expect(store.getContainerRaw('new')?.agent).toBe('edge');
  resolve(result([incoming]));
  const completed = await pending;
  expect(completed.context).toEqual({
    ...context(),
    source: { type: 'docker', name: 'local', agent: 'edge' },
  });
  expect(completed.containers.map(({ id }) => id)).toEqual(['new']);
  expect(report).not.toHaveBeenCalled();
  expect(reports).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(request).toHaveBeenCalledTimes(1);
});

test('ignores unrequested, mismatched, and late inventory frames', async () => {
  const arbitrary = {
    origin: 'inventory',
    operationId: 'arbitrary',
    source: { type: 'docker', name: 'local' },
  };
  frame('added', remote(), arbitrary);
  const pending = inventory.refresh('docker', 'local');
  frame('added', remote(), arbitrary);
  frame('added', remote(), { ...context(), source: { type: 'docker', name: 'other' } });
  resolve(result());
  await pending;
  frame('added', remote());
  expect(store.getContainersRaw()).toEqual([]);
});

test('repeated frames and HTTP do not overwrite concurrent scan results or runtime fields', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  const incoming = remote('known', { status: 'exited' });
  frame('updated', incoming);
  store.updateContainerFields('known', {
    status: 'restarting',
    sourceRepo: 'https://example.com/new-scan',
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
  frame('updated', incoming);
  resolve(result([incoming]));
  await pending;
  expect(store.getContainerRaw('known')).toMatchObject({
    status: 'restarting',
    sourceRepo: 'https://example.com/new-scan',
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
});

test('own rename remains authoritative across repeated SSE and HTTP without adopting concurrent fields', async () => {
  const previous = seed();
  const pending = inventory.refresh('docker', 'local');
  const renamed = remote('known', { name: 'renamed', status: 'exited' });
  frame('updated', renamed);
  expect(store.getContainerRaw('known')?.identityKey).not.toBe(previous.identityKey);
  store.updateContainerFields('known', { status: 'restarting' });
  frame('updated', renamed);
  resolve(result([renamed]));
  expect(await pending).toMatchObject({ authoritative: true, errors: [] });
  expect(store.getContainerRaw('known')).toMatchObject({ name: 'renamed', status: 'restarting' });
});

test('does not notify when a store update does not persist a row', async () => {
  seed('known', { status: 'running' });
  const onMutation = vi.fn();
  inventory = new AgentInventoryRefresh({
    agent: 'edge',
    isConnected: () => connected,
    request,
    onMutation,
  });
  vi.spyOn(store, 'updateContainerFields').mockReturnValue(undefined);
  const pending = inventory.refresh('docker', 'local');
  frame('updated', remote('known', { status: 'exited' }));
  resolve(result());
  expect((await pending).errors).toEqual([]);
  expect(onMutation).not.toHaveBeenCalled();
  expect(store.getContainerRaw('known')?.status).toBe('running');
});

test('confirmed removals precede recreation and retain controller policy', async () => {
  seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  const pending = inventory.refresh('docker', 'local');
  frame('removed', { id: 'old', replacementExpected: true });
  frame('removed', { id: 'old', replacementExpected: true });
  frame('added', remote('new'));
  resolve(result([remote('new')], { removedIds: ['old'] }));
  const completed = await pending;
  expect(store.getContainerRaw('old')).toBeUndefined();
  expect(store.getContainerRaw('new')?.updatePolicyOverrides?.snoozeUntil).toBe(
    '2027-01-01T00:00:00.000Z',
  );
  expect(completed.removedIds).toEqual(['old']);
});

test.each([
  ['HTTP', false],
  ['HTTP', true],
  ['SSE', false],
  ['SSE', true],
] as const)(
  '%s removal cleans up HA discovery only without a replacement (%s)',
  async (delivery, replacement) => {
    seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
    const publish = vi.fn();
    const hass = new Hass({
      client: { publish },
      configuration: { topic: 'topic', hass: { discovery: true, prefix: 'homeassistant' } },
      log,
      isContainerAllowed: () => true,
    });
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);
    const cleanup: Promise<void>[] = [];
    event.registerContainerRemoved((container) => {
      cleanup.push(hass.removeContainerSensor(container));
    });
    const pending = inventory.refresh('docker', 'local');
    if (delivery === 'SSE') {
      frame('removed', { id: 'old', replacementExpected: replacement });
      if (replacement) frame('added', remote('new'));
    }
    resolve(result(replacement ? [remote('new')] : [], { removedIds: ['old'] }));
    expect((await pending).removedIds).toEqual(['old']);
    await Promise.all(cleanup);
    const discoveryRemovals = publish.mock.calls.filter(
      ([topic, payload]) => topic.startsWith('homeassistant/update/') && payload === '',
    );
    expect(discoveryRemovals.length > 0).toBe(!replacement);
    // #1280: the replacement flag decides the HA cleanup and nothing else. A removal
    // with no replacement in this pass can still be a recreate whose new container
    // the agent has not listed yet, so the controller-set policy is retained too.
    if (!replacement) seed('new');
    expect(store.getContainerRaw('new')?.updatePolicy?.snoozeUntil).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  },
);

// #1280: an inventory pass can sample a recreate between the removal of the old
// container and the listing of its replacement, exactly like a watcher snapshot.
describe('removal without a replacement in the same pass (#1280)', () => {
  const policy = { snoozeUntil: '2027-01-01T00:00:00.000Z' };

  test.each([
    ['HTTP', false],
    ['HTTP', true],
    ['SSE', false],
    ['SSE', true],
  ] as const)(
    '%s removal asks the store to retain the policy only when no replacement is expected (%s)',
    async (delivery, replacement) => {
      seed('old', { updatePolicyOverrides: policy });
      const deleted = vi.spyOn(store, 'deleteContainer');
      const pending = inventory.refresh('docker', 'local');
      if (delivery === 'SSE') frame('removed', { id: 'old', replacementExpected: replacement });
      resolve(result(replacement ? [remote('new')] : [], { removedIds: ['old'] }));
      await pending;
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(deleted).toHaveBeenCalledWith('old', {
        replacementExpected: replacement,
        retainUpdatePolicy: !replacement,
        context: { ...context(), source: { type: 'docker', name: 'local', agent: 'edge' } },
      });
    },
  );

  test.each(['HTTP', 'SSE'] as const)(
    'hands the policy to the replacement a later %s pass reports',
    async (delivery) => {
      seed('old', { updatePolicyOverrides: policy });
      const removed = vi.fn();
      event.registerContainerRemoved(removed);
      const first = inventory.refresh('docker', 'local');
      if (delivery === 'SSE') frame('removed', { id: 'old', replacementExpected: false });
      resolve(result([], { removedIds: ['old'] }));
      await first;
      expect(store.getContainerRaw('old')).toBeUndefined();
      expect(removed.mock.calls[0][0].replacementExpected).toBe(false);

      const second = inventory.refresh('docker', 'local');
      if (delivery === 'SSE') frame('added', remote('new'));
      resolve(result([remote('new')]));
      expect(await second).toMatchObject({ authoritative: true, errors: [] });

      expect(store.getContainerRaw('new')?.updatePolicyOverrides).toEqual(policy);
      expect(store.getContainerRaw('new')?.updatePolicy).toEqual(policy);
      expect(store._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    },
  );

  test('does not hand the policy to a container with a different name', async () => {
    seed('old', { updatePolicyOverrides: policy });
    const first = inventory.refresh('docker', 'local');
    resolve(result([], { removedIds: ['old'] }));
    await first;

    const second = inventory.refresh('docker', 'local');
    resolve(result([remote('other', { name: 'redis' })]));
    await second;

    expect(store.getContainerRaw('other')?.updatePolicy).toBeUndefined();
  });

  // The pass either leaves the replacement out or lists it. Listing it flags the removal
  // as a replacement, which must still keep the HA discovery alive, but must not stash
  // a policy the stored replacement already took.
  test.each([
    ['HTTP', false],
    ['HTTP', true],
    ['SSE', false],
    ['SSE', true],
  ] as const)(
    'a late %s removal stashes nothing when the replacement is already stored (listed: %s)',
    async (delivery, listed) => {
      seed('old', { updatePolicyOverrides: policy });
      // The replacement reached the controller first, as a real-time dd:container-added,
      // and inherited the policy from its still-stored predecessor.
      seed('new');
      expect(store.getContainerRaw('new')?.updatePolicy).toEqual(policy);
      const removed = vi.fn();
      event.registerContainerRemoved(removed);

      const pending = inventory.refresh('docker', 'local');
      if (delivery === 'SSE') frame('removed', { id: 'old', replacementExpected: listed });
      resolve(result(listed ? [remote('new')] : [], { removedIds: ['old'] }));
      await pending;

      expect(store.getContainerRaw('old')).toBeUndefined();
      expect(store.getContainerRaw('new')?.updatePolicy).toEqual(policy);
      expect(store._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(removed.mock.calls[0][0].replacementExpected).toBe(listed);
    },
  );

  test('a cleared override stays cleared across the next recreate after a pass that listed the stored replacement', async () => {
    seed('old', { updatePolicyOverrides: policy });
    seed('new');
    const pending = inventory.refresh('docker', 'local');
    resolve(result([remote('new')], { removedIds: ['old'] }));
    await pending;

    // The user clears the override on the replacement, then the agent recreates it again.
    store.updateContainer(
      { ...store.getContainerRaw('new'), updatePolicy: undefined, updatePolicyOverrides: {} },
      { authoritativeEmptyOverrides: true },
    );
    expect(store.getContainerRaw('new')?.updatePolicy).toBeUndefined();
    store.deleteContainer('new', { retainUpdatePolicy: true });
    const recreated = seed('new2');

    expect(recreated.updatePolicy).toBeUndefined();
    expect(recreated.updatePolicyOverrides).toBeUndefined();
  });
});

test.each([undefined, 'true', 1])(
  'does not treat an untrusted replacement hint %j as true',
  async (replacementExpected) => {
    seed('old');
    const removed = vi.fn();
    event.registerContainerRemoved(removed);
    const pending = inventory.refresh('docker', 'local');
    frame('removed', { id: 'old', replacementExpected });
    resolve(result([], { removedIds: ['old'] }));
    await pending;
    expect(removed.mock.calls[0][0].replacementExpected).toBe(false);
  },
);

test.each([
  {},
  null,
  { authoritative: 'true' },
  { removedIds: [12] },
  { errors: [{ phase: 'unknown', message: 'secret' }] },
  { containers: [remote(), { id: 'invalid' }] },
  {
    context: {
      origin: 'inventory',
      operationId: 'wrong',
      source: { type: 'docker', name: 'local' },
    },
  },
])('validates the whole HTTP envelope before mutation: %j', async (override) => {
  const pending = inventory.refresh('docker', 'local');
  const failed = expect(pending).rejects.toMatchObject({ status: 500 });
  resolve(
    override === null
      ? null
      : Object.keys(override).length === 0
        ? {}
        : result([remote()], override),
  );
  await failed;
  expect(store.getContainersRaw()).toEqual([]);
});

test.each([{ agent: undefined }, { agent: 'other' }, { watcher: 'other' }])(
  'does not claim another owner %j',
  async (owner) => {
    seed('known', owner);
    const pending = inventory.refresh('docker', 'local');
    frame('updated', remote('known', { status: 'exited' }));
    frame('removed', { id: 'known' });
    resolve(result([remote('known', { status: 'exited' })]));
    const completed = await pending;
    expect(store.getContainerRaw('known')?.status).not.toBe('exited');
    expect(completed.authoritative).toBe(false);
  },
);

test('protects locally enumerated ids even before local persistence', async () => {
  recordControllerLocalEnumeration({ getId: () => 'docker.controller' }, ['new']);
  const pending = inventory.refresh('docker', 'local');
  frame('added', remote());
  resolve(result([remote()]));
  expect((await pending).authoritative).toBe(false);
  expect(store.getContainersRaw()).toEqual([]);
});

test('rejects source spoofing and malformed SSE while keeping the active operation', async () => {
  const pending = inventory.refresh('docker', 'local');
  frame('added', remote('new', { agent: 'other' }));
  frame('added', remote('new', { watcher: 'other' }));
  frame('added', { id: 'invalid' });
  inventory.handleEvent('dd:inventory-added', null);
  frame('removed', { id: 3 });
  resolve(result());
  await pending;
  expect(store.getContainersRaw()).toEqual([]);
});

test('newer operations invalidate older SSE and HTTP without discarding the new result', async () => {
  const first = inventory.refresh('docker', 'local');
  const firstContext = context();
  const firstResolve = resolve;
  const second = inventory.refresh('docker', 'local');
  frame('added', remote('stale'), firstContext);
  firstResolve({ ...result([remote('stale')]), context: firstContext });
  expect((await first).authoritative).toBe(false);
  frame('added', remote('fresh'));
  resolve(result([remote('fresh')]));
  expect((await second).containers.map(({ id }) => id)).toEqual(['fresh']);
  expect(store.getContainerRaw('stale')).toBeUndefined();
});

test.each(['abort', 'disconnect', 'invalidate', 'replacement'] as const)(
  'fences late writes after %s',
  async (reason) => {
    const cancellation = new AbortController();
    let current = true;
    const pending = inventory.refresh('docker', 'local', {
      signal: cancellation.signal,
      isCurrent: () => current,
    });
    if (reason === 'abort') cancellation.abort();
    if (reason === 'disconnect') connected = false;
    if (reason === 'invalidate') inventory.invalidate();
    if (reason === 'replacement') current = false;
    frame('added', remote());
    resolve(result([remote()]));
    expect((await pending).authoritative).toBe(false);
    expect(store.getContainersRaw()).toEqual([]);
  },
);

test('times out and fences subsequent native frames and HTTP', async () => {
  const pending = inventory.refresh('docker', 'local');
  const failed = expect(pending).rejects.toMatchObject({ status: 504 });
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  frame('added', remote());
  resolve(result([remote()]));
  await Promise.resolve();
  expect(store.getContainersRaw()).toEqual([]);
});

test('returns stale partial state when cancellation makes the transport reject', async () => {
  request.mockImplementation(
    (_type, _name, supplied) =>
      new Promise((_resolve, reject) => {
        supplied.signal.addEventListener('abort', () => reject(new Error('request cancelled')), {
          once: true,
        });
      }),
  );
  const cancellation = new AbortController();
  const pending = inventory.refresh('docker', 'local', { signal: cancellation.signal });
  cancellation.abort();
  await expect(pending).resolves.toMatchObject({ authoritative: false, containers: [] });
});

test('keeps last-known degraded records and never treats absence as confirmed removal', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  resolve(
    result([remote('known', { status: 'exited' })], {
      authoritative: false,
      errors: [{ phase: 'inspect', id: 'known', message: 'secret' }],
    }),
  );
  expect((await pending).errors[0].message).not.toContain('secret');
  expect(store.getContainerRaw('known')?.status).not.toBe('exited');
  const second = inventory.refresh('docker', 'local');
  resolve(result());
  expect((await second).containers.map(({ id }) => id)).toEqual(['known']);
});

test('accepts authoritative empty inventory with only confirmed removals', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  resolve(result([], { removedIds: ['known'] }));
  expect(await pending).toMatchObject({
    containers: [],
    removedIds: ['known'],
    authoritative: true,
  });
});

test('preserves an ordinary write made synchronously by an inventory-added subscriber', async () => {
  const pending = inventory.refresh('docker', 'local');
  event.registerContainerAdded((container, metadata) => {
    if (metadata?.origin === 'inventory')
      store.updateContainerFields(container.id, { status: 'restarting' });
  });
  frame('added', remote('new', { status: 'exited' }));
  resolve(result([remote('new', { status: 'exited' })]));
  await pending;
  expect(store.getContainerRaw('new')?.status).toBe('restarting');
});

test('merges fresh declarative policy while retaining concurrent controller overrides', async () => {
  seed('known', { updatePolicyDeclarative: { env: {}, label: {} } });
  const pending = inventory.refresh('docker', 'local', { operationId: 'controller-chosen' });
  expect(options.operationId).toBe('controller-chosen');
  store.updateContainerFields('known', {
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
  resolve(
    result([
      remote('known', { updatePolicyDeclarative: { env: {}, label: { maturityMode: 'mature' } } }),
    ]),
  );
  await pending;
  expect(store.getContainerRaw('known')?.updatePolicy).toMatchObject({
    maturityMode: 'mature',
    snoozeUntil: '2027-01-01T00:00:00.000Z',
  });
});

test('does not replace concurrent declarative policy', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  store.updateContainerFields('known', {
    updatePolicyDeclarative: { env: {}, label: { maturityMode: 'mature' } },
  });
  resolve(result([remote('known')]));
  await pending;
  expect(store.getContainerRaw('known')?.updatePolicyDeclarative?.label.maturityMode).toBe(
    'mature',
  );
});

test('keeps label-derived configuration coherent with labels changed by a concurrent scan', async () => {
  seed('known', { labels: { 'dd.tag.include': 'stable' }, includeTags: 'stable' });
  const pending = inventory.refresh('docker', 'local');
  store.updateContainerFields('known', {
    labels: { 'dd.tag.include': 'stable', 'dd.display.name': 'fresh' },
    displayName: 'fresh',
  });
  resolve(
    result([
      remote('known', {
        labels: { 'dd.tag.include': 'old' },
        includeTags: 'old',
        status: 'exited',
      }),
    ]),
  );
  await pending;
  expect(store.getContainerRaw('known')).toMatchObject({
    includeTags: 'stable',
    displayName: 'fresh',
    status: 'exited',
  });
});

test('continues after a per-target persistence failure', async () => {
  const pending = inventory.refresh('docker', 'local');
  const insert = vi.spyOn(store, 'insertContainer').mockImplementationOnce(() => {
    throw new Error('private-db-error');
  });
  resolve(result([remote('bad', { name: 'bad' }), remote('good', { name: 'good' })]));
  const completed = await pending;
  expect(completed.errors).toContainEqual({
    phase: 'persist',
    id: 'bad',
    message: 'Unable to save the observed inventory',
  });
  expect(store.getContainerRaw('good')).toBeDefined();
  expect(insert).toHaveBeenCalledTimes(2);
});

test.each(['image', 'rename', 'delete', 'new'] as const)(
  'does not overwrite a concurrent %s identity change',
  async (change) => {
    if (change !== 'new') seed();
    const pending = inventory.refresh('docker', 'local');
    if (change === 'image')
      store.updateContainerFields('known', {
        image: { ...store.getContainerRaw('known')!.image, id: 'changed-image' },
      });
    if (change === 'rename') store.updateContainerFields('known', { name: 'renamed' });
    if (change === 'delete') store.deleteContainer('known');
    if (change === 'new') seed();
    frame('removed', { id: 'known' });
    frame('updated', remote('known', { status: 'exited' }));
    resolve(result([remote('known', { status: 'exited' })]));
    const completed = await pending;
    expect(completed.authoritative).toBe(false);
    expect(store.getContainerRaw('known')?.status).not.toBe('exited');
  },
);

test('does not replace an unconfirmed same-name container', async () => {
  seed('old');
  const pending = inventory.refresh('docker', 'local');
  resolve(result([remote('new')]));
  expect((await pending).authoritative).toBe(false);
  expect(store.getContainerRaw('new')).toBeUndefined();
  expect(store.getContainerRaw('old')).toBeDefined();
});

test('stops remaining removals and inserts when a lifecycle subscriber invalidates the operation', async () => {
  seed('a', { name: 'a' });
  seed('b', { name: 'b' });
  const pending = inventory.refresh('docker', 'local');
  event.registerContainerRemoved(() => inventory.invalidate());
  resolve(result([remote('new')], { removedIds: ['a', 'b'] }));
  await pending;
  expect(store.getContainerRaw('a')).toBeUndefined();
  expect(store.getContainerRaw('b')).toBeDefined();
  expect(store.getContainerRaw('new')).toBeUndefined();
});

test('preserves all known rows on a global degraded read', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  resolve(
    result([], {
      removedIds: ['known'],
      authoritative: false,
      errors: [{ phase: 'enumerate', message: 'private-daemon-error' }],
    }),
  );
  expect((await pending).containers.map(({ id }) => id)).toEqual(['known']);
});

test('does not remove a target whose inspection failed', async () => {
  seed();
  const pending = inventory.refresh('docker', 'local');
  resolve(
    result([], {
      removedIds: ['known'],
      authoritative: false,
      errors: [{ phase: 'inspect', id: 'known', message: 'private' }],
    }),
  );
  expect((await pending).removedIds).toEqual([]);
  expect(store.getContainerRaw('known')).toBeDefined();
});

test('rejects disconnected requests before contacting the agent', async () => {
  connected = false;
  await expect(inventory.refresh('docker', 'local')).rejects.toMatchObject({
    status: 503,
    message: 'Agent is disconnected',
  });
  expect(request).not.toHaveBeenCalled();
});

test.each([
  { containers: [remote('duplicate'), remote('duplicate')] },
  { containers: [remote('both')], removedIds: ['both'] },
  { errors: [null] },
  { errors: [{ phase: 2, message: 'bad' }] },
  { errors: [{ phase: 'inspect', message: 2 }] },
  { errors: [{ phase: 'inspect', message: '', id: 2 }] },
  { removedIds: null },
  { errors: null },
  { containers: null },
])('rejects malformed or ambiguous HTTP result %j', async (override) => {
  const pending = inventory.refresh('docker', 'local');
  const failed = expect(pending).rejects.toMatchObject({ status: 500 });
  resolve(result([], override));
  await failed;
  expect(store.getContainersRaw()).toEqual([]);
});

test('ignores malformed or unrelated event envelopes', async () => {
  const pending = inventory.refresh('docker', 'local');
  for (const value of [
    {},
    { context: {} },
    { context: { source: {} } },
    { context: { source: { type: 'docker', name: 2 } } },
  ])
    inventory.handleEvent('dd:inventory-added', value);
  inventory.handleEvent('unknown', { context: context(), container: remote() });
  frame('removed', null);
  frame('added', remote(), { ...context(), origin: 'scan' });
  resolve(result());
  await pending;
  expect(store.getContainersRaw()).toEqual([]);
});

test('keeps simultaneous watcher operations source-scoped', async () => {
  const requests = new Map<
    string,
    { options: InventoryRefreshOptions; resolve: (value: unknown) => void }
  >();
  request.mockImplementation(
    (_type, name, supplied) =>
      new Promise((done) => requests.set(name, { options: supplied, resolve: done })),
  );
  const local = inventory.refresh('docker', 'local');
  const other = inventory.refresh('docker', 'other');
  for (const name of ['local', 'other']) {
    const active = requests.get(name)!;
    const metadata = {
      origin: 'inventory',
      operationId: active.options.operationId,
      source: { type: 'docker', name },
    };
    const container = remote(name, { watcher: name, name });
    inventory.handleEvent('dd:inventory-added', { context: metadata, container });
    active.resolve({
      context: metadata,
      containers: [container],
      removedIds: [],
      errors: [],
      authoritative: true,
    });
  }
  expect((await local).containers.map(({ id }) => id)).toEqual(['local']);
  expect((await other).containers.map(({ id }) => id)).toEqual(['other']);
});

describe('label-owned overrides (spec 7.5)', () => {
  beforeEach(() => {
    labelOverride.createCollections(db);
  });
  afterEach(() => {
    labelOverride.clearCollectionForTesting();
  });

  const override = (target: unknown, fields: Record<string, unknown>) =>
    store.mutateLabelOverrides(
      target as never,
      Object.entries(fields).map(([field, value]) => ({ field, op: 'set' as const, value })),
      'user:admin',
    );

  test('an agent report that matches its declared values neither patches nor overrides the override', async () => {
    const known = seed('known', { displayName: 'Sonarr' });
    override(known, { displayName: 'TV' });
    const spy = vi.spyOn(store, 'updateContainerFields');
    const pending = inventory.refresh('docker', 'local');
    const incoming = remote('known', { displayName: 'Sonarr', status: 'exited' });
    frame('updated', incoming);
    resolve(result([incoming]));
    await pending;

    expect(spy.mock.calls.flatMap(([, patch]) => Object.keys(patch))).not.toContain('displayName');

    expect(store.getContainerRaw('known')).toMatchObject({ displayName: 'TV', status: 'exited' });
    expect(store.getContainerRaw('known')?.labelOwned?.declared.displayName).toBe('Sonarr');
  });

  test('a changed declared value moves the declared layer and leaves the override effective', async () => {
    const known = seed('known', { displayName: 'Sonarr' });
    override(known, { displayName: 'TV' });
    const spy = vi.spyOn(store, 'updateContainerFields');
    const pending = inventory.refresh('docker', 'local');
    const incoming = remote('known', { displayName: 'Sonarr v2' });
    frame('updated', incoming);
    // A repeat must still see the stored layer as unchanged since the baseline.
    frame('updated', incoming);
    resolve(result([incoming]));
    await pending;

    expect(store.getContainerRaw('known')).toMatchObject({ displayName: 'TV' });
    expect(store.getContainerRaw('known')?.labelOwned?.declared.displayName).toBe('Sonarr v2');
    expect(spy.mock.calls.every(([, , , options]) => options?.labelOwned === 'declared')).toBe(
      true,
    );
  });

  test('state an agent sends is dropped, on insert and on update', async () => {
    const forged = {
      v: 1,
      declared: { displayName: 'forged' },
      declaredSources: {},
      sources: {},
    };
    const pending = inventory.refresh('docker', 'local');
    const added = remote('new', { labelOwned: forged, dependsOnSource: 'override' });
    frame('added', added);
    resolve(result([added]));
    await pending;
    expect(store.getContainerRaw('new')).not.toHaveProperty('labelOwned');
    expect(store.getContainerRaw('new')?.dependsOnSource).toBeUndefined();

    const next = inventory.refresh('docker', 'local');
    const updated = remote('new', { labelOwned: forged, status: 'exited' });
    frame('updated', updated);
    resolve(result([updated]));
    await next;
    expect(store.getContainerRaw('new')).toMatchObject({ status: 'exited' });
    expect(store.getContainerRaw('new')).not.toHaveProperty('labelOwned');
  });
});

describe('agent response validation', () => {
  test.each(['store', 'enumerate', 'inspect', 'labels', 'image', 'ownership', 'stale', 'persist'])(
    'accepts an agent error in the %s phase',
    async (phase) => {
      const pending = inventory.refresh('docker', 'local');
      resolve(result([], { authoritative: false, errors: [{ phase, message: 'detail' }] }));
      const completed = await pending;
      expect(completed.errors.map((error) => error.phase)).toEqual([phase]);
      expect(completed.authoritative).toBe(false);
    },
  );

  test.each([
    ['another source type', { type: 'other', name: 'local' }],
    ['another source name', { type: 'docker', name: 'other' }],
    ['an agent of its own', { type: 'docker', name: 'local', agent: 'other' }],
  ])('refuses a response whose context names %s', async (_label, source) => {
    seed();
    const pending = inventory.refresh('docker', 'local');
    const failed = expect(pending).rejects.toMatchObject({
      status: 500,
      message: 'Invalid agent inventory response',
    });
    resolve(
      result([remote('new', { name: 'other-service' })], {
        context: { ...context(), source },
        removedIds: ['known'],
      }),
    );
    await failed;
    expect(store.getContainersRaw().map(({ id }) => id)).toEqual(['known']);
  });

  test('refuses a response that lists an empty removed id', async () => {
    const pending = inventory.refresh('docker', 'local');
    const failed = expect(pending).rejects.toMatchObject({ status: 500 });
    resolve(result([remote()], { removedIds: [''] }));
    await failed;
    expect(store.getContainersRaw()).toEqual([]);
  });

  test('accepts a container reported with an empty agent name', async () => {
    const pending = inventory.refresh('docker', 'local');
    resolve(result([remote('new', { agent: '' })]));
    expect((await pending).errors).toEqual([]);
    expect(store.getContainerRaw('new')?.agent).toBe('edge');
  });

  test('keeps a response the agent marked partial non-authoritative', async () => {
    const pending = inventory.refresh('docker', 'local');
    resolve(result([], { authoritative: false }));
    expect(await pending).toMatchObject({ authoritative: false, errors: [] });
  });

  test('applies the rest of a response when an error names one container', async () => {
    seed('gone', { name: 'gone' });
    const pending = inventory.refresh('docker', 'local');
    resolve(
      result([remote('good', { name: 'good' })], {
        removedIds: ['gone'],
        authoritative: false,
        errors: [{ phase: 'inspect', id: 'bad', message: 'detail' }],
      }),
    );
    await pending;
    expect(store.getContainerRaw('good')).toBeDefined();
    expect(store.getContainerRaw('gone')).toBeUndefined();
  });
});

const ownershipError = (id: string) => ({
  phase: 'ownership',
  id,
  message: 'Container identity or ownership changed',
});

describe('ownership of stored containers', () => {
  // A container stored after the refresh started has nothing to be compared with.
  test.each(['removal', 'update'])(
    'leaves a container stored after the refresh started alone on %s',
    async (change) => {
      const pending = inventory.refresh('docker', 'local');
      seed('known', { status: 'running' });
      resolve(
        change === 'removal'
          ? result([], { removedIds: ['known'] })
          : result([remote('known', { status: 'exited' })]),
      );
      const completed = await pending;
      expect(completed.errors).toEqual([ownershipError('known')]);
      expect(completed.removedIds).toEqual([]);
      expect(completed.authoritative).toBe(false);
      expect(store.getContainerRaw('known')?.status).toBe('running');
    },
  );

  // The identity key joins agent, watcher and name with "::", so two owners can share
  // one. Only the stored agent and watcher tell them apart.
  describe.each([
    ['another agent', 'local::service', { agent: 'edge::local', watcher: 'local' }],
    ['another watcher', 'extra::service', { agent: 'edge', watcher: 'local::extra' }],
  ])('a row taken over by %s under the same identity key', (_label, name, owner) => {
    test.each(['removal', 'update'])('is left alone on %s', async (change) => {
      const previous = seed('known', { name, status: 'running' });
      const pending = inventory.refresh('docker', 'local');
      store.deleteContainer('known');
      const successor = seed('known', { ...owner, name: 'service', status: 'running' });
      expect(successor.identityKey).toBe(previous.identityKey);
      resolve(
        change === 'removal'
          ? result([], { removedIds: ['known'] })
          : result([remote('known', { name, status: 'exited' })]),
      );
      const completed = await pending;
      expect(completed.errors).toEqual([ownershipError('known')]);
      expect(completed.removedIds).toEqual([]);
      expect(store.getContainerRaw('known')).toMatchObject({ ...owner, status: 'running' });
    });
  });

  test('refuses an update that moves a container id to another image', async () => {
    const previous = seed('known', { status: 'running' });
    const pending = inventory.refresh('docker', 'local');
    resolve(
      result([
        remote('known', { status: 'exited', image: { ...remote().image, id: 'other-image' } }),
      ]),
    );
    expect((await pending).errors).toEqual([ownershipError('known')]);
    expect(store.getContainerRaw('known')).toMatchObject({
      status: 'running',
      image: { id: previous.image.id },
    });
  });

  test('ignores a removal for a container the store does not hold', async () => {
    const pending = inventory.refresh('docker', 'local');
    resolve(result([], { removedIds: ['never-stored'] }));
    expect(await pending).toMatchObject({ authoritative: true, errors: [], removedIds: [] });
  });
});

describe('failure reports and store writes', () => {
  test('reports one failure once however often it recurs', async () => {
    const pending = inventory.refresh('docker', 'local');
    seed();
    frame('removed', { id: 'known' });
    frame('removed', { id: 'known' });
    resolve(result([], { removedIds: ['known'] }));
    expect((await pending).errors).toEqual([ownershipError('known')]);
  });

  test('reports every container that failed', async () => {
    const pending = inventory.refresh('docker', 'local');
    seed('a', { name: 'a' });
    seed('b', { name: 'b' });
    resolve(result([], { removedIds: ['a', 'b'] }));
    expect((await pending).errors).toEqual([ownershipError('a'), ownershipError('b')]);
  });

  test('reports both kinds of failure for one container', async () => {
    recordControllerLocalEnumeration({ getId: () => 'docker.controller' }, ['new']);
    const pending = inventory.refresh('docker', 'local');
    frame('added', remote());
    forgetControllerLocalEnumeration({ getId: () => 'docker.controller' });
    vi.spyOn(store, 'insertContainer').mockImplementationOnce(() => {
      throw new Error('private-db-error');
    });
    resolve(result([remote()]));
    expect((await pending).errors.map(({ phase, id }) => ({ phase, id }))).toEqual([
      { phase: 'ownership', id: 'new' },
      { phase: 'persist', id: 'new' },
    ]);
  });

  test('does not write to the store when the report matches the stored container', async () => {
    seed();
    const update = vi.spyOn(store, 'updateContainerFields');
    const pending = inventory.refresh('docker', 'local');
    resolve(result([remote('known')]));
    expect(await pending).toMatchObject({ authoritative: true, errors: [] });
    expect(update).not.toHaveBeenCalled();
  });

  test('still takes name, health and details when a concurrent scan changed the labels', async () => {
    const details = { ports: [], volumes: [], env: [] };
    seed('known', { labels: { a: '1' }, health: 'healthy', details, includeTags: 'stable' });
    const pending = inventory.refresh('docker', 'local');
    store.updateContainerFields('known', { labels: { a: '2' } });
    resolve(
      result([
        remote('known', {
          name: 'renamed',
          health: 'unhealthy',
          details: { ...details, ports: ['80/tcp'] },
          includeTags: 'newer',
        }),
      ]),
    );
    await pending;
    expect(store.getContainerRaw('known')).toMatchObject({
      name: 'renamed',
      health: 'unhealthy',
      details: { ports: ['80/tcp'] },
      includeTags: 'stable',
    });
  });
});

describe('superseded refreshes', () => {
  test('does not carry the errors of a superseded response into its result', async () => {
    let current = true;
    const pending = inventory.refresh('docker', 'local', { isCurrent: () => current });
    current = false;
    resolve(result([], { errors: [{ phase: 'inspect', id: 'known', message: 'detail' }] }));
    expect((await pending).errors.map(({ phase }) => phase)).toEqual(['stale']);
  });

  test.each(['response', 'transport failure'])(
    'stays non-authoritative when a %s finds it superseded, even if the check then recovers',
    async (outcome) => {
      let reject!: (error: Error) => void;
      request.mockImplementationOnce((_type, _name, supplied) => {
        options = supplied;
        return new Promise((done, fail) => {
          resolve = done;
          reject = fail;
        });
      });
      let lapses = 0;
      const pending = inventory.refresh('docker', 'local', { isCurrent: () => lapses-- <= 0 });
      lapses = 1;
      if (outcome === 'response') resolve(result());
      else reject(new Error('connection lost'));
      expect((await pending).authoritative).toBe(false);
    },
  );

  test('lets only the latest refresh write when one starts while another is cancelled', async () => {
    const calls: { options: InventoryRefreshOptions; resolve: (value: unknown) => void }[] = [];
    let nested: ReturnType<AgentInventoryRefresh['refresh']> | undefined;
    request.mockImplementation((_type, _name, supplied) => {
      if (calls.length === 0) {
        supplied.signal.addEventListener(
          'abort',
          () => {
            nested = inventory.refresh('docker', 'local');
          },
          { once: true },
        );
      }
      return new Promise((done) => calls.push({ options: supplied, resolve: done }));
    });
    const first = inventory.refresh('docker', 'local');
    // Cancelling the first starts the nested refresh before this one registers itself.
    const second = inventory.refresh('docker', 'local');
    const answer = (index: number, containers: unknown[]) => {
      options = calls[index].options;
      calls[index].resolve(result(containers));
    };

    answer(1, [remote()]);
    expect((await nested!).authoritative).toBe(false);
    expect(store.getContainersRaw()).toEqual([]);

    answer(0, []);
    answer(2, []);
    await Promise.all([first, second]);
  });
});
