import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as updateOperationStore from '../store/update-operation.js';
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import { attachCreatedContainerCandidate } from '../triggers/providers/docker/created-container-candidate.js';
import Docker from '../triggers/providers/docker/Docker.js';
import { RedactedCreateConfigError } from '../triggers/providers/docker/redacted-create-config.js';
import { NativeRollbackRecoveryDeferredError } from '../triggers/providers/docker/rollback-operation.js';
import Dockercompose from '../triggers/providers/dockercompose/Dockercompose.js';
import {
  dockerHostKey,
  getDockerHostActivity,
  tryAcquireDockerHostCleanup,
} from '../updates/docker-host-activity.js';

const {
  mockRouter,
  mockGetContainer,
  mockGetContainers,
  mockGetBackupsByName,
  mockGetBackupsForContainer,
  mockGetAllBackups,
  mockGetBackup,
  mockIsBackupInScope,
  mockGetState,
  mockGetAgent,
  mockUpdateContainer,
  mockServerConfiguration,
  mockInsertOperation,
  mockMarkOperationTerminal,
  mockUpdateOperation,
} = vi.hoisted(() => {
  const getBackupsByName = vi.fn();
  return {
    mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn() },
    mockGetContainer: vi.fn(),
    mockGetContainers: vi.fn().mockReturnValue([]),
    mockGetBackupsByName: getBackupsByName,
    mockGetBackupsForContainer: vi.fn((scope) => getBackupsByName(scope.containerName)),
    mockGetAllBackups: vi.fn(),
    mockGetBackup: vi.fn(),
    mockIsBackupInScope: vi.fn(
      (entry, scope) =>
        Boolean(scope.containerIdentityKey) &&
        entry.containerIdentityKey === scope.containerIdentityKey,
    ),
    mockGetState: vi.fn(),
    mockGetAgent: vi.fn(),
    mockUpdateContainer: vi.fn(),
    mockServerConfiguration: vi.fn(),
    mockInsertOperation: vi.fn(),
    mockMarkOperationTerminal: vi.fn(),
    mockUpdateOperation: vi.fn(),
  };
});

vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getServerConfiguration: mockServerConfiguration,
}));

vi.mock('../store/update-operation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/update-operation.js')>()),
  insertOperation: mockInsertOperation,
  markOperationTerminal: mockMarkOperationTerminal,
  updateOperation: mockUpdateOperation,
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('../updates/update-locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../updates/update-locks.js')>();
  return { ...actual, withContainerUpdateLocks: vi.fn(actual.withContainerUpdateLocks) };
});

vi.mock('./audit-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./audit-events.js')>();
  return { ...actual, recordAuditEvent: vi.fn(actual.recordAuditEvent) };
});

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/container', () => ({
  getContainer: mockGetContainer,
  getContainers: mockGetContainers,
  // Read lazily by the security gate the compose action builds on its first
  // post-pull identity check, so the rollback path reaches them.
  updateContainer: mockUpdateContainer,
  retainUpdateRollback: vi.fn(),
  cacheSecurityState: vi.fn(),
}));

vi.mock('../store/backup', () => ({
  getBackupsByName: mockGetBackupsByName,
  getBackupsForContainer: mockGetBackupsForContainer,
  getAllBackups: mockGetAllBackups,
  getBackup: mockGetBackup,
  isBackupInScope: mockIsBackupInScope,
  pruneOldBackups: vi.fn(),
}));

vi.mock('../registry', () => ({
  getState: mockGetState,
}));

vi.mock('../agent/manager', () => ({
  getAgent: mockGetAgent,
}));

const { mockBackupLog } = vi.hoisted(() => ({
  mockBackupLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../log', () => ({
  default: { child: vi.fn(() => mockBackupLog) },
}));

import {
  cancelRollbackMonitor,
  registerRollbackMonitor,
} from '../triggers/providers/docker/rollback-monitor-registry.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../updates/update-locks.js';
import { recordAuditEvent } from './audit-events.js';
import * as backupRouter from './backup.js';

function getHandler(method, path) {
  backupRouter.init();
  const call = mockRouter[method].mock.calls.find((c) => c[0] === path);
  return call[call.length - 1];
}

