import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { ddEnvVars } from '../configuration/index.js';
import * as event from '../event/index.js';
import type { Container } from '../model/container.js';
import * as registry from '../registry/index.js';
import * as containers from '../store/container.js';
import { type Database, openDatabase } from '../store/db/driver.js';
import { migrate } from '../store/db/migrations.js';
import * as operations from '../store/update-operation.js';
import {
  recoverInProgressOperationsOnStartup,
  recoverQueuedOperationsOnStartup,
} from '../updates/recovery.js';
import { runAcceptedContainerUpdates } from '../updates/request-update.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../updates/update-locks.js';
import { AgentClient } from './AgentClient.js';
import { toAgentOperationSummary } from './api/operation.js';
import AgentTrigger from './components/AgentTrigger.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import { removeAgent } from './manager.js';

vi.mock('axios');

const web = {
  id: 'web-id',
  name: 'web',
  watcher: 'local',
  agent: 'remote',
  image: { name: 'nginx', tag: { value: '1' } },
} as Container;
const downstream = {
  ...web,
  id: 'worker-id',
  name: 'worker',
  agent: undefined,
  dependsOn: ['remote:web'],
} as Container;
const operationId = 'web-operation';
const active = {
  operationId,
  containerName: web.name,
  containerId: web.id,
  status: 'in-progress',
  phase: 'renamed',
};
const succeeded = { ...active, status: 'succeeded', phase: 'succeeded' };
const nativeRollback = {
  id: operationId,
  kind: 'rollback',
  status: 'in-progress',
  phase: 'renamed',
  container: web,
  containerId: web.id,
  containerName: web.name,
  watcher: web.watcher,
  agent: web.agent,
  triggerName: 'remote.docker.update',
  oldName: web.name,
  tempName: 'web-old-1',
  oldContainerId: web.id,
  oldContainerWasRunning: false,
  targetImage: 'sha256:backup',
  rollbackRecovery: { shouldRun: false },
} as const;
const controllerWatcher = {
  type: 'docker',
  name: web.watcher,
  configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
};
const get = vi.mocked(axios.get);
const post = vi.mocked(axios.post);

function connectEdge(client: AgentClient) {
  const ws = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
  const adapter = new EdgeAgentAdapter(client, ws);
  adapter.activate();
  client.edgeAdapter = adapter;
  return {
    adapter,
    send: (type: string, data: unknown) => ws.emit('message', JSON.stringify({ type, data })),
  };
}

function stubControllerRecovery(reconcile: () => Promise<unknown>) {
  const getWatcher = vi.fn(() => ({ dockerApi: {} }));
  vi.mocked(registry.getState).mockReturnValue({
    trigger: {
      'remote.docker.update': {
        type: 'docker',
        agent: 'remote',
        configuration: controllerWatcher.configuration,
        getWatcher,
        reconcileInProgressContainerUpdateOperation: reconcile,
      },
    },
  } as never);
  vi.spyOn(registry, 'registerComponent').mockResolvedValue({} as never);
  return getWatcher;
}

