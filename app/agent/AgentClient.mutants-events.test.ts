/**
 * The event half of AgentClient: timers, the SSE stream, lifecycle events, update operations and
 * remote triggers. Runs against the real container, update-operation and audit stores on an
 * in-memory database, so what is asserted is what the controller actually keeps.
 */
import { verify as cryptoVerify, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

vi.mock('axios');

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => mockLog, info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../store/index.js', () => ({
  getConfiguration: vi.fn(() => ({ path: '/validated/store', file: 'dd.json' })),
}));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
  emitContainerStateAlert: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSecurityScanCycleComplete: vi.fn().mockResolvedValue(undefined),
  emitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
  emitContainerAdded: vi.fn(),
  emitContainerUpdated: vi.fn(),
  emitContainerRemoved: vi.fn(),
  emitContainerHealthStatusChange: vi.fn().mockResolvedValue(undefined),
  emitContainerHealthTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../maturity/gate-watch.js', () => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
  registerComponent: vi.fn().mockResolvedValue(undefined),
  getState: vi.fn(() => ({
    trigger: {},
    watcher: {},
    registry: {},
    authentication: {},
    agent: {},
  })),
}));
vi.mock('./portwing-audience.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portwing-audience.js')>()),
  getAudiencePinStore: () => ({ get: () => undefined, set: vi.fn() }),
}));
vi.mock('./standard-key-rotation.js', () => ({
  StandardKeyRotation: class {
    hasPending = true;
    identity = {};
  },
}));

import * as event from '../event/index.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import { createContainerFixture } from '../test/helpers.js';
import { AGENT_SSE_IDLE_TIMEOUT_MS, AgentClient } from './AgentClient.js';
import { buildCanonicalMessage, EMPTY_BODY_SHA256_HEX } from './ed25519-signer.js';
import { CAPABILITY_UPDATE_DIGEST } from './portwing-update-digest.js';

const AGENT = 'a1';
const MIB = 1024 * 1024;
/** The most unprocessed event text the controller holds for one agent stream. */
const EVENT_LIMIT_BYTES = 16 * MIB;
const HEARTBEAT = Buffer.from(': heartbeat\n\n');
const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;
const signingPair = generateKeyPairSync('ed25519');
const ed25519Config = {
  host: 'localhost',
  port: 3001,
  secret: '',
  authmode: 'ed25519' as const,
  signingkeyid: 'key-1',
  signingkey: signingPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
};

let db: Database;
let client: AgentClient;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(axios).mockReset();
  vi.mocked(axios.get).mockReset();
  vi.mocked(axios.post).mockReset().mockResolvedValue({ data: {} });
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
  storeContainer._resetContainerStoreStateForTests();
  updateOperationStore.createCollections(db);
  auditStore.createCollections(db);
  vi.useFakeTimers();
  client = new AgentClient(AGENT, { host: 'localhost', port: 3001, secret: '' });
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
});

function seed(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return storeContainer.insertContainer(
    createContainerFixture({ id, name, watcher: 'local', agent: AGENT, ...overrides }),
  );
}

function imageTagged(value: string) {
  const { image } = createContainerFixture();
  return { ...image, tag: { ...image.tag, value } };
}

function insertRow(overrides: Record<string, unknown> = {}) {
  return updateOperationStore.insertOperation({
    id: 'op1',
    kind: 'container-update',
    containerName: 'web',
    agent: AGENT,
    status: 'in-progress',
    phase: 'pulling',
    ...overrides,
  } as never);
}

const row = (id = 'op1') => updateOperationStore.getOperationById(id);

function progress(overrides: Record<string, unknown> = {}) {
  return client.handleEvent('dd:update-operation-changed', {
    operationId: 'op1',
    containerName: 'web',
    status: 'in-progress',
    ...overrides,
  });
}

function batchPayload(items: unknown[]) {
  return { batchId: 'b1', total: 1, succeeded: 1, failed: 0, durationMs: 5, items };
}

