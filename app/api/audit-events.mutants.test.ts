import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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

describe('recordAuditEvent mutants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    mockGetAuditCounter.mockReturnValue({ inc: mockInc });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a bare event carries only the required fields', () => {
    recordAuditEvent({
      action: 'auth-login',
      status: 'success',
      containerName: 'authentication',
    });

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    const entry = mockInsertAudit.mock.calls[0][0];
    expect(entry).toStrictEqual({
      id: '',
      timestamp: '2026-01-02T03:04:05.000Z',
      action: 'auth-login',
      containerName: 'authentication',
      containerImage: undefined,
      status: 'success',
    });
    for (const key of [
      'containerIdentityKey',
      'details',
      'fromVersion',
      'toVersion',
      'actor',
      'actorRole',
    ]) {
      expect(entry).not.toHaveProperty(key);
    }
  });

  test('tolerates a call with neither a container nor a container name', () => {
    expect(() =>
      recordAuditEvent({ action: 'auth-login', status: 'error' } as never),
    ).not.toThrow();
    const entry = mockInsertAudit.mock.calls[0][0];
    expect(entry.containerName).toBeUndefined();
    expect(entry.containerImage).toBeUndefined();
    expect(entry).not.toHaveProperty('containerIdentityKey');
  });

  test('derives name, image and identity key from the container', () => {
    recordAuditEvent({
      action: 'update-applied',
      status: 'success',
      container: { name: 'web', watcher: 'local', image: { name: 'library/nginx' } },
    });
    expect(mockInsertAudit.mock.calls[0][0]).toStrictEqual({
      id: '',
      timestamp: '2026-01-02T03:04:05.000Z',
      action: 'update-applied',
      containerName: 'web',
      containerImage: 'library/nginx',
      containerIdentityKey: '::local::web',
      status: 'success',
    });
  });

  test('explicit name and image win over the container values', () => {
    recordAuditEvent({
      action: 'update-applied',
      status: 'success',
      container: { name: 'web', watcher: 'local', image: { name: 'library/nginx' } },
      containerName: 'override-name',
      containerImage: 'override/image',
    });
    const entry = mockInsertAudit.mock.calls[0][0];
    expect(entry.containerName).toBe('override-name');
    expect(entry.containerImage).toBe('override/image');
  });

  test('includes every optional field that is provided, and nothing else', () => {
    recordAuditEvent({
      action: 'rollback',
      status: 'error',
      containerName: 'web',
      details: 'because',
      fromVersion: '2',
      toVersion: '1',
      actor: 'alice',
      actorRole: 'admin',
      containerIdentityKey: 'key',
    });
    expect(mockInsertAudit.mock.calls[0][0]).toStrictEqual({
      id: '',
      timestamp: '2026-01-02T03:04:05.000Z',
      action: 'rollback',
      containerName: 'web',
      containerImage: undefined,
      containerIdentityKey: 'key',
      status: 'error',
      details: 'because',
      fromVersion: '2',
      toVersion: '1',
      actor: 'alice',
      actorRole: 'admin',
    });
    expect(mockInc).toHaveBeenCalledWith({ action: 'rollback' });
  });

  test('keeps falsy-but-defined optional values', () => {
    recordAuditEvent({
      action: 'rollback',
      status: 'error',
      containerName: 'web',
      details: '',
      fromVersion: '',
      toVersion: '',
      actor: '',
      actorRole: '',
    } as never);
    const entry = mockInsertAudit.mock.calls[0][0];
    for (const key of ['details', 'fromVersion', 'toVersion', 'actor', 'actorRole']) {
      expect(entry).toHaveProperty(key, '');
    }
  });
});