describe('Backup Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
    mockInsertOperation.mockReturnValue({ id: 'rollback-op-1' });
  });

  describe('init', () => {
    test('should register routes', () => {
      backupRouter.init();
      expect(mockRouter.use).toHaveBeenCalledWith('nocache-middleware');
      expect(mockRouter.get).toHaveBeenCalledWith('/backups', expect.any(Function));
      expect(mockRouter.get).toHaveBeenCalledWith('/:id/backups', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith(
        '/:id/rollback',
        expect.any(Function),
        expect.any(Function),
      );
    });
  });

  describe('getBackups', () => {
    test('should return all backups when no containerId filter', () => {
      const handler = getHandler('get', '/backups');
      const allBackups = [
        { id: 'b1', containerId: 'c1' },
        { id: 'b2', containerId: 'c2' },
      ];
      mockGetAllBackups.mockReturnValue(allBackups);

      const req = createMockRequest({ query: {} });
      const res = createMockResponse();
      handler(req, res);

      expect(mockGetAllBackups).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: allBackups, total: allBackups.length });
    });

    test('should return filtered backups when containerName provided', () => {
      const handler = getHandler('get', '/backups');
      const filtered = [{ id: 'b1', containerName: 'nginx' }];
      mockGetBackupsByName.mockReturnValue(filtered);

      const req = createMockRequest({ query: { containerName: 'nginx' } });
      const res = createMockResponse();
      handler(req, res);

      expect(mockGetBackupsByName).toHaveBeenCalledWith('nginx');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: filtered, total: filtered.length });
    });
  });

  describe('getContainerBackups', () => {
    test('should return 404 when container not found', () => {
      const handler = getHandler('get', '/:id/backups');
      mockGetContainer.mockReturnValue(undefined);

      const req = createMockRequest({ params: { id: 'missing' } });
      const res = createMockResponse();
      handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('should return backups for existing container', () => {
      const handler = getHandler('get', '/:id/backups');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      const backups = [{ id: 'b1', containerName: 'nginx', imageTag: '1.24' }];
      mockGetBackupsByName.mockReturnValue(backups);

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      handler(req, res);

      expect(mockGetBackupsByName).toHaveBeenCalledWith('nginx');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: backups, total: backups.length });
    });

    test('should isolate same-named container backups by canonical identity', () => {
      const handler = getHandler('get', '/:id/backups');
      const target = { id: 'a1', name: 'web', watcher: 'watcher-a' };
      const targetBackups = [
        {
          id: 'backup-a',
          containerName: 'web',
          containerIdentityKey: '::watcher-a::web',
          imageTag: '1.0.0',
        },
      ];
      mockGetContainer.mockReturnValue(target);
      mockGetBackupsForContainer.mockReturnValueOnce(targetBackups);

      const req = createMockRequest({ params: { id: 'a1' } });
      const res = createMockResponse();
      handler(req, res);

      expect(mockGetBackupsForContainer).toHaveBeenCalledWith({
        containerName: 'web',
        containerIdentityKey: '::watcher-a::web',
      });
      expect(res.json).toHaveBeenCalledWith({ data: targetBackups, total: 1 });
    });

    test('should use first id when route param id is an array', () => {
      const handler = getHandler('get', '/:id/backups');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackupsByName.mockReturnValue([]);

      const req = createMockRequest({ params: { id: ['c1', 'ignored'] } });
      const res = createMockResponse();
      handler(req, res);

      expect(mockGetContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0 });
    });

    test('should return empty array when container has no backups', () => {
      const handler = getHandler('get', '/:id/backups');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackupsByName.mockReturnValue([]);

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0 });
    });
  });

  describe('rollbackContainer', () => {
    test('should require destructive confirmation header', async () => {
      backupRouter.init();
      const call = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/rollback');
      const confirmationMiddleware = call?.[1];

      const req = createMockRequest({
        params: { id: 'c1' },
        headers: {},
      });
      const res = createMockResponse();
      const next = vi.fn();

      confirmationMiddleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(428);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Confirmation required: X-DD-Confirm-Action=container-rollback',
        code: 'precondition-required',
      });
    });

    test('should return 404 when container not found', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue(undefined);

      const req = createMockRequest({ params: { id: 'missing' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('should return 404 when no backups found', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackupsByName.mockReturnValue([]);

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No backups found'),
        code: 'not-found',
      });
    });

    test('should return 404 when backupId does not exist', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackup.mockReturnValue(undefined);

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'missing-backup' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockGetBackup).toHaveBeenCalledWith('missing-backup');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Backup not found for this container',
        code: 'not-found',
      });
    });

    test('should return 404 when backupId belongs to another container', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackup.mockReturnValue({ id: 'b2', containerName: 'redis' });

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockGetBackup).toHaveBeenCalledWith('b2');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Backup not found for this container',
        code: 'not-found',
      });
    });

    test('should reject an explicit backupId from a same-named sibling identity before pull', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const target = {
        id: 'a1',
        name: 'web',
        watcher: 'watcher-a',
        image: { registry: { name: 'hub' } },
      };
      const siblingBackup = {
        id: 'backup-b',
        containerName: 'web',
        containerIdentityKey: '::watcher-b::web',
        imageName: 'registry.example/b-web',
        imageTag: '9.0.0',
      };
      mockGetContainer.mockReturnValue(target);
      mockGetBackup.mockReturnValue(siblingBackup);
      mockIsBackupInScope.mockReturnValueOnce(false);

      const req = createMockRequest({ params: { id: 'a1' }, body: { backupId: 'backup-b' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockIsBackupInScope).toHaveBeenCalledWith(siblingBackup, {
        containerName: 'web',
        containerIdentityKey: '::watcher-a::web',
      });
      expect(mockGetState).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Backup not found for this container',
        code: 'not-found',
      });
    });

    test('should reject a legacy backup that carries no identity key', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const target = {
        id: 'a1',
        name: 'web',
        watcher: 'watcher-a',
        image: { registry: { name: 'hub' } },
      };
      const legacyBackup = {
        id: 'legacy-backup',
        containerName: 'web',
        imageName: 'registry.example/legacy-web',
        imageTag: '1.0.0',
      };
      mockGetContainer.mockReturnValue(target);
      mockGetBackup.mockReturnValue(legacyBackup);

      const req = createMockRequest({
        params: { id: 'a1' },
        body: { backupId: 'legacy-backup' },
      });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockIsBackupInScope).toHaveBeenCalledWith(legacyBackup, {
        containerName: 'web',
        containerIdentityKey: '::watcher-a::web',
      });
      expect(mockGetState).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return 404 when no docker trigger found', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);
      mockGetState.mockReturnValue({ trigger: {} });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should reject manual rollback when only a Portainer action is available', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'web',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
        labels: {
          'com.docker.compose.project': 'demo',
          'com.docker.compose.service': 'web',
        },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/web',
        imageTag: '1.24',
      };
      const portainerTrigger = {
        type: 'portainer',
        getWatcher: vi.fn(),
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);
      mockGetState.mockReturnValue({
        trigger: { 'portainer.update': portainerTrigger },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error:
          'Portainer action triggers do not support manual rollback; configure a Docker action for rollback.',
        code: 'conflict',
      });
    });

    test('should use the Docker action for rollback when Portainer and Docker are both configured', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'web',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
        labels: {
          'com.docker.compose.project': 'demo',
          'com.docker.compose.service': 'web',
        },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/web',
        imageTag: '1.24',
      };
      const portainerTrigger = {
        type: 'portainer',
        getWatcher: vi.fn(),
      };
      const currentContainer = {};
      const containerSpec = { State: { Running: true } };
      const dockerTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(currentContainer),
        inspectContainer: vi.fn().mockResolvedValue(containerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);
      mockGetState.mockReturnValue({
        trigger: { 'portainer.update': portainerTrigger, 'docker.update': dockerTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
      expect(dockerTrigger.recreateContainer).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should reject a Portainer-originated backup even when Docker rollback is configured', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'web',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
        labels: {
          'com.docker.compose.project': 'demo',
          'com.docker.compose.service': 'web',
        },
      };
      const portainerBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/web',
        imageTag: '1.24',
        triggerName: 'portainer.update',
      };
      const portainerTrigger = {
        type: 'portainer',
        getWatcher: vi.fn(),
      };
      const dockerTrigger = {
        type: 'docker',
        getWatcher: vi.fn(),
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([portainerBackup]);
      mockGetState.mockReturnValue({
        trigger: { 'portainer.update': portainerTrigger, 'docker.update': dockerTrigger },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
      expect(dockerTrigger.getWatcher).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error:
          'Portainer action triggers do not support manual rollback; configure a Docker action for rollback.',
        code: 'conflict',
      });
    });

    test('should return 404 when a capable agent has no docker trigger registered yet', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => true) });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should return 404, not 501, when the agent is unknown or disconnected', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue(undefined);

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should return 501 when the agent-owned container agent lacks controller docker transport', async () => {
      const handler = getHandler('post', '/:id/rollback');
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(501);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining("container's agent connection (edge-1)"),
        code: 'not-implemented',
      });
    });

    test('should return 501, not 500, when a legacy incapable AgentTrigger is registered for the container', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const legacyAgentTrigger = {
        type: 'docker',
        agent: 'edge-1',
        getWatcher: vi.fn(() => {
          throw new Error(
            'AgentTrigger docker.edge-1 cannot provide local Docker capability getWatcher; the agent does not advertise controller Docker transport',
          );
        }),
      };
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);
      mockGetState.mockReturnValue({ trigger: { 'docker.edge-1': legacyAgentTrigger } });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(legacyAgentTrigger.getWatcher).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(501);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining("container's agent connection"),
        code: 'not-implemented',
      });
    });

    test('should pull the backup image exactly once and never through the rollback pull helper', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' } },
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
          imageDigest: 'sha256:kept',
        },
      ]);

      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        // The automatic rollback's own pull. This route pulls for itself
        // before it calls in, so putting the fetch inside recreateContainer
        // would have made the manual route pull twice (DR-110).
        pullRollbackImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      const getAuthPull = vi.fn().mockResolvedValue({});
      mockGetState.mockReturnValue({
        trigger: { 'docker.local': mockTrigger },
        registry: { hub: { getAuthPull } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      // The credential lookup names the registry the pull is about to go to.
      expect(getAuthPull).toHaveBeenCalledWith({ registryUrl: 'https://registry-1.docker.io/v2' });
      expect(mockTrigger.pullImage).toHaveBeenCalledTimes(1);
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        {},
        'library/nginx:1.24@sha256:kept',
        expect.anything(),
      );
      expect(mockTrigger.pullRollbackImage).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should roll back an agent-owned container whose agent advertises controller docker transport', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => true) });

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        agent: 'edge-1',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.edge-1': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.pullImage).toHaveBeenCalled();
      expect(mockTrigger.stopAndRemoveContainer).toHaveBeenCalled();
      expect(mockTrigger.recreateContainer).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container rolled back successfully',
        backup: latestBackup,
      });
    });

    test('should rollback successfully', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
        imageDigest: 'sha256:old',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'old-id', Name: '/nginx', State: { Running: true } };
      const listContainers = vi.fn().mockResolvedValue([]);
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(['no vpn']),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockGetBackupsForContainer).toHaveBeenCalledWith({
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
      });
      const dockerApi = { listContainers };
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        dockerApi,
        {},
        'library/nginx:1.24@sha256:old',
        expect.anything(),
      );
      expect(mockTrigger.stopAndRemoveContainer).toHaveBeenCalled();
      // The containers sharing its namespace are read while it is still up.
      expect(listContainers.mock.invocationCallOrder[0]).toBeLessThan(
        mockTrigger.stopAndRemoveContainer.mock.invocationCallOrder[0],
      );
      expect(mockTrigger.recreateContainer).toHaveBeenCalledWith(
        dockerApi,
        mockContainerSpec,
        'library/nginx:1.24@sha256:old',
        { ...container, id: 'old-id' },
        expect.anything(),
        undefined,
        undefined,
      );
      expect(mockTrigger.recreateSharedNamespaceDependents).toHaveBeenCalledWith(
        dockerApi,
        mockContainerSpec.Id,
        'nginx',
        expect.anything(),
        {
          container,
          record: expect.objectContaining({ sharers: expect.any(Map) }),
          restored: true,
        },
      );
      expect(mockUpdateOperation).toHaveBeenCalledWith('rollback-op-1', {
        lastError: 'dependents_recreate_failed: no vpn',
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container rolled back successfully. no vpn',
        backup: latestBackup,
      });
    });

    describe('backups written under a forged identity', () => {
      const container = {
        id: 'c1',
        name: 'db',
        watcher: 'local',
        identityKey: '::local::compose:prod/db',
        image: { registry: { name: 'hub' } },
      };
      const evilBackup = {
        id: 'evil',
        containerName: 'evil',
        containerIdentityKey: '::local::compose:prod/db',
        imageName: 'evil/img',
        imageTag: 'latest',
      };
      const realBackup = {
        id: 'real',
        containerName: 'db',
        containerIdentityKey: '::local::compose:prod/db',
        imageName: 'library/postgres',
        imageTag: '16.1',
        imageDigest: 'sha256:old',
      };
      const registryState = (mockTrigger) => ({
        trigger: { 'docker.default': mockTrigger },
        registry: {
          hub: {
            getAuthPull: vi.fn().mockResolvedValue({}),
            getImageFullName: vi.fn((_image, tag) => `library/postgres:${tag}`),
          },
        },
      });
      const makeTrigger = () => ({
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ Id: 'old-id', State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        recreateSharedNamespaceDependents: vi.fn().mockResolvedValue([]),
      });

      test('default rollback skips a newer backup of a different image', async () => {
        mockGetContainer.mockReturnValue(container);
        mockGetBackupsByName.mockReturnValue([evilBackup, realBackup]);
        const trigger = makeTrigger();
        mockGetState.mockReturnValue(registryState(trigger));

        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(trigger.pullImage).toHaveBeenCalledWith(
          expect.objectContaining({ listContainers: expect.any(Function) }),
          {},
          'library/postgres:16.1@sha256:old',
          expect.anything(),
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('404s when only backups of a different image exist', async () => {
        mockGetContainer.mockReturnValue(container);
        mockGetBackupsByName.mockReturnValue([evilBackup]);
        const trigger = makeTrigger();
        mockGetState.mockReturnValue(registryState(trigger));

        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(trigger.pullImage).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          error: expect.stringContaining('No backups found'),
          code: 'not-found',
        });
      });

      test('rejects an explicit backupId of a different image before pull', async () => {
        mockGetContainer.mockReturnValue(container);
        mockGetBackup.mockReturnValue(evilBackup);
        const trigger = makeTrigger();
        mockGetState.mockReturnValue(registryState(trigger));

        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' }, body: { backupId: 'evil' } }),
          res,
        );

        expect(trigger.pullImage).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Backup not found for this container',
          code: 'not-found',
        });
      });

      test('the container backup listing hides backups of a different image', () => {
        mockGetContainer.mockReturnValue(container);
        mockGetBackupsByName.mockReturnValue([evilBackup, realBackup]);
        mockGetState.mockReturnValue(registryState(makeTrigger()));

        const res = createMockResponse();
        getHandler('get', '/:id/backups')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.json).toHaveBeenCalledWith({ data: [realBackup], total: 1 });
      });
    });

    test('refuses the rollback when container actions are disabled', async () => {
      mockServerConfiguration.mockReturnValue({ feature: { containeractions: false } });
      const res = createMockResponse();
      await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
      expect(mockGetContainer).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
    });

    describe('rollback safety', () => {
      const container = {
        id: 'c1',
        name: 'nginx-safety',
        watcher: 'local',
        image: {
          registry: { name: 'hub' },
          tag: { value: '2.0.0' },
          digest: { watch: true, value: 'sha256:bad' },
        },
        result: { tag: '2.0.0', digest: 'sha256:bad' },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx-safety',
        containerIdentityKey: '::local::nginx-safety',
        imageName: 'library/nginx',
        imageTag: '1.24',
        imageDigest: 'sha256:old',
      };

      function setup(overrides = {}) {
        mockGetContainer.mockReturnValue(container);
        mockGetBackupsByName.mockReturnValue([latestBackup]);
        const mockTrigger = {
          type: 'docker',
          getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
          pullImage: vi.fn().mockResolvedValue(undefined),
          getCurrentContainer: vi.fn().mockResolvedValue({}),
          inspectContainer: vi.fn().mockResolvedValue({ Id: 'c1', State: { Running: true } }),
          stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
          recreateContainer: vi.fn().mockResolvedValue(undefined),
          recreateSharedNamespaceDependents: vi.fn().mockResolvedValue([]),
          ...overrides,
        };
        mockGetState.mockReturnValue({
          trigger: { 'docker.default': mockTrigger },
          registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
        });
        return mockTrigger;
      }

      const joiningSpec = (extra: Record<string, unknown>) => ({
        Id: 'old-id',
        State: { Running: true, StartedAt: '2026-01-02T00:00:00Z' },
        ...extra,
      });

      async function rollback() {
        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);
        return res;
      }

      test('passes the inspected id and stopped state to native rollback, then follows sharers', async () => {
        const nativeRollback = vi.fn().mockResolvedValue('native-op');
        const trigger = setup({
          rollbackNativeContainer: nativeRollback,
          inspectContainer: vi.fn().mockResolvedValue({ Id: 'c1', State: { Running: false } }),
        });

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(200);
        expect(nativeRollback).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ Id: 'c1' }),
          expect.objectContaining({ id: 'c1' }),
          expect.anything(),
          expect.objectContaining({ shouldRun: false, reason: 'manual-rollback' }),
        );
        expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
        expect(trigger.recreateSharedNamespaceDependents).toHaveBeenCalledWith(
          expect.anything(),
          'c1',
          'nginx-safety',
          expect.anything(),
          expect.objectContaining({ restored: true }),
        );
      });

      function setupDockerRollback(autoRemove: boolean, waitError?: Error, removalDelay = 0) {
        const imageId = 'sha256:backup';
        let name = '/nginx-safety';
        let running = true;
        let removed = false;
        const original = {
          inspect: vi.fn(async () => {
            if (removed && removalDelay-- <= 0) {
              throw Object.assign(new Error('No such container'), { statusCode: 404 });
            }
            return {
              Id: 'c1',
              Name: name,
              Image: 'sha256:bad',
              State: { Running: running },
              Config: { Image: 'nginx:2.0.0', Labels: {} },
              HostConfig: { AutoRemove: autoRemove },
            };
          }),
          rename: vi.fn(async ({ name: next }: { name: string }) => {
            name = `/${next}`;
          }),
          stop: vi.fn(async () => {
            running = false;
            removed = autoRemove;
          }),
          start: vi.fn(async () => {
            running = true;
          }),
          wait: vi.fn(async () => {
            if (waitError) throw waitError;
            if (removed) throw Object.assign(new Error('No such container'), { statusCode: 404 });
          }),
        };
        const candidate = {
          id: 'backup-id',
          inspect: vi.fn(async () => ({
            Id: 'backup-id',
            Image: imageId,
            State: { Running: false },
          })),
          start: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        };
        const dockerApi = {
          listContainers: async () => [],
          getContainer: vi.fn((ref: string) => (ref === candidate.id ? candidate : original)),
          createContainer: vi.fn().mockResolvedValue(candidate),
        };
        const action = new Docker();
        action.type = 'docker';
        action.name = 'default';
        action.configuration = { autoremovetimeout: 1000 } as never;
        vi.spyOn(action.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockResolvedValue({
          targetImageId: imageId,
        });
        setup({
          getWatcher: vi.fn(() => ({ dockerApi })),
          getCurrentContainer: vi.fn((_api, { id }) => dockerApi.getContainer(id)),
          inspectContainer: vi.fn((handle) => handle.inspect()),
          stopAndRemoveContainer: action.stopAndRemoveContainer.bind(action),
          recreateContainer: action.recreateContainer.bind(action),
          rollbackNativeContainer: action.rollbackNativeContainer.bind(action),
        });
        return { original, candidate, dockerApi };
      }

      test.each([
        ['Docker already auto-removed the running original', undefined, 0],
        [
          'a Docker proxy blocks POST wait and auto-removal is still in progress',
          Object.assign(new Error('Container mutation is not enabled'), { statusCode: 403 }),
          1,
        ],
      ])('returns 200 when %s', async (_case, waitError, removalDelay) => {
        const { original, candidate, dockerApi } = setupDockerRollback(
          true,
          waitError,
          removalDelay,
        );

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(200);
        expect(original.stop).toHaveBeenCalledOnce();
        expect(original.wait).toHaveBeenCalledWith(
          expect.objectContaining({ condition: 'removed' }),
        );
        expect(dockerApi.createContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            Image: 'sha256:backup',
            HostConfig: expect.objectContaining({ AutoRemove: true }),
          }),
        );
        expect(candidate.start).toHaveBeenCalledOnce();
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('rollback-op-1', {
          status: 'rolled-back',
          phase: 'rolled-back',
        });
      });

      test.each([
        ['wait times out', new Error('wait timed out'), 0],
        [
          'a proxy blocks wait and repeated inspections still find the original',
          Object.assign(new Error('Container mutation is not enabled'), { statusCode: 403 }),
          Infinity,
        ],
      ])('reports a clear auto-remove error if %s', async (_case, waitError, removalDelay) => {
        const { dockerApi } = setupDockerRollback(true, waitError, removalDelay);

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(502);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.stringContaining('auto-remove container nginx-safety'),
          }),
        );
        expect(dockerApi.createContainer).not.toHaveBeenCalled();
      });

      test('reports the restored original when the backup exits immediately', async () => {
        const { original, candidate } = setupDockerRollback(false);
        mockUpdateOperation
          .mockReturnValueOnce({ id: 'rollback-op-1' })
          .mockReturnValueOnce({ id: 'rollback-op-1' });
        const lookup = vi
          .spyOn(updateOperationStore, 'getOperationById')
          .mockReturnValue({ id: 'rollback-op-1' } as never);
        try {
          const res = await rollback();

          expect(res.status).toHaveBeenCalledWith(409);
          expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({
              error: expect.stringContaining('the previous container nginx-safety was restored'),
            }),
          );
          expect(candidate.start).toHaveBeenCalledOnce();
          expect(candidate.remove).toHaveBeenCalledOnce();
          expect(await original.inspect()).toMatchObject({
            Name: '/nginx-safety',
            State: { Running: true },
          });
          expect(mockMarkOperationTerminal).toHaveBeenCalledExactlyOnceWith('rollback-op-1', {
            status: 'failed',
            phase: 'rollback-failed',
            lastError:
              'restored container nginx-safety is not running after the rollback; the previous container nginx-safety was restored',
          });
        } finally {
          lookup.mockRestore();
        }
      });

      test('reports deferred native rollback recovery without closing the operation', async () => {
        setup({
          rollbackNativeContainer: vi
            .fn()
            .mockRejectedValue(
              new NativeRollbackRecoveryDeferredError(
                'nginx-safety',
                new Error('internal Docker error'),
              ),
            ),
        });

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(504);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            error:
              'Docker did not confirm restoration of the previous container. Rollback recovery is pending.',
            details: { reason: 'rollback-recovery-pending' },
          }),
        );
        expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
      });

      test.each([
        [
          "isn't running",
          () => Promise.resolve({ Name: '/db', State: { Running: false } }),
          "db, which it joins, isn't running",
        ],
        [
          'is gone',
          () => Promise.reject(Object.assign(new Error('gone'), { statusCode: 404 })),
          'db, which it joins, no longer exists',
        ],
      ])('refuses with 409 when a container it joins %s', async (_label, inspect, reason) => {
        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);
        const trigger = setup({
          getWatcher: vi.fn(() => ({
            dockerApi: { listContainers: async () => [], getContainer: () => ({ inspect }) },
          })),
          inspectContainer: vi
            .fn()
            .mockResolvedValue(joiningSpec({ HostConfig: { PidMode: 'container:db' } })),
        });

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            error: `Nothing was rolled back: ${reason}, so the old version could not be started.`,
          }),
        );
        expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
        expect(trigger.recreateContainer).not.toHaveBeenCalled();
        expect(mockInsertOperation).not.toHaveBeenCalled();
        expect(monitor.signal.aborted).toBe(false);
      });

      test('rolls back when a container it joins was only restarted since', async () => {
        const trigger = setup({
          getWatcher: vi.fn(() => ({
            dockerApi: {
              listContainers: async () => [],
              getContainer: () => ({
                inspect: async () => ({
                  Name: '/db',
                  State: { Running: true, StartedAt: '2026-01-03T00:00:00Z' },
                }),
              }),
            },
          })),
          inspectContainer: vi
            .fn()
            .mockResolvedValue(joiningSpec({ HostConfig: { NetworkMode: 'container:db' } })),
        });

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(200);
        expect(trigger.stopAndRemoveContainer).toHaveBeenCalled();
      });

      test('refuses with 409, before the pull, a rollback that would kill a Drydock', async () => {
        const containers = [
          { Id: 'old-id', Name: '/nginx-safety', State: { Running: true }, HostConfig: {} },
          {
            Id: 'drydock-id',
            Name: '/drydock',
            State: { Running: true },
            HostConfig: { PidMode: 'container:nginx-safety' },
            Config: { Image: 'codeswhat/drydock:1.0.0' },
          },
        ];
        const trigger = setup({
          getWatcher: vi.fn(() => ({
            dockerApi: {
              listContainers: async () => containers,
              getContainer: (id: string) => ({
                inspect: async () => containers.find((candidate) => candidate.Id === id),
              }),
            },
          })),
        });

        const res = await rollback();

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.stringContaining('because drydock shares its PID namespace'),
          }),
        );
        expect(trigger.pullImage).not.toHaveBeenCalled();
        expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
      });

      test('records a rollback operation so state alerts hold off, and closes it as rolled-back', async () => {
        const trigger = setup({ getId: vi.fn(() => 'docker.default') });
        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(mockInsertOperation).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'rollback',
            status: 'in-progress',
            containerId: 'c1',
            containerName: 'nginx-safety',
            fromVersion: '2.0.0',
            toVersion: '1.24',
            triggerName: 'docker.default',
          }),
        );
        // Opened before the container is stopped, closed after it is back.
        expect(mockInsertOperation.mock.invocationCallOrder[0]).toBeLessThan(
          trigger.stopAndRemoveContainer.mock.invocationCallOrder[0],
        );
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('rollback-op-1', {
          status: 'rolled-back',
          phase: 'rolled-back',
        });
      });

      test('closes the rollback operation as failed when the recreate throws', async () => {
        setup({ recreateContainer: vi.fn().mockRejectedValue(new Error('create failed')) });
        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('rollback-op-1', {
          status: 'failed',
          phase: 'rollback-failed',
          lastError: 'create failed',
        });
      });

      test('records updateRollback for the candidate that was rolled back', async () => {
        setup();
        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockUpdateContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            updateRollback: {
              recordedAt: expect.any(String),
              targetDigest: 'sha256:bad',
              targetTag: '2.0.0',
              reason: 'manual-rollback',
              lastError: '',
            },
          }),
        );
      });

      test.each([
        ['its digest with digest watch', true, 'sha256:bad'],
        ['its digest without digest watch', false, 'sha256:bad'],
      ])(
        'records the undone version, not a newer pending one, by %s',
        async (_l, watch, target) => {
          setup();
          mockGetContainer.mockReturnValue({
            ...container,
            image: { ...container.image, digest: { watch, value: 'sha256:bad' } },
            result: { tag: '3.0.0', digest: 'sha256:newer' },
          });
          await getHandler('post', '/:id/rollback')(
            createMockRequest({ params: { id: 'c1' } }),
            createMockResponse(),
          );

          expect(mockUpdateContainer).toHaveBeenCalledWith(
            expect.objectContaining({
              updateRollback: expect.objectContaining({ targetDigest: target }),
            }),
          );
        },
      );

      test('falls back to the running tag when the container carries no digest', async () => {
        setup();
        mockGetContainer.mockReturnValue({
          ...container,
          image: { ...container.image, digest: { watch: true } },
          result: undefined,
        });
        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(mockUpdateContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            updateRollback: expect.objectContaining({ targetDigest: '2.0.0' }),
          }),
        );
      });

      test('does not record updateRollback when the container is missing from Docker', async () => {
        setup({ getCurrentContainer: vi.fn().mockResolvedValue(undefined) });
        const res = createMockResponse();
        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.status).toHaveBeenCalledWith(500);
        expect(mockUpdateContainer).not.toHaveBeenCalled();
      });

      const spec = (Id: string, Image?: string) => ({
        Id,
        State: { Running: true },
        ...(Image ? { Config: { Image } } : {}),
      });

      test.each([
        ['while the backup image was pulled', ['first', 'second']],
        ['while the rollback waited for the lock', ['first', 'first', 'second']],
      ])('refuses when the container is replaced %s', async (_when, ids) => {
        const inspectContainer = vi.fn();
        for (const id of ids) {
          inspectContainer.mockResolvedValueOnce(spec(id));
        }
        const trigger = setup({ inspectContainer });
        const res = createMockResponse();

        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            error:
              'The container was replaced while the rollback was being prepared, so nothing was rolled back. Check the running version and try again.',
          }),
        );
        expect(inspectContainer.mock.invocationCallOrder[0]).toBeLessThan(
          trigger.pullImage.mock.invocationCallOrder[0],
        );
        expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
        expect(mockInsertOperation).not.toHaveBeenCalled();
        expect(mockUpdateContainer).not.toHaveBeenCalled();
      });

      test('leaves the monitor of an update that replaced the container alone', async () => {
        const inspectContainer = vi
          .fn()
          .mockResolvedValueOnce(spec('first'))
          .mockResolvedValue(spec('second'));
        setup({ inspectContainer });
        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);

        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(monitor.signal.aborted).toBe(false);
      });

      test.each([
        ['its tag', 'nginx:2.1.0', '2.1.0', '2.1.0'],
        ['the latest tag it left out', 'nginx', 'latest', 'latest'],
        ['its digest', `nginx:2.1.0@sha256:${'a'.repeat(64)}`, '2.1.0', `sha256:${'a'.repeat(64)}`],
        [
          'its digest alone',
          `nginx@sha256:${'b'.repeat(64)}`,
          undefined,
          `sha256:${'b'.repeat(64)}`,
        ],
        ['an image ID', `sha256:${'c'.repeat(64)}`, undefined, undefined],
        ['an unreadable reference', 'NOT A REFERENCE', undefined, undefined],
      ])(
        'names the undone version of a container the store has not seen by %s',
        async (_by, reference, fromVersion, targetDigest) => {
          setup({ inspectContainer: vi.fn().mockResolvedValue(spec('new-id', reference)) });
          const res = createMockResponse();

          await getHandler('post', '/:id/rollback')(
            createMockRequest({ params: { id: 'c1' } }),
            res,
          );

          expect(res.status).toHaveBeenCalledWith(200);
          expect(mockInsertOperation).toHaveBeenCalledWith(
            expect.objectContaining({ fromVersion }),
          );
          expect(recordAuditEvent).toHaveBeenCalledWith(
            expect.objectContaining({ action: 'rollback', fromVersion }),
          );
          if (targetDigest === undefined) {
            expect(mockUpdateContainer).not.toHaveBeenCalled();
          } else {
            expect(mockUpdateContainer).toHaveBeenCalledWith(
              expect.objectContaining({
                updateRollback: expect.objectContaining({ targetDigest }),
              }),
            );
          }
        },
      );

      test('names the undone version by the stored row while it is the one running', async () => {
        setup({ inspectContainer: vi.fn().mockResolvedValue(spec('c1', 'nginx:9.9.9')) });

        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(mockUpdateContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            updateRollback: expect.objectContaining({ targetDigest: 'sha256:bad' }),
          }),
        );
      });

      test('waits for the container update lock and cancels the monitor before the first change', async () => {
        const trigger = setup({ getUpdateLockKeys: vi.fn(() => ['container:local:nginx-safety']) });
        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const update = withContainerUpdateLocks(['container:local:nginx-safety'], () => held);

        const res = createMockResponse();
        const rollback = getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          res,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(monitor.signal.aborted).toBe(false);
        expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
        let abortedAtStop: boolean | undefined;
        trigger.stopAndRemoveContainer.mockImplementation(async (...args) => {
          args[4].onStop();
          abortedAtStop = monitor.signal.aborted;
        });

        release();
        await update;
        await rollback;

        expect(trigger.getUpdateLockKeys).toHaveBeenCalledWith(container);
        expect(trigger.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
        expect(abortedAtStop).toBe(true);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('leaves the monitor watching when the trigger refuses before the stop', async () => {
        const trigger = setup();
        trigger.stopAndRemoveContainer.mockRejectedValue(new Error('hidden settings'));
        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);

        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(trigger.stopAndRemoveContainer).toHaveBeenCalled();
        expect(monitor.signal.aborted).toBe(false);
        cancelRollbackMonitor(container);
      });

      test('answers a refusal for hidden settings with 409 and its message', async () => {
        const trigger = setup();
        const message =
          'Cannot recreate container nginx. The Docker proxy hides values Drydock needs in Env[0].';
        trigger.stopAndRemoveContainer.mockRejectedValue(new RedactedCreateConfigError(message));
        const res = createMockResponse();

        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ error: message, code: 'conflict' });
        expect(trigger.recreateContainer).not.toHaveBeenCalled();
        // As for the other refusals.
        expect(recordAuditEvent).not.toHaveBeenCalled();
      });

      test("reports a refusal as a failure when the compose file couldn't be put back", async () => {
        const trigger = setup();
        trigger.recreateContainer.mockRejectedValue(
          Object.assign(new RedactedCreateConfigError('hidden'), {
            composeRollbackOutcome: { status: 'rollback-failed' },
          }),
        );
        const res = createMockResponse();

        await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

        expect(res.status).toHaveBeenCalledWith(500);
        expect(recordAuditEvent).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'rollback', status: 'error' }),
        );
      });

      test('has cancelled the monitor after a success the trigger did not announce', async () => {
        setup();
        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);

        await getHandler('post', '/:id/rollback')(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );

        expect(monitor.signal.aborted).toBe(true);
      });
    });

    test('pins the rollback to the backup digest through a registry retag between backup and rollback', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
        imageDigest: 'sha256:beforeretag',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        // The tag was retagged to a different image between backup and
        // rollback: pulling the bare mutable tag would deploy the wrong
        // thing, so only the digest-pinned reference is accepted here.
        pullImage: vi.fn((_dockerApi, _auth, image) => {
          if (image !== 'library/nginx:1.24@sha256:beforeretag') {
            return Promise.reject(new Error(`unexpected pull of mutable reference ${image}`));
          }
          return Promise.resolve();
        }),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.recreateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        mockContainerSpec,
        'library/nginx:1.24@sha256:beforeretag',
        container,
        expect.anything(),
        undefined,
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('resolves a digest from the retained local image when an older backup record has none', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi
          .fn()
          .mockResolvedValue({ imageIdentity: 'library/nginx:1.24@sha256:resolved' }),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.bindPulledImageIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        'library/nginx:1.24',
        container,
        expect.anything(),
        { preferredDigest: null },
      );
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        {},
        'library/nginx:1.24@sha256:resolved',
        expect.anything(),
      );
      expect(mockTrigger.recreateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        mockContainerSpec,
        'library/nginx:1.24@sha256:resolved',
        container,
        expect.anything(),
        undefined,
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('falls back to the mutable tag with a warning when the trigger cannot resolve an older backup digest', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('No digest recorded for the backup of library/nginx:1.24'),
      );
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        {},
        'library/nginx:1.24',
        expect.anything(),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('falls back to the mutable tag with a warning when the identity binder finds no digest', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi.fn().mockResolvedValue({}),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'No digest could be established for the rollback of library/nginx:1.24',
        ),
      );
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        {},
        'library/nginx:1.24',
        expect.anything(),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('refuses the rollback when the security policy requires a digest and none can be resolved', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockTrigger = {
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi
          .fn()
          .mockRejectedValue(
            new Error(
              'Unable to bind security gate to the pulled image for nginx: policy required',
            ),
          ),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.pullImage).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining(
          'Cannot roll back library/nginx:1.24 to an immutable reference',
        ),
        code: 'conflict',
      });
    });

    test('refuses the rollback under a required policy when a same-tag update left the local tag pointing at the running image', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { id: 'sha256:running', registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: 'latest',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const dockerApi = {
        listContainers: async () => [],
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Id: 'sha256:running' }),
        })),
      };
      const mockTrigger = {
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi.fn(),
        getRollbackIdentityBindingPolicy: vi.fn().mockReturnValue('required'),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.bindPulledImageIdentity).not.toHaveBeenCalled();
      expect(mockTrigger.pullImage).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining(
          'Cannot roll back library/nginx:latest to an immutable reference',
        ),
        code: 'conflict',
      });
    });

    test('falls back to the mutable tag with a warning under an optional policy when a same-tag update left the local tag pointing at the running image', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { id: 'sha256:running', registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: 'latest',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const dockerApi = {
        listContainers: async () => [],
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Id: 'sha256:running' }),
        })),
      };
      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi.fn(),
        getRollbackIdentityBindingPolicy: vi.fn().mockReturnValue('optional'),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.bindPulledImageIdentity).not.toHaveBeenCalled();
      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'The local library/nginx:latest tag now points at the running image',
        ),
      );
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        dockerApi,
        {},
        'library/nginx:latest',
        expect.anything(),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('still pins the rollback when the local tag points at a retained image after a tag-to-tag update', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { id: 'sha256:running', registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        containerName: 'nginx',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const dockerApi = {
        listContainers: async () => [],
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Id: 'sha256:retained-old' }),
        })),
      };
      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        bindPulledImageIdentity: vi
          .fn()
          .mockResolvedValue({ imageIdentity: 'library/nginx:1.24@sha256:resolved' }),
        getRollbackIdentityBindingPolicy: vi.fn().mockReturnValue('required'),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.bindPulledImageIdentity).toHaveBeenCalledWith(
        dockerApi,
        'library/nginx:1.24',
        container,
        expect.anything(),
        { preferredDigest: null },
      );
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        dockerApi,
        {},
        'library/nginx:1.24@sha256:resolved',
        expect.anything(),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should rollback successfully with a dockercompose trigger', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const composeTrigger = {
        type: 'dockercompose',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'dockercompose.default': composeTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(composeTrigger.pullImage).toHaveBeenCalled();
      expect(composeTrigger.stopAndRemoveContainer).toHaveBeenCalled();
      expect(composeTrigger.recreateContainer).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container rolled back successfully',
        backup: latestBackup,
      });
      expect(composeTrigger.pullImage).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        {},
        'library/nginx:1.24',
        expect.anything(),
      );
      expect(composeTrigger.recreateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        mockContainerSpec,
        'library/nginx:1.24',
        container,
        expect.anything(),
        undefined,
        undefined,
      );
    });

    test.each([
      ['succeeds', false],
      ['is refused before the stop', true],
    ])(
      'deploys the backup image through the REAL Dockercompose.recreateContainer and %s',
      async (_case, refused) => {
        const handler = getHandler('post', '/:id/rollback');
        const container = {
          id: 'c1',
          name: 'nginx',
          watcher: 'local',
          image: { name: 'nginx', registry: { name: 'hub' }, tag: { value: '1.25' } },
          updateKind: { kind: 'tag', remoteValue: '1.25' },
        };
        const latestBackup = {
          id: 'b1',
          containerName: 'nginx',
          imageName: 'library/nginx',
          imageTag: '1.24',
          imageDigest: 'sha256:kept',
        };
        mockGetContainer.mockReturnValue(container);
        mockGetBackupsByName.mockReturnValue([latestBackup]);

        const currentContainerSpec = {
          Id: 'c1',
          Name: '/nginx',
          Config: { Image: 'nginx:1.25', Env: [], Labels: {} },
          HostConfig: { AutoRemove: false },
          NetworkSettings: { Networks: {} },
          State: { Running: true },
        };
        const containerHandle = {
          inspect: vi.fn().mockResolvedValue(currentContainerSpec),
          stop: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
          rename: vi.fn().mockResolvedValue(undefined),
        };
        const dockerApi = {
          listContainers: async () => [],
          getContainer: vi.fn(() => containerHandle),
          getImage: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({}) })),
          info: vi.fn().mockResolvedValue({}),
        };

        const realCompose = new Dockercompose();
        realCompose.log = {
          info: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
          child: vi.fn().mockReturnThis(),
        } as any;
        realCompose.configuration = {
          dryrun: false,
          backup: false,
          composeFileLabel: 'dd.compose.file',
        } as any;
        vi.spyOn(realCompose, 'resolveComposeServiceContext').mockResolvedValue({
          composeFile: '/opt/drydock/stack.yml',
          composeFiles: ['/opt/drydock/stack.yml'],
          service: 'web',
        } as any);
        vi.spyOn(realCompose, 'mutateComposeFile').mockResolvedValue({} as any);
        const createContainerSpy = vi.spyOn(realCompose, 'createContainer').mockResolvedValue({
          start: vi.fn().mockResolvedValue(undefined),
          inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
        } as any);

        const composeTrigger = {
          type: 'dockercompose',
          getWatcher: vi.fn(() => ({ dockerApi })),
          pullImage: vi.fn().mockResolvedValue(undefined),
          getCurrentContainer: vi.fn().mockResolvedValue(containerHandle),
          inspectContainer: vi.fn().mockResolvedValue(currentContainerSpec),
          stopAndRemoveContainer: realCompose.stopAndRemoveContainer.bind(realCompose),
          recreateContainer: realCompose.recreateContainer.bind(realCompose),
        };
        mockGetState.mockReturnValue({
          trigger: { 'dockercompose.default': composeTrigger },
          registry: {
            hub: {
              getAuthPull: vi.fn().mockResolvedValue({}),
              getImageFullName: (image, tag) => `library/${image.name}:${tag}`,
            },
          },
          watcher: { 'docker.local': { dockerApi } },
        });

        const monitor = new AbortController();
        registerRollbackMonitor(container, monitor);
        let abortedAtStop: boolean | undefined;
        containerHandle.stop.mockImplementation(async () => {
          abortedAtStop = monitor.signal.aborted;
        });
        if (refused) {
          createContainerSpy.mockRejectedValue(new Error('create refused'));
        }

        const req = createMockRequest({ params: { id: 'c1' } });
        const res = createMockResponse();
        await handler(req, res);

        // The container's own update candidate resolves to nginx:1.25, which is
        // what the runtime refresh used to re-derive for itself while the compose
        // file was rewritten to the backup and the response still said success.
        expect(createContainerSpy).toHaveBeenCalledWith(
          dockerApi,
          expect.objectContaining({ Image: 'library/nginx:1.24@sha256:kept' }),
          'nginx',
          expect.anything(),
        );
        if (refused) {
          expect(containerHandle.stop).not.toHaveBeenCalled();
          expect(monitor.signal.aborted).toBe(false);
          cancelRollbackMonitor(container);
          return;
        }
        expect(abortedAtStop).toBe(true);
        expect(res.status).toHaveBeenCalledWith(200);
      },
    );

    test('should rollback successfully when a valid backupId is provided', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' } },
      };
      const selectedBackup = {
        id: 'b2',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'library/nginx',
        imageTag: '1.25',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackup.mockReturnValue(selectedBackup);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockGetBackup).toHaveBeenCalledWith('b2');
      expect(mockIsBackupInScope).toHaveBeenCalledWith(selectedBackup, {
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
      });
      expect(mockGetBackupsByName).not.toHaveBeenCalled();
      expect(mockTrigger.pullImage).toHaveBeenCalled();
      expect(mockTrigger.stopAndRemoveContainer).toHaveBeenCalled();
      expect(mockTrigger.recreateContainer).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container rolled back successfully',
        backup: selectedBackup,
      });
    });

    test('restores a named backup whose image name the container registry resolves', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const selectedBackup = {
        id: 'b2',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'registry-1.docker.io/library/nginx',
        imageTag: '1.25',
      };
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub' }, name: 'library/nginx' },
      });
      mockGetBackup.mockReturnValue(selectedBackup);
      const trigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': trigger },
        registry: {
          hub: {
            getAuthPull: vi.fn().mockResolvedValue({}),
            getImageFullName: vi.fn((_image, tag) => `registry-1.docker.io/library/nginx:${tag}`),
          },
        },
      });

      const res = createMockResponse();
      await handler(createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } }), res);

      expect(trigger.recreateContainer).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should roll back without registry credentials when the named registry does not serve the image', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'hub', url: 'attacker.example' } },
      };
      const selectedBackup = {
        id: 'b2',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'library/nginx',
        imageTag: '1.25',
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackup.mockReturnValue(selectedBackup);
      const getAuthPull = vi.fn().mockResolvedValue({ username: 'u', password: 'p' });
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull, match: vi.fn(() => false) } },
      });

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(getAuthPull).not.toHaveBeenCalled();
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        expect.any(String),
        expect.anything(),
      );
      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not serve the image registry'),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should roll back without registry credentials when the backup reference names another host', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'myreg', url: 'https://myreg.example.com/v2' } },
      };
      const selectedBackup = {
        id: 'b2',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'old.example.com/app',
        imageTag: '1',
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackup.mockReturnValue(selectedBackup);
      const getAuthPull = vi.fn().mockResolvedValue({ username: 'u', password: 'p' });
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { myreg: { getAuthPull, match: vi.fn(() => true) } },
      });

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(getAuthPull).not.toHaveBeenCalled();
      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        'old.example.com/app:1',
        expect.anything(),
      );
      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not serve the image registry'),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should hand the registry credential over when the backup reference stays on the registry host', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: { registry: { name: 'myreg', url: 'https://myreg.example.com:443/v2' } },
      };
      const selectedBackup = {
        id: 'b2',
        containerName: 'nginx',
        containerIdentityKey: '::local::nginx',
        imageName: 'myreg.example.com/app',
        imageTag: '1',
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackup.mockReturnValue(selectedBackup);
      const credential = { username: 'u', password: 'p' };
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { myreg: { getAuthPull, match: vi.fn(() => true) } },
      });

      const req = createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b2' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockTrigger.pullImage).toHaveBeenCalledWith(
        expect.anything(),
        credential,
        'myreg.example.com/app:1',
        expect.anything(),
      );
    });

    test('should return 500 when current container cannot be found in Docker', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      const latestBackup = {
        id: 'b1',
        containerId: 'c1',
        imageName: 'library/nginx',
        imageTag: '1.24',
      };

      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([latestBackup]);

      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(undefined),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container not found in Docker',
        code: 'internal-error',
      });
    });

    test('should return 500 when rollback fails', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);

      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockRejectedValue(new Error('Pull failed')),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('should stringify non-Error rollback failures', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);

      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockRejectedValue('pull failed as string'),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('cleans up an orphaned candidate attached to a recreateContainer failure', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);

      const orphanCandidate = {
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      const connectError = new Error('connect EACCES: denied by socket proxy');
      attachCreatedContainerCandidate(connectError, orphanCandidate);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockRejectedValue(connectError),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(orphanCandidate.stop).toHaveBeenCalledTimes(1);
      expect(orphanCandidate.remove).toHaveBeenCalledWith({ force: true });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('warns but still reports rollback error when orphaned-candidate cleanup itself fails', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);

      const orphanCandidate = {
        stop: vi.fn().mockRejectedValue(new Error('stop exploded')),
        remove: vi.fn().mockRejectedValue('remove exploded as string'),
      };
      const connectError = new Error('connect EACCES: denied by socket proxy');
      attachCreatedContainerCandidate(connectError, orphanCandidate);

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockRejectedValue(connectError),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        'Unable to stop orphaned replacement container nginx (stop exploded)',
      );
      expect(mockBackupLog.warn).toHaveBeenCalledWith(
        'Unable to remove orphaned replacement container nginx (remove exploded as string)',
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('recovers the orphan through the REAL Docker.recreateContainer create-then-start path when start fails', async () => {
      const handler = getHandler('post', '/:id/rollback');
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { registry: { name: 'hub' } },
      };
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([
        {
          id: 'b1',
          containerId: 'c1',
          imageName: 'library/nginx',
          imageTag: '1.24',
        },
      ]);

      const realDocker = new Docker();
      vi.spyOn(realDocker, 'cloneContainer').mockReturnValue({ Name: '/nginx' });

      const newContainerHandle = {
        start: vi.fn().mockRejectedValue(new Error('start failed: denied by socket proxy')),
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      const dockerApi = {
        listContainers: async () => [],
        createContainer: vi.fn().mockResolvedValue(newContainerHandle),
      };

      const mockCurrentContainer = {};
      const mockContainerSpec = { Id: 'c1', State: { Running: true } };
      const mockTrigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue(mockCurrentContainer),
        inspectContainer: vi.fn().mockResolvedValue(mockContainerSpec),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: realDocker.recreateContainer.bind(realDocker),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': mockTrigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
      });

      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(dockerApi.createContainer).toHaveBeenCalledTimes(1);
      expect(newContainerHandle.start).toHaveBeenCalledTimes(1);
      expect(newContainerHandle.stop).toHaveBeenCalledTimes(1);
      expect(newContainerHandle.remove).toHaveBeenCalledWith({ force: true });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });
  });

  describe('rollback edge handling', () => {
    const container = {
      id: 'c1',
      name: 'nginx-edge',
      watcher: 'local',
      image: { registry: { name: 'hub' }, tag: { value: '2.0.0' } },
    };
    const edgeBackup = {
      id: 'b1',
      containerId: 'c1',
      containerName: 'nginx-edge',
      containerIdentityKey: '::local::nginx-edge',
      imageName: 'library/nginx',
      imageTag: '1.24',
      imageDigest: `sha256:${'a'.repeat(64)}`,
    };

    function setup(overrides = {}, registryOverrides = {}) {
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([edgeBackup]);
      mockGetBackup.mockReturnValue(edgeBackup);
      const trigger = {
        type: 'docker',
        getWatcher: vi.fn(() => ({ dockerApi: { listContainers: async () => [] } })),
        pullImage: vi.fn().mockResolvedValue(undefined),
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn().mockResolvedValue({ Id: 'old-id', State: { Running: true } }),
        stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
        recreateContainer: vi.fn().mockResolvedValue(undefined),
        recreateSharedNamespaceDependents: vi.fn().mockResolvedValue([]),
        ...overrides,
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.default': trigger },
        registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}), ...registryOverrides } },
      });
      return trigger;
    }

    test('does not treat a non-string trigger name as a Portainer origin', async () => {
      setup();
      mockGetBackupsByName.mockReturnValue([
        { ...edgeBackup, triggerName: { toString: () => 'portainer.default' } },
      ]);
      const res = createMockResponse();
      await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('lists every backup when the container image carries no registry', () => {
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx-edge', image: {} });
      mockGetBackupsByName.mockReturnValue([edgeBackup]);
      const res = createMockResponse();
      getHandler('get', '/:id/backups')(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.json).toHaveBeenCalledWith({ data: [edgeBackup], total: 1 });
    });

    test.each([
      ['no registry state', undefined],
      ['a registry state without registries', {}],
    ])('lists every backup when there is %s', (_label, state) => {
      mockGetContainer.mockReturnValue(container);
      mockGetBackupsByName.mockReturnValue([edgeBackup]);
      mockGetState.mockReturnValue(state);
      const res = createMockResponse();
      getHandler('get', '/:id/backups')(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.json).toHaveBeenCalledWith({ data: [edgeBackup], total: 1 });
    });

    test('accepts an explicit backupId when the registry cannot name the image', async () => {
      const trigger = setup();
      const res = createMockResponse();
      await getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' }, body: { backupId: 'b1' } }),
        res,
      );

      expect(trigger.pullImage).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container rolled back successfully',
        backup: edgeBackup,
      });
    });

    test('looks the current container up by name', async () => {
      const trigger = setup();
      await getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        createMockResponse(),
      );

      expect(trigger.getCurrentContainer).toHaveBeenCalledWith(
        expect.objectContaining({ listContainers: expect.any(Function) }),
        { id: 'nginx-edge' },
      );
    });

    test('records the manual-rollback reason on the rollback operation', async () => {
      setup();
      await getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        createMockResponse(),
      );

      expect(mockInsertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ rollbackReason: 'manual-rollback' }),
      );
    });

    test('takes the default container lock when the trigger names no lock keys', async () => {
      const trigger = setup();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const update = withContainerUpdateLocks([buildContainerLockKey(container)], () => held);

      const res = createMockResponse();
      const rollback = getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        res,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();

      release();
      await update;
      await rollback;
      expect(trigger.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('bypasses the global update cap while rolling back', async () => {
      setup();
      vi.mocked(withContainerUpdateLocks).mockClear();
      await getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        createMockResponse(),
      );

      expect(withContainerUpdateLocks).toHaveBeenCalledWith(
        [buildContainerLockKey(container)],
        expect.any(Function),
        { bypassGlobalCap: true },
      );
    });

    test('reserves the Docker host before pulling a backup through replacement', async () => {
      const key = dockerHostKey(container.watcher);
      const finishCleanup = tryAcquireDockerHostCleanup(key)!;
      const checkHost = vi.fn(async () => {
        expect(getDockerHostActivity(key)).toBe('update');
        expect(tryAcquireDockerHostCleanup(key)).toBeUndefined();
      });
      const trigger = setup({ pullImage: checkHost, recreateContainer: checkHost });
      const res = createMockResponse();
      const rollback = getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        res,
      );
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(trigger.pullImage).not.toHaveBeenCalled();
      } finally {
        finishCleanup();
        await rollback;
      }
      expect(checkHost).toHaveBeenCalledTimes(2);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(getDockerHostActivity(key)).toBeUndefined();
    });

    test('audits a failed rollback with the rollback action', async () => {
      setup({ pullImage: vi.fn().mockRejectedValue(new Error('Pull failed')) });
      await getHandler('post', '/:id/rollback')(
        createMockRequest({ params: { id: 'c1' } }),
        createMockResponse(),
      );

      expect(recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'rollback',
          status: 'error',
          details: 'Pull failed',
        }),
      );
    });
  });
});