/** A function carrying event fields: has every property a payload check reads, but is no object. */
function callableWith(fields: Record<string, unknown>) {
  const callable = () => {};
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(callable, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return callable;
}

const flush = () => vi.advanceTimersByTimeAsync(0);

function newStream() {
  return Object.assign(new EventEmitter(), { destroy: vi.fn() });
}

async function openStream<T extends EventEmitter>(stream: T): Promise<T> {
  vi.mocked(axios as never as () => Promise<unknown>).mockResolvedValueOnce({ data: stream });
  client.startSse();
  await flush();
  return stream;
}

function sse(type: string, data: unknown) {
  return Buffer.from(`data: ${JSON.stringify({ type, data })}\n\n`);
}

/** A complete SSE comment event of about `bytes` bytes. */
function comment(bytes: number) {
  return Buffer.from(`:${'x'.repeat(bytes)}\n\n`);
}

function containerEvent(id: string) {
  return sse(
    'dd:container-added',
    createContainerFixture({ id, name: `app-${id}`, watcher: 'local' }),
  );
}

describe('stream teardown and timers', () => {
  test('stop() leaves no timer behind', async () => {
    const stream = await openStream(newStream());
    stream.emit('data', HEARTBEAT);
    client.scheduleStatsChangedPublic();

    client.stop();

    expect(vi.getTimerCount()).toBe(0);
  });

  test('the debounced stats event fires and does not hold the process open', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    client.scheduleStatsChangedPublic();

    const timer = setTimeoutSpy.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(event.emitAgentStatsChanged).toHaveBeenCalledExactlyOnceWith({ agentName: AGENT });
  });

  test.each([
    ['a stream that cannot be destroyed', () => new EventEmitter()],
    ['no body at all', () => undefined],
  ])('a response that lands after stop() with %s is dropped quietly', async (_label, body) => {
    vi.mocked(axios as never as () => Promise<unknown>).mockResolvedValueOnce({ data: body() });
    client.startSse();
    client.stop();

    await flush();

    expect(mockLog.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('startSse() after stop() sends nothing, signature check included', async () => {
    const signed = new AgentClient(AGENT, ed25519Config);
    vi.mocked(axios.get).mockResolvedValue({ status: 404, data: '' });
    signed.stop();

    signed.startSse();
    await flush();

    expect(axios.get).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test('a failed pending key rotation is reported and the stream still opens', async () => {
    const rotating = new AgentClient(AGENT, { ...ed25519Config, rotationdir: '/rotation' });
    vi.spyOn(rotating, 'rotateSigningKey').mockRejectedValue(new Error('offline'));
    vi.mocked(axios.get).mockResolvedValue({ status: 404, data: '' });
    vi.mocked(axios as never as () => Promise<unknown>).mockResolvedValue({ data: newStream() });

    rotating.startSse();
    await flush();

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('rotation'));
    expect(axios).toHaveBeenCalledOnce();
    rotating.stop();
  });
});

describe('the event stream', () => {
  test('a carriage return inside a line does not make it a heartbeat', async () => {
    const stream = await openStream(newStream());

    stream.emit('data', Buffer.from(': heart\rbeat\n\n'));
    await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS * 2);

    expect(stream.destroy).not.toHaveBeenCalled();
  });

  test('the idle warning says how long the agent was silent', async () => {
    const stream = await openStream(newStream());

    stream.emit('data', HEARTBEAT);
    await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS);

    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining(` for ${AGENT_SSE_IDLE_TIMEOUT_MS / 1000}s`),
    );
  });

  test('an empty chunk does not count as a sign of life', async () => {
    const stream = await openStream(newStream());
    stream.emit('data', HEARTBEAT);
    await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS - 1);

    stream.emit('data', Buffer.alloc(0));
    await vi.advanceTimersByTimeAsync(1);

    expect(stream.destroy).toHaveBeenCalledOnce();
  });

  test('overflow on a stream that cannot be destroyed still reconnects', async () => {
    const stream = await openStream(new EventEmitter());
    vi.mocked(axios as never as () => Promise<unknown>).mockResolvedValue({ data: newStream() });

    expect(() => stream.emit('data', Buffer.alloc(EVENT_LIMIT_BYTES + 1, 'a'))).not.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(axios).toHaveBeenCalledTimes(2);
  });

  test('a retired stream cannot disturb the one that replaced it', async () => {
    const retired = await openStream(newStream());
    retired.emit('end');
    const current = newStream();
    vi.mocked(axios as never as () => Promise<unknown>).mockResolvedValue({ data: current });
    await vi.advanceTimersByTimeAsync(1_000);

    retired.emit('data', HEARTBEAT);
    await vi.advanceTimersByTimeAsync(AGENT_SSE_IDLE_TIMEOUT_MS * 2);
    current.emit('data', containerEvent('c1'));
    await flush();

    expect(axios).toHaveBeenCalledTimes(2);
    expect(storeContainer.getContainer('c1')).toBeDefined();
  });

  test('data still queued when the stream ends is dropped', async () => {
    const stream = await openStream(newStream());

    stream.emit('data', containerEvent('c1'));
    stream.emit('end');
    await flush();

    expect(storeContainer.getContainer('c1')).toBeUndefined();
  });

  test('accepts exactly the limit, counted in bytes, and not one byte more', async () => {
    const stream = await openStream(newStream());

    stream.emit('data', Buffer.from('é'.repeat(EVENT_LIMIT_BYTES / 2)));
    await flush();
    expect(stream.destroy).not.toHaveBeenCalled();

    stream.emit('data', Buffer.from('a'));
    expect(stream.destroy).toHaveBeenCalledOnce();
  });

  test('chunks waiting behind a slow handler count against the limit', async () => {
    const stream = await openStream(newStream());
    vi.spyOn(client, 'handleEvent').mockReturnValue(new Promise(() => {}));
    stream.emit('data', sse('dd:slow', {}));
    await flush();

    stream.emit('data', comment(9 * MIB));
    expect(stream.destroy).not.toHaveBeenCalled();
    stream.emit('data', comment(9 * MIB));

    expect(stream.destroy).toHaveBeenCalledOnce();
  });

  test('processing one chunk does not forget the others still waiting', async () => {
    const stream = await openStream(newStream());
    const releases: Array<() => void> = [];
    vi.spyOn(client, 'handleEvent').mockImplementation(
      () => new Promise<void>((resolve) => releases.push(resolve)),
    );
    stream.emit('data', sse('dd:slow', 1));
    await flush();
    stream.emit('data', sse('dd:slow', 2));
    stream.emit('data', comment(9 * MIB));

    releases[0]();
    await flush();
    expect(releases).toHaveLength(2);
    stream.emit('data', comment(9 * MIB));

    expect(stream.destroy).toHaveBeenCalledOnce();
  });

  test('processed chunks stop counting against the limit', async () => {
    const stream = await openStream(newStream());

    stream.emit('data', comment(9 * MIB));
    await flush();
    stream.emit('data', comment(9 * MIB));
    await flush();

    expect(stream.destroy).not.toHaveBeenCalled();
  });
});

