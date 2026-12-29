import { beforeEach, describe, expect, test, vi } from 'vitest';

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

import { recordAuditEvent } from './audit-events.js';

describe('recordAuditEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuditCounter.mockReturnValue({ inc: mockInc });
  });

  test('carries an explicit actor role through to the stored entry', () => {
    recordAuditEvent({
      action: 'auth-denied',
      status: 'error',
      containerName: 'authorization',
      actor: 'vera',
      actorRole: 'viewer',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'vera', actorRole: 'viewer' }),
    );
  });

  test('carries an explicit actor identity id through to the stored entry', () => {
    recordAuditEvent({
      action: 'auth-denied',
      status: 'error',
      containerName: 'authorization',
      actor: 'vera',
      actorIdentityId: 'id-vera',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'vera', actorIdentityId: 'id-vera' }),
    );
  });

  test('should include optional version fields when provided', () => {
    recordAuditEvent({
      action: 'rollback',
      status: 'success',
      container: {
        agent: 'edge-a',
        name: 'nginx',
        watcher: 'docker-prod',
        image: { name: 'library/nginx' },
      },
      fromVersion: '1.24.0',
      toVersion: '1.23.0',
      details: 'manual rollback',
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rollback',
        status: 'success',
        containerName: 'nginx',
        containerIdentityKey: 'edge-a::docker-prod::nginx',
        containerImage: 'library/nginx',
        fromVersion: '1.24.0',
        toVersion: '1.23.0',
        details: 'manual rollback',
      }),
    );
    expect(mockInc).toHaveBeenCalledWith({ action: 'rollback' });
  });

  test('passes an explicit actor through and omits the key otherwise', () => {
    recordAuditEvent({
      action: 'auth-login',
      status: 'success',
      containerName: 'authentication',
      actor: 'alice',
    });
    recordAuditEvent({ action: 'auth-login', status: 'error', containerName: 'authentication' });

    expect(mockInsertAudit.mock.calls[0][0].actor).toBe('alice');
    expect(mockInsertAudit.mock.calls[1][0]).not.toHaveProperty('actor');
  });

  test('an explicit identity key wins over the one derived from the container', () => {
    recordAuditEvent({
      action: 'rollback',
      status: 'success',
      container: { name: 'media-sonarr-1', watcher: 'local' },
      containerIdentityKey: '::local::compose:media/sonarr',
    });
    recordAuditEvent({
      action: 'rollback',
      status: 'success',
      containerName: 'media/sonarr',
      containerIdentityKey: '::local::compose:media/sonarr',
    });

    expect(mockInsertAudit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ containerIdentityKey: '::local::compose:media/sonarr' }),
    );
    expect(mockInsertAudit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        containerName: 'media/sonarr',
        containerIdentityKey: '::local::compose:media/sonarr',
      }),
    );
  });

  test('should work when prometheus audit counter is not initialized', () => {
    mockGetAuditCounter.mockReturnValue(undefined);

    expect(() =>
      recordAuditEvent({
        action: 'rollback',
        status: 'error',
        containerName: 'nginx',
        containerImage: 'library/nginx',
      }),
    ).not.toThrow();

    expect(mockInsertAudit).toHaveBeenCalled();
  });

  test('should omit containerIdentityKey when the container has no watcher identity', () => {
    recordAuditEvent({
      action: 'container-update',
      status: 'success',
      container: {
        name: 'nginx',
        image: { name: 'library/nginx' },
      },
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.not.objectContaining({
        containerIdentityKey: expect.any(String),
      }),
    );
  });
});
