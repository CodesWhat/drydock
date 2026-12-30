import axios from 'axios';
import { beforeEach, describe, expect, test } from 'vitest';

vi.mock('axios');
vi.mock('node:fs', () => ({
  default: { readFileSync: vi.fn().mockReturnValue(Buffer.from('cert-data')) },
}));
vi.mock('../runtime/paths.js', () => ({ resolveConfiguredPath: vi.fn((path) => path) }));
vi.mock('../security/sbom-migration.js', () => ({ offloadSbomDocuments: vi.fn() }));
vi.mock('../security/sbom-storage.js', () => ({ createSbomStorage: vi.fn() }));
vi.mock('../store/index.js', () => ({ getConfiguration: vi.fn(() => ({ path: '/store' })) }));
const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../log/index.js', () => ({ default: { child: () => mockLog } }));
vi.mock('../store/container.js', () => ({
  getContainers: vi.fn().mockReturnValue([]),
  getContainer: vi.fn(),
  insertContainer: vi.fn((c) => c),
  updateContainer: vi.fn((c) => c),
  deleteContainer: vi.fn(),
}));
const insertAudit = vi.hoisted(() => vi.fn());
const mockRecentSuccess = vi.hoisted(() => vi.fn(() => undefined as unknown));
vi.mock('../store/update-operation.js', () => ({
  getRecentTerminalSucceededOperationByContainerIdentity: mockRecentSuccess,
  getOperationById: vi.fn(),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
}));
vi.mock('../store/audit.js', () => ({ insertAudit }));
vi.mock('./agent-version-alerts.js', () => ({ checkAgentVersion: vi.fn() }));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn(),
  registerComponent: vi.fn(),
  getState: vi.fn(() => ({
    trigger: {},
    watcher: {},
    registry: {},
    authentication: {},
    agent: {},
  })),
}));