describe('container events', () => {
  test.each([
    ['another agent', 'other-agent', 'other-agent'],
    ['the controller', undefined, 'controller'],
  ])(
    'refuses a change to a container held by %s and names the holder',
    async (_l, agent, named) => {
      seed('c1', 'web', { agent });

      await client.handleEvent(
        'dd:container-updated',
        createContainerFixture({ id: 'c1', name: 'renamed', watcher: 'local' }),
      );

      expect(storeContainer.getContainer('c1')?.name).toBe('web');
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`c1.*${named}$`)));
    },
  );

  test.each([
    ['another watcher', 'elsewhere'],
    ['no watcher', undefined],
  ])('refuses an update that reports %s', async (_label, watcher) => {
    seed('c1', 'web');

    await client.handleEvent(
      'dd:container-updated',
      createContainerFixture({ id: 'c1', name: 'renamed', watcher }),
    );

    expect(storeContainer.getContainer('c1')).toMatchObject({ name: 'web', watcher: 'local' });
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('c1'));
  });

  test('ignores a container with an empty id', async () => {
    await client.handleEvent(
      'dd:container-added',
      createContainerFixture({ id: '', name: 'web', watcher: 'local' }),
    );

    expect(storeContainer.getContainers()).toEqual([]);
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(/upsert.*a1/));
  });

  test.each([
    ['dd:container-added', 'upsert', undefined],
    ['dd:container-removed', 'remove', 'text'],
  ])('reports an unusable %s payload', async (name, operation, data) => {
    await client.handleEvent(name, data);

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringMatching(`${operation}.*a1`));
  });

  test('does not ingest a payload that is not an object', async () => {
    await client.handleEvent(
      'dd:container-added',
      callableWith(createContainerFixture({ id: 'c1', name: 'web', watcher: 'local' })),
    );

    expect(storeContainer.getContainers()).toEqual([]);
    expect(event.emitContainerReport).not.toHaveBeenCalled();
  });

  test('keeps the container and says so when its controller watcher is unavailable', async () => {
    await client.handleComponentSync(
      [
        {
          type: 'docker',
          name: 'local',
          configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
        },
      ],
      [],
    );

    await client.handleEvent(
      'dd:container-added',
      createContainerFixture({ id: 'c1', name: 'web', watcher: 'local' }),
    );

    expect(storeContainer.getContainer('c1')).toBeDefined();
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringMatching(/a1\.docker\.local is unavailable/),
    );
  });

  test('an empty edge sync keeps what is stored', async () => {
    seed('c1', 'web');

    await client.handleContainerSync([]);

    expect(storeContainer.getContainer('c1')).toBeDefined();
  });

  test('an empty watch before the first connect warns about nothing', async () => {
    seed('c1', 'web');
    vi.mocked(axios.post).mockResolvedValue({ data: [] });

    await client.watch('docker', 'local');

    expect(storeContainer.getContainer('c1')).toBeDefined();
    expect(mockLog.warn).not.toHaveBeenCalled();
  });
});

