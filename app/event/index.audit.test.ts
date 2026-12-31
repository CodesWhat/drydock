import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Container } from '../model/container.js';

const { mockInsertAudit, mockInc, mockGetAuditCounter } = vi.hoisted(() => ({
  mockInsertAudit: vi.fn(),
  mockInc: vi.fn(),
  mockGetAuditCounter: vi.fn(),
}));

vi.mock('../store/audit.js', () => ({
  insertAudit: mockInsertAudit,
}));

vi.mock('../prometheus/audit.js', () => ({
  getAuditCounter: mockGetAuditCounter,
}));

async function loadEventModule() {
  vi.resetModules();
  return import('./index.js');
}

describe('event default audit listeners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuditCounter.mockReturnValue({ inc: mockInc });
  });

  test('records resource threshold transitions and unregisters listeners', async () => {
    const event = await loadEventModule();
    const handler = vi.fn();
    const unregister = event.registerContainerResourceThreshold(handler);
    const payload = {
      metric: 'cpu',
      state: 'firing',
      container: {
        name: 'web',
        watcher: 'local',
        agent: 'nas',
        image: { name: 'nginx' },
      } as Container,
      containerName: 'web',
      value: 175,
      limit: 150,
      forSeconds: 60,
      timestamp: '2026-12-31T00:00:00.000Z',
    } as const;

    await event.emitContainerResourceThreshold(payload);
    expect(handler).toHaveBeenCalledExactlyOnceWith(payload);
    expect(mockInsertAudit).toHaveBeenCalledWith({
      id: '',
      action: 'container-resource-threshold',
      containerName: 'web',
      containerIdentityKey: 'nas::local::web',
      containerImage: 'nginx',
      timestamp: payload.timestamp,
      status: 'error',
      details: 'CPU 175%, limit 150%, firing',
    });

    unregister();
    await event.emitContainerResourceThreshold({ ...payload, state: 'recovered', value: 149 });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mockInsertAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'info', details: 'CPU 149%, limit 150%, recovered' }),
    );
    expect(mockInc).toHaveBeenCalledTimes(2);
    expect(mockInc).toHaveBeenCalledWith({ action: 'container-resource-threshold' });
  });

  test('should emit self-update-starting event', async () => {
    const event = await loadEventModule();
    const handler = vi.fn();
    event.registerSelfUpdateStarting(handler);

    await event.emitSelfUpdateStarting({
      opId: 'op-123',
      requiresAck: true,
      ackTimeoutMs: 2000,
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({
      opId: 'op-123',
      requiresAck: true,
      ackTimeoutMs: 2000,
    });
  });

  test('should record update-available audits when container report has update', async () => {
    const event = await loadEventModule();

    await event.emitContainerReport({
      container: {
        name: 'nginx',
        updateAvailable: true,
        image: { name: 'library/nginx' },
        updateKind: { localValue: '1.24', remoteValue: '1.25' },
      },
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-available',
        containerName: 'nginx',
        containerImage: 'library/nginx',
        fromVersion: '1.24',
        toVersion: '1.25',
        status: 'info',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-available' });
  });

  test('should skip update-available audit when no update exists', async () => {
    const event = await loadEventModule();

    await event.emitContainerReport({
      container: {
        name: 'nginx',
        updateAvailable: false,
      },
    });

    expect(mockInsertAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-available',
      }),
    );
  });

  test('should record update-applied audits', async () => {
    const event = await loadEventModule();

    await event.emitContainerUpdateApplied('container-123');

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-applied',
        containerName: 'container-123',
        status: 'success',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-applied' });
  });

  test('should record update-applied audits from object payloads', async () => {
    const event = await loadEventModule();

    await event.emitContainerUpdateApplied({
      containerName: 'container-456',
      container: { id: 'c1', name: 'nginx', watcher: 'local' },
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-applied',
        containerName: 'container-456',
        status: 'success',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-applied' });
  });

  test('should record update-failed audits', async () => {
    const event = await loadEventModule();

    await event.emitContainerUpdateFailed({
      containerName: 'api',
      error: 'pull denied',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-failed',
        containerName: 'api',
        status: 'error',
        details: 'pull denied',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-failed' });
  });

  test('should record container added and removed audits with fallback names', async () => {
    const event = await loadEventModule();

    event.emitContainerAdded({ name: 'web', image: { name: 'app/web' } });
    event.emitContainerAdded({ id: 'container-id-only', image: { name: 'app/id' } });
    event.emitContainerRemoved({ id: 'removed-id', image: { name: 'app/removed' } });
    event.emitContainerRemoved({});

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-added',
        containerName: 'web',
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-added',
        containerName: 'container-id-only',
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-removed',
        containerName: 'removed-id',
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-removed',
        containerName: '',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'container-added' });
    expect(mockInc).toHaveBeenCalledWith({ action: 'container-removed' });
  });

  test('should record container-update audit with status details', async () => {
    const event = await loadEventModule();

    event.emitContainerUpdated({
      name: 'nginx',
      status: 'running',
      image: { name: 'library/nginx' },
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-update',
        containerName: 'nginx',
        containerImage: 'library/nginx',
        status: 'info',
        details: 'status: running',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'container-update' });
  });

  test('should record container-update audit with id fallback and no status', async () => {
    const event = await loadEventModule();

    event.emitContainerUpdated({ id: 'abc123' });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-update',
        containerName: 'abc123',
        details: undefined,
      }),
    );
  });

  test('should record security-alert audits', async () => {
    const event = await loadEventModule();

    await event.emitSecurityAlert({
      containerName: 'docker_local_nginx',
      details: 'critical=1, high=2',
      blockingCount: 3,
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'security-alert',
        containerName: 'docker_local_nginx',
        status: 'error',
        details: 'critical=1, high=2; blocking=3',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'security-alert' });
  });

  test('should omit blocking suffix when security alert blockingCount is not positive', async () => {
    const event = await loadEventModule();

    await event.emitSecurityAlert({
      containerName: 'docker_local_nginx',
      details: 'critical=1, high=2',
      blockingCount: 0,
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'security-alert',
        details: 'critical=1, high=2',
      }),
    );
  });

  test('should deduplicate repeated security-alert audits within the dedupe window', async () => {
    const event = await loadEventModule();

    await event.emitSecurityAlert({
      containerName: 'docker_local_nginx',
      details: 'critical=1, high=2',
      blockingCount: 3,
    });
    await event.emitSecurityAlert({
      containerName: 'docker_local_nginx',
      details: 'critical=1, high=2',
      blockingCount: 3,
    });

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(mockInc).toHaveBeenCalledTimes(1);
    expect(mockInc).toHaveBeenCalledWith({ action: 'security-alert' });
  });

  test('should record agent-disconnect audits', async () => {
    const event = await loadEventModule();

    await event.emitAgentDisconnected({
      agentName: 'edge-a',
      reason: 'SSE connection lost',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-disconnect',
        containerName: 'edge-a',
        status: 'error',
        details: 'SSE connection lost',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'agent-disconnect' });
  });

  test('should record agent-disconnect audits without a reason', async () => {
    const event = await loadEventModule();

    await event.emitAgentDisconnected({
      agentName: 'edge-b',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-disconnect',
        containerName: 'edge-b',
        details: undefined,
      }),
    );
  });

  test('should deduplicate repeated agent-disconnect audits within the dedupe window', async () => {
    const event = await loadEventModule();

    await event.emitAgentDisconnected({
      agentName: 'edge-a',
      reason: 'SSE connection lost',
    });
    await event.emitAgentDisconnected({
      agentName: 'edge-a',
      reason: 'SSE connection lost',
    });

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(mockInc).toHaveBeenCalledTimes(1);
    expect(mockInc).toHaveBeenCalledWith({ action: 'agent-disconnect' });
  });

  test('should prune stale audit dedupe cache entries', async () => {
    const event = await loadEventModule();
    const cache = new Map<string, number>([
      ['stale', 0],
      ['recent', 10 * 60 * 1000 + 1],
    ]);

    event.pruneAuditDedupeCacheForTests(cache, 10 * 60 * 1000 + 1, 5 * 60 * 1000);

    expect(cache.has('stale')).toBe(false);
    expect(cache.has('recent')).toBe(true);
  });
});