import { classifyDuplicateOpTerminalStatus } from '../updates/duplicate-op-classification.js';
import { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import {
  AgentApprovedDigestMismatchError,
  AgentDigestUnsupportedError,
  CAPABILITY_UPDATE_DIGEST,
  parseApprovedDigestMismatch,
} from './portwing-update-digest.js';

const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;

function container(extra: Record<string, unknown> = {}) {
  return { id: 'c1', name: 'web', image: { name: 'repo/web' }, ...extra } as never;
}

function capableClient() {
  const client = new AgentClient('a1', { host: 'localhost', port: 3001, secret: '' });
  vi.spyOn(client as never, 'handshake' as never).mockResolvedValue(undefined as never);
  (client as never as { handleAckEvent: (d: unknown) => void }).handleAckEvent({
    version: '1.0.0',
    capabilities: [CAPABILITY_UPDATE_DIGEST],
  });
  return client;
}

function plainClient() {
  return new AgentClient('a2', { host: 'localhost', port: 3001, secret: '' });
}

describe('AgentClient update digest binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(axios.post).mockResolvedValue({ data: {} });
  });

  describe('supportsUpdateDigest per transport', () => {
    test('is false before any capability is known', () => {
      expect(plainClient().supportsUpdateDigest).toBe(false);
    });

    test('http agent reads dd:ack capabilities', () => {
      expect(capableClient().supportsUpdateDigest).toBe(true);
      const other = plainClient();
      vi.spyOn(other as never, 'handshake' as never).mockResolvedValue(undefined as never);
      (other as never as { handleAckEvent: (d: unknown) => void }).handleAckEvent({
        version: '1.0.0',
        capabilities: ['dd:cancel'],
      });
      expect(other.supportsUpdateDigest).toBe(false);
    });

    test('edge agent reads the hello capabilities held by the adapter', () => {
      const ws = { send: vi.fn(), close: vi.fn(), on: vi.fn(), off: vi.fn() };
      const withCap = plainClient();
      withCap.edgeAdapter = new EdgeAgentAdapter(withCap, ws as never, {
        capabilities: [CAPABILITY_UPDATE_DIGEST],
      });
      expect(withCap.supportsUpdateDigest).toBe(true);
      const without = plainClient();
      without.edgeAdapter = new EdgeAgentAdapter(without, ws as never, { capabilities: [] });
      expect(without.supportsUpdateDigest).toBe(false);
    });
  });

  describe('runRemoteTrigger', () => {
    test('sends approvedDigest with digest and indexDigest', async () => {
      await capableClient().runRemoteTrigger(
        container({ approvedDigest: { digest: D1, indexDigest: D2 } }),
        'docker',
        'update',
        { operationId: 'op-1' },
      );
      expect(vi.mocked(axios.post).mock.calls[0][1]).toStrictEqual({
        id: 'c1',
        name: 'web',
        operationId: 'op-1',
        approvedDigest: { digest: D1, indexDigest: D2 },
      });
    });

    test('single-arch approval carries digest only', async () => {
      await capableClient().runRemoteTrigger(
        container({ approvedDigest: { digest: D1 } }),
        'dockercompose',
        'update',
      );
      expect(vi.mocked(axios.post).mock.calls[0][1]).toStrictEqual({
        id: 'c1',
        name: 'web',
        approvedDigest: { digest: D1 },
      });
    });

    test('an approval that names a digest sends no separate dispatched digest', async () => {
      await capableClient().runRemoteTrigger(
        container({ approvedDigest: { digest: D1 }, result: { tag: '2.0.0', digest: D2 } }),
        'docker',
        'update',
      );
      expect(vi.mocked(axios.post).mock.calls[0][1]).toStrictEqual({
        id: 'c1',
        name: 'web',
        approvedDigest: { digest: D1 },
      });
    });

    test('tag-only update is unchanged and needs no capability', async () => {
      await plainClient().runRemoteTrigger(container(), 'docker', 'update');
      expect(vi.mocked(axios.post).mock.calls[0][1]).toStrictEqual({ id: 'c1', name: 'web' });
    });

    test('fails closed without the capability and sends nothing', async () => {
      await expect(
        plainClient().runRemoteTrigger(
          container({ approvedDigest: { digest: D1 } }),
          'docker',
          'update',
        ),
      ).rejects.toBeInstanceOf(AgentDigestUnsupportedError);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('fails closed when the capability is lost on reconnect', async () => {
      const client = capableClient();
      (client as never as { handleAckEvent: (d: unknown) => void }).handleAckEvent({
        version: '1.0.0',
        capabilities: [],
      });
      await expect(
        client.runRemoteTrigger(container({ approvedDigest: { digest: D1 } }), 'docker', 'update'),
      ).rejects.toBeInstanceOf(AgentDigestUnsupportedError);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('maps approved-digest-mismatch to a clear failure without the 409 response and audits it', async () => {
      const response = {
        status: 409,
        data: {
          error: 'refused',
          details: { reason: 'approved-digest-mismatch', expected: D1, actual: D2 },
        },
      };
      vi.mocked(axios.post).mockRejectedValue({ response });
      const rejection = await capableClient()
        .runRemoteTrigger(container({ approvedDigest: { digest: D1 } }), 'docker', 'update')
        .catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(AgentApprovedDigestMismatchError);
      expect(rejection).not.toHaveProperty('response');
      expect((rejection as Error).message).toContain('own approval');
      expect(insertAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auto-update-blocked', status: 'error' }),
      );
    });

    test('still fails when auditing the mismatch throws', async () => {
      insertAudit.mockImplementationOnce(() => {
        throw new Error('db down');
      });
      vi.mocked(axios.post).mockRejectedValue({
        response: { status: 409, data: { details: { reason: 'approved-digest-mismatch' } } },
      });
      await expect(
        capableClient().runRemoteTrigger(
          container({ approvedDigest: { digest: D1 } }),
          'docker',
          'update',
        ),
      ).rejects.toBeInstanceOf(AgentApprovedDigestMismatchError);
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
    });

    test('a mapped mismatch is classified failed even after a recent success', () => {
      const mismatch = parseApprovedDigestMismatch({
        response: { status: 409, data: { details: { reason: 'approved-digest-mismatch' } } },
      });
      mockRecentSuccess.mockReturnValue({ id: 'op-prev' });
      expect(classifyDuplicateOpTerminalStatus(mismatch, 'identity-1')).toBe('failed');
    });

    test('a non-update trigger error passes the raw error through unaudited', async () => {
      const failure = {
        response: { status: 409, data: { details: { reason: 'approved-digest-mismatch' } } },
      };
      vi.mocked(axios.post).mockRejectedValue(failure);
      await expect(capableClient().runRemoteTrigger(container(), 'slack', 'notify')).rejects.toBe(
        failure,
      );
      await expect(
        capableClient().runRemoteTriggerBatch([container()], 'slack', 'notify'),
      ).rejects.toBe(failure);
      expect(insertAudit).not.toHaveBeenCalled();
    });

    test('other agent errors pass through untouched', async () => {
      const failure = { response: { status: 500, data: { error: 'boom' } } };
      vi.mocked(axios.post).mockRejectedValue(failure);
      await expect(capableClient().runRemoteTrigger(container(), 'docker', 'update')).rejects.toBe(
        failure,
      );
      expect(insertAudit).not.toHaveBeenCalled();
    });
  });

  describe('runRemoteTriggerBatch', () => {
    test('adds approvedDigest per container, with and without runtime context', async () => {
      const client = capableClient();
      const list = [
        container({ approvedDigest: { digest: D1, indexDigest: D2 } }),
        container({ id: 'c2', name: 'db' }),
      ];
      await client.runRemoteTriggerBatch(list, 'docker', 'update');
      const plain = vi.mocked(axios.post).mock.calls[0][1] as Record<string, unknown>[];
      expect(plain[0].approvedDigest).toEqual({ digest: D1, indexDigest: D2 });
      expect(plain[1]).not.toHaveProperty('approvedDigest');

      await client.runRemoteTriggerBatch(list, 'docker', 'update', {
        operationIds: { c1: 'op-1' },
      });
      const withContext = vi.mocked(axios.post).mock.calls[1][1] as Record<string, unknown>[];
      expect(withContext[0].approvedDigest).toEqual({ digest: D1, indexDigest: D2 });
    });

    test('fails closed without the capability and sends nothing', async () => {
      await expect(
        plainClient().runRemoteTriggerBatch(
          [container({ approvedDigest: { digest: D1 } })],
          'docker',
          'update',
        ),
      ).rejects.toBeInstanceOf(AgentDigestUnsupportedError);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('maps the mismatch reason', async () => {
      vi.mocked(axios.post).mockRejectedValue({
        response: { status: 409, data: { details: { reason: 'approved-digest-mismatch' } } },
      });
      await expect(
        capableClient().runRemoteTriggerBatch(
          [container({ approvedDigest: { digest: D1 } })],
          'docker',
          'update',
        ),
      ).rejects.toBeInstanceOf(AgentApprovedDigestMismatchError);
    });
  });
});