describe('update operations', () => {
  test.each([['failed'], ['skipped-dependency']])(
    'keeps the reason a %s operation-changed event gives',
    async (status) => {
      seed('c1', 'web');
      insertRow({ container: createContainerFixture({ id: 'c1', name: 'web', agent: AGENT }) });

      await progress({ status, lastError: 'would be killed' });

      expect(row()).toMatchObject({ status, lastError: 'would be killed' });
    },
  );

  test('files an event that names no container id against the container of that name', async () => {
    seed('c1', 'web');

    await progress();

    expect(row('agent-a1-op1')).toMatchObject({ container: { id: 'c1' }, watcher: 'local' });
  });

  test('ignores a container id that belongs to a differently named container', async () => {
    seed('web-id', 'web');
    seed('db-id', 'db');

    await progress({ containerId: 'db-id' });

    expect(row('agent-a1-op1')?.container?.id).toBe('web-id');
  });

  test('drops an event whose trigger name cannot be qualified', async () => {
    seed('c1', 'web');

    await progress({ triggerName: 'other.docker.update' });

    expect(row('agent-a1-op1')).toBeUndefined();
  });

  test('keeps the trigger name the row already has', async () => {
    insertRow({ triggerName: 'docker.prod' });

    await progress({ triggerName: 'compose.other', phase: 'recreate-old' });

    expect(row()?.triggerName).toBe('docker.prod');
  });

  test('a progress event without versions, watcher or snapshot keeps the stored ones', async () => {
    insertRow({ watcher: 'local', fromVersion: '1', toVersion: '2' });

    await progress();

    expect(row()).toMatchObject({ watcher: 'local', fromVersion: '1', toVersion: '2' });
  });

  test.each([
    ['without a snapshot', undefined],
    ['with its own snapshot', { id: 'c1', name: 'web', watcher: 'local' }],
  ])('a progress event for a row %s cannot attach another workload', async (_label, own) => {
    seed('c1', 'web');
    insertRow(own ? { container: createContainerFixture({ ...own, agent: AGENT }) } : {});
    const before = row();

    await progress({
      phase: 'health-gate',
      container: { id: 'zzz', name: 'victim', watcher: 'elsewhere' },
    });

    expect(row()).toEqual(before);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Ignoring dd:update-operation-changed from agent a1: web is not one of its containers',
    );
  });

  test('a progress event fills in a missing snapshot and watcher', async () => {
    insertRow();

    await progress({ container: { id: 'c1', name: 'web', watcher: 'local' } });

    expect(row()).toMatchObject({
      watcher: 'local',
      container: { id: 'c1', name: 'web', agent: AGENT },
    });
  });

  test.each([
    ['no snapshot', {}],
    ['a newer snapshot', { container: { id: 'c2', name: 'web', watcher: 'local' } }],
  ])('a progress event with %s keeps the stored snapshot', async (_label, extra) => {
    seed('c1', 'web', { image: imageTagged('new') });
    insertRow({ container: seedSnapshot() });

    await progress(extra);

    expect(row()?.container).toMatchObject({ id: 'c1', image: { tag: { value: 'old' } } });
  });

  test('a terminal event without versions or snapshot keeps the stored ones, replay included', async () => {
    seed('c1', 'web', { image: imageTagged('new') });
    insertRow({
      containerName: 'local_web',
      fromVersion: '1',
      toVersion: '2',
      container: seedSnapshot(),
    });
    const applied = { operationId: 'op1', containerName: 'local_web' };

    await client.handleEvent('dd:update-applied', applied);
    await client.handleEvent('dd:update-applied', applied);

    expect(row()).toMatchObject({
      status: 'succeeded',
      fromVersion: '1',
      toVersion: '2',
      container: { image: { tag: { value: 'old' } } },
    });
    expect(event.emitContainerUpdateApplied).toHaveBeenCalledOnce();
  });

  test('never changes a row held by another workload under the scoped id, and names it', async () => {
    seed('c1', 'web');
    insertRow({ id: 'agent-a1-op1', containerName: 'other' });

    await client.handleEvent('dd:update-failed', {
      operationId: 'op1',
      containerName: 'local_web',
      error: 'boom',
    });

    expect(row('agent-a1-op1')).toMatchObject({ status: 'in-progress', containerName: 'other' });
    expect(row('agent-a1-op1')?.container).toBeUndefined();
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('agent-a1-op1'));
  });
});