describe('manual rollback of the container that was inspected', () => {
  // The stored row: right after an update it still names the removed container.
  const row = {
    id: 'c1',
    name: 'nginx',
    watcher: 'local',
    image: { name: 'nginx', registry: { name: 'hub' }, tag: { value: '2.0.0' } },
  };
  const spec = (Id: string) => ({ Id, State: { Running: true } });

  function setup({
    holder = () => 'new-id',
    inspect,
    dockerApi = { listContainers: async () => [] },
  }: any = {}) {
    mockGetContainer.mockReturnValue(row);
    mockGetBackupsByName.mockReturnValue([
      { id: 'b1', containerName: 'nginx', imageName: 'library/nginx', imageTag: '1.24' },
    ]);
    const resyncRecreatedContainer = vi.fn().mockResolvedValue(undefined);
    const trigger = {
      type: 'docker',
      getWatcher: vi.fn(() => ({ dockerApi, resyncRecreatedContainer })),
      pullImage: vi.fn().mockResolvedValue(undefined),
      // A handle goes on naming what it was asked for.
      getCurrentContainer: vi.fn(async (_api: unknown, { id }: { id: string }) => ({ ref: id })),
      inspectContainer: vi.fn(
        inspect ??
          (async ({ ref }: { ref: string }) => {
            if (ref !== 'nginx' && ref !== holder()) {
              throw Object.assign(new Error(`no such container: ${ref}`), { statusCode: 404 });
            }
            return spec(holder());
          }),
      ),
      stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
      recreateContainer: vi.fn().mockResolvedValue(undefined),
      recreateSharedNamespaceDependents: vi.fn().mockResolvedValue([]),
    };
    mockGetState.mockReturnValue({
      trigger: { 'docker.default': trigger },
      registry: { hub: { getAuthPull: vi.fn().mockResolvedValue({}) } },
    });
    return trigger;
  }

  async function rollback() {
    const res = createMockResponse();
    await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);
    return res;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
    mockInsertOperation.mockReturnValue({ id: 'rollback-op-1' });
  });

  test('stops and recreates by the inspected id, keeping the row for records', async () => {
    const trigger = setup();

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(trigger.stopAndRemoveContainer).toHaveBeenCalledWith(
      { ref: 'new-id' },
      spec('new-id'),
      { ...row, id: 'new-id' },
      expect.anything(),
      expect.anything(),
    );
    expect(trigger.recreateContainer.mock.calls[0][3]).toStrictEqual({ ...row, id: 'new-id' });
    expect(trigger.recreateSharedNamespaceDependents.mock.calls[0][4].container).toBe(row);
    expect(trigger.getWatcher.mock.results[0].value.resyncRecreatedContainer).toHaveBeenCalledWith(
      row,
    );
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ container: row }));
    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({ containerId: 'c1' }),
    );
  });

  test('never stops a container that took the name after the inspection', async () => {
    let holder = 'new-id';
    let listings = 0;
    // The Drydock check lists first; the sharer record lists under the lock.
    const listContainers = async () => {
      listings += 1;
      if (listings === 2) {
        holder = 'newer-id';
      }
      return [];
    };
    const trigger = setup({ holder: () => holder, dockerApi: { listContainers } });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('was replaced') }),
    );
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('answers 409 when the id is followed to a replacement', async () => {
    // The trigger follows ids it replaced itself, so the handle can land on a newer one.
    const trigger = setup({
      inspect: async ({ ref }: { ref: string }) => spec(ref === 'nginx' ? 'new-id' : 'newer-id'),
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
  });

  test('reports another failure to read the container by its id', async () => {
    const trigger = setup({
      inspect: async ({ ref }: { ref: string }) => {
        if (ref === 'new-id') {
          throw Object.assign(new Error('daemon busy'), { statusCode: 500 });
        }
        return spec('new-id');
      },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
  });

  const composeLabels = {
    'com.docker.compose.project': 'stack',
    'com.docker.compose.service': 'web',
  };
  /** A container the store has not seen, under the name, both by name and by id. */
  const unseen = (fields: Record<string, unknown>) => async () => ({
    ...spec('new-id'),
    ...fields,
  });

  test.each([
    ['another image', { Image: 'caddy:2' }],
    ['another repository on the same registry', { Image: 'ghcr.io/other/nginx:2.0.0' }],
    [
      'another Compose project',
      { Image: 'nginx:2.0.0', Labels: { 'com.docker.compose.project': 'other' } },
    ],
    [
      'another Compose service',
      { Image: 'nginx:2.0.0', Labels: { ...composeLabels, 'com.docker.compose.service': 'api' } },
    ],
  ])('refuses to remove %s that took the name of a stale row', async (_name, Config) => {
    const trigger = setup({ inspect: unseen({ Config }) });
    mockGetContainer.mockReturnValue({ ...row, labels: composeLabels });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('was replaced') }),
    );
    expect(trigger.pullImage).not.toHaveBeenCalled();
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
  });

  test.each([
    ["Docker Hub's long name", 'nginx', { Config: { Image: 'docker.io/library/nginx:2.0.0' } }],
    ['the library prefix', 'library/nginx', { Config: { Image: 'nginx:2.0.0' } }],
    ['another registry host', 'nginx', { Config: { Image: 'mirror.example.com:5000/nginx:2' } }],
    ['an image id', 'nginx', { Config: { Image: `sha256:${'c'.repeat(64)}` } }],
    [
      'a short image id',
      'nginx',
      { Config: { Image: 'abcdef123456' }, Image: `sha256:abcdef123456${'0'.repeat(52)}` },
    ],
    ['no readable name', 'nginx', { Config: { Image: 'NOT A REFERENCE' } }],
    ['no image at all', 'nginx', { Config: {} }],
    ['no stored name', undefined, { Config: { Image: 'caddy:2' } }],
    [
      'a stored row named by its image id',
      `library/sha256:${'d'.repeat(64)}`,
      { Config: { Image: 'caddy:2' } },
    ],
    [
      'no Compose labels of its own',
      'nginx',
      { Config: { Image: 'nginx:2.0.0', Labels: { unrelated: 'yes' } } },
    ],
  ])('rolls back a stale row that differs only by %s', async (_name, storedName, fields) => {
    setup({ inspect: unseen(fields) });
    mockGetContainer.mockReturnValue({
      ...row,
      labels: composeLabels,
      image: { ...row.image, name: storedName },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('records no undone version for an unseen container created from a short image ID', async () => {
    setup({
      inspect: unseen({
        Config: { Image: 'abcdef123456' },
        Image: `sha256:abcdef123456${'0'.repeat(52)}`,
      }),
    });
    mockGetContainer.mockReturnValue({
      ...row,
      image: { ...row.image, digest: { watch: true, value: 'sha256:bad' } },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ fromVersion: undefined }),
    );
    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({ fromVersion: undefined }),
    );
    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['while the backup image was pulled', 2],
    ['while the rollback waited for the lock', 3],
  ])('answers 409 when the container is removed %s', async (_when, goneFrom) => {
    let lookups = 0;
    const trigger = setup({
      inspect: async () => {
        lookups += 1;
        if (lookups >= goneFrom) {
          throw Object.assign(new Error('no such container'), { statusCode: 404 });
        }
        return spec('new-id');
      },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('was replaced') }),
    );
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('reports another failure to read the container again by its name', async () => {
    let lookups = 0;
    const trigger = setup({
      inspect: async () => {
        lookups += 1;
        if (lookups > 1) {
          throw Object.assign(new Error('daemon busy'), { statusCode: 500 });
        }
        return spec('new-id');
      },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
  });

  test('does not compare the image of the container the row is about', async () => {
    setup({
      holder: () => 'c1',
      inspect: async () => ({ ...spec('c1'), Config: { Image: 'caddy:2' } }),
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('answers 409 when the container taken by id has been renamed', async () => {
    const trigger = setup({
      inspect: async ({ ref }: { ref: string }) => ({
        ...spec('new-id'),
        Name: ref === 'nginx' ? '/nginx' : '/nginx-old',
      }),
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('resolves a backup without a digest against the inspected image, not the stored row', async () => {
    const trigger = Object.assign(
      setup({
        dockerApi: { getImage: () => ({ inspect: async () => ({ Id: 'sha256:new' }) }) },
        inspect: unseen({ Image: 'sha256:new' }),
      }),
      {
        bindPulledImageIdentity: vi
          .fn()
          .mockResolvedValue({ imageIdentity: 'library/nginx@sha256:newdigest' }),
        getRollbackIdentityBindingPolicy: () => 'required',
      },
    );
    mockGetContainer.mockReturnValue({ ...row, image: { ...row.image, id: 'sha256:old' } });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(trigger.bindPulledImageIdentity).not.toHaveBeenCalled();
    expect(trigger.pullImage).not.toHaveBeenCalled();
  });

  test('refuses when a container it joins goes down while the sharers are recorded', async () => {
    let ownerUp = true;
    let listings = 0;
    const trigger = setup({
      dockerApi: {
        // The Drydock check lists first; the sharer record lists under the lock.
        listContainers: async () => {
          listings += 1;
          ownerUp = listings < 2;
          return [];
        },
        getContainer: () => ({
          inspect: async () => ({ Name: '/db', State: { Running: ownerUp } }),
        }),
      },
      inspect: unseen({ HostConfig: { PidMode: 'container:db' } }),
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining("db, which it joins, isn't") }),
    );
    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('rolls back right after an update through the REAL Dockercompose.recreateContainer', async () => {
    mockGetContainer.mockReturnValue(row);
    mockGetBackupsByName.mockReturnValue([
      { id: 'b1', containerName: 'nginx', imageName: 'library/nginx', imageTag: '1.24' },
    ]);
    const running = {
      Id: 'new-id',
      Name: '/nginx',
      Config: { Image: 'nginx:2.0.0', Env: [], Labels: {} },
      HostConfig: { AutoRemove: false },
      NetworkSettings: { Networks: {} },
      State: { Running: true },
    };
    const handle = {
      inspect: vi.fn().mockResolvedValue(running),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
    };
    const gone = {
      inspect: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('no such container'), { statusCode: 404 })),
    };
    const dockerApi = {
      listContainers: async () => [],
      getContainer: vi.fn((ref: string) => (ref === 'c1' ? gone : handle)),
      getImage: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({}) })),
      info: vi.fn().mockResolvedValue({}),
    };
    const resyncRecreatedContainer = vi.fn().mockResolvedValue(undefined);
    const realCompose = new Dockercompose();
    realCompose.log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      child: vi.fn().mockReturnThis(),
    } as any;
    realCompose.configuration = {
      dryrun: false,
      backup: false,
      composeFileLabel: 'dd.compose.file',
    } as any;
    vi.spyOn(realCompose, 'resolveComposeServiceContext').mockResolvedValue({
      composeFile: '/opt/drydock/stack.yml',
      composeFiles: ['/opt/drydock/stack.yml'],
      service: 'web',
    } as any);
    vi.spyOn(realCompose, 'mutateComposeFile').mockResolvedValue({} as any);
    const createContainerSpy = vi.spyOn(realCompose, 'createContainer').mockResolvedValue({
      start: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    } as any);
    mockGetState.mockReturnValue({
      trigger: {
        'dockercompose.default': {
          type: 'dockercompose',
          getWatcher: vi.fn(() => ({ dockerApi, resyncRecreatedContainer })),
          pullImage: vi.fn().mockResolvedValue(undefined),
          getCurrentContainer: realCompose.getCurrentContainer.bind(realCompose),
          inspectContainer: realCompose.inspectContainer.bind(realCompose),
          stopAndRemoveContainer: realCompose.stopAndRemoveContainer.bind(realCompose),
          recreateContainer: realCompose.recreateContainer.bind(realCompose),
        },
      },
      registry: {
        hub: {
          getAuthPull: vi.fn().mockResolvedValue({}),
          getImageFullName: (image, tag) => `library/${image.name}:${tag}`,
        },
      },
      watcher: { 'docker.local': { dockerApi } },
    });

    const res = await rollback();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(resyncRecreatedContainer).toHaveBeenCalledWith(row);
    expect(createContainerSpy).toHaveBeenCalledWith(
      dockerApi,
      expect.objectContaining({ Image: 'library/nginx:1.24' }),
      'nginx',
      expect.anything(),
    );
  });
});

describe('rollback through a dry-run update action', () => {
  const DRY_RUN_ERROR =
    "This container's update action is in dry-run mode, so it can't be rolled back. Turn off DRYRUN on the action to roll back.";
  const composeLabels = {
    'com.docker.compose.project': 'stack',
    'com.docker.compose.project.config_files': '/opt/drydock/stack.yml',
    'com.docker.compose.service': 'web',
  };
  const container = {
    id: 'c1',
    name: 'nginx',
    watcher: 'local',
    labels: composeLabels,
    image: { name: 'nginx', registry: { name: 'hub' }, tag: { value: '1.25' } },
    updateKind: { kind: 'tag', remoteValue: '1.25' },
  };
  const latestBackup = {
    id: 'b1',
    containerName: 'nginx',
    imageName: 'library/nginx',
    imageTag: '1.24',
    imageDigest: 'sha256:kept',
  };
  const currentContainerSpec = {
    Id: 'c1',
    Name: '/nginx',
    Config: { Image: 'nginx:1.25', Env: [], Labels: composeLabels },
    HostConfig: { AutoRemove: false },
    NetworkSettings: { Networks: {} },
    State: { Running: true },
  };
  const dockerApi = {
    listContainers: async () => [],
    getContainer: vi.fn(),
    getImage: vi.fn(),
    info: vi.fn(),
  };

  /** A real action with the Docker calls a rollback makes spied out. */
  function createAction(type: 'docker' | 'dockercompose', dryrun: boolean) {
    const action = type === 'docker' ? new Docker() : new Dockercompose();
    action.type = type;
    action.name = dryrun ? 'preview' : 'live';
    action.configuration = { dryrun, backup: false, prune: false } as any;
    action.log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      child: vi.fn().mockReturnThis(),
    } as any;
    vi.spyOn(action, 'getWatcher').mockReturnValue({ dockerApi } as any);
    vi.spyOn(action, 'getCurrentContainer').mockResolvedValue({} as any);
    vi.spyOn(action, 'inspectContainer').mockResolvedValue(currentContainerSpec as any);
    return {
      action,
      pullImage: vi.spyOn(action, 'pullImage').mockResolvedValue(),
      stopAndRemove: vi.spyOn(action, 'stopAndRemoveContainer').mockResolvedValue(undefined as any),
      recreate: vi.spyOn(action, 'recreateContainer').mockResolvedValue(undefined as any),
      nativeRollback: vi
        .spyOn(action, 'rollbackNativeContainer')
        .mockResolvedValue('rollback-op-1'),
    };
  }

  async function rollback(...actions: ReturnType<typeof createAction>[]) {
    mockGetState.mockReturnValue({
      trigger: Object.fromEntries(actions.map(({ action }) => [action.getId(), action])),
      registry: {
        hub: {
          getAuthPull: vi.fn().mockResolvedValue({}),
          getImageFullName: (image, tag) => `library/${image.name}:${tag}`,
        },
      },
      watcher: { 'docker.local': { dockerApi } },
    });
    const res = createMockResponse();
    await getHandler('post', '/:id/rollback')(createMockRequest({ params: { id: 'c1' } }), res);
    return res;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
    mockInsertOperation.mockReturnValue({ id: 'rollback-op-1' });
    mockGetContainer.mockReturnValue(container);
    mockGetBackupsByName.mockReturnValue([latestBackup]);
  });

  test.each(['docker', 'dockercompose'] as const)(
    'answers 409 and touches nothing when the only %s action is in dry-run mode',
    async (type) => {
      const preview = createAction(type, true);
      const monitor = new AbortController();
      registerRollbackMonitor(container, monitor);

      const res = await rollback(preview);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({ error: DRY_RUN_ERROR, code: 'conflict' });
      expect(preview.pullImage).not.toHaveBeenCalled();
      expect(preview.stopAndRemove).not.toHaveBeenCalled();
      expect(preview.recreate).not.toHaveBeenCalled();
      expect(preview.nativeRollback).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
      expect(monitor.signal.aborted).toBe(false);
    },
  );

  test('rolls back through a compatible action that is not in dry-run mode', async () => {
    const preview = createAction('dockercompose', true);
    const live = createAction('docker', false);

    const res = await rollback(preview, live);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(live.nativeRollback).toHaveBeenCalledTimes(1);
    expect(preview.pullImage).not.toHaveBeenCalled();
    expect(preview.recreate).not.toHaveBeenCalled();
  });
});