describe('traditional agent operation recovery', () => {
  let controller: Database;
  let client: AgentClient;
  let filename: string;
  let read: ReturnType<typeof vi.fn>;
  let localUpdate: ReturnType<typeof vi.fn>;

  function reopenController() {
    controller?.close();
    controller = openDatabase(filename);
    migrate(controller);
    operations.createCollections(controller);
  }

  function createClient() {
    return new AgentClient('remote', { host: 'localhost', port: 3001, secret: '' });
  }

  function queue(id = operationId, container = web, batchId?: string) {
    operations.insertOperation({
      id,
      container,
      containerId: container.id,
      containerName: container.name,
      triggerName: container.agent ? 'remote.docker.update' : 'docker.update',
      status: 'queued',
      phase: 'queued',
      batchId,
    });
  }

  function send() {
    return client.runRemoteTrigger(web, 'docker', 'update', { operationId });
  }

  function row() {
    return operations.getOperationById(operationId);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'false';
    client = createClient();
    filename = join(
      mkdtempSync(join(tmpdir(), 'drydock-controller-recovery-')),
      'controller.sqlite',
    );
    reopenController();
    read = vi.fn().mockResolvedValue({ data: succeeded });
    localUpdate = vi.fn();
    vi.spyOn(registry, 'getState').mockReturnValue({
      trigger: { 'docker.update': { type: 'docker', trigger: localUpdate } },
    } as never);
    vi.spyOn(registry, 'deregisterAgentComponents').mockResolvedValue(undefined);
    vi.spyOn(containers, 'getContainer').mockImplementation((id) =>
      [web, downstream].find((container) => container.id === id),
    );
    vi.spyOn(containers, 'getContainers').mockReturnValue([web, downstream]);
    get.mockImplementation(async (url, config) =>
      url.includes('/api/operations/') ? read(url, config) : { data: [] },
    );
    post.mockResolvedValue({ status: 202, data: { operationId } });
  });

  afterEach(() => {
    client?.stop();
    controller?.close();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = undefined;
    vi.useRealTimers();
  });

  test.each(['agent', 'controller', 'both'])(
    'settles a handed-over update after restarting %s',
    async (restart) => {
      queue();
      await send();
      await client.handleEvent('dd:update-operation-changed', active);

      if (restart !== 'agent') {
        client?.stop();
        reopenController();
        client = createClient();
        await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
          reconciled: 0,
          abandoned: 0,
        });
        expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
        expect(row()).toMatchObject({ status: 'in-progress', phase: 'renamed' });
      }

      if (restart !== 'controller') {
        const agentPath = join(
          mkdtempSync(join(tmpdir(), 'drydock-agent-recovery-')),
          'agent.sqlite',
        );
        let agent = openDatabase(agentPath);
        migrate(agent);
        operations.createCollections(agent, { agent: true });
        operations.insertOperation({
          id: operationId,
          container: { ...web, agent: undefined },
          containerId: web.id,
          containerName: web.name,
          triggerName: 'docker.update',
          status: 'in-progress',
          phase: 'renamed',
        });
        agent.close();
        agent = openDatabase(agentPath);
        operations.createCollections(agent, { agent: true });
        const result = operations.markOperationTerminal(operationId, { status: 'rolled-back' });
        read.mockResolvedValue({ data: toAgentOperationSummary(result!) });
        agent.close();
        operations.createCollections(controller);
      }

      await client.handshake();
      await vi.advanceTimersByTimeAsync(0);
      expect(row()?.status).toBe(restart === 'controller' ? 'succeeded' : 'rolled-back');
      expect(read).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  test('leaves a missing agent record open with a reason until normal expiry', async () => {
    queue();
    await send();
    const updatedAt = row()?.updatedAt;
    await vi.advanceTimersByTimeAsync(1_000);
    read.mockRejectedValue({ response: { status: 404 } });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    expect(row()).toMatchObject({
      status: 'queued',
      lastError: expect.stringContaining('has no record'),
      updatedAt,
    });
    await vi.advanceTimersByTimeAsync(operations.getUpdateOperationActiveTtlMs() - 999);
    operations.listActiveOperations();
    expect(row()).toMatchObject({
      status: 'expired',
      lastError: expect.stringContaining('has no record'),
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('polls an active result to completion and ignores a repeated handshake', async () => {
    queue();
    await send();
    read.mockResolvedValueOnce({ data: active }).mockRejectedValueOnce(new Error('Read timed out'));
    await client.handshake();
    await client.handshake();
    expect(row()).toMatchObject({ status: 'in-progress', phase: 'renamed' });
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row()?.status).toBe('succeeded');
    expect(read).toHaveBeenCalledTimes(3);
  });

  test.each(['/api/containers', '/api/triggers'])(
    'waits for a replacement handshake when the old request to %s is still open',
    async (path) => {
      queue();
      await send();
      let finish!: (reply: { data: [] }) => void;
      const previousGet = get.getMockImplementation()!;
      get.mockImplementation((url, config) =>
        !finish && url.endsWith(path)
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : previousGet(url, config),
      );
      const stale = client.handshake();
      await vi.advanceTimersByTimeAsync(0);
      client.scheduleReconnect(120_000);
      const handshake = client.handshake();
      finish({ data: [] });
      await stale;
      await handshake;
      expect(get.mock.calls.filter(([url]) => url.endsWith('/api/containers'))).toHaveLength(2);
      expect(read).toHaveBeenCalledTimes(1);
      expect(row()?.status).toBe('succeeded');
    },
  );

  test('stopping also abandons a replacement waiting for a failed handshake', async () => {
    let fail!: (reason: Error) => void;
    get.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const stale = expect(client.handshake()).rejects.toThrow('Lost handshake');
    client.scheduleReconnect(120_000);
    const replacement = client.handshake();
    client.stop();
    fail(new Error('Lost handshake'));
    await stale;
    await replacement;
    expect(get).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  test.each(['disconnect', 'stop'])('discards an outstanding read on %s', async (action) => {
    queue();
    queue('second', { ...web, id: 'second-id', name: 'second' });
    await client.runRemoteTriggerBatch(
      [web, { ...web, id: 'second-id', name: 'second' }],
      'docker',
      'update',
      {
        operationIds: new Map([
          [web.id, operationId],
          ['second-id', 'second'],
        ]),
      },
    );
    let finish!: (response: { data: typeof succeeded }) => void;
    read.mockImplementation(
      (_url, config) =>
        new Promise((resolve, reject) => {
          finish = resolve;
          if (action === 'disconnect') {
            config.signal.addEventListener('abort', () => reject(new Error('Aborted')));
          }
        }),
    );
    await client.handshake();
    if (action === 'disconnect') {
      client.scheduleReconnect(120_000);
    } else {
      client.stop();
      finish({ data: succeeded });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row()?.status).toBe('queued');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][1].signal.aborted).toBe(true);
  });

  test.each(['ECONNRESET', 'ECONNABORTED'])('keeps a lost answer open (%s)', async (code) => {
    queue();
    const socketRequest = new EventEmitter();
    vi.spyOn(http, 'request').mockReturnValue(socketRequest as never);
    post.mockImplementationOnce(async (_url, _body, config) => {
      config?.transport.request({ protocol: 'http:' }, () => {});
      socketRequest.emit('socket', { connecting: false });
      throw Object.assign(new Error('Lost answer'), { code, request: socketRequest });
    });
    const request = runAcceptedContainerUpdates([
      {
        container: web,
        operationId,
        trigger: { type: 'docker', trigger: send },
      },
    ]);
    await expect(request).resolves.toBeUndefined();
    expect(row()?.status).toBe('queued');

    client?.stop();
    reopenController();
    client = createClient();
    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
    await client.handshake();
    expect(row()?.status).toBe('succeeded');
    expect(post).toHaveBeenCalledTimes(1);
  });

  test.each([
    { code: 'ECONNREFUSED' },
    { response: { status: 409 } },
    { response: { status: 500 } },
    { response: { status: 503 } },
  ])('still fails a refused dispatch (%j)', async (failure) => {
    queue();
    post.mockRejectedValueOnce(Object.assign(new Error('Refused'), failure));
    await expect(
      runAcceptedContainerUpdates([
        {
          container: web,
          operationId,
          trigger: { type: 'docker', trigger: send },
        },
      ]),
    ).rejects.toThrow('Refused');
    expect(row()?.status).toBe('failed');
    await client.handshake();
    expect(read).not.toHaveBeenCalled();
  });

  test('reads an uncertain server response immediately when the agent is still connected', async () => {
    await client.handshake();
    queue();
    post.mockRejectedValueOnce({ response: { status: 502 } });
    read.mockResolvedValueOnce({ data: active });

    await send();
    await vi.advanceTimersByTimeAsync(0);
    expect(row()?.phase).toBe('renamed');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(row()?.status).toBe('succeeded');
    expect(read).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('retries a first read that failed after a reconnect', async () => {
    queue();
    await send();
    read
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockRejectedValueOnce({ response: { status: 503 } });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(row()?.status).toBe('queued');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(row()?.status).toBe('succeeded');
    expect(post).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])(
    'records a 404 on an expired mirror without changing its end, previous reason=%s',
    async (previousReason) => {
      queue();
      await send();
      await vi.advanceTimersByTimeAsync(operations.getUpdateOperationActiveTtlMs() + 1);
      if (previousReason) {
        operations.listActiveOperations();
      } else {
        operations.markOperationTerminal(operationId, {
          status: 'expired',
          agentOperationId: operationId,
        });
      }
      const original = row();
      read.mockRejectedValue({ response: { status: 404 } });
      await client.handshake();
      expect(row()).toMatchObject({
        status: 'expired',
        completedAt: original?.completedAt,
        lastError: expect.stringContaining('has no record'),
      });
      const diagnosed = row();
      client.scheduleReconnect(120_000);
      await client.handshake();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
      expect(row()).toEqual(diagnosed);
    },
  );

  test('the same 404 on another connection leaves the diagnostic untouched', async () => {
    queue();
    await send();
    read.mockRejectedValue({ response: { status: 404 } });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    const original = row();
    client.scheduleReconnect(120_000);
    const change = vi.spyOn(event, 'emitUpdateOperationChanged');
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    expect(row()).toEqual(original);
    expect(change).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('finishes a live result before the scheduled poll fires', async () => {
    queue();
    await send();
    read.mockResolvedValueOnce({ data: active });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    await client.handleEvent('dd:update-operation-changed', succeeded);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(row()?.status).toBe('succeeded');
  });

  test('does not overlap a read of a lost response with the reconnect pass', async () => {
    queue();
    await send();
    let finish!: (response: { data: typeof succeeded }) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await client.handshake();

    const second = { ...web, id: 'second-id', name: 'second' };
    const secondResult = {
      ...succeeded,
      operationId: 'second',
      containerId: second.id,
      containerName: second.name,
    };
    queue('second', second);
    post.mockRejectedValueOnce({ response: { status: 502 } });
    await client.runRemoteTrigger(second, 'docker', 'update', { operationId: 'second' });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ data: secondResult });
    finish({ data: succeeded });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(operations.getOperationById('second')?.status).toBe('succeeded');
  });

  test('ignores a 404 for a row cancelled during the read', async () => {
    queue();
    await send();
    let rejectRead!: (reason: unknown) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    await client.handshake();
    operations.requestOperationCancellation(operationId);
    const cancelled = row();
    rejectRead({ response: { status: 404 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(row()).toEqual(cancelled);
  });

  test('cancels a scheduled poll when the controller stops', async () => {
    queue();
    await send();
    read.mockResolvedValueOnce({ data: active });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    client.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(row()?.phase).toBe('renamed');
  });

  test('reads a legacy in-progress row while leaving unsent queued work alone', async () => {
    queue();
    operations.updateOperation(operationId, { status: 'in-progress', phase: 'renamed' });
    queue('unsent', { ...web, id: 'unsent-id', name: 'unsent' });
    await client.handshake();
    expect(read).toHaveBeenCalledTimes(1);
    expect(row()?.status).toBe('succeeded');
    expect(operations.getOperationById('unsent')?.status).toBe('queued');
  });

  test('does not reconcile a legacy row for a different operation kind', async () => {
    operations.insertOperation({
      id: operationId,
      kind: 'rollback',
      container: web,
      containerId: web.id,
      containerName: web.name,
      status: 'in-progress',
      phase: 'prepare',
    });
    await client.handshake();
    expect(read).not.toHaveBeenCalled();
  });

  test('does not mark Portwing operation events as agent-executed', async () => {
    vi.spyOn(client, 'isPortwing', 'get').mockReturnValue(true);
    await client.handleEvent('dd:update-operation-changed', { ...active, container: web });
    const id = 'agent-remote-web-operation';
    expect(operations.getOperationById(id)?.agentOperationId).toBeUndefined();
    await client.handleEvent('dd:update-operation-changed', { ...active, phase: 'new-created' });
    expect(operations.getOperationById(id)).toMatchObject({
      phase: 'new-created',
      agentOperationId: undefined,
    });
  });

  test('ignores repeated progress and a queued report that arrives after progress', async () => {
    queue();
    await send();
    await client.handleEvent('dd:update-operation-changed', active);
    const running = row();
    await vi.advanceTimersByTimeAsync(100);
    await client.handleEvent('dd:update-operation-changed', active);
    await client.handleEvent('dd:update-operation-changed', {
      ...active,
      status: 'queued',
      phase: 'queued',
    });
    expect(row()).toEqual(running);
  });

  test('corrects an expired mirror without repeating lifecycle or batch notifications', async () => {
    queue(operationId, web, 'batch');
    await send();
    await vi.advanceTimersByTimeAsync(operations.getUpdateOperationActiveTtlMs() + 1);
    operations.listActiveOperations();
    expect(row()?.status).toBe('expired');
    const applied = vi.spyOn(event, 'emitContainerUpdateApplied');
    const failed = vi.spyOn(event, 'emitContainerUpdateFailed');
    const batch = vi.spyOn(event, 'emitBatchUpdateCompleted');
    await client.handshake();
    expect(row()).toMatchObject({ status: 'succeeded', lastError: undefined });
    await client.handleEvent('dd:update-operation-changed', succeeded);
    expect(applied).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  test.each([
    { operationId: 'wrong-id' },
    { containerName: 'another-workload' },
    { triggerName: 'docker.other' },
    { containerId: downstream.id },
  ])('ignores a mismatching response (%j)', async (fields) => {
    queue();
    await send();
    read.mockResolvedValueOnce({ data: { ...succeeded, ...fields } });
    await client.handshake();
    expect(row()?.status).toBe('queued');
  });

  test('looks up a mirrored agent-originated operation under its raw ID', async () => {
    await client.handleEvent('dd:update-operation-changed', { ...active, container: web });
    await client.handshake();
    expect(read).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/operations\/web-operation$/),
      expect.anything(),
    );
    expect(operations.getOperationById('agent-remote-web-operation')?.status).toBe('succeeded');
  });

  test('keeps startup recovery from expiring a handed-off operation after the TTL', async () => {
    queue();
    await send();
    await vi.advanceTimersByTimeAsync(operations.getUpdateOperationActiveTtlMs() + 1);
    reopenController();
    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
    expect(row()?.status).toBe('queued');
  });

  test('leaves a cancelled row untouched after a late result', async () => {
    queue();
    await send();
    operations.cancelQueuedOperation(operationId);
    const cancelled = row();
    await client.handleEvent('dd:update-operation-changed', succeeded);
    await client.handshake();
    expect(row()).toEqual(cancelled);
    expect(read).not.toHaveBeenCalled();
  });

  test('a live result before a delayed read wins and is only recorded once', async () => {
    queue();
    await send();
    let finish!: (response: { data: typeof active }) => void;
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await client.handshake();
    const applied = vi.spyOn(event, 'emitContainerUpdateApplied');
    await client.handleEvent('dd:update-operation-changed', succeeded);
    const terminal = row();
    await vi.advanceTimersByTimeAsync(1);
    finish({ data: active });
    await client.handleEvent('dd:update-operation-changed', { ...succeeded, status: 'failed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row()).toEqual(terminal);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])(
    'keeps rolled-back with the failure event first=%s',
    async (failureFirst) => {
      queue();
      await send();
      const change = () =>
        client.handleEvent('dd:update-operation-changed', {
          ...active,
          status: 'rolled-back',
          phase: 'recovered-rollback',
          lastError: 'Restored old version',
        });
      const failed = () =>
        client.handleEvent('dd:update-failed', {
          ...active,
          phase: 'recovered-rollback',
          error: 'Restored old version',
          container: web,
        });
      const notify = vi.spyOn(event, 'emitContainerUpdateFailed');
      await (failureFirst ? failed() : change());
      await (failureFirst ? change() : failed());
      expect(row()).toMatchObject({ status: 'rolled-back', phase: 'recovered-rollback' });
      expect(notify).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['single', 'batch'])(
    'uses the stored operation in a repeated %s response',
    async (mode) => {
      queue();
      await send();
      post.mockResolvedValueOnce(
        mode === 'single'
          ? { status: 202, data: succeeded }
          : { status: 200, data: { operations: [succeeded] } },
      );
      if (mode === 'single') {
        await send();
      } else {
        await client.runRemoteTriggerBatch([web], 'docker', 'update', { operationId });
      }
      expect(row()?.status).toBe('succeeded');
    },
  );

  test('Portwing controller transport stays under controller recovery', async () => {
    queue();
    operations.updateOperation(operationId, { status: 'in-progress', phase: 'renamed' });
    const reconcile = vi.fn().mockImplementation(() => {
      operations.markOperationTerminal(operationId, { status: 'succeeded' });
    });
    vi.mocked(registry.getState).mockReturnValue({
      trigger: {
        'remote.docker.update': {
          type: 'docker',
          agent: 'remote',
          configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
          getWatcher: () => ({ dockerApi: {} }),
          reconcileInProgressContainerUpdateOperation: reconcile,
        },
      },
    } as never);
    vi.spyOn(client, 'isPortwing', 'get').mockReturnValue(true);
    await client.handshake();
    expect(read).not.toHaveBeenCalled();
    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 1,
      abandoned: 0,
    });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  test.each(['standard', 'edge'])(
    'recovers a controller-proxied native rollback after the %s agent registers',
    async (transport) => {
      operations.insertOperation(nativeRollback);
      reopenController();

      await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
        reconciled: 0,
        abandoned: 0,
      });
      await vi.advanceTimersByTimeAsync(operations.getUpdateOperationActiveTtlMs() + 1);
      expect(operations.listActiveOperations()).toEqual([
        expect.objectContaining({ id: operationId }),
      ]);
      expect(row()).toMatchObject({ status: 'in-progress', phase: 'renamed' });

      const unrelated = [
        { ...nativeRollback, id: 'legacy', rollbackRecovery: undefined },
        { ...nativeRollback, id: 'missing-watcher', watcher: undefined },
        { ...nativeRollback, id: 'other-watcher', watcher: 'other' },
        { ...nativeRollback, id: 'other-agent', agent: 'other' },
      ];
      for (const operation of unrelated) operations.insertOperation(operation);

      let name: string = nativeRollback.tempName;
      const rename = vi.fn(async ({ name: restoredName }: { name: string }) => {
        name = restoredName;
      });
      const dockerApi = {
        getContainer: vi.fn((id: string) => ({
          inspect: async () => {
            if (id !== name && id !== web.id) {
              throw Object.assign(new Error('container not found'), { statusCode: 404 });
            }
            return { Id: web.id, Name: `/${name}`, State: { Running: false } };
          },
          rename,
        })),
      };
      const trigger = new AgentTrigger();
      vi.spyOn(client, 'isPortwing', 'get').mockReturnValue(true);
      vi.spyOn(registry, 'registerComponent').mockImplementation(async ({ kind }) => {
        if (kind === 'trigger') {
          await trigger.register(
            'trigger',
            'docker',
            'update',
            controllerWatcher.configuration,
            web.agent,
          );
          vi.mocked(registry.getState).mockReturnValue({
            trigger: { 'remote.docker.update': trigger },
            watcher: { 'remote.docker.local': { dockerApi } },
          } as never);
        }
        return trigger;
      });
      const edge = transport === 'edge' ? connectEdge(client) : undefined;
      try {
        if (edge) {
          edge.send('dd:component_sync', { watchers: [controllerWatcher], triggers: [] });
          edge.send('dd:container_sync', { containers: [] });
          await vi.waitFor(() => expect(row()?.status).toBe('failed'));
        } else {
          get.mockImplementation(async (url) => ({
            data: url.endsWith('/api/watchers') ? [controllerWatcher] : [],
          }));
          await client.handshake();
        }

        expect(rename).toHaveBeenCalledExactlyOnceWith({ name: web.name });
        expect(row()).toMatchObject({
          status: 'failed',
          phase: 'rollback-failed',
          lastError: 'Rollback interrupted; the prior container web was restored',
        });
        expect(read).not.toHaveBeenCalled();
        for (const operation of unrelated) {
          expect(operations.getOperationById(operation.id)?.status).toBe('in-progress');
        }
      } finally {
        await edge?.adapter.onDisconnect();
        await trigger.deregister();
      }
    },
  );

  test.each([false, true])(
    'leaves recovery to the next connection if edge registration loses ownership (throws: %s)',
    async (registrationThrows) => {
      const list = vi.spyOn(operations, 'listAgentOperations');
      let ownsConnection = true;
      const watcher = {
        type: 'docker',
        name: web.watcher,
        configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
      };
      vi.spyOn(registry, 'registerComponent').mockImplementation(async ({ name }) => {
        if (name === 'disconnect') {
          ownsConnection = false;
          if (registrationThrows) throw new Error('connection closed');
        }
        return {} as never;
      });

      await client.handleComponentSync(
        [watcher],
        [{ type: 'docker', name: 'disconnect', configuration: {} }],
        () => ownsConnection,
      );

      expect(ownsConnection).toBe(false);
      expect(list).not.toHaveBeenCalled();
    },
  );

  test.each(['current', 'disconnected', 'replaced', 'resynced'])(
    'applies edge inventory and deltas while rollback waits for a lock (%s session)',
    async (session) => {
      operations.insertOperation(nativeRollback);
      const lockEntered = Promise.withResolvers<void>();
      const releaseLock = Promise.withResolvers<void>();
      const locked = withContainerUpdateLocks([buildContainerLockKey(web)], async () => {
        lockEntered.resolve();
        await releaseLock.promise;
      });
      await lockEntered.promise;

      const reconcile = vi.fn(async () => {
        operations.markOperationTerminal(operationId, {
          status: 'failed',
          phase: 'rollback-failed',
        });
      });
      const getWatcher = stubControllerRecovery(reconcile);
      const recovery = vi.spyOn(client, 'recoverControllerRollbacks');
      const snapshots = vi.spyOn(client, 'handleContainerSync');
      const deltas = vi.spyOn(client, 'handleEvent').mockResolvedValue(undefined);
      const firstEdge = connectEdge(client);
      let nextEdge: ReturnType<typeof connectEdge> | undefined;
      const componentsFrame = { watchers: [controllerWatcher], triggers: [] };
      try {
        const registration = vi.spyOn(client, 'handleComponentSync');
        firstEdge.send('dd:component_sync', componentsFrame);
        await vi.waitFor(() => expect(registration).toHaveBeenCalledOnce());
        expect(recovery).not.toHaveBeenCalled();
        firstEdge.send('dd:container_sync', { containers: [] });
        firstEdge.send('dd:container_updated', { container: web });
        firstEdge.send('dd:container_sync', { containers: [] });
        await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2));
        expect(deltas).toHaveBeenCalledWith('dd:container-updated', web);
        expect(snapshots).toHaveBeenCalledBefore(recovery);
        expect(recovery).toHaveBeenCalledOnce();
        expect(getWatcher).toHaveBeenCalledOnce();
        expect(reconcile).not.toHaveBeenCalled();

        if (session === 'disconnected') {
          await firstEdge.adapter.onDisconnect();
        } else if (session === 'replaced') {
          removeAgent('remote');
          nextEdge = connectEdge(createClient());
          nextEdge.send('dd:component_sync', componentsFrame);
          nextEdge.send('dd:container_sync', { containers: [] });
          await vi.waitFor(() => expect(getWatcher).toHaveBeenCalledTimes(2));
        } else if (session === 'resynced') {
          firstEdge.send('dd:component_sync', componentsFrame);
          firstEdge.send('dd:container_sync', { containers: [] });
          await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(3));
          expect(recovery).toHaveBeenCalledOnce();
        }

        releaseLock.resolve();
        await recovery.mock.results[0]?.value;
        if (session === 'disconnected') {
          expect(reconcile).not.toHaveBeenCalled();
          expect(row()?.status).toBe('in-progress');
        } else {
          await vi.waitFor(() => expect(row()?.status).toBe('failed'));
          expect(reconcile).toHaveBeenCalledOnce();
        }
        if (session === 'resynced') {
          expect(recovery).toHaveBeenCalledTimes(2);
        }
      } finally {
        await firstEdge.adapter.onDisconnect();
        await nextEdge?.adapter.onDisconnect();
        releaseLock.resolve();
        await locked;
        await recovery.mock.results[0]?.value;
      }
    },
  );

  test.each(['resolves', 'rejects'])(
    'leaves queued recovery work to the next Edge session when an in-progress Docker call %s after disconnect',
    async (outcome) => {
      operations.insertOperation(nativeRollback);
      operations.insertOperation({
        ...nativeRollback,
        id: 'another-operation',
        containerId: 'another-container',
        containerName: 'another',
        container: { ...web, id: 'another-container', name: 'another' },
      });
      const completion = Promise.withResolvers<void>();
      const reconcile = vi.fn(() => completion.promise);
      stubControllerRecovery(reconcile);
      const recovery = vi.spyOn(client, 'recoverControllerRollbacks');
      const edge = connectEdge(client);
      try {
        edge.send('dd:component_sync', { watchers: [controllerWatcher], triggers: [] });
        edge.send('dd:container_sync', { containers: [] });
        await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());

        await edge.adapter.onDisconnect();
        if (outcome === 'rejects') {
          completion.reject(new Error('Docker bridge closed'));
        } else {
          completion.resolve();
        }
        await recovery.mock.results[0]?.value;

        expect(reconcile).toHaveBeenCalledOnce();
        expect(row()?.status).toBe('in-progress');
        expect(operations.getOperationById('another-operation')?.status).toBe('in-progress');
      } finally {
        await edge.adapter.onDisconnect();
        completion.resolve();
        await recovery.mock.results[0]?.value;
      }
    },
  );

  test('continues queued work when an outstanding remote update has no dependent', async () => {
    ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'true';
    queue(operationId, web, 'batch');
    const independent = { ...downstream, dependsOn: [] };
    vi.mocked(containers.getContainer).mockImplementation((id) =>
      [web, independent].find((container) => container.id === id),
    );
    vi.mocked(containers.getContainers).mockReturnValue([independent]);
    queue('worker-operation', independent, 'batch');
    await send();
    reopenController();
    controller
      .prepare('UPDATE update_operations SET container_identity_key = NULL WHERE id = ?')
      .run(operationId);
    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(localUpdate).toHaveBeenCalledTimes(1);
    expect(row()?.status).toBe('queued');
  });

  test('waits for the same remote workload after inventory replaces its container ID', async () => {
    ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'true';
    queue(operationId, web, 'batch');
    queue('worker-operation', downstream, 'batch');
    await send();
    reopenController();

    const replacement = { ...web, id: 'new-web-id' };
    vi.mocked(containers.getContainers).mockReturnValue([replacement, downstream]);
    vi.mocked(containers.getContainer).mockImplementation((id) =>
      [replacement, downstream].find((container) => container.id === id),
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(localUpdate).not.toHaveBeenCalled();

    read.mockResolvedValue({ data: { ...succeeded, newContainerId: replacement.id } });
    await client.handshake();
    await vi.advanceTimersByTimeAsync(0);
    expect(localUpdate).toHaveBeenCalledTimes(1);
  });

  test.each([
    { upstreamName: web.name, upstreamBatch: 'batch', blocked: true },
    { upstreamName: web.name, upstreamBatch: 'earlier-batch', blocked: false },
    { upstreamName: 'web-replica', upstreamBatch: 'batch', blocked: false },
  ])(
    'recovers a dependent after a Compose rollback of $upstreamName in $upstreamBatch',
    async ({ upstreamName, upstreamBatch, blocked }) => {
      ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'true';
      const labels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      const upstream = { ...web, name: upstreamName, labels };
      const restored = { ...web, id: 'restored-web-id', labels };
      vi.mocked(containers.getContainer).mockImplementation((id) =>
        [upstream, downstream].find((container) => container.id === id),
      );
      queue(operationId, upstream, upstreamBatch);
      queue('worker-operation', downstream, 'batch');
      await client.runRemoteTrigger(upstream, 'docker', 'update', { operationId });
      await client.handleEvent('dd:update-operation-changed', {
        ...active,
        containerName: upstream.name,
        newContainerId: 'failed-replacement-id',
        status: 'rolled-back',
        phase: 'rolled-back',
      });
      expect(row()).toMatchObject({
        status: 'rolled-back',
        containerId: upstream.id,
        newContainerId: 'failed-replacement-id',
      });

      client.stop();
      reopenController();
      vi.mocked(containers.getContainers).mockReturnValue([restored, downstream]);
      vi.mocked(containers.getContainer).mockImplementation((id) =>
        [restored, downstream].find((container) => container.id === id),
      );

      const result = recoverQueuedOperationsOnStartup();
      await vi.advanceTimersByTimeAsync(0);

      if (blocked) {
        expect(result).toEqual({ resumed: 0, abandoned: 1 });
        expect(localUpdate).not.toHaveBeenCalled();
        expect(operations.getOperationById('worker-operation')).toMatchObject({
          status: 'skipped-dependency',
          skippedDependencyReason: 'upstream-failed',
          blockingContainerId: restored.id,
          blockingOperationId: operationId,
        });
      } else {
        expect(result).toEqual({ resumed: 1, abandoned: 0 });
        expect(localUpdate).toHaveBeenCalledTimes(1);
      }
    },
  );

  test.each([true, false])(
    'a dependent waits for a remote result across controller restart=%s',
    async (restart) => {
      ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'true';
      queue(operationId, web, 'batch');
      queue('worker-operation', downstream, 'batch');
      localUpdate.mockResolvedValue(undefined);

      let pending: Promise<void> | undefined;
      if (restart) {
        await send();
        client?.stop();
        reopenController();
        client = createClient();
        expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });
      } else {
        pending = runAcceptedContainerUpdates([
          { container: web, operationId, trigger: { type: 'docker', trigger: send } },
          {
            container: downstream,
            operationId: 'worker-operation',
            trigger: { type: 'docker', trigger: localUpdate },
          },
        ]);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(localUpdate).not.toHaveBeenCalled();
      await client.handshake();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      expect(localUpdate).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );
});