function seedSnapshot() {
  return createContainerFixture({
    id: 'c1',
    name: 'web',
    watcher: 'local',
    agent: AGENT,
    image: imageTagged('old'),
  });
}

describe('staged updates', () => {
  const staged = { status: 'succeeded', phase: 'staged' };
  const audits = () => auditStore.getAuditEntries({}).entries;

  test('audits every staged operation', async () => {
    seed('c1', 'web');

    await progress(staged);
    await progress({ ...staged, operationId: 'op2' });

    expect(audits().filter((entry) => entry.action === 'update-staged')).toHaveLength(2);
  });

  test('audits a staged operation whose container has left the store', async () => {
    insertRow({ container: seedSnapshot() });

    await progress(staged);

    expect(audits()).toMatchObject([{ action: 'update-staged', containerName: 'web' }]);
  });

  test.each([
    ['replaced the container', { status: 'succeeded', phase: 'succeeded' }],
    ['failed while staging', { status: 'failed', phase: 'staged' }],
  ])('records no staged audit for an update that %s', async (_label, outcome) => {
    seed('c1', 'web');

    await progress(outcome);

    expect(audits()).toEqual([]);
  });

  test('still finishes the operation and warns when the audit cannot be written', async () => {
    seed('c1', 'web');
    db.exec('DROP TABLE audit');

    await progress(staged);

    expect(row('agent-a1-op1')?.status).toBe('succeeded');
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('audit'));
  });
});

describe('refused lifecycle events', () => {
  const failed = { containerName: 'local_web', error: 'boom' };
  const change = { operationId: 'op1', status: 'in-progress' };

  test.each([
    ['dd:update-applied', { containerName: 'local_web', containerId: 'theirs' }],
    ['dd:update-failed', { ...failed, containerId: 'theirs' }],
    ['dd:update-operation-changed', { ...change, containerName: 'web', containerId: 'theirs' }],
    [
      'dd:batch-update-completed',
      batchPayload([
        { operationId: 'op1', containerName: 'web', status: 'succeeded', containerId: 'theirs' },
      ]),
    ],
    ['dd:update-applied', 'local_nobody'],
    ['dd:update-applied', { containerName: 'local_nobody' }],
    ['dd:update-failed', { containerName: 'local_nobody', error: 'boom' }],
    ['dd:update-operation-changed', { ...change, containerName: 'nobody' }],
  ])('the warning for a refused %s names the event (%j)', async (name, data) => {
    seed('c1', 'web');
    seed('theirs', 'db', { agent: 'other-agent' });

    await client.handleEvent(name, data);

    expect(mockLog.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(name));
  });

  test('an empty update-applied name is ignored without a warning', async () => {
    await client.handleEvent('dd:update-applied', '');

    expect(mockLog.warn).not.toHaveBeenCalled();
    expect(event.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });
});

describe('payloads that are not objects', () => {
  const item = { operationId: 'op1', containerName: 'web', status: 'succeeded' };
  const alert = { containerName: 'web', details: 'found' };

  test.each([
    [
      'dd:update-failed',
      callableWith({ containerName: 'local_web', error: 'boom' }),
      () => event.emitContainerUpdateFailed,
    ],
    [
      'dd:batch-update-completed',
      callableWith(batchPayload([item])),
      () => event.emitBatchUpdateCompleted,
    ],
    [
      'dd:batch-update-completed',
      batchPayload([callableWith(item)]),
      () => event.emitBatchUpdateCompleted,
    ],
    ['dd:security-alert', callableWith(alert), () => event.emitSecurityAlert],
    [
      'dd:security-scan-cycle-complete',
      callableWith({ cycleId: 'cy', scannedCount: 1 }),
      () => event.emitSecurityScanCycleComplete,
    ],
  ])('%s emits nothing', async (name, data, emitter) => {
    seed('c1', 'web');

    await client.handleEvent(name, data);

    expect(emitter()).not.toHaveBeenCalled();
  });

  test('an operation change is not stored', async () => {
    seed('c1', 'web');

    await client.handleEvent(
      'dd:update-operation-changed',
      callableWith({ operationId: 'op1', containerName: 'web', status: 'in-progress' }),
    );

    expect(row('agent-a1-op1')).toBeUndefined();
  });

  test('a security summary is left off the alert', async () => {
    const summary = callableWith({ unknown: 0, low: 0, medium: 0, high: 1, critical: 0 });

    await client.handleEvent('dd:security-alert', { ...alert, cycleId: 'cy', summary });

    expect(event.emitSecurityAlert).toHaveBeenCalledExactlyOnceWith({ ...alert, cycleId: 'cy' });
  });
});

describe('container state alerts', () => {
  test.each([
    ['web', 1],
    ['', 0],
  ])('relays an alert named %j %i time(s)', async (containerName, times) => {
    await client.handleEvent('dd:container-state-alert', {
      kind: 'container-exited',
      containerName,
      container: { id: 'c1', name: 'web', watcher: 'local' },
    });

    expect(event.emitContainerStateAlert).toHaveBeenCalledTimes(times);
  });
});

describe('remote triggers', () => {
  const plain = { id: 'c1', name: 'web' };
  const mature = {
    ...plain,
    updatePolicy: { maturityMode: 'mature' },
    result: { tag: '2', digest: D1 },
  };
  const body = () => vi.mocked(axios.post).mock.calls[0][1] as Record<string, unknown>[];

  async function makeDigestCapable() {
    vi.spyOn(client, 'handshake').mockResolvedValue(undefined);
    await client.handleEvent('dd:ack', {
      version: '1.0.0',
      capabilities: [CAPABILITY_UPDATE_DIGEST],
    });
  }

  test.each([
    ['a callable error', callableWith({ response: { data: { error: 'forged' } } })],
    ['a callable response', { response: callableWith({ data: { error: 'forged' } }) }],
    ['a callable body', { response: { data: callableWith({ error: 'forged' }) } }],
    [
      'callable details',
      { response: { data: { error: 'refused', details: callableWith({ reason: 'forged' }) } } },
    ],
  ])('does not quote %s in the failure log', async (_label, failure) => {
    vi.mocked(axios.post).mockRejectedValue(failure);

    await expect(client.runRemoteTrigger(plain as never, 'slack', 'notify')).rejects.toBe(failure);

    expect(mockLog.error).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining('forged'));
  });

  test('a notification batch needs no digest support', async () => {
    const containers = [{ ...plain, approvedDigest: { digest: D1 } }];

    await client.runRemoteTriggerBatch(containers as never, 'slack', 'notify');

    expect(body()).toEqual(containers);
  });

  test('an update batch binds an approved digest, and only its digest fields', async () => {
    await makeDigestCapable();

    await client.runRemoteTriggerBatch(
      [{ ...plain, approvedDigest: { digest: D2, approvedBy: 'admin' } }] as never,
      'docker',
      'update',
    );

    expect(body()[0].approvedDigest).toStrictEqual({ digest: D2 });
  });

  test('an update batch sends the maturity admission along with an approval', async () => {
    await makeDigestCapable();

    await client.runRemoteTriggerBatch(
      [{ ...mature, approvedDigest: { digest: D2 } }] as never,
      'docker',
      'update',
    );

    expect(body()[0]).toMatchObject({
      maturityAdmission: { digest: D1 },
      approvedDigest: { digest: D2 },
    });
  });

  test('a batch with one payload to project sends the projected list', async () => {
    await client.runRemoteTriggerBatch(
      [plain, { id: 'c2', name: 'db', dependsOnSource: 'override' }] as never,
      'command',
      'run',
    );

    expect(body()[1].dependsOnSource).toBeUndefined();
  });
});

describe('signed and failing reads', () => {
  test('unfiltered log entries are signed for the path they are read from', async () => {
    vi.mocked(axios.get).mockResolvedValue({ data: [] });

    await new AgentClient(AGENT, ed25519Config).getLogEntries();

    const { headers } = vi.mocked(axios.get).mock.calls[0][1] as {
      headers: Record<string, string>;
    };
    const message = buildCanonicalMessage(
      'GET',
      '/api/log/entries',
      EMPTY_BODY_SHA256_HEX,
      Number(headers['X-Portwing-Timestamp']),
      headers['X-Portwing-Nonce'],
    );
    const signature = Buffer.from(headers['X-Portwing-Signature'], 'base64url');
    expect(cryptoVerify(null, Buffer.from(message), signingPair.publicKey, signature)).toBe(true);
  });

  test('a failed env read logs why and rethrows', async () => {
    const failure = new Error('boom');
    vi.mocked(axios.get).mockRejectedValue(failure);

    await expect(client.getContainerEnv('c1')).rejects.toBe(failure);

    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  test('a rejection with no value comes back unchanged', async () => {
    vi.mocked(axios.get).mockRejectedValue(undefined);

    await expect(client.getContainerEnv('c1')).rejects.toBeUndefined();
  });
});
